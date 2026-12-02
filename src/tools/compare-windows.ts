import { z } from "zod";
import type { InstancePool } from "../client/pool.js";
import { parseTime } from "../utils/time.js";
import {
  assertValidStreamName,
  buildTraceEnvClause,
  buildTraceErrorPredicate,
  escapeSqlString,
  probeTraceSchema,
} from "../utils/trace-schema.js";

export const CompareWindowsInputSchema = z.object({
  instance: z.string().describe("Instance ID to query"),
  stream: z.string().optional().default("default").describe("Trace stream name (default: default)"),
  service: z.string().optional().describe("Optional service name filter"),
  env: z.string().optional().describe("Optional deployment environment filter (e.g. production)"),
  groupBy: z
    .enum(["operation", "service"])
    .optional()
    .default("operation")
    .describe("Aggregate comparison by operation (default) or service"),
  currentStart: z.string().describe("Current / post-deploy window start (ISO 8601 or Unix ms)"),
  currentEnd: z.string().describe("Current / post-deploy window end (ISO 8601 or Unix ms)"),
  baselineStart: z.string().describe("Baseline / pre-deploy window start (ISO 8601 or Unix ms)"),
  baselineEnd: z.string().describe("Baseline / pre-deploy window end (ISO 8601 or Unix ms)"),
  limit: z.number().min(1).max(200).optional().default(25),
});

export type CompareWindowsInput = z.infer<typeof CompareWindowsInputSchema>;

interface WindowMetrics {
  spanCount: number;
  errorCount: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
}

export interface WindowDiffEntry {
  service: string;
  operation?: string;
  current: WindowMetrics;
  baseline: WindowMetrics;
  countDelta: number;
  countDeltaPct: number | null;
  errorRateDelta: number;
  p95DeltaMs: number;
  p95DeltaPct: number | null;
  regression: boolean;
}

export interface CompareWindowsResult {
  instanceId: string;
  instanceName: string;
  groupBy: "operation" | "service";
  currentWindow: { startMs: number; endMs: number; totalSpans: number; totalErrors: number };
  baselineWindow: { startMs: number; endMs: number; totalSpans: number; totalErrors: number };
  regressionsCount: number;
  comparisons: WindowDiffEntry[];
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 10_000) / 10_000 : 0;
}

function emptyMetrics(): WindowMetrics {
  return { spanCount: 0, errorCount: 0, errorRate: 0, p50Ms: 0, p95Ms: 0 };
}

function toMetrics(row: Record<string, unknown>): WindowMetrics {
  const spanCount = Number(row.span_count ?? 0);
  const errorCount = Number(row.error_count ?? 0);
  return {
    spanCount,
    errorCount,
    errorRate: spanCount === 0 ? 0 : round4(errorCount / spanCount),
    p50Ms: round2(Number(row.p50_ms ?? 0)),
    p95Ms: round2(Number(row.p95_ms ?? 0)),
  };
}

