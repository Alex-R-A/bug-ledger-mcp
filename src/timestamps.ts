import type { Db } from "./db.js";
import { LedgerError } from "./util.js";

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|([+-])(\d{2}):?(\d{2}))$/i;

// Compare instants without rewriting the original spelling retained in history.
// Date.parse alone accepts invalid calendar dates by rolling them into a later
// month, so validate every calendar/time/offset component before using it.
export function timestampMillis(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length < 20 || value.length > 29) return;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (month < 1 || month > 12) return;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : MONTH_DAYS[month - 1];
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
  if (day < 1 || day > days || hour >= 24 || minute >= 60 || second >= 60
    || (match[7] !== undefined && (Number(match[8]) >= 24 || Number(match[9]) >= 60))) return;
  // Most stored rows use this exact UTC spelling. Calendar validation above
  // still applies; years below 100 use Date.parse to avoid Date.UTC's 1900 bias.
  const instant = value.length === 24 && value[23] === "Z" && year >= 100
    ? Date.UTC(year, month - 1, day, hour, minute, second, Number(value.slice(20, 23)))
    : Date.parse(value);
  return Number.isFinite(instant) ? instant : undefined;
}

export const UNKNOWN_TIMESTAMP_SORT_KEY = Number.MIN_SAFE_INTEGER;
const timestampSortConnections = new WeakSet<Db>();
export const CREATED_AT_INSTANT = "ledger_timestamp_sort_key(created_at)";
export const CREATED_AT_FALLBACK = `CASE WHEN ${CREATED_AT_INSTANT} = ${UNKNOWN_TIMESTAMP_SORT_KEY} THEN created_at ELSE '' END`;

// Sort legacy records with unknown times at the old end. Retain their text
// order within that group, and use the record ID for tied valid instants.
export function timestampSortKey(value: unknown): number {
  return timestampMillis(value) ?? UNKNOWN_TIMESTAMP_SORT_KEY;
}

export function registerTimestampSortKey(db: Db): void {
  if (timestampSortConnections.has(db)) return;
  db.function("ledger_timestamp_sort_key", { deterministic: true }, timestampSortKey);
  timestampSortConnections.add(db);
}

export function storedTimestampMillis(value: unknown, field: string, identity: Record<string, unknown> = {}): number | null {
  // A missing legacy completion time is unknown, not an invented event time.
  if (value === null) return null;
  const instant = timestampMillis(value);
  if (instant === undefined) {
    throw new LedgerError(`Invalid stored timestamp in ${field}.`, {
      code: "INVALID_STORED_TIMESTAMP", field, retry: "manual_decision", extra: identity,
    });
  }
  return instant;
}
