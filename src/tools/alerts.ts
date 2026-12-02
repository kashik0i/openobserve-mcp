import { z } from "zod";
import type { InstancePool } from "../client/pool.js";
import { parseOptionalTime } from "../utils/time.js";

export const ListAlertsInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
});

export type ListAlertsInput = z.infer<typeof ListAlertsInputSchema>;

export interface InstanceAlertsResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  alerts: Record<string, unknown>[];
  error?: string;
}

export function createListAlertsHandler(pool: InstancePool) {
  return async (input: ListAlertsInput): Promise<{ results: InstanceAlertsResult[] }> => {
    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceAlertsResult> => {
      try {
        const alerts = await inst.listAlerts();
        return { instanceId: inst.id, instanceName: inst.name, success: true, alerts };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          alerts: [],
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
              alerts: [],
              error: String(s.reason),
            },
      ),
    };
  };
}

export const GetAlertInputSchema = z.object({
  instance: z.string().describe("Instance ID to query"),
  alertId: z.string().min(1).describe("Alert ID (from o2_list_alerts)"),
});

export type GetAlertInput = z.infer<typeof GetAlertInputSchema>;

export function createGetAlertHandler(pool: InstancePool) {
  return async (
    input: GetAlertInput,
  ): Promise<{
    instanceId: string;
    instanceName: string;
    alert: Record<string, unknown>;
  }> => {
    const [inst] = pool.getByIds([input.instance]);
    if (!inst) throw new Error(`Instance "${input.instance}" not found`);
    const alert = await inst.getAlert(input.alertId);
    return { instanceId: inst.id, instanceName: inst.name, alert };
  };
}

export const ListAlertHistoryInputSchema = z.object({
  instances: z.array(z.string()).min(1).describe("Instance IDs to query"),
  startTime: z.string().optional().describe("Start time (ISO 8601 or Unix ms); default 24h ago"),
  endTime: z.string().optional().describe("End time (ISO 8601 or Unix ms); default now"),
  alertName: z.string().optional().describe("Optional filter by alert name"),
  limit: z.number().min(1).max(500).optional().default(50),
});

export type ListAlertHistoryInput = z.infer<typeof ListAlertHistoryInputSchema>;

export interface InstanceAlertHistoryResult {
  instanceId: string;
  instanceName: string;
  success: boolean;
  total: number;
  history: Record<string, unknown>[];
  note?: string;
  error?: string;
}

export function createListAlertHistoryHandler(pool: InstancePool) {
  return async (
    input: ListAlertHistoryInput,
  ): Promise<{ results: InstanceAlertHistoryResult[] }> => {
    const end = parseOptionalTime(input.endTime, Date.now());
    const start = parseOptionalTime(input.startTime, end - 24 * 3_600_000);
    const limit = input.limit ?? 50;

    const instances = pool.getByIds(input.instances);
    const queries = instances.map(async (inst): Promise<InstanceAlertHistoryResult> => {
      try {
        const res = await inst.listAlertHistory({
          startTime: start,
          endTime: end,
          alertName: input.alertName,
          size: limit,
        });
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: true,
          total: res.total,
          history: res.hits,
          ...(res.note ? { note: res.note } : {}),
        };
      } catch (err) {
        return {
          instanceId: inst.id,
          instanceName: inst.name,
          success: false,
          total: 0,
          history: [],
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
              total: 0,
              history: [],
              error: String(s.reason),
            },
      ),
    };
  };
}
