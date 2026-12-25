import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import { makeCompactPageSizer } from "./compact-reads.js";
import { encodeBoundedCursor } from "./cursors.js";
import { timestampMillis } from "./timestamps.js";
import { assertWellFormedText, LedgerError, nowIso, parseEnum, parseStoredJson } from "./util.js";
import { writeRequestFingerprint } from "./write-receipts.js";
import { registerTextContains } from "./text-search.js";
import { appendRecordNote, hasRecordNotes, matchingNoteColumn, noteSince, requireNoteCount, NOTE_CHARS, recordNoteCount, recordNotes, type NoteInput, type NotePageArgs } from "./record-notes.js";

export const MCP_FEEDBACK_KINDS = ["bug", "feature"] as const;
export const MCP_FEEDBACK_STATUSES = ["new", "needs_info", "accepted", "deferred", "resolved", "declined"] as const;
export const MCP_FEEDBACK_MAX_BYTES = 16_384;
export const MCP_FEEDBACK_MAX_RESULT_BYTES = 1_048_576;
export type McpFeedbackKind = typeof MCP_FEEDBACK_KINDS[number];
export type McpFeedbackStatus = typeof MCP_FEEDBACK_STATUSES[number];
export type FeedbackRecordRef =
  | { kind: "ledger"; ledger_id: string }
  | { kind: "bug"; ledger_id: string; bug_id: string }
  | { kind: "item"; ledger_id: string; item_id: string };
export interface FeedbackContext { record_refs?: FeedbackRecordRef[] }
export interface FeedbackServerContext { version: string; schema: number; commit?: string | null; built_at?: string | null }
export interface ReportMcpFeedbackArgs {
  request_id: string; actor_id: string; model: string; kind: McpFeedbackKind; title: string; description: string;
  tool_name?: string; observed?: string; expected?: string; reproduction_steps?: string[]; context?: FeedbackContext;
}
export interface ListMcpFeedbackArgs {
  kind?: McpFeedbackKind; status?: McpFeedbackStatus; model?: string; tool_name?: string; query?: string;
  note_query?: string; noted_since?: string; limit?: number; cursor?: string; max_bytes?: number;
}
export interface GetMcpFeedbackArgs extends NotePageArgs { feedback_id: string; history_limit?: number; history_cursor?: string }
export interface TriageMcpFeedbackArgs {
  feedback_id: string; status: McpFeedbackStatus; reason: string; expected_revision: number; expected_note_count?: number; actor_id: string; model: string;
}
export interface McpFeedbackMetadata {
  note_count?: number;
  matching_note_id?: string;
  feedback_id: string; actor_id: string; model: string; kind: McpFeedbackKind; title: string; tool_name: string | null;
  status: McpFeedbackStatus; revision: number; server_context: FeedbackServerContext; created_at: string; updated_at: string;
}
export interface McpFeedbackAcknowledgement {
  feedback_id: string; kind: McpFeedbackKind; status: "new"; revision: 1; created_at: string; server_context: FeedbackServerContext;
}
export interface McpFeedbackHistoryEvent {
  event_id: string; at: string; actor_id: string; model: string; old_status: McpFeedbackStatus; new_status: McpFeedbackStatus;
  reason: string; revision_after: number;
}
export type McpFeedbackListEntry = McpFeedbackMetadata | { feedback_id: string; truncated: true };
export interface McpFeedbackPage {
  feedback: McpFeedbackListEntry[]; next_cursor: string | null; budget_scope: "result_data"; max_bytes: number;
}
export interface McpFeedbackDetail extends McpFeedbackMetadata {
  notes?: { note_id: string; actor_id: string; model?: string; created_at: string; text: string }[];
  next_before_note_id?: string | null;
  request_id: string; description: string; observed: string | null; expected: string | null;
  reproduction_steps: string[] | null; context: FeedbackContext | null;
  history: { events: McpFeedbackHistoryEvent[]; next_cursor: string | null; through_revision: number };
}

type Row = Record<string, unknown>;
const METADATA_COLUMNS = "id,actor_id,model,kind,title,tool_name,status,revision,server_version,server_schema,server_commit,server_built_at,created_at,updated_at";
const REPORT_KEYS = ["request_id", "actor_id", "model", "kind", "title", "description", "tool_name", "observed", "expected", "reproduction_steps", "context"];

