import type { O2Instance } from "../../client/instance.js";
import type { InstanceQueryResult, StreamType } from "$types";

const RAW_CAP = 200;
const RAW_SQL_CAP = 1000;

export async function runRawStrategy(
  instance: O2Instance,
  sql: string,
  startTime: number,
  endTime: number,
  from: number,
  limit: number,
  trackTotalHits = false,
  streamType?: StreamType,
  rawSql = false,
): Promise<InstanceQueryResult> {
  const start = Date.now();
  const cap = rawSql ? RAW_SQL_CAP : RAW_CAP;
  const size = Math.min(limit, cap);

  try {
    const data = await instance.queryLogs({
      sql,
      startTime,
      endTime,
      from,
      size,
      trackTotalHits,
      streamType,
    });

    const hasMore = data.total > from + data.hits.length;

    return {
      instanceId: instance.id,
      instanceName: instance.name,
      success: true,
      meta: {
        strategy: "raw",
        totalLogs: data.total,
        timeRangeMs: endTime - startTime,
        queryTimeMs: Date.now() - start,
        truncated: size < limit,
      },
      view: { type: "full", logs: data.hits, hasMore },
    };
  } catch (err) {
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      success: false,
      error: String(err),
    };
  }
}
