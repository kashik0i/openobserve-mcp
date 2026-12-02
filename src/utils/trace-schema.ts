import type { O2Instance } from "../client/instance.js";

export interface TraceSchemaCaps {
  readonly statusField: "span_status" | "status" | null;
  readonly httpStatusFields: readonly string[];
  readonly envField: "service_deployment_environment_name" | "deployment_environment_name" | null;
  readonly parentField: "reference_parent_span_id" | "parent_span_id";
}

const DEFAULT_TRACE_CAPS: TraceSchemaCaps = {
  statusField: "span_status",
  httpStatusFields: ["http_response_status_code"],
  envField: "service_deployment_environment_name",
  parentField: "reference_parent_span_id",
};

const STREAM_NAME_RE = /^[a-zA-Z0-9_.-]+$/;
const SCHEMA_TTL_MS = 10 * 60 * 1000;

interface CacheEntry {
  readonly caps: TraceSchemaCaps;
  readonly expiresAt: number;
}

const schemaCache = new Map<string, CacheEntry>();

export function clearTraceSchemaCache(): void {
  schemaCache.clear();
}

export function assertValidStreamName(stream: string): string {
  if (!STREAM_NAME_RE.test(stream)) {
    throw new Error(`Invalid stream name: "${stream}"`);
  }
  return stream;
}

export function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Probe and cache the live trace stream schema so generated SQL only references columns that
 * actually exist on the target OpenObserve instance.
 */
export async function probeTraceSchema(
  inst: O2Instance,
  stream = "default",
  org?: string,
): Promise<TraceSchemaCaps> {
  const key = `${inst.id}:${org ?? ""}:${stream}`;
  const now = Date.now();
  const cached = schemaCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.caps;
  }

  let caps: TraceSchemaCaps = DEFAULT_TRACE_CAPS;
  try {
    const schema = await inst.getStreamSchema(stream, org, "traces");
    if (schema.length > 0) {
      const names = new Set(schema.map((f) => f.name));
      const statusField = names.has("span_status")
        ? "span_status"
        : names.has("status")
          ? "status"
          : null;
      const httpStatusFields: string[] = [];
      if (names.has("http_response_status_code")) httpStatusFields.push("http_response_status_code");
      if (names.has("http_status_code")) httpStatusFields.push("http_status_code");
      const envField = names.has("service_deployment_environment_name")
        ? "service_deployment_environment_name"
        : names.has("deployment_environment_name")
          ? "deployment_environment_name"
          : null;
      const parentField = names.has("reference_parent_span_id")
        ? "reference_parent_span_id"
        : "parent_span_id";
      caps = { statusField, httpStatusFields, envField, parentField };
    }
  } catch {
    // Fall back to OpenObserve OTel defaults when schema endpoint is unavailable.
  }

  schemaCache.set(key, { caps, expiresAt: now + SCHEMA_TTL_MS });
  return caps;
}

/**
 * Build a safe DataFusion SQL boolean expression identifying error spans (and optionally 4xx).
 * Uses `TRY_CAST(NULLIF(col, '') AS INT)` so Utf8 status columns with empty strings never fail.
 */
export function buildTraceErrorPredicate(
  caps: TraceSchemaCaps,
  options: { readonly include4xx?: boolean } = {},
): string {
  const clauses: string[] = [];
  if (caps.statusField === "span_status") {
    clauses.push("(span_status = 'ERROR' OR span_status = 'error')");
  } else if (caps.statusField === "status") {
    clauses.push("(status = 'error' OR status = 'ERROR')");
  }
  const minHttp = options.include4xx ? 400 : 500;
  for (const field of caps.httpStatusFields) {
    clauses.push(`TRY_CAST(NULLIF(${field}, '') AS INT) >= ${minHttp}`);
  }
  if (clauses.length === 0) return "FALSE";
  return `(${clauses.join(" OR ")})`;
}

/**
 * Build an environment equality predicate when both `env` and a detected env column exist.
 */
export function buildTraceEnvClause(caps: TraceSchemaCaps, env: string | undefined): string | null {
  if (!env || !caps.envField) return null;
  return `${caps.envField} = '${escapeSqlString(env)}'`;
}
