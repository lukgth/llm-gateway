import type { CostBreakdownUsd } from "../repo/pricing";
import type { ForwardContext } from "../gateway/engine-support/types";
import { randomHex } from "./otlp";
import type {
  Attrs,
  AttrValue,
  AttemptTrace,
  SpanDraft,
  TraceContext,
} from "./types";

const MAX_TRACE_ATTEMPTS = 20;

export function isSampled(rate: number): boolean {
  return rate >= 1 || (rate > 0 && Math.random() < rate);
}

export function createTraceContext(captureContent: boolean): TraceContext {
  return {
    traceId: randomHex(16),
    spanId: randomHex(8),
    startedAtMs: Date.now(),
    captureContent,
    attempts: [],
    attemptsTruncated: 0,
  };
}

export function appendAttempt(
  trace: TraceContext | undefined,
  a: Omit<AttemptTrace, "spanId">,
): void {
  if (!trace) return;
  if (trace.attempts.length >= MAX_TRACE_ATTEMPTS) trace.attemptsTruncated++;
  else trace.attempts.push({ spanId: randomHex(8), ...a });
}

export function sessionIdFrom(body: Record<string, unknown>): string | null {
  const metadata = body.metadata as Record<string, unknown> | null | undefined;
  let parsed: unknown;
  if (typeof metadata?.user_id === "string") {
    try {
      parsed = JSON.parse(metadata.user_id)?.session_id;
    } catch {
      /* not structured metadata */
    }
  }
  for (const value of [
    parsed,
    metadata?.session_id,
    body.prompt_cache_key,
    body.user,
  ]) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed.slice(0, 200);
  }
  return null;
}

interface GenerationResult {
  providerId: string | null;
  providerName: string | null;
  upstreamModel: string | null;
  status: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  costBreakdown?: CostBreakdownUsd | null;
  error: string | null;
  latencyMs: number | null;
  outcome?: string;
  failedOver?: boolean;
  requestContent: string | null;
  responseContent: string | null;
}

