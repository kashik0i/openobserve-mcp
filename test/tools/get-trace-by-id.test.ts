import { expect, test } from "vitest";
import { http, HttpResponse } from "msw";
import { msw } from "../setup.js";
import { InstancePool } from "../../src/client/pool.js";
import { createGetTraceByIdHandler } from "../../src/tools/get-trace-by-id.js";

const fakeInstance = {
  id: "prod",
  name: "Prod",
  url: "http://o2.test",
  capabilities: ["logs", "traces", "metrics"],
  tags: [],
  authToken: "dGVzdA==",
  defaults: { org: "default", streams: ["default"], timeout: 5000, maxResults: 1000 },
};

test("maps reference_parent_span_id, preserves diagnostic tags while redacting cookies/auth, promotes HTTP 5xx, and optionally fetches correlated logs", async () => {
  msw.use(
    http.post("http://o2.test/api/default/_search", ({ request }) => {
      const type = new URL(request.url).searchParams.get("type");
      if (type === "traces") {
        return HttpResponse.json({
          hits: [
            {
              trace_id: "0123456789abcdef0123456789abcdef",
              span_id: "s1",
              service_name: "icore-backend",
              operation_name: "POST /api/alarms",
              start_time: 1796226800000000000,
              duration: 45000,
              span_status: "UNSET",
              http_response_status_code: "502",
              http_request_method: "POST",
              url_path: "/api/alarms",
              service_deployment_environment_name: "production",
              http_request_header_cookie_session: "secret-cookie",
              http_request_header_authorization: "Bearer secret-jwt",
            },
            {
              trace_id: "0123456789abcdef0123456789abcdef",
              span_id: "s2",
              reference_parent_span_id: "s1",
              service_name: "icore-backend",
              operation_name: "pg.query:SELECT",
              start_time: 1796226800010000000,
              duration: 5000,
              span_status: "OK",
              db_operation: "SELECT",
            },
          ],
        });
      }
      return HttpResponse.json({
        hits: [
          {
            _timestamp: 1796226800015000,
            severity: "error",
            body: "upstream 502",
            trace_id: "0123456789abcdef0123456789abcdef",
          },
        ],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const handler = createGetTraceByIdHandler(pool);
  const result = await handler({
    trace_id: "0123456789abcdef0123456789abcdef",
    instance: "prod",
    stream: "default",
    includeLogs: true,
    logStream: "default",
  });

  expect(result.found).toBe(true);
  expect(result.spanCount).toBe(2);
  expect(result.serviceCount).toBe(1);
  expect(result.durationMs).toBe(45);
  expect(result.spans[0].status).toBe("error");
  expect(result.spans[0].tags).toEqual({
    http_response_status_code: "502",
    http_request_method: "POST",
    url_path: "/api/alarms",
    service_deployment_environment_name: "production",
  });
  expect(result.spans[0].tags).not.toHaveProperty("http_request_header_cookie_session");
  expect(result.spans[0].tags).not.toHaveProperty("http_request_header_authorization");
  expect(result.spans[1].parentSpanId).toBe("s1");
  expect(result.spans[1].tags).toEqual({ db_operation: "SELECT" });
  expect(result.logs).toHaveLength(1);
  expect(result.logs?.[0].body).toBe("upstream 502");
});

test("guards cleanly against 0 spans without Infinity duration", async () => {
  msw.use(
    http.post("http://o2.test/api/default/_search", () => HttpResponse.json({ hits: [] })),
  );
  const pool = new InstancePool([fakeInstance]);
  const handler = createGetTraceByIdHandler(pool);
  const result = await handler({
    trace_id: "aaaaaaaaaaaaaaaa",
    instance: "prod",
    stream: "default",
    includeLogs: false,
    logStream: "default",
  });

  expect(result).toEqual({
    traceId: "aaaaaaaaaaaaaaaa",
    found: false,
    durationMs: 0,
    serviceCount: 0,
    spanCount: 0,
    spans: [],
  });
});

test("throws when instance not found", async () => {
  const pool = new InstancePool([fakeInstance]);
  const handler = createGetTraceByIdHandler(pool);
  await expect(
    handler({
      trace_id: "0123456789abcdef",
      instance: "ghost",
      stream: "default",
      includeLogs: false,
      logStream: "default",
    }),
  ).rejects.toThrow(/ghost/);
});
