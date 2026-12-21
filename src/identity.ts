import type { Db } from "./db.js";
import { LedgerError, formatBugId, parseBugId } from "./util.js";

export interface BugRef { ledger_id: string; bug_id: string }
export const BUG_NOTE_ID_PATTERN = /^N-[a-f0-9]{32}$/;

export function normalizeBugPrefix(value: string): string {
  const prefix = typeof value === "string" ? value.trim() : "";
  if (prefix.length > 32 || !/^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/.test(prefix)) {
    throw new LedgerError("bug_prefix must contain at most 32 ASCII letters, digits, and separating hyphens, starting with a letter.", {
      code: "INVALID_BUG_PREFIX", field: "bug_prefix", example: { bug_prefix: "REVIEW-OCT25" },
    });
  }
  return prefix.toUpperCase();
}

export function canonicalReference(value: string): { id: string; seq?: number } {
  const input = value.trim();
  const match = /^B-(.+)-(\d+)$/i.exec(input);
  if (match) {
    let prefix: string;
    try { prefix = normalizeBugPrefix(match[1]); }
    catch (error) {
      if (!(error instanceof LedgerError) || error.code !== "INVALID_BUG_PREFIX") throw error;
      throw new LedgerError(`Invalid bug id: "${value}". The audit prefix must follow the ASCII prefix rules.`, {
        code: "INVALID_BUG_ID", field: "bug_id", example: { bug_id: "B-REVIEW-OCT25-001" },
      });
    }
    const seq = parseBugId(match[2]);
    return { id: `B-${prefix}-${String(seq).padStart(3, "0")}` };
  }
  const seq = parseBugId(input);
  return { id: formatBugId(seq), seq };
}

export function isBugReference(value: string): boolean {
  try { canonicalReference(value); return true; } catch { return false; }
}

export function isCanonicalPublicBugId(value: string): boolean {
  try {
    const reference = canonicalReference(value);
    return reference.seq === undefined && reference.id === value;
  } catch { return false; }
}

