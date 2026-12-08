// Pass-through SSE observer that sniffs token usage out of a streaming
// response without altering a single byte of it.
//
// Streaming requests never carry a final JSON body to reconcile against, so
// the gateway would otherwise never learn the real token counts for a stream.
// This Transform sits first in the streaming pipeline (on the PROVIDER-native
// SSE bytes, before any format bridge), scans each `data:` event for usage
// numbers, and - when the upstream reports none - accumulates the length of the
// streamed text deltas as a fallback output estimate. It forwards every chunk
// unchanged; a parse error on one event is swallowed so it can never break the
// stream.
//
// Usage locations understood (union across the formats the gateway serves):
//   - top-level        .usage                       (OpenAI chat final chunk)
//   - Anthropic        .message.usage / message_delta.usage
//   - OpenAI Responses .response.usage
// Token field names: {input_tokens|prompt_tokens} and
// {output_tokens|completion_tokens}. Output is cumulative/one-shot, so the max
// seen is the final total.

import { Transform, type TransformCallback } from "stream";
import { normalizeUsage, type NormalizedUsage } from "../formats/tokens";
import { truncationMarker, type ResponseSummary } from "./debug-capture";

export type StreamUsage = NormalizedUsage;

// Per-string cap while accumulating streamed text/args, so a runaway stream
// can't grow the in-memory buffers without bound. This only bounds memory: the
// DB serializer clips to its own budget afterwards, while trace capture wants
// the whole answer, so the ceiling sits at one trace payload.
const CAPTURE_TEXT_CAP = 1_000_000;
const CAPTURE_ARG_CAP = 1_000_000;

// Split SSE `data:` payloads out of a byte stream. Buffers RAW bytes and frames
// on `\n` before decoding: a chunk boundary can land mid multi-byte UTF-8
// sequence, and decoding that partial sequence per chunk would corrupt the
// payload (U+FFFD). `\n` (0x0A) never occurs inside a multi-byte sequence, so
// byte-level line framing is safe. Returns the unconsumed tail.
export function scanSseData(
  tail: Buffer,
  chunk: Buffer,
  onPayload: (payload: string) => void,
): Buffer {
  const buffered = Buffer.concat([tail, chunk]);
  let rest: Buffer = buffered;
  while (true) {
    const idx = rest.indexOf("\n");
    if (idx === -1) break;
    const line = rest.slice(0, idx).toString("utf8");
    rest = rest.slice(idx + 1);
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload) onPayload(payload);
  }
  return rest;
}

// True once the upstream has said its answer is finished, in any of the wire
// formats the gateway serves: an OpenAI `finish_reason`, an Anthropic
// `message_delta.stop_reason`/`message_stop`, or a terminal OpenAI Responses
// event. Deliberately independent of the debug-capture machinery - the stream
// settlement uses it to tell "the client hung up with a complete answer in
// hand" apart from "the client hung up mid-answer".
export function isTerminalEvent(obj: Record<string, unknown>): boolean {
  if (obj.type === "message_stop") return true;
  if (obj.type === "response.completed" || obj.type === "response.incomplete")
    return true;
  if (obj.type === "message_delta") {
    const d = (obj.delta ?? {}) as Record<string, unknown>;
    if (d.stop_reason != null) return true;
  }
  if (Array.isArray(obj.choices)) {
    for (const ch of obj.choices as Array<Record<string, unknown>>) {
      if (ch?.finish_reason != null) return true;
    }
  }
  return false;
}

function isErrorEvent(obj: Record<string, unknown>): boolean {
  return (
    obj.type === "error" || obj.type === "response.failed" || obj.error != null
  );
}

