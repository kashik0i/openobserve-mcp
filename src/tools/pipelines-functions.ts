import { z } from "zod";
import type { InstancePool } from "../client/pool.js";

export const ListPipelinesInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
});

export type ListPipelinesInput = z.infer<typeof ListPipelinesInputSchema>;

export interface InstancePipelinesResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  pipelines: Record<string, unknown>[];
  error?: string;
}

export function createListPipelinesHandler(pool: InstancePool) {
  return async (
    input: ListPipelinesInput,
  ): Promise<{ results: InstancePipelinesResult[] }> => {
    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstancePipelinesResult> => {
      try {
        const pipelines = await inst.listPipelines();
        return { instanceId: inst.id, instanceName: inst.name, success: true, pipelines };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          pipelines: [],
          error: String(err),
        };
      }
    });

    const settled = await Promise.allSettled(queries);
    return {
      results: settled.map((s, idx) =>
        s.status === "fulfilled"
          ? s.value
          : {
              instanceId: instances[idx]?.id ?? "unknown",
              instanceName: instances[idx]?.name ?? "unknown",
              success: false,
              pipelines: [],
              error: String(s.reason),
            },
      ),
    };
  };
}

export const ListFunctionsInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
});

export type ListFunctionsInput = z.infer<typeof ListFunctionsInputSchema>;

export interface InstanceFunctionsResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  functions: Record<string, unknown>[];
  error?: string;
}

export function createListFunctionsHandler(pool: InstancePool) {
  return async (
    input: ListFunctionsInput,
  ): Promise<{ results: InstanceFunctionsResult[] }> => {
    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceFunctionsResult> => {
      try {
        const functions = await inst.listFunctions();
        return { instanceId: inst.id, instanceName: inst.name, success: true, functions };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          functions: [],
          error: String(err),
        };
      }
    });

    const settled = await Promise.allSettled(queries);
    return {
      results: settled.map((s, idx) =>
        s.status === "fulfilled"
          ? s.value
          : {
              instanceId: instances[idx]?.id ?? "unknown",
              instanceName: instances[idx]?.name ?? "unknown",
              success: false,
              functions: [],
              error: String(s.reason),
            },
      ),
    };
  };
}