function fail(message: string, code: string, field: string, extra?: Record<string, unknown>): never {
  throw new LedgerError(message, { code, field, extra });
}
function text(value: unknown, field: string, maximum = 128, allowBlank = false): string {
  if (typeof value !== "string" || (!allowBlank && !value.trim()) || value.length > maximum) {
    fail(`${field} must be ${allowBlank ? "" : "nonblank "}text of at most ${maximum} characters.`, "INVALID_TEXT", field);
  }
  assertWellFormedText(value, field);
  return value;
}
function object(value: unknown, field: string, keys: readonly string[]): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(`${field} must be an object.`, "INVALID_FIELD", field);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(`Unknown ${field} field.`, "INVALID_FIELD", `${field}.${key}`);
  }
  return value as Row;
}
function enumeration<T extends string>(value: unknown, values: readonly T[], field: string, normalizeInput = false): T {
  if (normalizeInput && typeof value === "string") return parseEnum(value, values, field) as T;
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw new LedgerError(`Invalid ${field}.`, { code: "INVALID_ENUM", field, allowed: [...values] });
  }
  return value as T;
}
function integer(value: unknown, field: string, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    fail(`${field} must be a safe integer between ${minimum} and ${maximum}.`, "INVALID_INTEGER", field);
  }
  return value as number;
}
function safeInput(value: unknown): void {
  // This rejects accessors, proxies, nonfinite numbers and non-JSON inputs
  // without running caller code before the type-specific validators read it.
  writeRequestFingerprint(value);
}
function context(value: unknown, normalizeInput = true): FeedbackContext {
  const input = object(value, "context", ["record_refs"]), result: FeedbackContext = {};
  if (input.record_refs !== undefined) {
    if (!Array.isArray(input.record_refs) || input.record_refs.length > 16) {
      fail("context.record_refs must contain at most 16 qualified references.", "INVALID_FIELD", "context.record_refs");
    }
    result.record_refs = input.record_refs.map((value, index) => {
      const field = `context.record_refs[${index}]`;
      const ref = object(value, field, ["kind", "ledger_id", "bug_id", "item_id"]);
      const ledger_id = text(ref.ledger_id, `${field}.ledger_id`, 256);
      const kind = enumeration(ref.kind, ["ledger", "bug", "item"] as const, `${field}.kind`, normalizeInput);
      if (kind === "ledger") {
        object(value, field, ["kind", "ledger_id"]);
        return { kind, ledger_id };
      }
      if (kind === "bug") {
        object(value, field, ["kind", "ledger_id", "bug_id"]);
        return { kind, ledger_id, bug_id: text(ref.bug_id, `${field}.bug_id`, 256) };
      }
      object(value, field, ["kind", "ledger_id", "item_id"]);
      return { kind, ledger_id, item_id: text(ref.item_id, `${field}.item_id`, 256, true) };
    });
  }
  return result;
}
function normalizeReport(args: unknown, normalizeInput = true): ReportMcpFeedbackArgs {
  safeInput(args);
  const input = object(args, "feedback", REPORT_KEYS);
  const result: ReportMcpFeedbackArgs = {
    request_id: text(input.request_id, "request_id"), actor_id: text(input.actor_id, "actor_id"), model: text(input.model, "model"),
    kind: enumeration(input.kind, MCP_FEEDBACK_KINDS, "kind", normalizeInput), title: text(input.title, "title", 256),
    description: text(input.description, "description", MCP_FEEDBACK_MAX_BYTES),
  };
  for (const field of ["tool_name", "observed", "expected"] as const) {
    if (input[field] !== undefined) result[field] = text(input[field], field, field === "tool_name" ? 128 : MCP_FEEDBACK_MAX_BYTES);
  }
  if (input.reproduction_steps !== undefined) {
    if (!Array.isArray(input.reproduction_steps) || input.reproduction_steps.length > 32) {
      fail("reproduction_steps must contain at most 32 steps.", "INVALID_FIELD", "reproduction_steps");
    }
    result.reproduction_steps = input.reproduction_steps.map((value, index) => text(value, `reproduction_steps[${index}]`, 2048));
  }
  if (input.context !== undefined) result.context = context(input.context, normalizeInput);
  if (bytes(result) > MCP_FEEDBACK_MAX_BYTES) {
    fail(`The normalized report must not exceed ${MCP_FEEDBACK_MAX_BYTES} UTF-8 bytes.`, "FEEDBACK_TOO_LARGE", "feedback");
  }
  return result;
}
function serverContext(value: FeedbackServerContext): FeedbackServerContext {
  safeInput(value);
  const input = object(value, "server_context", ["version", "schema", "commit", "built_at"]);
  const result: FeedbackServerContext = { version: text(input.version, "server_context.version"), schema: integer(input.schema, "server_context.schema") };
  result.commit = input.commit === undefined || input.commit === null ? null : text(input.commit, "server_context.commit");
  result.built_at = input.built_at === undefined || input.built_at === null ? null : text(input.built_at, "server_context.built_at", 29);
  if (result.built_at !== null && timestampMillis(result.built_at) === undefined) {
    fail("server_context.built_at must be an ISO timestamp.", "INVALID_FIELD", "server_context.built_at");
  }
  return result;
}
function bytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
function storedFault(field: string, feedbackId?: unknown): never {
  throw new LedgerError("Invalid stored MCP feedback data.", { code: "INVALID_STORED_DATA", field, retry: "manual_decision",
    ...(typeof feedbackId === "string" && feedbackId.length <= 128 ? { extra: { feedback_id: feedbackId } } : {}) });
}
function stored<T>(row: Row, callback: () => T): T {
  try { return callback(); }
  catch (error) {
    if (error instanceof LedgerError) storedFault(error.field ?? "feedback", row.id);
    throw error;
  }
}
function metadata(row: Row): McpFeedbackMetadata {
  return stored(row, () => {
    const created_at = text(row.created_at, "created_at", 29), updated_at = text(row.updated_at, "updated_at", 29);
    if (timestampMillis(created_at) === undefined) storedFault("created_at", row.id);
    if (timestampMillis(updated_at) === undefined) storedFault("updated_at", row.id);
    return { feedback_id: text(row.id, "feedback_id"), actor_id: text(row.actor_id, "actor_id"), model: text(row.model, "model"),
      ...(row.note_count ? { note_count: integer(row.note_count, "note_count") } : {}),
      ...(row.matching_note_id !== undefined && { matching_note_id: text(row.matching_note_id, "matching_note_id") }),
      kind: enumeration(row.kind, MCP_FEEDBACK_KINDS, "kind"), title: text(row.title, "title", 256),
      tool_name: row.tool_name === null ? null : text(row.tool_name, "tool_name"),
      status: enumeration(row.status, MCP_FEEDBACK_STATUSES, "status"), revision: integer(row.revision, "revision"), created_at, updated_at,
      server_context: serverContext({ version: row.server_version as string, schema: row.server_schema as number,
        commit: row.server_commit as string | null, built_at: row.server_built_at as string | null }) };
  });
}
function acknowledgement(row: Row): McpFeedbackAcknowledgement {
  return stored(row, () => {
    const createdAt = text(row.created_at, "created_at", 29);
    if (timestampMillis(createdAt) === undefined) storedFault("created_at", row.id);
    return { feedback_id: text(row.id, "feedback_id"), kind: enumeration(row.kind, MCP_FEEDBACK_KINDS, "kind"), status: "new", revision: 1,
      created_at: createdAt, server_context: serverContext({ version: row.server_version as string, schema: row.server_schema as number,
        commit: row.server_commit as string | null, built_at: row.server_built_at as string | null }) };
  });
}
function existingReport(db: Db, intent: ReportMcpFeedbackArgs, payloadHash: string): McpFeedbackAcknowledgement | undefined {
  const row = db.prepare(`SELECT id,kind,created_at,server_version,server_schema,server_commit,server_built_at,payload_hash
    FROM mcp_feedback WHERE actor_id=? AND request_id=?`)
    .get(intent.actor_id, intent.request_id) as Row | undefined;
  if (!row) return undefined;
  if (typeof row.payload_hash !== "string" || !/^[a-f0-9]{64}$/.test(row.payload_hash)) storedFault("payload_hash", row.id);
  if (row.payload_hash !== payloadHash) {
    fail("request_id was already used with different feedback. Retry the original arguments or use a new request_id.",
      "REQUEST_ID_CONFLICT", "request_id");
  }
  return acknowledgement(row);
}

