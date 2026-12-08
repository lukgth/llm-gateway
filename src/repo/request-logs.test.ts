import { test } from "node:test";
import assert from "node:assert/strict";
import type { Database as DB } from "better-sqlite3";
import { openDatabase, closeDatabase } from "../db";
import {
  insertRequestLog,
  listRequestLogs,
  lastUsedByKey,
  dashboardStats,
  throttleLogError,
} from "./request-logs";

// Insert a log row with an explicit ts + status so MAX(ts) ordering and the
// "any status counts as a use" rule can be asserted (insertRequestLog stamps
// ts=now, which can't distinguish rows within a test).
function insertAt(
  db: DB,
  providerId: string,
  keyHash: string | null,
  ts: string,
  status: number | null,
): void {
  db.prepare(
    `INSERT INTO request_logs (ts, provider_id, upstream_key_hash, status, stream)
     VALUES (?, ?, ?, ?, 0)`,
  ).run(ts, providerId, keyHash, status);
}

const base = {
  apiKeyId: null,
  apiKeyName: null,
  userId: null,
  model: "model",
  providerId: "provider",
  providerName: "Provider",
  upstreamModel: "upstream",
  status: 200,
  inputTokens: 1,
  outputTokens: 2,
  cachedTokens: null,
  latencyMs: 10,
  client: null,
  path: "/v1/messages",
  stream: false,
  error: null,
  debugRequest: null,
  debugResponse: null,
  costUsd: null,
};

test("request logs round-trip immutable upstream key mask without exposing hash", () => {
  const db = openDatabase(":memory:");
  try {
    insertRequestLog(db, {
      ...base,
      upstreamKeyHash: "secret-hash",
      upstreamKeyMask: "sk-ant…1234",
    });
    const [log] = listRequestLogs(db);
    assert.equal(log.upstreamKeyMask, "sk-ant…1234");
    assert.equal("upstreamKeyHash" in log, false);
    const stored = db
      .prepare(
        "SELECT upstream_key_hash, upstream_key_mask FROM request_logs WHERE id = ?",
      )
      .get(log.id) as Record<string, unknown>;
    assert.equal(stored.upstream_key_hash, "secret-hash");
    assert.equal(stored.upstream_key_mask, "sk-ant…1234");
  } finally {
    closeDatabase(db);
  }
});

