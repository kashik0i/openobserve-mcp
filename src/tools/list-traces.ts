import { z } from "zod";
import type { LatestTraceHit, O2Instance } from "../client/instance.js";
import type { InstancePool } from "../client/pool.js";
import type { TraceSummary } from "../types.js";
import { parseOptionalTime, toUnixMs } from "../utils/time.js";
import {
  assertValidStreamName,
  buildTraceEnvClause,
  buildTraceErrorPredicate,
  escapeSqlString,
  probeTraceSchema,
} from "../utils/trace-schema.js";

export const ListTracesInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
  stream: z.string().optional().default("default").describe("Trace stream name (default: default)"),
  service: z.string().optional().describe("Filter by service name"),
  operation: z.string().optional().describe("Filter by operation_name substring (LIKE)"),
  env: z.string().optional().describe("Filter by deployment environment (e.g. production, development)"),
  minDurationMs: z.number().min(0).optional().describe("Filter: only traces >= this duration (ms)"),
  status: z.enum(["ok", "error", "any"]).optional().default("any"),
  limit: z.number().min(1).max(500).optional().default(50),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 1h ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
});

export type ListTracesInput = z.infer<typeof ListTracesInputSchema>;

interface GroupedTraceRow {
  trace_id?: string;
  root_service?: string;
  root_operation?: string;
  trace_start?: number;
  trace_end?: number;
  max_duration?: number;
  span_count?: number;
  error_spans?: number;
}

interface InstanceTracesResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  traces: TraceSummary[];
  error?: string;
}

export interface ListTracesResult {
  results: InstanceTracesResult[];
}

function durationNsOrUsToMs(duration: number, startNsOrUs?: number, endNsOrUs?: number): number {
  if (
    startNsOrUs !== undefined &&
    endNsOrUs !== undefined &&
    endNsOrUs > startNsOrUs
  ) {
    const diff = endNsOrUs - startNsOrUs;
    if (startNsOrUs > 1e16) return Math.round((diff / 1_000_000) * 100) / 100;
    if (startNsOrUs > 1e13) return Math.round((diff / 1_000) * 100) / 100;
    return Math.round(diff * 100) / 100;
  }
  return Math.round((duration / 1_000) * 100) / 100;
}

function mapLatestHit(hit: LatestTraceHit): TraceSummary {
  const totalSpans = Array.isArray(hit.spans) ? Number(hit.spans[0] ?? 1) : 1;
  const errorSpans = Array.isArray(hit.spans) ? Number(hit.spans[1] ?? 0) : 0;
  const firstStatus = (hit.first_event?.span_status ?? "").toUpperCase();
  const isErr = errorSpans > 0 || firstStatus === "ERROR";
  const rootService =
    hit.first_event?.service_name ?? hit.service_name?.[0]?.service_name ?? "unknown";
  const rootOperation = hit.first_event?.operation_name ?? "unknown";
  // OpenObserve /traces/latest reports top-level duration in nanoseconds (while first_event.duration is µs).
  const durationMs =
    hit.start_time > 1e16 && hit.end_time > hit.start_time
      ? Math.round(((hit.end_time - hit.start_time) / 1_000_000) * 100) / 100
      : hit.first_event?.duration !== undefined
        ? Math.round((hit.first_event.duration / 1_000) * 100) / 100
        : Math.round((hit.duration / 1_000_000) * 100) / 100;
  return {
    traceId: hit.trace_id,
    rootService,
    rootOperation,
    start: toUnixMs(hit.start_time),
    durationMs,
    spanCount: totalSpans,
    errorSpanCount: errorSpans,
    status: isErr ? "error" : "ok",
  };
}

