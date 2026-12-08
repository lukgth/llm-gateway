// Debug capture: distills the client request and the model response into a
// compact JSON tree for two consumers with opposite constraints:
//
//   - request_logs.debug_request / debug_response (SQLite rows, retained for
//     requestLogRetentionDays): tight per-string and whole-blob caps, and it
//     drops middle messages when a conversation does not fit.
//   - trace export (one network payload, bounded by the collector's request-size
//     cap): keeps everything, and only shortens individual strings - never drops
//     messages - when the blob would exceed the wire budget.
//
// Distillation therefore keeps raw strings by reference and defers every cap to
// the serializer, which takes a budget from the caller.
//
// Nothing here buffers the response stream - the streaming side is fed by the
// SseUsageObserver, which taps each SSE event as it passes through. This module
// only provides (a) request distillation from the already-parsed client body and
// (b) response distillation from a parsed body or a pre-built stream summary.

// Per-field cap for the DB blob. Big enough to show structure + tool calls + the
// head of long content; small enough to keep the SQLite rows bounded.
const MAX_DB_STRING = 2_000;
const MAX_DB_BLOB = 64_000;

// Trace blobs go to a collector over the network instead of into a row, so the
// only real ceiling is the request-size cap (Langfuse Cloud: 5MB per request).
// One budget per field leaves room for both fields plus the OTLP envelope in a
// single span.
const MAX_TRACE_FIELD = 1_000_000;

// Message-window budget so a long conversation can't blow past the DB field cap.
// We keep the FIRST few messages unconditionally (system/setup turns that frame
// the whole conversation) plus the most recent ones (the live context), with a
// marker noting how many middle turns were dropped.
const KEEP_HEAD = 5; // always-kept opening messages
const KEEP_TAIL = 35; // most-recent messages

// Never shorten a string below this while shrinking a blob to fit.
const SHRINK_FLOOR = 64;

export interface ContentBudget {
  /** Cap for one individual string (a message body, a tool argument blob). */
  maxString: number;
  /** Cap for the serialized blob as a whole. */
  maxBlob: number;
  /** How a serialized size is counted: chars for a TEXT column, bytes on the wire. */
  unit: "chars" | "bytes";
  /** Overflow strategy: window = drop middle messages, shrink = shorten strings. */
  overflow: "window" | "shrink";
}

/** The Request Logs debug blob: bounded so 30 days of rows stay small. */
export const DEBUG_BUDGET: ContentBudget = {
  maxString: MAX_DB_STRING,
  maxBlob: MAX_DB_BLOB,
  unit: "chars",
  overflow: "window",
};

/** The trace payload: complete, up to one collector-request worth of bytes. */
export const TRACE_BUDGET: ContentBudget = {
  maxString: MAX_TRACE_FIELD,
  maxBlob: MAX_TRACE_FIELD,
  unit: "bytes",
  overflow: "shrink",
};

const measure = (s: string, unit: ContentBudget["unit"]): number =>
  unit === "bytes" ? Buffer.byteLength(s, "utf8") : s.length;

