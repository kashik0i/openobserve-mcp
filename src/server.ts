import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ResolvedConfig, SearchLogsResult, GetStreamSchemaResult } from "$types";
import { InstancePool } from "./client/pool.js";
import { QueryCache } from "./cache.js";
import {
  SearchLogsInputSchema,
  BatchQueryInputSchema,
  ListInstancesInputSchema,
  ListStreamsInputSchema,
  GetStreamSchemaInputSchema,
  GetLogsAroundInputSchema,
} from "$schema";
import { createSearchLogsHandler } from "./tools/search-logs.js";
import { createBatchQueryHandler } from "./tools/batch-query.js";
import { createListInstancesHandler } from "./tools/list-instances.js";
import { createListStreamsHandler } from "./tools/list-streams.js";
import { createGetStreamSchemaHandler } from "./tools/get-stream-schema.js";
import { createGetLogsAroundHandler } from "./tools/get-logs-around.js";
import { GetTraceByIdInputSchema, createGetTraceByIdHandler } from "./tools/get-trace-by-id.js";
import { ListServicesInputSchema, createListServicesHandler } from "./tools/list-services.js";
import { ListTracesInputSchema, createListTracesHandler } from "./tools/list-traces.js";
import { RecentErrorsInputSchema, createRecentErrorsHandler } from "./tools/recent-errors.js";
import { TopOperationsInputSchema, createTopOperationsHandler } from "./tools/top-operations.js";
import { PromqlQueryInputSchema, createPromqlQueryHandler } from "./tools/promql-query.js";
import {
  GetAlertInputSchema,
  ListAlertHistoryInputSchema,
  ListAlertsInputSchema,
  createGetAlertHandler,
  createListAlertHistoryHandler,
  createListAlertsHandler,
} from "./tools/alerts.js";
import { StreamValuesInputSchema, createStreamValuesHandler } from "./tools/stream-values.js";
import { CompareWindowsInputSchema, createCompareWindowsHandler } from "./tools/compare-windows.js";
import {
  ListFunctionsInputSchema,
  ListPipelinesInputSchema,
  createListFunctionsHandler,
  createListPipelinesHandler,
} from "./tools/pipelines-functions.js";
import { initTracing, withTracing } from "./tracing.js";

const MAX_RESPONSE_BYTES = 1024 * 1024;

function safeSerialize(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text, "utf-8") > MAX_RESPONSE_BYTES) {
    return JSON.stringify({
      error: "Response too large to serialize",
      hint: "Use a narrower time range or add filters.",
    });
  }
  return text;
}

/**
 * Construct and configure an MCP server with all OpenObserve tools registered (zero stubs).
 */
