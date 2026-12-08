// Multi-provider forwarding engine with wire-format conversion.
//
// For each proxied request the engine walks the resolved model's fallback
// chain (ordered provider links). For each provider it computes a "route":
// which endpoint to hit and whether the gateway must convert between the
// client's wire format (Anthropic Messages / OpenAI Chat / OpenAI Responses)
// and the provider's endpoint format. Providers flagged `nativeConversion`
// accept the client's request as-is (the provider converts internally, e.g.
// LiteLLM/9router); otherwise the gateway translates request + response.
//
// Per provider, it retries up to `retryAttempts`, round-robin rotating the
// provider's API keys between attempts. The first 2xx commits the response.
// On a committed 2xx the thinking/responses/anthropic-openai transforms are
// applied (streaming SSE is piped through transform streams; non-streaming
// JSON is buffered + converted). Every request is logged, and per-key usage
// is reconciled with the upstream-reported actual token count and attributed
// to (key, model, provider) in usage_breakdown.

import http from "http";
import https from "https";
import { URL } from "url";
import { pipeline as streamPipeline, PassThrough } from "stream";
import { collectResponsesSse } from "../formats/sse/responses-collector";
import { collectChatSse } from "../formats/sse/chat-collector";
import type { IncomingHttpHeaders, IncomingMessage } from "http";
import type { Request, Response } from "express";
import type { Database as DB } from "better-sqlite3";
import type { Logger } from "../logger";
import type { Model, Provider } from "../types";
import { dispatchAgent } from "./proxy-agent";
import { zenTlsAgent } from "../providers/opencode-tls/agent";
import { buildUpstreamUrl, hostFromUrl } from "./url";
import {
  adapterForProvider,
  wireFmtOf,
  endsWithKnownSuffix,
  familyDefaultTransforms,
  applyAuthHeaders,
  type EndpointRoute,
  type BuiltRequest,
} from "../providers";
import { getProviderModel } from "../repo/provider-models";
import {
  getProviderKeyByHash,
  listEnabledCredentials,
  maskProviderKey,
  updateProviderKey,
  countProviderKeys,
} from "../repo/provider-keys";
import {
  modelTransformBags,
  dropOverriddenDefaults,
} from "../formats/transforms";
import {
  KeyHealthStore,
  parseRateLimitHint,
  AUTH_FAIL_STATUS,
  NO_CREDIT_STATUS,
  hashKey,
  type KeyPick,
} from "./key-health";
import { ThinkingConverter } from "../formats/thinking";
import {
  buildTransformPlan,
  applyBodyTransforms,
  type TransformCtx,
} from "../formats/pipeline";
import { collectDefaults } from "../formats/transforms/defaults";
import {
  ANTHROPIC_PING_EVENT,
  ANTHROPIC_PING_INTERVAL_MS,
  SsePingKeepAlive,
} from "./sse-ping";
import { SseTerminalDetector, SseUsageObserver } from "./sse-usage";
import { requestJson, type JsonResponse } from "./http";
import { detectWebTools } from "../web-tools/tools";
import { runWebToolLoop, type LoopResult } from "../web-tools/loop";
import { getWebProvider, DEFAULT_PROVIDER } from "../web-tools/backends";
import { chatRequestToMessages } from "../formats/converters/chat-messages";
import { stripInvisible } from "../utils";
import { readResponseUsage } from "../formats/tokens";
import { listProviders } from "../repo/providers";
import { appendAttempt, buildTraceSpans } from "../tracing/span";
import type { TraceSink } from "../tracing/types";
import { addUsage, subtractUsage, addBreakdown } from "../repo/usage";
import {
  insertRequestLog,
  throttleLogError,
  THROTTLE_MARKER,
} from "../repo/request-logs";
import {
  getPricingByAlias,
  computeCostUsd,
  computeCostBreakdownUsd,
} from "../repo/pricing";
import { upsertUnifiedUsage } from "../repo/provider-key-usage";
import {
  filterUnifiedRateLimitHeaders,
  filterStandardRateLimitHeaders,
} from "../services/anthropic/unified-usage";
import {
  classifyAnthropicRateLimit,
  type RateLimitScope,
} from "../services/anthropic/rate-limit-scope";
import type { RateLimitHint } from "./key-health";
import type { ProviderCredentialService } from "../services/provider-credentials";
import { providerAuthIntegration } from "../services/provider-auth/registry";
import {
  isClaudeCodeUsageCreditsError,
  isClaudeCodeModelCreditsError,
  isAnthropicCreditBalanceError,
  isAnthropicAccountAuthError,
} from "../services/anthropic/usage-credits";
import {
  clineRetryDelayMs,
  isClineFreeLimitError,
} from "../providers/clinefree";
import { codexRetryDelayMs, isCodexUsageLimitError } from "../providers/codex";
import {
  isOpencodeFreeTierRefusal,
  needsOpenCodeFreeTierTransport,
} from "../providers/opencode";
import {
  contextWindowLimit,
  countInputTokens,
} from "../services/anthropic/count-tokens";
import { logUpstreamNon2xx } from "./engine-support/log-upstream-error";
import { emptyUpstreamResponseReason } from "./engine-support/empty-response";
import {
  DEBUG_BUDGET,
  TRACE_BUDGET,
  distillRequest,
  serializeContent,
  type ContentBudget,
  type ResponseSummary,
} from "./debug-capture";
import type {
  ChainEntry,
  Route,
  AttemptResult,
  StreamUsageLike,
} from "./engine-support/types";
import {
  HOP_BY_HOP,
  RETRY_STATUS,
  MAX_BUFFER_BYTES,
  pathFmt,
  makeResolve,
  safeCaptureResponse,
  shortId,
  isEventStream,
  isJson,
  filteredHeaders,
  finalizeResponseHeaders,
  seedResponseHeaders,
  bareResponseHeaders,
  stampProviderHeader,
  PROVIDER_HEADER,
  providerHeaderValue,
  readErrorBody,
  decompressStream,
  sleep,
} from "./engine-support/utils";

export type { ForwardContext } from "./engine-support/types";
import type {
  AttemptTiming,
  ForwardContext,
  RequestOutcome,
} from "./engine-support/types";

// A Claude Code long-context usage-credits 429 rotates to a different key
// WITHOUT spending a normal retry attempt (it's the key's subscription plan,
// not a fault). This bounds that free rotation so a pathological pool can't spin
// forever - in practice the loop stops much sooner, the moment every enabled key
// has returned the credits 429. Hit the cap → fail the provider over cleanly.
const MAX_CREDIT_ROTATIONS = 100;

// An Anthropic "credit balance too low" 400 means the account is out of
// prepaid funds - not transient like a 429, so cool the key down hard to
// avoid burning attempts on it, but keep it in the pool (a top-up makes it
// usable again with no restart needed).
const CREDIT_BALANCE_COOLDOWN_MS = 60 * 60 * 1000;

async function readBufferedSse(
  upRes: IncomingMessage,
  format: "chat" | "responses",
): Promise<Record<string, unknown>> {
  const text = await readErrorBody(upRes, MAX_BUFFER_BYTES);
  if (Buffer.byteLength(text) >= MAX_BUFFER_BYTES)
    throw new Error(
      `upstream ${format === "chat" ? "Chat Completions" : "Responses"} stream too large`,
    );
  return format === "chat" ? collectChatSse(text) : collectResponsesSse(text);
}

export class ForwardingEngine {
  private readonly keyHealth: KeyHealthStore;
  /** Whether committed responses carry `x-gateway-provider`. Mirrors the
   *  providerHeaderEnabled setting; kept in sync by GatewayRouter.reload(). */
  private providerHeaderEnabled = false;
  private traceSink: TraceSink | null = null;

  constructor(
    private readonly db: DB,
    private readonly logger: Logger,
    private readonly thinking: ThinkingConverter,
    private readonly ssePingInterval: number,
    private readonly providerCredentials?: ProviderCredentialService,
  ) {
    this.keyHealth = new KeyHealthStore(db);
  }

  // SSE keepalive interval (ms) for callers that emit their own stream (e.g. the
  // web-tool loop, which writes a synthetic SSE response directly). 0 disables.
  get pingInterval(): number {
    return this.ssePingInterval;
  }

  /** Apply the providerHeaderEnabled setting to new responses. */
  setProviderHeaderEnabled(enabled: boolean): void {
    this.providerHeaderEnabled = enabled;
  }

  setTraceSink(sink: TraceSink | null): void {
    this.traceSink = sink;
  }

  /** Stamp the serving provider's name onto a final response-header table,
   *  unless the operator disabled the header in settings. */
  private stampProvider(
    headers: Record<string, string | string[]>,
    provider: Provider,
  ): Record<string, string | string[]> {
    if (this.providerHeaderEnabled) stampProviderHeader(headers, provider);
    return headers;
  }

  clearAllRateLimits(): {
    keysCleared: number;
    modelCooldownsCleared: number;
  } {
    return this.keyHealth.clearAllRateLimits();
  }

  clearAllModelKeyPairs(): {
    stickyCleared: number;
    affinityCleared: number;
    classAffinityCleared: number;
    creditProvenCleared: number;
  } {
    return this.keyHealth.clearAllModelKeyPairs();
  }

  // Health-aware key pick using the SAME live rotation/health state a real
  // request would get (this.keyHealth is shared with the forward() path) -
  // for the admin "Test connection" probe, so the reported key isn't a fake
  // stand-in but the actual next-in-line pick (skips cooling-down/auth-failed
  // keys, honors model affinity). Like a real select(), this DOES advance the
  // round-robin cursor - a test click consumes a rotation slot exactly like a
  // real request would, so back-to-back tests cycle through the pool instead
  // of always reporting the same key. It does NOT call recordSuccess/
  // recordFailure/markAuthFailed - the probe itself does its own HTTP call and
  // reports its own status, not through the key-health feedback loop. Returns
  // null only when the provider has no keys at all.
  pickKeyForTest(
    providerId: string,
    keys: string[],
    model: string | null,
  ): KeyPick | null {
    return this.keyHealth.select(providerId, keys, model, new Set());
  }

  // A key just got a real auth failure (401/403) from upstream - it's dead,
  // not just cooling down. Beyond keyHealth's in-memory/health-table flag
  // (which only affects THIS process's rotation), persistently disable the
  // provider_keys row so it drops out of `listEnabledCredentials` for every
  // future request AND out of the usage report's `visibleKeys` filter
  // (src/admin/routes/usage-report.ts skips `!enabled` keys) - the operator
  // re-enables it manually once the credential is fixed/rotated.
  private disableDeadKey(
    providerId: string,
    keyHash: string,
    status: number,
  ): void {
    try {
      const row = getProviderKeyByHash(this.db, providerId, keyHash);
      if (!row || !row.enabled) return;
      updateProviderKey(this.db, row.id, {
        enabled: false,
        metadata: {
          ...row.metadata,
          disabledReason: `auth failure (${status})`,
          disabledAt: new Date().toISOString(),
        },
      });
      this.logger.warn("provider_key_disabled", {
        provider: providerId,
        keyMask: maskProviderKey(row.credential),
        status,
      });
    } catch (err) {
      this.logger.warn("disable_dead_key_failed", {
        provider: providerId,
        err: (err as Error).message,
      });
    }
  }

  // --- chain + route --------------------------------------------------------

  private buildChain(model: Model | null): ChainEntry[] {
    if (!model) return [];
    const enabledProviders = new Map(
      listProviders(this.db, false).map((p) => [p.id, p]),
    );
    const chain: ChainEntry[] = [];
    for (const link of model.providers) {
      if (!link.enabled) continue;
      const provider = enabledProviders.get(link.providerId);
      if (!provider || !provider.enabled) continue;
      // Resolve the imported provider-model this hop references, for its base
      // context window + per-model transforms. Link overrides win over the base.
      const imported = getProviderModel(
        this.db,
        provider.id,
        link.upstreamModel,
      );
      chain.push({
        provider,
        upstreamModel: link.upstreamModel,
        endpoint: link.endpoint ?? null,
        contextWindow: link.contextWindow ?? imported?.contextWindow ?? null,
        maxOutputTokens:
          link.maxOutputTokens ??
          imported?.maxOutputTokens ??
          model.maxOutputTokens ??
          null,
        // Family default transforms form an always-on BASE layer; the imported
        // model's own transforms override by (id, phase). Even a model with no
        // configured transforms gets its family's sensible defaults. Kept
        // separate from ownTransforms so buildRoute can place family defaults
        // BEFORE the adapter's own transform stack and own transforms AFTER.
        familyTransforms: dropOverriddenDefaults(
          familyDefaultTransforms(provider),
          imported?.transforms ?? [],
        ),
        ownTransforms: imported?.transforms ?? [],
      });
    }
    if (chain.length === 0) {
      for (const provider of enabledProviders.values())
        chain.push({
          provider,
          upstreamModel: model.alias,
          endpoint: null,
          contextWindow: null,
          maxOutputTokens: model.maxOutputTokens ?? null,
          familyTransforms: familyDefaultTransforms(provider),
          ownTransforms: [],
        });
    }

    return chain;
  }

  // Build the conversion plan for one attempt. Delegates the endpoint + native
  // format decision to the provider's adapter, then composes the ordered
  // transform stages (built-in format conversion + adapter-custom transforms)
  // via formats/pipeline. `onStage` logs the declared pipeline when debug is on.
  private buildRoute(
    clientPath: string,
    entry: ChainEntry,
    reqId?: string,
    alias?: string,
  ): Route {
    const { provider, endpoint } = entry;
    const clientFmt = pathFmt(clientPath) ?? "chat";
    const adapter = adapterForProvider(provider);

    // nativeConversion: the provider accepts all three wire formats and converts
    // to its model internally. The per-hop endpoint chooses WHICH format the
    // gateway hands it - the gateway still converts client -> picked format, then
    // the provider does the rest. "Auto" (no per-link endpoint) forwards the
    // client's own format + path unchanged (no gateway conversion).
    const endpointPlan: EndpointRoute = provider.nativeConversion
      ? endpoint && endsWithKnownSuffix(endpoint)
        ? {
            forwardPath: endpoint,
            endpointKind: wireFmtOf(endpoint, clientFmt),
            providerFmt: wireFmtOf(endpoint, clientFmt),
          }
        : {
            forwardPath: clientPath.split("?")[0],
            endpointKind: clientFmt,
            providerFmt: clientFmt,
          }
      : adapter.routeFor(clientFmt, provider, endpoint, entry.upstreamModel);

    const xctx: TransformCtx = {
      provider,
      clientFmt,
      providerFmt: endpointPlan.providerFmt,
      alias,
      upstreamModel: entry.upstreamModel,
      maxOutputTokens: entry.maxOutputTokens,
      state: {},
    };

    // reqId is supplied only when debug logging is on, so its presence gates the
    // per-stage trace (zero cost otherwise).
    const onStage = reqId
      ? (dir: string, name: string) =>
          this.logger.transform(dir, name, {
            provider: provider.id,
            fmt: `${clientFmt}->${endpointPlan.providerFmt}`,
            reqId,
          })
      : undefined;

    // Compose the pipeline's custom stages. Every stage is either format-tagged
    // (placed by buildTransformPlan relative to the wire conversion) or untagged
    // (placed post, historical). Sources, in order:
    //   1. default transforms: the all-provider registry (anthropic hooks,
    //      thinking) - declared in formats/transforms/defaults, each format-
    //      tagged so it lands in the right slot for this hop.
    //   2. family transforms: the provider family's library-backed defaults
    //      (e.g. anthropic-cache), minus anything the model overrides - runs
    //      BEFORE the adapter's own stack so e.g. prompt-caching breakpoints
    //      are in place before an adapter-specific stage (like the
    //      claude-code hooks) inspects/rewrites the body.
    //   3. adapter transforms: the provider adapter's own tagged/untagged
    //      stages (e.g. claude-code's no-op framework).
    //   4. model transforms: the model's own overrides/additions - last, so an
    //      operator's explicit per-model customization always has the final
    //      say over both the family default and the adapter's stack.
    const defaults = collectDefaults({
      thinking: this.thinking,
      providerFmt: endpointPlan.providerFmt,
    });
    const familyBag = modelTransformBags(entry.familyTransforms);
    const adapterBag = adapter.transforms(provider);
    const ownBag = modelTransformBags(entry.ownTransforms);
    const extra = {
      request: [
        ...defaults.request,
        ...familyBag.request,
        ...(adapterBag.request ?? []),
        ...ownBag.request,
      ],
      response: [
        ...defaults.response,
        ...familyBag.response,
        ...(adapterBag.response ?? []),
        ...ownBag.response,
      ],
      stream: [...defaults.stream, ...(adapterBag.stream ?? [])],
    };

    const plan = buildTransformPlan(clientFmt, endpointPlan, extra, onStage);

    return {
      forwardPath: plan.forwardPath,
      endpointKind: endpointPlan.endpointKind,
      providerFmt: plan.providerFmt,
      clientFmt,
      convert: clientFmt !== plan.providerFmt,
      request: plan.request,
      response: plan.response,
      stream: plan.stream,
      streamBridged: plan.stream.some((s) => s.name.startsWith("stream:")),
      xctx,
      unsupported: plan.unsupported,
      // Phase-2 builder: assembles the outbound request after conversion.
      adapter,
    };
  }

