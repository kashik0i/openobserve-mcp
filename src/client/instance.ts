import type {
  LogQuery,
  QueryResult,
  ResolvedInstance,
  StreamFieldInfo,
  StreamFieldValues,
  StreamInfo,
  StreamType,
} from "$types";
import {
  QueryResponseSchema,
  StreamSchemaResponseSchema,
  StreamsResponseSchema,
  StreamValuesResponseSchema,
} from "$schema";

export interface LatestTraceHit {
  trace_id: string;
  start_time: number;
  end_time: number;
  duration: number;
  spans?: number[];
  first_event?: {
    service_name?: string;
    operation_name?: string;
    span_status?: string;
    duration?: number;
    start_time?: number;
    end_time?: number;
  };
  service_name?: Array<{ service_name?: string; count?: number; duration?: number }>;
}

export interface PromqlResponse {
  status: string;
  data?: {
    resultType?: string;
    result?: unknown[];
  };
  errorType?: string;
  error?: string;
}

export interface AlertHistoryResponse {
  hits: Record<string, unknown>[];
  total: number;
  note?: string;
}

/**
 * HTTP client for a single OpenObserve instance, exposing log, trace, metrics, alert, pipeline,
 * and schema operations.
 */
export class O2Instance {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly capabilities: string[];
  readonly tags: string[];
  private readonly authToken: string;
  private readonly defaultOrg: string;
  private readonly defaultTimeout: number;

  constructor(config: ResolvedInstance) {
    this.id = config.id;
    this.name = config.name;
    this.url = config.url.replace(/\/$/, "");
    this.capabilities = config.capabilities;
    this.tags = config.tags;
    this.authToken = config.authToken;
    this.defaultOrg = config.defaults.org;
    this.defaultTimeout = config.defaults.timeout;
  }

  /**
   * Execute a SQL query against the instance search endpoint (`logs`, `traces`, or `metrics`).
   */
  async queryLogs(query: LogQuery, org?: string): Promise<QueryResult> {
    const typeQuery = query.streamType ? `?type=${encodeURIComponent(query.streamType)}` : "";
    const endpoint = `${this.url}/api/${org ?? this.defaultOrg}/_search${typeQuery}`;

    const body = {
      query: {
        sql: query.sql,
        start_time: this.toMicros(query.startTime),
        end_time: this.toMicros(query.endTime),
        from: query.from ?? 0,
        size: query.size ?? 100,
        track_total_hits: query.trackTotalHits ?? false,
      },
    };

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${this.authToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.defaultTimeout),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }

    const parsed = QueryResponseSchema.parse(await response.json());
    return {
      took: parsed.took,
      hits: parsed.hits,
      total: parsed.total,
      from: parsed.from,
      size: parsed.size,
      scanSize: parsed.scan_size,
    };
  }

  /**
   * List streams available in the given organisation, optionally filtered by stream type.
   */
  async listStreams(org?: string, streamType?: StreamType): Promise<StreamInfo[]> {
    const typeQuery = streamType ? `?type=${encodeURIComponent(streamType)}` : "";
    const endpoint = `${this.url}/api/${org ?? this.defaultOrg}/streams${typeQuery}`;

    const response = await fetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Basic ${this.authToken}`,
      },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }

    const parsed = StreamsResponseSchema.parse(await response.json());
    return parsed.list.map((s) => ({
      name: s.name,
      streamType: s.stream_type,
      storageType: s.storage_type,
      stats: {
        docNum: s.stats?.doc_num ?? 0,
        storageSize: s.stats?.storage_size ?? 0,
      },
    }));
  }

  /**
   * Fetch the field schema for a named stream (optionally specifying `logs`, `traces`, or `metrics`).
   */
  async getStreamSchema(
    stream: string,
    org?: string,
    streamType?: StreamType,
  ): Promise<StreamFieldInfo[]> {
    const typeQuery = streamType ? `?type=${encodeURIComponent(streamType)}` : "";
    const endpoint = `${this.url}/api/${org ?? this.defaultOrg}/streams/${encodeURIComponent(stream)}/schema${typeQuery}`;

    const response = await fetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Basic ${this.authToken}`,
      },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }

    const parsed = StreamSchemaResponseSchema.parse(await response.json());
    return parsed.schema.map((f) => ({ name: f.name, type: f.type }));
  }

  /**
   * Fetch distinct field values and counts via `GET /api/{org}/{stream}/_values`.
   */
  async getStreamValues(params: {
    stream: string;
    fields: string[];
    startTime: number;
    endTime: number;
    streamType?: StreamType;
    size?: number;
    org?: string;
  }): Promise<{ took: number; fields: StreamFieldValues[] }> {
    const endpoint = `${this.url}/api/${params.org ?? this.defaultOrg}/${encodeURIComponent(params.stream)}/_values`;
    const qs = new URLSearchParams({
      fields: params.fields.join(","),
      start_time: String(this.toMicros(params.startTime)),
      end_time: String(this.toMicros(params.endTime)),
      size: String(params.size ?? 25),
    });
    if (params.streamType) {
      qs.set("type", params.streamType);
    }

    const response = await fetch(`${endpoint}?${qs}`, {
      method: "GET",
      headers: {
        Authorization: `Basic ${this.authToken}`,
      },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }

    const parsed = StreamValuesResponseSchema.parse(await response.json());
    return {
      took: parsed.took,
      fields: parsed.hits.map((h) => ({
        field: h.field,
        values: h.values.map((v) => ({
          value: v.zo_sql_key === null ? "" : String(v.zo_sql_key),
          count: v.zo_sql_num,
        })),
      })),
    };
  }

  /**
   * Fetch log records surrounding a specific timestamp in a stream.
   */
  async getLogsAround(
    stream: string,
    timestampMs: number,
    size: number,
    org?: string,
  ): Promise<QueryResult> {
    const endpoint = `${this.url}/api/${org ?? this.defaultOrg}/${encodeURIComponent(stream)}/_around`;
    const params = new URLSearchParams({
      key: String(this.toMicros(timestampMs)),
      size: String(size),
    });

    const response = await fetch(`${endpoint}?${params}`, {
      method: "GET",
      headers: {
        Authorization: `Basic ${this.authToken}`,
      },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }

    const parsed = QueryResponseSchema.parse(await response.json());
    return {
      took: parsed.took,
      hits: parsed.hits,
      total: parsed.total,
      from: parsed.from,
      size: parsed.size,
      scanSize: parsed.scan_size,
    };
  }

  /**
   * Return the field names available in a stream, or an empty array on error.
   */
  async getStreamFields(stream: string, org?: string, streamType?: StreamType): Promise<string[]> {
    try {
      const schema = await this.getStreamSchema(stream, org, streamType);
      return schema.map((f) => f.name);
    } catch {
      return [];
    }
  }

  /**
   * Execute a SQL query against the traces plane (`?type=traces`).
   */
  async queryTraces(
    sql: string,
    startMs: number,
    endMs: number,
    orgOrOptions?: string | { org?: string; size?: number; from?: number },
  ): Promise<{ hits: Record<string, unknown>[]; total: number; took: number }> {
    const opts = typeof orgOrOptions === "string" ? { org: orgOrOptions } : (orgOrOptions ?? {});
    const endpoint = `${this.url}/api/${opts.org ?? this.defaultOrg}/_search?type=traces`;
    const body = {
      query: {
        sql,
        start_time: this.toMicros(startMs),
        end_time: this.toMicros(endMs),
        from: opts.from ?? 0,
        size: opts.size ?? 500,
      },
    };
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${this.authToken}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    const parsed = QueryResponseSchema.parse(await response.json());
    return { hits: parsed.hits, total: parsed.total, took: parsed.took };
  }

  /**
   * Fetch recent trace summaries via OpenObserve's native `GET /api/{org}/{stream}/traces/latest`.
   */
  async getLatestTraces(params: {
    stream?: string;
    startTime: number;
    endTime: number;
    size?: number;
    from?: number;
    org?: string;
  }): Promise<{ hits: LatestTraceHit[]; total: number; took: number }> {
    const stream = params.stream ?? "default";
    const endpoint = `${this.url}/api/${params.org ?? this.defaultOrg}/${encodeURIComponent(stream)}/traces/latest`;
    const qs = new URLSearchParams({
      start_time: String(this.toMicros(params.startTime)),
      end_time: String(this.toMicros(params.endTime)),
      size: String(params.size ?? 50),
      from: String(params.from ?? 0),
    });
    const response = await fetch(`${endpoint}?${qs}`, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }
    const json = (await response.json()) as {
      hits?: LatestTraceHit[];
      total?: number;
      took?: number;
    };
    return {
      hits: Array.isArray(json.hits) ? json.hits : [],
      total: typeof json.total === "number" ? json.total : 0,
      took: typeof json.took === "number" ? json.took : 0,
    };
  }

  /**
   * Run an instant or range PromQL query via OpenObserve's Prometheus-compatible HTTP API.
   */
  async promqlQuery(params: {
    query: string;
    timeSec?: number;
    startSec?: number;
    endSec?: number;
    step?: string | number;
    org?: string;
  }): Promise<PromqlResponse> {
    const org = params.org ?? this.defaultOrg;
    const isRange = params.startSec !== undefined && params.endSec !== undefined;
    const action = isRange ? "query_range" : "query";
    const endpoint = `${this.url}/api/${org}/prometheus/api/v1/${action}`;
    const qs = new URLSearchParams({ query: params.query });
    if (isRange) {
      qs.set("start", String(params.startSec));
      qs.set("end", String(params.endSec));
      qs.set("step", String(params.step ?? "60s"));
    } else if (params.timeSec !== undefined) {
      qs.set("time", String(params.timeSec));
    }

    const response = await fetch(`${endpoint}?${qs}`, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }
    return (await response.json()) as PromqlResponse;
  }

  /** List configured v2 alerts in the organisation (`GET /api/v2/{org}/alerts`). */
  async listAlerts(org?: string): Promise<Record<string, unknown>[]> {
    const endpoint = `${this.url}/api/v2/${org ?? this.defaultOrg}/alerts`;
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    const json = (await response.json()) as { list?: Record<string, unknown>[] };
    return Array.isArray(json.list) ? json.list : [];
  }

  /** Fetch details for a single alert by ID (`GET /api/v2/{org}/alerts/{id}`). */
  async getAlert(alertId: string, org?: string): Promise<Record<string, unknown>> {
    const endpoint = `${this.url}/api/v2/${org ?? this.defaultOrg}/alerts/${encodeURIComponent(alertId)}`;
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    return (await response.json()) as Record<string, unknown>;
  }

  /**
   * Fetch alert firing history (`GET /api/v2/{org}/alerts/history`).
   * Gracefully returns empty history when OpenObserve has not yet initialized its `triggers` stream.
   */
  async listAlertHistory(params: {
    startTime: number;
    endTime: number;
    alertName?: string;
    size?: number;
    from?: number;
    org?: string;
  }): Promise<AlertHistoryResponse> {
    const endpoint = `${this.url}/api/v2/${params.org ?? this.defaultOrg}/alerts/history`;
    const qs = new URLSearchParams({
      start_time: String(this.toMicros(params.startTime)),
      end_time: String(this.toMicros(params.endTime)),
      from: String(params.from ?? 0),
      size: String(params.size ?? 50),
    });
    if (params.alertName) {
      qs.set("alert_name", params.alertName);
    }
    const response = await fetch(`${endpoint}?${qs}`, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) {
      const text = await response.text();
      if (text.includes("Search stream not found") && text.includes("triggers")) {
        return {
          hits: [],
          total: 0,
          note: "No alert history recorded yet (OpenObserve triggers stream has not been initialized).",
        };
      }
      throw new Error(`HTTP ${response.status}: ${text}`);
    }
    const json = (await response.json()) as {
      hits?: Record<string, unknown>[];
      list?: Record<string, unknown>[];
      total?: number;
    };
    const hits = Array.isArray(json.hits)
      ? json.hits
      : Array.isArray(json.list)
        ? json.list
        : [];
    return { hits, total: typeof json.total === "number" ? json.total : hits.length };
  }

  /** List ingest/query pipelines (`GET /api/{org}/pipelines`). */
  async listPipelines(org?: string): Promise<Record<string, unknown>[]> {
    const endpoint = `${this.url}/api/${org ?? this.defaultOrg}/pipelines`;
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    const json = (await response.json()) as { list?: Record<string, unknown>[] };
    return Array.isArray(json.list) ? json.list : [];
  }

  /** List VRL transform functions (`GET /api/{org}/functions`). */
  async listFunctions(org?: string): Promise<Record<string, unknown>[]> {
    const endpoint = `${this.url}/api/${org ?? this.defaultOrg}/functions`;
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Basic ${this.authToken}` },
      signal: AbortSignal.timeout(this.defaultTimeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    const json = (await response.json()) as { list?: Record<string, unknown>[] };
    return Array.isArray(json.list) ? json.list : [];
  }

  /** Perform a liveness check against the instance health endpoint. */
  async healthCheck(): Promise<boolean> {
    try {
      const endpoint = `${this.url}/healthz`;
      const response = await fetch(endpoint, {
        method: "GET",
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  private toMicros(timestampMs: number): number {
    return timestampMs * 1000;
  }
}