/** Actor/model and observations are caller declarations, not authenticated or confirmed findings. */
export function reportMcpFeedback(db: Db, args: ReportMcpFeedbackArgs, getServerContext: () => FeedbackServerContext): McpFeedbackAcknowledgement {
  const intent = normalizeReport(args), payloadHash = writeRequestFingerprint(intent);
  const replay = existingReport(db, intent, payloadHash);
  if (replay) return replay;
  return db.transaction(() => {
    const concurrent = existingReport(db, intent, payloadHash);
    if (concurrent) return concurrent;
    const maximum = db.prepare("SELECT rowid FROM mcp_feedback ORDER BY rowid DESC LIMIT 1").safeIntegers(true).pluck().get() as bigint | undefined;
    if (maximum === 9223372036854775807n) {
      throw new LedgerError("The feedback inbox has exhausted its ordering sequence. Inspect it before accepting new reports.", {
        code: "FEEDBACK_SEQUENCE_EXHAUSTED", retry: "manual_decision",
      });
    }
    const provenance = serverContext(getServerContext()), id = `F-${randomUUID()}`, at = nowIso();
    db.prepare(`INSERT INTO mcp_feedback(id,request_id,actor_id,model,kind,title,description,tool_name,observed,expected,
      steps_json,context_json,status,revision,server_version,server_schema,server_commit,server_built_at,created_at,updated_at,payload_hash)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'new',1,?,?,?,?,?,?,?)`).run(id, intent.request_id, intent.actor_id, intent.model, intent.kind,
      intent.title, intent.description, intent.tool_name ?? null, intent.observed ?? null, intent.expected ?? null,
      intent.reproduction_steps === undefined ? null : JSON.stringify(intent.reproduction_steps),
      intent.context === undefined ? null : JSON.stringify(intent.context), provenance.version, provenance.schema, provenance.commit,
      provenance.built_at, at, at, payloadHash);
    return { feedback_id: id, kind: intent.kind, status: "new" as const, revision: 1 as const, created_at: at, server_context: provenance };
  }).immediate();
}

