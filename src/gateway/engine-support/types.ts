// Pure types for ForwardingEngine's internal routing/attempt plumbing - no
// `this`-bound logic, so they live apart from the class in engine.ts.

import type {
  ApiKey,
  Model,
  ModelTransformConfig,
  Provider,
} from "../../types";
import type { ProviderAdapter } from "../../providers";
import type { TraceContext } from "../../tracing/types";
import type { RequestDistill, ResponseSummary } from "../debug-capture";
import type {
  RequestTransform,
  ResponseTransform,
  StreamTransform,
  TransformCtx,
} from "../../formats/pipeline";

// The three wire formats the gateway understands.
export type Fmt = "chat" | "messages" | "responses";

export type RequestOutcome =
  | "completed"
  | "client_cancelled"
  | "upstream_timeout"
  | "upstream_error"
  | "client_error"
  | "rate_limited"
  | "gateway_error";

export interface AttemptTiming {
  startedAtMs: number;
  dispatchedAtMs?: number;
  headersAtMs?: number;
  firstOutputAtMs?: number;
}

// One resolved hop in a model's fallback chain: the provider to try, the
// upstream model id, its endpoint, plus the effective per-hop context window
// (link override ?? imported-model base) and the imported model's transforms.
//
// familyTransforms/ownTransforms are kept SEPARATE (rather than pre-merged)
// so buildRoute can place them on opposite sides of the adapter's own
// transform stack: builtin -> family defaults -> adapter -> model's own
// overrides. familyTransforms already excludes any entry ownTransforms
// overrides by (id, phase) - see dropOverriddenDefaults.
export interface ChainEntry {
  provider: Provider;
  upstreamModel: string;
  endpoint: string | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  familyTransforms: ModelTransformConfig[];
  ownTransforms: ModelTransformConfig[];
}

// Per-attempt route plan: where to send + the ordered transform stages (format
// conversion + any adapter-custom transforms) for request, response and stream.
// Built by buildRoute from the provider adapter + formats/pipeline.
export interface Route {
  forwardPath: string;
  endpointKind: Fmt;
  providerFmt: Fmt;
  clientFmt: Fmt;
  convert: boolean;
  /** Ordered request-body stages (client -> provider), then custom. */
  request: RequestTransform[];
  /** Ordered buffered-response stages (provider -> client), then custom. */
  response: ResponseTransform[];
  /** Ordered SSE stages (format bridge, then custom). */
  stream: StreamTransform[];
  /** True when a format-level stream bridge is present (for the unsupported check). */
  streamBridged: boolean;
  /** Context passed to every transform. */
  xctx: TransformCtx;
  unsupported?: string;
  /** Adapter that builds the outbound request for this hop (phase 2). */
  adapter: ProviderAdapter;
}

export interface ForwardContext {
  clientPath: string;
  requestBody: Record<string, unknown>;
  resolvedModel: Model | null;
  alias: string;
  apiKey: ApiKey | null;
  inputTokens: number;
  /** Tokens the pipeline optimistically debited from the key's daily counter
   *  (input estimate + reserved max output). Settlement reverses exactly this,
   *  then applies the actual usage - see settleUsage(). */
  reservedTokens: number;
  isStream: boolean;
  client: string | null;
  /** Explicit session/conversation id from incoming HTTP headers (if any). */
  headerSessionId?: string | null;
  /** When true, capture distilled request/response payloads for the debug view.
   *  Read once per request from settings.debugLogging. */
  debug: boolean;
  /** Present only for sampled requests. */
  trace?: TraceContext;
  observation?: {
    firstOutputAtMs?: number;
    lastOutcome?: RequestOutcome;
    failedOver: boolean;
    /** Set once a request-log row was written, so crash handlers don't add a second. */
    logged?: boolean;
  };
  /** Distill payloads for traces or debug logs; only debug permits DB storage. */
  capture?: boolean;
  /** Short correlation id for this request, set only when debug logging is on.
   *  When present it enables the per-transformation trace and ties the trace,
   *  attempts, and the final summary line together. */
  reqId?: string;
  /** Distilled client request, computed once when capture is on. Serialized
   *  per sink (windowed for the DB, lossless for traces) at log time. */
  debugRequest?: RequestDistill | null;
  /** Web-tools config; when enabled, requests carrying the hosted web_search /
   *  web_fetch tools are handled by the gateway's loop against the selected
   *  web provider (see ./web-providers). */
  webTools?: {
    enabled: boolean;
    provider: string; // registry id, e.g. "firecrawl"
    baseUrl: string;
    apiKey: string;
  };
}

