import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import type { Db } from "./db.js";
import { normalizeAttachmentMetadata } from "./attachment-metadata.js";
import { BUG_NOTE_ID_PATTERN, isCanonicalPublicBugId } from "./identity.js";
import { timestampMillis } from "./timestamps.js";
import { ATTACHMENT_LIMIT_BYTES, LedgerError, MAX_FIELD_CHARS, assertWellFormedText, formatBugId, nowIso, parseBugId, parseStoredJson } from "./util.js";

export type WriteOperation = "report_bug" | "append_bug_note" | "append_ledger_note" | "append_task_note" | "add_attachment" | "add_attachment_from_file"
  | "close_ledger" | "reopen_ledger" | "add_bug_reference" | "add_related_link" | "assign_files" | "mark_files_done" | "reset_files" | "add_list_item";

export interface WriteRequest {
  readonly ledger_id: string;
  readonly operation: WriteOperation;
  readonly request_id: string;
  readonly actor_id: string;
  readonly payload_hash: string;
}

const OPERATIONS: readonly WriteOperation[] = ["report_bug", "append_bug_note", "append_ledger_note", "append_task_note", "add_attachment", "add_attachment_from_file",
  "close_ledger", "reopen_ledger", "add_bug_reference", "add_related_link", "assign_files", "mark_files_done", "reset_files", "add_list_item"];
const REPORT_HINT_RECEIPT = "report_bug_hint_status";

function invalidJson(field: string, reason: string): never {
  throw new LedgerError(`${field} ${reason}.`, { code: "FIELD_NOT_SERIALIZABLE", field });
}