interface Cursor { version: 1; scope: string; after: number; ceiling: number; fingerprint?: string }
interface RowCursor { version: 1; scope: string; after: bigint; ceiling: bigint; fingerprint?: string }
function readCursor(value: unknown, scope: string, field: string): Cursor | undefined;
function readCursor(value: unknown, scope: string, field: string, rowIds: true): RowCursor | undefined;
function readCursor(value: unknown, scope: string, field: string, rowIds = false): Cursor | RowCursor | undefined {
  if (value === undefined) return undefined;
  try {
    if (typeof value !== "string" || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const input = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!input || input.version !== 1 || typeof input.scope !== "string"
      || (input.fingerprint !== undefined && (typeof input.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(input.fingerprint)))) throw new Error();
    const position = (value: unknown): number | bigint => {
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return rowIds ? BigInt(value) : value;
      if (rowIds && typeof value === "string" && /^(0|-?[1-9]\d{0,18})$/.test(value)) {
        const result = BigInt(value);
        if (result >= -9223372036854775808n && result <= 9223372036854775807n) return result;
      }
      throw new Error();
    };
    const after = position(input.after), ceiling = position(input.ceiling);
    if (after > ceiling) throw new Error();
    if (input.scope !== scope) fail("The cursor belongs to different feedback filters.", "CURSOR_MISMATCH", field);
    return { version: 1, scope, after, ceiling, ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }) } as Cursor | RowCursor;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    return fail("Invalid feedback continuation cursor.", "INVALID_CURSOR", field);
  }
}
function nextCursor(scope: string, after: number | bigint, ceiling: number | bigint, fingerprint?: string): string {
  return encodeBoundedCursor({ version: 1, scope, after: typeof after === "bigint" ? after.toString() : after,
    ceiling: typeof ceiling === "bigint" ? ceiling.toString() : ceiling, ...(fingerprint === undefined ? {} : { fingerprint }) }, 2048);
}
function resultBudget(value: unknown): number {
  if (value === undefined) return MCP_FEEDBACK_MAX_BYTES;
  return integer(value, "max_bytes", 1, MCP_FEEDBACK_MAX_RESULT_BYTES);
}
function tooSmall(): never { return fail("max_bytes is too small to return even one record. Increase max_bytes.", "BUDGET_TOO_SMALL", "max_bytes"); }

