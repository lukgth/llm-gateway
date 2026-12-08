// Auth (login/check), overview/stats, and settings routes.

import type { AdminAuth } from "../../auth/admin-auth";
import {
  changeAdminPassword,
  login as adminLogin,
} from "../../auth/admin-auth";
import { dashboardStats } from "../../repo/request-logs";
import { totalUsageHistory, hourlyUsageHistory } from "../../repo/usage";
import { listProviders } from "../../repo/providers";
import { listModels } from "../../repo/models";
import { listApiKeys } from "../../repo/api-keys";
import { getSettings, saveSettings } from "../../repo/settings";
import { listWebProviders } from "../../web-tools/backends";
import { resolveTarget, tracingConfigFromSettings } from "../../tracing/otlp";
import type { Settings } from "../../types";
import type { RouteCtx } from "./types";
import { bad } from "./respond";

export function registerSettingsRoutes(ctx: RouteCtx, auth: AdminAuth): void {
  const { db, router, r, requireAdmin, broadcast, bootstrap } = ctx;

  // --- auth ---
  r.post("/auth/login", (req, res) => {
    const password = (req.body as { password?: string })?.password;
    if (!password)
      return res.status(400).json({ error: { message: "password required" } });
    const token = adminLogin(db, auth, password);
    if (!token)
      return res.status(401).json({ error: { message: "Invalid password" } });
    res.json({ token });
  });

  r.get("/auth/check", requireAdmin, (_req, res) => res.json({ ok: true }));

  // --- overview / stats ---
  r.get("/overview", requireAdmin, (_req, res) => {
    res.json({
      stats: dashboardStats(db),
      usageHistory: totalUsageHistory(db, 14),
      hourlyUsage: hourlyUsageHistory(db, 24),
      providers: listProviders(db).length,
      models: listModels(db).length,
      keys: listApiKeys(db).filter((k) => k.enabled).length,
    });
  });

  // --- settings ---
  // Public settings shape: never expose adminPasswordHash / jwtSecret.
  const publicSettings = () => {
    const s = getSettings(db);
    return {
      modelPrefix: s.modelPrefix,
      exposePrefix: s.exposePrefix,
      exposeExempt: s.exposeExempt,
      allowUnknown: s.allowUnknown,
      defaultMaxOutputTokens: s.defaultMaxOutputTokens,
      ssePingInterval: s.ssePingInterval,
      requestLogRetentionDays: s.requestLogRetentionDays,
      debugLogging: s.debugLogging,
      providerHeaderEnabled: s.providerHeaderEnabled,
      webToolsEnabled: s.webToolsEnabled,
      webToolsProvider: s.webToolsProvider,
      webProviderBaseUrl: s.webProviderBaseUrl,
      webProviderApiKey: s.webProviderApiKey,
      otelEnabled: s.otelEnabled,
      otelBackend: s.otelBackend,
      otelEndpoint: s.otelEndpoint,
      otelPublicKey: s.otelPublicKey,
      otelSecretKey: s.otelSecretKey,
      otelEnvironment: s.otelEnvironment,
      otelSampleRate: s.otelSampleRate,
      otelCaptureContent: s.otelCaptureContent,
      otelServiceName: s.otelServiceName,
      otelTimeoutMs: s.otelTimeoutMs,
      disabledApiKeyMessage: s.disabledApiKeyMessage,
      bootstrap: {
        port: bootstrap.port,
        dataDir: bootstrap.dataDir,
        dbPath: bootstrap.dbPath,
        webDistDir: bootstrap.webDistDir,
        webBasePath: bootstrap.webBasePath,
        sessionTtlHours: bootstrap.sessionTtlMs / 3_600_000,
        corsOrigin: bootstrap.corsOrigin,
        configPath: bootstrap.configPath,
      },
      // Registered web-provider ids the UI can pick from.
      webProviders: listWebProviders(),
    };
  };

  r.get("/settings", requireAdmin, (_req, res) => {
    res.json(publicSettings());
  });

  r.put("/settings", requireAdmin, (req, res) => {
    const body = req.body as Partial<Settings>;
    const patch: Partial<Settings> = {};
    if (typeof body.modelPrefix === "string")
      patch.modelPrefix = body.modelPrefix;
    if (typeof body.exposePrefix === "string")
      patch.exposePrefix = body.exposePrefix;
    if (Array.isArray(body.exposeExempt))
      patch.exposeExempt = body.exposeExempt;
    if (typeof body.allowUnknown === "boolean")
      patch.allowUnknown = body.allowUnknown;
    if (typeof body.defaultMaxOutputTokens === "number")
      patch.defaultMaxOutputTokens = body.defaultMaxOutputTokens;
    if (typeof body.ssePingInterval === "number")
      patch.ssePingInterval = body.ssePingInterval;
    if (typeof body.requestLogRetentionDays === "number")
      patch.requestLogRetentionDays = body.requestLogRetentionDays;
    if (typeof body.debugLogging === "boolean")
      patch.debugLogging = body.debugLogging;
    if (typeof body.providerHeaderEnabled === "boolean")
      patch.providerHeaderEnabled = body.providerHeaderEnabled;
    if (typeof body.webToolsEnabled === "boolean")
      patch.webToolsEnabled = body.webToolsEnabled;
    if (typeof body.webToolsProvider === "string")
      patch.webToolsProvider = body.webToolsProvider;
    if (typeof body.webProviderBaseUrl === "string")
      patch.webProviderBaseUrl = body.webProviderBaseUrl;
    if (typeof body.webProviderApiKey === "string")
      patch.webProviderApiKey = body.webProviderApiKey;
    if (typeof body.disabledApiKeyMessage === "string") {
      if (body.disabledApiKeyMessage.length > 2000)
        return res.status(400).json({
          error: {
            message: "disabled API key message must be at most 2000 characters",
          },
        });
      patch.disabledApiKeyMessage = body.disabledApiKeyMessage.trim();
    }
    for (const key of ["otelEnabled", "otelCaptureContent"] as const) {
      if (typeof body[key] === "boolean") patch[key] = body[key];
    }
    for (const key of ["otelPublicKey", "otelSecretKey"] as const) {
      if (typeof body[key] === "string") patch[key] = body[key];
    }
    for (const key of ["otelEnvironment", "otelServiceName"] as const) {
      if (typeof body[key] === "string") patch[key] = body[key].trim();
    }
    if (body.otelBackend !== undefined) {
      if (body.otelBackend !== "langfuse" && body.otelBackend !== "generic") {
        return res
          .status(400)
          .json({
            error: { message: "otelBackend must be langfuse or generic" },
          });
      }
      patch.otelBackend = body.otelBackend;
    }
    for (const [key, min, max] of [
      ["otelSampleRate", 0, 1],
      ["otelTimeoutMs", 500, 30000],
    ] as const) {
      const value = body[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < min || value > max) {
        return res
          .status(400)
          .json({
            error: { message: `${key} must be between ${min} and ${max}` },
          });
      }
      patch[key] = value;
    }
    if (typeof body.otelEndpoint === "string") {
      const endpoint = body.otelEndpoint.trim();
      if (endpoint) {
        try {
          const { protocol } = new URL(endpoint);
          if (protocol !== "http:" && protocol !== "https:") throw new Error();
        } catch {
          return res
            .status(400)
            .json({
              error: { message: "otelEndpoint must be an http(s) URL" },
            });
        }
      }
      // Otherwise the periodic flush would retry "OTLP endpoint is empty"
      // forever: resolveTarget throws, the error classifies as retryable, and
      // the batch requeues with backoff until the queue sheds.
      const effective =
        body.otelEnabled !== undefined
          ? body.otelEnabled === true
          : getSettings(db).otelEnabled === true;
      if (effective && !endpoint) {
        return res
          .status(400)
          .json({
            error: {
              message: "otelEndpoint is required when trace export is enabled",
            },
          });
      }
      patch.otelEndpoint = endpoint;
    }
    if (
      body.otelEnabled === true &&
      (patch.otelEndpoint ?? getSettings(db).otelEndpoint ?? "").trim() === ""
    ) {
      return res
        .status(400)
        .json({
          error: {
            message: "otelEndpoint is required when trace export is enabled",
          },
        });
    }
    saveSettings(db, patch);
    router.reload();
    broadcast(["settings", "overview"], "settings:update");
    res.json(publicSettings());
  });

  r.get("/settings/tracing", requireAdmin, (_req, res) => {
    const cfg = tracingConfigFromSettings(getSettings(db));
    let endpoint: string | null = null;
    if (cfg.endpoint.trim()) {
      try {
        endpoint = resolveTarget(cfg).url;
      } catch {
        /* Invalid stored endpoint. */
      }
    }
    res.json({ ...router.tracingStatus, endpoint });
  });

  r.post("/settings/tracing/test", requireAdmin, async (_req, res) => {
    res.json(await router.sendTestTrace());
  });

  r.post("/settings/password", requireAdmin, (req, res) => {
    try {
      const pw = (req.body as { password?: string })?.password;
      if (!pw) throw new Error("password required");
      changeAdminPassword(db, pw);
      res.json({ ok: true });
    } catch (e) {
      bad(res, e);
    }
  });
}
