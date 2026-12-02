# OpenObserve MCP Server

[![npm version](https://badge.fury.io/js/openobserve-mcp.svg)](https://www.npmjs.com/package/openobserve-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5-blue.svg)](https://www.typescriptlang.org/)

[Model Context Protocol](https://modelcontextprotocol.io) server for querying OpenObserve from AI agents (Claude, Cursor, OpenCode, etc.).

## Features

- **Multi-instance** — query multiple OpenObserve deployments in a single call
- **Adaptive strategy** — raw fetch ≤1 h, reservoir sampling 1–6 h, hourly aggregation 6 h–7 d, daily aggregation >7 d
- **Batch queries** — parallel multi-query execution with configurable concurrency
- **LRU cache** — TTL-based result caching with per-entry size cap
- **Cursor pagination** — stateless pagination across instances via base64 cursors
- **Langfuse tracing** — optional observability for every tool call

## Installation

```bash
npm install -g openobserve-mcp
# or without installing:
npx openobserve-mcp --config /path/to/config.json
```

## Configuration

Create a JSON config file:

```json
{
  "instances": [
    {
      "id": "prod",
      "name": "Production",
      "url": "https://openobserve.example.com",
      "auth": { "type": "env", "envVar": "PROD_O2_TOKEN" },
      "defaults": { "org": "default", "timeout": 30000, "maxResults": 1000 },
      "capabilities": ["logs", "traces", "metrics"],
      "tags": ["production"]
    }
  ],
  "batching": { "maxConcurrent": 5 },
  "caching": { "enabled": true, "ttl": 300, "maxSize": 1000 }
}
```

`auth.envVar` must point to an environment variable containing a Base64-encoded `user:password` string:

```bash
export PROD_O2_TOKEN=$(echo -n "user@example.com:password" | base64)
```

Config can also be passed inline via the `O2_MCP_CONFIG` environment variable (JSON string).

## MCP Client Setup

**Claude Desktop / Cursor** — add to your MCP config:

```json
{
  "mcpServers": {
    "openobserve": {
      "command": "npx",
      "args": ["openobserve-mcp", "--config", "/path/to/config.json"],
      "env": {
        "PROD_O2_TOKEN": "base64token"
      }
    }
  }
}
```

**OpenCode** — add to `.opencode/config.json`:

```json
{
  "mcp": {
    "openobserve": {
      "type": "local",
      "command": ["npx", "openobserve-mcp", "--config", "/path/to/config.json"],
      "environment": {
        "PROD_O2_TOKEN": "base64token"
      },
      "enabled": true
    }
  }
}
```

## Tools

| Tool | Description |
|------|-------------|
| `search_logs` | Search log streams with SQL across one or more instances. Automatically selects query strategy based on time range. |
| `batch_query` | Execute multiple SQL queries in parallel across instances. |
| `list_instances` | List configured instances with their capabilities and tags. |
| `list_streams` | List available streams on one or more instances. |
| `get_stream_schema` | Return field names and types for one or more streams (cached 10 min). |
| `get_logs_around` | Fetch log records surrounding a specific timestamp without writing SQL. |

### SQL Reference

```sql
-- Basic filter
SELECT * FROM "mystream" WHERE level = 'error'

-- Full-text search
SELECT * FROM "mystream" WHERE match_all('timeout*')

-- Aggregation
SELECT code, COUNT(*) FROM "mystream" GROUP BY code ORDER BY COUNT(*) DESC

-- Time bucketing (do not add _timestamp filters manually)
SELECT histogram(_timestamp, '1 hour') AS ts, COUNT(*) FROM "mystream" GROUP BY ts
```

Supported: `=`, `!=`, `>`, `<`, `>=`, `<=`, `IS NULL`, `IS NOT NULL`, `AND`, `OR`, `NOT`, `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `GROUP BY`, `ORDER BY`, `match_all()`, `histogram()`. String literals use single quotes. Stream names use double quotes.

## Optional: Langfuse Tracing

Set the following environment variables to emit traces to Langfuse:

| Variable | Description |
|----------|-------------|
| `LANGFUSE_O2_ENABLED` | Set to `"true"` to enable |
| `LANGFUSE_O2_PUBLIC_KEY` | Langfuse project public key |
| `LANGFUSE_O2_SECRET_KEY` | Langfuse project secret key |
| `LANGFUSE_O2_BASE_URL` | Langfuse host (default: `https://cloud.langfuse.com`) |

## Requirements

- Node.js ≥ 18.0.0
- OpenObserve instance with API access

## License

MIT © [Adarsh BA](https://github.com/adarshba)

## Extended tools (fork additions)

This fork extends upstream with multi-plane `streamType` (`logs` | `traces` | `metrics`) support, `rawSql` passthrough on `o2_search_logs` (bypassing automatic `>1h` sampling/rewriting), and full trace, PromQL, alert, cardinality, window-diff, and pipeline/function tools (zero stubs).

### Implemented tools

| Tool | Purpose |
|---|---|
| `o2_search_logs` | SQL search with `streamType` (`logs`/`traces`/`metrics`) and `rawSql` passthrough |
| `o2_batch_query` | Parallel SQL queries with per-query `streamType` |
| `o2_list_streams` | List streams with optional `streamType` filter |
| `o2_get_stream_schema` | Cached stream field schema with `streamType` support |
| `o2_get_trace_by_id` | Distributed trace waterfall (`reference_parent_span_id`, diagnostic tags with cookie/auth redaction, 0-span guard, optional `includeLogs`) |
| `o2_list_services` | Per-service span/trace counts, error counts/rates (`span_status` + `http_response_status_code`), p50/p95 latency, `env` filter |
| `o2_list_traces` | Trace summaries via `/traces/latest` (unfiltered) or `GROUP BY trace_id` SQL (service, operation, env, status, minDurationMs) |
| `o2_recent_errors` | Error traces (`span_status=ERROR`, HTTP `>=500`, optional `include4xx`) grouped by service/operation with sample `trace_id` and span denominator |
| `o2_top_operations` | Top operations per service ranked by count, p95 latency, or errors |
| `o2_promql_query` | Instant and range PromQL queries (`/api/{org}/prometheus/api/v1/query[_range]`) |
| `o2_list_alerts` | List configured v2 alerts (`/api/v2/{org}/alerts`) |
| `o2_get_alert` | Single v2 alert details by ID (`/api/v2/{org}/alerts/{id}`) |
| `o2_list_alert_history` | v2 alert firing history (`/api/v2/{org}/alerts/history`) with empty-triggers guard |
| `o2_stream_values` | Distinct field values and counts (`/{stream}/_values`) across logs/traces/metrics |
| `o2_compare_windows` | Post-deploy vs baseline trace diff flagging error-rate and p95 latency regressions |
| `o2_list_pipelines` | List OpenObserve pipelines (`/api/{org}/pipelines`) |
| `o2_list_functions` | List OpenObserve VRL functions (`/api/{org}/functions`) |

### Claude Code setup

```jsonc
{
  "mcpServers": {
    "openobserve": {
      "command": "npx",
      "args": ["-y", "github:kashik0i/openobserve-mcp", "--config", "/abs/path/to/config.json"]
    }
  }
}
```

See `config/example.json` for the multi-instance config format.

### Running tests

```bash
pnpm test
```

Uses Vitest + MSW for HTTP mocking. New tools have test coverage; upstream tools are unchanged and not re-tested by this fork.

### Fork maintenance

- Upstream: [adarshba/openobserve-mcp](https://github.com/adarshba/openobserve-mcp)
- Sync strategy: pull upstream changes periodically; resolve conflicts in `src/server.ts` (new imports + registrations) and `package.json` (devDependencies)
- Upstream PRs contributing the trace tools back are welcome.

### Personal fork compatibility (1.0.6)

This fork retains the existing `o2_` tool names and trace/service tools while incorporating upstream 1.0.6, including `o2_get_logs_around` and stream schema caching. Install with `pnpm install --frozen-lockfile` and build with `pnpm build`; the pnpm lock includes the fork test dependencies.
