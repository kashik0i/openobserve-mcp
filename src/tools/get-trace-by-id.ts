import { z } from "zod";
import type { InstancePool } from "../client/pool.js";
import type { TraceSpan } from "../types.js";
import { parseOptionalTime, toUnixMs } from "../utils/time.js";
import { assertValidStreamName, escapeSqlString } from "../utils/trace-schema.js";

export const GetTraceByIdInputSchema = z.object({
  trace_id: z.string().regex(/^[a-f0-9]{16,32}$/i).describe("16- or 32-char hex trace ID"),
  instance: z.string().describe("Instance ID to query"),
  stream: z.string().optional().default("default").describe("Trace stream name (default: default)"),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 7d ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
  includeLogs: z
    .boolean()
    .optional()
    .default(false)
    .describe("Also fetch correlated log records matching this trace_id from the logs stream"),
  logStream: z
    .string()
    .optional()
    .default("default")
    .describe("Logs stream name when includeLogs is true (default: default)"),
});

export type GetTraceByIdInput = z.infer<typeof GetTraceByIdInputSchema>;

export interface GetTraceByIdResult {
  traceId: string;
  found: boolean;
  durationMs: number;
  serviceCount: number;
  spanCount: number;
  spans: TraceSpan[];
  logs?: Record<string, unknown>[];
  logsError?: string;
}

const STRUCTURAL_KEYS = new Set([
  "_timestamp",
  "trace_id",
  "span_id",
  "parent_span_id",
  "reference_parent_span_id",
  "reference_parent_trace_id",
  "reference_ref_type",
  "service_name",
  "operation_name",
  "start_time",
  "end_time",
  "duration",
  "span_status",
  "status",
]);

const SENSITIVE_KEY_RE =
  /cookie|authorization|set_cookie|secret|password|passwd|api_key|apikey|access_token|refresh_token|bearer/i;

const DIAGNOSTIC_KEY_ALLOW_RE =
  /^(http_(request_method|method|response_status_code|status_code|status_text|route|target|url|host|scheme|error_|response_time)|url_(path|full|domain|query|scheme)|next_|db_|error_|dns_error_|status_message|status_code|span_kind|otel_kind|service_deployment_environment_name|deployment_environment_name|service_service_version|service_host_name|gen_ai_|mastra_|rpc_|messaging_|cerbos_|exception_|net_|peer_|server_)/;

function normalizeSpanStatus(raw: Record<string, unknown>): "ok" | "error" | "unset" {
  const rawStatus = String(raw.span_status ?? raw.status ?? "").toLowerCase();
  if (rawStatus === "error") return "error";
  const httpRaw = raw.http_response_status_code ?? raw.http_status_code;
  if (httpRaw !== undefined && httpRaw !== null && httpRaw !== "") {
    const code = Number(httpRaw);
    if (Number.isFinite(code) && code >= 500) return "error";
  }
  if (rawStatus === "ok") return "ok";
  return "unset";
}

function extractDiagnosticTags(raw: Record<string, unknown>): Record<string, string | number | boolean> {
  const tags: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (STRUCTURAL_KEYS.has(key)) continue;
    if (SENSITIVE_KEY_RE.test(key)) continue;
    if (!DIAGNOSTIC_KEY_ALLOW_RE.test(key)) continue;
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      tags[key] = value;
    }
  }
  return tags;
}

export function createGetTraceByIdHandler(pool: InstancePool) {
  return async (input: GetTraceByIdInput): Promise<GetTraceByIdResult> => {
    const [inst] = pool.getByIds([input.instance]);
    if (!inst) throw new Error(`Instance "${input.instance}" not found`);

    const stream = assertValidStreamName(input.stream ?? "default");
    const logStream = assertValidStreamName(input.logStream ?? "default");
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 7 * 86_400_000);
    const escapedTraceId = escapeSqlString(input.trace_id);

    const spanSql = `SELECT * FROM "${stream}" WHERE trace_id = '${escapedTraceId}' ORDER BY start_time ASC LIMIT 5000`;
    const spanPromise = inst.queryTraces(spanSql, start, end, { size: 5000 });
    const logsPromise = input.includeLogs
      ? inst
          .queryLogs({
            sql: `SELECT * FROM "${logStream}" WHERE trace_id = '${escapedTraceId}' ORDER BY _timestamp ASC LIMIT 200`,
            startTime: start,
            endTime: end,
            size: 200,
            streamType: "logs",
          })
          .then((res) => ({ logs: res.hits, error: undefined as string | undefined }))
          .catch((err) => ({ logs: [] as Record<string, unknown>[], error: String(err) }))
      : null;

    const { hits } = await spanPromise;
    const logsResult = logsPromise ? await logsPromise : null;

    const spans: TraceSpan[] = hits.map((raw) => {
      const parentRaw = raw.reference_parent_span_id ?? raw.parent_span_id;
      const parentSpanId =
        typeof parentRaw === "string" && parentRaw.length > 0 ? parentRaw : undefined;
      const startMs = toUnixMs(Number(raw.start_time ?? raw._timestamp ?? 0));
      const durationUs = Number(raw.duration ?? 0);
      const durationMs = Number.isFinite(durationUs)
        ? Math.round((durationUs / 1_000) * 100) / 100
        : 0;
      return {
        traceId: String(raw.trace_id ?? input.trace_id),
        spanId: String(raw.span_id ?? ""),
        ...(parentSpanId !== undefined ? { parentSpanId } : {}),
        service: String(raw.service_name ?? "unknown"),
        operation: String(raw.operation_name ?? "unknown"),
        start: startMs,
        durationMs,
        status: normalizeSpanStatus(raw),
        tags: extractDiagnosticTags(raw),
      };
    });

    if (spans.length === 0) {
      return {
        traceId: input.trace_id,
        found: false,
        durationMs: 0,
        serviceCount: 0,
        spanCount: 0,
        spans: [],
        ...(logsResult ? { logs: logsResult.logs } : {}),
        ...(logsResult?.error ? { logsError: logsResult.error } : {}),
      };
    }

    let traceStart = spans[0].start;
    let traceEnd = spans[0].start + spans[0].durationMs;
    const serviceSet = new Set<string>();
    for (const span of spans) {
      if (span.start < traceStart) traceStart = span.start;
      const spanEnd = span.start + span.durationMs;
      if (spanEnd > traceEnd) traceEnd = spanEnd;
      serviceSet.add(span.service);
    }

    return {
      traceId: input.trace_id,
      found: true,
      durationMs: Math.round(Math.max(0, traceEnd - traceStart) * 100) / 100,
      serviceCount: serviceSet.size,
      spanCount: spans.length,
      spans,
      ...(logsResult ? { logs: logsResult.logs } : {}),
      ...(logsResult?.error ? { logsError: logsResult.error } : {}),
    };
  };
}
