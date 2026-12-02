import { z } from "zod";
import type { InstancePool } from "../client/pool.js";
import { parseOptionalTime } from "../utils/time.js";
import {
  assertValidStreamName,
  buildTraceEnvClause,
  buildTraceErrorPredicate,
  escapeSqlString,
  probeTraceSchema,
} from "../utils/trace-schema.js";

export const TopOperationsInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
  stream: z.string().optional().default("default").describe("Trace stream name (default: default)"),
  service: z.string().optional().describe("Filter by service name"),
  env: z.string().optional().describe("Filter by deployment environment (e.g. production, development)"),
  sortBy: z
    .enum(["count", "p95", "errors"])
    .optional()
    .default("count")
    .describe("Ranking metric: count (default), p95 latency, or errors"),
  limit: z.number().min(1).max(200).optional().default(25),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 1h ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
});

export type TopOperationsInput = z.infer<typeof TopOperationsInputSchema>;

export interface OperationStats {
  service: string;
  operation: string;
  spanCount: number;
  errorCount: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface InstanceTopOperationsResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  operations: OperationStats[];
  error?: string;
}

export interface TopOperationsResult {
  results: InstanceTopOperationsResult[];
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function createTopOperationsHandler(pool: InstancePool) {
  return async (input: TopOperationsInput): Promise<TopOperationsResult> => {
    const stream = assertValidStreamName(input.stream ?? "default");
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 3_600_000);
    const limit = input.limit ?? 25;
    const orderCol =
      input.sortBy === "p95" ? "p95_ms" : input.sortBy === "errors" ? "error_count" : "span_count";

    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceTopOperationsResult> => {
      try {
        const caps = await probeTraceSchema(inst, stream);
        const errPred = buildTraceErrorPredicate(caps);
        const where: string[] = [];
        if (input.service) where.push(`service_name = '${escapeSqlString(input.service)}'`);
        const envClause = buildTraceEnvClause(caps, input.env);
        if (envClause) where.push(envClause);
        const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

        const sql =
          `SELECT service_name, operation_name, ` +
          `COUNT(*) AS span_count, ` +
          `SUM(CASE WHEN ${errPred} THEN 1 ELSE 0 END) AS error_count, ` +
          `AVG(duration) / 1000.0 AS avg_ms, ` +
          `APPROX_PERCENTILE_CONT(duration, 0.5) / 1000.0 AS p50_ms, ` +
          `APPROX_PERCENTILE_CONT(duration, 0.95) / 1000.0 AS p95_ms, ` +
          `MAX(duration) / 1000.0 AS max_ms ` +
          `FROM "${stream}" ${whereSql} GROUP BY service_name, operation_name ` +
          `ORDER BY ${orderCol} DESC LIMIT ${limit}`;

        const { hits } = await inst.queryTraces(sql, start, end, { size: limit });
        const operations: OperationStats[] = hits.map((row) => {
          const spanCount = Number(row.span_count ?? 0);
          const errorCount = Number(row.error_count ?? 0);
          return {
            service: String(row.service_name ?? "unknown"),
            operation: String(row.operation_name ?? "unknown"),
            spanCount,
            errorCount,
            errorRate:
              spanCount === 0 ? 0 : Math.round((errorCount / spanCount) * 10_000) / 10_000,
            avgMs: round2(Number(row.avg_ms ?? 0)),
            p50Ms: round2(Number(row.p50_ms ?? 0)),
            p95Ms: round2(Number(row.p95_ms ?? 0)),
            maxMs: round2(Number(row.max_ms ?? 0)),
          };
        });
        return { instanceId: inst.id, instanceName: inst.name, success: true, operations };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          operations: [],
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
            operations: [],
            error: String(s.reason),
          },
    );
    return { results };
  };
}
