import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeBody,
  randomHex,
  resolveTarget,
  spanObject,
  type OtlpConfig,
} from "./otlp";
import { sessionIdFrom } from "./span";
import type { SpanDraft } from "./types";

interface EncodedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{ key: string; value: Record<string, unknown> }>;
  status: { code: number; message?: string };
}

// The export body is assembled from pre-serialized spans; tests read it back as
// the OTLP object shape they assert on.
function encode(
  cfg: OtlpConfig,
  spans: SpanDraft[],
): { resourceSpans: Array<{ scopeSpans: Array<{ spans: EncodedSpan[] }> }> } {
  return JSON.parse(
    encodeBody(
      cfg,
      spans.map((span) => JSON.stringify(spanObject(cfg, span))),
    ),
  );
}

const cfg: OtlpConfig = {
  enabled: true,
  backend: "langfuse",
  endpoint: "https://cloud.langfuse.com",
  publicKey: "pk",
  secretKey: "sk",
  serviceName: "gateway-test",
  environment: "test",
  timeoutMs: 500,
};

test("Langfuse accepts the host and either ingestion path", () => {
  for (const suffix of [
    "",
    "/api/public/otel/",
    "/api/public/otel/v1/traces",
  ]) {
    const { url, headers } = resolveTarget({
      ...cfg,
      endpoint: cfg.endpoint + suffix,
    });
    assert.equal(url, `${cfg.endpoint}/api/public/otel/v1/traces`);
    assert.equal(
      headers.authorization,
      `Basic ${Buffer.from("pk:sk").toString("base64")}`,
    );
    assert.equal(headers["x-langfuse-ingestion-version"], "4");
  }
});

test("generic endpoint uses the supplied trace path and preserves its query", () => {
  for (const suffix of ["", "/v1/traces/"]) {
    const { url, headers } = resolveTarget({
      ...cfg,
      backend: "generic",
      endpoint: `${cfg.endpoint}${suffix}?tenant=test`,
      publicKey: "",
      secretKey: "",
    });
    assert.equal(url, `${cfg.endpoint}/v1/traces?tenant=test`);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers["x-langfuse-ingestion-version"], undefined);
  }
});

test("OTLP encodes typed attributes, hierarchy and backend-specific metadata", () => {
  const root: SpanDraft = {
    traceId: randomHex(16),
    spanId: randomHex(8),
    kind: "server",
    name: "model",
    startMs: 1780000000000,
    durationMs: 5,
    attributes: {
      "http.response.status_code": 429,
      "gen_ai.request.stream": true,
      tags: ["a", "b"],
      "gateway.cost_usd": 0.02,
    },
    status: { ok: false, message: "too many requests" },
  };
  const child: SpanDraft = {
    ...root,
    spanId: randomHex(8),
    kind: "client",
    parentSpanId: root.spanId,
    status: { ok: true },
  };
  const [attempt, generation] = encode(cfg, [child, root]).resourceSpans[0]
    .scopeSpans[0].spans;
  assert.match(generation.traceId, /^[0-9a-f]{32}$/);
  assert.match(generation.spanId, /^[0-9a-f]{16}$/);
  assert.equal(attempt.parentSpanId, generation.spanId);
  assert.equal(generation.startTimeUnixNano, "1780000000000000000");
  assert.equal(generation.endTimeUnixNano, "1780000000005000000");
  assert.equal(generation.kind, 2);
  assert.equal(attempt.kind, 3);
  assert.deepEqual(generation.status, {
    code: 2,
    message: "too many requests",
  });
  assert.deepEqual(attempt.status, { code: 1 });
  const attrs = Object.fromEntries(
    generation.attributes.map(({ key, value }) => [key, value]),
  );
  assert.deepEqual(attrs["http.response.status_code"], { intValue: 429 });
  assert.deepEqual(attrs["gen_ai.request.stream"], { boolValue: true });
  assert.deepEqual(attrs.tags, {
    arrayValue: { values: [{ stringValue: "a" }, { stringValue: "b" }] },
  });
  assert.deepEqual(attrs["langfuse.observation.level"], {
    stringValue: "WARNING",
  });
  assert.deepEqual(attrs["langfuse.observation.cost_details"], {
    stringValue: '{"total":0.02}',
  });
  const generic = encode({ ...cfg, backend: "generic" }, [root])
    .resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(
    generic.attributes.some(({ key }) => key.startsWith("langfuse.")),
    false,
  );
});