export function createCompareWindowsHandler(pool: InstancePool) {
  return async (input: CompareWindowsInput): Promise<CompareWindowsResult> => {
    const [inst] = pool.getByIds([input.instance]);
    if (!inst) throw new Error(`Instance "${input.instance}" not found`);

    const stream = assertValidStreamName(input.stream ?? "default");
    const currentStart = parseTime(input.currentStart);
    const currentEnd = parseTime(input.currentEnd);
    const baselineStart = parseTime(input.baselineStart);
    const baselineEnd = parseTime(input.baselineEnd);
    const groupBy = input.groupBy ?? "operation";
    const limit = input.limit ?? 25;

    const caps = await probeTraceSchema(inst, stream);
    const errPred = buildTraceErrorPredicate(caps);
    const where: string[] = [];
    if (input.service) where.push(`service_name = '${escapeSqlString(input.service)}'`);
    const envClause = buildTraceEnvClause(caps, input.env);
    if (envClause) where.push(envClause);
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const selectGroup =
      groupBy === "operation" ? "service_name, operation_name" : "service_name";
    const fetchSize = Math.min(limit * 4, 500);
    const sql =
      `SELECT ${selectGroup}, ` +
      `COUNT(*) AS span_count, ` +
      `SUM(CASE WHEN ${errPred} THEN 1 ELSE 0 END) AS error_count, ` +
      `APPROX_PERCENTILE_CONT(duration, 0.5) / 1000.0 AS p50_ms, ` +
      `APPROX_PERCENTILE_CONT(duration, 0.95) / 1000.0 AS p95_ms ` +
      `FROM "${stream}" ${whereSql} GROUP BY ${selectGroup} ORDER BY span_count DESC LIMIT ${fetchSize}`;

    const [curRes, baseRes] = await Promise.all([
      inst.queryTraces(sql, currentStart, currentEnd, { size: fetchSize }),
      inst.queryTraces(sql, baselineStart, baselineEnd, { size: fetchSize }),
    ]);

    const keyOf = (row: Record<string, unknown>) =>
      groupBy === "operation"
        ? `${String(row.service_name ?? "unknown")}\0${String(row.operation_name ?? "unknown")}`
        : String(row.service_name ?? "unknown");

    const curMap = new Map<string, WindowMetrics>();
    const baseMap = new Map<string, WindowMetrics>();
    const metaMap = new Map<string, { service: string; operation?: string }>();

    for (const row of curRes.hits) {
      const key = keyOf(row);
      curMap.set(key, toMetrics(row));
      metaMap.set(key, {
        service: String(row.service_name ?? "unknown"),
        ...(groupBy === "operation" ? { operation: String(row.operation_name ?? "unknown") } : {}),
      });
    }
    for (const row of baseRes.hits) {
      const key = keyOf(row);
      baseMap.set(key, toMetrics(row));
      if (!metaMap.has(key)) {
        metaMap.set(key, {
          service: String(row.service_name ?? "unknown"),
          ...(groupBy === "operation" ? { operation: String(row.operation_name ?? "unknown") } : {}),
        });
      }
    }

    const comparisons: WindowDiffEntry[] = [];
    for (const [key, meta] of metaMap.entries()) {
      const current = curMap.get(key) ?? emptyMetrics();
      const baseline = baseMap.get(key) ?? emptyMetrics();
      const countDelta = current.spanCount - baseline.spanCount;
      const countDeltaPct =
        baseline.spanCount > 0 ? round2((countDelta / baseline.spanCount) * 100) : null;
      const errorRateDelta = round4(current.errorRate - baseline.errorRate);
      const p95DeltaMs = round2(current.p95Ms - baseline.p95Ms);
      const p95DeltaPct =
        baseline.p95Ms > 0 ? round2((p95DeltaMs / baseline.p95Ms) * 100) : null;
      const errorRegression = errorRateDelta >= 0.01 && current.errorCount > 0;
      const latencyRegression =
        current.spanCount >= 5 &&
        baseline.spanCount >= 5 &&
        p95DeltaMs >= 25 &&
        p95DeltaPct !== null &&
        p95DeltaPct >= 25;

      comparisons.push({
        service: meta.service,
        ...(meta.operation !== undefined ? { operation: meta.operation } : {}),
        current,
        baseline,
        countDelta,
        countDeltaPct,
        errorRateDelta,
        p95DeltaMs,
        p95DeltaPct,
        regression: errorRegression || latencyRegression,
      });
    }

    comparisons.sort((a, b) => {
      if (a.regression !== b.regression) return a.regression ? -1 : 1;
      if (b.errorRateDelta !== a.errorRateDelta) return b.errorRateDelta - a.errorRateDelta;
      return b.p95DeltaMs - a.p95DeltaMs;
    });

    const curTotals = Array.from(curMap.values()).reduce(
      (acc, m) => ({ spans: acc.spans + m.spanCount, errors: acc.errors + m.errorCount }),
      { spans: 0, errors: 0 },
    );
    const baseTotals = Array.from(baseMap.values()).reduce(
      (acc, m) => ({ spans: acc.spans + m.spanCount, errors: acc.errors + m.errorCount }),
      { spans: 0, errors: 0 },
    );

    const sliced = comparisons.slice(0, limit);
    return {
      instanceId: inst.id,
      instanceName: inst.name,
      groupBy,
      currentWindow: {
        startMs: currentStart,
        endMs: currentEnd,
        totalSpans: curTotals.spans,
        totalErrors: curTotals.errors,
      },
      baselineWindow: {
        startMs: baselineStart,
        endMs: baselineEnd,
        totalSpans: baseTotals.spans,
        totalErrors: baseTotals.errors,
      },
      regressionsCount: comparisons.filter((c) => c.regression).length,
      comparisons: sliced,
    };
  };
}
