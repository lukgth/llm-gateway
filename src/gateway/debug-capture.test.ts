import assert from "node:assert/strict";
import test from "node:test";
import {
  DEBUG_BUDGET,
  TRACE_BUDGET,
  distillRequest,
  distillResponse,
  serializeContent,
  truncationMarker,
} from "./debug-capture";

const toolResult = "1. Distributional convergence — ".repeat(330);

const messagesBody = (content: unknown) => ({
  model: "m",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "read the file" },
    { role: "assistant", content: "calling" },
    { role: "tool", tool_call_id: "t1", content },
  ],
});

test("trace capture keeps a long tool result verbatim", () => {
  const out = serializeContent(
    distillRequest(messagesBody(toolResult)),
    TRACE_BUDGET,
  );
  const parsed = JSON.parse(out) as {
    messages: Array<{ role: string; content: string }>;
  };
  assert.ok(toolResult.length > 9_000);
  assert.equal(parsed.messages[3].content, toolResult);
  assert.ok(!out.includes("chars]"));
});

test("the request-log budget still clips every string", () => {
  const out = serializeContent(
    distillRequest(messagesBody(toolResult)),
    DEBUG_BUDGET,
  );
  const parsed = JSON.parse(out) as {
    messages: Array<{ role: string; content: string }>;
  };
  const dropped = toolResult.length - 2_000;
  const clipped = parsed.messages[3].content;
  assert.equal(
    clipped,
    `${toolResult.slice(0, 2_000)}${truncationMarker(dropped)}`,
  );
});

test("an oversized trace payload shortens strings but never drops messages", () => {
  const big = "x".repeat(60_000);
  const body = {
    model: "m",
    messages: Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: big,
    })),
  };
  const out = serializeContent(distillRequest(body), TRACE_BUDGET);
  assert.ok(Buffer.byteLength(out) <= TRACE_BUDGET.maxBlob);
  const parsed = JSON.parse(out) as {
    messages: Array<{ content: string }>;
  };
  assert.equal(parsed.messages.length, 40);
  for (const m of parsed.messages) {
    assert.ok(m.content.length < big.length);
    assert.match(m.content, /…\[\+\d+ chars\]$/);
  }
});

test("trace capture preserves long tool descriptions when chat history exceeds the budget", () => {
  const description = "Retrieve custom metrics " + "details ".repeat(1_400);
  const messages = Array.from({ length: 500 }, () => ({
    role: "user",
    content: "x".repeat(3_000),
  }));
  const out = serializeContent(
    distillRequest({
      messages,
      tools: [{ type: "function", function: { name: "metrics", description } }],
    }),
    TRACE_BUDGET,
  );
  const parsed = JSON.parse(out);
  assert.ok(Buffer.byteLength(out) <= TRACE_BUDGET.maxBlob);
  assert.equal(parsed.tools[0].description, description);
  assert.equal(parsed.messages.length, messages.length);
  assert.match(parsed.messages[0].content, /…\[\+\d+ chars\]$/);
});

test("binary attachments are omitted instead of eating the budget", () => {
  const out = serializeContent(
    distillRequest({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "A".repeat(50_000),
              },
            },
          ],
        },
      ],
    }),
    TRACE_BUDGET,
  );
  assert.ok(out.includes("what is this"));
  assert.ok(out.length < 1_000);
  assert.ok(out.includes("<omitted>"));
});

test("streamed summaries keep text, tool arguments and the stop reason", () => {
  const summary = distillResponse({
    choices: [
      {
        message: {
          content: toolResult,
          tool_calls: [
            { function: { name: "read", arguments: '{"path":"a"}' } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
  assert.ok(summary);
  const out = serializeContent(summary, TRACE_BUDGET);
  const parsed = JSON.parse(out) as {
    text: string;
    toolCalls: Array<{ name: string; arguments: string }>;
    stopReason: string;
  };
  assert.equal(parsed.text, toolResult);
  assert.deepEqual(parsed.toolCalls, [
    { name: "read", arguments: '{"path":"a"}' },
  ]);
  assert.equal(parsed.stopReason, "tool_calls");
});
