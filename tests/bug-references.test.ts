import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, closeBug, closeLedger, createLedger } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { markDuplicate } from "../src/workflow.js";
import { addBugReference, listBugReferences, removeBugReference } from "../src/bug-references.js";
import { type BugRef } from "../src/identity.js";
import { LedgerError } from "../src/util.js";

let work: string, project: string, db: Db, second: Db;
let source: BugRef, target: BugRef, destination: string;

function report(ledger_id: string, title = "Synthetic report"): BugRef {
  const bug = addBug(db, { ledger_id, title, location: { path: "app.ts", start_line: 1 },
    code_path: "Read the fixture.", invariant: "The value is correct.", failure: "It is wrong.", evidence: "Fixture source.",
    reproduction: { steps: ["Read app.ts."], observed: "one", expected: "zero" }, smallest_safe_fix: "Correct the value.",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/references/1",
    verdict: "confirmed", verdict_rationale: "The fixture demonstrates the difference.", counter_evidence: "None in the fixture.",
  });
  return { ledger_id, bug_id: bug.bug_id };
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-bug-references-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  const database = join(work, "ledger.db"); db = openDb(database); second = openDb(database);
  const ledger = (name: string) => createLedger(db, { project_key: "references", repo_path: project, name }).ledger_id;
  source = report(ledger("source"), "Source report"); target = report(ledger("target"), "Target report"); destination = ledger("destination");
});
afterEach(() => { if (second?.open) second.close(); if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); });

function rows(table: string) { return db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all(); }
function state() { return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "bug_events", "bug_references"].map(table => [table, rows(table)]); }
function targetRows() {
  return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "bug_events", "attachments", "scan_targets", "lists", "ledger_notes"]
    .map(table => [table, db.prepare(`SELECT rowid,* FROM ${table} WHERE ${table === "ledgers" ? "id" : "ledger_id"}=? ORDER BY rowid`).all(target.ledger_id)]);
}
function unchanged(operation: () => unknown, code: string) {
  const before = state(); expect(operation).toThrowError(expect.objectContaining({ code })); expect(state()).toEqual(before);
}