/** List summaries never select or parse report bodies, steps, context, or history. */
export function listMcpFeedback(db: Db, args: ListMcpFeedbackArgs = {}): McpFeedbackPage {
  safeInput(args);
  const input = object(args, "filters", ["kind", "status", "model", "tool_name", "query", "note_query", "noted_since", "limit", "cursor", "max_bytes"]);
  const filters: Record<string, string> = {};
  if (input.kind !== undefined) filters.kind = enumeration(input.kind, MCP_FEEDBACK_KINDS, "kind", true);
  if (input.status !== undefined) filters.status = enumeration(input.status, MCP_FEEDBACK_STATUSES, "status", true);
  for (const field of ["model", "tool_name", "query", "note_query"] as const) {
    if (input[field] !== undefined) filters[field] = text(input[field], field, field === "query" || field === "note_query" ? 256 : 128);
  }
  const limit = integer(input.limit === undefined ? 50 : input.limit, "limit", 1, 100), maxBytes = resultBudget(input.max_bytes);
  if (input.noted_since !== undefined) filters.noted_since = noteSince(input.noted_since)!;
  if (filters.query !== undefined || filters.note_query !== undefined) registerTextContains(db);
  const scope = writeRequestFingerprint({ tool: "list_mcp_feedback", filters }), continuation = readCursor(input.cursor, scope, "cursor", true);
  return db.transaction(() => {
    const ceiling = continuation?.ceiling ?? BigInt(db.prepare("SELECT CAST(COALESCE(MAX(rowid),0) AS TEXT) FROM mcp_feedback").pluck().get() as string);
    const conditions = ["rowid<=?"], parameters: (string | number | bigint)[] = [ceiling];
    for (const field of ["kind", "status", "model", "tool_name"] as const) {
      if (filters[field] !== undefined) { conditions.push(`${field}=?`); parameters.push(filters[field]); }
    }
    if (filters.query !== undefined) {
      conditions.push("(ledger_text_contains(title,?)=1 OR ledger_text_contains(description,?)=1)");
      parameters.push(filters.query, filters.query);
    }
    const hash = createHash("sha256");
    const hasNotes = hasRecordNotes(db);
    let columns = hasNotes
      ? METADATA_COLUMNS + ",(SELECT COUNT(*) FROM ledger_record_notes WHERE kind='feedback' AND subject_id=mcp_feedback.id) AS note_count"
      : METADATA_COLUMNS;
    if (filters.note_query !== undefined || filters.noted_since !== undefined) {
      if (hasNotes) {
        columns += matchingNoteColumn("feedback", filters.note_query, filters.noted_since, parameters);
        conditions.push("matching_note_id IS NOT NULL");
      } else conditions.push("0");
    }
    // Retain one page plus lookahead while fingerprinting the entire selection.
    const rows: Row[] = [];
    let pastCursor = !continuation;
    for (const row of db.prepare(`SELECT CAST(rowid AS TEXT) AS position,${columns} FROM mcp_feedback
      WHERE ${conditions.join(" AND ")} ORDER BY rowid DESC`).iterate(...parameters) as Iterable<Row>) {
      const position = BigInt(row.position as string);
      if (row.note_count === 0) delete row.note_count;
      // Preserve fingerprints issued by previous builds for safe numeric IDs.
      if (position >= BigInt(Number.MIN_SAFE_INTEGER) && position <= BigInt(Number.MAX_SAFE_INTEGER)) row.position = Number(position);
      hash.update(JSON.stringify(row)).update("\n");
      if (pastCursor && rows.length <= limit) rows.push(row);
      if (position === continuation?.after) pastCursor = true;
    }
    const fingerprint = hash.digest("hex");
    if (continuation && continuation.fingerprint === undefined) fail("Invalid feedback continuation cursor.", "INVALID_CURSOR", "cursor");
    if (continuation && continuation.fingerprint !== fingerprint) {
      throw new LedgerError("Matching feedback changed. Restart the list without a cursor.", {
        code: "CURSOR_STALE", field: "cursor", retry: "after_refresh",
      });
    }
    if (continuation && !rows.length) fail("The cursor must identify a matching ticket with more results after it.", "INVALID_CURSOR", "cursor");
    const feedback: McpFeedbackListEntry[] = [];
    const pageBytes = makeCompactPageSizer("feedback");
    const page = (after: bigint, more: boolean) => ({ feedback, next_cursor: more ? nextCursor(scope, after, ceiling, fingerprint) : null,
      budget_scope: "result_data" as const, max_bytes: maxBytes });
    const stub = (row: Row): McpFeedbackListEntry => ({ feedback_id: text(row.id, "feedback_id"), truncated: true });
    let last = continuation?.after ?? ceiling;
    for (let index = 0; index < Math.min(rows.length, limit); index++) {
      const row = rows[index], position = BigInt(row.position as string | number), more = index + 1 < rows.length;
      let entry: McpFeedbackMetadata;
      try { entry = metadata(row); }
      catch (error) {
        if (feedback.length > 0 && error instanceof LedgerError && error.code === "INVALID_STORED_DATA" && bytes(page(last, true)) <= maxBytes) {
          return page(last, true);
        }
        throw error;
      }
      feedback.push(entry);
      if (pageBytes(page(position, more)) > maxBytes) {
        feedback.pop();
        if (feedback.length) return page(last, true);
        feedback.push(stub(row));
        if (pageBytes(page(position, more)) > maxBytes) {
          if (rows.length > limit) tooSmall();
          // The complete remainder can fit even when a single entry plus its
          // continuation cannot. Reserve every identity before adding metadata.
          const terminal = { ...page(position, false), feedback: rows.map(stub) };
          let size = bytes(terminal);
          if (size > maxBytes) tooSmall();
          for (const [tailIndex, tailRow] of rows.entries()) {
            const detail = tailIndex === index ? entry : metadata(tailRow);
            const expanded = size + bytes(detail) - bytes(terminal.feedback[tailIndex]);
            if (expanded <= maxBytes) {
              terminal.feedback[tailIndex] = detail;
              size = expanded;
            }
          }
          return terminal;
        }
      }
      last = position;
    }
    const result = page(last, rows.length > limit);
    if (bytes(result) > maxBytes) tooSmall();
    return result;
  })();
}

