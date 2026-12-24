import { createHash } from "node:crypto";
import { compactMaxBytes, compactScope, decodeCompactCursor, encodeCompactCursor, makeCompactPageSizer } from "./compact-reads.js";
import { noteWindow } from "./cursors.js";
import type { Db } from "./db.js";
import { BUG_NOTE_ID_PATTERN, bugNotFoundError, isBugReference, resolveBugSeq } from "./identity.js";
import { bugNoteHash, getLedger } from "./ops.js";
import { CREATED_AT_FALLBACK, CREATED_AT_INSTANT, registerTimestampSortKey } from "./timestamps.js";
import { LedgerError, MAX_FIELD_CHARS, assertNotDeferredJsonNumber, assertWellFormedText, formatBugId, isDeferredJsonNumber, parseStoredJson, stringifyJsonValue } from "./util.js";

export const BUG_FIELD_ROOTS = [
  "title", "code_path", "invariant", "failure", "reproduction", "evidence", "smallest_safe_fix",
  "counter_evidence", "blocking_reason", "false_positive_risk", "possible_duplicate_note",
  "verdict_rationale", "resolution_reason", "tags", "categories", "notes",
] as const;

const roots: ReadonlySet<string> = new Set(BUG_FIELD_ROOTS);
const jsonRoots: ReadonlySet<string> = new Set(["reproduction", "tags", "categories"]);
const noteFields: ReadonlySet<string> = new Set(["created_at", "actor", "text"]);

export interface ReadBugFieldArgs {
  ledger_id: string;
  bug_id: string;
  field_path: string[];
  offset?: number;
  max_chars?: number;
  expected_hash?: string;
}

type Identity = { ledger_id: string; bug_id: string };
type NoteMetadata = { note_count?: number; note_index?: number };
type ValueType = "string" | "object" | "array" | "number" | "boolean" | "null";
type StoredField = NoteMetadata & { value_type: ValueType; displayed: string; hash: string };

export const MAX_BUG_FIELD_SELECTIONS = 32;
export const MAX_BUG_FIELD_PATH_SEGMENTS = 16;
export const BUG_FIELDS_MAX_BYTES = 1_048_576;
export interface BugFieldSelection { field_path: string[]; offset?: number; expected_hash?: string }
export interface ReadBugFieldsArgs {
  ledger_id: string;
  bug_id: string;
  selections: BugFieldSelection[];
  max_chars_per_field?: number;
  max_bytes?: number;
}
export type BugFieldOutcome = NoteMetadata & {
  kind: "field"; input_index: number; field_path: string[]; value_type: ValueType; value: string;
  length: number; hash: string; offset: number; next_offset: number | null;
};
export type BugFieldErrorOutcome = NoteMetadata & {
  kind: "field_error"; input_index: number; field_path: string[];
  code: "FIELD_NOT_FOUND" | "FIELD_CHANGED" | "INVALID_OFFSET";
  field?: string; retry: LedgerError["retry"]; current_hash?: string; length?: number;
};
export interface ReadBugFieldsResult extends Identity {
  revision: number;
  note_count: number;
  outcomes: (BugFieldOutcome | BugFieldErrorOutcome)[];
  budget_scope: "result_data";
  max_bytes: number;
}

function missingField(identity: Identity, extra: Record<string, unknown> = {}): never {
  throw new LedgerError("No field exists at the requested field_path.", {
    code: "FIELD_NOT_FOUND", field: "field_path", retry: "after_refresh", extra: { ...identity, ...extra },
  });
}

function textValue(value: unknown, field: string, identity: Identity): string | null {
  if (typeof value === "string" || value === null) return value;
  throw new LedgerError("The selected stored field is not text or null.", {
    code: "INVALID_STORED_FIELD", field, retry: "manual_decision", extra: identity,
  });
}