async function queryGroupedTraces(
  inst: O2Instance,
  input: ListTracesInput,
  stream: string,
  start: number,
  end: number,
  limit: number,
): Promise<TraceSummary[]> {
  const caps = await probeTraceSchema(inst, stream);
  const errPred = buildTraceErrorPredicate(caps);
  const where: string[] = [];
  if (input.service) where.push(`service_name = '${escapeSqlString(input.service)}'`);
  if (input.operation) where.push(`operation_name LIKE '%${escapeSqlString(input.operation)}%'`);
  const envClause = buildTraceEnvClause(caps, input.env);
  if (envClause) where.push(envClause);
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const having: string[] = [];
  if (input.status === "error") {
    having.push(`SUM(CASE WHEN ${errPred} THEN 1 ELSE 0 END) > 0`);
  } else if (input.status === "ok") {
    having.push(`SUM(CASE WHEN ${errPred} THEN 1 ELSE 0 END) = 0`);
  }
  if (input.minDurationMs !== undefined && input.minDurationMs > 0) {
    having.push(`MAX(duration) >= ${Math.round(input.minDurationMs * 1000)}`);
  }
  const havingSql = having.length > 0 ? `HAVING ${having.join(" AND ")}` : "";

  const sql =
    `SELECT trace_id, ` +
    `MIN(service_name) AS root_service, ` +
    `MIN(operation_name) AS root_operation, ` +
    `MIN(start_time) AS trace_start, ` +
    `MAX(end_time) AS trace_end, ` +
    `MAX(duration) AS max_duration, ` +
    `COUNT(*) AS span_count, ` +
    `SUM(CASE WHEN ${errPred} THEN 1 ELSE 0 END) AS error_spans ` +
    `FROM "${stream}" ${whereSql} GROUP BY trace_id ${havingSql} ORDER BY trace_start DESC LIMIT ${limit}`;

  const { hits } = await inst.queryTraces(sql, start, end, { size: limit });
  return (hits as GroupedTraceRow[])
    .filter((t) => typeof t.trace_id === "string" && t.trace_id.length > 0)
    .map((t) => {
      const errorSpans = Number(t.error_spans ?? 0);
      return {
        traceId: t.trace_id!,
        rootService: t.root_service ?? "unknown",
        rootOperation: t.root_operation ?? "unknown",
        start: toUnixMs(Number(t.trace_start ?? 0)),
        durationMs: durationNsOrUsToMs(
          Number(t.max_duration ?? 0),
          t.trace_start !== undefined ? Number(t.trace_start) : undefined,
          t.trace_end !== undefined ? Number(t.trace_end) : undefined,
        ),
        spanCount: Number(t.span_count ?? 1),
        errorSpanCount: errorSpans,
        status: errorSpans > 0 ? "error" : "ok",
      };
    });
}

export function createListTracesHandler(pool: InstancePool) {
  return async (input: ListTracesInput): Promise<ListTracesResult> => {
    const stream = assertValidStreamName(input.stream ?? "default");
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 3_600_000);
    const limit = input.limit ?? 50;
    const isUnfiltered =
      !input.service &&
      !input.operation &&
      !input.env &&
      (input.minDurationMs === undefined || input.minDurationMs <= 0) &&
      (input.status === undefined || input.status === "any");

    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceTracesResult> => {
      try {
        if (isUnfiltered) {
          try {
            const latest = await inst.getLatestTraces({
              stream,
              startTime: start,
              endTime: end,
              size: limit,
            });
            return {
              instanceId: inst.id,
              instanceName: inst.name,
              success: true,
              traces: latest.hits.map(mapLatestHit),
            };
          } catch {
            // Fall back to GROUP BY trace_id when /traces/latest is unavailable.
          }
        }
        const traces = await queryGroupedTraces(inst, input, stream, start, end, limit);
        return { instanceId: inst.id, instanceName: inst.name, success: true, traces };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          traces: [],
          error: String(err),
        };
      }
    });

    const settled = await Promise.allSettled(queries);
    const results = settled.map((s, idx) =>
      s.status === "fulfilled"
        ? s.value
        : {
            instanceId: instances[idx]?.id ?? "unknown",
            instanceName: instances[idx]?.name ?? "unknown",
            success: false,
            traces: [],
            error: String(s.reason),
          },
    );
    return { results };
  };
}
