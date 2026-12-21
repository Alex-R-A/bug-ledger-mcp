import { createHash, randomBytes } from "node:crypto";
import type { Db } from "./db.js";
import { encodeBoundedCursor } from "./cursors.js";
import { resolveBugRef, type BugRef } from "./identity.js";
import { makeReferenceReader, requireEditLogCapacity, requireOpenLedger } from "./ops.js";
import { LedgerError, MAX_FIELD_CHARS, assertWellFormedText, nowIso, parseEnum } from "./util.js";
import { executeWriteWithReceipt, prepareWriteRequest } from "./write-receipts.js";

interface ReferenceRow {
  id: string; source_bug_uid: string; target_bug_uid: string; actor_id: string; created_at: string;
}

function text(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_FIELD_CHARS) {
    throw new LedgerError(`${field} must be nonblank text of at most ${MAX_FIELD_CHARS} characters.`, { code: "INVALID_TEXT", field });
  }
  assertWellFormedText(value, field);
}

function bounded(value: number | undefined, fallback: number, maximum: number, field: string, minimum = 1): number {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw new LedgerError(`${field} must be an integer from ${minimum} to ${maximum}.`, { code: "INVALID_LIMIT", field });
  }
  return result;
}

function bugView(reader: ReturnType<typeof makeReferenceReader>, uid: string) {
  const bug = reader.bug(uid);
  if (!bug) {
    throw new LedgerError("A referenced bug is missing. Inspect reference integrity before changing this relationship.", {
      code: "REFERENCE_INVALID", retry: "manual_decision",
    });
  }
  if (typeof bug.title !== "string") {
    throw new LedgerError("The referenced bug has an invalid stored title.", {
      code: "INVALID_STORED_DATA", field: "title", retry: "manual_decision",
      extra: { ledger_id: bug.ledger_id, bug_id: bug.bug_id },
    });
  }
  return bug;
}

function referenceView(db: Db, row: ReferenceRow, reader = makeReferenceReader(db, "none")) {
  return { reference_id: row.id, source: bugView(reader, row.source_bug_uid), target: bugView(reader, row.target_bug_uid),
    actor_id: row.actor_id, created_at: row.created_at };
}

function audit(db: Db, source: ReturnType<typeof resolveBugRef>, actor: string, before: unknown, after: unknown): void {
  requireEditLogCapacity(db);
  db.prepare(`INSERT INTO edit_log (ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason)
    VALUES (?,?,?,?,'bug_reference',?,?,0,NULL)`).run(source.ref.ledger_id, source.seq, nowIso(), actor,
    before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after));
}

export function addBugReference(db: Db, args: { source: BugRef; target: BugRef; actor_id: string; request_id?: string }) {
  text(args.actor_id, "actor_id");
  const request = prepareWriteRequest({ ledger_id: args.source.ledger_id, operation: "add_bug_reference",
    actor_id: args.actor_id, request_id: args.request_id, payload: { source: args.source, target: args.target } });
  return executeWriteWithReceipt(db, request, () => db.transaction(() => {
    const source = resolveBugRef(db, args.source, "source");
    requireOpenLedger(db, source.ref.ledger_id, {});
    const target = resolveBugRef(db, args.target, "target");
    if (source.uid === target.uid) throw new LedgerError("A bug cannot reference itself.", { code: "SELF_REFERENCE", field: "target" });
    const existing = db.prepare("SELECT * FROM bug_references WHERE source_bug_uid=? AND target_bug_uid=?")
      .get(source.uid, target.uid) as ReferenceRow | undefined;
    if (existing) return { ...referenceView(db, existing), created: false };
    const row: ReferenceRow = { id: `BR-${randomBytes(16).toString("hex")}`, source_bug_uid: source.uid,
      target_bug_uid: target.uid, actor_id: args.actor_id, created_at: nowIso() };
    db.prepare("INSERT INTO bug_references (id,source_bug_uid,target_bug_uid,actor_id,created_at) VALUES (?,?,?,?,?)")
      .run(row.id, row.source_bug_uid, row.target_bug_uid, row.actor_id, row.created_at);
    const view = referenceView(db, row);
    audit(db, source, args.actor_id, null, view);
    return { ...view, created: true };
  }).immediate());
}