function requireFeedback(db: Db, feedbackId: string, full = false): Row {
  const row = db.prepare(`SELECT ${METADATA_COLUMNS}${full ? ",request_id,description,observed,expected,steps_json,context_json,payload_hash" : ""}
    FROM mcp_feedback WHERE id=?`).get(feedbackId) as Row | undefined;
  if (!row) fail("MCP feedback not found.", "FEEDBACK_NOT_FOUND", "feedback_id");
  return row;
}
// Reads accept a unique prefix of an id from its start, at least through the first
// block (F- and 8 hex digits), because agents quote ids that way. Writes keep the full id.
const FEEDBACK_ID_PREFIX = /^F-[0-9a-f]{8}[0-9a-f-]*$/;
function resolveFeedbackIdForRead(db: Db, feedbackId: string): string {
  if (db.prepare("SELECT 1 FROM mcp_feedback WHERE id=?").get(feedbackId)) return feedbackId;
  // Ids are "F-" and a lowercase UUID; accept the hex part in either case.
  const prefix = /^f-/i.test(feedbackId) ? `F-${feedbackId.slice(2).toLowerCase()}` : feedbackId;
  if (FEEDBACK_ID_PREFIX.test(prefix)) {
    const matches = (db.prepare("SELECT id FROM mcp_feedback WHERE substr(id,1,?)=? ORDER BY id LIMIT 11")
      .all(prefix.length, prefix) as Row[]).map(row => String(row.id));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      fail("Several feedback tickets start with this text; pass one complete feedback_id.", "FEEDBACK_ID_AMBIGUOUS", "feedback_id",
        { matching_feedback_ids: matches.slice(0, 10), more_matches: matches.length > 10 });
    }
  }
  fail("No feedback ticket has this id or starts with it. Pass the complete feedback_id from list_mcp_feedback, or its first block, such as F-7a3c53e6.",
    "FEEDBACK_NOT_FOUND", "feedback_id");
}
function historyEvent(row: Row): McpFeedbackHistoryEvent {
  return stored(row, () => {
    const at = text(row.at, "history.at", 29);
    if (timestampMillis(at) === undefined) storedFault("history.at");
    const old_status = enumeration(row.old_status, MCP_FEEDBACK_STATUSES, "history.old_status");
    const new_status = enumeration(row.new_status, MCP_FEEDBACK_STATUSES, "history.new_status");
    if (old_status === new_status) storedFault("history.new_status");
    return { event_id: text(row.id, "history.event_id"), at, actor_id: text(row.actor_id, "history.actor_id"), model: text(row.model, "history.model"),
      old_status, new_status, reason: text(row.reason, "history.reason", 2048), revision_after: integer(row.revision_after, "history.revision_after", 2) };
  });
}
function requireCompleteHistory(db: Db, feedbackId: string, revision: number, status: McpFeedbackStatus): void {
  let previous: McpFeedbackStatus = "new", nextRevision = 2;
  const rows = db.prepare(`SELECT id,at,actor_id,model,old_status,new_status,reason,revision_after FROM mcp_feedback_history
    WHERE feedback_id=? ORDER BY revision_after ASC`).iterate(feedbackId) as Iterable<Row>;
  for (const row of rows) {
    const event = historyEvent(row);
    if (event.revision_after !== nextRevision) storedFault("history.revision_after", feedbackId);
    if (event.old_status !== previous) storedFault("history.old_status", feedbackId);
    previous = event.new_status;
    nextRevision++;
  }
  if (nextRevision - 1 !== revision) storedFault("history.revision_after", feedbackId);
  if (previous !== status) storedFault("history.new_status", feedbackId);
}
function storedReportJson(row: Row, field: "steps_json" | "context_json", feedbackId: string): unknown {
  const value = row[field];
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MCP_FEEDBACK_MAX_BYTES) storedFault(field, feedbackId);
  return parseStoredJson(value, field, { feedback_id: feedbackId });
}