// Truncate a string with a visible marker so readers know it was clipped.
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}${truncationMarker(s.length - max)}`;
}

/** The inline marker appended to a clipped string. */
export function truncationMarker(dropped: number): string {
  return `…[+${dropped} chars]`;
}

function stringify(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}

// Cap every string in the tree, preserving its shape.
function applyCap(value: unknown, max: number): unknown {
  if (typeof value === "string") return clip(value, max);
  if (Array.isArray(value)) return value.map((v) => applyCap(v, max));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = applyCap(v, max);
    return out;
  }
  return value;
}

// Trim a distilled messages array to KEEP_HEAD opening turns + `tail` most
// recent turns, with a `_dropped` marker in the middle for the omitted span.
// When head+tail already covers everything, the array is returned unchanged.
function windowMessages<T>(
  messages: T[],
  head = KEEP_HEAD,
  tail = KEEP_TAIL,
): Array<T | { _dropped: string }> {
  if (messages.length <= head + tail) return messages;
  const dropped = messages.length - head - tail;
  return [
    ...messages.slice(0, head),
    { _dropped: `${dropped} message${dropped === 1 ? "" : "s"} omitted` },
    ...messages.slice(-tail),
  ];
}

// Save-space fallback shared by both strategies: a compact, always-parseable
// marker object rather than a sliced (un-parseable) JSON string.
function truncatedMarker(raw: string, budget: ContentBudget): string {
  return JSON.stringify({
    _truncated: `payload exceeded ${budget.maxBlob} ${budget.unit} (was ${measure(raw, budget.unit)})`,
    _preview: raw.slice(0, 4_000),
  });
}

// DB strategy: cap the strings, then drop older messages a chunk at a time so
// the result stays a browsable tree.
function packWindowed(value: unknown, budget: ContentBudget): string {
  const capped = applyCap(value, budget.maxString);
  const fits = (o: unknown): string | null => {
    const s = stringify(o);
    return s !== null && s.length <= budget.maxBlob ? s : null;
  };

  const first = fits(capped);
  if (first) return first;

  const maybe = capped as Record<string, unknown> | null;
  if (maybe && typeof maybe === "object" && Array.isArray(maybe.messages)) {
    const base = maybe as Record<string, unknown> & { messages: unknown[] };
    for (let tail = KEEP_TAIL; tail >= 0; tail = Math.floor(tail / 2)) {
      const s = fits({
        ...base,
        messages: windowMessages(base.messages, KEEP_HEAD, tail),
      });
      if (s) return s;
      if (tail === 0) break;
    }
  }

  const raw = stringify(capped);
  return truncatedMarker(raw ?? "", budget);
}

// Every string length in the tree, so the cap can be solved arithmetically
// instead of searching by re-serializing the whole payload.
function stringLengths(value: unknown, out: number[] = []): number[] {
  if (typeof value === "string") out.push(value.length);
  else if (Array.isArray(value)) for (const v of value) stringLengths(v, out);
  else if (value && typeof value === "object")
    for (const v of Object.values(value)) stringLengths(v, out);
  return out;
}

// Largest per-string cap whose total (sum of clamped lengths) fits `allowance`:
// the inequality is monotone in the cap, so bisect the arithmetic.
function capForAllowance(lengths: number[], allowance: number): number {
  let longest = 0;
  for (const n of lengths) if (n > longest) longest = n;
  const kept = (cap: number): number => {
    let total = 0;
    for (const n of lengths) total += n < cap ? n : cap;
    return total;
  };
  if (kept(longest) <= allowance) return longest;
  let lo = 0;
  let hi = longest;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (kept(mid) <= allowance) lo = mid;
    else hi = mid;
  }
  return lo;
}

// Trace strategy: keep every message and shorten the longest strings to fit.
function packShrunk(value: unknown, budget: ContentBudget): string {
  const whole = stringify(applyCap(value, budget.maxString));
  if (whole !== null && measure(whole, budget.unit) <= budget.maxBlob)
    return whole;

  // Keep tool definitions whole when they fit with the conversation skeleton.
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Array.isArray((value as RequestDistill).tools)
  ) {
    const { tools, ...rest } = value as RequestDistill;
    const packed = shrinkStrings(
      rest,
      budget,
      applyCap(tools, budget.maxString),
    );
    if (packed !== null) return packed;
  }
  return shrinkStrings(value, budget) ?? truncatedMarker(whole ?? "", budget);
}

function shrinkStrings(
  value: unknown,
  budget: ContentBudget,
  tools?: unknown,
): string | null {
  const serialize = (cap: number) => {
    const capped = applyCap(value, cap);
    if (tools !== undefined) (capped as RequestDistill).tools = tools;
    return stringify(capped);
  };
  // The budget left for string content is what the same tree occupies with every
  // string emptied. Markers and JSON escaping are not in that estimate, so the
  // remaining overshoot is subtracted and the cap re-solved (at most a few
  // times; the tree is serialized only on overflow).
  const empty = serialize(0);
  if (empty === null) return null;
  let allowance = budget.maxBlob - measure(empty, budget.unit);
  if (allowance < 0) return null;
  const lengths = stringLengths(value);
  let cap = 0;
  for (let round = 0; round < 3 && allowance > 0; round++) {
    const next = Math.min(
      budget.maxString,
      Math.max(SHRINK_FLOOR, capForAllowance(lengths, allowance)),
    );
    if (round > 0 && next >= cap) break;
    cap = next;
    const raw = serialize(cap);
    if (raw === null) return null;
    const over = measure(raw, budget.unit) - budget.maxBlob;
    if (over <= 0) return raw;
    allowance -= over;
  }
  return measure(empty, budget.unit) <= budget.maxBlob ? empty : null;
}

/** Serialize a distilled payload for one sink. */
export function serializeContent(
  value: unknown,
  budget: ContentBudget = DEBUG_BUDGET,
): string {
  return budget.overflow === "window"
    ? packWindowed(value, budget)
    : packShrunk(value, budget);
}

// Reduce a message `content` field (string or array of parts) to a compact shape
// across Anthropic / OpenAI / Responses. Strings are kept whole here - the
// serializer applies the cap.
function summarizeContent(content: unknown): unknown {
  if (content == null) return null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return stringify(content) ?? String(content);
  return content.map((part) => {
    if (!part || typeof part !== "object") return String(part);
    const p = part as Record<string, unknown>;
    const type = typeof p.type === "string" ? p.type : "?";
    if (typeof p.text === "string") return { type, text: p.text };
    if (type === "tool_use" || type === "tool_call")
      return {
        type,
        name: p.name ?? (p.function as Record<string, unknown>)?.name,
        input: stringify(p.input ?? p.arguments ?? {}) ?? "{}",
      };
    if (type === "tool_result")
      return {
        type,
        tool_use_id: p.tool_use_id,
        content: summarizeContent(p.content),
      };
    if (type.includes("image")) return { type, image: "<omitted>" };
    return { type, ...summarizeUnknownPart(p) };
  });
}

// A binary payload (inline PDF/image/document) must never reach a serializer:
// base64 would eat the whole budget and shows nothing useful. Keep the shape and
// the media type, drop the bytes.
function summarizeSource(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...source };
  if (typeof out.data === "string" && out.data.length > 200)
    out.data = "<omitted>";
  return out;
}

function summarizeUnknownPart(
  p: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "type") continue;
    out[k] =
      v && typeof v === "object" && !Array.isArray(v)
        ? summarizeSource(v as Record<string, unknown>)
        : v;
  }
  return out;
}

// Distill tool definitions to name + description + parameter keys. This is the
// "what tools were offered to the model" side.
function summarizeTools(tools: unknown): unknown {
  if (!Array.isArray(tools)) return undefined;
  return tools.map((t) => {
    const tool = (t ?? {}) as Record<string, unknown>;
    // OpenAI wraps under { type:"function", function:{...} }; Anthropic is flat.
    const fn = (tool.function ?? tool) as Record<string, unknown>;
    const schema = (fn.parameters ?? fn.input_schema ?? {}) as Record<
      string,
      unknown
    >;
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    return {
      name: fn.name,
      description:
        typeof fn.description === "string" ? fn.description : undefined,
      params: Object.keys(props),
    };
  });
}

/** A distilled request body: the shape both serializers compact. */
export type RequestDistill = Record<string, unknown>;

// Distill the client request body - what the client actually supplied to the
// model. Captures messages, system prompt, tools, tool_choice and sampling.
export function distillRequest(body: Record<string, unknown>): RequestDistill {
  const messages = Array.isArray(body.messages)
    ? (body.messages as Array<Record<string, unknown>>).map((m) => ({
        role: m.role,
        content: summarizeContent(m.content),
        ...(m.tool_calls ? { tool_calls: summarizeContent(m.tool_calls) } : {}),
        ...(m.name ? { name: m.name } : {}),
      }))
    : undefined;

  // Responses API uses `input` + `instructions` instead of messages/system.
  const input =
    body.input !== undefined ? summarizeContent(body.input) : undefined;
  const tools = summarizeTools(body.tools);

  return {
    model: body.model,
    stream: body.stream === true,
    ...(body.system !== undefined
      ? { system: summarizeContent(body.system) }
      : {}),
    ...(typeof body.instructions === "string"
      ? { instructions: body.instructions }
      : {}),
    ...(messages ? { messages } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(body.tool_choice !== undefined
      ? { tool_choice: body.tool_choice }
      : {}),
    ...(body.temperature !== undefined
      ? { temperature: body.temperature }
      : {}),
    ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(body.stop !== undefined ? { stop: body.stop } : {}),
    ...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
    ...(body.max_completion_tokens !== undefined
      ? { max_completion_tokens: body.max_completion_tokens }
      : {}),
    ...(body.max_output_tokens !== undefined
      ? { max_output_tokens: body.max_output_tokens }
      : {}),
    ...(body.reasoning !== undefined ? { reasoning: body.reasoning } : {}),
    ...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
  };
}

export interface ResponseSummary {
  text?: string;
  toolCalls?: Array<{ name?: unknown; arguments?: string }>;
  stopReason?: unknown;
  refusal?: unknown;
}

// Distill a non-streaming parsed response (Anthropic / OpenAI / Responses) into
// text + tool calls + stop reason.
export function distillResponse(
  parsed: Record<string, unknown>,
): ResponseSummary {
  const s: ResponseSummary = {};
  const texts: string[] = [];
  const tools: Array<{ name?: unknown; arguments?: string }> = [];

  // Anthropic Messages: content[] blocks.
  if (Array.isArray(parsed.content)) {
    for (const block of parsed.content as Array<Record<string, unknown>>) {
      if (block?.type === "text" && typeof block.text === "string")
        texts.push(block.text);
      else if (block?.type === "thinking" && typeof block.thinking === "string")
        texts.push(`<thinking>${block.thinking}</thinking>`);
      else if (block?.type === "tool_use")
        tools.push({
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        });
    }
    if (parsed.stop_reason !== undefined) s.stopReason = parsed.stop_reason;
  }

  // OpenAI Chat: choices[].message.{content, tool_calls}.
  if (Array.isArray(parsed.choices)) {
    for (const ch of parsed.choices as Array<Record<string, unknown>>) {
      const msg = (ch.message ?? {}) as Record<string, unknown>;
      if (typeof msg.content === "string" && msg.content)
        texts.push(msg.content);
      if (msg.refusal) s.refusal = msg.refusal;
      if (Array.isArray(msg.tool_calls))
        for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          tools.push({
            name: fn.name,
            arguments:
              typeof fn.arguments === "string"
                ? fn.arguments
                : JSON.stringify(fn.arguments ?? {}),
          });
        }
      if (ch.finish_reason !== undefined) s.stopReason = ch.finish_reason;
    }
  }

  // OpenAI Responses: output[] items.
  if (Array.isArray(parsed.output)) {
    for (const item of parsed.output as Array<Record<string, unknown>>) {
      if (item?.type === "message" && Array.isArray(item.content))
        for (const c of item.content as Array<Record<string, unknown>>)
          if (typeof c.text === "string") texts.push(c.text);
      if (item?.type === "function_call")
        tools.push({
          name: item.name,
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments ?? {}),
        });
    }
  }

  const text = texts.join("");
  if (text) s.text = text;
  if (tools.length) s.toolCalls = tools;
  if (s.refusal === undefined) delete s.refusal;
  return s;
}
