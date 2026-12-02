import { beforeEach, expect, test } from "vitest";
import { http, HttpResponse } from "msw";
import { msw } from "../setup.js";
import { InstancePool } from "../../src/client/pool.js";
import { createRecentErrorsHandler } from "../../src/tools/recent-errors.js";
import { createTopOperationsHandler } from "../../src/tools/top-operations.js";
import { createPromqlQueryHandler } from "../../src/tools/promql-query.js";
import {
  createGetAlertHandler,
  createListAlertHistoryHandler,
  createListAlertsHandler,
} from "../../src/tools/alerts.js";
import { createStreamValuesHandler } from "../../src/tools/stream-values.js";
import { createCompareWindowsHandler } from "../../src/tools/compare-windows.js";
import {
  createListFunctionsHandler,
  createListPipelinesHandler,
} from "../../src/tools/pipelines-functions.js";
import { clearTraceSchemaCache } from "../../src/utils/trace-schema.js";

const fakeInstance = {
  id: "prod",
  name: "Prod",
  url: "http://o2.test",
  capabilities: ["logs", "traces", "metrics"],
  tags: [],
  authToken: "dGVzdA==",
  defaults: { org: "default", streams: ["default"], timeout: 5000, maxResults: 1000 },
};

beforeEach(() => {
  clearTraceSchemaCache();
});