/** Full single report, plus a bounded page of immutable manual triage history. */
export function getMcpFeedback(db: Db, args: GetMcpFeedbackArgs): McpFeedbackDetail {
  safeInput(args);
  const input = object(args, "feedback", ["feedback_id", "history_limit", "history_cursor", "before_note_id", "expected_note_count"]);
  const before = input.before_note_id === undefined ? undefined : text(input.before_note_id, "before_note_id");
  const expected = input.expected_note_count === undefined ? undefined : integer(input.expected_note_count, "expected_note_count", 0);
  const feedbackId = resolveFeedbackIdForRead(db, text(input.feedback_id, "feedback_id"));
  const limit = integer(input.history_limit === undefined ? 20 : input.history_limit, "history_limit", 1, 100);
  const scope = writeRequestFingerprint({ tool: "get_mcp_feedback_history", feedback_id: feedbackId });
  const continuation = readCursor(input.history_cursor, scope, "history_cursor");
  return db.transaction(() => {
    const row = requireFeedback(db, feedbackId, true), summary = metadata(row);
    const counts = recordNoteCount(db, "feedback", feedbackId);
    requireNoteCount(counts.note_count, expected);
    const intent = stored(row, () => normalizeReport({ request_id: row.request_id, actor_id: row.actor_id, model: row.model, kind: row.kind,
      title: row.title, description: row.description, ...(row.tool_name === null ? {} : { tool_name: row.tool_name }),
      ...(row.observed === null ? {} : { observed: row.observed }), ...(row.expected === null ? {} : { expected: row.expected }),
      ...(row.steps_json === null ? {} : { reproduction_steps: storedReportJson(row, "steps_json", feedbackId) }),
      ...(row.context_json === null ? {} : { context: storedReportJson(row, "context_json", feedbackId) }) }, false));
    if (writeRequestFingerprint(intent) !== row.payload_hash) storedFault("payload_hash", feedbackId);
    const ceiling = continuation?.ceiling ?? summary.revision, after = continuation?.after ?? 1;
    if (continuation && (ceiling > summary.revision || after <= 1 || after >= ceiling)) {
      fail("The history cursor must follow a triage event with more history after it.", "INVALID_CURSOR", "history_cursor");
    }
    const rows = db.prepare(`SELECT id,at,actor_id,model,old_status,new_status,reason,revision_after FROM mcp_feedback_history
      WHERE feedback_id=? AND revision_after>? AND revision_after<=? ORDER BY revision_after ASC LIMIT ?`)
      .all(feedbackId, after, ceiling, limit + 1) as Row[];
    const events = rows.slice(0, limit).map(historyEvent), last = events.at(-1)?.revision_after ?? after;
    if (events.some((event, index) => event.revision_after !== after + index + 1)
      || (rows.length <= limit && last !== ceiling)) storedFault("history.revision_after", feedbackId);
    const preceding = after === 1 ? undefined : db.prepare(`SELECT id,at,actor_id,model,old_status,new_status,reason,revision_after FROM mcp_feedback_history
      WHERE feedback_id=? AND revision_after=?`).get(feedbackId, after) as Row | undefined;
    if (after !== 1 && !preceding) storedFault("history.revision_after", feedbackId);
    let previous: McpFeedbackStatus = preceding ? historyEvent(preceding).new_status : "new";
    for (const event of events) {
      if (event.old_status !== previous) storedFault("history.old_status", feedbackId);
      previous = event.new_status;
    }
    if (rows.length <= limit && ceiling === summary.revision && previous !== summary.status) storedFault("history.new_status", feedbackId);
    return { ...summary, request_id: intent.request_id, description: intent.description, observed: intent.observed ?? null,
      ...counts, ...recordNotes(db, "feedback", feedbackId, before),
      expected: intent.expected ?? null, reproduction_steps: intent.reproduction_steps ?? null, context: intent.context ?? null,
      history: { events, next_cursor: rows.length > limit ? nextCursor(scope, last, ceiling) : null, through_revision: ceiling } };
  })();
}