function splitsSurrogatePair(value: string, offset: number): boolean {
  if (offset <= 0 || offset >= value.length) return false;
  const before = value.charCodeAt(offset - 1), after = value.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function validateIdentity(args: Identity): void {
  if (typeof args.ledger_id !== "string" || !args.ledger_id.trim() || args.ledger_id.length > MAX_FIELD_CHARS) {
    throw new LedgerError("ledger_id must identify an existing ledger.", { code: "INVALID_LEDGER_ID", field: "ledger_id" });
  }
  assertWellFormedText(args.ledger_id, "ledger_id");
  if (typeof args.bug_id !== "string" || args.bug_id.length > MAX_FIELD_CHARS || !isBugReference(args.bug_id)) {
    throw new LedgerError("bug_id must be a complete returned bug ID or a supported legacy ID.", {
      code: "INVALID_BUG_ID", field: "bug_id",
    });
  }
}

function validateSelection(args: BugFieldSelection, bounded = false): void {
  if (!Array.isArray(args.field_path) || args.field_path.length === 0
    || (bounded && args.field_path.length > MAX_BUG_FIELD_PATH_SEGMENTS)
    || args.field_path.findIndex(segment => typeof segment !== "string" || segment.length > MAX_FIELD_CHARS) !== -1) {
    throw new LedgerError("field_path must be a non-empty array of string keys.", { code: "INVALID_FIELD_PATH", field: "field_path" });
  }
  const root = args.field_path[0];
  if (!roots.has(root)) {
    throw new LedgerError(`${JSON.stringify(root.slice(0, 64))} is not a readable report field. Use the names in allowed. For metadata such as resolution or severity, use get_compact_bugs.`, {
      code: "FIELD_NOT_FOUND", field: "field_path", allowed: [...BUG_FIELD_ROOTS],
    });
  }
  validateContinuation(args);
  if (root === "notes") {
    const index = args.field_path[1];
    if (typeof index !== "string" || !/^(0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index))) {
      throw new LedgerError("Select one note with a zero-based index as a string, for example [\"notes\",\"0\",\"text\"]. Use list_bug_notes for the newest notes or a note index.", {
        code: "INVALID_FIELD_PATH", field: "field_path", example: { field_path: ["notes", "0", "text"] },
      });
    }
  }
}

type FieldContinuation = Pick<BugFieldSelection, "offset" | "expected_hash">;

function validateContinuation(args: FieldContinuation): void {
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new LedgerError("offset must be a non-negative safe integer.", { code: "INVALID_OFFSET", field: "offset" });
  }
  if (args.expected_hash !== undefined && (typeof args.expected_hash !== "string" || !/^[0-9a-f]{64}$/i.test(args.expected_hash))) {
    throw new LedgerError("expected_hash must be a SHA-256 hexadecimal digest.", { code: "INVALID_HASH", field: "expected_hash" });
  }
  if (offset > 0 && args.expected_hash === undefined) {
    throw new LedgerError("Continue with the previous chunk's hash as expected_hash, or restart at offset 0.", {
      code: "EXPECTED_HASH_REQUIRED", field: "expected_hash", retry: "after_refresh",
    });
  }
}

function maxFieldChars(value: number | undefined, field: string): number {
  const chars = value === undefined ? 4000 : value;
  if (!Number.isSafeInteger(chars) || chars < 2 || chars > MAX_FIELD_CHARS) {
    throw new LedgerError(`${field} must be a safe integer between 2 and ${MAX_FIELD_CHARS}.`, { code: "INVALID_MAX_CHARS", field });
  }
  return chars;
}

function countBugNotes(db: Db, ledgerId: string, seq: number): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM bug_notes WHERE ledger_id=? AND bug_seq=?").get(ledgerId, seq) as { count: number }).count;
}