export function publicBugId(db: Db, ledgerId: string, seq: number): string {
  const row = db.prepare("SELECT public_id FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq) as { public_id: string | null } | undefined;
  if (row) return row.public_id ?? formatBugId(seq);
  const moved = db.prepare(`SELECT b.public_id FROM bug_move_aliases a JOIN bugs b ON b.uid=a.bug_uid
    WHERE a.source_ledger_id=? AND a.source_seq=?`).get(ledgerId, seq) as { public_id: string | null } | undefined;
  if (moved?.public_id) return moved.public_id;
  return formatBugId(seq);
}

type Locator = { ledger_id: string; seq: number; public_id: string | null; uid: string };

export function bugNotFoundError(ledgerId: string, bugId: string): LedgerError {
  return new LedgerError(
    `No bug ${bugId} exists in ledger "${ledgerId}". Use list_bugs with this ledger_id and actionable_only:false to discover available IDs, including refuted and closed findings. Copy a returned ID; do not predict a bug number.`,
    {
      code: "BUG_NOT_FOUND", field: "bug_id", retry: "after_refresh",
      extra: { bug_id: bugId, ledger_id: ledgerId, suggested_tools: ["list_bugs"] },
      example: { tool: "list_bugs", arguments: { ledger_id: ledgerId, actionable_only: false } },
    },
  );
}

function movedError(ref: string, current: Locator): never {
  const currentId = current.public_id ?? formatBugId(current.seq);
  throw new LedgerError(`Bug ${ref} moved. Read ${currentId} in ledger ${current.ledger_id} before a new write. To recover a lost reply, retry the original arguments. Switching ledgers starts a new write even with the same request_id.`, {
    code: "BUG_MOVED", field: "bug_id", retry: "after_refresh",
    extra: { current_ledger_id: current.ledger_id, current_bug_id: currentId, suggested_tools: ["get_bugs"] },
  });
}

/** Resolve only within the requested ledger. Moved addresses never redirect a write. */
export function resolveBugSeq(db: Db, ledgerId: string, bugId: string): number {
  const ref = canonicalReference(bugId);
  const row = (ref.seq === undefined
    ? db.prepare("SELECT seq,public_id FROM bugs WHERE ledger_id=? AND public_id=?").get(ledgerId, ref.id)
    : db.prepare("SELECT seq,public_id FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, ref.seq)) as { seq: number; public_id: string | null } | undefined;
  if (row) {
    if (ref.seq !== undefined && row.public_id !== null) {
      throw new LedgerError(`Use the complete bug id ${row.public_id}, including its audit prefix.`, {
        code: "INVALID_BUG_ID", field: "bug_id", extra: { expected_bug_id: row.public_id },
      });
    }
    return row.seq;
  }
  const moved = db.prepare(`SELECT b.ledger_id,b.seq,b.public_id,b.uid FROM bug_move_aliases a
    JOIN bugs b ON b.uid=a.bug_uid WHERE a.source_ledger_id=? AND a.alias_id=?`).get(ledgerId, ref.id) as Locator | undefined;
  if (moved) movedError(ref.id, moved);
  if (ref.seq === undefined) {
    const elsewhere = db.prepare("SELECT ledger_id,seq,public_id,uid FROM bugs WHERE public_id=?").get(ref.id) as Locator | undefined;
    if (elsewhere) {
      if (db.prepare("SELECT 1 FROM bug_move_aliases WHERE source_ledger_id=? AND bug_uid=?").get(ledgerId, elsewhere.uid)) movedError(ref.id, elsewhere);
      throw new LedgerError("The prefixed bug id belongs to a different ledger. Check the returned current_ledger_id and current_bug_id, then refresh the record before deciding whether to retry.", {
        code: "BUG_WRONG_LEDGER", field: "ledger_id", retry: "after_refresh",
        extra: { current_ledger_id: elsewhere.ledger_id, current_bug_id: ref.id },
      });
    }
    throw bugNotFoundError(ledgerId, ref.id);
  }
  return ref.seq;
}

export function resolveBugRef(db: Db, reference: BugRef, field: string): { uid: string; seq: number; ref: BugRef } {
  if (!reference || typeof reference !== "object" || Array.isArray(reference) || typeof reference.ledger_id !== "string"
    || !reference.ledger_id.trim() || typeof reference.bug_id !== "string" || !reference.bug_id.trim()) {
    throw new LedgerError(`${field} requires ledger_id and bug_id.`, { code: "INVALID_BUG_REF", field });
  }
  try {
    if (!db.prepare("SELECT 1 FROM ledgers WHERE id=?").get(reference.ledger_id)) {
      throw new LedgerError(`No ledger with id "${reference.ledger_id}".`, { code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh" });
    }
    const seq = resolveBugSeq(db, reference.ledger_id, reference.bug_id);
    const row = db.prepare("SELECT uid,public_id FROM bugs WHERE ledger_id=? AND seq=?").get(reference.ledger_id, seq) as { uid: string | null; public_id: string | null } | undefined;
    if (!row) throw bugNotFoundError(reference.ledger_id, reference.bug_id);
    if (typeof row.uid !== "string" || row.uid.length === 0) throw new LedgerError("The selected bug has no valid stable identity.", { code: "DUPLICATE_GRAPH_INVALID" });
    return { uid: row.uid, seq, ref: { ledger_id: reference.ledger_id, bug_id: row.public_id ?? formatBugId(seq) } };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    throw new LedgerError(error.message, { code: error.code, retry: error.retry, field,
      allowed: error.allowed, example: error.example, extra: { ...error.extra, bug_ref: reference } });
  }
}

export function nextBugSeq(db: Db, ledgerId: string): number {
  const row = db.prepare(`SELECT COALESCE(MAX(value),0) AS maximum FROM (
    SELECT MAX(seq) AS value FROM bugs WHERE ledger_id=?
    UNION ALL SELECT MAX(source_seq) FROM bug_move_aliases WHERE source_ledger_id=?
  )`).get(ledgerId, ledgerId) as { maximum: number };
  const next = row.maximum + 1;
  if (!Number.isSafeInteger(next) || next < 1) throw new LedgerError("The next bug id is outside the supported safe-integer range.");
  return next;
}
