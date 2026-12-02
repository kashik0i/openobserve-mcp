import { z } from "zod";
import type { PromqlResponse } from "../client/instance.js";
import type { InstancePool } from "../client/pool.js";
import { toUnixSeconds } from "../utils/time.js";

export const PromqlQueryInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
  query: z.string().min(1).describe("PromQL expression (e.g. up, rate(http_requests_total[5m]))"),
  time: z
    .string()
    .optional()
    .describe("Instant query evaluation time (ISO 8601, Unix ms, or Unix seconds); ignored when startTime+endTime set"),
  startTime: z
    .string()
    .optional()
    .describe("Range query start time (ISO 8601, Unix ms, or Unix seconds); pairs with endTime"),
  endTime: z
    .string()
    .optional()
    .describe("Range query end time (ISO 8601, Unix ms, or Unix seconds); pairs with startTime"),
  step: z
    .union([z.string(), z.number()])
    .optional()
    .default("60s")
    .describe("Range query step resolution (e.g. 60s, 5m, or seconds number); default 60s"),
});

export type PromqlQueryInput = z.infer<typeof PromqlQueryInputSchema>;

export interface InstancePromqlResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  mode: "instant" | "range";
  data?: PromqlResponse["data"];
  error?: string;
}

export interface PromqlQueryResult {
  results: InstancePromqlResult[];
}

export function createPromqlQueryHandler(pool: InstancePool) {
  return async (input: PromqlQueryInput): Promise<PromqlQueryResult> => {
    const hasStart = input.startTime !== undefined && input.startTime.trim() !== "";
    const hasEnd = input.endTime !== undefined && input.endTime.trim() !== "";
    if (hasStart !== hasEnd) {
      throw new Error("Both startTime and endTime are required for a PromQL range query");
    }
    const mode: "instant" | "range" = hasStart && hasEnd ? "range" : "instant";
    const startSec = hasStart ? toUnixSeconds(input.startTime!) : undefined;
    const endSec = hasEnd ? toUnixSeconds(input.endTime!) : undefined;
    const timeSec = !hasStart && input.time ? toUnixSeconds(input.time) : undefined;

    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstancePromqlResult> => {
      try {
        const res = await inst.promqlQuery({
          query: input.query,
          timeSec,
          startSec,
          endSec,
          step: input.step,
        });
        if (res.status !== "success") {
          return {
            instanceId: inst.id,
            instanceName: inst.name,
            success: false,
            mode,
            error: res.error ?? `PromQL status: ${res.status}`,
          };
        }
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: true,
          mode,
          data: res.data,
        };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          mode,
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
            mode,
            error: String(s.reason),
          },
    );
    return { results };
  };
}
