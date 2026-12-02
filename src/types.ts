export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  service: string;
  operation: string;
  start: number; // unix ms
  durationMs: number;
  status: "ok" | "error" | "unset";
  tags: Record<string, string | number | boolean>;
}

export interface TraceSummary {
  traceId: string;
  rootService: string;
  rootOperation: string;
  start: number; // unix ms
  durationMs: number;
  spanCount: number;
  errorSpanCount?: number;
  status: "ok" | "error";
}

export interface ServiceStats {
  service: string;
  traceCount: number;
  spanCount: number;
  errorSpanCount: number;
  errorTraceCount: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
}