// The caller owns the snapshot. Each selected JSON root and note row is loaded
// once, without reading unrelated bug columns or unselected note bodies.
function fieldLoader(db: Db, seq: number, identity: Identity, selections: BugFieldSelection[], rootValue: (root: string) => unknown, noteCount?: number) {
  const parsedRoots = new Map<string, unknown>();
  const fields = new Map<string, StoredField>();
  const notes = new Map<number, Record<string, unknown> | undefined>();
  const noteColumns = new Map<number, Set<string>>();
  for (const { field_path: path } of selections) {
    if (path[0] !== "notes" || (path[2] !== undefined && !noteFields.has(path[2]))) continue;
    const index = Number(path[1]), columns = noteColumns.get(index) ?? new Set<string>();
    for (const column of path[2] === undefined ? noteFields : [path[2]]) columns.add(column);
    noteColumns.set(index, columns);
  }
  return (path: string[]): StoredField => {
    const key = JSON.stringify(path), cached = fields.get(key);
    if (cached) return cached;
    const root = path[0];
    let value: unknown;
    let tail = path.slice(1);
    let noteMetadata: NoteMetadata = {};
    if (root === "notes") {
      noteCount ??= countBugNotes(db, identity.ledger_id, seq);
      const noteIndex = Number(path[1]);
      noteMetadata = { note_count: noteCount, note_index: noteIndex };
      if (noteIndex >= noteCount) missingField(identity, noteMetadata);
      const selected = path[2];
      if (selected !== undefined && !noteFields.has(selected)) missingField(identity, noteMetadata);
      if (!notes.has(noteIndex)) {
        registerTimestampSortKey(db);
        const columns = [...noteColumns.get(noteIndex)!];
        const projection = columns.length === 1 ? `${columns[0]} AS selected_value` : columns.join(", ");
        // Sorting only identity/date metadata avoids materializing other bodies.
        const row = db.prepare(`SELECT ${projection} FROM bug_notes WHERE rowid=(
          SELECT rowid FROM bug_notes WHERE ledger_id=? AND bug_seq=?
          ORDER BY ${CREATED_AT_INSTANT}, ${CREATED_AT_FALLBACK}, rowid LIMIT 1 OFFSET ?
        )`).get(identity.ledger_id, seq, noteIndex) as Record<string, unknown> | undefined;
        notes.set(noteIndex, row && columns.length === 1 ? { [columns[0]]: row.selected_value } : row);
      }
      const note = notes.get(noteIndex);
      if (!note) missingField(identity, noteMetadata);
      value = selected === undefined ? {
        created_at: textValue(note.created_at, "notes.created_at", identity),
        actor: textValue(note.actor, "notes.actor", identity),
        text: textValue(note.text, "notes.text", identity),
      } : textValue(note[selected], `notes.${selected}`, identity);
      tail = path.slice(selected === undefined ? 2 : 3);
    } else if (jsonRoots.has(root)) {
      if (!parsedRoots.has(root)) {
        const stored = rootValue(root);
        if (typeof stored !== "string") {
          throw new LedgerError("The selected stored JSON field is not text.", { code: "INVALID_JSON", field: root, extra: identity });
        }
        parsedRoots.set(root, parseStoredJson(stored, root, identity, true));
      }
      value = parsedRoots.get(root);
    } else value = textValue(rootValue(root), root, identity);

    for (const segment of tail) {
      if (value === null || typeof value !== "object" || isDeferredJsonNumber(value) || !Object.hasOwn(value, segment)
        || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(segment))) missingField(identity, noteMetadata);
      value = (value as Record<string, unknown>)[segment];
    }
    assertNotDeferredJsonNumber(value);
    let encoded: string | undefined;
    try { encoded = stringifyJsonValue(value, root); }
    catch (error) {
      if (error instanceof LedgerError && error.code === "UNREPRESENTABLE_JSON_NUMBER") throw error;
      throw new LedgerError("The selected field cannot be serialized as a JSON value.", {
        code: "FIELD_NOT_SERIALIZABLE", field: "field_path", extra: identity,
      });
    }
    if (encoded === undefined) {
      throw new LedgerError("The selected field cannot be serialized as a JSON value.", {
        code: "FIELD_NOT_SERIALIZABLE", field: "field_path", extra: identity,
      });
    }
    const valueType: ValueType = value === null ? "null"
      : Array.isArray(value) ? "array" : typeof value === "string" ? "string"
        : typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "object";
    const field = { value_type: valueType, displayed: typeof value === "string" ? value : encoded,
      hash: createHash("sha256").update(encoded, "utf8").digest("hex"), ...noteMetadata };
    fields.set(key, field);
    return field;
  };
}

