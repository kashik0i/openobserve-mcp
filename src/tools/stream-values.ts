import { z } from "zod";
import { StreamTypeSchema } from "$schema";
import type { StreamFieldValues } from "$types";
import type { InstancePool } from "../client/pool.js";
import { parseOptionalTime } from "../utils/time.js";
import { assertValidStreamName } from "../utils/trace-schema.js";

export const StreamValuesInputSchema = z.object({
  instance: z.string().describe("Instance ID to query"),
  stream: z.string().optional().default("default").describe("Stream name (default: default)"),
  fields: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe("Field names to return distinct values and counts for"),
  streamType: StreamTypeSchema.optional()
    .default("logs")
    .describe("Stream plane: logs (default), traces, or metrics"),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 1h ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
  size: z
    .number()
    .min(1)
    .max(500)
    .optional()
    .default(25)
    .describe("Max distinct values per field (default: 25)"),
});

export type StreamValuesInput = z.infer<typeof StreamValuesInputSchema>;

export interface StreamValuesResult {
  instanceId: string;
  instanceName: string;
  stream: string;
  streamType: string;
  took: number;
  fields: StreamFieldValues[];
}

export function createStreamValuesHandler(pool: InstancePool) {
  return async (input: StreamValuesInput): Promise<StreamValuesResult> => {
    const [inst] = pool.getByIds([input.instance]);
    if (!inst) throw new Error(`Instance "${input.instance}" not found`);

    const stream = assertValidStreamName(input.stream ?? "default");
    const streamType = input.streamType ?? "logs";
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 3_600_000);

    const res = await inst.getStreamValues({
      stream,
      fields: input.fields,
      streamType,
      startTime: start,
      endTime: end,
      size: input.size ?? 25,
    });

    return {
      instanceId: inst.id,
      instanceName: inst.name,
      stream,
      streamType,
      took: res.took,
      fields: res.fields,
    };
  };
}