test("Langfuse user attribution prefers the owning user over the key name", () => {
  const span = (attrs: SpanDraft["attributes"]): SpanDraft => ({
    traceId: randomHex(16),
    spanId: randomHex(8),
    kind: "server",
    name: "model",
    startMs: 1780000000000,
    durationMs: 5,
    attributes: attrs,
    status: { ok: true },
  });
  const userId = (attrs: SpanDraft["attributes"]) => {
    const encoded = encode(cfg, [span(attrs)]).resourceSpans[0].scopeSpans[0]
      .spans[0].attributes;
    return encoded.find(({ key }) => key === "langfuse.user.id")?.value
      .stringValue;
  };
  const key = { "gateway.api_key_id": "k1", "gateway.api_key_name": "omp" };
  assert.equal(
    userId({
      ...key,
      "gateway.user_id": "u1",
      "gateway.key_owner": "v",
    }),
    "u1",
  );
  assert.equal(userId({ ...key, "gateway.key_owner": "v" }), "v");
  assert.equal(userId(key), "omp");
  assert.equal(userId({ "gateway.api_key_id": "k1" }), "k1");
  assert.equal(userId({ "gateway.client": "omp" }), undefined);
});

test("session ID prefers structured metadata and falls back past empty values", () => {
  assert.equal(
    sessionIdFrom({
      metadata: { user_id: '{"session_id":" a "}', session_id: "b" },
      user: "c",
    }),
    "a",
  );
  assert.equal(
    sessionIdFrom({
      metadata: { user_id: "invalid", session_id: " " },
      prompt_cache_key: "x".repeat(201),
    }),
    "x".repeat(200),
  );
  assert.equal(sessionIdFrom({ user: 17 }), null);
});

test("Langfuse carries captured content once, generic keeps the neutral copy", () => {
  const content = `{"messages":[{"role":"user","content":"${"y".repeat(4_000)}"}]}`;
  const span: SpanDraft = {
    traceId: randomHex(16),
    spanId: randomHex(8),
    kind: "server",
    name: "model",
    startMs: 1780000000000,
    durationMs: 5,
    attributes: {
      "gateway.request_content": content,
      "gateway.response_content": '{"text":"ok"}',
    },
    status: { ok: true },
  };
  const body = (backend: OtlpConfig["backend"]) =>
    encodeBody({ ...cfg, backend }, [
      JSON.stringify(spanObject({ ...cfg, backend }, span)),
    ]);
  const langfuse = body("langfuse");
  const keys = JSON.parse(
    langfuse,
  ).resourceSpans[0].scopeSpans[0].spans[0].attributes.map(
    (attr: { key: string }) => attr.key,
  );
  assert.equal(keys.includes("gateway.request_content"), false);
  assert.equal(keys.includes("langfuse.observation.input"), true);
  // 40 occurrences of the marker in the content, and exactly one copy on the wire.
  assert.equal(langfuse.split("y".repeat(100)).length - 1, 40);

  const generic = body("generic");
  const genericKeys = JSON.parse(
    generic,
  ).resourceSpans[0].scopeSpans[0].spans[0].attributes.map(
    (attr: { key: string }) => attr.key,
  );
  assert.equal(genericKeys.includes("gateway.request_content"), true);
  assert.equal(genericKeys.includes("langfuse.observation.input"), false);
  assert.equal(generic.split("y".repeat(100)).length - 1, 40);
});
