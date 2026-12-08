import { randomBytes } from "node:crypto";
import type { Settings } from "../types";
import type { Attrs, AttrValue, SpanDraft } from "./types";

export interface OtlpConfig {
  enabled: boolean;
  backend: "langfuse" | "generic";
  endpoint: string;
  publicKey: string;
  secretKey: string;
  serviceName: string;
  environment: string;
  timeoutMs: number;
}

export function tracingConfigFromSettings(s: Settings): OtlpConfig {
  return {
    enabled: s.otelEnabled,
    backend: s.otelBackend,
    endpoint: s.otelEndpoint,
    publicKey: s.otelPublicKey,
    secretKey: s.otelSecretKey,
    serviceName: s.otelServiceName,
    environment: s.otelEnvironment,
    timeoutMs: s.otelTimeoutMs,
  };
}

export function resolveTarget(cfg: OtlpConfig) {
  const base = cfg.endpoint.trim();
  if (!base) throw new Error("OTLP endpoint is empty");
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cfg.backend === "langfuse") {
    url.pathname = `${path.replace(/\/api\/public\/otel(\/v1\/traces)?$/, "")}/api/public/otel/v1/traces`;
    headers["x-langfuse-ingestion-version"] = "4";
  } else {
    url.pathname = path.endsWith("/traces") ? path : `${path}/v1/traces`;
  }
  if (cfg.backend === "langfuse" || cfg.publicKey || cfg.secretKey) {
    headers.authorization =
      "Basic " +
      Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64");
  }
  url.hash = "";
  return { url: url.href, headers };
}

export const randomHex = (bytes: number): string =>
  randomBytes(bytes).toString("hex");
export const toNanos = (ms: number): string =>
  (BigInt(Math.round(ms)) * 1_000_000n).toString();

function attrValue(v: AttrValue) {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number")
    return Number.isSafeInteger(v) ? { intValue: v } : { doubleValue: v };
  return { arrayValue: { values: v.map((stringValue) => ({ stringValue })) } };
}

const TRACE_METADATA_KEYS = [
  "api_key_id",
  "api_key_name",
  "user_id",
  "key_owner",
  "model_alias",
  "client",
];
const ROOT_METADATA_KEYS = [
  "latency_ms",
  "ttft_ms",
  "outcome",
  "failed_over",
  "cost_usd",
];

// Attribute keys that are not model invocation settings.
const NOT_MODEL_PARAMS = new Set([
  "gen_ai.request.model",
  "gen_ai.request.stream",
]);

/** Langfuse treats these as trace properties, and filters per observation, so
 *  they are written on every span of the trace. */
function traceLevelAttrs(cfg: OtlpConfig, a: Attrs): Attrs {
  const attrs: Attrs = { "langfuse.environment": cfg.environment };
  const alias = a["gateway.model_alias"];
  if (typeof alias === "string") attrs["langfuse.trace.name"] = alias;
  attrs["langfuse.trace.tags"] = [
    a["gateway.client"],
    a["gen_ai.request.stream"] ? "stream" : "buffered",
    alias,
    a["gateway.api_key_name"],
  ].filter(
    (tag, i, all): tag is string =>
      typeof tag === "string" && tag !== "" && all.indexOf(tag) === i,
  );
  // Langfuse groups traces and cost by user: attribute the human behind the
  // key, not the key/client name (already carried by tags and metadata).
  const user =
    a["gateway.user_id"] ??
    a["gateway.key_owner"] ??
    a["gateway.api_key_name"] ??
    a["gateway.api_key_id"];
  if (user !== undefined) attrs["langfuse.user.id"] = user;
  if (a["session.id"] !== undefined)
    attrs["langfuse.session.id"] = a["session.id"];
  for (const key of TRACE_METADATA_KEYS) {
    const value = a[`gateway.${key}`];
    if (value !== undefined) attrs[`langfuse.trace.metadata.${key}`] = value;
  }
  return attrs;
}

function levelFor(span: SpanDraft): string {
  const kind = span.attributes["error.type"];
  const status = Number(span.attributes["http.response.status_code"]);
  if (status === 429 || kind === "rate_limited" || kind === "client_cancelled")
    return "WARNING";
  return span.status.ok ? "DEFAULT" : "ERROR";
}

/** Usage buckets are exclusive in Langfuse: input excludes cache reads/writes. */
function usageDetails(a: Attrs): Record<string, number> | undefined {
  const input = a["gen_ai.usage.input_tokens"];
  if (typeof input !== "number") return undefined;
  const read = Number(a["gen_ai.usage.cache_read.input_tokens"] ?? 0);
  const write = Number(a["gen_ai.usage.cache_creation.input_tokens"] ?? 0);
  const output = Number(a["gen_ai.usage.output_tokens"] ?? 0);
  const uncached = Math.max(0, input - read - write);
  const details: Record<string, number> = { input: uncached, output };
  if (read) details.cache_read_input_tokens = read;
  if (write) details.cache_creation_input_tokens = write;
  details.total = uncached + output + read + write;
  return details;
}

