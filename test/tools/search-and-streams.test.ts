import { expect, test } from "vitest";
import { http, HttpResponse } from "msw";
import { msw } from "../setup.js";
import { InstancePool } from "../../src/client/pool.js";
import { QueryCache } from "../../src/cache.js";
import { createSearchLogsHandler } from "../../src/tools/search-logs.js";
import { createBatchQueryHandler } from "../../src/tools/batch-query.js";
import { createListStreamsHandler } from "../../src/tools/list-streams.js";
import { createGetStreamSchemaHandler } from "../../src/tools/get-stream-schema.js";
import type { GetStreamSchemaResult, SearchLogsResult } from "$types";

const fakeInstance = {
  id: "prod",
  name: "Prod",
  url: "http://o2.test",
  capabilities: ["logs", "traces", "metrics"],
  tags: [],
  authToken: "dGVzdA==",
  defaults: { org: "default", streams: ["default"], timeout: 5000, maxResults: 1000 },
};

test("o2_search_logs forwards streamType=traces and rawSql=true bypasses >1h sampling and >6h rewriting", async () => {
  const seenRequests: Array<{ type: string | null; sql: string; size: number }> = [];
  msw.use(
    http.post("http://o2.test/api/default/_search", async ({ request }) => {
      const url = new URL(request.url);
      const body = (await request.json()) as { query: { sql: string; size: number } };
      seenRequests.push({
        type: url.searchParams.get("type"),
        sql: body.query.sql,
        size: body.query.size,
      });
      return HttpResponse.json({
        took: 12,
        total: 1,
        from: 0,
        size: body.query.size,
        hits: [{ trace_id: "abc", operation_name: "GET /api/health" }],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const cache = new QueryCache<SearchLogsResult>({ enabled: true, ttl: 300, maxSize: 100 });
  const handler = createSearchLogsHandler(pool, cache);

  const now = Date.now();
  const twelveHoursAgo = now - 12 * 3_600_000;
  const exactSql = 'SELECT trace_id, operation_name FROM "default" ORDER BY start_time DESC';

  const res = await handler({
    instances: ["prod"],
    sql: exactSql,
    startTime: String(twelveHoursAgo),
    endTime: String(now),
    streamType: "traces",
    rawSql: true,
    limit: 500,
    trackTotalHits: false,
    bypassCache: false,
  });

  expect(res.strategy).toBe("passthrough");
  expect(seenRequests).toEqual([{ type: "traces", sql: exactSql, size: 500 }]);
  expect(res.results[0].view).toEqual({
    type: "full",
    logs: [{ trace_id: "abc", operation_name: "GET /api/health" }],
    hasMore: false,
  });
});

test("o2_batch_query, o2_list_streams, and o2_get_stream_schema pass streamType query params and separate schema cache keys", async () => {
  const seenStreamTypes: Array<string | null> = [];
  const seenSchemaTypes: Array<string | null> = [];
  const seenBatchTypes: Array<string | null> = [];

  msw.use(
    http.post("http://o2.test/api/default/_search", ({ request }) => {
      seenBatchTypes.push(new URL(request.url).searchParams.get("type"));
      return HttpResponse.json({ took: 5, total: 1, hits: [{ ok: true }] });
    }),
    http.get("http://o2.test/api/default/streams", ({ request }) => {
      seenStreamTypes.push(new URL(request.url).searchParams.get("type"));
      return HttpResponse.json({
        list: [{ name: "default", stream_type: "traces", storage_type: "disk" }],
      });
    }),
    http.get("http://o2.test/api/default/streams/default/schema", ({ request }) => {
      const t = new URL(request.url).searchParams.get("type");
      seenSchemaTypes.push(t);
      return HttpResponse.json({
        schema: [
          {
            name: t === "traces" ? "service_deployment_environment_name" : "deployment_environment_name",
            type: "Utf8",
          },
        ],
      });
    }),
  );

  const pool = new InstancePool([fakeInstance]);
  const batch = createBatchQueryHandler(pool, { maxConcurrent: 4, maxBatchSize: 20, timeout: 5000 });
  const now = Date.now();
  await batch({
    queries: [
      {
        instanceId: "prod",
        sql: 'SELECT * FROM "default"',
        startTime: String(now - 60_000),
        endTime: String(now),
        streamType: "logs",
        limit: 10,
      },
      {
        instanceId: "prod",
        sql: 'SELECT * FROM "default"',
        startTime: String(now - 60_000),
        endTime: String(now),
        streamType: "traces",
        limit: 10,
      },
    ],
  });
  expect(seenBatchTypes.sort()).toEqual(["logs", "traces"]);

  const listStreams = createListStreamsHandler(pool);
  await listStreams({ instances: ["prod"], streamType: "traces" });
  expect(seenStreamTypes).toEqual(["traces"]);

  const schemaCache = new QueryCache<GetStreamSchemaResult>({ enabled: true, ttl: 600, maxSize: 100 });
  const getSchema = createGetStreamSchemaHandler(pool, schemaCache);
  const logSchema = await getSchema({ instance: "prod", streams: "default", streamType: "logs" });
  const traceSchema = await getSchema({ instance: "prod", streams: "default", streamType: "traces" });

  expect(seenSchemaTypes).toEqual(["logs", "traces"]);
  expect(logSchema.schemas[0].schema?.[0].name).toBe("deployment_environment_name");
  expect(traceSchema.schemas[0].schema?.[0].name).toBe("service_deployment_environment_name");
});