// Inspect descriptors rather than reading properties: retry bookkeeping must
// never run caller getters or toJSON methods. Explicit undefined object fields
// are the one intentional omission, matching optional SDK arguments.
function encodeJson(value: unknown, field: string, ancestors = new Set<object>(), canonical = true): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new LedgerError(`${field} must contain only finite numbers.`, { code: "INVALID_JSON_NUMBER", field });
    return JSON.stringify(value);
  }
  if (typeof value !== "object") invalidJson(field, "must contain only JSON values");
  if (isProxy(value)) invalidJson(field, "must not contain proxies");
  if (ancestors.has(value)) invalidJson(field, "must not contain cycles");
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!array && prototype !== Object.prototype && prototype !== null) invalidJson(field, "must contain only plain JSON objects");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length) invalidJson(field, "must not contain symbol keys");
  ancestors.add(value);
  try {
    if (array) {
      const keys = Object.keys(descriptors).filter(key => key !== "length");
      if (keys.length !== value.length) invalidJson(field, "must not contain sparse arrays or extra array properties");
      const encoded: string[] = [];
      for (let index = 0; index < value.length; index++) {
        const descriptor = descriptors[index];
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalidJson(field, "must not contain sparse arrays or accessors");
        encoded.push(encodeJson(descriptor.value, field, ancestors, canonical));
      }
      return `[${encoded.join(",")}]`;
    }
    const keys = Object.keys(descriptors);
    if (canonical) keys.sort();
    const encoded: string[] = [];
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !("value" in descriptor)) invalidJson(field, "must not contain hidden properties or accessors");
      if (descriptor.value === undefined) continue;
      encoded.push(`${JSON.stringify(key)}:${encodeJson(descriptor.value, field, ancestors, canonical)}`);
    }
    return `{${encoded.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function serializedJson(value: unknown, field: string, canonical: boolean): string {
  try { return encodeJson(value, field, new Set(), canonical); }
  catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(`${field} cannot be serialized without changing its value.`, { code: "FIELD_NOT_SERIALIZABLE", field });
  }
}

/** Hash caller intent only. Do not pass captured source or automatic context. */
export function writeRequestFingerprint(payload: unknown): string {
  return createHash("sha256").update(serializedJson(payload, "request_payload", true)).digest("hex");
}

function requestText(value: unknown, field: string, maximum = MAX_FIELD_CHARS): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new LedgerError(`${field} must be nonblank text of at most ${maximum} characters.`, { code: "INVALID_TEXT", field });
  }
  assertWellFormedText(value, field);
}

/** Prepare before database reads or file capture; absent keys retain old writes. */
export function prepareWriteRequest(args: {
  ledger_id: string; operation: WriteOperation; actor_id: string; request_id?: string; payload: unknown;
}): WriteRequest | undefined {
  if (args.request_id === undefined) return undefined;
  requestText(args.request_id, "request_id", 128);
  requestText(args.ledger_id, "ledger_id");
  requestText(args.actor_id, "actor_id");
  if (!OPERATIONS.includes(args.operation)) throw new LedgerError("Unsupported receipt operation.", { code: "INVALID_OPERATION", field: "operation" });
  return Object.freeze({ ledger_id: args.ledger_id, operation: args.operation, request_id: args.request_id,
    actor_id: args.actor_id, payload_hash: writeRequestFingerprint({ actor_id: args.actor_id, payload: args.payload }) });
}

function identity(request: WriteRequest): Record<string, unknown> {
  return { ledger_id: request.ledger_id, operation: request.operation, request_id: request.request_id };
}

function storedFault(request: WriteRequest, field: string): never {
  throw new LedgerError("Invalid stored write receipt.", { code: "INVALID_STORED_DATA", field,
    retry: "manual_decision", extra: identity(request) });
}

function storedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim().length > 0 && !/[\uD800-\uDFFF]/u.test(value);
}

// Receipt results are historical output, so validate their stored shape without
// looking up current subjects, references, ledger status, or file contents.
function validateResult(request: WriteRequest, result: Record<string, unknown>): void {
  const fail = (field: string): never => storedFault(request, `result_json.${field}`);
  const returnedText = (value: unknown, field: string): void => {
    if (typeof value !== "string" || /[\uD800-\uDFFF]/u.test(value)) fail(field);
  };
  const text = (value: unknown, field: string): void => {
    returnedText(value, field);
    if (!(value as string).trim()) fail(field);
  };
  const integer = (value: unknown, field: string, minimum = 0): void => {
    if (!Number.isSafeInteger(value) || (value as number) < minimum) fail(field);
  };
  const record = (value: unknown, field: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(field);
    return value as Record<string, unknown>;
  };
  const bug = (value: unknown, field: string): void => {
    text(value, field);
    try { if (isCanonicalPublicBugId(value as string) || formatBugId(parseBugId(value as string)) === value) return; }
    catch { /* Report only the receipt field, never the stored body. */ }
    fail(field);
  };
  const timestamp = (value: unknown, field: string): void => { if (timestampMillis(value) === undefined) fail(field); };
  const ledger = (): void => { if (result.ledger_id !== request.ledger_id) fail("ledger_id"); };
  if (request.operation === "append_bug_note") {
    bug(result.bug_id, "bug_id");
    if (result.noted !== true) fail("noted");
    if (result.ledger_id !== undefined) ledger();
    if (result.note_id !== undefined && (typeof result.note_id !== "string" || !BUG_NOTE_ID_PATTERN.test(result.note_id))) fail("note_id");
    return;
  }
  if (request.operation === "add_bug_reference") {
    text(result.reference_id, "reference_id");
    for (const side of ["source", "target"] as const) {
      const endpoint = record(result[side], side);
      text(endpoint.ledger_id, `${side}.ledger_id`);
      bug(endpoint.bug_id, `${side}.bug_id`);
      returnedText(endpoint.title, `${side}.title`);
    }
    text(result.actor_id, "actor_id");
    timestamp(result.created_at, "created_at");
    if (typeof result.created !== "boolean") fail("created");
    return;
  }
  if (request.operation === "add_related_link") {
    text(result.link_id, "link_id");
    if (result.relation !== "related") fail("relation");
    for (const side of ["left", "right"] as const) {
      const endpoint = record(result[side], side);
      if (endpoint.kind !== "bug" && endpoint.kind !== "item") fail(`${side}.kind`);
      text(endpoint.ledger_id, `${side}.ledger_id`);
      returnedText(endpoint.record_id, `${side}.record_id`);
      if (endpoint.title !== null) returnedText(endpoint.title, `${side}.title`);
      if (typeof endpoint.available !== "boolean") fail(`${side}.available`);
    }
    text(result.actor_id, "actor_id");
    timestamp(result.created_at, "created_at");
    if (typeof result.created !== "boolean") fail("created");
    return;
  }
  if (request.operation === "add_list_item") {
    text(result.item_id, "item_id");
    if (result.child_list_id !== null) text(result.child_list_id, "child_list_id");
    return;
  }
  if (request.operation === "mark_files_done" || request.operation === "assign_files") {
    const counts = request.operation === "assign_files" ? ["changed", "unchanged", "already_done"] : ["marked_done", "already_done", "remaining"];
    for (const field of counts) integer(result[field], field);
    if (!Array.isArray(result.not_tracked) || result.not_tracked.some(value => typeof value !== "string")) fail("not_tracked");
    return;
  }
  if (request.operation === "reset_files") {
    integer(result.reset, "reset");
    integer(result.remaining, "remaining");
    return;
  }
  ledger();
  if (request.operation === "append_task_note") {
    returnedText(result.item_id, "item_id");
    text(result.note_id, "note_id");
    timestamp(result.created_at, "created_at");
    return;
  }
  if (request.operation === "close_ledger" || request.operation === "reopen_ledger") {
    if (result.status !== (request.operation === "close_ledger" ? "closed" : "open")) fail("status");
    if (result.note !== undefined) returnedText(result.note, "note");
    return;
  }
  if (request.operation === "append_ledger_note") {
    for (const field of ["note_id", "actor_id", "text"] as const) text(result[field], field);
    if (result.actor_id !== request.actor_id) fail("actor_id");
    timestamp(result.created_at, "created_at");
    return;
  }
  if (request.operation === "add_attachment" || request.operation === "add_attachment_from_file") {
    for (const field of ["attachment_id", "name", "created_by"] as const) text(result[field], field);
    if (result.created_by !== request.actor_id) fail("created_by");
    if (!["ledger", "bug", "item"].includes(result.subject_kind as string)) fail("subject_kind");
    if (result.subject_kind === "item") returnedText(result.subject_id, "subject_id");
    else text(result.subject_id, "subject_id");
    if (result.subject_kind === "ledger" && result.subject_id !== result.ledger_id) fail("subject_id");
    if (result.subject_kind === "bug") bug(result.subject_id, "subject_id");
    integer(result.char_length, "char_length"); integer(result.byte_length, "byte_length");
    if ((result.char_length as number) > (result.byte_length as number) || (result.byte_length as number) > ATTACHMENT_LIMIT_BYTES
      || (result.char_length === 0 && result.byte_length !== 0)) fail("byte_length");
    if (typeof result.hash !== "string" || !/^[a-f0-9]{64}$/.test(result.hash)) fail("hash");
    timestamp(result.created_at, "created_at");
    if (result.metadata !== undefined) {
      try { normalizeAttachmentMetadata(result.metadata); }
      catch { fail("metadata"); }
    }
    return;
  }
  bug(result.bug_id, "bug_id");
  if (result.revision !== 1) fail("revision");
  if (!["pending", "confirmed", "partial", "refuted"].includes(result.status as string)) fail("status");
  if (result.self_verified !== (result.status !== "pending")) fail("self_verified");
  if (!Array.isArray(result.locations) || result.locations.length === 0) fail("locations");
  for (const [index, value] of (result.locations as unknown[]).entries()) {
    const field = `locations[${index}]`, location = record(value, field);
    returnedText(location.path, `${field}.path`);
    integer(location.start_line, `${field}.start_line`, 1); integer(location.end_line, `${field}.end_line`, 1);
    if ((location.end_line as number) < (location.start_line as number)) fail(`${field}.end_line`);
    if (location.primary !== (index === 0)) fail(`${field}.primary`);
    if (typeof location.truncated !== "boolean") fail(`${field}.truncated`);
  }
  if (!Array.isArray(result.existing_bugs_on_same_file) || result.existing_bugs_on_same_file.length > 10) fail("existing_bugs_on_same_file");
  integer(result.existing_bugs_on_same_file_total, "existing_bugs_on_same_file_total");
  if ((result.existing_bugs_on_same_file_total as number) < (result.existing_bugs_on_same_file as unknown[]).length) fail("existing_bugs_on_same_file_total");
  for (const [index, value] of (result.existing_bugs_on_same_file as unknown[]).entries()) {
    const field = `existing_bugs_on_same_file[${index}]`, hint = record(value, field);
    bug(hint.bug_id, `${field}.bug_id`); returnedText(hint.title, `${field}.title`);
    if (!["pending", "confirmed", "partial", "refuted"].includes(hint.verdict as string)) fail(`${field}.verdict`);
    if (!["open", "fixed", "already_fixed", "wont_fix"].includes(hint.resolution as string)) fail(`${field}.resolution`);
    if (hint.canonical_bug_ref !== undefined) {
      const reference = record(hint.canonical_bug_ref, `${field}.canonical_bug_ref`);
      text(reference.ledger_id, `${field}.canonical_bug_ref.ledger_id`);
      bug(reference.bug_id, `${field}.canonical_bug_ref.bug_id`);
    }
    if (hint.actionable !== undefined && (hint.actionable !== false || hint.canonical_bug_ref === undefined)) fail(`${field}.actionable`);
  }
}

function restoreReportHintStatus(db: Db, request: WriteRequest, result: Record<string, unknown>, createdAt: string): void {
  const saved = db.prepare(`SELECT actor_id,payload_hash,result_json,created_at FROM operation_receipts
    WHERE ledger_id=? AND operation=? AND request_id=?`).get(request.ledger_id, REPORT_HINT_RECEIPT, request.request_id) as
    { actor_id: string; payload_hash: string; result_json: unknown; created_at: string } | undefined;
  if (!saved) return;
  const field = "result_json.existing_bugs_on_same_file";
  if (saved.actor_id !== request.actor_id || saved.payload_hash !== request.payload_hash || saved.created_at !== createdAt
    || typeof saved.result_json !== "string") storedFault(request, field);
  const statuses = parseStoredJson(saved.result_json, field, identity(request));
  const hints = result.existing_bugs_on_same_file;
  if (!Array.isArray(hints) || !Array.isArray(statuses) || statuses.length !== hints.length) storedFault(request, field);
  result.existing_bugs_on_same_file = hints.map((hint, index) => {
    const status = statuses[index];
    if (!hint || typeof hint !== "object" || Array.isArray(hint) || !status || typeof status !== "object"
      || Array.isArray(status) || typeof hint.bug_id !== "string" || status.bug_id !== hint.bug_id) storedFault(request, `${field}[${index}]`);
    const { actionable, canonical_bug_ref } = status;
    return { ...hint, ...(actionable === undefined ? {} : { actionable }), ...(canonical_bug_ref === undefined ? {} : { canonical_bug_ref }) };
  });
}

/** Receipt lookup deliberately does not resolve subjects or check ledger status. */
export function lookupWriteReceipt<Result extends object>(db: Db, request: WriteRequest | undefined): Result | undefined {
  if (!request) return undefined;
  const row = db.prepare(`SELECT ledger_id,operation,request_id,actor_id,payload_hash,result_json,created_at
    FROM operation_receipts WHERE ledger_id=? AND operation=? AND request_id=?`)
    .get(request.ledger_id, request.operation, request.request_id) as Record<string, unknown> | undefined;
  if (!row) {
    // SQLite length(trim(text)) stops at the first NUL and trim removes ASCII
    // spaces. An existing historical receipt must remain recoverable first.
    if (/^ *\0/.test(request.request_id)) {
      throw new LedgerError("request_id must contain a non-space character before any NUL.", { code: "INVALID_TEXT", field: "request_id" });
    }
    return undefined;
  }
  if (!storedText(row.ledger_id, MAX_FIELD_CHARS) || row.ledger_id !== request.ledger_id) storedFault(request, "ledger_id");
  if (!storedText(row.operation, 128) || row.operation !== request.operation) storedFault(request, "operation");
  if (!storedText(row.request_id, 128) || row.request_id !== request.request_id) storedFault(request, "request_id");
  if (!storedText(row.actor_id, MAX_FIELD_CHARS)) storedFault(request, "actor_id");
  if (typeof row.payload_hash !== "string" || !/^[a-f0-9]{64}$/.test(row.payload_hash)) storedFault(request, "payload_hash");
  if (timestampMillis(row.created_at) === undefined) storedFault(request, "created_at");
  if (row.actor_id !== request.actor_id || row.payload_hash !== request.payload_hash) {
    throw new LedgerError("request_id was already used with different arguments or actor. Reuse the original request for retries; use a new ID for new work.", {
      code: "REQUEST_ID_CONFLICT", field: "request_id", extra: identity(request),
    });
  }
  if (typeof row.result_json !== "string") storedFault(request, "result_json");
  const result = parseStoredJson(row.result_json, "result_json", identity(request));
  if (!result || typeof result !== "object" || Array.isArray(result)) storedFault(request, "result_json");
  if (request.operation === "report_bug") restoreReportHintStatus(db, request, result as Record<string, unknown>, row.created_at as string);
  validateResult(request, result as Record<string, unknown>);
  return result as Result;
}

/**
 * Only trusted internal mutation callbacks belong here. Capture files before
 * calling this function. A competing capture may finish first; this recheck
 * returns its saved result without invoking the mutation callback.
 */
export function executeWriteWithReceipt<Result extends object>(db: Db, request: WriteRequest | undefined, mutation: () => Result): Result {
  if (!request) return mutation();
  return db.transaction(() => {
    const existing = lookupWriteReceipt<Result>(db, request);
    if (existing !== undefined) return existing;
    const result = mutation();
    if (!result || typeof result !== "object" || Array.isArray(result)) invalidJson("result_json", "must be an object");
    let encoded = serializedJson(result, "result_json", false);
    const stored = parseStoredJson(encoded, "result_json", identity(request)) as Record<string, unknown>;
    validateResult(request, stored);
    const insert = db.prepare(`INSERT INTO operation_receipts(ledger_id,operation,request_id,actor_id,payload_hash,result_json,created_at)
      VALUES(?,?,?,?,?,?,?)`), at = nowIso();
    if (request.operation === "report_bug") {
      const hints = stored.existing_bugs_on_same_file as Record<string, unknown>[];
      const statuses = hints.map(({ bug_id, actionable, canonical_bug_ref }) => ({ bug_id, actionable, canonical_bug_ref }));
      if (statuses.some(status => status.actionable !== undefined || status.canonical_bug_ref !== undefined)) {
        // Older MCP servers strictly validate the saved report reply. Save the
        // new fields alongside it so either server can replay this same write.
        const legacyHints = hints.map(({ actionable: _actionable, canonical_bug_ref: _canonical, ...hint }) => hint);
        encoded = JSON.stringify({ ...stored, existing_bugs_on_same_file: legacyHints });
        insert.run(request.ledger_id, REPORT_HINT_RECEIPT, request.request_id, request.actor_id, request.payload_hash, JSON.stringify(statuses), at);
      }
    }
    insert.run(request.ledger_id, request.operation, request.request_id, request.actor_id, request.payload_hash, encoded, at);
    return result;
  }).immediate();
}