export function createServer(config: ResolvedConfig): McpServer {
  const server = new McpServer({
    name: "openobserve-mcp",
    version: config.version,
  });

  const pool = new InstancePool(config.instances);
  const queryCache = new QueryCache<SearchLogsResult>(config.caching);
  const schemaCache = new QueryCache<GetStreamSchemaResult>({ ...config.caching, ttl: 600 });

  initTracing();

  const searchLogs = withTracing("o2_search_logs", createSearchLogsHandler(pool, queryCache));
  const batchQuery = withTracing("o2_batch_query", createBatchQueryHandler(pool, config.batching));
  const listInstances = withTracing("o2_list_instances", createListInstancesHandler(pool));
  const listStreams = withTracing("o2_list_streams", createListStreamsHandler(pool));
  const getStreamSchema = withTracing("o2_get_stream_schema", createGetStreamSchemaHandler(pool, schemaCache));
  const getLogsAround = withTracing("o2_get_logs_around", createGetLogsAroundHandler(pool));
  const getTraceById = withTracing("o2_get_trace_by_id", createGetTraceByIdHandler(pool));
  const listServices = withTracing("o2_list_services", createListServicesHandler(pool));
  const listTraces = withTracing("o2_list_traces", createListTracesHandler(pool));
  const recentErrors = withTracing("o2_recent_errors", createRecentErrorsHandler(pool));
  const topOperations = withTracing("o2_top_operations", createTopOperationsHandler(pool));
  const promqlQuery = withTracing("o2_promql_query", createPromqlQueryHandler(pool));
  const listAlerts = withTracing("o2_list_alerts", createListAlertsHandler(pool));
  const getAlert = withTracing("o2_get_alert", createGetAlertHandler(pool));
  const listAlertHistory = withTracing("o2_list_alert_history", createListAlertHistoryHandler(pool));
  const streamValues = withTracing("o2_stream_values", createStreamValuesHandler(pool));
  const compareWindows = withTracing("o2_compare_windows", createCompareWindowsHandler(pool));
  const listPipelines = withTracing("o2_list_pipelines", createListPipelinesHandler(pool));
  const listFunctions = withTracing("o2_list_functions", createListFunctionsHandler(pool));

  server.registerTool(
    "o2_search_logs",
    {
      description:
        "Search OpenObserve streams (logs, traces, or metrics via streamType) with SQL across one or more instances. " +
        "Set rawSql=true to execute diagnostic SQL verbatim without automatic >1h reservoir sampling or histogram rewriting (limit up to 1000). " +
        "When rawSql is false (default), auto-routes by range: raw ≤1h, sample 1–6h, hourly 6h–7d, daily >7d (aggregate SQL always passes through). " +
        "String values use single quotes; stream names use double quotes. Do not filter _timestamp in SQL — use startTime/endTime.",
      inputSchema: SearchLogsInputSchema.shape,
    },
    async (args) => {
      const result = await searchLogs(SearchLogsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_batch_query",
    {
      description:
        "Execute multiple SQL queries in parallel across OpenObserve instances (supports streamType: logs|traces|metrics per query). " +
        "Useful for fetching related logs and traces or comparing services in a single round trip.",
      inputSchema: BatchQueryInputSchema.shape,
    },
    async (args) => {
      const result = await batchQuery(BatchQueryInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_instances",
    {
      description:
        "List configured OpenObserve instances with IDs, URLs, capabilities (logs, traces, metrics), and tags.",
      inputSchema: ListInstancesInputSchema.shape,
    },
    async (args) => {
      const result = await listInstances(ListInstancesInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_streams",
    {
      description:
        "List streams on one or more OpenObserve instances, optionally filtered by streamType (logs, traces, metrics).",
      inputSchema: ListStreamsInputSchema.shape,
    },
    async (args) => {
      const result = await listStreams(ListStreamsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_get_stream_schema",
    {
      description:
        "Return field names and data types for one or more streams on an instance (supports streamType: logs|traces|metrics; cached 10m).",
      inputSchema: GetStreamSchemaInputSchema.shape,
    },
    async (args) => {
      const result = await getStreamSchema(GetStreamSchemaInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_get_logs_around",
    {
      description:
        "Fetch log records immediately before and after an anchor timestamp in a stream.",
      inputSchema: GetLogsAroundInputSchema.shape,
    },
    async (args) => {
      const result = await getLogsAround(GetLogsAroundInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_get_trace_by_id",
    {
      description:
        "Fetch a distributed trace waterfall by trace_id with parent-child links (reference_parent_span_id), normalized status, " +
        "preserved diagnostic tags (HTTP/DB/error/env, cookies/auth redacted), 0-span safety, and optional correlated logs (includeLogs=true).",
      inputSchema: GetTraceByIdInputSchema.shape,
    },
    async (args) => {
      const result = await getTraceById(GetTraceByIdInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_services",
    {
      description:
        "List services in the trace stream with span/trace counts, error spans/traces, errorRate, and p50/p95 latency (supports env filter and schema-probed span_status + HTTP 5xx detection). Default range: last 24h.",
      inputSchema: ListServicesInputSchema.shape,
    },
    async (args) => {
      const result = await listServices(ListServicesInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_traces",
    {
      description:
        "List trace summaries matching filters (service, operation, env, status=ok|error|any, minDurationMs). " +
        "Uses /traces/latest when unfiltered and GROUP BY trace_id SQL when filtered. Default range: last 1h, limit 50.",
      inputSchema: ListTracesInputSchema.shape,
    },
    async (args) => {
      const result = await listTraces(ListTracesInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_recent_errors",
    {
      description:
        "Group recent error traces (span_status=ERROR or HTTP >=500, optionally >=400 with include4xx=true) by service, operation, and status with sample trace_id and total span denominator. Default range: last 1h.",
      inputSchema: RecentErrorsInputSchema.shape,
    },
    async (args) => {
      const result = await recentErrors(RecentErrorsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_top_operations",
    {
      description:
        "List top operations per service ranked by span count, p95 latency, or error count with avg/p50/p95/max latency and error rate. Default range: last 1h.",
      inputSchema: TopOperationsInputSchema.shape,
    },
    async (args) => {
      const result = await topOperations(TopOperationsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_promql_query",
    {
      description:
        "Run an instant or range PromQL query against OpenObserve's Prometheus API (/api/{org}/prometheus/api/v1/query[_range]).",
      inputSchema: PromqlQueryInputSchema.shape,
    },
    async (args) => {
      const result = await promqlQuery(PromqlQueryInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_alerts",
    {
      description: "List configured v2 alerts across one or more OpenObserve instances.",
      inputSchema: ListAlertsInputSchema.shape,
    },
    async (args) => {
      const result = await listAlerts(ListAlertsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_get_alert",
    {
      description: "Fetch details for a single OpenObserve v2 alert by ID.",
      inputSchema: GetAlertInputSchema.shape,
    },
    async (args) => {
      const result = await getAlert(GetAlertInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_alert_history",
    {
      description:
        "Fetch v2 alert firing history over a time range (default last 24h; gracefully returns empty history when no alerts have fired yet).",
      inputSchema: ListAlertHistoryInputSchema.shape,
    },
    async (args) => {
      const result = await listAlertHistory(ListAlertHistoryInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_stream_values",
    {
      description:
        "Fetch distinct values and document counts for one or more fields via /_values (fast cardinality discovery for service_name, env, severity, status codes across logs/traces/metrics).",
      inputSchema: StreamValuesInputSchema.shape,
    },
    async (args) => {
      const result = await streamValues(StreamValuesInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_compare_windows",
    {
      description:
        "Compare trace volume, error rate, and p50/p95 latency between a current (post-deploy) window and baseline window in one call, flagging regressions.",
      inputSchema: CompareWindowsInputSchema.shape,
    },
    async (args) => {
      const result = await compareWindows(CompareWindowsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_pipelines",
    {
      description: "List configured OpenObserve ingest/query pipelines across instances.",
      inputSchema: ListPipelinesInputSchema.shape,
    },
    async (args) => {
      const result = await listPipelines(ListPipelinesInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  server.registerTool(
    "o2_list_functions",
    {
      description: "List configured OpenObserve VRL transform functions across instances.",
      inputSchema: ListFunctionsInputSchema.shape,
    },
    async (args) => {
      const result = await listFunctions(ListFunctionsInputSchema.parse(args));
      return { content: [{ type: "text", text: safeSerialize(result) }] };
    },
  );

  return server;
}