function costDetails(a: Attrs): Record<string, number> | undefined {
  const total = a["gateway.cost_usd"];
  if (typeof total !== "number") return undefined;
  const parts: Record<string, unknown> = {
    input: a["gateway.cost.input_usd"],
    output: a["gateway.cost.output_usd"],
    cache_read_input_tokens: a["gateway.cost.cache_read_usd"],
    cache_creation_input_tokens: a["gateway.cost.cache_write_usd"],
  };
  const details: Record<string, number> = {};
  for (const [key, value] of Object.entries(parts)) {
    if (typeof value === "number" && (value !== 0 || key === "input"))
      details[key] = value;
  }
  details.total = total;
  return details;
}

function modelParameters(a: Attrs): Record<string, unknown> | undefined {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(a)) {
    if (key.startsWith("gen_ai.request.") && !NOT_MODEL_PARAMS.has(key))
      params[key.slice("gen_ai.request.".length)] = value;
  }
  const effort = a["gateway.reasoning_effort"];
  if (effort !== undefined) params.reasoning_effort = effort;
  return Object.keys(params).length ? params : undefined;
}

function attrsFor(cfg: OtlpConfig, span: SpanDraft): Attrs {
  const a = span.attributes;
  if (cfg.backend === "generic") return a;
  const attrs: Attrs = {
    ...a,
    ...traceLevelAttrs(cfg, a),
    "langfuse.observation.level": levelFor(span),
  };
  if (span.status.message)
    attrs["langfuse.observation.status_message"] = span.status.message;
  if (span.kind === "client") {
    attrs["langfuse.observation.type"] = "span";
    return attrs;
  }
  attrs["langfuse.observation.type"] = "generation";
  const model = a["gen_ai.response.model"] ?? a["gen_ai.request.model"];
  if (model !== undefined) attrs["langfuse.observation.model.name"] = model;
  const params = modelParameters(a);
  if (params)
    attrs["langfuse.observation.model.parameters"] = JSON.stringify(params);
  const usage = usageDetails(a);
  if (usage)
    attrs["langfuse.observation.usage_details"] = JSON.stringify(usage);
  const cost = costDetails(a);
  if (cost) attrs["langfuse.observation.cost_details"] = JSON.stringify(cost);
  const ttftMs = a["gateway.ttft_ms"];
  if (typeof ttftMs === "number") {
    attrs["langfuse.observation.completion_start_time"] = new Date(
      span.startMs + ttftMs,
    ).toISOString();
  }
  if (a["gateway.request_content"] !== undefined)
    attrs["langfuse.observation.input"] = a["gateway.request_content"];
  if (a["gateway.response_content"] !== undefined)
    attrs["langfuse.observation.output"] = a["gateway.response_content"];
  // The content is now on the span under the langfuse.* keys, which Langfuse
  // parses as JSON. Shipping the vendor-neutral copies too would put every
  // payload on the wire twice, halving what fits in one export request.
  delete attrs["gateway.request_content"];
  delete attrs["gateway.response_content"];
  for (const key of ROOT_METADATA_KEYS) {
    const value = a[`gateway.${key}`];
    if (value !== undefined) attrs[`langfuse.trace.metadata.${key}`] = value;
  }
  return attrs;
}

/** One span as an OTLP/JSON object, backend mapping included. */
export function spanObject(cfg: OtlpConfig, span: SpanDraft) {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: span.kind === "server" ? 2 : 3,
    startTimeUnixNano: toNanos(span.startMs),
    endTimeUnixNano: toNanos(span.startMs + span.durationMs),
    attributes: Object.entries(attrsFor(cfg, span)).map(([key, value]) => ({
      key,
      value: attrValue(value),
    })),
    status: span.status.ok
      ? { code: 1 }
      : {
          code: 2,
          ...(span.status.message ? { message: span.status.message } : {}),
        },
  };
}

const resourceAttrs = (cfg: OtlpConfig) => [
  { key: "service.name", value: { stringValue: cfg.serviceName } },
  { key: "deployment.environment", value: { stringValue: cfg.environment } },
];

/** Concatenate pre-serialized spans into one export body.
 *
 *  Every span is already JSON, so this only assembles the envelope around them.
 *  That keeps the (large) content attributes from being serialized twice: once
 *  to measure a batch and once to post it. */
export function encodeBody(
  cfg: OtlpConfig,
  spansJson: readonly string[],
): string {
  // Strip the braces of each single-member object and assemble by hand rather
  // than templating a placeholder into the JSON (attribute values could contain
  // one).
  const resource = JSON.stringify({
    resource: { attributes: resourceAttrs(cfg) },
  }).slice(1, -1);
  const scope = JSON.stringify({ scope: { name: "llm-gateway" } }).slice(1, -1);
  return `{"resourceSpans":[{${resource},"scopeSpans":[{${scope},"spans":[${spansJson.join(",")}]}]}]}`;
}
