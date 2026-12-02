import { z } from "zod";
import type { InstancePool } from "../client/pool.js";
import { parseOptionalTime, toUnixMs } from "../utils/time.js";
import {
  assertValidStreamName,
  buildTraceEnvClause,
  buildTraceErrorPredicate,
  escapeSqlString,
  probeTraceSchema,
} from "../utils/trace-schema.js";

export const RecentErrorsInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
  stream: z.string().optional().default("default").describe("Trace stream name (default: default)"),
  service: z.string().optional().describe("Filter by service name"),
  env: z.string().optional().describe("Filter by deployment environment (e.g. production, development)"),
  include4xx: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include HTTP 4xx spans in addition to 5xx and span_status=ERROR"),
  limit: z.number().min(1).max(200).optional().default(50),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 1h ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
});

export type RecentErrorsInput = z.infer<typeof RecentErrorsInputSchema>;

export interface ErrorGroup {
  service: string;
  operation: string;
  httpStatus: string | null;
  spanStatus: string | null;
  errorCount: number;
  sampleTraceId: string;
  lastSeenMs: number;
}

export interface InstanceRecentErrorsResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  totalSpans: number;
  totalErrorSpans: number;
  groups: ErrorGroup[];
  error?: string;
}

export interface RecentErrorsResult {
  results: InstanceRecentErrorsResult[];
}

export function createRecentErrorsHandler(pool: InstancePool) {
  return async (input: RecentErrorsInput): Promise<RecentErrorsResult> => {
    const stream = assertValidStreamName(input.stream ?? "default");
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 3_600_000);
    const limit = input.limit ?? 50;

    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceRecentErrorsResult> => {
      try {
        const caps = await probeTraceSchema(inst, stream);
        const errPred = buildTraceErrorPredicate(caps, { include4xx: input.include4xx });
        const baseWhere: string[] = [];
        if (input.service) baseWhere.push(`service_name = '${escapeSqlString(input.service)}'`);
        const envClause = buildTraceEnvClause(caps, input.env);
        if (envClause) baseWhere.push(envClause);

        const denomWhere = baseWhere.length > 0 ? `WHERE ${baseWhere.join(" AND ")}` : "";
        const errWhere = `WHERE ${[...baseWhere, errPred].join(" AND ")}`;

        const httpCol = caps.httpStatusFields[0];
        const statusCol = caps.statusField;
        const selectHttp = httpCol ? `${httpCol} AS http_status` : `'' AS http_status`;
        const selectStatus = statusCol ? `${statusCol} AS span_status` : `'' AS span_status`;
        const groupCols = [
          "service_name",
          "operation_name",
          ...(httpCol ? [httpCol] : []),
          ...(statusCol ? [statusCol] : []),
        ].join(", ");

        const groupsSql =
          `SELECT service_name, operation_name, ${selectHttp}, ${selectStatus}, ` +
          `COUNT(*) AS error_count, MAX(trace_id) AS sample_trace_id, MAX(start_time) AS last_seen ` +
          `FROM "${stream}" ${errWhere} GROUP BY ${groupCols} ORDER BY error_count DESC LIMIT ${limit}`;

        const denomSql = `SELECT COUNT(*) AS total_spans FROM "${stream}" ${denomWhere}`;

        const [groupsRes, denomRes] = await Promise.all([
          inst.queryTraces(groupsSql, start, end, { size: limit }),
          inst.queryTraces(denomSql, start, end, { size: 1 }),
        ]);

        const totalSpans = Number(denomRes.hits[0]?.total_spans ?? 0);
        const groups: ErrorGroup[] = groupsRes.hits.map((row) => ({
          service: String(row.service_name ?? "unknown"),
          operation: String(row.operation_name ?? "unknown"),
          httpStatus:
            typeof row.http_status === "string" && row.http_status !== "" ? row.http_status : null,
          spanStatus:
            typeof row.span_status === "string" && row.span_status !== "" ? row.span_status : null,
          errorCount: Number(row.error_count ?? 0),
          sampleTraceId: String(row.sample_trace_id ?? ""),
          lastSeenMs: toUnixMs(Number(row.last_seen ?? 0)),
        }));
        const totalErrorSpans = groups.reduce((acc, g) => acc + g.errorCount, 0);

        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: true,
          totalSpans,
          totalErrorSpans,
          groups,
        };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          totalSpans: 0,
          totalErrorSpans: 0,
          groups: [],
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
            totalSpans: 0,
            totalErrorSpans: 0,
            groups: [],
            error: String(s.reason),
          },
    );
    return { results };
  };
}