export function appendMcpFeedbackNote(db: Db, args: NoteInput & { feedback_id: string; model: string }) {
  safeInput(args);
  const input = object(args, "note", ["feedback_id", "actor_id", "model", "text", "request_id"]);
  const feedback_id = text(input.feedback_id, "feedback_id");
  const note = { request_id: text(input.request_id, "request_id"), actor_id: text(input.actor_id, "actor_id"),
    model: text(input.model, "model"), text: text(input.text, "text", NOTE_CHARS) };
  return db.transaction(() => {
    requireFeedback(db, feedback_id);
    const receipt = appendRecordNote(db, "feedback", feedback_id, note);
    return { feedback_id, ...receipt };
  }).immediate();
}

/** A triage status is a manual label and never updates bugs, queues, or work state. */
export function triageMcpFeedback(db: Db, args: TriageMcpFeedbackArgs): McpFeedbackMetadata & { changed: boolean } {
  safeInput(args);
  const input = object(args, "triage", ["feedback_id", "status", "reason", "expected_revision", "expected_note_count", "actor_id", "model"]);
  const feedbackId = text(input.feedback_id, "feedback_id"), actorId = text(input.actor_id, "actor_id"), model = text(input.model, "model");
  const status = enumeration(input.status, MCP_FEEDBACK_STATUSES, "status", true), reason = text(input.reason, "reason", 2048);
  const expected = integer(input.expected_revision, "expected_revision");
  return db.transaction(() => {
    const row = requireFeedback(db, feedbackId), before = metadata(row);
    if (before.revision !== expected) {
      throw new LedgerError("The feedback changed. Read its latest state before triaging again.", { code: "REVISION_CONFLICT",
        field: "expected_revision", retry: "after_refresh", extra: { feedback_id: feedbackId, expected_revision: expected, current_revision: before.revision } });
    }
    if (before.status !== status && before.revision === Number.MAX_SAFE_INTEGER) fail("Feedback revision is exhausted.", "REVISION_EXHAUSTED", "revision");
    requireCompleteHistory(db, feedbackId, before.revision, before.status);
    if (before.status === status) return { ...before, changed: false };
    if (args.expected_note_count !== undefined) requireNoteCount(recordNoteCount(db, "feedback", feedbackId).note_count, args.expected_note_count);
    const revision = before.revision + 1, at = nowIso();
    const result = db.prepare("UPDATE mcp_feedback SET status=?,revision=?,updated_at=? WHERE id=? AND revision=?")
      .run(status, revision, at, feedbackId, expected);
    if (result.changes !== 1) fail("Feedback changed during triage.", "REVISION_CONFLICT", "expected_revision");
    db.prepare(`INSERT INTO mcp_feedback_history(id,feedback_id,at,actor_id,model,old_status,new_status,reason,revision_after)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(`FH-${randomUUID()}`, feedbackId, at, actorId, model, before.status, status, reason, revision);
    return { ...before, status, revision, updated_at: at, changed: true };
  }).immediate();
}
