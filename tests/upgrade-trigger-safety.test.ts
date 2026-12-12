import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertUpgradeBackfillsSafe, openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, createLedger } from "../src/ops.js";

// An upgrade to the current schema fills in bug_notes.note_id. A custom trigger
// that fires on that change could alter records, so anything unclear is refused.
let work: string, db: Db;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-trigger-safety-"))); writeFileSync(join(work, "a.ts"), "1\n");
  db = openDb(join(work, "l.db")); const ledger_id = createLedger(db, { project_key: "p", repo_path: work, name: "n" }).ledger_id;
  const { bug_id } = addBug(db, { ledger_id, title: "t", location: { path: "a.ts", start_line: 1, end_line: 1 }, code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "a", model: "synthetic/u/1" });
  appendBugNote(db, { ledger_id, bug_id, text: "n", actor_id: "a" });
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const body = "BEGIN SELECT 1; END";
const check = (head: string) => { db.exec(`CREATE TRIGGER ${head} ON bug_notes ${body}`); return () => assertUpgradeBackfillsSafe(db, 19); };

describe("custom triggers before an upgrade", () => {
  it.each(["mine BEFORE INSERT", "mine AFTER DELETE", "mine INSERT", "mine AFTER UPDATE OF actor", "mine UPDATE OF actor, text",
    'IF NOT EXISTS "my trigger" AFTER UPDATE OF "actor"', "main.mine AFTER UPDATE OF [actor]", "'mine' AFTER UPDATE OF `actor`", "mine /* note_id */ AFTER UPDATE OF actor -- note_id\n"])("allows one that cannot fire: %s", head => { expect(check(head)).not.toThrow(); });

  it.each(["mine BEFORE UPDATE", "mine UPDATE", "mine AFTER UPDATE OF note_id", "mine UPDATE OF actor, NOTE_ID", 'mine AFTER UPDATE OF "note_id"', "mine AFTER UPDATE OF [Note_Id], actor",
    'main."update of actor" AFTER UPDATE', "mine AFTER /* INSERT */ UPDATE"])("refuses one that can: %s", head => {
    expect(check(head)).toThrow(/^Cannot upgrade safely: custom trigger ".*" on "bug_notes" can fire during a schema backfill\./);
  });

  it("ignores triggers on tables the upgrade leaves alone, and all triggers when there is nothing to fill in", () => {
    db.exec(`CREATE TRIGGER other AFTER UPDATE ON ledgers ${body}`); expect(() => assertUpgradeBackfillsSafe(db, 19)).not.toThrow();
    const unsafe = check("mine AFTER UPDATE"); expect(unsafe).toThrow(); db.prepare("DELETE FROM bug_notes").run(); expect(unsafe).not.toThrow();
  });

  it("checks the tables each older version fills in", () => {
    db.prepare("DELETE FROM bug_notes").run();
    db.exec("ALTER TABLE bugs ADD COLUMN duplicate_of INTEGER"); // Schema 16 removed this column.
    db.exec(`CREATE TRIGGER on_bug AFTER UPDATE OF uid ON bugs ${body}`);
    expect(() => assertUpgradeBackfillsSafe(db, 14)).toThrow(/on_bug/); expect(() => assertUpgradeBackfillsSafe(db, 15)).not.toThrow();
    db.exec(`DROP TRIGGER on_bug; CREATE TRIGGER on_edge AFTER UPDATE OF duplicate_of_uid ON bugs ${body}`);
    expect(() => assertUpgradeBackfillsSafe(db, 15)).not.toThrow();
    db.pragma("foreign_keys = OFF"); db.prepare("UPDATE bugs SET duplicate_of=1").run();
    expect(() => assertUpgradeBackfillsSafe(db, 15)).toThrow(/on_edge/); expect(() => assertUpgradeBackfillsSafe(db, 16)).not.toThrow();
    db.exec(`DROP TRIGGER on_edge; CREATE TRIGGER on_event AFTER UPDATE OF bug_uid ON bug_events ${body}`);
    expect(() => assertUpgradeBackfillsSafe(db, 14)).toThrow(/on_event/); expect(() => assertUpgradeBackfillsSafe(db, 13)).not.toThrow();
  });
});