export interface AttemptResult {
  committed: boolean;
  /** True when a streaming attempt will settle usage + log itself once its
   *  pipeline ends; the caller must not settle/log again. */
  deferred?: boolean;
  timedOut?: boolean;
  status?: number;
  inputTokens?: number;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  /** Prompt-cache write/creation tokens (subset of inputTokens); null if unknown. */
  cacheWriteTokens?: number | null;
  debugResponse?: ResponseSummary | null;
  reason?: string;
  error?: string | null;
  /** Hash of the upstream key used, so forward() can record its health. */
  keyHash?: string | null;
  /** Immutable masked snapshot of the selected upstream credential. */
  keyMask?: string | null;
  /** Cooldown (ms) parsed from a 429 response's standard rate-limit headers. */
  rateLimitMs?: number;
  /** Absolute epoch ms when a rate-limited key should be usable again. */
  rateLimitResetAt?: number;
  /** Header/source used to derive rateLimitMs (retry-after, ratelimit-reset, etc.). */
  rateLimitSource?: string;
  /** Whether a 429 blocks the key globally or only one model class. */
  rateLimitScope?: "global" | "model";
  /** Model class affected when rateLimitScope is "model" (currently "fable"). */
  rateLimitModelClass?: string;
  /** A SECOND, Fable-only cooldown (ms) to layer on top of a GLOBAL rate limit
   *  when the same Claude Code 429 also exhausted the premium 7d_oi window.
   *  The global cooldown (rateLimitMs, from the base 5h/7d windows) frees the
   *  key for base models on the base clock; this keeps only the Fable class
   *  blocked to its own (longer) 7d_oi reset. Absent for non-Fable 429s. */
  fableCooldownMs?: number;
  /** Operator-facing explanation of the chosen cooldown scope. */
  rateLimitReason?: string;
  /** The upstream returned the Claude Code long-context usage-credits 429 for
   * this key: its subscription plan can't serve this request, but the key is
   * otherwise healthy. The engine rotates to another key WITHOUT logging,
   * cooling, or recording any key-health failure (see forward()'s credit
   * rotation), and only fails the provider over once every key is credit-less. */
  usageCreditsRequired?: boolean;
  /** The upstream returned the Claude Code PREMIUM-model usage-credits 429 for
   * this key: its plan has no Fable/Mythos access, but the key is healthy and
   * can still serve base models. Handled exactly like usageCreditsRequired -
   * rotate to another key with no penalty/cooldown/log - but WITHOUT clearing or
   * setting the long-context credit-proof (that's a different credit ceiling). */
  modelCreditsRequired?: boolean;
  /** The upstream (official Anthropic API) returned a 400 "credit balance is
   * too low" invalid_request_error: the account has no prepaid funds. The key
   * itself isn't broken, so it must NOT be disabled - but it also can't serve
   * anything until the balance is topped up, so the engine rate-limits/cools
   * it down (a penalty, unlike usageCreditsRequired/modelCreditsRequired which
   * apply none) and rotates to another key. */
  creditBalanceExhausted?: boolean;
  /** The pre-flight count_tokens gate found the input over the model's context
   *  window for this provider (Claude Code Sonnet 4.6 → 200k). Abandon this
   *  provider and fail over to the next hop WITHOUT any key-health penalty - the
   *  request simply doesn't fit here, it's not a key/auth/rate-limit problem. */
  skipProvider?: boolean;
  /** The upstream refused the REQUEST itself, not the credential - currently
   *  only OpenCode Zen's free-tier gate (`403 FreeTierError`, see
   *  isOpencodeFreeTierRefusal). The refusal body is committed to the client
   *  verbatim, but forward() must not spend a retry on it or feed it back into
   *  key health: the anonymous key is still perfectly usable. */
  refusal?: boolean;
}

// Upstream-reported usage shape (subset of readResponseUsage's return).
export interface StreamUsageLike {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
}