function checkContinuation(field: StoredField, selection: FieldContinuation, identity: Identity): number {
  if (selection.expected_hash !== undefined && selection.expected_hash.toLowerCase() !== field.hash) {
    throw new LedgerError("The field changed. Restart the read from offset 0.", {
      code: "FIELD_CHANGED", field: "expected_hash", retry: "after_refresh", extra: { ...identity, current_hash: field.hash },
    });
  }
  const offset = selection.offset ?? 0;
  if (offset > field.displayed.length || splitsSurrogatePair(field.displayed, offset)) {
    throw new LedgerError("offset must be within the field and must not split a surrogate pair.", {
      code: "INVALID_OFFSET", field: "offset", extra: { ...identity, length: field.displayed.length },
    });
  }
  return offset;
}

function chunkEnd(displayed: string, offset: number, maxChars: number): number {
  let end = Math.min(displayed.length, offset + maxChars);
  if (splitsSurrogatePair(displayed, end)) end--;
  return end;
}

/** Read one stored bug value. Note ordinals are relative to this read snapshot. */
export function readBugField(db: Db, args: ReadBugFieldArgs) {
  validateIdentity(args);
  validateSelection(args);
  const maxChars = maxFieldChars(args.max_chars, "max_chars"), root = args.field_path[0];
  return db.transaction(() => {
    getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    const bug = db.prepare(`SELECT public_id${root === "notes" ? "" : `, ${root} AS selected_value`}
      FROM bugs WHERE ledger_id=? AND seq=?`).get(args.ledger_id, seq) as { public_id: string | null; selected_value?: unknown } | undefined;
    if (!bug) throw bugNotFoundError(args.ledger_id, args.bug_id);
    const identity = { ledger_id: args.ledger_id, bug_id: bug.public_id ?? formatBugId(seq) };
    const field = fieldLoader(db, seq, identity, [args], () => bug.selected_value)(args.field_path);
    const offset = checkContinuation(field, args, identity), end = chunkEnd(field.displayed, offset, maxChars);
    const { displayed, ...metadata } = field;
    return { ...identity, ...metadata, value: displayed.slice(offset, end), length: displayed.length,
      offset, next_offset: end < displayed.length ? end : null };
  }).deferred();
}

function jsonBytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8"); }

function noteChunk(text: string, identity: Identity, selection: FieldContinuation, maxChars: number) {
  if (typeof text !== "string") {
    throw new LedgerError("Stored note text is not a string.", { code: "INVALID_STORED_FIELD", field: "text", extra: identity });
  }
  const hash = bugNoteHash(text);
  const offset = checkContinuation({ value_type: "string", displayed: text, hash }, selection, identity);
  const end = chunkEnd(text, offset, maxChars);
  return { value: text.slice(offset, end), length: text.length, hash, offset, next_offset: end < text.length ? end : null };
}

export function readBugNote(db: Db, args: FieldContinuation & { note_id: string; max_chars?: number }) {
  if (typeof args.note_id !== "string" || !BUG_NOTE_ID_PATTERN.test(args.note_id)) {
    throw new LedgerError("Copy a note_id returned by append_bug_note or list_bug_notes.", { code: "INVALID_NOTE_ID", field: "note_id" });
  }
  validateContinuation(args);
  const maxChars = maxFieldChars(args.max_chars, "max_chars");
  const row = db.prepare(`SELECT n.ledger_id, n.bug_seq, b.public_id, n.actor, n.created_at, n.text
    FROM bug_notes n JOIN bugs b ON b.ledger_id=n.ledger_id AND b.seq=n.bug_seq WHERE n.note_id=?`)
    .get(args.note_id) as { ledger_id: string; bug_seq: number; public_id: string | null; actor: string; created_at: string; text: string } | undefined;
  if (!row) throw new LedgerError("No bug note with that note_id. Use list_bug_notes to discover notes.", {
    code: "NOTE_NOT_FOUND", field: "note_id", retry: "after_refresh",
  });
  const identity = { ledger_id: row.ledger_id, bug_id: row.public_id ?? formatBugId(row.bug_seq), note_id: args.note_id };
  return { ...identity, actor: row.actor, created_at: row.created_at, ...noteChunk(row.text, identity, args, maxChars) };
}

