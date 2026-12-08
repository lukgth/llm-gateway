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

function attrsFor(cfg: OtlpConfig, span: SpanDraft): Attrs {
  const a = span.attributes;
  if (cfg.backend === "generic") return a;
  if (span.kind === "client")
    return { ...a, "langfuse.observation.type": "span" };
  const status = Number(a["http.response.status_code"]);
  const attrs: Attrs = {
    ...a,
    "langfuse.observation.type": "generation",
    "langfuse.trace.name": span.name,
    "langfuse.trace.tags": [
      a["gateway.client"],
      a["gen_ai.request.stream"] ? "stream" : "buffered",
    ].filter((tag): tag is string => typeof tag === "string"),
    "langfuse.observation.level":
      status === 429
        ? "WARNING"
        : !span.status.ok && status >= 400
          ? "ERROR"
          : "DEFAULT",
  };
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
  if (a["gateway.cost_usd"] !== undefined) {
    attrs["langfuse.observation.cost_details"] = JSON.stringify({
      total: a["gateway.cost_usd"],
    });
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
  for (const key of [
    "api_key_id",
    "api_key_name",
    "user_id",
    "key_owner",
    "model_alias",
    "client",
    "latency_ms",
    "cost_usd",
  ]) {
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
