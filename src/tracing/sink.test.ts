import assert from "node:assert/strict";
import { test } from "node:test";
import { Logger } from "../logger";
import { randomHex, type OtlpConfig } from "./otlp";
import { OtlpHttpSink } from "./sink";
import type { SpanDraft } from "./types";

const cfg: OtlpConfig = {
  enabled: true,
  backend: "generic",
  endpoint: "https://collector.example",
  publicKey: "",
  secretKey: "",
  serviceName: "gateway-test",
  environment: "test",
  timeoutMs: 500,
};

function trace(): SpanDraft[] {
  const root: SpanDraft = {
    name: "root",
    traceId: randomHex(16),
    spanId: randomHex(8),
    kind: "server",
    startMs: Date.now(),
    durationMs: 2,
    attributes: {},
    status: { ok: true },
  };
  return [
    {
      ...root,
      name: "attempt",
      spanId: randomHex(8),
      parentSpanId: root.spanId,
      kind: "client",
    },
    root,
  ];
}

test("export posts whole traces and does not split a trace at the batch limit", async (t) => {
  const posts: SpanDraft[][] = [];
  const sink = new OtlpHttpSink(cfg, new Logger(), async (url, init) => {
    assert.equal(url, "https://collector.example/v1/traces");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "manual");
    posts.push(
      JSON.parse(String(init?.body)).resourceSpans[0].scopeSpans[0].spans,
    );
    return new Response(null, { status: 200 });
  });
  t.after(() => sink.dispose());
  sink.enqueue(trace().slice(1));
  for (let i = 0; i < 50; i++) sink.enqueue(trace());
  await sink.flush(1000);
  assert.deepEqual(
    posts.map((batch) => batch.length),
    [99, 2],
  );
  assert.equal(posts[1][0].parentSpanId, posts[1][1].spanId);
  assert.equal(sink.status().sentSpans, 101);
  assert.equal(sink.status().queuedSpans, 0);
});

test("a flush that expires inside the backoff leaves the schedule intact", async (t) => {
  let calls = 0;
  const sink = new OtlpHttpSink(cfg, new Logger(), async () => {
    calls++;
    return new Response("limited", { status: 429 });
  });
  t.after(() => sink.dispose());
  sink.enqueue(trace());
  await sink.flush(); // fails; ~1s backoff
  assert.equal(calls, 1);
  // A flush shorter than the backoff cannot bypass it...
  await sink.flush(500);
  assert.equal(calls, 1);
  // ...and because it never attempted, the schedule survives for the next one.
  await sink.flush(500);
  assert.equal(calls, 1);
});

test("rate-limited batches are kept and counted once on retry", async (t) => {
  let calls = 0;
  const sink = new OtlpHttpSink(cfg, new Logger(), async () =>
    ++calls === 1
      ? new Response("limited", { status: 429 })
      : new Response(null, { status: 200 }),
  );
  t.after(() => sink.dispose());
  sink.enqueue(trace());
  await sink.flush();
  assert.equal(sink.status().queuedSpans, 2);
  assert.equal(sink.status().lastError?.status, 429);
  await sink.flush();
  assert.equal(calls, 1, "normal flush respects backoff");
  await sink.flush(500);
  assert.equal(calls, 1, "a flush shorter than the backoff cannot bypass it");
  await sink.flush(5000);
  assert.equal(calls, 2);
  assert.equal(sink.status().queuedSpans, 0);
  assert.equal(sink.status().sentSpans, 2);
  assert.equal(sink.status().failedFlushes, 1);
});

test("a retried batch restores the queued byte count", async (t) => {
  let calls = 0;
  const sink = new OtlpHttpSink(cfg, new Logger(), async () =>
    ++calls === 1
      ? new Response("overloaded", { status: 500 })
      : new Response(null, { status: 200 }),
  );
  t.after(() => sink.dispose());
  sink.enqueue(heavyTrace(600_000));
  await sink.flush(5000);
  assert.equal(calls, 2);
  assert.equal(sink.status().queuedSpans, 0);
  // The retry path re-queues the whole trace; the byte counter must follow, or
  // the MAX_QUEUED_BYTES guard undercounts and the queue can grow unbounded.
  // White-box: queuedBytes is private, but its exact value is what this pins.
  const bytes = sink as unknown as { queuedBytes: number };
  assert.equal(bytes.queuedBytes, 0);
});