interface ListBugNotesArgs extends Identity {
  snapshot?: boolean;
  limit?: number;
  cursor?: string;
  include_text?: boolean;
  max_chars_per_note?: number;
  max_bytes?: number;
}

export const DEFAULT_BUG_NOTE_LIMIT = 20;

export function listBugNotes(db: Db, args: ListBugNotesArgs) {
  validateIdentity(args);
  const limit = args.limit ?? DEFAULT_BUG_NOTE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new LedgerError("limit must be an integer from 1 to 100.", { code: "INVALID_LIMIT", field: "limit" });
  }
  if (args.include_text !== undefined && typeof args.include_text !== "boolean") {
    throw new LedgerError("include_text must be a boolean.", { code: "INVALID_FILTER", field: "include_text" });
  }
  const includeText = args.include_text !== false;
  const maxChars = maxFieldChars(args.max_chars_per_note, "max_chars_per_note"), maxBytes = compactMaxBytes(args.max_bytes);
  registerTimestampSortKey(db);
  return db.transaction(() => {
    getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    const bug = db.prepare("SELECT uid,public_id FROM bugs WHERE ledger_id=? AND seq=?").get(args.ledger_id, seq) as { uid: string; public_id: string | null } | undefined;
    if (!bug) throw bugNotFoundError(args.ledger_id, args.bug_id);
    const identity = { ledger_id: args.ledger_id, bug_id: bug.public_id ?? formatBugId(seq) };
    const window = noteWindow(db, "bug_notes", args, "ledger_id=? AND bug_seq=?", [args.ledger_id, seq]);
    const tool = "list_bug_notes", scope = compactScope(args.snapshot ? [bug.uid, window.boundary] : bug.uid);
    const start = decodeCompactCursor(args.cursor, tool, scope);
    const ids: string[] = [], hash = createHash("sha256");
    let total = 0;
    for (const row of db.prepare(`SELECT note_id FROM bug_notes WHERE ${window.filter}
      ORDER BY ${CREATED_AT_INSTANT} DESC, ${CREATED_AT_FALLBACK} DESC, rowid DESC`)
      .iterate(...window.params) as Iterable<{ note_id: string }>) {
      hash.update(row.note_id).update("\n");
      if (total >= start && ids.length < limit) ids.push(row.note_id);
      total++;
    }
    const fingerprint = hash.digest("hex");
    decodeCompactCursor(args.cursor, tool, scope, total, fingerprint);
    const notes: Array<{ note_id: string; note_index: number; actor: string; created_at: string; stored_bytes: number;
      chunk?: ReturnType<typeof noteChunk>; text_omitted?: true }> = [];
    const page = (entries = notes, terminal = false) => ({
      ...identity, ...window.info, total, notes: entries, budget_scope: "result_data" as const, max_bytes: maxBytes,
      next_cursor: !terminal && start + entries.length < total ? window.wrap(encodeCompactCursor(tool, scope, start + entries.length, fingerprint)) : null,
    });
    const bytes = makeCompactPageSizer("notes");
    const budgetError = () => new LedgerError("Increase max_bytes to fit the note metadata and any continuation.", { code: "BUDGET_TOO_SMALL", field: "max_bytes" });
    const get = db.prepare(`SELECT actor,created_at,octet_length(text) AS stored_bytes${includeText ? ",text" : ""} FROM bug_notes WHERE note_id=?`);
    const readEntry = (index: number): typeof notes[number] => {
      const noteId = ids[index];
      const { text, ...metadata } = get.get(noteId) as { actor: string; created_at: string; stored_bytes: number; text?: string };
      const entry = { note_id: noteId, note_index: total - 1 - start - index, ...metadata };
      return text === undefined ? entry : { ...entry, chunk: noteChunk(text, identity, {}, maxChars) };
    };
    // A complete tail can be smaller than its partial page with a cursor.
    const finalPage = () => {
      if (start + ids.length !== total) return;
      const entries = [...notes];
      while (entries.length < ids.length && bytes(page(entries, true)) <= maxBytes) {
        try {
          entries.push(readEntry(entries.length));
        } catch (error) {
          // The existing prefix fits with its cursor. Leave a malformed
          // lookahead note for the page that actually reaches it.
          if (notes.length > 1 && error instanceof LedgerError && error.code === "INVALID_STORED_FIELD") return;
          throw error;
        }
      }
      const result = page(entries);
      if (entries.length === ids.length && bytes(result) <= maxBytes) return result;
    };
    for (let index = 0; index < ids.length; index++) {
      let entry: typeof notes[number];
      try { entry = readEntry(index); }
      catch (error) {
        if (notes.length > 0 && error instanceof LedgerError && error.code === "INVALID_STORED_FIELD" && bytes(page()) <= maxBytes) break;
        throw error;
      }
      notes.push(entry);
      if (bytes(page()) <= maxBytes) continue;
      const complete = finalPage();
      if (complete) return complete;
      notes.pop();
      if (notes.length > 0) break;
      if (!includeText) throw budgetError();
      const { chunk: _chunk, ...metadata } = entry;
      notes.push({ ...metadata, text_omitted: true });
      if (bytes(page()) > maxBytes) {
        const withoutText = finalPage();
        if (withoutText) return withoutText;
        throw budgetError();
      }
    }
    const result = page();
    if (bytes(result) > maxBytes) throw budgetError();
    return result;
  }).deferred();
}

