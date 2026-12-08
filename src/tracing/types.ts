export type AttrValue = string | number | boolean | string[];
export type Attrs = Record<string, AttrValue>;

export interface SpanDraft {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "server" | "client";
  startMs: number;
  durationMs: number;
  attributes: Attrs;
  status: { ok: boolean; message?: string };
}

export interface AttemptTrace {
  spanId: string;
  providerId: string;
  providerName: string | null;
  upstreamModel: string;
  keyMask: string | null;
  status: number | null;
  outcome: "ok" | "error" | "skipped";
  error: string | null;
  startedAtMs: number;
  durationMs: number;
  dispatchMs?: number;
  headersMs?: number;
  ttftMs?: number;
  failureKind?: string;
}

export interface TraceContext {
  traceId: string;
  spanId: string;
  startedAtMs: number;
  firstOutputAtMs?: number;
  captureContent: boolean;
  attempts: AttemptTrace[];
  attemptsTruncated: number;
  /** Set once this trace's spans have been enqueued for export, so error-path
   *  safety nets (engine_unhandled in the router) never double-emit. */
  emitted?: boolean;
}

export interface TraceStatus {
  enabled: boolean;
  queuedSpans: number;
  sentSpans: number;
  failedFlushes: number;
  droppedSpans: number;
  lastSuccessAt: string | null;
  lastError: { at: string; status: number | null; message: string } | null;
}

export interface TraceTestResult {
  ok: boolean;
  status: number | null;
  detail: string;
}

export interface TraceSink {
  enqueue(spans: SpanDraft[]): void;
  status(): TraceStatus;
  testTrace(): Promise<TraceTestResult>;
  flush(timeoutMs?: number): Promise<void>;
  dispose(): void;
}