// Metadata, keepalives, empty deltas and final usage are not generated output.
function hasOutput(obj: Record<string, unknown>): boolean {
  const nonempty = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0;
  const delta = obj.delta as Record<string, unknown> | undefined;
  if (obj.type === "content_block_delta") {
    return (
      nonempty(delta?.text) ||
      nonempty(delta?.thinking) ||
      nonempty(delta?.partial_json)
    );
  }
  if (obj.type === "content_block_start") {
    const block = obj.content_block as Record<string, unknown> | undefined;
    return (
      nonempty(block?.text) ||
      nonempty(block?.thinking) ||
      (block?.type === "tool_use" && nonempty(block.name))
    );
  }
  switch (obj.type) {
    case "response.output_text.delta":
    case "response.refusal.delta":
    case "response.reasoning_text.delta":
    case "response.reasoning_summary_text.delta":
    case "response.function_call_arguments.delta":
    case "response.custom_tool_call_input.delta":
      return nonempty(obj.delta);
    case "response.output_item.added": {
      const item = obj.item as Record<string, unknown> | undefined;
      return (
        (item?.type === "function_call" || item?.type === "custom_tool_call") &&
        nonempty(item.name)
      );
    }
  }
  return (
    Array.isArray(obj.choices) &&
    obj.choices.some((choice) => {
      const d = choice?.delta;
      if (
        nonempty(choice?.text) ||
        nonempty(d?.content) ||
        nonempty(d?.refusal) ||
        nonempty(d?.reasoning_content) ||
        nonempty(d?.reasoning) ||
        nonempty(d?.function_call?.name) ||
        nonempty(d?.function_call?.arguments)
      )
        return true;
      if (Array.isArray(d?.tool_calls)) {
        for (const call of d.tool_calls) {
          if (
            nonempty(call?.function?.name) ||
            nonempty(call?.function?.arguments)
          )
            return true;
        }
      }
      return false;
    })
  );
}

// Minimal pass-through terminal detector for streams the gateway forwards
// without converting (where no usage observer runs).
export class SseTerminalDetector extends Transform {
  private rawTail: Buffer = Buffer.alloc(0);
  private terminal = false;
  failed = false;

  constructor(private onFirstOutput?: () => void) {
    super({ highWaterMark: 0 });
  }

  sawTerminal(): boolean {
    return this.terminal;
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      this.rawTail = scanSseData(this.rawTail, chunk, (payload) => {
        if (this.failed && this.terminal && !this.onFirstOutput) return;
        if (payload === "[DONE]") {
          this.terminal = true;
          return;
        }
        let parsed: Record<string, unknown> | null;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }
        if (parsed && isTerminalEvent(parsed)) this.terminal = true;
        if (parsed && isErrorEvent(parsed)) this.failed = true;
        if (parsed && this.onFirstOutput && hasOutput(parsed)) {
          this.onFirstOutput();
          this.onFirstOutput = undefined;
        }
      });
    } catch {
      /* detection must never disrupt the stream */
    }
    cb(null, chunk); // forward verbatim
  }

  _flush(cb: TransformCallback): void {
    cb();
  }
}

export class SseUsageObserver extends Transform {
  private rawTail: Buffer = Buffer.alloc(0);
  private seenInput: number | null = null;
  private seenOutput: number | null = null;
  private seenCached: number | null = null;
  private seenCacheWrite: number | null = null;
  private fallbackChars = 0;
  private terminal = false;
  failed = false;

  // --- optional debug capture (off unless enabled) ---
  private readonly capture: boolean;
  private onFirstOutput?: () => void;
  private text = "";
  private textDropped = 0;
  private stopReason: unknown = undefined;
  // Tool calls keyed by streaming index or a stable Responses item identity.
  private responseToolKeys = new Map<string, string>();
  private tools = new Map<
    number | string,
    {
      name?: unknown;
      arguments: string;
      sawArguments: boolean;
      dropped: number;
    }
  >();

  constructor(opts?: { capture?: boolean; onFirstOutput?: () => void }) {
    super({ highWaterMark: 0 });
    this.capture = opts?.capture ?? false;
    this.onFirstOutput = opts?.onFirstOutput;
  }

  // Distilled response summary observed so far (text + tool calls + stop
  // reason). Returns null when capture is off or nothing was seen.
  responseSummary(): ResponseSummary | null {
    if (!this.capture) return null;
    const toolCalls = [...this.tools.values()].map((t) => ({
      name: t.name,
      arguments: t.dropped
        ? `${t.arguments}${truncationMarker(t.dropped)}`
        : t.arguments,
    }));
    const s: ResponseSummary = {};
    if (this.text)
      s.text = this.textDropped
        ? `${this.text}${truncationMarker(this.textDropped)}`
        : this.text;
    if (toolCalls.length) s.toolCalls = toolCalls;
    if (this.stopReason !== undefined) s.stopReason = this.stopReason;
    return s.text || s.toolCalls || s.stopReason !== undefined ? s : null;
  }

  // Best-effort usage totals observed so far. Prefers upstream-reported counts;
  // falls back to a chars/4 estimate of the streamed text when output wasn't
  // reported (input falls back to the caller's pre-request estimate).
  usage(inputEstimate: number): StreamUsage {
    const input = this.seenInput ?? (inputEstimate || undefined);
    const output =
      this.seenOutput ??
      (this.fallbackChars > 0 ? Math.ceil(this.fallbackChars / 4) : undefined);
    return {
      input,
      output,
      ...(this.seenCached != null ? { cached: this.seenCached } : {}),
      ...(this.seenCacheWrite != null
        ? { cacheWrite: this.seenCacheWrite }
        : {}),
    };
  }

