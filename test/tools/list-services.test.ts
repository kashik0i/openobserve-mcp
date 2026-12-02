import { beforeEach, expect, test } from "vitest";
import { http, HttpResponse } from "msw";
import { msw } from "../setup.js";
import { InstancePool } from "../../src/client/pool.js";
import { createListServicesHandler } from "../../src/tools/list-services.js";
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

test("probes trace schema once, filters by env, and uses span_status + http_response_status_code", async () => {
  let schemaHits = 0;
  let capturedSql = "";
  msw.use(
    http.get("http://o2.test/api/default/streams/default/schema", ({ request }) => {
      schemaHits++;
      expect(new URL(request.url).searchParams.get("type")).toBe("traces");
      return HttpResponse.json({
        schema: [
          { name: "service_name", type: "Utf8" },
          { name: "span_status", type: "Utf8" },
          { name: "http_response_status_code", type: "Utf8" },
          { name: "service_deployment_environment_name", type: "Utf8" },
          { name: "reference_parent_span_id", type: "Utf8" },
        ],
      });
    }),
    http.post("http://o2.test/api/default/_search", async ({ request }) => {
      expect(new URL(request.url).searchParams.get("type")).toBe("traces");
      const body = (await request.json()) as { query: { sql: string } };
      capturedSql = body.query.sql;
      return HttpResponse.json({
        hits: [
          {
            service_name: "icore-backend",
            span_count: 620,
            trace_count: 120,
            error_span_count: 18,
            error_trace_count: 6,
            p50_ms: 12.345,
            p95_ms: 180.678,
          },
          {
            service_name: "icore-ingestion",
            span_count: 40,
            trace_count: 40,
            error_span_count: 0,
            error_trace_count: 0,
            p50_ms: 8,
            p95_ms: 22,
          },
        ],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const handler = createListServicesHandler(pool);
  const result = await handler({ instances: ["prod"], stream: "default", env: "production" });
  // Second call reuses cached trace schema probe.
  await handler({ instances: ["prod"], stream: "default", env: "production" });

  expect(schemaHits).toBe(1);
  expect(capturedSql).toContain("span_status = 'ERROR'");
  expect(capturedSql).toContain("TRY_CAST(NULLIF(http_response_status_code, '') AS INT) >= 500");
  expect(capturedSql).toContain("service_deployment_environment_name = 'production'");
  expect(capturedSql).not.toContain("WHERE status =");

  const backend = result.results[0].services.find((s) => s.service === "icore-backend");
  expect(backend).toEqual({
    service: "icore-backend",
    traceCount: 120,
    spanCount: 620,
    errorSpanCount: 18,
    errorTraceCount: 6,
    errorRate: 0.05,
    p50Ms: 12.35,
    p95Ms: 180.68,
  });
});
