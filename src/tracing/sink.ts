import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "../logger";
import { encodeSpans, randomHex, resolveTarget, type OtlpConfig } from "./otlp";
import type {
  SpanDraft,
  TraceSink,
  TraceStatus,
  TraceTestResult,
} from "./types";

const MAX_QUEUED_SPANS = 2000;
const MAX_FLUSH_SPANS = 100;
const FLUSH_INTERVAL_MS = 5000;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30000;

export class OtlpHttpSink implements TraceSink {
  // Each enqueue is one complete trace. Do not split it between posts or
  // evict its children separately from its root.
  private queue: SpanDraft[][] = [];
  private queuedSpans = 0;
  private sentSpans = 0;
  private failedFlushes = 0;
  private droppedSpans = 0;
  private lastSuccessAt: string | null = null;
  private lastError: TraceStatus["lastError"] = null;
  private inFlight: Promise<void> | null = null;
  private consecutiveFailures = 0;
  private nextAttemptAt = 0;
  private warnedErrors = new Set<string>();
  private disposed = false;
  private timer: NodeJS.Timeout;

  constructor(
    private readonly cfg: OtlpConfig,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref();
  }

  enqueue(spans: SpanDraft[]): void {
    try {
      if (this.disposed || !spans.length) return;
      if (spans.length > MAX_FLUSH_SPANS) {
        this.droppedSpans += spans.length;
        return;
      }
      this.queue.push(spans);
      this.queuedSpans += spans.length;
      this.trimQueue();
    } catch {
      /* Export must not affect forwarding. */
    }
  }

  private trimQueue(): void {
    let excess = 0;
    while (this.queuedSpans > MAX_QUEUED_SPANS) {
      const count = this.queue[excess++].length;
      this.queuedSpans -= count;
      this.droppedSpans += count;
    }
    if (excess) this.queue.splice(0, excess);
  }

  async flush(timeoutMs?: number): Promise<void> {
    try {
      if (this.disposed) return;
      if (timeoutMs === undefined) {
        if (
          !this.inFlight &&
          this.queuedSpans &&
          Date.now() >= this.nextAttemptAt
        ) {
          await this.startPost(this.cfg.timeoutMs);
        }
        return;
      }
      const deadline = Date.now() + timeoutMs;
      // An explicit flush may bypass an active backoff once, but only if it can
      // still fit a retry inside the deadline; a flush that times out before
      // attempting must leave the schedule intact so the periodic flush keeps
      // honoring it instead of hammering a failing collector every 5 seconds.
      let bypassedBackoff = false;
      const signal = AbortSignal.timeout(timeoutMs);
      while (!this.disposed && (this.inFlight || this.queuedSpans)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const backoff = this.nextAttemptAt - Date.now();
        if (!this.inFlight && backoff > 0) {
          if (!bypassedBackoff && backoff < remaining) {
            this.nextAttemptAt = 0;
            bypassedBackoff = true;
            continue;
          }
          if (backoff >= remaining) break;
          await sleep(backoff, undefined, { signal });
          continue;
        }
        const pending =
          this.inFlight ??
          this.startPost(Math.min(remaining, this.cfg.timeoutMs));
        const wait = new AbortController();
        try {
          await Promise.race([
            pending,
            sleep(remaining, undefined, { signal: wait.signal }),
          ]);
        } finally {
          wait.abort();
        }
      }
    } catch {
      /* Best effort; never reject. */
    }
  }