  // True once a terminal event was observed on the wire (capture-independent).
  sawTerminal(): boolean {
    return this.terminal;
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      this.scan(chunk);
    } catch {
      /* observation must never disrupt the stream */
    }
    cb(null, chunk); // forward verbatim
  }

  _flush(cb: TransformCallback): void {
    try {
      if (this.rawTail.length > 0) this.scan(Buffer.from("\n", "utf8"));
    } catch {
      /* observation must never disrupt the stream */
    }
    cb();
  }

  private scan(chunk: Buffer): void {
    this.rawTail = scanSseData(this.rawTail, chunk, (payload) => {
      if (payload === "[DONE]") {
        this.terminal = true;
        return;
      }
      let obj: unknown;
      try {
        obj = JSON.parse(payload);
      } catch {
        return;
      }
      if (!obj || typeof obj !== "object") return;
      if (isTerminalEvent(obj as Record<string, unknown>)) this.terminal = true;
      if (isErrorEvent(obj as Record<string, unknown>)) this.failed = true;
      this.absorb(obj as Record<string, unknown>);
    });
  }

  private absorb(obj: Record<string, unknown>): void {
    if (!obj || typeof obj !== "object") return;
    if (this.onFirstOutput && hasOutput(obj)) {
      this.onFirstOutput();
      this.onFirstOutput = undefined;
    }
    // Usage can live at a few nesting levels depending on the wire format.
    this.readUsage(obj.usage);
    this.readUsage((obj.message as Record<string, unknown> | undefined)?.usage);
    this.readUsage(
      (obj.response as Record<string, unknown> | undefined)?.usage,
    );
    // Fallback: accumulate streamed assistant text so we can estimate output
    // tokens when the upstream never sends a usage block.
    this.readDelta(obj);
    if (this.capture) this.captureEvent(obj);
  }

  // Accumulate assistant text + tool-call fragments from one SSE event across
  // the wire formats. Best-effort: any unrecognised shape is ignored.
  private captureEvent(obj: Record<string, unknown>): void {
    const addText = (s: unknown) => {
      if (typeof s !== "string" || !s) return;
      const room = CAPTURE_TEXT_CAP - this.text.length;
      if (room <= 0) {
        this.textDropped += s.length;
        return;
      }
      if (s.length > room) {
        this.textDropped += s.length - room;
        this.text += s.slice(0, room);
        return;
      }
      this.text += s;
    };
    const addArg = (idx: number | string, name: unknown, frag: unknown) => {
      let t = this.tools.get(idx);
      if (!t) {
        t = { name, arguments: "", sawArguments: false, dropped: 0 };
        this.tools.set(idx, t);
      }
      if (name !== undefined && t.name === undefined) t.name = name;
      if (typeof frag === "string" && frag) {
        t.sawArguments = true;
        const room = CAPTURE_ARG_CAP - t.arguments.length;
        if (room <= 0) t.dropped += frag.length;
        else if (frag.length > room) {
          t.dropped += frag.length - room;
          t.arguments += frag.slice(0, room);
        } else t.arguments += frag;
      }
    };

    // Anthropic Messages SSE.
    const type = obj.type;
    switch (type) {
      case "content_block_start": {
        const block = (obj.content_block ?? {}) as Record<string, unknown>;
        if (block.type === "tool_use")
          addArg(Number(obj.index ?? this.tools.size), block.name, "");
        break;
      }
      case "content_block_delta": {
        const d = (obj.delta ?? {}) as Record<string, unknown>;
        if (typeof d.text === "string") addText(d.text);
        if (typeof d.thinking === "string") addText(d.thinking);
        if (typeof d.partial_json === "string")
          addArg(Number(obj.index ?? 0), undefined, d.partial_json);
        break;
      }
      case "message_delta": {
        const d = (obj.delta ?? {}) as Record<string, unknown>;
        if (d.stop_reason !== undefined) this.stopReason = d.stop_reason;
        break;
      }
    }

    // OpenAI Chat SSE: choices[].delta.{content, tool_calls[]}.
    if (Array.isArray(obj.choices)) {
      for (const ch of obj.choices as Array<Record<string, unknown>>) {
        const d = (ch.delta ?? {}) as Record<string, unknown>;
        addText(d.content);
        if (Array.isArray(d.tool_calls))
          for (const tc of d.tool_calls as Array<Record<string, unknown>>) {
            const fn = (tc.function ?? {}) as Record<string, unknown>;
            addArg(Number(tc.index ?? 0), fn.name, fn.arguments);
          }
        if (ch.finish_reason != null) this.stopReason = ch.finish_reason;
      }
    }

    // OpenAI Responses SSE: output text, function calls, and terminal state.
    if (type === "response.output_text.delta") addText(obj.delta);
    if (
      type === "response.output_item.added" ||
      type === "response.output_item.done"
    ) {
      const item = (obj.item ?? {}) as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = this.responseToolKey(
          obj.output_index,
          item.id,
          item.call_id,
        );
        addArg(
          key,
          item.name,
          type === "response.output_item.done" &&
            !this.tools.get(key)?.sawArguments
            ? item.arguments
            : undefined,
        );
      }
    }
    if (
      type === "response.function_call_arguments.delta" ||
      type === "response.function_call_arguments.done"
    ) {
      const key = this.responseToolKey(
        obj.output_index,
        obj.item_id,
        obj.call_id,
      );
      if (type === "response.function_call_arguments.delta")
        addArg(key, undefined, obj.delta);
      else if (!this.tools.get(key)?.sawArguments)
        addArg(key, undefined, obj.arguments);
    }
    if (type === "response.completed") {
      const response = (obj.response ?? {}) as Record<string, unknown>;
      const output = Array.isArray(response.output)
        ? (response.output as Array<Record<string, unknown>>)
        : [];
      for (let index = 0; index < output.length; index++) {
        const item = output[index];
        if (item?.type !== "function_call") continue;
        const key = this.responseToolKey(
          item.output_index ?? index,
          item.id,
          item.call_id,
        );
        addArg(
          key,
          item.name,
          this.tools.get(key)?.sawArguments ? undefined : item.arguments,
        );
      }
      if (response.status === "incomplete") this.stopReason = "length";
      else if (
        response.end_turn === false ||
        output.some((item) => item?.type === "function_call") ||
        this.tools.size > 0
      )
        this.stopReason = "tool_calls";
      else if (response.status === "completed" || response.end_turn === true)
        this.stopReason = "stop";
    }
  }

  // Bind both stable IDs and output positions: completed arrays can include
  // reasoning/message items, and compact providers can omit output_index.
  private responseToolKey(
    index: unknown,
    id: unknown,
    callId: unknown,
  ): string {
    const itemKey = typeof id === "string" && id ? `item:${id}` : undefined;
    const callKey =
      typeof callId === "string" && callId ? `call:${callId}` : undefined;
    const indexKey =
      typeof index === "number" && Number.isInteger(index) && index >= 0
        ? `index:${index}`
        : undefined;
    const key =
      (itemKey && this.responseToolKeys.get(itemKey)) ||
      (callKey && this.responseToolKeys.get(callKey)) ||
      (indexKey && this.responseToolKeys.get(indexKey)) ||
      itemKey ||
      callKey ||
      indexKey ||
      "index:0";
    if (itemKey) this.responseToolKeys.set(itemKey, key);
    if (callKey) this.responseToolKeys.set(callKey, key);
    if (indexKey) this.responseToolKeys.set(indexKey, key);
    return key;
  }

  private readUsage(u: unknown): void {
    const { input, output, cached, cacheWrite } = normalizeUsage(u);
    if (input != null) this.seenInput = Math.max(this.seenInput ?? 0, input);
    if (output != null)
      this.seenOutput = Math.max(this.seenOutput ?? 0, output);
    if (cached != null)
      this.seenCached = Math.max(this.seenCached ?? 0, cached);
    if (cacheWrite != null)
      this.seenCacheWrite = Math.max(this.seenCacheWrite ?? 0, cacheWrite);
  }

  private readDelta(obj: Record<string, unknown>): void {
    const delta = obj.delta;
    if (typeof delta === "string") {
      this.fallbackChars += delta.length; // Responses output_text delta
    } else if (delta && typeof delta === "object") {
      const d = delta as Record<string, unknown>;
      for (const v of [d.text, d.thinking, d.partial_json, d.content])
        if (typeof v === "string") this.fallbackChars += v.length;
    }
    const choices = obj.choices;
    if (Array.isArray(choices)) {
      for (const c of choices) {
        const cd = (c as Record<string, unknown>)?.delta as
          Record<string, unknown> | undefined;
        if (cd && typeof cd.content === "string")
          this.fallbackChars += cd.content.length;
      }
    }
  }
}