test("a permanent rejection drops the batch and truncates its error", async (t) => {
  let calls = 0;
  const logger = new Logger();
  logger.warn = () => {};
  const sink = new OtlpHttpSink(cfg, logger, async () => {
    calls++;
    return new Response("x".repeat(500), { status: 400 });
  });
  t.after(() => sink.dispose());
  sink.enqueue(trace());
  await sink.flush();
  await sink.flush();
  assert.equal(calls, 1);
  assert.equal(sink.status().lastError?.status, 400);
  assert.equal(sink.status().lastError?.message.length, 200);
  assert.equal(sink.status().queuedSpans, 0);
  assert.equal(sink.status().droppedSpans, 2);
  assert.equal(sink.status().failedFlushes, 0);
});

test("queue sheds old traces and the test trace bypasses it", async (t) => {
  let calls = 0;
  const sink = new OtlpHttpSink(cfg, new Logger(), async (_url, init) => {
    calls++;
    const spans = JSON.parse(String(init?.body)).resourceSpans[0].scopeSpans[0]
      .spans;
    assert.deepEqual(
      spans.map((span: SpanDraft) => span.name),
      ["gateway.test"],
    );
    return new Response("accepted", { status: 200 });
  });
  t.after(() => sink.dispose());
  for (let i = 0; i < 1050; i++) sink.enqueue(trace());
  assert.equal(sink.status().queuedSpans, 2000);
  assert.equal(sink.status().droppedSpans, 100);
  assert.deepEqual(await sink.testTrace(), {
    ok: true,
    status: 200,
    detail: "accepted",
  });
  assert.equal(calls, 1);
  assert.equal(sink.status().queuedSpans, 2000);
});

test("partial rejection counts accepted and dropped spans without retrying", async (t) => {
  let calls = 0;
  const reason = "unsupported attributes ".repeat(20);
  const sink = new OtlpHttpSink(cfg, new Logger(), async () => {
    calls++;
    return Response.json({
      partialSuccess: { errorMessage: reason, rejectedSpans: "1" },
    });
  });
  t.after(() => sink.dispose());
  sink.enqueue(trace());
  await sink.flush();
  await sink.flush();
  const status = sink.status();
  assert.equal(calls, 1);
  assert.equal(status.sentSpans, 1);
  assert.equal(status.droppedSpans, 1);
  assert.equal(status.queuedSpans, 0);
  assert.equal(status.lastError?.status, 200);
  assert.match(
    status.lastError?.message ?? "",
    /rejected 1 of 2 spans.*unsupported attributes/i,
  );
  const result = await sink.testTrace();
  assert.equal(result.ok, false);
  assert.equal(result.status, 200);
  assert.match(result.detail, /rejected.*unsupported attributes/i);
  assert.equal(
    sink.status().droppedSpans,
    1,
    "test spans do not affect export counters",
  );
});

test("a warning with zero rejected spans counts as an accepted export", async (t) => {
  const sink = new OtlpHttpSink(cfg, new Logger(), async () =>
    Response.json({
      partialSuccess: {
        rejectedSpans: 0,
        errorMessage: "Update your collector",
      },
    }),
  );
  t.after(() => sink.dispose());
  sink.enqueue(trace());
  await sink.flush();
  assert.equal(sink.status().sentSpans, 2);
  assert.equal(sink.status().droppedSpans, 0);
  assert.equal(sink.status().lastError?.message, "Update your collector");
});

// A trace whose payload is dominated by captured content attributes (one per
// span, so a 600KB trace is ~1.2MB on the wire): the case byte-aware batching
// exists for.
function heavyTrace(bytes: number): SpanDraft[] {
  return trace().map((span) => ({
    ...span,
    attributes: { "gateway.request_content": "x".repeat(bytes) },
  }));
}

