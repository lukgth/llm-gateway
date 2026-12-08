import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestHandler } from "express";
import { closeDatabase, openDatabase } from "../../db";
import { getSettings } from "../../repo/settings";
import { registerSettingsRoutes } from "./settings";
import type { RouteCtx } from "./types";

test("admin tracing validates patches and reports the active exporter", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => closeDatabase(db));
  const routes = new Map<string, RequestHandler[]>();
  const r = Object.fromEntries(
    ["get", "put", "post"].map((method) => [
      method,
      (path: string, ...handlers: RequestHandler[]) =>
        routes.set(`${method.toUpperCase()} ${path}`, handlers),
    ]),
  );
  const requireAdmin: RequestHandler = (_req, _res, next) => next();
  const result = { ok: true, status: 200, detail: "accepted" };
  let reloads = 0;
  registerSettingsRoutes(
    {
      db,
      r,
      requireAdmin,
      bootstrap: { sessionTtlMs: 3600000 },
      broadcast() {},
      router: {
        reload() {
          reloads++;
        },
        tracingStatus: { enabled: true, sentSpans: 12 },
        async sendTestTrace() {
          return result;
        },
      },
    } as unknown as RouteCtx,
    {} as never,
  );
  const call = async (route: string, body?: unknown) => {
    const handlers = routes.get(route)!;
    assert.equal(handlers[0], requireAdmin);
    const response = {
      code: 200,
      body: undefined as unknown,
      status(code: number) {
        this.code = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
      },
    };
    await handlers[1]({ body } as never, response as never, () => {});
    return response;
  };
  for (const patch of [
    { otelSampleRate: 2 },
    { otelBackend: "zipkin" },
    { otelEndpoint: "nope" },
    { otelTimeoutMs: 30001 },
    { otelEndpoint: " " },
  ]) {
    assert.equal(
      (await call("PUT /settings", { otelEnabled: true, ...patch })).code,
      400,
    );
  }
  assert.equal(getSettings(db).otelEnabled, false);
  assert.equal(reloads, 0);
  // Enabling is rejected only when no endpoint exists anywhere: not in the
  // patch and not in the stored settings (the default ships a Langfuse URL,
  // so clear it first to exercise the stored-settings branch).
  await call("PUT /settings", { otelEndpoint: "" });
  assert.equal((await call("PUT /settings", { otelEnabled: true })).code, 400);
  await call("PUT /settings", { otelEndpoint: "https://collector.example" });
  assert.equal((await call("PUT /settings", { otelEnabled: true })).code, 200);
  const valid = await call("PUT /settings", {
    otelEnabled: true,
    otelBackend: "generic",
    otelEndpoint: " https://collector.example ",
    otelSampleRate: 0.5,
  });
  assert.equal(valid.code, 200);
  assert.equal(getSettings(db).otelEndpoint, "https://collector.example");
  assert.equal(getSettings(db).otelSampleRate, 0.5);
  assert.equal(reloads, 4);
  assert.deepEqual((await call("GET /settings/tracing")).body, {
    enabled: true,
    sentSpans: 12,
    endpoint: "https://collector.example/v1/traces",
  });
  assert.deepEqual((await call("POST /settings/tracing/test")).body, result);
});