  // --- forward ---------------------------------------------------------------

  async forward(
    req: Request,
    res: Response,
    ctx: ForwardContext,
  ): Promise<void> {
    const startedAt = Date.now();
    ctx.observation = { failedOver: false };
    // Distill the client request once, up front, from the already-parsed body
    // (no extra buffering). Captured for every attempt's log row. When debug is
    // on, stamp a short correlation id that enables the per-transformation trace.
    if (ctx.debug) ctx.reqId = shortId();
    ctx.capture = ctx.debug || ctx.trace?.captureContent === true;
    if (ctx.capture) {
      try {
        ctx.debugRequest = distillRequest(ctx.requestBody);
      } catch {
        ctx.debugRequest = null;
      }
    }

    // Firecrawl-backed web tools: if enabled and this request asks for the hosted
    // web_search / web_fetch tools, hand the whole request to the agent loop (which
    // the gateway runs itself) instead of a single proxied turn. Detection is
    // format-agnostic (tool defs in Messages OR Chat shape - a Claude model behind
    // an OpenAI-type client), so both Messages and Chat clients qualify; the loop
    // works in Messages shape internally and emits back in the client's format.
    // Responses clients (`input`, not `messages`) fall through to the normal proxy.
    const clientFmt = pathFmt(ctx.clientPath);
    if (
      ctx.webTools?.enabled &&
      (clientFmt === "messages" || clientFmt === "chat") &&
      this.hasWebTools(ctx.requestBody)
    ) {
      await this.forwardWebToolLoop(req, res, ctx, startedAt);
      return;
    }

    let chain: ChainEntry[];
    try {
      chain = this.buildChain(ctx.resolvedModel);
    } catch (err) {
      // A DB read while building the chain failed (e.g. SQLITE_BUSY). Fail the
      // request cleanly instead of letting the rejection escape to a 500.
      this.logger.error("build_chain_failed", { err: (err as Error).message });
      this.finish502(res, "Gateway could not resolve the provider chain.");
      // No usage can be observed - release the projected debit now.
      this.settleUsage(ctx, null, {});
      this.recordLog(
        ctx,
        null,
        null,
        502,
        null,
        null,
        null,
        null,
        `build chain failed: ${(err as Error).message}`,
        startedAt,
      );
      return;
    }
    if (chain.length === 0) {
      this.logger.error("no_providers", { model: ctx.alias });
      this.finish502(res, "No provider is configured for this model.");
      // No usage can be observed - release the projected debit now.
      this.settleUsage(ctx, null, {});
      this.recordLog(
        ctx,
        null,
        null,
        502,
        null,
        null,
        null,
        null,
        "no providers",
        startedAt,
      );
      return;
    }

    let lastReason = "no attempts";
    let first: ChainEntry | null = null;
    // Soonest epoch-ms at which ANY hop's key pool frees up, folded across every
    // hop that failed over purely because all its keys were rate-limited (not
    // auth-failed/dead). When the whole chain is exhausted this way it's a
    // temporary condition, not a hard error: forward() ends with 503 +
    // Retry-After pointing here, rather than a generic 502. Stays null if any
    // exhaustion was for a non-rate-limit reason (dead keys, build failures).
    let earliestRetryAt: number | null = null;
    const foldRetryAt = (at: number | null): void => {
      if (at && at > Date.now()) {
        earliestRetryAt =
          earliestRetryAt === null ? at : Math.min(earliestRetryAt, at);
      }
    };
    for (const entry of chain) {
      ctx.observation.failedOver = first !== null;
      if (!first) first = entry;
      let route: Route;
      try {
        route = this.buildRoute(ctx.clientPath, entry, ctx.reqId, ctx.alias);
      } catch (err) {
        // A bespoke adapter or transform threw while building the plan. Treat it
        // like an unsupported hop and fall over to the next provider.
        lastReason = `route build failed: ${(err as Error).message}`;
        this.logger.warn("route_build_failed", {
          provider: entry.provider.id,
          model: entry.upstreamModel,
          err: (err as Error).message,
        });
        continue;
      }
      if (route.unsupported) {
        lastReason = route.unsupported;
        this.logger.warn("conversion_unsupported", {
          provider: entry.provider.id,
          model: entry.upstreamModel,
          detail: lastReason,
        });
        continue; // try the next provider in the chain
      }
      // Attempt budget: at least the provider's configured retries, but widened
      // so a multi-key provider can fail a rate-limited/auth-failed key over to
      // a healthy one within this request (bounded by the key count).
      const requiresManagedAuth =
        !!entry.provider.catalogId &&
        !!providerAuthIntegration(entry.provider.catalogId);
      // Managed credentials enter key health only as stable, non-secret row
      // identities. Decrypt and refresh only the account selected for an attempt.
      const providerKeys = requiresManagedAuth
        ? (this.providerCredentials?.candidates(entry.provider.id) ?? [])
        : listEnabledCredentials(this.db, entry.provider.id);
      if (requiresManagedAuth && providerKeys.length === 0) {
        lastReason = "managed authentication is not connected";
        this.logger.warn("provider_auth_unavailable", {
          provider: entry.provider.id,
          model: entry.upstreamModel,
          err: lastReason,
        });
        continue;
      }
      // Every configured key for this provider is disabled (auth-failed or
      // manually turned off) - NOT the same as a genuinely keyless provider
      // (0 keys ever configured), which intentionally forwards the client's
      // own auth (see buildHeaders). Attempting anyway here would silently
      // leak the client's credentials upstream to a provider that expects
      // gateway-held auth. Log clearly and fail this provider over instead.
      if (providerKeys.length === 0) {
        const total = countProviderKeys(this.db, entry.provider.id).total;
        if (total > 0) {
          lastReason = `all ${total} key(s) dead (auth-failed/disabled)`;
          this.logger.warn("provider_keys_exhausted", {
            provider: entry.provider.id,
            model: entry.upstreamModel,
            totalKeys: total,
            failover:
              entry === chain[chain.length - 1] ? "exhausted" : "next-provider",
          });
          continue; // try the next provider in the chain
        }
      }
      const usable = this.keyHealth.usableCount(
        entry.provider.id,
        providerKeys,
        entry.upstreamModel,
      );
      if (providerKeys.length > 0 && usable === 0) {
        const nextReadyAt = this.keyHealth.nextReadyAt(
          entry.provider.id,
          providerKeys,
          entry.upstreamModel,
        );
        lastReason = nextReadyAt
          ? `all ${providerKeys.length} enabled key(s) rate-limited until ${new Date(nextReadyAt).toISOString()}`
          : `all ${providerKeys.length} enabled key(s) unavailable`;
        foldRetryAt(nextReadyAt);
        this.logger.warn("provider_keys_exhausted", {
          provider: entry.provider.id,
          model: entry.upstreamModel,
          enabledKeys: providerKeys.length,
          usableKeys: usable,
          nextReadyAt: nextReadyAt ? new Date(nextReadyAt).toISOString() : null,
          failover:
            entry === chain[chain.length - 1] ? "exhausted" : "next-provider",
        });
        continue; // all enabled keys are cooling down/auth-failed; try next provider
      }
      let attempts = Math.max(
        1,
        entry.provider.retryAttempts,
        Math.min(usable || 1, providerKeys.length || 1),
      );
      const managedRefreshAttempted = new Set<string>();
      // `tried` excludes keys from re-selection this request. `creditLess` is the
      // subset that returned the long-context usage-credits 429 - tracked so we
      // fail the provider over cleanly the instant EVERY enabled key is credit-
      // less, rather than burning all 100 rotations. `sawCreditError` gates the
      // credit-proven marking: a plain success only proves long-context credits
      // when it followed another key's credits rejection.
      const tried = new Set<string>();
      const creditLess = new Set<string>();
      // Keys that returned the PREMIUM-model credits 429 (no Fable/Mythos
      // access). Tracked separately from long-context `creditLess` so the two
      // ceilings don't cross-contaminate, but handled the same way: rotate free
      // of the attempt budget, fail the provider over once EVERY key lacks it.
      const modelCreditLess = new Set<string>();
      let sawCreditError = false;
      let normalAttempts = 0; // genuine failures - bounded by `attempts`
      let creditRotations = 0; // free credit-driven rotations - bounded by cap
      while (true) {
        if (res.headersSent || res.writableEnded) {
          // The client is gone (or the response already completed elsewhere),
          // so no usage will ever be observed - release the projected debit.
          this.settleUsage(ctx, null, {});
          return;
        }
        const pick = this.keyHealth.select(
          entry.provider.id,
          providerKeys,
          entry.upstreamModel,
          tried,
        );
        if (pick) tried.add(pick.keyHash);
        if (requiresManagedAuth && !pick) {
          lastReason = "no usable managed authentication account";
          break;
        }
        let managedCredential = null as Awaited<
          ReturnType<ProviderCredentialService["resolveManaged"]>
        >;
        if (requiresManagedAuth && pick) {
          try {
            managedCredential =
              (await this.providerCredentials?.resolveHealthKey(
                entry.provider.id,
                pick.key,
              )) ?? null;
          } catch (error) {
            lastReason = `managed authentication unavailable: ${(error as Error).message}`;
            this.keyHealth.markAuthFailed(
              entry.provider.id,
              pick.keyHash,
              401,
              lastReason,
            );
            continue;
          }
        }
        const timing = { startedAtMs: Date.now() };
        const result = await this.attemptOnce(
          req,
          res,
          ctx,
          entry,
          route,
          startedAt,
          pick,
          managedCredential,
          timing,
        );
        if (ctx.trace && !result.deferred) {
          appendAttempt(ctx.trace, {
            providerId: entry.provider.id,
            providerName: entry.provider.name,
            upstreamModel: entry.upstreamModel,
            keyMask:
              result.keyMask ??
              managedCredential?.mask ??
              (pick ? maskProviderKey(pick.key) : null),
            status: result.status ?? null,
            outcome: result.skipProvider
              ? "skipped"
              : result.committed &&
                  (result.status ?? 0) >= 200 &&
                  (result.status ?? 0) < 300
                ? "ok"
                : "error",
            error: result.reason ?? result.error ?? null,
            ...attemptTimings(timing),
            failureKind: result.timedOut
              ? "upstream_timeout"
              : result.status === 499
                ? "client_cancelled"
                : undefined,
          });
        }

        // The pre-flight count_tokens gate found the input over this provider's
        // context window (Claude Code Sonnet 4.6 → 200k). Not a key problem:
        // abandon this provider with no health penalty and fail over to the next
        // hop, which can serve the long context.
        if (result.skipProvider) {
          lastReason = result.reason || lastReason;
          this.logger.warn("provider_skipped", {
            provider: entry.provider.id,
            model: entry.upstreamModel,
            reason: lastReason,
            failover:
              entry === chain[chain.length - 1] ? "exhausted" : "next-provider",
          });
          break;
        }

        // Long-context usage-credits 429: NOT a key fault - this key's
        // subscription plan just can't serve this request. Skip it silently (no
        // health penalty, no cooldown, no error log), drop any stale credit-
        // proof, and rotate to another key to find one whose plan works. This
        // rotation does NOT consume a normal retry attempt; it's bounded only by
        // creditLess-exhaustion and MAX_CREDIT_ROTATIONS.
        if (pick && result.usageCreditsRequired) {
          sawCreditError = true;
          creditLess.add(pick.keyHash);
          this.keyHealth.clearCreditProven(entry.provider.id, pick.keyHash);
          lastReason = result.reason || lastReason;
          creditRotations++;
          // Every enabled key is now credit-less, or we've rotated too many
          // times: this provider can't serve the request. Fail it over to the
          // next hop with NO key issues (all keys stay healthy/usable).
          const allCreditLess = providerKeys.every((k) =>
            creditLess.has(hashKey(k)),
          );
          if (allCreditLess || creditRotations >= MAX_CREDIT_ROTATIONS) {
            lastReason = `all ${providerKeys.length} enabled key(s) lack long-context usage credits`;
            this.logger.warn("provider_credit_exhausted", {
              provider: entry.provider.id,
              model: entry.upstreamModel,
              creditLessKeys: creditLess.size,
              rotations: creditRotations,
              failover:
                entry === chain[chain.length - 1]
                  ? "exhausted"
                  : "next-provider",
            });
            break; // move to the next provider in the chain
          }
          continue; // rotate to another key, free of the normal attempt budget
        }

        // Premium-model usage-credits 429: this key's plan has no Fable/Mythos
        // access. Identical handling to the long-context skip above - silent
        // rotate, no health penalty/cooldown/log, provider fails over once every
        // key lacks premium - EXCEPT it never touches the long-context credit
        // proof (a premium-less key can still hold long-context credits). The key
        // stays fully healthy and usable for base models.
        if (pick && result.modelCreditsRequired) {
          modelCreditLess.add(pick.keyHash);
          lastReason = result.reason || lastReason;
          creditRotations++;
          const allModelCreditLess = providerKeys.every((k) =>
            modelCreditLess.has(hashKey(k)),
          );
          if (allModelCreditLess || creditRotations >= MAX_CREDIT_ROTATIONS) {
            lastReason = `all ${providerKeys.length} enabled key(s) lack usage credits for ${entry.upstreamModel}`;
            this.logger.warn("provider_model_credit_exhausted", {
              provider: entry.provider.id,
              model: entry.upstreamModel,
              modelCreditLessKeys: modelCreditLess.size,
              rotations: creditRotations,
              failover:
                entry === chain[chain.length - 1]
                  ? "exhausted"
                  : "next-provider",
            });
            break; // move to the next provider in the chain
          }
          continue; // rotate to another key, free of the normal attempt budget
        }

        // Feed the outcome back into key health (skip client-disconnect 499).
        if (pick && result.status !== 499) {
          if (result.committed && result.status && result.status < 400) {
            this.keyHealth.recordSuccess(
              entry.provider.id,
              pick.keyHash,
              entry.upstreamModel,
            );
            // This key served a request that another key rejected for lack of
            // long-context credits - its plan is PROVEN to have them, so give it
            // durable extra pull in the pool for future long-context traffic.
            if (sawCreditError)
              this.keyHealth.markCreditProven(entry.provider.id, pick.keyHash);
          } else if (
            result.status &&
            AUTH_FAIL_STATUS.has(result.status) &&
            // A Zen free-tier refusal is committed with its upstream body but
            // is a verdict on the REQUEST, never evidence the key is dead.
            !result.refusal
          ) {
            if (managedCredential && pick) {
              // Managed credentials get one forced refresh and one immediate retry,
              // independent of the provider's ordinary retry budget. The selector
              // remains stable across token rotation.
              if (!managedRefreshAttempted.has(pick.keyHash)) {
                managedRefreshAttempted.add(pick.keyHash);
                try {
                  managedCredential =
                    (await this.providerCredentials?.resolveHealthKey(
                      entry.provider.id,
                      pick.key,
                      true,
                    )) ?? null;
                  tried.delete(pick.keyHash);
                  attempts = Math.max(attempts, normalAttempts + 2);
                  lastReason = "managed credential refreshed; retrying";
                } catch (error) {
                  lastReason = `managed credential refresh failed: ${(error as Error).message}`;
                }
              } else {
                this.providerCredentials?.rejectHealthKey(
                  entry.provider.id,
                  pick.key,
                );
                this.keyHealth.markAuthFailed(
                  entry.provider.id,
                  pick.keyHash,
                  result.status,
                  result.reason ?? `upstream auth failed (${result.status})`,
                );
              }
            } else {
              this.keyHealth.markAuthFailed(
                entry.provider.id,
                pick.keyHash,
                result.status,
                result.reason ?? `upstream auth failed (${result.status})`,
              );
              this.disableDeadKey(
                entry.provider.id,
                pick.keyHash,
                result.status,
              );
            }
          } else if (
            result.status === 429 &&
            // A Zen free-tier refusal arrives as 429 FreeUsageLimitError but is
            // a verdict on the REQUEST (transport/prompt profile/burst window),
            // not on the credential: no cooldown, no key-health penalty - the
            // anonymous `public` key must stay usable for the next request.
            !result.refusal
          ) {
            if (
              result.rateLimitScope === "model" &&
              result.rateLimitModelClass
            ) {
              this.keyHealth.markModelCooldown(
                entry.provider.id,
                pick.keyHash,
                result.rateLimitModelClass,
                result.rateLimitMs ?? 60_000,
                result.status,
                result.reason ?? "model-scoped upstream rate limit",
              );
            } else {
              this.keyHealth.markRateLimited(
                entry.provider.id,
                pick.keyHash,
                result.rateLimitMs ?? 60_000,
                result.status,
                result.reason ?? "upstream rate limited",
              );
              // A GLOBAL rate limit that also maxed the premium 7d_oi window
              // layers a SEPARATE, longer Fable cooldown on top: the base rate
              // limit above frees the key for Opus/Sonnet/Haiku on the base
              // clock, while this keeps only the Fable class blocked to its own
              // reset (so base traffic isn't starved for days - the bug this
              // whole split fixes).
              if (result.fableCooldownMs !== undefined) {
                this.keyHealth.markModelCooldown(
                  entry.provider.id,
                  pick.keyHash,
                  "fable",
                  result.fableCooldownMs,
                  result.status,
                  "Fable 7d_oi exhausted (base recovers sooner)",
                );
              }
            }
            this.keyHealth.recordFailure(
              entry.provider.id,
              pick.keyHash,
              entry.upstreamModel,
              result.status,
              // Preserve the key's premium (Fable) class evidence whenever a
              // Fable window drove this 429 - a quota exhaustion isn't proof the
              // key can't serve Fable, so don't let it demote the class.
              result.rateLimitScope === "model" &&
                result.rateLimitModelClass === "fable"
                ? "model"
                : "global",
            );
          } else if (!result.committed) {
            this.keyHealth.recordFailure(
              entry.provider.id,
              pick.keyHash,
              entry.upstreamModel,
              result.status,
            );
          }
        }
        if (result.committed) {
          // A streaming attempt settles + logs itself when its pipeline ends
          // (the real token counts aren't known until then); don't double-log.
          if (!result.deferred) {
            this.settleUsage(ctx, entry.provider, {
              input: result.inputTokens ?? undefined,
              output: result.outputTokens ?? undefined,
              cached: result.cachedTokens ?? undefined,
              cacheWrite: result.cacheWriteTokens ?? undefined,
            });
            this.recordLog(
              ctx,
              entry.provider,
              entry.upstreamModel,
              result.status ?? null,
              result.inputTokens ?? (ctx.inputTokens || null),
              result.outputTokens ?? null,
              result.cachedTokens ?? null,
              result.cacheWriteTokens ?? null,
              result.error ?? null,
              startedAt,
              result.debugResponse ?? null,
              {
                hash: result.keyHash ?? null,
                mask: result.keyMask ?? null,
              },
            );
          }
          return;
        }
        lastReason = result.reason || lastReason;
        ctx.observation.lastOutcome = result.timedOut
          ? "upstream_timeout"
          : "upstream_error";
        normalAttempts++;
        const remainingUsable = this.keyHealth.usableCount(
          entry.provider.id,
          providerKeys,
          entry.upstreamModel,
        );
        const exhaustedThisProvider =
          providerKeys.length > 0 && remainingUsable === 0;
        if (exhaustedThisProvider) {
          const nextReadyAt = this.keyHealth.nextReadyAt(
            entry.provider.id,
            providerKeys,
            entry.upstreamModel,
          );
          lastReason = nextReadyAt
            ? `all ${providerKeys.length} enabled key(s) rate-limited until ${new Date(nextReadyAt).toISOString()}`
            : `all ${providerKeys.length} enabled key(s) dead/unavailable`;
          foldRetryAt(nextReadyAt);
        }
        const more = normalAttempts < attempts && !exhaustedThisProvider;
        this.logger.warn("provider_attempt_failed", {
          provider: entry.provider.id,
          attempt: `${normalAttempts}/${attempts}`,
          model: entry.upstreamModel,
          reason: lastReason,
          remainingUsableKeys: remainingUsable,
          failover: more
            ? "retry"
            : entry === chain[chain.length - 1]
              ? "exhausted"
              : "next-provider",
        });
        if (!more) break;
        await sleep(entry.provider.retryIntervalMs);
      }
    }

    // Every hop that failed over did so because its keys were rate-limited (not
    // dead/misconfigured) → the chain is temporarily saturated, not broken.
    // Answer 503 + Retry-After (soonest key recovery) so the client backs off
    // and retries instead of treating it as a hard upstream failure. Otherwise
    // fall back to the generic 502.
    const { status, logError } = this.finishChainExhausted(
      res,
      earliestRetryAt,
      lastReason,
    );
    // No upstream usage to apply - release the reservation so a failed request
    // doesn't permanently inflate the key's daily counter.
    this.settleUsage(ctx, first?.provider ?? null, {});
    // No attempt got far enough to re-distill the debug snapshot from an
    // outbound body, so it is still the client-body capture from forward().
    // Stamp the selected hop's upstream model onto it so the snapshot agrees
    // with the row's `upstream_model` column instead of showing the client
    // alias (which is what the client sent, not what was attempted).
    if (ctx.capture && first) {
      try {
        ctx.debugRequest = distillRequest({
          ...ctx.requestBody,
          model: first.upstreamModel,
        });
      } catch {
        /* keep the client-body capture */
      }
    }
    this.recordLog(
      ctx,
      first?.provider ?? null,
      first?.upstreamModel ?? null,
      status,
      ctx.inputTokens || null,
      null,
      null,
      null,
      logError,
      startedAt,
    );
  }

