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
    enabled: s.otelEnabled === true,
    backend: s.otelBackend === "generic" ? "generic" : "langfuse",
    endpoint: s.otelEndpoint || "",
    publicKey: s.otelPublicKey || "",
    secretKey: s.otelSecretKey || "",
    serviceName: s.otelServiceName || "llm-gateway",
    environment: s.otelEnvironment || "production",
    timeoutMs:
      Number.isFinite(s.otelTimeoutMs) && s.otelTimeoutMs >= 500
        ? Math.trunc(s.otelTimeoutMs)
        : 5000,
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

export function encodeSpans(cfg: OtlpConfig, spans: SpanDraft[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: cfg.serviceName } },
            {
              key: "deployment.environment",
              value: { stringValue: cfg.environment },
            },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "llm-gateway" },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind === "server" ? 2 : 3,
              startTimeUnixNano: toNanos(s.startMs),
              endTimeUnixNano: toNanos(s.startMs + s.durationMs),
              attributes: Object.entries(attrsFor(cfg, s)).map(
                ([key, value]) => ({ key, value: attrValue(value) }),
              ),
              status: s.status.ok
                ? { code: 1 }
                : {
                    code: 2,
                    ...(s.status.message ? { message: s.status.message } : {}),
                  },
            })),
          },
        ],
      },
    ],
  };
}
