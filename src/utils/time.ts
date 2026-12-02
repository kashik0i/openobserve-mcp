/**
 * Parse a time value string into a Unix timestamp in milliseconds.
 * @param value - A numeric string (interpreted as milliseconds) or an ISO 8601 date string.
 * @returns Unix timestamp in milliseconds.
 */
export function parseTime(value: string): number {
  const trimmed = value.trim();
  const num = Number(trimmed);
  if (trimmed !== "" && !Number.isNaN(num)) return num;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid timestamp: "${value}"`);
  }
  return parsed;
}

/**
 * Parse an optional time value string, returning `fallbackMs` when omitted.
 */
export function parseOptionalTime(value: string | undefined, fallbackMs: number): number {
  if (value === undefined || value.trim() === "") return fallbackMs;
  return parseTime(value);
}

/**
 * Normalize an OpenObserve span/event timestamp (ns, µs, or ms) into Unix milliseconds.
 */
export function toUnixMs(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp === 0) return 0;
  if (timestamp > 1e16) return Math.round(timestamp / 1_000_000); // nanoseconds
  if (timestamp > 1e13) return Math.round(timestamp / 1_000); // microseconds
  return Math.round(timestamp);
}

/**
 * Convert an ISO 8601 string, Unix ms, or Unix seconds value into Unix seconds for PromQL APIs.
 */
export function toUnixSeconds(value: string | number): number {
  if (typeof value === "number") {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const trimmed = value.trim();
  const num = Number(trimmed);
  if (trimmed !== "" && !Number.isNaN(num)) {
    return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid PromQL timestamp: "${value}"`);
  }
  return Math.floor(parsed / 1000);
}