  // Terminate a request whose whole provider chain failed. When `retryAt` is a
  // future epoch-ms (every exhausted hop was rate-limited, nothing dead), answer
  // 503 + Retry-After so the caller knows this is transient and when to retry;
  // otherwise 502. Returns the status actually sent AND the string to store as
  // the log row's `error` - for the 503 that's the throttle marker (carrying the
  // retry epoch) so the dashboard/logs can tell a transient throttle from a real
  // 5xx (see request-logs throttleLogError). The status is still returned when
  // headers were already flushed, so the log row reflects intent. Mirrors
  // finish502's headers-sent guard.
  private finishChainExhausted(
    res: Response,
    retryAt: number | null,
    lastReason: string,
  ): { status: number; logError: string } {
    const now = Date.now();
    if (retryAt !== null && retryAt > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
      if (!res.headersSent && !res.writableEnded) {
        res.setHeader("Retry-After", String(retryAfterSeconds));
        res.status(503).json({
          error: {
            type: "rate_limited",
            message: `All providers rate-limited; retry after ${new Date(retryAt).toISOString()} (${lastReason}).`,
            source: "gateway",
            retry_after_seconds: retryAfterSeconds,
          },
        });
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          /* noop */
        }
      }
      return { status: 503, logError: throttleLogError(retryAt, lastReason) };
    }
    this.finish502(res, `All providers failed (last reason: ${lastReason}).`);
    return { status: 502, logError: lastReason };
  }

  private finish502(res: Response, message: string): void {
    if (res.headersSent) {
      try {
        if (!res.writableEnded) res.end();
      } catch {
        /* noop */
      }
      return;
    }
    res.status(502).json({
      error: { type: "upstream_error", message, source: "gateway" },
    });
  }

  // --- one attempt ----------------------------------------------------------

  private async attemptOnce(
    req: Request,
    res: Response,
    ctx: ForwardContext,
    entry: {
      provider: Provider;
      upstreamModel: string;
      endpoint: string | null;
    },
    route: Route,
    startedAt: number,
    pick: KeyPick | null,
    managedCredential?: Awaited<
      ReturnType<ProviderCredentialService["resolveManaged"]>
    >,
    timing: AttemptTiming = { startedAtMs: Date.now() },
  ): Promise<AttemptResult> {
    const { provider, upstreamModel } = entry;
    const keyHash = pick?.keyHash ?? null;
    const keyMask =
      managedCredential?.mask ?? (pick?.key ? maskProviderKey(pick.key) : null);

    // Fresh per-attempt ctx so a request hook's URL/header rewrites can't leak
    // across retries/hops (route.xctx is shared for the whole request).
    // `headers` is the FULL mutable table a request transform edits directly -
    // built HERE, before any transform runs, so the table a transform sees is
    // the same one that reaches the adapter's build phase: client headers
    // first (the base), then the gateway's own values (host, auth for the
    // selected key, provider.extraHeaders, content-type/accept defaults)
    // layered on top and winning on collision - a client can't set its own
    // auth. `apiKey` is the SAME key buildHeaders just derived the auth
    // header from and the build phase will separately receive as
    // BuildCtx.apiKey - see TransformCtx.headers's/apiKey's doc comments.
    const key = managedCredential?.value ?? pick?.key ?? null;
    const keyMetadata =
      managedCredential?.metadata ??
      (pick
        ? (getProviderKeyByHash(this.db, provider.id, pick.keyHash)?.metadata ??
          {})
        : {});
    const attemptCtx: TransformCtx = {
      ...route.xctx,
      apiKey: key,
      keyMetadata,
      headers: this.buildHeaders(req, provider, key),
      urlOverride: undefined,
    };

    // Phase 1 - run the request through its ordered transform stages (format
    // conversion then any adapter-custom stages) and stamp the upstream model
    // id. A request hook may edit attemptCtx.headers in place and/or set
    // attemptCtx.urlOverride to rewrite the outbound request; both are read
    // back below as the defaults handed to the builder.
    let serialized: Buffer;
    let upstreamUrl: URL;
    let headers: Record<string, string>;
    let built: BuiltRequest;
    try {
      const reqBody = { ...ctx.requestBody, model: upstreamModel };
      const converted = applyBodyTransforms(
        route.request,
        reqBody,
        attemptCtx,
        this.stageApplyLogger(ctx, "req"),
      );

      // Default composed URL: a request hook's urlOverride wins, else the
      // origin+basePath+forwardPath composition (string concat, not
      // `new URL(path, base)`, which drops path prefixes - so Gemini-style
      // layouts and OpenRouter's `/api` both work).
      const defaultUrl =
        attemptCtx.urlOverride ??
        buildUpstreamUrl(provider, route.forwardPath).toString();
      // The header table as the request stages left it (possibly edited by a
      // transform) - the default set handed to the adapter's build phase.
      const defaultHeaders = attemptCtx.headers!;

      // Phase 2 - the adapter builds the final outbound request from the
      // converted body, the selected key, and the composed URL + headers. The
      // default builder forwards them verbatim; a bespoke provider may rewrite
      // url/headers/body via the URL parts + resolve() (no `new URL()` needed).
      // Runs LAST, so it wins over anything a request transform edited.
      const resolve = makeResolve(provider, route.forwardPath);
      built = route.adapter.buildFor(route.providerFmt, {
        provider,
        model: upstreamModel,
        body: converted,
        apiKey: key,
        keyMetadata,
        clientFmt: route.clientFmt,
        providerFmt: route.providerFmt,
        endpointKind: route.endpointKind,
        forwardPath: route.forwardPath,
        baseUrl: provider.baseUrl,
        basePath: provider.basePath,
        resolve,
        url: defaultUrl,
        headers: defaultHeaders,
        // Lets a bespoke builder record what it injected into the wire body
        // (e.g. Zen's free-tier tool entries) for the response-side guards.
        state: attemptCtx.state,
      });

      // JSON.stringify can throw on a BigInt / circular structure a transform or
      // builder produced - keep it (and the URL parse) inside the guard so the
      // attempt fails over cleanly.
      serialized = Buffer.from(JSON.stringify(built.body), "utf8");
      upstreamUrl = new URL(built.url);
      headers = {
        ...built.headers,
        "content-length": String(serialized.length),
      };
      // Debug capture reflects what the PROVIDER actually received, not the raw
      // client body: re-distill from the converted+built body (Messages/Chat/
      // Responses - distillRequest branches on shape). Overwrites the up-front
      // client-body capture (forward()); on failover the last attempt's body
      // wins, matching the provider the log row attributes. Never throws into
      // the attempt. Both recordLog sites (buffered + streaming settle) read
      // ctx.debugRequest, so this flows to both with no signature change.
      if (ctx.capture) {
        try {
          ctx.debugRequest = distillRequest(built.body);
        } catch {
          /* keep the up-front client-body capture as fallback */
        }
      }
    } catch (err) {
      return {
        committed: false,
        reason: `request build failed: ${(err as Error).message}`,
      };
    }

    const isHttps = upstreamUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    // OpenCode Zen's anonymous free tier only accepts the CLI's own TLS
    // ClientHello, which no OpenSSL client can produce (see
    // src/providers/opencode-tls). Those attempts therefore ride the gateway's own
    // TLS 1.3 client, which speaks the captured hello over the provider's
    // connection (directly or through its proxy). Everything else keeps Node's
    // stack untouched.
    const freeTierTransport =
      isHttps &&
      needsOpenCodeFreeTierTransport(provider.catalogId, key, upstreamModel);
    let proxyAgent: ReturnType<typeof dispatchAgent>;
    try {
      proxyAgent = freeTierTransport
        ? (zenTlsAgent({
            proxy: provider.proxy,
            rejectUnauthorized: provider.tlsVerify,
            logger: this.logger,
          }) as unknown as ReturnType<typeof dispatchAgent>)
        : dispatchAgent(provider.proxy, isHttps);
    } catch (err) {
      return {
        committed: false,
        reason: `bad provider proxy: ${(err as Error).message}`,
      };
    }

    // Pre-flight context-window gate: Claude Code Sonnet 4.6 is capped at its
    // 200k base window, so count the real input tokens upstream first and skip
    // this provider (fail over, no key penalty) when it's over. Only fires when
    // a key was picked (the count needs auth) and only for the gated hop; every
    // other model/provider proceeds straight through.
    const window = pick
      ? contextWindowLimit(provider.catalogId, upstreamModel, built.url)
      : null;
    if (window !== null) {
      const counted = await countInputTokens({
        url: built.url,
        headers: built.headers,
        body: built.body,
        timeoutMs: provider.requestTimeoutMs,
        tlsVerify: provider.tlsVerify,
        proxy: provider.proxy,
      });
      if (counted !== null && counted > window) {
        const reason = `input ${counted.toLocaleString()} tok over ${upstreamModel}'s ${window.toLocaleString()} context window`;
        this.logger.warn("provider_skipped_context_limit", {
          provider: provider.id,
          model: upstreamModel,
          countedInputTokens: counted,
          contextWindow: window,
          reason,
        });
        return { committed: false, skipProvider: true, reason };
      }
    }

    return new Promise((resolvePromise) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      let clientGone = false;

      // If the client disconnects while we're still waiting on upstream
      // headers, abort the upstream request instead of letting it run to its
      // timeout. Listener is removed when this attempt settles so retries
      // don't stack listeners on `res`.
      const onClientClose = () => {
        clientGone = true;
        proxyReq.destroy(new Error("client disconnected"));
      };
      const resolve = (r: AttemptResult) => {
        res.off("close", onClientClose);
        // Stamp the key used so forward() can attribute health + request logs.
        resolvePromise({
          ...r,
          keyHash: r.keyHash ?? keyHash,
          keyMask: r.keyMask ?? keyMask,
        });
      };

      timing.dispatchedAtMs = Date.now();
      const proxyReq = transport.request(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port:
            upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
          method: req.method,
          path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
          headers,
          rejectUnauthorized: provider.tlsVerify,
          // Always explicit - dispatchAgent returns the proxy agent or the
          // IPv4-first direct one, never undefined (which would silently fall
          // back to Node's global agent and neither prefer v4 nor race families).
          agent: proxyAgent,
        },
        (upRes) => {
          timing.headersAtMs = Date.now();
          // Upstream headers arrived: this listener only guards the wait for
          // headers. Leaving it attached races a fast completed stream's
          // response `close` against this attempt resolving, producing a
          // spurious second 499 log after the stream already settled as 200.
          res.off("close", onClientClose);
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          this.handleUpstreamResponse(
            upRes,
            res,
            ctx,
            provider,
            upstreamModel,
            route,
            startedAt,
            attemptCtx,
            headers,
            { hash: keyHash, mask: keyMask },
            timing,
          ).then(resolve, (err) =>
            resolve({ committed: false, reason: err.message }),
          );
        },
      );

      timer = setTimeout(() => {
        timedOut = true;
        proxyReq.destroy(new Error("upstream request timeout"));
      }, provider.requestTimeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === "function")
        (timer as { unref: () => void }).unref();

      proxyReq.on("error", (err: Error & { code?: string }) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (clientGone) {
          // Nobody is listening - commit so the chain doesn't retry.
          resolve({
            committed: true,
            status: 499,
            error: "client disconnected",
          });
          return;
        }
        const reason = timedOut
          ? `timeout after ${provider.requestTimeoutMs}ms`
          : err.code
            ? `${err.code}: ${err.message}`
            : err.message;
        this.logger.warn("upstream_error", {
          provider: provider.id,
          model: upstreamModel,
          err: reason,
        });
        resolve({ committed: false, reason, timedOut });
      });

      res.once("close", onClientClose);
      proxyReq.write(serialized);
      proxyReq.end();
    });
  }

  // Turn a classified Claude Code 429 (+ generic header hint) into the concrete
  // cooldown an attempt reports back. The whole point of the scope split (see
  // rate-limit-scope.ts) lands here: a GLOBAL rate limit is cooled on the BASE
  // clock - scope.baseResetAt when the base window carried a reset, else the
  // standard Retry-After hint, else a short 60s default - and NEVER inherits the
  // Fable 7d_oi reset (which lives only in the representative unified-reset
  // header that parseRateLimitHint would otherwise pick up, wrongly locking base
  // out for days). When that same 429 also maxed 7d_oi, `fableCooldownMs` carries
  // the separate, longer Fable-only cooldown to layer on top.
  private resolveRateLimit(
    scope: RateLimitScope,
    hint: RateLimitHint | null,
    now: number,
  ): {
    rateLimitMs: number | undefined;
    resetAt: number | undefined;
    source: string | undefined;
    fableCooldownMs: number | undefined;
  } {
    if (scope.scope === "model") {
      // Only the Fable class is limited; cool it to the 7d_oi reset.
      return {
        rateLimitMs: Math.max(0, scope.resetAt - now),
        resetAt: scope.resetAt,
        source: "anthropic-ratelimit-unified-7d_oi-reset",
        fableCooldownMs: undefined,
      };
    }
    // GLOBAL: base cooldown from the base window reset, else the header hint,
    // else a short default (a missing base reset must not fall through to the
    // representative unified reset, which is the 3d Fable window).
    const baseResetAt = scope.baseResetAt ?? hint?.resetAt;
    const rateLimitMs = baseResetAt
      ? Math.max(0, baseResetAt - now)
      : (hint?.ms ?? undefined);
    const source =
      scope.baseResetAt !== undefined
        ? "anthropic-ratelimit-unified-base-reset"
        : hint?.source;
    return {
      rateLimitMs,
      resetAt: baseResetAt,
      source,
      // Layer a separate Fable cooldown when 7d_oi is also maxed, so the key
      // frees for base models on the base clock but stays blocked for Fable.
      fableCooldownMs:
        scope.fableResetAt !== undefined
          ? Math.max(0, scope.fableResetAt - now)
          : undefined,
    };
  }

  // Commit an upstream's non-2xx body to the client verbatim: same status,
  // same headers (encoding stripped, `content-length` recomputed for the
  // decoded body - `filteredHeaders` may drop content-encoding) and the
  // provider stamp. Used by the generic error path and by the Zen free-tier
  // refusal, which is a verdict on the REQUEST and must reach the client as-is.
  private commitUpstreamBody(
    res: Response,
    provider: Provider,
    status: number,
    headers: IncomingHttpHeaders,
    body: string,
  ): void {
    if (res.headersSent) return;
    const seeded = filteredHeaders(headers, { stripEncoding: true });
    const out =
      provider.catalogId === "claude-code"
        ? bareResponseHeaders(seeded)
        : seeded;
    const buf = Buffer.from(body, "utf8");
    out["content-length"] = String(buf.length);
    this.stampProvider(out, provider);
    res.writeHead(status, out);
    res.end(buf);
  }

  private async handleUpstreamResponse(
    upRes: IncomingMessage,
    res: Response,
    ctx: ForwardContext,
    provider: Provider,
    upstreamModel: string,
    route: Route,
    startedAt: number,
    attemptCtx: TransformCtx,
    requestHeaders: Record<string, string | string[] | undefined>,
    upstreamKey: { hash: string | null; mask: string | null },
    timing: AttemptTiming,
  ): Promise<AttemptResult> {
    const status = upRes.statusCode || 502;
    const headers = upRes.headers || {};

    const captureClaudeUsage = () => {
      if (!upstreamKey.hash || provider.catalogId !== "claude-code") return;
      try {
        // OAuth-authenticated Claude Code traffic sends the unified
        // (subscription-billing) headers; a legacy plain sk-ant-api03-...
        // key migrated onto this catalog sends Anthropic's standard
        // anthropic-ratelimit-* headers instead - a response only ever
        // carries one family, so merging is safe (never both at once), and
        // claude-code.ts's keyUsage() tries unified first, falling back to
        // standard, so either capture is picked up regardless of which one
        // this particular credential actually sends.
        const captured = {
          ...filterUnifiedRateLimitHeaders(headers),
          ...filterStandardRateLimitHeaders(headers),
        };
        if (Object.keys(captured).length)
          upsertUnifiedUsage(
            this.db,
            provider.id,
            upstreamKey.hash,
            captured,
            status,
          );
      } catch (err) {
        this.logger.warn("claude_usage_capture_failed", {
          provider: provider.id,
          err: (err as Error).message,
        });
      }
    };

    if (RETRY_STATUS.has(status)) {
      const errBody = await readErrorBody(upRes, MAX_BUFFER_BYTES);
      // OpenCode Zen free tier: the gate answers 429 FreeUsageLimitError (and
      // the older 403/451 FreeTierError) for a request it does not accept -
      // transport ClientHello or prompt profile. That verdicts the REQUEST,
      // never the credential: commit the upstream body verbatim, spend no retry
      // and touch no key health (an identical retry gets an identical answer).
      if (
        provider.catalogId === "opencode" &&
        isOpencodeFreeTierRefusal(status, errBody)
      ) {
        logUpstreamNon2xx(this.logger, {
          status,
          provider: provider.id,
          upstreamModel,
          path: ctx.clientPath,
          keyMask: upstreamKey.mask,
          requestHeaders,
          responseHeaders: headers,
          body: errBody,
          category: "non-retryable",
        });
        this.commitUpstreamBody(res, provider, status, headers, errBody);
        return {
          committed: true,
          status,
          error: `upstream ${status}`,
          refusal: true,
        };
      }
      if (
        isClaudeCodeUsageCreditsError({
          status,
          catalogId: provider.catalogId,
          upstreamModel,
          body: errBody,
        })
      )
        return {
          committed: false,
          status,
          reason: "Claude Code key lacks long-context usage credits",
          usageCreditsRequired: true,
        };

      // Premium-model (Fable/Mythos) usage-credits 429: a plain key with no
      // premium access. Not a fault, not a rate limit - skip + rotate with no
      // penalty (the key still serves base models), same as long-context above.
      if (
        isClaudeCodeModelCreditsError({
          status,
          catalogId: provider.catalogId,
          upstreamModel,
          body: errBody,
        })
      )
        return {
          committed: false,
          status,
          reason: "Claude Code key lacks usage credits for this model",
          modelCreditsRequired: true,
        };

      if (
        provider.catalogId === "clinefree" &&
        status === 429 &&
        isClineFreeLimitError(errBody)
      ) {
        const delay = clineRetryDelayMs(errBody) ?? 60_000;
        return {
          committed: false,
          status,
          reason: `Cline free-model limit reached for ${upstreamModel}`,
          rateLimitScope: "model",
          rateLimitModelClass: `model:${upstreamModel}`,
          rateLimitMs: delay,
          rateLimitResetAt: Date.now() + delay,
          rateLimitSource: "clinefree-model-limit",
          rateLimitReason: "Cline reported a limit for this exact free model",
        };
      }

      // ChatGPT-subscription usage-limit 429 (openai-codex): the account's
      // 5h/weekly/monthly quota, not a per-request rate limit, so no
      // Retry-After or other rate-limit header rides along - the ONLY reset
      // signal is resets_in_seconds in the JSON body. Without this branch the
      // generic header parser falls through to its 60s default, which massively
      // undercounts a quota reset that's often hours away (see the response's
      // own resets_in_seconds), causing the key to be retried far too soon.
      if (
        provider.catalogId === "openai-codex" &&
        status === 429 &&
        isCodexUsageLimitError(errBody)
      ) {
        const delay = codexRetryDelayMs(errBody) ?? 60_000;
        return {
          committed: false,
          status,
          reason: `OpenAI Codex usage limit reached: ${errBody.slice(0, 200)}`,
          rateLimitScope: "global",
          rateLimitMs: delay,
          rateLimitResetAt: Date.now() + delay,
          rateLimitSource: "codex-usage-limit",
          rateLimitReason: "ChatGPT subscription usage limit reached",
        };
      }

      captureClaudeUsage();
      const now = Date.now();
      const rateLimitHint = status === 429 ? parseRateLimitHint(headers) : null;
      const scope = classifyAnthropicRateLimit({
        status,
        catalogId: provider.catalogId,
        upstreamModel,
        headers,
      });
      const cd = this.resolveRateLimit(scope, rateLimitHint, now);
      logUpstreamNon2xx(this.logger, {
        status,
        provider: provider.id,
        upstreamModel,
        path: ctx.clientPath,
        keyMask: upstreamKey.mask,
        requestHeaders,
        responseHeaders: headers,
        body: errBody,
        category:
          scope.scope === "model" ? "Fable quota exhausted" : "retryable",
        details: {
          rateLimitScope: scope.scope,
          rateLimitReason: scope.reason,
          ...(cd.rateLimitMs !== undefined
            ? { rateLimitMs: cd.rateLimitMs }
            : {}),
          ...(cd.resetAt
            ? { rateLimitResetAt: new Date(cd.resetAt).toISOString() }
            : {}),
          ...(cd.fableCooldownMs !== undefined
            ? { fableCooldownMs: cd.fableCooldownMs }
            : {}),
          ...(cd.source ? { rateLimitSource: cd.source } : {}),
        },
      });
      return {
        committed: false,
        status,
        reason: `status ${status}: ${errBody.slice(0, 200)}`,
        rateLimitScope: scope.scope,
        rateLimitReason: scope.reason,
        ...(scope.scope === "model"
          ? { rateLimitModelClass: scope.modelClass }
          : {}),
        // A global rate limit that ALSO maxed Fable carries a separate Fable
        // cooldown (layered on top of the base rate limit in forward()).
        ...(cd.fableCooldownMs !== undefined
          ? { fableCooldownMs: cd.fableCooldownMs }
          : {}),
        ...(cd.rateLimitMs !== undefined
          ? {
              rateLimitMs: cd.rateLimitMs,
              rateLimitResetAt: cd.resetAt,
              rateLimitSource: cd.source,
            }
          : {}),
      };
    }

    captureClaudeUsage();

    // Out of credits (402): NOT a key fault - this key/account just can't
    // serve this model right now (free models still work fine). Skip it
    // silently, same handling as the premium-model usage-credits 429 below:
    // no health penalty, no disable, no cooldown - just rotate to another
    // key so this one isn't picked again for this model this request.
    if (NO_CREDIT_STATUS.has(status)) {
      const errBody = await readErrorBody(upRes, MAX_BUFFER_BYTES);
      return {
        committed: false,
        status,
        reason: `Key lacks usage credits for ${upstreamModel} (status ${status}: ${errBody.slice(0, 200)})`,
        modelCreditsRequired: true,
      };
    }

    // Anthropic "credit balance too low" 400: the key is fine, the account is
    // just out of prepaid funds. Penalize (long cooldown) instead of
    // disabling, and rotate to another key.
    if (status === 400) {
      const errBody = await readErrorBody(upRes, MAX_BUFFER_BYTES);
      if (
        isAnthropicCreditBalanceError({
          status,
          catalogId: provider.catalogId,
          providerFmt: route.providerFmt,
          body: errBody,
        })
      ) {
        if (upstreamKey.hash)
          this.keyHealth.markRateLimited(
            provider.id,
            upstreamKey.hash,
            CREDIT_BALANCE_COOLDOWN_MS,
            status,
            `credit balance too low: ${errBody.slice(0, 200)}`,
          );
        return {
          committed: false,
          status,
          reason: `Anthropic key has insufficient credit balance (status ${status}: ${errBody.slice(0, 200)})`,
          creditBalanceExhausted: true,
        };
      }
      // Some Anthropic-compatible upstreams report a genuine dead/invalid
      // credential using Anthropic's error envelope
      // (authentication_error/permission_error) but the wrong HTTP status -
      // 400 instead of the spec's 401/403. AUTH_FAIL_STATUS only looks at
      // the status code, so without this the request would hard-fail to the
      // client instead of rotating off a dead key - handled inline here
      // (mirroring the credit-balance case above) rather than through
      // forward()'s centralized AUTH_FAIL_STATUS dispatch, which never sees
      // this because `status` really is 400, not 401/403.
      if (
        isAnthropicAccountAuthError({
          status,
          catalogId: provider.catalogId,
          providerFmt: route.providerFmt,
          body: errBody,
        })
      ) {
        if (upstreamKey.hash)
          this.keyHealth.markAuthFailed(
            provider.id,
            upstreamKey.hash,
            status,
            `account auth error (400): ${errBody.slice(0, 200)}`,
          );
        logUpstreamNon2xx(this.logger, {
          status,
          provider: provider.id,
          upstreamModel,
          path: ctx.clientPath,
          keyMask: upstreamKey.mask,
          requestHeaders,
          responseHeaders: headers,
          body: errBody,
          category: "authentication failure",
        });
        return {
          committed: false,
          status,
          reason: `Anthropic account auth error (status ${status}: ${errBody.slice(0, 200)})`,
        };
      }
      logUpstreamNon2xx(this.logger, {
        status,
        provider: provider.id,
        upstreamModel,
        path: ctx.clientPath,
        keyMask: upstreamKey.mask,
        requestHeaders,
        responseHeaders: headers,
        body: errBody,
        category: "non-retryable",
      });
      if (!res.headersSent) {
        const seeded = filteredHeaders(headers, { stripEncoding: true });
        const out =
          provider.catalogId === "claude-code"
            ? bareResponseHeaders(seeded)
            : seeded;
        const buf = Buffer.from(errBody, "utf8");
        out["content-length"] = String(buf.length);
        this.stampProvider(out, provider);
        res.writeHead(status, out);
        res.end(buf);
      }
      return { committed: true, status, error: `upstream ${status}` };
    }

    // OpenCode Zen's free tier answers a request it does not consider to come
    // from its CLI with `403 FreeTierError`. That refuses the REQUEST, not the
    // credential - the anonymous `public` key is still fine - so it must not be
    // treated as a dead key: no markAuthFailed, no disableDeadKey, no retry (an
    // identical retry gets an identical verdict). Read the body once here and
    // fall through to the generic non-2xx path below, which forwards the
    // upstream body to the client verbatim.
    let zenRefusalBody: string | null = null;
    if (provider.catalogId === "opencode" && AUTH_FAIL_STATUS.has(status))
      zenRefusalBody = await readErrorBody(upRes, MAX_BUFFER_BYTES);
    const zenFreeTierRefusal =
      provider.catalogId === "opencode" &&
      isOpencodeFreeTierRefusal(status, zenRefusalBody);

    // Auth failure (bad/revoked key): don't commit this to the client - the
    // key is dead, not the request. Read the body (for logging/reason only,
    // never forwarded) and fail this attempt over so forward()'s retry loop
    // can disable the key and pick another one, same as a rate limit.
    if (AUTH_FAIL_STATUS.has(status) && !zenFreeTierRefusal) {
      const errBody =
        zenRefusalBody ?? (await readErrorBody(upRes, MAX_BUFFER_BYTES));
      logUpstreamNon2xx(this.logger, {
        status,
        provider: provider.id,
        upstreamModel,
        path: ctx.clientPath,
        keyMask: upstreamKey.mask,
        requestHeaders,
        responseHeaders: headers,
        body: errBody,
        category: "authentication failure",
      });
      return {
        committed: false,
        status,
        reason: `status ${status}: ${errBody.slice(0, 200)}`,
      };
    }

    if (status < 200 || status >= 300) {
      // The refusal pre-check above may already have read this body (an
      // upstream response body can only be consumed once); reuse it rather
      // than re-reading an exhausted stream and forwarding nothing.
      const errText =
        zenRefusalBody ?? (await readErrorBody(upRes, MAX_BUFFER_BYTES));
      logUpstreamNon2xx(this.logger, {
        status,
        provider: provider.id,
        upstreamModel,
        path: ctx.clientPath,
        keyMask: upstreamKey.mask,
        requestHeaders,
        responseHeaders: headers,
        body: errText,
        category: "non-retryable",
      });
      this.commitUpstreamBody(res, provider, status, headers, errText);
      return {
        committed: true,
        status,
        error: `upstream ${status}`,
        ...(zenFreeTierRefusal ? { refusal: true } : {}),
      };
    }
    // ChatGPT's Codex backend streams Responses SSE without a Content-Type.
    // Scope this protocol inference to the bespoke Codex Responses route: an
    // unknown/headerless response from every other provider remains passthrough.
    const effectiveHeaders =
      provider.catalogId === "openai-codex" &&
      route.providerFmt === "responses" &&
      headers["content-type"] == null
        ? { ...headers, "content-type": "text/event-stream" }
        : headers;

    // 2xx - streaming vs buffered. Conversion decisions use the PROVIDER format
    // (the shape upstream returns), then we bridge to the client format.
    if (ctx.isStream && isEventStream(effectiveHeaders)) {
      // Streaming settles itself: the real token counts only arrive in the
      // stream's final events, so an SSE observer captures them and the
      // pipeline's end callback settles usage + writes the request log.
      this.streamConvert(
        upRes,
        res,
        ctx,
        provider,
        upstreamModel,
        route,
        status,
        effectiveHeaders,
        startedAt,
        attemptCtx,
        upstreamKey,
        timing,
      );
      return { committed: true, deferred: true, status };
    }
    if (
      !ctx.isStream &&
      (route.providerFmt === "responses" ||
        (route.providerFmt === "chat" && provider.catalogId === "opencode")) &&
      isEventStream(effectiveHeaders)
    ) {
      const response = await readBufferedSse(upRes, route.providerFmt);
      const bufferedHeaders = {
        ...effectiveHeaders,
        "content-type": "application/json",
      };
      const usage = await this.bufferConvert(
        upRes,
        res,
        ctx,
        provider,
        route,
        status,
        bufferedHeaders,
        attemptCtx,
        response,
      );
      if (usage.emptyUpstreamReason)
        return {
          committed: false,
          status,
          reason: `empty upstream response: ${usage.emptyUpstreamReason}`,
        };
      return {
        committed: true,
        status,
        inputTokens: usage.input ?? ctx.inputTokens,
        outputTokens: usage.output ?? null,
        cachedTokens: usage.cached ?? null,
        cacheWriteTokens: usage.cacheWrite ?? null,
        debugResponse: usage.debugResponse ?? null,
      };
    }
    if (isJson(effectiveHeaders)) {
      const usage = await this.bufferConvert(
        upRes,
        res,
        ctx,
        provider,
        route,
        status,
        effectiveHeaders,
        attemptCtx,
      );
      if (usage.emptyUpstreamReason)
        return {
          committed: false,
          status,
          reason: `empty upstream response: ${usage.emptyUpstreamReason}`,
        };
      // Settlement + logging happen centrally in forward(); hand back the
      // actual counts (falling back to the input estimate when the upstream
      // reported nothing).
      return {
        committed: true,
        status,
        inputTokens: usage.input ?? ctx.inputTokens,
        outputTokens: usage.output ?? null,
        cachedTokens: usage.cached ?? null,
        cacheWriteTokens: usage.cacheWrite ?? null,
        debugResponse: usage.debugResponse ?? null,
      };
    }
    this.pipeThrough(
      upRes,
      res,
      ctx,
      status,
      effectiveHeaders,
      route.clientFmt,
      provider,
      upstreamModel,
      upstreamKey,
      startedAt,
      provider.catalogId === "claude-code",
      timing,
    );
    return {
      committed: true,
      deferred: true,
      status,
      inputTokens: ctx.inputTokens,
      outputTokens: null,
    };
  }

  // --- streaming 2xx --------------------------------------------------------
  //
  // Pipeline: providerSSE -> thinkingTransform(providerFmt) -> [streamBridge]
  //         -> ping -> client. The thinking transform runs first so <thinking>
  // extraction happens in the provider's native shape; the streamBridge then
  // converts SSE event shapes from providerFmt to the client's format.
  private streamConvert(
    upRes: IncomingMessage,
    res: Response,
    ctx: ForwardContext,
    provider: Provider,
    upstreamModel: string,
    route: Route,
    status: number,
    headers: IncomingMessage["headers"],
    startedAt: number,
    attemptCtx: TransformCtx,
    upstreamKey: { hash: string | null; mask: string | null },
    timing: AttemptTiming,
  ): void {
    const traceAttempt = (
      error: string | null,
      failureKind?: RequestOutcome,
    ) => {
      if (!ctx.trace) return;
      appendAttempt(ctx.trace, {
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        keyMask: upstreamKey.mask,
        status,
        outcome: error ? "error" : "ok",
        error,
        ...attemptTimings(timing),
        failureKind,
      });
    };
    attemptCtx.respHeaders = seedResponseHeaders(headers, {
      stripEncoding: true,
    });

    // Materialize stages BEFORE writeHead. A bespoke stream factory may make a
    // synchronous respHeaders edit here; per-event handlers later observe only.
    const streamStages = route.stream.map((s) => {
      if (ctx.reqId)
        this.logger.transform("stream", s.name, {
          provider: provider.id,
          reqId: ctx.reqId,
        });
      return s.create(attemptCtx);
    });
    const clientHeaders =
      provider.catalogId === "claude-code"
        ? bareResponseHeaders(attemptCtx.respHeaders)
        : attemptCtx.respHeaders;
    const out = finalizeResponseHeaders(clientHeaders, {
      contentType: route.convert ? "text/event-stream" : undefined,
      sse: true,
    });
    this.stampProvider(out, provider);

    // Unsupported streaming conversion - a format bridge was required but none
    // exists. End gracefully with a clear note; settle the reservation and log
    // the failure since the normal end-of-pipeline path below won't run.
    if (route.convert && !route.streamBridged) {
      this.logger.warn("stream_conversion_unsupported", {
        providerFmt: route.providerFmt,
      });
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              type: "upstream_error",
              message: "Gateway cannot stream-convert this provider format",
              source: "gateway",
            },
          }),
        );
      }
      upRes.resume();
      this.settleUsage(ctx, provider, {});
      traceAttempt("stream conversion unsupported");
      this.recordLog(
        ctx,
        provider,
        upstreamModel,
        502,
        ctx.inputTokens || null,
        null,
        null,
        null,
        "stream conversion unsupported",
        startedAt,
        null,
        upstreamKey,
      );
      return;
    }

    // First stage: a pass-through observer that sniffs token usage out of the
    // PROVIDER-native SSE bytes (before any format bridge mangles field names)
    // without altering the stream. When debug is on it also accumulates the
    // response text + tool calls - still per-event, never buffering the stream.
    const usageObserver = new SseUsageObserver({
      capture: ctx.capture === true,
      onFirstOutput: firstOutputRecorder(ctx, timing),
    });

    const anthropicClient = route.clientFmt === "messages";
    const ping = anthropicClient
      ? new SsePingKeepAlive({
          interval: ANTHROPIC_PING_INTERVAL_MS,
          pingMessage: ANTHROPIC_PING_EVENT,
          idleOnly: false,
        })
      : this.ssePingInterval > 0
        ? new SsePingKeepAlive({ interval: this.ssePingInterval })
        : null;

    res.on("error", (err: Error) =>
      this.logger.warn("client_res_error", { err: err.message }),
    );
    if (!res.headersSent) res.writeHead(status, out);

    // Emit immediately once the upstream request has been accepted and the
    // client-facing stream is open. Messages clients receive Anthropic's named
    // ping event; other SSE dialects retain the generic comment keepalive.
    if (ping) {
      try {
        res.write(anthropicClient ? ANTHROPIC_PING_EVENT : ": ping\n\n");
      } catch {
        /* client already gone; the pipeline below will settle */
      }
    }

    // Idle watchdog: if the upstream goes silent mid-stream for longer than the
    // request timeout, tear it down so the failure SURFACES (a terminal error
    // event, below) instead of the socket hanging open until a proxy kills it.
    // A tiny head-tap timestamps each upstream chunk without altering bytes (so
    // the usageObserver still sees identical provider-native SSE).
    let lastActivity = Date.now();
    const headTap = new PassThrough({ highWaterMark: 0 });
    headTap.on("data", () => {
      lastActivity = Date.now();
    });
    const idleMs = provider.requestTimeoutMs;
    let idleTimedOut = false;
    const idleTimer = setInterval(
      () => {
        if (Date.now() - lastActivity >= idleMs && !upRes.destroyed) {
          this.logger.warn("stream_idle_timeout", {
            provider: provider.id,
            model: upstreamModel,
            idleMs,
          });
          idleTimedOut = true;
          upRes.destroy(new Error(`upstream stream idle > ${idleMs}ms`));
        }
      },
      Math.max(1000, Math.floor(idleMs / 4)),
    );
    if (typeof (idleTimer as { unref?: () => void }).unref === "function")
      (idleTimer as { unref: () => void }).unref();

    // Settle usage + write the request log exactly once, when the stream ends
    // (whether it completed or the client aborted). The observer holds the best
    // usage numbers seen on the wire.
    let settled = false;
    const settle = (error: string | null, outcome?: RequestOutcome) => {
      if (settled) return;
      settled = true;
      clearInterval(idleTimer);
      const usage = usageObserver.usage(ctx.inputTokens);
      this.settleUsage(ctx, provider, usage);
      // Serialized per sink in recordLog: the DB gets a windowed blob, the trace
      // gets the whole answer.
      const debugResponse = ctx.capture
        ? usageObserver.responseSummary()
        : null;
      traceAttempt(error, outcome);
      this.recordLog(
        ctx,
        provider,
        upstreamModel,
        status,
        usage.input ?? (ctx.inputTokens || null),
        usage.output ?? null,
        usage.cached ?? null,
        usage.cacheWrite ?? null,
        error,
        startedAt,
        debugResponse,
        upstreamKey,
        outcome,
      );
    };

    // stream.pipeline propagates errors and destroy() across every stage, so a
    // client abort mid-stream tears down the upstream socket (and vice versa)
    // instead of leaking it. Plain .pipe() does not do this. The usageObserver
    // must stay first (it sniffs provider-native token usage before any stage
    // rewrites field names); thinking + bridge + custom stages come from
    // streamStages (thinking is the plan's first, pre-bridge stage).
    // headTap (idle watchdog timestamps) runs first, then the usageObserver
    // (must see provider-native bytes before any rewrite), then thinking + bridge
    // + custom stages, then ping. The tap is a pure passthrough - zero byte change.
    // The pipeline sink is a PassThrough (`clientSink`), NOT `res` directly -
    // streamPipeline destroys its final stage on error, and we need `res` to stay
    // writable so we can emit a terminal SSE error event after a mid-stream
    // upstream failure. clientSink is piped to `res` with { end: false } so we
    // control when `res` ends. A client disconnect is still propagated back to
    // the upstream: res 'close' destroys clientSink, which errors the pipeline
    // and tears down `upRes` (same teardown guarantee as piping to res directly).
    const clientSink = new PassThrough({ highWaterMark: 0 });
    clientSink.pipe(res, { end: false });
    // Set when the CLIENT's socket closed under us, so the pipeline failure
    // below is attributed to the client instead of the upstream.
    let clientGoneEarly = false;
    const onClientClose = () => {
      if (!clientSink.destroyed) {
        clientGoneEarly = true;
        clientSink.destroy(new Error("client disconnected"));
      }
    };
    res.on("close", onClientClose);

    const decompress = decompressStream(headers);
    const stages = [
      decompress,
      headTap,
      usageObserver,
      ...streamStages,
      ping,
    ].filter(Boolean) as NodeJS.ReadWriteStream[];
    streamPipeline([upRes, ...stages, clientSink], (err) => {
      res.off("close", onClientClose);
      if (!err) {
        settle(
          usageObserver.failed ? "upstream stream reported an error" : null,
          usageObserver.failed ? "upstream_error" : undefined,
        );
        try {
          if (!res.writableEnded) res.end();
        } catch {
          /* noop */
        }
        return;
      }
      const e = err as NodeJS.ErrnoException;
      // ERR_STREAM_PREMATURE_CLOSE covers BOTH a client disconnect and an
      // upstream that closed mid-stream - same code, opposite meaning. Use the
      // CLIENT's state (plus our own close handler) to tell them apart: if the
      // client is still writable, the UPSTREAM died and the client is waiting,
      // so surface a terminal SSE `event: error` (headers are already 200; we
      // can't change the status, but the client learns the stream ended
      // abnormally instead of hanging).
      const clientGone = res.writableEnded || res.destroyed === true;
      const clientAbort =
        clientGoneEarly ||
        (e.code === "ERR_STREAM_PREMATURE_CLOSE" && clientGone);
      // A client hang-up is NOT an upstream failure when the upstream had
      // already delivered its terminal event: the client hung up with the whole
      // answer in hand, and the remaining bytes on the wire (a closing event,
      // the upstream's FIN) were never needed. Called an upstream error, every
      // such request would log a false failure.
      const completed =
        clientAbort && usageObserver.sawTerminal() && !usageObserver.failed;
      if (!clientAbort) {
        this.logger.warn("stream_pipeline_error", { err: e.message });
      } else if (completed) {
        this.logger.debug("stream_client_closed_after_completion", {
          provider: provider.id,
          model: upstreamModel,
        });
      }
      if (!clientAbort && !clientGone) {
        try {
          res.write(
            `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "upstream_error", message: e.message },
            })}\n\n`,
          );
        } catch {
          /* client went away between the check and the write */
        }
      }
      // Always settle: the reservation must be reversed and the partial usage
      // observed so far attributed. Bytes already streamed are real usage.
      settle(
        completed
          ? null
          : usageObserver.failed
            ? "upstream stream reported an error"
            : clientAbort
              ? "client disconnected"
              : e.message,
        completed
          ? undefined
          : usageObserver.failed
            ? "upstream_error"
            : clientAbort
              ? "client_cancelled"
              : idleTimedOut
                ? "upstream_timeout"
                : "upstream_error",
      );
      try {
        if (!res.writableEnded) res.end();
      } catch {
        /* noop */
      }
    });
  }

  // --- buffered non-streaming 2xx ------------------------------------------

  private async bufferConvert(
    upRes: IncomingMessage,
    res: Response,
    ctx: ForwardContext,
    provider: Provider,
    route: Route,
    status: number,
    headers: IncomingMessage["headers"],
    attemptCtx: TransformCtx,
    parsedBody?: Record<string, unknown>,
  ): Promise<{
    input?: number;
    output?: number;
    cached?: number;
    cacheWrite?: number;
    debugResponse?: ResponseSummary | null;
    // Set (and every other field omitted) when the upstream body was
    // structurally empty for its format - see emptyUpstreamResponseReason.
    // Nothing has been written to `res` yet in this case; the caller is
    // responsible for treating the attempt as uncommitted.
    emptyUpstreamReason?: string;
  }> {
    let parsed: Record<string, unknown>;
    let stripped: Buffer;
    if (parsedBody) {
      parsed = parsedBody;
      stripped = Buffer.from(JSON.stringify(parsed), "utf8");
    } else {
      const text = await readErrorBody(upRes, MAX_BUFFER_BYTES);
      if (Buffer.byteLength(text) >= MAX_BUFFER_BYTES) {
        if (!res.headersSent) {
          if (this.providerHeaderEnabled)
            res.setHeader(PROVIDER_HEADER, providerHeaderValue(provider));
          res.status(502).json({
            error: {
              type: "upstream_error",
              message: "Upstream response too large to convert",
              source: "gateway",
            },
          });
        }
        return {};
      }

      stripped = Buffer.from(stripInvisible(text), "utf8");
      try {
        parsed = JSON.parse(stripped.toString("utf8")) as Record<
          string,
          unknown
        >;
      } catch (err) {
        // The upstream declared application/json but the body didn't parse -
        // log the raw bytes (truncated) so this is diagnosable after the fact
        // instead of silently falling through to a passthrough with no trace.
        this.logger.warn("upstream_json_parse_failed", {
          provider: provider.catalogId,
          status,
          contentType: String(headers["content-type"] || ""),
          contentEncoding: String(headers["content-encoding"] || ""),
          err: (err as Error).message,
          bodyPreview: stripped.toString("utf8").slice(0, 2000),
        });
        this.sendRaw(
          res,
          status,
          headers,
          stripped,
          provider,
          provider.catalogId === "claude-code",
        );
        return {};
      }
    }

    // A 2xx upstream response with an EXPLICIT empty choices/output/content
    // array - a dead or invalid account commonly answers this way instead of
    // a real error status, since the account is fine at the transport level
    // and just has nothing to say. Never fires when the field is simply
    // absent (see emptyUpstreamResponseReason's doc comment) - only when
    // it's present and empty/content-less, so a minimal or non-standard but
    // otherwise legitimate response is never misclassified. Caught here,
    // before anything is written to `res`, so the caller can report it back
    // to attemptOnce's caller as an uncommitted failure and let forward()'s
    // retry loop rotate to another key instead of handing the client an
    // empty completion. Checked on the PROVIDER-shape body (pre-transform)
    // so it sees exactly what upstream sent, not a client-shape bridge's own
    // empty-content fallbacks.
    const emptyReason = emptyUpstreamResponseReason(route.providerFmt, parsed);
    if (emptyReason) return { emptyUpstreamReason: emptyReason };

    // Read the upstream-reported usage from the PROVIDER-shape body. Settlement
    // (reserve reversal + actual attribution) happens centrally in forward().
    const actual = readResponseUsage(parsed);

    // Debug capture: distill the response (text + tool calls + stop reason)
    // from the PROVIDER-shape body before any bridging.
    const debugResponse = ctx.capture ? safeCaptureResponse(parsed) : undefined;

    // Fresh per-attempt response headers. Existing onResponse hooks may inspect
    // and mutate this table before the client response is committed.
    attemptCtx.respHeaders = seedResponseHeaders(headers, {
      stripEncoding: true,
    });

    // Run the response through its ordered transform stages. Thinking extraction
    // is now the FIRST stage (a provider-format-tagged default, placed pre-bridge
    // by buildTransformPlan), so it reads provider-native fields before the
    // format bridge - then the bridge (provider->client) and any custom stages.
    let outBody: unknown = parsed;
    try {
      outBody = applyBodyTransforms(
        route.response,
        parsed,
        attemptCtx,
        this.stageApplyLogger(ctx, "resp"),
      );
    } catch (err) {
      this.logger.warn("response_conversion_failed", {
        err: (err as Error).message,
      });
      this.sendRaw(
        res,
        status,
        headers,
        stripped,
        provider,
        provider.catalogId === "claude-code",
      );
      return { ...actual, debugResponse };
    }

    const out = Buffer.from(JSON.stringify(outBody), "utf8");
    const clientHeaders =
      provider.catalogId === "claude-code"
        ? bareResponseHeaders(attemptCtx.respHeaders)
        : attemptCtx.respHeaders;
    const outHeaders = finalizeResponseHeaders(clientHeaders, {
      contentLength: out.length,
      contentType: route.convert ? "application/json" : undefined,
    });
    this.stampProvider(outHeaders, provider);
    if (!res.headersSent) res.writeHead(status, outHeaders);
    res.end(out);
    return { ...actual, debugResponse };
  }

  // --- pass-through (non-SSE, non-JSON, or no conversion needed) -----------

  private pipeThrough(
    upRes: IncomingMessage,
    res: Response,
    ctx: ForwardContext,
    status: number,
    headers: IncomingMessage["headers"],
    clientFmt: Route["clientFmt"],
    provider: Provider,
    upstreamModel: string,
    upstreamKey: { hash: string | null; mask: string | null },
    startedAt: number,
    bareHeaders = false,
    timing: AttemptTiming = { startedAtMs: Date.now() },
  ): void {
    const traceAttempt = (
      error: string | null,
      failureKind?: RequestOutcome,
    ) => {
      if (!ctx.trace) return;
      appendAttempt(ctx.trace, {
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        keyMask: upstreamKey.mask,
        status,
        outcome: error ? "error" : "ok",
        error,
        ...attemptTimings(timing),
        failureKind,
      });
    };
    // Deferred settlement: like streamConvert, usage + the request log are
    // committed when the pipeline ends, so a mid-stream failure (or client
    // abort) is attributed instead of vanishing behind a header-time commit.
    const settle = (error: string | null, outcome?: RequestOutcome) => {
      this.settleUsage(ctx, provider, { input: ctx.inputTokens });
      // Append the attempt BEFORE recordLog: recordLog emits the whole span
      // batch, and the attempt must be part of it (mirrors streamConvert).
      traceAttempt(error, outcome);
      this.recordLog(
        ctx,
        provider,
        upstreamModel,
        status,
        ctx.inputTokens || null,
        null,
        null,
        null,
        error,
        startedAt,
        null,
        upstreamKey,
        outcome,
      );
    };
    const seeded = filteredHeaders(headers);
    const out = bareHeaders ? bareResponseHeaders(seeded) : seeded;
    this.stampProvider(out, provider);
    res.on("error", (err: Error) =>
      this.logger.warn("client_res_error", { err: err.message }),
    );
    if (!res.headersSent) res.writeHead(status, out);
    const ct = String(out["content-type"] || "").toLowerCase();
    const isSse = ct.includes("text/event-stream");
    const anthropicClient = isSse && clientFmt === "messages";
    const ping = anthropicClient
      ? new SsePingKeepAlive({
          interval: ANTHROPIC_PING_INTERVAL_MS,
          pingMessage: ANTHROPIC_PING_EVENT,
          idleOnly: false,
        })
      : isSse && this.ssePingInterval > 0
        ? new SsePingKeepAlive({ interval: this.ssePingInterval })
        : null;

    // For an SSE passthrough (a native event-stream provider we forward without
    // conversion), mirror streamConvert's robustness: prime a ping on connect and
    // surface a mid-stream upstream failure as a terminal `event: error` instead
    // of a silent truncation. To emit after the pipeline tears down we keep `res`
    // OUT of the destroy chain via a PassThrough sink piped with { end: false };
    // a res 'close' propagates a client abort back to the upstream. Non-SSE bodies
    // (plain proxied responses) keep the simple direct pipe - there's no SSE error
    // frame to send, and a raw truncation is the correct passthrough behavior.
    if (!isSse) {
      streamPipeline([upRes, res], (err) => {
        if (err) {
          const e = err as NodeJS.ErrnoException;
          settle(e.message);
          this.logger.warn("pipe_stream_error", { err: e.message });
        } else {
          settle(null);
        }
        try {
          if (!res.writableEnded) res.end();
        } catch {
          /* noop */
        }
      });
      return;
    }

    if (ping) {
      try {
        res.write(anthropicClient ? ANTHROPIC_PING_EVENT : ": ping\n\n");
      } catch {
        /* client already gone */
      }
    }
    const clientSink = new PassThrough({ highWaterMark: 0 });
    clientSink.pipe(res, { end: false });
    let clientGoneEarly = false;
    const onClientClose = () => {
      if (!clientSink.destroyed) {
        clientGoneEarly = true;
        clientSink.destroy(new Error("client disconnected"));
      }
    };
    res.on("close", onClientClose);

    // Observe terminal events and first output without changing provider bytes.
    const terminalDetector = new SseTerminalDetector(
      firstOutputRecorder(ctx, timing),
    );
    const stages = [
      terminalDetector,
      ...(ping ? [ping] : []),
    ] as NodeJS.ReadWriteStream[];
    streamPipeline([upRes, ...stages, clientSink], (err) => {
      res.off("close", onClientClose);
      if (!err) {
        settle(
          terminalDetector.failed ? "upstream stream reported an error" : null,
          terminalDetector.failed ? "upstream_error" : undefined,
        );
        try {
          if (!res.writableEnded) res.end();
        } catch {
          /* noop */
        }
        return;
      }
      const e = err as NodeJS.ErrnoException;
      const clientGone = res.writableEnded || res.destroyed === true;
      const clientAbort =
        clientGoneEarly ||
        (e.code === "ERR_STREAM_PREMATURE_CLOSE" && clientGone);
      // Same rule as streamConvert: a client that hung up after the upstream
      // delivered its terminal event got the whole answer, so this is not an
      // upstream failure.
      const completed =
        clientAbort &&
        terminalDetector.sawTerminal() &&
        !terminalDetector.failed;
      if (!clientAbort)
        this.logger.warn("pipe_stream_error", { err: e.message });
      else if (completed)
        this.logger.debug("stream_client_closed_after_completion", {
          provider: provider.id,
          model: upstreamModel,
        });
      settle(
        completed
          ? null
          : terminalDetector.failed
            ? "upstream stream reported an error"
            : clientAbort
              ? "client disconnected"
              : e.message,
        completed
          ? undefined
          : terminalDetector.failed
            ? "upstream_error"
            : clientAbort
              ? "client_cancelled"
              : "upstream_error",
      );
      if (!clientAbort && !clientGone) {
        try {
          res.write(
            `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "upstream_error", message: e.message },
            })}\n\n`,
          );
        } catch {
          /* client went away between the check and the write */
        }
      }
      try {
        if (!res.writableEnded) res.end();
      } catch {
        /* noop */
      }
    });
  }

  private sendRaw(
    res: Response,
    status: number,
    headers: IncomingMessage["headers"],
    buf: Buffer,
    provider: Provider,
    bareHeaders = false,
  ): void {
    if (res.headersSent) {
      try {
        if (!res.writableEnded) res.end();
      } catch {
        /* noop */
      }
      return;
    }
    const seeded = seedResponseHeaders(headers, { stripEncoding: true });
    const out = bareHeaders ? bareResponseHeaders(seeded) : seeded;
    out["content-length"] = String(buf.length);
    this.stampProvider(out, provider);
    res.writeHead(status, out);
    res.end(buf);
  }

  // Single settlement point for per-key usage, shared by the streaming,
  // buffered, and failure paths. Reverses the exact optimistic reservation the
  // pipeline debited up front (input estimate + reserved max output), then
  // applies the actual total and attributes it to (key, model, provider).
  //
  // Every committed request calls this exactly once - that's what keeps the
  // three dashboard views (usage counter, request_logs, usage_breakdown) in
  // agreement: they all end up reflecting the same actual token total.
  private settleUsage(
    ctx: ForwardContext,
    provider: Provider | null,
    usage: {
      input?: number;
      output?: number;
      cached?: number;
      cacheWrite?: number;
    },
  ): void {
    // Release the reservation at most once: zeroing it here makes every later
    // settle (the streaming pipeline's, the router's response-close net) a
    // no-op instead of a second subtraction. A failure path that never
    // settles used to leave the projected debit on the counter until midnight.
    const reserved = ctx.reservedTokens;
    ctx.reservedTokens = 0;
    if (!ctx.apiKey) return;
    // These are raw better-sqlite3 writes; a transient DB error must not escape
    // - several callers run in stream/end callbacks where a throw would be an
    // uncaught exception. Accounting drift on a rare write failure is acceptable.
    try {
      // 1) Release the reservation so it can't linger on the daily counter.
      if (reserved > 0) subtractUsage(this.db, ctx.apiKey.id, reserved);
      // 2) Apply the actual usage (realized input + output). Missing pieces
      //    already fell back to estimates upstream (streaming observer /
      //    buffered read). `usage.input` is TOTAL input including cached
      //    (see readResponseUsage's doc comment) - cached tokens are billed
      //    at a discounted rate by computeCostUsd below, but they must NOT
      //    count toward the daily quota debit or the dashboard token totals,
      //    or a cache hit would burn quota as if it were a fresh token.
      //    Subtract cached back out here so `total` reflects only tokens
      //    actually processed at full cost.
      const realizedInput = Math.max(
        0,
        (usage.input ?? 0) - (usage.cached ?? 0) - (usage.cacheWrite ?? 0),
      );
      const total = realizedInput + (usage.output ?? 0);
      if (total > 0) {
        const costUsd = computeCostUsd(
          getPricingByAlias(this.db, ctx.alias),
          usage.input ?? null,
          usage.output ?? null,
          usage.cached ?? null,
          usage.cacheWrite ?? null,
        );
        addUsage(this.db, ctx.apiKey.id, total);
        addBreakdown(
          this.db,
          ctx.apiKey.id,
          ctx.alias,
          provider?.id ?? null,
          total,
          costUsd,
        );
      }
    } catch (err) {
      this.logger.warn("settle_usage_failed", { err: (err as Error).message });
    }
  }

  // --- single non-streaming turn (for the web-tool loop) --------------------
  //
  // Runs ONE upstream turn in Anthropic Messages shape and returns the parsed
  // Messages response. Reuses the same provider chain, routing and conversion
  // as forward(), but always non-streaming and self-contained (no client `res`
  // involvement). Used by the web-tool agent loop; the normal forward() path is
  // untouched. Returns { ok:false } with a reason on total failure.
  async runMessagesTurn(
    req: Request,
    ctx: ForwardContext,
    messagesBody: Record<string, unknown>,
  ): Promise<
    | { ok: true; body: Record<string, unknown>; usage: StreamUsageLike }
    | { ok: false; status: number; reason: string }
  > {
    const chain = this.buildChain(ctx.resolvedModel);
    if (chain.length === 0)
      return { ok: false, status: 502, reason: "no providers" };

    let lastReason = "no attempts";
    let lastStatus = 502;
    for (const entry of chain) {
      const route = this.buildRoute(
        "/v1/messages",
        entry,
        ctx.reqId,
        ctx.alias,
      );
      if (route.unsupported) {
        lastReason = route.unsupported;
        continue;
      }
      // Same widening as forward(): a multi-key provider gets enough attempts
      // to fail an auth-failed/rate-limited key over to a healthy one within
      // this turn, bounded by how many keys it actually has.
      const requiresManagedAuth =
        !!entry.provider.catalogId &&
        !!providerAuthIntegration(entry.provider.catalogId);
      const turnKeys = requiresManagedAuth
        ? (this.providerCredentials?.candidates(entry.provider.id) ?? [])
        : listEnabledCredentials(this.db, entry.provider.id);
      if (requiresManagedAuth && turnKeys.length === 0) {
        lastReason = "managed authentication is not connected";
        continue;
      }
      // Same "all keys dead" guard as forward() - see its comment. A
      // genuinely keyless provider (0 keys ever configured) still routes.
      if (turnKeys.length === 0) {
        const total = countProviderKeys(this.db, entry.provider.id).total;
        if (total > 0) {
          lastReason = `all ${total} key(s) dead (auth-failed/disabled)`;
          this.logger.warn("provider_keys_exhausted", {
            provider: entry.provider.id,
            model: entry.upstreamModel,
            totalKeys: total,
            failover:
              entry === chain[chain.length - 1] ? "exhausted" : "next-provider",
          });
          continue;
        }
      }
      const usable = this.keyHealth.usableCount(
        entry.provider.id,
        turnKeys,
        entry.upstreamModel,
      );
      if (turnKeys.length > 0 && usable === 0) {
        const nextReadyAt = this.keyHealth.nextReadyAt(
          entry.provider.id,
          turnKeys,
          entry.upstreamModel,
        );
        lastReason = nextReadyAt
          ? `all ${turnKeys.length} enabled key(s) rate-limited until ${new Date(nextReadyAt).toISOString()}`
          : `all ${turnKeys.length} enabled key(s) unavailable`;
        this.logger.warn("provider_keys_exhausted", {
          provider: entry.provider.id,
          model: entry.upstreamModel,
          enabledKeys: turnKeys.length,
          usableKeys: usable,
          nextReadyAt: nextReadyAt ? new Date(nextReadyAt).toISOString() : null,
          failover:
            entry === chain[chain.length - 1] ? "exhausted" : "next-provider",
        });
        continue;
      }
      const attempts = Math.max(
        1,
        entry.provider.retryAttempts,
        Math.min(usable || 1, turnKeys.length || 1),
      );
      const tried = new Set<string>();
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const r = await this.runOneTurnAttempt(
          req,
          ctx,
          entry.provider,
          entry.upstreamModel,
          route,
          messagesBody,
          tried,
          requiresManagedAuth,
        );
        if (r.ok) return r;
        lastReason = r.reason;
        lastStatus = r.status;
        const remainingUsable = this.keyHealth.usableCount(
          entry.provider.id,
          turnKeys,
          entry.upstreamModel,
        );
        const exhaustedThisProvider =
          turnKeys.length > 0 && remainingUsable === 0;
        if (exhaustedThisProvider) {
          const nextReadyAt = this.keyHealth.nextReadyAt(
            entry.provider.id,
            turnKeys,
            entry.upstreamModel,
          );
          lastReason = nextReadyAt
            ? `all ${turnKeys.length} enabled key(s) rate-limited until ${new Date(nextReadyAt).toISOString()}`
            : `all ${turnKeys.length} enabled key(s) dead/unavailable`;
          this.logger.warn("provider_keys_exhausted", {
            provider: entry.provider.id,
            model: entry.upstreamModel,
            remainingUsableKeys: remainingUsable,
            nextReadyAt: nextReadyAt
              ? new Date(nextReadyAt).toISOString()
              : null,
            failover:
              entry === chain[chain.length - 1] ? "exhausted" : "next-provider",
          });
          break;
        }
        if (
          r.retryable &&
          attempt < attempts &&
          !r.usageCreditsRequired &&
          !r.modelCreditsRequired
        )
          await sleep(entry.provider.retryIntervalMs);
        else if (!r.retryable) break; // move to next provider
      }
    }
    return { ok: false, status: lastStatus, reason: lastReason };
  }

  private async runOneTurnAttempt(
    req: Request,
    ctx: ForwardContext,
    provider: Provider,
    upstreamModel: string,
    route: Route,
    messagesBody: Record<string, unknown>,
    tried: Set<string>,
    managed: boolean,
  ): Promise<
    | { ok: true; body: Record<string, unknown>; usage: StreamUsageLike }
    | {
        ok: false;
        status: number;
        reason: string;
        retryable: boolean;
        usageCreditsRequired?: boolean;
        modelCreditsRequired?: boolean;
        creditBalanceExhausted?: boolean;
      }
  > {
    // Health-aware key pick for the (non-streaming) web-tool turn. Each turn is
    // a fresh selection so a rate-limited/auth-failed key is skipped. Picked up
    // front so the builder sees the selected key.
    const turnKeys = managed
      ? (this.providerCredentials?.candidates(provider.id) ?? [])
      : listEnabledCredentials(this.db, provider.id);
    const pick = this.keyHealth.select(
      provider.id,
      turnKeys,
      upstreamModel,
      tried,
    );
    if (pick) tried.add(pick.keyHash);
    let managedCredential = null as Awaited<
      ReturnType<ProviderCredentialService["resolveManaged"]>
    >;
    if (managed && pick) {
      try {
        managedCredential =
          (await this.providerCredentials?.resolveHealthKey(
            provider.id,
            pick.key,
          )) ?? null;
      } catch (error) {
        this.keyHealth.markAuthFailed(
          provider.id,
          pick.keyHash,
          401,
          (error as Error).message,
        );
        return {
          ok: false,
          status: 401,
          reason: `managed authentication unavailable: ${(error as Error).message}`,
          retryable: true,
        };
      }
    }
    const key = managedCredential?.value ?? pick?.key ?? null;
    const keyMetadata =
      managedCredential?.metadata ??
      (pick
        ? (getProviderKeyByHash(this.db, provider.id, pick.keyHash)?.metadata ??
          {})
        : {});

    // Convert Messages -> provider format (via the ordered request stages), force
    // non-streaming, stamp model, then let the adapter build the final request.
    // Fresh per-attempt ctx so a request hook's URL/header rewrites don't leak.
    // `headers` built BEFORE the request stages run (client headers first, the
    // gateway's own values layered on top and winning) - see attemptOnce's
    // matching comment / TransformCtx.headers's/apiKey's doc comments.
    const attemptCtx: TransformCtx = {
      ...route.xctx,
      apiKey: key,
      keyMetadata,
      headers: this.buildHeaders(req, provider, key),
      urlOverride: undefined,
    };
    let serialized: string;
    let upstreamUrl: URL;
    let headers: Record<string, string>;
    try {
      const reqBody = { ...messagesBody, model: upstreamModel };
      const converted = applyBodyTransforms(
        route.request,
        reqBody,
        attemptCtx,
        this.stageApplyLogger(ctx, "req"),
      );
      delete converted.stream;

      const defaultUrl =
        attemptCtx.urlOverride ??
        buildUpstreamUrl(provider, route.forwardPath).toString();
      const defaultHeaders = attemptCtx.headers!;
      const built = route.adapter.buildFor(route.providerFmt, {
        provider,
        model: upstreamModel,
        body: converted,
        apiKey: key,
        keyMetadata,
        clientFmt: route.clientFmt,
        providerFmt: route.providerFmt,
        endpointKind: route.endpointKind,
        forwardPath: route.forwardPath,
        baseUrl: provider.baseUrl,
        basePath: provider.basePath,
        resolve: makeResolve(provider, route.forwardPath),
        url: defaultUrl,
        headers: defaultHeaders,
      });
      delete built.body.stream;
      serialized = JSON.stringify(built.body);
      upstreamUrl = new URL(built.url);
      headers = {
        ...built.headers,
        "content-length": String(Buffer.byteLength(serialized)),
      };
    } catch (err) {
      return {
        ok: false,
        status: 500,
        reason: `request build failed: ${(err as Error).message}`,
        retryable: false,
      };
    }

    const timing: AttemptTiming = { startedAtMs: Date.now() };
    timing.dispatchedAtMs = timing.startedAtMs;
    const traceAttempt = (status: number | null, error: string | null) => {
      if (!ctx.trace) return;
      appendAttempt(ctx.trace, {
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        keyMask:
          managedCredential?.mask ?? (pick ? maskProviderKey(pick.key) : null),
        status,
        outcome: error ? "error" : "ok",
        error,
        ...attemptTimings(timing),
      });
    };
    let res: JsonResponse;
    try {
      res = await requestJson({
        url: upstreamUrl.toString(),
        headers,
        body: serialized,
        timeoutMs: provider.requestTimeoutMs,
        tlsVerify: provider.tlsVerify,
        agent: dispatchAgent(provider.proxy, upstreamUrl.protocol === "https:"),
        onHeaders: () => {
          timing.headersAtMs = Date.now();
        },
      });
    } catch (err) {
      traceAttempt(null, (err as Error).message);
      return {
        ok: false,
        status: 502,
        reason: (err as Error).message,
        retryable: true,
      };
    }
    traceAttempt(
      res.status,
      res.status >= 200 && res.status < 300 ? null : `HTTP ${res.status}`,
    );

    const captureClaudeUsage = () => {
      if (!pick || provider.catalogId !== "claude-code") return;
      try {
        const captured = {
          ...filterUnifiedRateLimitHeaders(res.headers),
          ...filterStandardRateLimitHeaders(res.headers),
        };
        if (Object.keys(captured).length)
          upsertUnifiedUsage(
            this.db,
            provider.id,
            pick.keyHash,
            captured,
            res.status,
          );
      } catch (err) {
        this.logger.warn("claude_usage_capture_failed", {
          provider: provider.id,
          err: (err as Error).message,
        });
      }
    };

    if (RETRY_STATUS.has(res.status)) {
      const errBody = res.text;
      if (
        isClaudeCodeUsageCreditsError({
          status: res.status,
          catalogId: provider.catalogId,
          upstreamModel,
          body: errBody,
        })
      )
        return {
          ok: false,
          status: res.status,
          reason: "Claude Code key lacks long-context usage credits",
          retryable: true,
          usageCreditsRequired: true,
        };

      // Premium-model usage-credits 429 (see the buffered path): skip + rotate,
      // no penalty - the key just lacks Fable/Mythos access.
      if (
        isClaudeCodeModelCreditsError({
          status: res.status,
          catalogId: provider.catalogId,
          upstreamModel,
          body: errBody,
        })
      )
        return {
          ok: false,
          status: res.status,
          reason: "Claude Code key lacks usage credits for this model",
          retryable: true,
          modelCreditsRequired: true,
        };

      captureClaudeUsage();
      const now = Date.now();
      const rateLimitHint =
        res.status === 429 ? parseRateLimitHint(res.headers) : null;
      const scope = classifyAnthropicRateLimit({
        status: res.status,
        catalogId: provider.catalogId,
        upstreamModel,
        headers: res.headers,
      });
      const cd = this.resolveRateLimit(scope, rateLimitHint, now);
      logUpstreamNon2xx(this.logger, {
        status: res.status,
        provider: provider.id,
        upstreamModel,
        path: ctx.clientPath,
        keyMask: pick ? maskProviderKey(pick.key) : null,
        requestHeaders: headers,
        responseHeaders: res.headers,
        body: errBody,
        category:
          scope.scope === "model"
            ? "Fable quota exhausted web-tool turn"
            : "retryable web-tool turn",
        details: {
          rateLimitScope: scope.scope,
          rateLimitReason: scope.reason,
          ...(cd.rateLimitMs !== undefined
            ? { rateLimitMs: cd.rateLimitMs }
            : {}),
          ...(cd.resetAt
            ? { rateLimitResetAt: new Date(cd.resetAt).toISOString() }
            : {}),
          ...(cd.fableCooldownMs !== undefined
            ? { fableCooldownMs: cd.fableCooldownMs }
            : {}),
          ...(cd.source ? { rateLimitSource: cd.source } : {}),
        },
      });
      if (pick && res.status === 429) {
        if (scope.scope === "model")
          this.keyHealth.markModelCooldown(
            provider.id,
            pick.keyHash,
            scope.modelClass,
            cd.rateLimitMs ?? 60_000,
            res.status,
            `status ${res.status}: ${errBody.slice(0, 200)}`,
          );
        else {
          this.keyHealth.markRateLimited(
            provider.id,
            pick.keyHash,
            cd.rateLimitMs ?? 60_000,
            res.status,
            `status ${res.status}: ${errBody.slice(0, 200)}`,
          );
          // See forward()'s 429 branch: layer a separate Fable-only cooldown
          // when a global rate limit also maxed 7d_oi, so base recovers first.
          if (cd.fableCooldownMs !== undefined)
            this.keyHealth.markModelCooldown(
              provider.id,
              pick.keyHash,
              "fable",
              cd.fableCooldownMs,
              res.status,
              "Fable 7d_oi exhausted (base recovers sooner)",
            );
        }
        this.keyHealth.recordFailure(
          provider.id,
          pick.keyHash,
          upstreamModel,
          res.status,
          // Preserve premium (Fable) class evidence whenever a Fable window
          // drove this 429 (model-scoped, or global that also maxed 7d_oi).
          scope.scope === "model" || cd.fableCooldownMs !== undefined
            ? "model"
            : "global",
        );
      }
      return {
        ok: false,
        status: res.status,
        reason: `status ${res.status}: ${errBody.slice(0, 200)}`,
        retryable: true,
      };
    }

    captureClaudeUsage();
    if (res.status < 200 || res.status >= 300) {
      // Out of credits (402): same silent skip + rotate as the buffered path
      // and as the premium-model usage-credits 429 above - no health
      // penalty, the key still works fine for free models.
      if (NO_CREDIT_STATUS.has(res.status)) {
        return {
          ok: false,
          status: res.status,
          reason: `Key lacks usage credits for ${upstreamModel} (status ${res.status}: ${res.text.slice(0, 200)})`,
          retryable: true,
          modelCreditsRequired: true,
        };
      }
      // Anthropic "credit balance too low" 400: the key is fine, the account is
      // just out of prepaid funds. Penalize (long cooldown) instead of
      // disabling, and rotate to another key.
      if (
        isAnthropicCreditBalanceError({
          status: res.status,
          catalogId: provider.catalogId,
          providerFmt: route.providerFmt,
          body: res.text,
        })
      ) {
        if (pick)
          this.keyHealth.markRateLimited(
            provider.id,
            pick.keyHash,
            CREDIT_BALANCE_COOLDOWN_MS,
            res.status,
            `credit balance too low: ${res.text.slice(0, 200)}`,
          );
        return {
          ok: false,
          status: res.status,
          reason: `Anthropic key has insufficient credit balance (status ${res.status}: ${res.text.slice(0, 200)})`,
          retryable: true,
          creditBalanceExhausted: true,
        };
      }
      // Same non-compliant-status auth error as the main forwarding path
      // (handleUpstreamResponse) - see its comment for why this can't ride
      // AUTH_FAIL_STATUS.
      if (
        isAnthropicAccountAuthError({
          status: res.status,
          catalogId: provider.catalogId,
          providerFmt: route.providerFmt,
          body: res.text,
        })
      ) {
        if (pick)
          this.keyHealth.markAuthFailed(
            provider.id,
            pick.keyHash,
            res.status,
            `account auth error (400): ${res.text.slice(0, 200)}`,
          );
        return {
          ok: false,
          status: res.status,
          reason: `Anthropic account auth error (status ${res.status}: ${res.text.slice(0, 200)})`,
          retryable: true,
        };
      }
      // A Zen free-tier refusal is a verdict on the request, not the key -
      // never let it disable/lock out the (anonymous) key here either.
      const authFailed =
        AUTH_FAIL_STATUS.has(res.status) &&
        !(
          provider.catalogId === "opencode" &&
          isOpencodeFreeTierRefusal(res.status, res.text)
        );
      logUpstreamNon2xx(this.logger, {
        status: res.status,
        provider: provider.id,
        upstreamModel,
        path: ctx.clientPath,
        keyMask: pick ? maskProviderKey(pick.key) : null,
        requestHeaders: headers,
        responseHeaders: res.headers,
        body: res.text,
        category: authFailed
          ? "authentication failure web-tool turn"
          : "non-retryable web-tool turn",
      });
      if (pick && authFailed) {
        if (managed)
          this.providerCredentials?.rejectHealthKey(provider.id, pick.key);
        this.keyHealth.markAuthFailed(
          provider.id,
          pick.keyHash,
          res.status,
          `upstream ${res.status}: ${res.text.slice(0, 300)}`,
        );
        if (!managed)
          this.disableDeadKey(provider.id, pick.keyHash, res.status);
      }
      return {
        ok: false,
        status: res.status,
        reason: `upstream ${res.status}: ${res.text.slice(0, 300)}`,
        // Auth failure: the key is dead, not the request - retry this
        // provider so the next attempt picks a different (now-disabled-key-
        // excluded) key instead of immediately failing over to the next
        // provider in the chain.
        retryable: authFailed,
      };
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(stripInvisible(res.text)) as Record<string, unknown>;
    } catch (err) {
      return {
        ok: false,
        status: 502,
        reason: `bad upstream JSON: ${(err as Error).message}`,
        retryable: false,
      };
    }

    // Bridge provider-shape -> Messages shape so the loop always sees Messages.
    // Thinking extraction is the first response stage (a pre-bridge, provider-
    // format-tagged default), so route.response handles it before the bridge.
    let messages: Record<string, unknown> = parsed;
    try {
      messages = applyBodyTransforms(
        route.response,
        parsed,
        route.xctx,
        this.stageApplyLogger(ctx, "resp"),
      );
    } catch {
      messages = parsed;
    }
    if (pick)
      this.keyHealth.recordSuccess(provider.id, pick.keyHash, upstreamModel);
    const usage = readResponseUsage(parsed);
    return { ok: true, body: messages, usage };
  }

  // --- web-tool loop hook ---------------------------------------------------

  private hasWebTools(body: Record<string, unknown>): boolean {
    const p = detectWebTools(body);
    return p.search || p.fetch;
  }

  // Drive the Firecrawl-backed web-tool loop for one request, then settle usage
  // + write the request log exactly once (same accounting as a normal request).
  private async forwardWebToolLoop(
    req: Request,
    res: Response,
    ctx: ForwardContext,
    startedAt: number,
  ): Promise<void> {
    // The loop works in Anthropic Messages shape internally (it inspects
    // tool_use blocks). A Chat-format client sends a chat-shaped body, so convert
    // it here - the seam the loop's contract expects ("if the client spoke
    // chat/responses, the body is handed to us in Messages shape"). The loop
    // still emits back in the client's own format (it keys off the client path).
    if (pathFmt(ctx.clientPath) === "chat") {
      try {
        ctx = { ...ctx, requestBody: chatRequestToMessages(ctx.requestBody) };
      } catch (err) {
        this.logger.warn("web_tool_normalize_failed", {
          err: (err as Error).message,
        });
        // Fall through with the original body; detectWebTools still works on it.
      }
    }
    const present = detectWebTools(ctx.requestBody);
    const cfg = ctx.webTools!;
    // Upstream provider for logging attribution only (the loop selects the
    // upstream internally per turn via runMessagesTurn -> buildChain).
    const chain = this.buildChain(ctx.resolvedModel);
    const logProvider = chain[0]?.provider ?? null;
    const upstreamModel = chain[0]?.upstreamModel ?? null;

    this.logger.info("web_tool_loop_start", {
      model: ctx.alias,
      provider: cfg.provider || DEFAULT_PROVIDER,
      search: present.search,
      fetch: present.fetch,
      stream: ctx.isStream,
    });

    // The web provider that actually runs search/fetch (Firecrawl, etc.).
    const webProvider = getWebProvider({
      provider: cfg.provider || DEFAULT_PROVIDER,
      baseUrl: cfg.baseUrl || undefined,
      apiKey: cfg.apiKey || null,
    });

    let result: LoopResult;
    try {
      result = await runWebToolLoop(req, res, ctx, present, {
        engine: this,
        logger: this.logger,
        provider: webProvider,
      });
    } catch (err) {
      result = {
        status: 502,
        usage: {},
        error: `web-tool loop crashed: ${(err as Error).message}`,
      };
    }

    if (result.error && !res.headersSent) {
      this.finish502(res, result.error);
    }

    this.settleUsage(ctx, logProvider, result.usage);
    this.recordLog(
      ctx,
      logProvider,
      upstreamModel,
      result.error ? result.status : 200,
      result.usage.input ?? (ctx.inputTokens || null),
      result.usage.output ?? null,
      result.usage.cached ?? null,
      result.usage.cacheWrite ?? null,
      result.error ?? null,
      startedAt,
      result.response ? safeCaptureResponse(result.response) : null,
    );
  }

  // --- request logging ------------------------------------------------------

  recordUnhandled(
    ctx: ForwardContext,
    status: number,
    error: string,
    startedAt: number,
  ): void {
    this.recordLog(
      ctx,
      null,
      null,
      status,
      null,
      null,
      null,
      null,
      error,
      startedAt,
      null,
      undefined,
      "gateway_error",
    );
  }

  private recordLog(
    ctx: ForwardContext,
    provider: Provider | null,
    upstreamModel: string | null,
    status: number | null,
    inputTokens: number | null,
    outputTokens: number | null,
    cachedTokens: number | null,
    cacheWriteTokens: number | null,
    error: string | null,
    startedAt?: number,
    debugResponse?: ResponseSummary | null,
    upstreamKey: { hash: string | null; mask: string | null } = {
      hash: null,
      mask: null,
    },
    streamOutcome?: RequestOutcome,
  ): void {
    if (ctx.observation) ctx.observation.logged = true;
    const endedAt = Date.now();
    const requestStart = ctx.trace?.startedAtMs ?? startedAt;
    const latencyMs =
      requestStart === undefined ? null : Math.max(0, endedAt - requestStart);
    const outputAt = ctx.observation?.firstOutputAtMs;
    const ttftMs =
      outputAt === undefined || requestStart === undefined || latencyMs === null
        ? null
        : Math.min(latencyMs, Math.max(0, outputAt - requestStart));
    const outcome: RequestOutcome =
      streamOutcome ??
      (status === 499
        ? "client_cancelled"
        : status === 429 ||
            (status === 503 && error?.startsWith(THROTTLE_MARKER))
          ? "rate_limited"
          : status !== null && status >= 200 && status < 300 && !error
            ? "completed"
            : status !== null && status >= 400 && status < 500
              ? "client_error"
              : (ctx.observation?.lastOutcome ??
                (provider ? "upstream_error" : "gateway_error")));
    try {
      // Token and cost figures describe what a successful request actually
      // consumed. On failure the callers hand us the pre-flight estimate
      // (ctx.inputTokens) and no provider usage was observed - so writing it
      // would book phantom tokens and spend the key was never charged for.
      // Failed rows carry status + error only; the dashboard aggregates rely
      // on this.
      const ok = status !== null && status >= 200 && status < 300;
      const inTokens = ok ? inputTokens : null;
      const outTokens = ok ? outputTokens : null;
      const cached = ok ? cachedTokens : null;
      const cacheWrite = ok ? cacheWriteTokens : null;
      const costBreakdown = ok
        ? computeCostBreakdownUsd(
            getPricingByAlias(this.db, ctx.alias),
            inTokens,
            outTokens,
            cached,
            cacheWrite,
          )
        : null;
      const costUsd = costBreakdown?.total ?? null;
      if (this.traceSink && ctx.trace) {
        try {
          // Guarded even with no sink configured: a later safety net must see
          // emitted=true and skip, not re-enqueue into a replaced sink.
          ctx.trace.emitted = true;
          const capture = ctx.trace.captureContent;
          this.traceSink.enqueue(
            buildTraceSpans(ctx, {
              providerId: provider?.id ?? null,
              providerName: provider?.name ?? null,
              upstreamModel,
              status,
              inputTokens: inTokens,
              outputTokens: outTokens,
              cachedTokens: cached,
              cacheWriteTokens: cacheWrite,
              costUsd,
              costBreakdown,
              error,
              latencyMs,
              outcome,
              failedOver: ctx.observation?.failedOver,
              requestContent: capture
                ? packForSink(ctx.debugRequest, TRACE_BUDGET)
                : null,
              responseContent: capture
                ? packForSink(debugResponse, TRACE_BUDGET)
                : null,
            }),
          );
        } catch (err) {
          this.logger.warn("trace_emit_failed", {
            err: (err as Error).message,
          });
        }
      }
      insertRequestLog(this.db, {
        apiKeyId: ctx.apiKey?.id ?? null,
        apiKeyName: ctx.apiKey?.name ?? null,
        userId: ctx.apiKey?.userId ?? null,
        model: ctx.alias,
        providerId: provider?.id ?? null,
        providerName: provider?.name ?? null,
        upstreamModel,
        upstreamKeyHash: upstreamKey.hash,
        upstreamKeyMask: upstreamKey.mask,
        status,
        inputTokens: inTokens,
        outputTokens: outTokens,
        cachedTokens: cached,
        cacheWriteTokens: cacheWrite,
        latencyMs,
        ttftMs,
        outcome,
        failedOver: ctx.observation?.failedOver ?? false,
        traceId: ctx.trace?.traceId ?? null,
        client: ctx.client,
        path: ctx.clientPath,
        stream: ctx.isStream,
        error,
        debugRequest: ctx.debug
          ? packForSink(ctx.debugRequest, DEBUG_BUDGET)
          : null,
        debugResponse: ctx.debug
          ? packForSink(debugResponse, DEBUG_BUDGET)
          : null,
        costUsd,
      });
    } catch (err) {
      this.logger.warn("log_insert_failed", { err: (err as Error).message });
    }
  }

  // --- transform trace -------------------------------------------------------

  // Build the per-stage apply callback for applyBodyTransforms. Returns
  // undefined when debug logging is off (ctx.reqId unset) so there's zero cost.
  private stageApplyLogger(
    ctx: ForwardContext,
    dir: "req" | "resp",
  ): ((name: string, changed: boolean) => void) | undefined {
    const reqId = ctx.reqId;
    if (!reqId) return undefined;
    return (name, changed) =>
      this.logger.transform(dir, name, { reqId, changed });
  }

  // --- headers --------------------------------------------------------------
  // Key selection + round-robin rotation now live in KeyHealthStore (this.keyHealth).

  // Compose the FULL outbound header table for one attempt - the base a
  // request transform edits via ctx.headers (see TransformCtx.headers's doc
  // comment) and, after those edits, the default set handed to the adapter's
  // build phase. Two layers, in order:
  //   1. client passthrough - every inbound header except hop-by-hop ones
  //      (Connection, Keep-Alive, …) and host/content-length (the gateway
  //      always owns those). `authorization`/`x-api-key` are ALSO dropped
  //      here UNLESS the provider has no gateway-held auth to apply instead
  //      (authScheme "passthrough", or no key configured at all) - see
  //      `forwardClientAuth` below. A client can never smuggle its own auth
  //      past a REAL gateway-held key, but when there is no gateway key the
  //      client's own credentials are the only auth this request has, so
  //      dropping them would send an unauthenticated request instead of
  //      forwarding what the client already provided.
  //   2. the gateway's own values, layered on top and WINNING on collision:
  //      host, auth (from the selected key, per provider.authScheme - a
  //      no-op for "passthrough" or a null key, by design, see
  //      `applyAuthHeaders`), provider.extraHeaders, then content-type/accept
  //      defaults (only if the client didn't already set one).
  // The body isn't final until the builder runs, so content-length is set by
  // the caller after serialization, not here.
  private buildHeaders(
    req: Request,
    provider: Provider,
    key: string | null,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    const clientHeaders = (req.headers || {}) as Record<string, unknown>;
    // No gateway-held key will be applied for this attempt (passthrough
    // scheme, or the provider simply has no key configured) - the client's
    // own authorization/x-api-key IS the auth for this request, so it must
    // survive the passthrough loop instead of being silently dropped.
    const forwardClientAuth = provider.authScheme === "passthrough" || !key;
    for (const [k, v] of Object.entries(clientHeaders)) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP.has(lk)) continue;
      if (lk === "host" || lk === "content-length") continue;
      if (lk === "x-anthropic-billing-header") continue;
      if ((lk === "authorization" || lk === "x-api-key") && !forwardClientAuth)
        continue;
      if (v === undefined) continue;
      out[k] = Array.isArray(v) ? (v[0] as string) : (v as string);
    }
    out["host"] = provider.host || hostFromUrl(provider.baseUrl);
    applyAuthHeaders(out, provider.authScheme, key);
    for (const [k, v] of Object.entries(provider.extraHeaders || {}))
      out[k] = v;
    if (!out["content-type"]) out["content-type"] = "application/json";
    if (!out["accept"]) out["accept"] = "application/json";
    return out;
  }
}

