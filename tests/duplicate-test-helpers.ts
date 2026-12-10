import type { Db } from "../src/db.js";

// Legacy tests supply a fresh observation for their setup writes. Tests of stale
// preconditions use explicit revisions and call the implementation directly.
export function duplicateRevision(db: Db, ledgerId: string, bugId: string): number {
  const seq = Number(bugId.split("-").at(-1));
  const row = db.prepare("SELECT revision FROM bugs WHERE ledger_id=? AND (public_id=? OR (public_id IS NULL AND seq=?))")
    .get(ledgerId, bugId, seq) as { revision: number } | undefined;
  return row?.revision ?? 1;
}

export function duplicateEditArgs(db: Db, ledgerId: string, bugId: string, target: string | null) {
  return { duplicate_of: target === null ? null : { ledger_id: ledgerId, bug_id: target },
    expected_revision: duplicateRevision(db, ledgerId, bugId),
    ...(target === null ? {} : { expected_target_revision: duplicateRevision(db, ledgerId, target) }) };
}
