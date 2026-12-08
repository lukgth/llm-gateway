// Global settings - a key/value store with a typed view.

export interface Settings {
  modelPrefix: string;
  exposePrefix: string;
  exposeExempt: string[];
  allowUnknown: boolean;
  defaultMaxOutputTokens: number;
  ssePingInterval: number;
  requestLogRetentionDays: number;
  /** Capture distilled request/response payloads into request logs for
   *  debugging (messages, tools, tool calls, response text). */
  debugLogging: boolean;
  /** Send `x-gateway-provider: <name>` on committed responses so clients can
   *  tell which provider served the request. Off by default: it discloses
   *  routing internals to every client unless an operator opts in. */
  providerHeaderEnabled: boolean;
  /** Back Anthropic's hosted web_search / web_fetch tools with a web provider so
   *  they work against any upstream model (the gateway runs the tool loop). */
  webToolsEnabled: boolean;
  /** Which web provider backs the tools (registry id, e.g. "firecrawl"). */
  webToolsProvider: string;
  /** Provider base URL override (blank = the provider's default endpoint). */
  webProviderBaseUrl: string;
  /** Optional provider API key (blank = keyless where supported). */
  webProviderApiKey: string;
  otelEnabled: boolean;
  otelBackend: "langfuse" | "generic";
  otelEndpoint: string;
  otelPublicKey: string;
  otelSecretKey: string;
  otelEnvironment: string;
  otelSampleRate: number;
  otelCaptureContent: boolean;
  otelServiceName: string;
  otelTimeoutMs: number;
  /** Message returned in Anthropic-compatible auth errors when a known gateway
   *  API key exists but is disabled/revoked. */
  disabledApiKeyMessage: string;
  adminPasswordHash: string | null;
  jwtSecret: string;
}

export const DEFAULT_SETTINGS: Settings = {
  modelPrefix: "",
  exposePrefix: "anthropic/",
  exposeExempt: ["claude"],
  allowUnknown: false,
  defaultMaxOutputTokens: 16384,
  ssePingInterval: 15000,
  requestLogRetentionDays: 30,
  debugLogging: false,
  providerHeaderEnabled: false,
  webToolsEnabled: false,
  webToolsProvider: "firecrawl",
  webProviderBaseUrl: "",
  webProviderApiKey: "",
  otelEnabled: false,
  otelBackend: "langfuse",
  otelEndpoint: "https://cloud.langfuse.com",
  otelPublicKey: "",
  otelSecretKey: "",
  otelEnvironment: "production",
  otelSampleRate: 1,
  otelCaptureContent: false,
  otelServiceName: "llm-gateway",
  otelTimeoutMs: 5000,
  disabledApiKeyMessage:
    "Your API key was revoked. Please contact your gateway's administrator for help.",
  adminPasswordHash: null,
  jwtSecret: "",
};