function attributes(
  values: Record<string, AttrValue | null | undefined>,
): Attrs {
  const result: Attrs = {};
  for (const key in values) {
    const value = values[key];
    if (value != null) result[key] = value;
  }
  return result;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** Sampling parameters the client asked for, as OTel gen_ai.request.* values. */
function requestParams(body: Record<string, unknown>): Attrs {
  const stop = body.stop ?? body.stop_sequences;
  const reasoning = body.reasoning as Record<string, unknown> | undefined;
  const outputConfig = body.output_config as
    Record<string, unknown> | undefined;
  const effort =
    body.reasoning_effort ?? reasoning?.effort ?? outputConfig?.effort;
  return attributes({
    "gen_ai.request.temperature": num(body.temperature),
    "gen_ai.request.top_p": num(body.top_p),
    "gen_ai.request.top_k": num(body.top_k),
    "gen_ai.request.max_tokens": num(
      body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens,
    ),
    "gen_ai.request.frequency_penalty": num(body.frequency_penalty),
    "gen_ai.request.presence_penalty": num(body.presence_penalty),
    "gen_ai.request.seed": num(body.seed),
    "gen_ai.request.stop_sequences":
      typeof stop === "string"
        ? [stop]
        : Array.isArray(stop)
          ? stop.filter((v): v is string => typeof v === "string")
          : undefined,
    "gateway.reasoning_effort": typeof effort === "string" ? effort : undefined,
  });
}

export function buildTraceSpans(
  ctx: ForwardContext,
  r: GenerationResult,
): SpanDraft[] {
  const trace = ctx.trace;
  if (!trace) return [];
  // Langfuse filters and aggregates per observation, so trace-level identity is
  // carried by every span, not only the root.
  const identity = attributes({
    "gen_ai.request.stream": ctx.isStream,
    "gateway.api_key_id": ctx.apiKey?.id,
    "gateway.api_key_name": ctx.apiKey?.name,
    "gateway.user_id": ctx.apiKey?.userId,
    "gateway.key_owner": ctx.apiKey?.userName,
    "gateway.model_alias": ctx.alias,
    "gateway.client": ctx.client,
    "session.id": sessionIdFrom(ctx.requestBody),
  });
  const spans = trace.attempts.map<SpanDraft>((a, i) => {
    const ok = a.outcome === "ok";
    // Error strings can contain upstream response excerpts or echoed input.
    const message = ok
      ? undefined
      : ((trace.captureContent ? a.error : null) ??
        (a.status !== null
          ? `HTTP ${a.status}`
          : a.outcome === "skipped"
            ? "Upstream attempt skipped"
            : "Upstream attempt failed"));
    return {
      traceId: trace.traceId,
      spanId: a.spanId,
      parentSpanId: trace.spanId,
      name: `${a.providerId}/${a.upstreamModel}`,
      kind: "client",
      startMs: a.startedAtMs,
      durationMs: a.durationMs,
      attributes: attributes({
        ...identity,
        "gen_ai.provider.name": a.providerId,
        "gen_ai.request.model": a.upstreamModel,
        "http.response.status_code": a.status,
        "gateway.attempt": i + 1,
        "gateway.outcome": a.outcome,
        "gateway.duration_ms": a.durationMs,
        "gateway.dispatch_ms": a.dispatchMs,
        "gateway.time_to_headers_ms": a.headersMs,
        "gateway.ttft_ms": a.ttftMs,
        "gateway.upstream_key": a.keyMask,
        "error.type": ok
          ? null
          : (a.failureKind ??
            (a.status === 429 ? "rate_limited" : "upstream_error")),
        "error.message": message,
      }),
      status: { ok, message },
    };
  });
  const status = r.status ?? 0;
  const ok =
    status >= 200 &&
    status < 300 &&
    !r.error &&
    (!r.outcome || r.outcome === "completed");
  const durationMs = r.latencyMs ?? Date.now() - trace.startedAtMs;
  const ttftMs =
    trace.firstOutputAtMs === undefined
      ? undefined
      : Math.min(
          Math.max(0, trace.firstOutputAtMs - trace.startedAtMs),
          Math.max(0, durationMs),
        );
  spans.push({
    traceId: trace.traceId,
    spanId: trace.spanId,
    name: ctx.alias,
    kind: "server",
    startMs: trace.startedAtMs,
    durationMs,
    attributes: attributes({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": r.providerId ?? "unknown",
      "gen_ai.request.model": r.upstreamModel ?? ctx.alias,
      "gen_ai.response.model": r.upstreamModel,
      "gen_ai.usage.input_tokens": r.inputTokens,
      "gen_ai.usage.output_tokens": r.outputTokens,
      "gen_ai.usage.cache_read.input_tokens": r.cachedTokens,
      "gen_ai.usage.cache_creation.input_tokens": r.cacheWriteTokens,
      "http.request.method": "POST",
      "url.path": ctx.clientPath,
      "http.response.status_code": r.status,
      "error.type": ok
        ? null
        : (r.outcome ??
          (status >= 500
            ? "upstream_error"
            : status === 429
              ? "rate_limited"
              : status >= 400
                ? "client_error"
                : "gateway_error")),
      ...identity,
      ...requestParams(ctx.requestBody),
      "gateway.latency_ms": r.latencyMs,
      "gateway.ttft_ms": ttftMs,
      "gateway.outcome": r.outcome,
      "gateway.failed_over": r.failedOver,
      "gateway.cost_usd": r.costUsd,
      "gateway.cost.input_usd": r.costBreakdown?.input,
      "gateway.cost.output_usd": r.costBreakdown?.output,
      "gateway.cost.cache_read_usd": r.costBreakdown?.cacheRead,
      "gateway.cost.cache_write_usd": r.costBreakdown?.cacheWrite,
      "gateway.attempts": trace.attempts.length,
      "gateway.attempts_truncated": trace.attemptsTruncated || null,
      "gateway.request_content": trace.captureContent ? r.requestContent : null,
      "gateway.response_content": trace.captureContent
        ? r.responseContent
        : null,
    }),
    status: {
      ok,
      message: ok
        ? undefined
        : ((trace.captureContent ? r.error : null) ??
          (r.status !== null && r.status >= 400
            ? `HTTP ${r.status}`
            : (r.outcome ?? "Request failed"))),
    },
  });
  return spans;
}
