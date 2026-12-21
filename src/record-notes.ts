import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import { LedgerError, nowIso } from "./util.js";
import { timestampMillis } from "./timestamps.js";

export const NOTE_CHARS = 4096;
export const NOTE_PAGE = 10;
export interface NotePageArgs { before_note_id?: string; expected_note_count?: number }
export interface NoteInput { request_id: string; actor_id: string; text: string }
type Kind = "queue" | "feedback";
type Note = { note_id: string; actor_id: string; model?: string; created_at: string; text: string };

// Like saved queue results, these are optional on schema 20. Reads never create
// storage. Keep replies separate from immutable results and triage revisions.
export function hasRecordNotes(db: Db): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_record_notes'").get();
}

export function noteSince(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const instant = timestampMillis(value);
  if (instant === undefined) throw new LedgerError("Use a timestamp with a timezone.", { code: "INVALID_TIMESTAMP", field: "noted_since" });
  return new Date(instant).toISOString();
}

// Queue and feedback notes always store UTC timestamps from nowIso. Apply both
// conditions to the same note. These bindings precede the outer WHERE clause.
export function matchingNoteColumn(kind: Kind, query: string | undefined, since: string | undefined,
  params: (string | number | bigint)[]): string {
  const owner = kind === "queue" ? "i.id" : "mcp_feedback.id";
  if (query !== undefined) params.unshift(query);
  if (since !== undefined) params.unshift(Date.parse(since));
  return `,(SELECT id FROM ledger_record_notes WHERE kind='${kind}' AND subject_id=${owner}
    ${since === undefined ? "" : "AND ledger_timestamp_millis(created_at,'created_at',NULL,id)>=?"} ${query === undefined ? "" : "AND ledger_text_contains(text,?)=1"}
    ORDER BY seq DESC LIMIT 1) AS matching_note_id`;
}

export function readFollowUpNote(db: Db, args: { note_id: string; queue_id?: string; item_id?: string; feedback_id?: string }) {
  const { note_id, queue_id, item_id, feedback_id } = args;
  const feedback = feedback_id !== undefined;
  if (feedback ? queue_id !== undefined || item_id !== undefined : queue_id === undefined || item_id === undefined) {
    throw new LedgerError("Supply feedback_id or both queue_id and item_id.", { code: "INVALID_FILTER", field: "note_id" });
  }
  const note = hasRecordNotes(db) && db.prepare(`SELECT id AS note_id,actor_id,created_at,text${feedback ? ",model" : ""}
    FROM ledger_record_notes WHERE id=? AND kind=? AND subject_id=?
    AND EXISTS (SELECT 1 FROM ${feedback ? "mcp_feedback" : "queue_items"} WHERE id=ledger_record_notes.subject_id${feedback ? "" : " AND queue_id=?"})`)
    .get(note_id, feedback ? "feedback" : "queue", feedback_id ?? item_id, ...(feedback ? [] : [queue_id])) as Note | undefined;
  if (!note) throw new LedgerError("No such note on this record. Copy its matching_note_id and owner IDs.", {
    code: "NOTE_NOT_FOUND", field: "note_id", retry: "after_refresh",
  });
  return note;
}

export function appendRecordNote(db: Db, kind: Kind, subject: string, input: NoteInput & { model?: string },
  checkNewWrite?: () => void) {
  // Called inside the owner's immediate transaction. A retry can recover the
  // original receipt even if the ledger was sealed after the write.
  db.exec(`CREATE TABLE IF NOT EXISTS ledger_record_notes (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, subject_id TEXT NOT NULL,
    request_id TEXT NOT NULL, actor_id TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL, text TEXT NOT NULL,
    UNIQUE(kind, subject_id, request_id));
    CREATE INDEX IF NOT EXISTS idx_record_notes ON ledger_record_notes(kind,subject_id,seq)`);
  const previous = db.prepare(`SELECT id AS note_id,actor_id,model,created_at,text
    FROM ledger_record_notes WHERE kind=? AND subject_id=? AND request_id=?`).get(kind, subject, input.request_id) as
    (Omit<Note, "model"> & { model: string | null }) | undefined;
  const model = kind === "feedback" ? input.model : null;
  if (previous) {
    if (previous.actor_id !== input.actor_id || previous.model !== model || previous.text !== input.text) {
      throw new LedgerError("This request_id already identifies a different note. Use a new key for new work.",
        { code: "REQUEST_ID_CONFLICT", field: "request_id" });
    }
    return { note_id: previous.note_id, created_at: previous.created_at };
  }
  checkNewWrite?.();
  const note_id = "N-" + randomUUID(), created_at = nowIso();
  db.prepare(`INSERT INTO ledger_record_notes(id,kind,subject_id,request_id,actor_id,model,created_at,text)
    VALUES(?,?,?,?,?,?,?,?)`).run(note_id, kind, subject, input.request_id, input.actor_id, model, created_at, input.text);
  return { note_id, created_at };
}

export function recordNoteCount(db: Db, kind: Kind, subject: string) {
  if (!hasRecordNotes(db)) return {};
  const count = db.prepare("SELECT COUNT(*) FROM ledger_record_notes WHERE kind=? AND subject_id=?")
    .pluck().get(kind, subject) as number;
  return count ? { note_count: count } : {};
}

export function requireNoteCount(count: number | undefined, expected: number | undefined) {
  const current = count ?? 0;
  if (expected !== undefined && expected !== current) throw new LedgerError("Follow-up notes changed. Restart from the newest notes before deciding.", {
    code: "EVIDENCE_CHANGED", field: "expected_note_count", retry: "after_refresh", extra: { note_count: current },
  });
}

export function invalidNoteAnchor(): never {
  throw new LedgerError("Copy next_before_note_id from the same record, or omit before_note_id to start again.",
    { code: "INVALID_CURSOR", field: "before_note_id" });
}

export function notePage<T extends { note_id: string }>(rows: T[]) {
  const notes = rows.slice(0, NOTE_PAGE);
  return { notes, next_before_note_id: rows.length > NOTE_PAGE ? notes.at(-1)!.note_id : null };
}

export function recordNotes(db: Db, kind: Kind, subject: string, before?: string) {
  if (!hasRecordNotes(db)) return before === undefined ? {} : invalidNoteAnchor();
  const params: (string | bigint)[] = [kind, subject];
  if (before !== undefined) {
    const seq = db.prepare("SELECT seq FROM ledger_record_notes WHERE kind=? AND subject_id=? AND id=?")
      .safeIntegers().pluck().get(kind, subject, before) as bigint | undefined;
    if (seq === undefined) invalidNoteAnchor();
    params.push(seq);
  }
  const rows = db.prepare(`SELECT id AS note_id,actor_id,created_at,text${kind === "feedback" ? ",model" : ""}
    FROM ledger_record_notes WHERE kind=? AND subject_id=? ${before === undefined ? "" : "AND seq<?"}
    ORDER BY seq DESC LIMIT ?`).all(...params, NOTE_PAGE + 1) as Note[];
  return rows.length || before !== undefined ? notePage(rows) : {};
}