describe("source-owned bug references", () => {
  it("references a sealed finding without changing any archived rows or bug revisions", () => {
    closeBug(db, { ...target, resolution: "fixed", actor_id: "resolver" }); closeLedger(db, { ledger_id: target.ledger_id });
    const archived = targetRows(), revisions = db.prepare("SELECT uid,revision FROM bugs ORDER BY uid").all();
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    expect(added).toMatchObject({ created: true, source: { ...source, title: "Source report" }, target: { ...target, title: "Target report" }, actor_id: "reviewer" });
    expect(targetRows()).toEqual(archived); expect(db.prepare("SELECT uid,revision FROM bugs ORDER BY uid").all()).toEqual(revisions);
    expect(listBugReferences(db, target).references).toEqual([]);
    expect(listBugReferences(db, { ...target, direction: "incoming" }).references).toEqual([{ reference_id: added.reference_id,
      source: { ...added.source, verdict: "confirmed", resolution: "open", actionable: true },
      target: { ...added.target, verdict: "confirmed", resolution: "fixed", actionable: false },
      actor_id: added.actor_id, created_at: added.created_at }]);
    const audit = db.prepare("SELECT actor,field,old_value,new_value FROM edit_log WHERE ledger_id=? AND field='bug_reference'").all(source.ledger_id);
    expect(audit).toHaveLength(1); expect(audit[0]).toMatchObject({ actor: "reviewer", field: "bug_reference", old_value: null });
    const payload = JSON.parse((audit[0] as { new_value: string }).new_value);
    expect(payload.reference_id).toBe(added.reference_id); expect(payload.target).toMatchObject(target);
    expect(removeBugReference(db, { source, reference_id: added.reference_id, actor_id: "cleaner" })).toEqual({ reference_id: added.reference_id, removed: true });
    expect(targetRows()).toEqual(archived);
    const removal = db.prepare("SELECT actor,old_value,new_value FROM edit_log WHERE ledger_id=? AND field='bug_reference' ORDER BY rowid DESC LIMIT 1").get(source.ledger_id);
    expect(removal).toMatchObject({ actor: "cleaner", new_value: null });
  });

  it("preserves the first attribution on duplicate creation and keeps opposite directions independent", () => {
    const first = addBugReference(db, { source, target, actor_id: "first" }), before = state();
    expect(addBugReference(second, { source, target, actor_id: "second" })).toEqual({ ...first, created: false }); expect(state()).toEqual(before);
    const reverse = addBugReference(db, { source: target, target: source, actor_id: "reverse" });
    expect(reverse.reference_id).not.toBe(first.reference_id);
    expect(listBugReferences(db, source)).toMatchObject({ direction: "outgoing", total: 1, returned: 1 });
    expect(listBugReferences(db, { ...source, direction: "incoming" }).references[0].reference_id).toBe(reverse.reference_id);
    expect(listBugReferences(db, { ...source, direction: "all" }).total).toBe(2);
  });

  it("does not flatten the selected target to its canonical duplicate root", () => {
    const canonical = report(destination, "Canonical report");
    markDuplicate(db, { ...target, canonical_bug_ref: canonical, expected_revision: 1, expected_target_revision: 1, actor_id: "deduper" });
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    expect(added.target).toMatchObject(target); expect(added.target.ledger_id).not.toBe(canonical.ledger_id);
    const row = db.prepare("SELECT target_bug_uid FROM bug_references WHERE id=?").get(added.reference_id);
    const uid = db.prepare("SELECT uid FROM bugs WHERE ledger_id=?").get(target.ledger_id) as { uid: string };
    expect(row).toEqual({ target_bug_uid: uid.uid });
  });

  it("follows moved targets and sources while rejecting stale addresses, then removes by stable ownership", () => {
    report(destination, "Reserve another local number");
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    const movedTarget = moveBug(db, { ...target, target_ledger_id: destination, expected_revision: 1, actor_id: "mover" });
    const movedSource = moveBug(db, { ...source, target_ledger_id: target.ledger_id, expected_revision: 1, actor_id: "mover" });
    const currentSource = { ledger_id: movedSource.ledger_id, bug_id: movedSource.bug_id };
    expect(listBugReferences(db, currentSource).references[0]).toMatchObject({ reference_id: added.reference_id,
      source: currentSource, target: { ledger_id: destination, bug_id: movedTarget.bug_id } });
    expect(listBugReferences(db, { ledger_id: destination, bug_id: movedTarget.bug_id, direction: "incoming" }).references[0])
      .toMatchObject({ reference_id: added.reference_id, source: currentSource, target: { ledger_id: destination, bug_id: movedTarget.bug_id } });
    unchanged(() => listBugReferences(db, source), "BUG_MOVED");
    unchanged(() => addBugReference(db, { source: currentSource, target, actor_id: "reviewer" }), "BUG_MOVED");
    expect(removeBugReference(db, { source: currentSource, reference_id: added.reference_id, actor_id: "reviewer" }).removed).toBe(true);
    expect(listBugReferences(db, currentSource).total).toBe(0);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rejects self references, missing owners and wrong-source removal without writing", () => {
    unchanged(() => addBugReference(db, { source, target: source, actor_id: "reviewer" }), "SELF_REFERENCE");
    unchanged(() => addBugReference(db, { source, target: { ledger_id: "missing", bug_id: "B-001" }, actor_id: "reviewer" }), "LEDGER_NOT_FOUND");
    unchanged(() => addBugReference(db, { source, target: { ...target, bug_id: "B-999" }, actor_id: "reviewer" }), "BUG_NOT_FOUND");
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    unchanged(() => removeBugReference(db, { source: target, reference_id: added.reference_id, actor_id: "reviewer" }), "REFERENCE_WRONG_SOURCE");
    const before = state();
    expect(removeBugReference(db, { source, reference_id: "BR-missing", actor_id: "reviewer" }).removed).toBe(false); expect(state()).toEqual(before);
    removeBugReference(db, { source, reference_id: added.reference_id, actor_id: "reviewer" });
    const removed = state(); expect(removeBugReference(db, { source, reference_id: added.reference_id, actor_id: "again" }).removed).toBe(false); expect(state()).toEqual(removed);
  });

  it("blocks new and repeated changes from sealed sources while retaining reads", () => {
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    closeBug(db, { ...source, resolution: "fixed", actor_id: "resolver" }); closeLedger(db, { ledger_id: source.ledger_id });
    unchanged(() => addBugReference(db, { source, target, actor_id: "reviewer" }), "LEDGER_CLOSED");
    unchanged(() => removeBugReference(db, { source, reference_id: added.reference_id, actor_id: "reviewer" }), "LEDGER_CLOSED");
    expect(listBugReferences(db, source).references[0].reference_id).toBe(added.reference_id);
  });

  it("bounds pages with a first-record exception and preserves every reference across continuations", () => {
    const expected = new Set<string>();
    for (let index = 0; index < 3; index++) {
      expected.add(addBugReference(db, { source, target: report(destination, `Target ${index} ${"x".repeat(1400)}`), actor_id: "reviewer" }).reference_id);
    }
    const actual: string[] = []; let cursor: string | undefined;
    do {
      const page = listBugReferences(db, { ...source, max_chars: 1000, ...(cursor === undefined ? {} : { cursor }) });
      expect(page.returned).toBe(1); expect(page.serialized_chars).toBe(JSON.stringify(page.references[0]).length); expect(page.serialized_chars).toBeGreaterThan(1000);
      actual.push(page.references[0].reference_id); cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);
    expect(new Set(actual)).toEqual(expected); expect(actual).toHaveLength(3);
  });

  it.each(["outgoing", "incoming", "all"] as const)("rejects unknown or terminal %s positions instead of skipping references", direction => {
    const owner = direction === "incoming" ? target : source;
    const args = { ...owner, direction };
    addBugReference(db, { source, target, actor_id: "reviewer" });
    const another = report(destination, "Another");
    addBugReference(db, { source: direction === "incoming" ? another : source,
      target: direction === "incoming" ? target : another, actor_id: "reviewer" });
    const outside = addBugReference(db, { source: target, target: another, actor_id: "reviewer" });
    const page = listBugReferences(db, { ...args, limit: 1 });
    const rest = listBugReferences(second, { ...args, cursor: page.next_cursor! });
    expect(rest).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    const original = JSON.parse(Buffer.from(page.next_cursor!, "base64url").toString());
    for (const after of ["missing", outside.reference_id, rest.references[0].reference_id]) {
      const cursor = Buffer.from(JSON.stringify({ ...original, after })).toString("base64url");
      expect(() => listBugReferences(db, { ...args, cursor })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
    }
  });

  it("binds cursors to the subject and direction and detects additions and removals", () => {
    const first = addBugReference(db, { source, target, actor_id: "reviewer" });
    addBugReference(db, { source, target: report(destination, "Another"), actor_id: "reviewer" });
    const page = listBugReferences(db, { ...source, limit: 1 }); expect(page.next_cursor).not.toBeNull();
    expect(() => listBugReferences(db, { ...source, direction: "incoming", cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => listBugReferences(db, { ...target, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    addBugReference(db, { source, target: report(destination, "New"), actor_id: "reviewer" });
    expect(() => listBugReferences(second, { ...source, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const updated = listBugReferences(db, { ...source, limit: 1 });
    removeBugReference(db, { source, reference_id: first.reference_id, actor_id: "reviewer" });
    expect(() => listBugReferences(db, { ...source, cursor: updated.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("keeps a continuation bound to the source UID after its ledger changes", () => {
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    const other = addBugReference(db, { source, target: report(destination, "Another target"), actor_id: "reviewer" });
    const first = listBugReferences(db, { ...source, limit: 1 });
    const moved = moveBug(db, { ...source, target_ledger_id: destination, expected_revision: 1, actor_id: "mover" });
    const current = { ledger_id: moved.ledger_id, bug_id: moved.bug_id };
    const secondPage = listBugReferences(db, { ...current, limit: 1, cursor: first.next_cursor! });
    expect(secondPage.next_cursor).toBeNull();
    expect(new Set([...first.references, ...secondPage.references].map(row => row.reference_id)))
      .toEqual(new Set([added.reference_id, other.reference_id]));
    expect(secondPage.references[0].source).toMatchObject(current);
  });

  it("rolls back reference additions and removals if their source audit cannot be saved", () => {
    db.exec("CREATE TRIGGER fail_reference_audit BEFORE INSERT ON edit_log WHEN NEW.field='bug_reference' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END");
    const before = state();
    expect(() => addBugReference(db, { source, target, actor_id: "reviewer" })).toThrow("fixture audit failure");
    expect(state()).toEqual(before);
    db.exec("DROP TRIGGER fail_reference_audit");
    const added = addBugReference(db, { source, target, actor_id: "reviewer" });
    db.exec("CREATE TRIGGER fail_reference_audit BEFORE INSERT ON edit_log WHEN NEW.field='bug_reference' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END");
    const present = state();
    expect(() => removeBugReference(db, { source, reference_id: added.reference_id, actor_id: "reviewer" })).toThrow("fixture audit failure");
    expect(state()).toEqual(present);
  });

  it("rejects invalid read limits, cursor shapes and actors without modifying records", () => {
    for (const limit of [0, -1, 1.5, NaN, Infinity, 501]) expect(() => listBugReferences(db, { ...source, limit })).toThrowError(LedgerError);
    for (const max_chars of [0, 999, 40001, NaN, Infinity]) expect(() => listBugReferences(db, { ...source, max_chars })).toThrowError(LedgerError);
    expect(() => listBugReferences(db, { ...source, cursor: "garbage" })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    unchanged(() => addBugReference(db, { source, target, actor_id: " " }), "INVALID_TEXT");
    unchanged(() => removeBugReference(db, { source, reference_id: " ", actor_id: "reviewer" }), "INVALID_TEXT");
  });
});