/** Read bounded selections of one bug in a single ordinary database snapshot. */
export function readBugFields(db: Db, args: ReadBugFieldsArgs): ReadBugFieldsResult {
  validateIdentity(args);
  if (!Array.isArray(args.selections) || args.selections.length < 1 || args.selections.length > MAX_BUG_FIELD_SELECTIONS) {
    throw new LedgerError(`selections must contain between 1 and ${MAX_BUG_FIELD_SELECTIONS} fields.`, { code: "INVALID_SELECTIONS", field: "selections" });
  }
  const selections = Array.from(args.selections, selection => {
    if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
      throw new LedgerError("Each selection must contain a field_path.", { code: "INVALID_SELECTIONS", field: "selections" });
    }
    validateSelection(selection, true);
    return { ...selection, field_path: [...selection.field_path] };
  });
  const maxChars = maxFieldChars(args.max_chars_per_field, "max_chars_per_field");
  const maxBytes = args.max_bytes === undefined ? 16_384 : args.max_bytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BUG_FIELDS_MAX_BYTES) {
    throw new LedgerError(`max_bytes must be a safe integer between 1 and ${BUG_FIELDS_MAX_BYTES}.`, { code: "INVALID_MAX_BYTES", field: "max_bytes" });
  }
  return db.transaction(() => {
    getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    const selectedRoots = [...new Set(selections.map(selection => selection.field_path[0]).filter(root => root !== "notes"))];
    const bug = db.prepare(`SELECT public_id, revision${selectedRoots.map(root => `, ${root}`).join("")}
      FROM bugs WHERE ledger_id=? AND seq=?`).get(args.ledger_id, seq) as Record<string, unknown> | undefined;
    if (!bug) throw bugNotFoundError(args.ledger_id, args.bug_id);
    const identity = { ledger_id: args.ledger_id, bug_id: bug.public_id as string | null ?? formatBugId(seq) };
    if (!Number.isSafeInteger(bug.revision) || (bug.revision as number) < 1) {
      throw new LedgerError("The selected bug has an invalid stored revision.", { code: "INVALID_STORED_FIELD", field: "revision", extra: identity });
    }
    // Notes correct a report without changing its fields or revision, so a reader
    // of the fields alone cannot otherwise tell that they exist.
    const note_count = countBugNotes(db, args.ledger_id, seq);
    const load = fieldLoader(db, seq, identity, selections, root => bug[root], note_count);
    const pending: { outcome: BugFieldOutcome; displayed: string; end: number; bytes: number }[] = [];
    const outcomes = selections.map((selection, input_index): BugFieldOutcome | BugFieldErrorOutcome => {
      try {
        const field = load(selection.field_path), offset = checkContinuation(field, selection, identity);
        const { displayed, ...metadata } = field;
        const outcome: BugFieldOutcome = { kind: "field", input_index, field_path: selection.field_path, ...metadata,
          value: "", length: displayed.length, offset, next_offset: offset < displayed.length ? offset : null };
        const end = chunkEnd(displayed, offset, maxChars);
        let size = jsonBytes(outcome);
        if (end === displayed.length) {
          const complete = { ...outcome, value: displayed.slice(offset, end), next_offset: null };
          const completeBytes = jsonBytes(complete);
          // A short final tail can be smaller than an empty marker when null
          // replaces a long numeric next_offset. Reserve the smaller outcome.
          if (completeBytes <= size) { Object.assign(outcome, complete); size = completeBytes; }
        }
        pending.push({ outcome, displayed, end, bytes: size });
        return outcome;
      } catch (error) {
        if (!(error instanceof LedgerError) || !["FIELD_NOT_FOUND", "FIELD_CHANGED", "INVALID_OFFSET"].includes(error.code)) throw error;
        const outcome: BugFieldErrorOutcome = { kind: "field_error", input_index, field_path: selection.field_path,
          code: error.code as BugFieldErrorOutcome["code"], field: error.field, retry: error.retry };
        for (const key of ["current_hash", "length", "note_count", "note_index"] as const) {
          if (error.extra?.[key] !== undefined) Object.assign(outcome, { [key]: error.extra[key] });
        }
        return outcome;
      }
    });
    const result: ReadBugFieldsResult = { ...identity, revision: bug.revision as number, note_count, outcomes, budget_scope: "result_data", max_bytes: maxBytes };
    let remaining = maxBytes - jsonBytes(result);
    const tooSmall = (): never => { throw new LedgerError("max_bytes cannot fit the selected field metadata.", { code: "BUDGET_TOO_SMALL", field: "max_bytes" }); };
    if (remaining < 0) tooSmall();
    const allocate = (item: typeof pending[number], allowance: number): boolean => {
      const currentEnd = item.outcome.offset + item.outcome.value.length;
      const candidate = (end: number): BugFieldOutcome => ({ ...item.outcome,
        value: item.displayed.slice(item.outcome.offset, end), next_offset: end < item.displayed.length ? end : null });
      let chosen = candidate(item.end), bytes = jsonBytes(chosen);
      if (bytes - item.bytes > allowance) {
        // Completion can change numeric next_offset to null, so test it above
        // before searching strictly incomplete, monotonically sized prefixes.
        let low = currentEnd, high = Math.min(item.end, item.displayed.length - 1);
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          const end = splitsSurrogatePair(item.displayed, middle) ? middle - 1 : middle;
          if (jsonBytes(candidate(end)) - item.bytes <= allowance) low = middle;
          else high = middle - 1;
        }
        const end = splitsSurrogatePair(item.displayed, low) ? low - 1 : low;
        chosen = candidate(end); bytes = jsonBytes(chosen);
      }
      if (chosen.value.length <= item.outcome.value.length) return false;
      remaining -= bytes - item.bytes;
      Object.assign(item.outcome, chosen); item.bytes = bytes;
      return true;
    };
    let active = pending.filter(item => item.end > item.outcome.offset + item.outcome.value.length);
    while (remaining > 0 && active.length > 0) {
      const share = Math.floor(remaining / active.length);
      let advanced = false;
      for (const item of active) if (allocate(item, share)) advanced = true;
      active = active.filter(item => item.outcome.offset + item.outcome.value.length < item.end);
      if (!advanced) {
        // Less than one encoded code point per field can remain. Offer each
        // field one code point in order instead of letting one consume the tail.
        for (const item of active) {
          const start = item.outcome.offset + item.outcome.value.length;
          const end = splitsSurrogatePair(item.displayed, start + 1) ? start + 2 : start + 1;
          const cap = item.end; item.end = Math.min(cap, end);
          allocate(item, remaining); item.end = cap;
        }
        break;
      }
    }
    if (jsonBytes(result) > maxBytes) tooSmall();
    return result;
  }).deferred();
}
