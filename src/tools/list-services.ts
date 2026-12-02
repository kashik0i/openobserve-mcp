import { z } from "zod";
import type { InstancePool } from "../client/pool.js";
import type { ServiceStats } from "../types.js";
import { parseOptionalTime } from "../utils/time.js";
import {
  assertValidStreamName,
  buildTraceEnvClause,
  buildTraceErrorPredicate,
  probeTraceSchema,
} from "../utils/trace-schema.js";

export const ListServicesInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
  stream: z.string().optional().default("default").describe("Trace stream name (default: default)"),
  env: z
    .string()
    .optional()
    .describe("Filter by deployment environment (e.g. production, development)"),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 24h ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
});

export type ListServicesInput = z.infer<typeof ListServicesInputSchema>;

interface InstanceServicesResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  services: ServiceStats[];
  error?: string;
}

export interface ListServicesResult {
  results: InstanceServicesResult[];
}

interface RawServiceRow {
  service_name?: string;
  span_count?: number;
  trace_count?: number;
  error_span_count?: number;
  error_trace_count?: number;
  error_count?: number;
  p50_ms?: number;
  p95_ms?: number;
  p50?: number;
  p95?: number;
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function createListServicesHandler(pool: InstancePool) {
  return async (input: ListServicesInput): Promise<ListServicesResult> => {
    const stream = assertValidStreamName(input.stream ?? "default");
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 24 * 3_600_000);

    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceServicesResult> => {
      try {
        const caps = await probeTraceSchema(inst, stream);
        const errPred = buildTraceErrorPredicate(caps);
        const envClause = buildTraceEnvClause(caps, input.env);
        const whereSql = envClause ? `WHERE ${envClause}` : "";

        const sql =
          `SELECT service_name, ` +
          `COUNT(*) AS span_count, ` +
          `COUNT(DISTINCT trace_id) AS trace_count, ` +
          `SUM(CASE WHEN ${errPred} THEN 1 ELSE 0 END) AS error_span_count, ` +
          `COUNT(DISTINCT CASE WHEN ${errPred} THEN trace_id END) AS error_trace_count, ` +
          `APPROX_PERCENTILE_CONT(duration, 0.5) / 1000.0 AS p50_ms, ` +
          `APPROX_PERCENTILE_CONT(duration, 0.95) / 1000.0 AS p95_ms ` +
          `FROM "${stream}" ${whereSql} GROUP BY service_name ORDER BY trace_count DESC LIMIT 100`;

        const { hits } = await inst.queryTraces(sql, start, end, { size: 100 });
        const services: ServiceStats[] = (hits as RawServiceRow[])
          .filter((s) => typeof s.service_name === "string" && s.service_name.length > 0)
          .map((s) => {
            const traceCount = Number(s.trace_count ?? 0);
            const spanCount = Number(s.span_count ?? traceCount);
            const errorSpanCount = Number(s.error_span_count ?? s.error_count ?? 0);
            const errorTraceCount = Number(
              s.error_trace_count ?? Math.min(traceCount, errorSpanCount),
            );
            const errorRate =
              traceCount === 0 ? 0 : Math.min(1, Math.max(0, errorTraceCount / traceCount));
            return {
              service: s.service_name!,
              traceCount,
              spanCount,
              errorSpanCount,
              errorTraceCount,
              errorRate: Math.round(errorRate * 10_000) / 10_000,
              p50Ms: round2(Number(s.p50_ms ?? s.p50 ?? 0)),
              p95Ms: round2(Number(s.p95_ms ?? s.p95 ?? 0)),
            };
          });
        return { instanceId: inst.id, instanceName: inst.name, success: true, services };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          services: [],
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
            services: [],
            error: String(s.reason),
          },
    );
    return { results };
  };
}
