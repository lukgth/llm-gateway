import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeBody,
  randomHex,
  resolveTarget,
  spanObject,
  type OtlpConfig,
} from "./otlp";
import { sessionIdFrom, sessionIdFromHeaders } from "./span";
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

test("Langfuse generation carries exclusive usage buckets, cost split and parameters", () => {
  const span: SpanDraft = {
    traceId: randomHex(16),
    spanId: randomHex(8),
    kind: "server",
    name: "alias",
    startMs: 1780000000000,
    durationMs: 900,
    attributes: {
      "gen_ai.request.model": "m",
      "gen_ai.response.model": "m-2026",
      "gen_ai.usage.input_tokens": 1000,
      "gen_ai.usage.output_tokens": 50,
      "gen_ai.usage.cache_read.input_tokens": 600,
      "gen_ai.usage.cache_creation.input_tokens": 100,
      "gen_ai.request.temperature": 0.2,
      "gen_ai.request.stream": true,
      "gateway.reasoning_effort": "high",
      "gateway.cost_usd": 0.5,
      "gateway.cost.input_usd": 0.3,
      "gateway.cost.output_usd": 0.1,
      "gateway.cost.cache_read_usd": 0.06,
      "gateway.cost.cache_write_usd": 0.04,
      "gateway.ttft_ms": 120,
      "gateway.model_alias": "alias",
      "gateway.client": "omp",
    },
    status: { ok: true },
  };
  const attrs = Object.fromEntries(
    spanObject(cfg, span).attributes.map(({ key, value }) => [
      key,
      Object.values(value)[0],
    ]),
  );
  assert.deepEqual(
    JSON.parse(attrs["langfuse.observation.usage_details"] as string),
    {
      input: 300,
      output: 50,
      cache_read_input_tokens: 600,
      cache_creation_input_tokens: 100,
      total: 1050,
    },
  );
  assert.deepEqual(
    JSON.parse(attrs["langfuse.observation.cost_details"] as string),
    {
      input: 0.3,
      output: 0.1,
      cache_read_input_tokens: 0.06,
      cache_creation_input_tokens: 0.04,
      total: 0.5,
    },
  );
  assert.deepEqual(
    JSON.parse(attrs["langfuse.observation.model.parameters"] as string),
    { temperature: 0.2, reasoning_effort: "high" },
  );
  assert.equal(attrs["langfuse.observation.model.name"], "m-2026");
  assert.equal(attrs["langfuse.environment"], cfg.environment);
  assert.equal(
    attrs["langfuse.observation.completion_start_time"],
    new Date(1780000000120).toISOString(),
  );
});

test("Langfuse trace-level attributes are written on attempt spans too", () => {
  const span: SpanDraft = {
    traceId: randomHex(16),
    spanId: randomHex(8),
    parentSpanId: randomHex(8),
    kind: "client",
    name: "p/m",
    startMs: 1780000000000,
    durationMs: 5,
    attributes: {
      "gateway.user_id": "u1",
      "gateway.model_alias": "alias",
      "gateway.client": "omp",
      "session.id": "s1",
      "error.type": "client_cancelled",
    },
    status: { ok: false, message: "HTTP 499" },
  };
  const attrs = Object.fromEntries(
    spanObject(cfg, span).attributes.map(({ key, value }) => [
      key,
      Object.values(value)[0],
    ]),
  );
  assert.equal(attrs["langfuse.user.id"], "u1");
  assert.equal(attrs["langfuse.session.id"], "s1");
  assert.equal(attrs["langfuse.trace.name"], "alias");
  assert.equal(attrs["langfuse.observation.type"], "span");
  assert.equal(attrs["langfuse.observation.level"], "WARNING");
  assert.equal(attrs["langfuse.observation.status_message"], "HTTP 499");
  assert.equal(attrs["langfuse.observation.model.name"], undefined);
});

test("sessionIdFrom differentiates by client and derives stable multi-turn fallback", () => {
  assert.equal(
    sessionIdFromHeaders({ "x-session-id": "  sess-123  " }),
    "sess-123",
  );
  assert.equal(
    sessionIdFrom(
      { messages: [{ role: "user", content: "hello" }] },
      { headerSessionId: "abc", client: "claude code" },
    ),
    "claude-code:abc",
  );
  const turn1 = sessionIdFrom(
    {
      messages: [
        { role: "system", content: "You are helpful" },
        { role: "user", content: "fix the bug" },
      ],
    },
    { scope: "k1", client: "omp" },
  );
  const turn2 = sessionIdFrom(
    {
      messages: [
        { role: "system", content: "You are helpful" },
        { role: "user", content: "fix the bug" },
        { role: "assistant", content: "sure" },
        { role: "user", content: "now run tests" },
      ],
    },
    { scope: "k1", client: "omp" },
  );
  const otherClient = sessionIdFrom(
    {
      messages: [
        { role: "system", content: "You are helpful" },
        { role: "user", content: "fix the bug" },
      ],
    },
    { scope: "k1", client: "python" },
  );
  assert.match(turn1 ?? "", /^omp:[0-9a-f]{16}$/);
  assert.equal(turn1, turn2);
  assert.match(otherClient ?? "", /^python:[0-9a-f]{16}$/);
  assert.notEqual(turn1, otherClient);
});
