import { unshadowedRowid, type Db } from "./db.js";
import { LedgerError, stringifyJsonValue } from "./util.js";

export const MAX_CURSOR_CHARS = 1_048_576;

// Preserve existing token bytes; bound continuation state before returning it.
export function encodeBoundedCursor(value: unknown, maxChars = MAX_CURSOR_CHARS): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > MAX_CURSOR_CHARS) {
    throw new LedgerError("The cursor size limit must be a positive safe integer.", {
      code: "INVALID_CURSOR_LIMIT", field: "cursor",
    });
  }
  let serialized: string | undefined;
  try { serialized = stringifyJsonValue(value, "cursor"); }
  catch {
    throw new LedgerError("The continuation state cannot be serialized without losing a value.", {
      code: "INVALID_CURSOR_STATE", field: "cursor", retry: "manual_decision",
    });
  }
  if (serialized === undefined) {
    throw new LedgerError("The continuation state cannot be serialized.", {
      code: "INVALID_CURSOR_STATE", field: "cursor", retry: "manual_decision",
    });
  }
  const encodedLength = Math.ceil(Buffer.byteLength(serialized, "utf8") * 4 / 3);
  if (encodedLength > maxChars) {
    throw new LedgerError("The continuation state exceeds the supported cursor size. Use more selective filters or a smaller selection.", {
      code: "CURSOR_TOO_LARGE", field: "cursor", retry: "manual_decision",
      extra: { max_cursor_chars: maxChars },
    });
  }
  return Buffer.from(serialized, "utf8").toString("base64url");
}

// Pin append-only note feeds by insertion order. Timestamps can tie or go
// backwards. Readers still verify the ordered membership below this boundary.
export function noteWindow(db: Db, table: "bug_notes" | "ledger_notes" | "project_notes",
  args: { snapshot?: boolean; cursor?: string }, filter: string, values: unknown[]) {
  if (args.snapshot !== undefined && typeof args.snapshot !== "boolean") {
    throw new LedgerError("snapshot must be a boolean.", { code: "INVALID_FILTER", field: "snapshot" });
  }
  if (!args.snapshot) return { filter, params: values, boundary: undefined, info: {}, wrap: (token: string | null) => token };
  const key = unshadowedRowid(db, table);
  if (!key) throw new LedgerError("Note snapshots require an accessible SQLite rowid. Omit snapshot and restart.", { code: "SNAPSHOT_UNAVAILABLE", field: "snapshot" });
  let boundary: string;
  if (args.cursor === undefined) {
    boundary = String(db.prepare("SELECT max(" + key + ") FROM " + table).safeIntegers().pluck().get() ?? 0);
  } else {
    try {
      if (args.cursor.length > MAX_CURSOR_CHARS) throw new Error();
      boundary = JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8")).boundary;
      if (boundary === undefined) throw new LedgerError("Restart without a cursor to enable snapshot.", { code: "CURSOR_MISMATCH", field: "cursor" });
      if (typeof boundary !== "string" || !/^-?[0-9]{1,19}$/.test(boundary) || String(BigInt.asIntN(64, BigInt(boundary))) !== boundary) throw new Error();
    } catch (error) {
      if (error instanceof LedgerError) throw error;
      throw new LedgerError("Invalid note snapshot cursor.", { code: "INVALID_CURSOR", field: "cursor" });
    }
  }
  const params = [...values, BigInt(boundary)];
  const new_notes = args.cursor === undefined ? 0 : db.prepare("SELECT count(*) FROM " + table + " WHERE " + filter + " AND " + key + ">?").pluck().get(...params) as number;
  return { filter: filter + " AND " + key + "<=?", params, boundary, info: { new_notes },
    wrap: (token: string | null) => token && encodeBoundedCursor({ ...JSON.parse(Buffer.from(token, "base64url").toString("utf8")), boundary }, table === "bug_notes" ? 512 : MAX_CURSOR_CHARS) };
}
