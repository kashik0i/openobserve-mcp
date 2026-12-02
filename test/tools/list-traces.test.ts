import { beforeEach, expect, test } from "vitest";
import { http, HttpResponse } from "msw";
import { msw } from "../setup.js";
import { InstancePool } from "../../src/client/pool.js";
import { createListTracesHandler } from "../../src/tools/list-traces.js";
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

test("uses /traces/latest when unfiltered and normalizes ns timestamps", async () => {
  msw.use(
    http.get("http://o2.test/api/default/default/traces/latest", () =>
      HttpResponse.json({
        took: 15,
        total: 1,
        hits: [
          {
            trace_id: "0f97334ac04cf124923459bf547f19f2",
            start_time: 1796226805311883800,
            end_time: 1796226805313425200,
            duration: 1541400,
            spans: [3, 1],
            first_event: {
              service_name: "icore-backend",
              operation_name: "GET /api/alarms",
              span_status: "ERROR",
              duration: 1541,
            },
          },
        ],
      }),
    ),
  );

  const pool = new InstancePool([fakeInstance]);
  const handler = createListTracesHandler(pool);
  const result = await handler({
    instances: ["prod"],
    stream: "default",
    status: "any",
    limit: 50,
  });

  expect(result.results[0].success).toBe(true);
  expect(result.results[0].traces).toEqual([
    {
      traceId: "0f97334ac04cf124923459bf547f19f2",
      rootService: "icore-backend",
      rootOperation: "GET /api/alarms",
      start: 1796226805312,
      durationMs: 1.54,
      spanCount: 3,
      errorSpanCount: 1,
      status: "error",
    },
  ]);
});

test("uses GROUP BY trace_id with HAVING when filtered by service, env, status=error, and minDurationMs", async () => {
  let capturedSql = "";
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
      capturedSql = body.query.sql;
      return HttpResponse.json({
        hits: [
          {
            trace_id: "t1",
            root_service: "icore-backend",
            root_operation: "POST /api/check-ins",
            trace_start: 1796226800000000000,
            trace_end: 1796226800050000000,
            max_duration: 50000,
            span_count: 4,
            error_spans: 2,
          },
        ],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const handler = createListTracesHandler(pool);
  const result = await handler({
    instances: ["prod"],
    stream: "default",
    service: "icore-backend",
    env: "production",
    status: "error",
    minDurationMs: 25,
    limit: 20,
  });

  expect(capturedSql).toContain("GROUP BY trace_id");
  expect(capturedSql).toContain("service_name = 'icore-backend'");
  expect(capturedSql).toContain("service_deployment_environment_name = 'production'");
  expect(capturedSql).toContain("HAVING");
  expect(capturedSql).toContain("MAX(duration) >= 25000");
  expect(result.results[0].traces[0]).toMatchObject({
    traceId: "t1",
    rootService: "icore-backend",
    durationMs: 50,
    spanCount: 4,
    errorSpanCount: 2,
    status: "error",
  });
});

test("falls back to GROUP BY trace_id when /traces/latest returns 404", async () => {
  msw.use(
    http.get("http://o2.test/api/default/default/traces/latest", () =>
      HttpResponse.text("Not found", { status: 404 }),
    ),
    http.get("http://o2.test/api/default/streams/default/schema", () =>
      HttpResponse.json({ schema: [] }),
    ),
    http.post("http://o2.test/api/default/_search", () =>
      HttpResponse.json({
        hits: [
          {
            trace_id: "fallback1",
            root_service: "icore-copilot",
            root_operation: "POST /webhook",
            trace_start: 1796226800000000000,
            trace_end: 1796226800010000000,
            max_duration: 10000,
            span_count: 2,
            error_spans: 0,
          },
        ],
      }),
    ),
  );

  const pool = new InstancePool([fakeInstance]);
  const handler = createListTracesHandler(pool);
  const result = await handler({
    instances: ["prod"],
    stream: "default",
    status: "any",
    limit: 10,
  });

  expect(result.results[0].success).toBe(true);
  expect(result.results[0].traces[0].traceId).toBe("fallback1");
  expect(result.results[0].traces[0].status).toBe("ok");
});