test("export batches by payload size, not just span count", async (t) => {
  const posts: number[] = [];
  const sink = new OtlpHttpSink(cfg, new Logger(), async (_url, init) => {
    posts.push(String(init?.body).length);
    return new Response(null, { status: 200 });
  });
  t.after(() => sink.dispose());
  for (let i = 0; i < 3; i++) sink.enqueue(heavyTrace(600_000));
  await sink.flush(5000);
  // Two ~1.2MB traces fit under the 3.5MB batch budget, a third does not.
  assert.deepEqual(
    posts.map((n) => n > 2_000_000),
    [true, false],
  );
  assert.equal(sink.status().sentSpans, 6);
  assert.equal(sink.status().queuedSpans, 0);
});

test("a payload-too-large rejection splits the batch instead of dropping it", async (t) => {
  const logger = new Logger();
  const warnings: Array<Record<string, unknown>> = [];
  logger.warn = (event: string, fields?: Record<string, unknown>) => {
    warnings.push({ event, ...fields });
  };
  const sizes: number[] = [];
  const limit = 1_500_000;
  const sink = new OtlpHttpSink(cfg, logger, async (_url, init) => {
    const body = String(init?.body);
    sizes.push(body.length);
    return body.length > limit
      ? new Response("too large", { status: 413 })
      : new Response(null, { status: 200 });
  });
  t.after(() => sink.dispose());
  for (let i = 0; i < 3; i++) sink.enqueue(heavyTrace(600_000));
  await sink.flush(5000);
  assert.ok(
    sizes[0] > limit && sizes.slice(1).every((n) => n <= limit),
    `bodies: ${sizes.join(", ")}`,
  );
  const status = sink.status();
  assert.equal(status.sentSpans, 6);
  assert.equal(status.droppedSpans, 0);
  assert.equal(status.queuedSpans, 0);
  assert.equal(warnings[0]?.event, "trace_batch_too_large");
  assert.equal(warnings[0]?.status, 413);
});

test("a single trace over the collector limit is dropped, not retried forever", async (t) => {
  let calls = 0;
  const logger = new Logger();
  const warnings: string[] = [];
  logger.warn = (event: string) => {
    warnings.push(event);
  };
  const sink = new OtlpHttpSink(cfg, logger, async () => {
    calls++;
    return new Response("nope", { status: 413 });
  });
  t.after(() => sink.dispose());
  sink.enqueue(heavyTrace(600_000));
  await sink.flush(5000);
  assert.equal(calls, 1);
  const status = sink.status();
  assert.equal(status.droppedSpans, 2);
  assert.equal(status.queuedSpans, 0);
  assert.equal(status.lastError?.status, 413);
  assert.deepEqual(warnings, ["trace_payload_rejected"]);
});

test("an always-rejecting size limit terminates instead of retrying forever", async (t) => {
  let calls = 0;
  const logger = new Logger();
  const warnings = new Map<string, number>();
  logger.warn = (event: string) => {
    warnings.set(event, (warnings.get(event) ?? 0) + 1);
  };
  const sink = new OtlpHttpSink(cfg, logger, async () => {
    calls++;
    return new Response("nope", { status: 413 });
  });
  t.after(() => sink.dispose());
  // Tiny traces, so even the smallest batch budget holds several of them and
  // the budget floor is reached with a multi-trace batch.
  for (let i = 0; i < 40; i++) sink.enqueue(trace());
  await sink.flush(5000);
  const status = sink.status();
  // Every trace gets at most one attempt once the budget bottoms out, so the
  // flush terminates instead of looping on the same rejected body.
  assert.ok(calls <= 40 + 10, `calls: ${calls}`);
  assert.equal(status.queuedSpans, 0);
  assert.equal(status.droppedSpans, 80);
  assert.equal(status.sentSpans, 0);
  assert.ok((warnings.get("trace_batch_too_large") ?? 0) >= 1);
  assert.ok((warnings.get("trace_payload_rejected") ?? 0) >= 1);
});