  private startPost(timeoutMs: number): Promise<void> {
    this.inFlight = this.postBatch(timeoutMs).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async postBatch(timeoutMs: number): Promise<void> {
    let count = 0;
    let groups = 0;
    for (const trace of this.queue) {
      if (count + trace.length > MAX_FLUSH_SPANS) break;
      count += trace.length;
      groups++;
    }
    const batch = this.queue.splice(0, groups);
    this.queuedSpans -= count;
    let status: number | null = null;
    let message: string;
    try {
      const res = await this.post(batch.flat(), timeoutMs);
      status = res.status;
      if (res.ok) {
        const { rejected, detail } = await readExportResult(res, count);
        this.sentSpans += count - rejected;
        this.droppedSpans += rejected;
        const at = new Date().toISOString();
        if (rejected < count) this.lastSuccessAt = at;
        if (detail) this.lastError = { at, status, message: detail };
        // OTLP partial rejection is permanent. Retrying would duplicate accepted spans.
        this.consecutiveFailures = this.nextAttemptAt = 0;
        return;
      }
      message = await responseDetail(res).catch(() => `HTTP ${res.status}`);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    this.lastError = { at: new Date().toISOString(), status, message };
    if (status === null || status === 429 || status >= 500) {
      this.failedFlushes++;
      this.nextAttemptAt =
        Date.now() +
        Math.min(
          BACKOFF_MAX_MS,
          BACKOFF_BASE_MS * 2 ** ++this.consecutiveFailures,
        );
      if (!this.disposed) {
        this.queue.unshift(...batch);
        this.queuedSpans += count;
        this.trimQueue();
      }
    } else {
      this.droppedSpans += count;
      this.consecutiveFailures = this.nextAttemptAt = 0;
      const key = `${status}:${message.slice(0, 40)}`;
      if (!this.warnedErrors.has(key)) {
        if (this.warnedErrors.size >= 100) this.warnedErrors.clear();
        this.warnedErrors.add(key);
        this.logger.warn("trace_export_rejected", { status, message });
      }
    }
  }

  private post(spans: SpanDraft[], timeoutMs: number): Promise<Response> {
    const { url, headers } = resolveTarget(this.cfg);
    return this.fetchImpl(url, {
      method: "POST",
      headers,
      redirect: "manual",
      body: JSON.stringify(encodeSpans(this.cfg, spans)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  status(): TraceStatus {
    return {
      enabled: !this.disposed,
      queuedSpans: this.queuedSpans,
      sentSpans: this.sentSpans,
      droppedSpans: this.droppedSpans,
      failedFlushes: this.failedFlushes,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
    };
  }

  async testTrace(): Promise<TraceTestResult> {
    try {
      const res = await this.post(
        [
          {
            name: "gateway.test",
            kind: "server",
            traceId: randomHex(16),
            spanId: randomHex(8),
            startMs: Date.now(),
            durationMs: 1,
            status: { ok: true },
            attributes: { "gateway.test": true },
          },
        ],
        this.cfg.timeoutMs,
      );
      if (res.ok) {
        const { rejected, detail, body } = await readExportResult(res, 1);
        return {
          ok: rejected === 0,
          status: res.status,
          detail: detail || body.slice(0, 200),
        };
      }
      const detail = await responseDetail(res).catch(
        () => `HTTP ${res.status}`,
      );
      return { ok: false, status: res.status, detail };
    } catch (error) {
      return {
        ok: false,
        status: null,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  dispose(): void {
    clearInterval(this.timer);
    this.disposed = true;
    this.queue = [];
    this.queuedSpans = 0;
  }
}

async function readExportResult(res: Response, count: number) {
  // Error text is the only variable-sized OTLP response field. Bound the read
  // while leaving room to parse collector messages longer than the UI preview.
  const body = await responseDetail(res, 16_384).catch(() => "");
  let partial: { rejectedSpans?: unknown; errorMessage?: unknown } | undefined;
  try {
    partial = JSON.parse(body)?.partialSuccess;
  } catch {
    /* Empty or non-OTLP response. */
  }
  const value = partial?.rejectedSpans;
  const n =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  const rejected =
    typeof n === "number" && Number.isInteger(n) && n > 0
      ? Math.min(n, count)
      : 0;
  const reason =
    typeof partial?.errorMessage === "string" ? partial.errorMessage : "";
  const detail = rejected
    ? `Collector rejected ${rejected} of ${count} spans${reason ? `: ${reason}` : ""}`
    : reason;
  return { rejected, detail: detail.slice(0, 200), body };
}

async function responseDetail(res: Response, limit = 200): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let remaining = limit * 4;
  try {
    while (text.length < limit && remaining > 0) {
      const { done, value } = await reader.read();
      if (done) return (text + decoder.decode()).slice(0, limit);
      const length = Math.min(value.length, remaining);
      text += decoder.decode(value.subarray(0, length), { stream: true });
      remaining -= length;
    }
    return text.slice(0, limit);
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