export function removeBugReference(db: Db, args: { source: BugRef; reference_id: string; actor_id: string }) {
  text(args.actor_id, "actor_id"); text(args.reference_id, "reference_id");
  return db.transaction(() => {
    const source = resolveBugRef(db, args.source, "source");
    requireOpenLedger(db, source.ref.ledger_id, {});
    const row = db.prepare("SELECT * FROM bug_references WHERE id=?").get(args.reference_id) as ReferenceRow | undefined;
    if (!row) return { reference_id: args.reference_id, removed: false };
    if (row.source_bug_uid !== source.uid) {
      throw new LedgerError("This reference is owned by a different source bug. Read that source before deciding on removal.", {
        code: "REFERENCE_WRONG_SOURCE", field: "source", retry: "after_refresh",
      });
    }
    const before = referenceView(db, row);
    db.prepare("DELETE FROM bug_references WHERE id=?").run(row.id);
    audit(db, source, args.actor_id, before, null);
    return { reference_id: row.id, removed: true };
  }).immediate();
}

function cursor(input: string | undefined, scope: string) {
  if (input === undefined) return;
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")); }
  catch { throw new LedgerError("Invalid bug-reference cursor. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor" }); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LedgerError("Invalid bug-reference cursor. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor" });
  }
  const value = parsed as Record<string, unknown>;
  if (value.version !== 1 || typeof value.scope !== "string" || typeof value.after !== "string"
    || typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint)) {
    throw new LedgerError("Invalid bug-reference cursor. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor" });
  }
  if (value.scope !== scope) throw new LedgerError("The cursor belongs to another bug or direction. Restart without a cursor.", { code: "CURSOR_MISMATCH", field: "cursor" });
  return { after: value.after, fingerprint: value.fingerprint };
}

export function listBugReferences(db: Db, args: BugRef & {
  direction?: "outgoing" | "incoming" | "all"; limit?: number; cursor?: string; max_chars?: number;
}) {
  if (args.direction !== undefined) text(args.direction, "direction");
  const direction = parseEnum(args.direction ?? "outgoing", ["outgoing", "incoming", "all"], "direction");
  const limit = bounded(args.limit, 100, 500, "limit");
  const budget = bounded(args.max_chars, MAX_FIELD_CHARS, MAX_FIELD_CHARS, "max_chars", 1000);
  return db.transaction(() => {
    const subject = resolveBugRef(db, args, "bug");
    const scope = JSON.stringify({ subject_uid: subject.uid, direction });
    const continuation = cursor(args.cursor, scope), after = continuation?.after;
    const where = direction === "outgoing" ? "source_bug_uid=?" : direction === "incoming" ? "target_bug_uid=?"
      : "(source_bug_uid=? OR target_bug_uid=?)";
    const params = direction === "all" ? [subject.uid, subject.uid] : [subject.uid];
    const hash = createHash("sha256"); let total = 0, position = 0;
    for (const row of db.prepare(`SELECT id FROM bug_references WHERE ${where} ORDER BY id`).iterate(...params) as Iterable<{ id: string }>) {
      hash.update(JSON.stringify(row.id)).update("\n"); total++;
      if (row.id === after) position = total;
    }
    const fingerprint = hash.digest("hex");
    if (continuation && continuation.fingerprint !== fingerprint) {
      throw new LedgerError("The matching references changed. Restart without a cursor.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" });
    }
    if (continuation && (position === 0 || position === total)) {
      throw new LedgerError("Invalid bug-reference cursor position. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
    }
    const rows = db.prepare(`SELECT * FROM bug_references WHERE ${where}${after === undefined ? "" : " AND id>?"} ORDER BY id LIMIT ?`)
      .iterate(...params, ...(after === undefined ? [] : [after]), limit + 1) as Iterable<ReferenceRow>;
    const references: ReturnType<typeof referenceView>[] = []; let serializedChars = 0, more = false;
    const reader = makeReferenceReader(db, "all");
    for (const row of rows) {
      if (references.length === limit) { more = true; break; }
      const view = referenceView(db, row, reader), length = JSON.stringify(view).length;
      if (references.length > 0 && serializedChars + length > budget) { more = true; break; }
      references.push(view); serializedChars += length;
    }
    return { ledger_id: subject.ref.ledger_id, bug_id: subject.ref.bug_id, direction, total, returned: references.length,
      references, serialized_chars: serializedChars, next_cursor: more ? encodeBoundedCursor({ version: 1, scope,
        fingerprint, after: references.at(-1)!.reference_id }) : null };
  }).deferred();
}