test("request logs preserve null attribution for keyless/pre-attempt rows", () => {
  const db = openDatabase(":memory:");
  try {
    insertRequestLog(db, {
      ...base,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    const [log] = listRequestLogs(db);
    assert.equal(log.upstreamKeyMask, null);
  } finally {
    closeDatabase(db);
  }
});

test("lastUsedByKey returns the newest ts per key, any status, scoped to provider", () => {
  const db = openDatabase(":memory:");
  try {
    // Key A: two hits - the newest wins. Its newest is a 429, which still
    // counts as a use (the dashboard sorts by "last exercised", not success).
    insertAt(db, "p1", "hashA", "2026-07-20T10:00:00.000Z", 200);
    insertAt(db, "p1", "hashA", "2026-07-22T08:30:00.000Z", 429);
    // Key B: single older hit.
    insertAt(db, "p1", "hashB", "2026-07-21T12:00:00.000Z", 200);
    // A newer hit for the SAME hash under a different provider must not leak in.
    insertAt(db, "p2", "hashA", "2026-07-22T23:59:00.000Z", 200);
    // Null-hash rows (keyless / pre-attempt) are ignored.
    insertAt(db, "p1", null, "2026-07-22T09:00:00.000Z", 200);

    const map = lastUsedByKey(db, "p1");
    assert.equal(map.get("hashA"), "2026-07-22T08:30:00.000Z");
    assert.equal(map.get("hashB"), "2026-07-21T12:00:00.000Z");
    assert.equal(map.size, 2);
  } finally {
    closeDatabase(db);
  }
});

test("dashboardStats excludes throttle 503s from errors, 5xx band, and error rate", () => {
  const db = openDatabase(":memory:");
  try {
    const retryAt = Date.now() + 60_000;
    // 2 successes, 1 real 500, 1 gateway throttle 503 (marker-tagged).
    insertRequestLog(db, {
      ...base,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    insertRequestLog(db, {
      ...base,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    insertRequestLog(db, {
      ...base,
      status: 500,
      error: "boom",
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    insertRequestLog(db, {
      ...base,
      status: 503,
      error: throttleLogError(retryAt, "all 1 enabled key(s) rate-limited"),
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });

    const s = dashboardStats(db);
    assert.equal(s.requestsToday, 4);
    // Only the real 500 counts as an error; the throttle is excluded.
    assert.equal(s.requestsErrorToday, 1);
    assert.equal(s.throttledToday, 1);
    // 5xx band excludes the throttle (just the 500).
    assert.equal(s.statusBands.serverError, 1);
    // Error rate denominator drops the throttle: 1 error / (4 - 1) = 33.3%.
    assert.ok(
      Math.abs(s.errorRateToday - (1 / 3) * 100) < 0.01,
      `errorRate ${s.errorRateToday} not ~33.3`,
    );
  } finally {
    closeDatabase(db);
  }
});

test("dashboardStats excludes cached tokens from realized totals (top-level, byModel, byProvider)", () => {
  const db = openDatabase(":memory:");
  try {
    // Request 1: 1000 input (400 of which were cache hits), 200 output.
    // Realized = (1000 - 400) + 200 = 800.
    insertRequestLog(db, {
      ...base,
      model: "claude-opus",
      providerId: "anthropic-prod",
      providerName: "Anthropic",
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 400,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    // Request 2: no cache hits at all - realized = 100 + 50 = 150.
    insertRequestLog(db, {
      ...base,
      model: "claude-opus",
      providerId: "anthropic-prod",
      providerName: "Anthropic",
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: null,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });

    const s = dashboardStats(db);
    // Naive input+output would read 1350; the correct realized total is
    // 800 + 150 = 950 - cached tokens must not inflate the count.
    assert.equal(s.tokensToday, 950);
    assert.equal(s.inputTokensToday, 1100);
    assert.equal(s.cachedTokensToday, 400);
    assert.equal(s.cacheWriteTokensToday, 0);
    const model = s.byModel.find((m) => m.model === "claude-opus");
    assert.ok(model, "expected claude-opus in byModel");
    assert.equal(model!.tokens, 950);
    assert.equal(model!.cached, 400); // reported separately, not folded in
    assert.equal(model!.cacheWrite, 0);
    const provider = s.byProvider.find(
      (p) => p.providerId === "anthropic-prod",
    );
    assert.ok(provider, "expected anthropic-prod in byProvider");
    assert.equal(provider!.tokens, 950);
    assert.equal(provider!.cached, 400);
    assert.equal(provider!.cacheWrite, 0);
  } finally {
    closeDatabase(db);
  }
});

test("dashboardStats counts failed rows as requests but not as tokens or spend", () => {
  const db = openDatabase(":memory:");
  try {
    // Success: 100 input + 50 output, $0.50.
    insertRequestLog(db, {
      ...base,
      model: "claude-opus",
      providerId: "anthropic-prod",
      providerName: "Anthropic",
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.5,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    // Failure: historical rows still carry the pre-flight estimate in these
    // columns, and none of it may reach a total - but the request still counts.
    insertRequestLog(db, {
      ...base,
      model: "claude-opus",
      providerId: "anthropic-prod",
      providerName: "Anthropic",
      status: 502,
      inputTokens: 99_999,
      outputTokens: 0,
      costUsd: 9.99,
      error: "upstream unreachable",
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });

    const s = dashboardStats(db);
    assert.equal(s.requestsToday, 2);
    assert.equal(s.tokensToday, 150);
    assert.equal(s.inputTokensToday, 100);
    assert.equal(s.costUsdToday, 0.5);
    const model = s.byModel.find((m) => m.model === "claude-opus");
    assert.ok(model, "expected claude-opus in byModel");
    assert.equal(model!.requests, 2);
    assert.equal(model!.tokens, 150);
    assert.equal(model!.costUsd, 0.5);
    const provider = s.byProvider.find(
      (p) => p.providerId === "anthropic-prod",
    );
    assert.ok(provider, "expected anthropic-prod in byProvider");
    assert.equal(provider!.requests, 2);
    assert.equal(provider!.tokens, 150);
    assert.equal(provider!.costUsd, 0.5);
  } finally {
    closeDatabase(db);
  }
});

test("dashboardStats never goes negative when cached exceeds input (defensive floor)", () => {
  const db = openDatabase(":memory:");
  try {
    // Malformed/unexpected upstream data: cached > input. Realized input
    // must floor at 0, not go negative and understate the output-only cost.
    insertRequestLog(db, {
      ...base,
      inputTokens: 50,
      outputTokens: 30,
      cachedTokens: 80,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    const s = dashboardStats(db);
    // realized input = max(0, 50 - 80) = 0; total = 0 + 30 = 30.
    assert.equal(s.tokensToday, 30);
  } finally {
    closeDatabase(db);
  }
});

test("dashboardStats excludes cache reads and writes from realized totals", () => {
  const db = openDatabase(":memory:");
  try {
    // 1000 input (600 reads + 200 writes) + 100 output -> 300 realized.
    insertRequestLog(db, {
      ...base,
      model: "claude-opus",
      providerId: "anthropic-prod",
      providerName: "Anthropic",
      inputTokens: 1000,
      outputTokens: 100,
      cachedTokens: 600,
      cacheWriteTokens: 200,
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    const s = dashboardStats(db);
    assert.equal(s.tokensToday, 300);
    assert.equal(s.cachedTokensToday, 600);
    assert.equal(s.cacheWriteTokensToday, 200);
    assert.equal(s.byModel[0]?.tokens, 300);
    assert.equal(s.byModel[0]?.cached, 600);
    assert.equal(s.byModel[0]?.cacheWrite, 200);
    const logged = listRequestLogs(db)[0];
    assert.equal(logged?.inputTokens, 1000);
    assert.equal(logged?.cachedTokens, 600);
    assert.equal(logged?.cacheWriteTokens, 200);
  } finally {
    closeDatabase(db);
  }
});

test("a genuine upstream 503 (no marker) still counts as a server error", () => {
  const db = openDatabase(":memory:");
  try {
    insertRequestLog(db, {
      ...base,
      status: 503,
      error: "upstream 503", // NOT the throttle marker
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    const s = dashboardStats(db);
    assert.equal(s.requestsErrorToday, 1);
    assert.equal(s.throttledToday, 0);
    assert.equal(s.statusBands.serverError, 1);
    // And the mapped row is NOT flagged as a throttle.
    assert.equal(listRequestLogs(db)[0]?.throttled ?? false, false);
  } finally {
    closeDatabase(db);
  }
});

test("listRequestLogs maps a throttle 503 to throttled + retryAt", () => {
  const db = openDatabase(":memory:");
  try {
    const retryAt = Date.now() + 30_000;
    insertRequestLog(db, {
      ...base,
      status: 503,
      error: throttleLogError(retryAt, "all keys rate-limited"),
      upstreamKeyHash: null,
      upstreamKeyMask: null,
    });
    const [row] = listRequestLogs(db);
    assert.equal(row.throttled, true);
    // Millisecond epoch round-trips (throttleLogError rounds to whole ms).
    assert.equal(row.retryAt, Math.round(retryAt));
  } finally {
    closeDatabase(db);
  }
});