test("o2_recent_errors groups error spans with denominator totalSpans", async () => {
  msw.use(
    http.get("http://o2.test/api/default/streams/default/schema", () =>
      HttpResponse.json({
        schema: [
          { name: "span_status", type: "Utf8" },
          { name: "http_response_status_code", type: "Utf8" },
          { name: "service_deployment_environment_name", type: "Utf8" },
        ],
      }),
    ),
    http.post("http://o2.test/api/default/_search", async ({ request }) => {
      const body = (await request.json()) as { query: { sql: string } };
      if (body.query.sql.includes("AS total_spans")) {
        return HttpResponse.json({ hits: [{ total_spans: 1000 }] });
      }
      return HttpResponse.json({
        hits: [
          {
            service_name: "icore-backend",
            operation_name: "POST /api/reports",
            http_status: "500",
            span_status: "ERROR",
            error_count: 7,
            sample_trace_id: "deadbeef01234567",
            last_seen: 1796226800000000000,
          },
        ],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const res = await createRecentErrorsHandler(pool)({
    instances: ["prod"],
    stream: "default",
    env: "production",
    include4xx: false,
    limit: 20,
  });

  expect(res.results[0]).toMatchObject({
    success: true,
    totalSpans: 1000,
    totalErrorSpans: 7,
  });
  expect(res.results[0].groups[0]).toEqual({
    service: "icore-backend",
    operation: "POST /api/reports",
    httpStatus: "500",
    spanStatus: "ERROR",
    errorCount: 7,
    sampleTraceId: "deadbeef01234567",
    lastSeenMs: 1796226800000,
  });
});

test("o2_top_operations ranks operations by p95 latency", async () => {
  let capturedSql = "";
  msw.use(
    http.get("http://o2.test/api/default/streams/default/schema", () =>
      HttpResponse.json({
        schema: [
          { name: "span_status", type: "Utf8" },
          { name: "http_response_status_code", type: "Utf8" },
        ],
      }),
    ),
    http.post("http://o2.test/api/default/_search", async ({ request }) => {
      const body = (await request.json()) as { query: { sql: string } };
      capturedSql = body.query.sql;
      return HttpResponse.json({
        hits: [
          {
            service_name: "icore-backend",
            operation_name: "GET /api/shifts",
            span_count: 250,
            error_count: 2,
            avg_ms: 42.1,
            p50_ms: 21.5,
            p95_ms: 310.25,
            max_ms: 912.4,
          },
        ],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const res = await createTopOperationsHandler(pool)({
    instances: ["prod"],
    stream: "default",
    service: "icore-backend",
    sortBy: "p95",
    limit: 10,
  });

  expect(capturedSql).toContain("ORDER BY p95_ms DESC");
  expect(res.results[0].operations[0]).toEqual({
    service: "icore-backend",
    operation: "GET /api/shifts",
    spanCount: 250,
    errorCount: 2,
    errorRate: 0.008,
    avgMs: 42.1,
    p50Ms: 21.5,
    p95Ms: 310.25,
    maxMs: 912.4,
  });
});

test("o2_promql_query supports instant and range queries with Unix seconds conversion", async () => {
  const seenUrls: string[] = [];
  msw.use(
    http.get("http://o2.test/api/default/prometheus/api/v1/query", ({ request }) => {
      seenUrls.push(request.url);
      return HttpResponse.json({
        status: "success",
        data: { resultType: "vector", result: [{ metric: { job: "api" }, value: [1700000000, "1"] }] },
      });
    }),
    http.get("http://o2.test/api/default/prometheus/api/v1/query_range", ({ request }) => {
      seenUrls.push(request.url);
      return HttpResponse.json({
        status: "success",
        data: { resultType: "matrix", result: [] },
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const handler = createPromqlQueryHandler(pool);

  const instant = await handler({ instances: ["prod"], query: "up", step: "60s" });
  expect(instant.results[0].mode).toBe("instant");
  expect(instant.results[0].success).toBe(true);
  expect(instant.results[0].data?.resultType).toBe("vector");

  const range = await handler({
    instances: ["prod"],
    query: "rate(http_requests_total[5m])",
    startTime: "2026-12-01T10:00:00Z",
    endTime: "2026-12-01T11:00:00Z",
    step: "60s",
  });
  expect(range.results[0].mode).toBe("range");
  expect(range.results[0].success).toBe(true);
  expect(seenUrls[1]).toContain("query_range");
  expect(seenUrls[1]).toContain("step=60s");
});

test("o2_list_alerts, o2_get_alert, and o2_list_alert_history (with uninitialized triggers guard)", async () => {
  msw.use(
    http.get("http://o2.test/api/v2/default/alerts", () =>
      HttpResponse.json({ list: [{ id: "al-1", name: "high-5xx" }] }),
    ),
    http.get("http://o2.test/api/v2/default/alerts/al-1", () =>
      HttpResponse.json({ id: "al-1", name: "high-5xx", enabled: true }),
    ),
    http.get("http://o2.test/api/v2/default/alerts/history", () =>
      HttpResponse.json(
        {
          code: 500,
          message:
            'Failed to get alert history count: ErrorCode# {"code":20002,"inner":"triggers","message":"Search stream not found: triggers"}',
        },
        { status: 500 },
      ),
    ),
  );

  const pool = new InstancePool([fakeInstance]);
  const listed = await createListAlertsHandler(pool)({ instances: ["prod"] });
  expect(listed.results[0].alerts).toHaveLength(1);

  const detail = await createGetAlertHandler(pool)({ instance: "prod", alertId: "al-1" });
  expect(detail.alert.name).toBe("high-5xx");

  const history = await createListAlertHistoryHandler(pool)({ instances: ["prod"], limit: 50 });
  expect(history.results[0]).toMatchObject({
    success: true,
    total: 0,
    history: [],
  });
  expect(history.results[0].note).toContain("triggers");
});

test("o2_stream_values, o2_compare_windows, o2_list_pipelines, and o2_list_functions", async () => {
  let compareCalls = 0;
  msw.use(
    http.get("http://o2.test/api/default/default/_values", ({ request }) => {
      const url = new URL(request.url);
      expect(url.searchParams.get("type")).toBe("traces");
      expect(url.searchParams.get("fields")).toBe("service_name");
      return HttpResponse.json({
        took: 18,
        hits: [
          {
            field: "service_name",
            values: [{ zo_sql_key: "icore-backend", zo_sql_num: 1200 }],
          },
        ],
      });
    }),
    http.get("http://o2.test/api/default/streams/default/schema", () =>
      HttpResponse.json({
        schema: [
          { name: "span_status", type: "Utf8" },
          { name: "http_response_status_code", type: "Utf8" },
        ],
      }),
    ),
    http.post("http://o2.test/api/default/_search", () => {
      compareCalls++;
      if (compareCalls === 1) {
        // current window: higher error rate + higher p95
        return HttpResponse.json({
          hits: [
            {
              service_name: "icore-backend",
              operation_name: "POST /api/check-ins",
              span_count: 100,
              error_count: 5,
              p50_ms: 40,
              p95_ms: 250,
            },
          ],
        });
      }
      // baseline window
      return HttpResponse.json({
        hits: [
          {
            service_name: "icore-backend",
            operation_name: "POST /api/check-ins",
            span_count: 100,
            error_count: 0,
            p50_ms: 20,
            p95_ms: 80,
          },
        ],
      });
    }),
    http.get("http://o2.test/api/default/pipelines", () =>
      HttpResponse.json({ list: [{ id: "pipe-1", name: "drop-health" }] }),
    ),
    http.get("http://o2.test/api/default/functions", () =>
      HttpResponse.json({ list: [{ name: "normalize_status" }] }),
    ),
  );

  const pool = new InstancePool([fakeInstance]);

  const vals = await createStreamValuesHandler(pool)({
    instance: "prod",
    stream: "default",
    fields: ["service_name"],
    streamType: "traces",
    size: 25,
  });
  expect(vals.fields[0]).toEqual({
    field: "service_name",
    values: [{ value: "icore-backend", count: 1200 }],
  });

  const cmp = await createCompareWindowsHandler(pool)({
    instance: "prod",
    stream: "default",
    groupBy: "operation",
    currentStart: "2026-12-02T14:00:00Z",
    currentEnd: "2026-12-02T15:00:00Z",
    baselineStart: "2026-12-02T13:00:00Z",
    baselineEnd: "2026-12-02T14:00:00Z",
    limit: 25,
  });
  expect(cmp.regressionsCount).toBe(1);
  expect(cmp.comparisons[0]).toMatchObject({
    service: "icore-backend",
    operation: "POST /api/check-ins",
    errorRateDelta: 0.05,
    p95DeltaMs: 170,
    regression: true,
  });

  const pipes = await createListPipelinesHandler(pool)({ instances: ["prod"] });
  expect(pipes.results[0].pipelines).toHaveLength(1);

  const fns = await createListFunctionsHandler(pool)({ instances: ["prod"] });
  expect(fns.results[0].functions).toHaveLength(1);
});