// Format conversion tables + thinking helpers live in formats/pipeline.ts;
// pure response-path helpers (safeCaptureResponse, shortId, header filters,
// sleep) live in ./engine-support/utils (imported above).

function firstOutputRecorder(
  ctx: ForwardContext,
  timing: AttemptTiming,
): () => void {
  return () => {
    const now = Date.now();
    timing.firstOutputAtMs ??= now;
    if (ctx.observation) ctx.observation.firstOutputAtMs ??= now;
    if (ctx.trace) ctx.trace.firstOutputAtMs ??= now;
  };
}

function attemptTimings(timing: AttemptTiming) {
  const { startedAtMs, dispatchedAtMs, headersAtMs, firstOutputAtMs } = timing;
  return {
    startedAtMs,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    dispatchMs:
      dispatchedAtMs === undefined
        ? undefined
        : Math.max(0, dispatchedAtMs - startedAtMs),
    headersMs:
      dispatchedAtMs === undefined || headersAtMs === undefined
        ? undefined
        : Math.max(0, headersAtMs - dispatchedAtMs),
    ttftMs:
      dispatchedAtMs === undefined || firstOutputAtMs === undefined
        ? undefined
        : Math.max(0, firstOutputAtMs - dispatchedAtMs),
  };
}

// Serialize a distilled payload for one sink. Never throws: losing the capture
// must not cost the request-log row or the trace itself.
function packForSink(value: unknown, budget: ContentBudget): string | null {
  if (value === null || value === undefined) return null;
  try {
    return serializeContent(value, budget);
  } catch {
    return null;
  }
}
