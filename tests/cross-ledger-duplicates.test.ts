import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { isCanonicalPublicBugId, type BugRef } from "../src/identity.js";
import { addBug, closeBug, closeLedger, createLedger, editBug, findDuplicateCandidates, findSimilarBugs, getBug, getBugsByReference, hotspots, ledgerDetail, listBugs, projectSummary, remainingWork, summarizeLedgers } from "../src/ops.js";
import { correctBug, markDuplicate } from "../src/workflow.js";
import { moveBug } from "../src/extended-ops.js";

let db: Db, second: Db | undefined, work: string, path: string, counter: number;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-global-duplicates-")); path = join(work, "ledger.db");
  writeFileSync(join(work, "app.ts"), "const value = input + 1;\n"); db = openDb(path); counter = 0;
});
afterEach(() => { vi.restoreAllMocks(); second?.close(); second = undefined; db.close(); rmSync(work, { recursive: true, force: true }); });
function ledger() { return createLedger(db, { project_key: "duplicates", repo_path: work, name: `run-${++counter}` }).ledger_id; }
function bug(ledgerId = ledger()): BugRef {
  const report = addBug(db, { ledger_id: ledgerId, title: "wrong increment", location: { path: "app.ts", start_line: 1 },
    actor_id: "finder", code_path: "input + 1", invariant: "return input", failure: "increments input", evidence: "adds one",
    reproduction: { steps: ["evaluate input 1"], observed: "2", expected: "1" }, smallest_safe_fix: "remove increment",
    severity: "high", confidence: "high", categories: ["logic_bug"], verdict: "confirmed", verdict_rationale: "read expression", counter_evidence: "none" });
  return { ledger_id: ledgerId, bug_id: report.bug_id };
}
function view(ref: BugRef) { return getBug(db, { ...ref, check_files: false, include_history: true }); }
function uid(ref: BugRef) { return (db.prepare("SELECT uid FROM bugs WHERE ledger_id=? AND seq=?").get(ref.ledger_id, Number(ref.bug_id.slice(2))) as { uid: string }).uid; }
function edge(ref: BugRef) { return db.prepare("SELECT revision,duplicate_of_uid,legacy_duplicate_of_seq FROM bugs WHERE uid=?").get(uid(ref)); }
function mark(source: BugRef, target: BugRef, sourceRevision = 1, targetRevision = 1, connection = db) {
  return markDuplicate(connection, { ...source, canonical_bug_ref: target, expected_revision: sourceRevision, expected_target_revision: targetRevision, actor_id: "reviewer" });
}

describe("authoritative global duplicate graph", () => {
  it.each([false, true])("rejects foreign-key-consistent BLOB identities without looping, cycle=%s", cycle => {
    const source = bug(), target = bug(), sourceUid = uid(source), targetUid = uid(target);
    const sourceBlob = Buffer.from("source uid"), targetBlob = Buffer.from("target uid");
    db.transaction(() => {
      db.prepare("UPDATE bug_events SET bug_uid=NULL").run();
      db.prepare("UPDATE bugs SET uid=? WHERE uid=?").run(targetBlob, targetUid);
      if (cycle) db.prepare("UPDATE bugs SET uid=? WHERE uid=?").run(sourceBlob, sourceUid);
      db.prepare("UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=?").run(targetBlob, source.ledger_id);
      if (cycle) db.prepare("UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=?").run(sourceBlob, target.ledger_id);
      db.prepare("UPDATE bug_events SET bug_uid=(SELECT uid FROM bugs WHERE bugs.ledger_id=bug_events.ledger_id AND bugs.seq=bug_events.bug_seq)").run();
    })();
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const prepare = db.prepare.bind(db); let graphReads = 0;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes("duplicate_of_uid FROM bugs WHERE uid=?")) {
        const get = statement.get;
        statement.get = ((...args: unknown[]) => {
          // An implementation without the type guard must fail promptly rather
          // than hanging the runner on newly allocated Buffer identities.
          if (++graphReads > 6) throw new Error("Malformed graph traversal did not terminate.");
          return Reflect.apply(get, statement, args);
        }) as typeof statement.get;
      }
      return statement;
    });
    expect(() => view(source)).toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
    expect(graphReads).toBeLessThanOrEqual(2);
  });
  it.each([
    ["B-AUDIT-001", true], ["B-AUDIT-1", false], ["b-audit-001", false],
    ["B-001", false], ["B001", false], [" B-AUDIT-001", false],
  ])("validates stored public spelling %s", (value, valid) => {
    expect(isCanonicalPublicBugId(value as string)).toBe(valid);
  });
  it("disambiguates identical local IDs and excludes external-root aliases from selected actionable work", () => {
    const source = bug(), target = bug(); expect(source.bug_id).toBe(target.bug_id);
    expect(mark(source, target)).toMatchObject({ revision: 2, canonical_bug_ref: target });
    expect(view(source).duplicate_of).toEqual(target); expect(view(target).revision).toBe(1);
    expect(listBugs(db, { ledger_id: source.ledger_id, actionable_only: false }).bugs[0]).toHaveProperty("canonical_bug_ref", target);
    expect(listBugs(db, { ledger_id: source.ledger_id }).total).toBe(0);
    expect(ledgerDetail(db, source).buckets).toMatchObject({ actionable_open: 0, duplicate: 1 });
    expect(summarizeLedgers(db, { ledger_ids: [source.ledger_id] }).counts).toMatchObject({ total: 1, actionable_open: 0 });
    expect(projectSummary(db, { project_key: "duplicates" }).actionable_bugs).toBe(1);
    expect(remainingWork(db, { ledger_id: source.ledger_id }).total).toBe(0);
    expect(hotspots(db, { ledger_id: source.ledger_id, group_by: "file" }).top).toEqual([]);
    expect(findSimilarBugs(db, { ledger_id: source.ledger_id }).pairs).toEqual([]);
    expect(findDuplicateCandidates(db, { ledger_id: source.ledger_id }).clusters).toEqual([]);
    expect(closeLedger(db, source)).toMatchObject({ status: "closed" });
    expect(getBugsByReference(db, { references: [source, target], check_files: false }).bugs[0].duplicate_of).toEqual(target);
  });
  it("preserves direct edges and history on same-root no-ops and restores chains after clearing", () => {
    const root = bug(), alias = bug(), source = bug(), next = bug(); mark(alias, root); mark(source, alias, 1, 2);
    const before = view(source); mark(root, next); expect(view(source).duplicate_of).toEqual(next);
    expect(mark(source, next, 2)).toMatchObject({ revision: 2, canonical_bug_ref: next });
    expect(edge(source)).toMatchObject({ revision: 2, duplicate_of_uid: uid(alias) }); expect(view(source).history).toEqual(before.history);
    expect(() => mark(source, alias, 2, 1)).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT", field: "expected_target_revision" }));
    correctBug(db, { ...root, expected_revision: 2, actor_id: "admin", override_reason: "incorrect assertion", changes: { duplicate_of: null } });
    expect(view(source).duplicate_of).toEqual(root); expect(edge(source)).toMatchObject({ revision: 2, duplicate_of_uid: uid(alias) });
  });
  it("enforces source and selected target revisions on repeats, direct edits and administrative corrections", () => {
    const source = bug(), target = bug();
    expect(() => markDuplicate(db, { ...source, expected_revision: 1, expected_target_revision: 1, actor_id: "a", canonical_bug_ref: null } as unknown as Parameters<typeof markDuplicate>[1]))
      .toThrowError(expect.objectContaining({ code: "INVALID_BUG_REF", field: "canonical_bug_ref" }));
    expect(() => correctBug(db, { ...source, expected_revision: 1, expected_target_revision: 1, actor_id: "a", override_reason: "no target", changes: { duplicate_of: null } }))
      .toThrowError(expect.objectContaining({ field: "expected_target_revision" }));
    expect(() => editBug(db, { ...source, actor_id: "a", duplicate_of: target })).toThrowError(expect.objectContaining({ field: "expected_revision" }));
    expect(() => editBug(db, { ...source, actor_id: "a", duplicate_of: target, expected_revision: 1 })).toThrowError(expect.objectContaining({ field: "expected_target_revision" }));
    expect(editBug(db, { ...source, actor_id: "a", duplicate_of: target, expected_revision: 1, expected_target_revision: 1 })).toMatchObject({ revision: 2 });
    expect(() => mark(source, target, 1)).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT", field: "expected_revision" }));
    correctBug(db, { ...target, expected_revision: 1, actor_id: "admin", override_reason: "new evidence", changes: { title: "updated" } });
    expect(() => mark(source, target, 2, 1)).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT", field: "expected_target_revision", extra: expect.objectContaining({ bug_ref: target }) }));
    expect(() => correctBug(db, { ...source, expected_revision: 2, expected_target_revision: 1, actor_id: "admin", override_reason: "retry", changes: { duplicate_of: target } })).toThrowError(expect.objectContaining({ field: "expected_target_revision" }));
    expect(correctBug(db, { ...source, expected_revision: 2, actor_id: "admin", override_reason: "clear and revise", changes: { duplicate_of: null, title: "corrected", invariant: "new invariant" } })).toMatchObject({ revision: 3 });
    expect(view(target).revision).toBe(2);
  });
  it("serializes opposite assertions across two connections and refuses forced cycles through an existing alias", () => {
    const a = bug(), b = bug(), c = bug(); second = openDb(path, { initialize: false }); mark(a, b, 1, 1, second);
    expect(() => mark(b, a, 1, 1)).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT", field: "expected_target_revision" }));
    expect(() => mark(b, a, 1, 2)).toThrowError(expect.objectContaining({ code: "DUPLICATE_CYCLE" })); mark(c, a, 1, 2);
    expect(() => correctBug(db, { ...a, expected_revision: 2, expected_target_revision: 2, actor_id: "admin", override_reason: "cannot force cycle", changes: { duplicate_of: c } })).toThrowError(expect.objectContaining({ code: "DUPLICATE_CYCLE", field: "changes.duplicate_of" }));
    expect(edge(a)).toMatchObject({ revision: 2, duplicate_of_uid: uid(b) }); expect(edge(b)).toMatchObject({ revision: 1, duplicate_of_uid: null });
  });
  it("allows a sealed target and closed-bug no-op but rejects a sealed source outside correction", () => {
    const source = bug(), target = bug(); closeBug(db, { ...target, actor_id: "closer", resolution: "fixed" }); closeLedger(db, target); mark(source, target);
    correctBug(db, { ...source, expected_revision: 2, actor_id: "admin", override_reason: "historical fix", changes: { resolution: "fixed" } });
    expect(mark(source, target, 3)).toMatchObject({ revision: 3 }); closeLedger(db, source);
    expect(() => mark(source, target, 3)).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(correctBug(db, { ...source, expected_revision: 3, actor_id: "admin", override_reason: "clear classification", changes: { duplicate_of: null } })).toMatchObject({ revision: 4 });
  });
  it("follows moved roots and aliases, preserves incoming edges, and rejects stale source and target addresses", () => {
    const root = bug(), alias = bug(), source = bug(); mark(alias, root); mark(source, alias, 1, 2);
    const sourceUid = uid(source), aliasUid = uid(alias), rootUid = uid(root);
    const rootMove = moveBug(db, { ...root, target_ledger_id: ledger(), expected_revision: 1, actor_id: "mover" });
    const movedRoot = { ledger_id: rootMove.ledger_id, bug_id: rootMove.bug_id }; expect(view(source).duplicate_of).toEqual(movedRoot);
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE uid=?").get(aliasUid)).toEqual({ duplicate_of_uid: rootUid });
    const aliasMove = moveBug(db, { ...alias, target_ledger_id: ledger(), expected_revision: 2, actor_id: "mover" });
    const movedAlias = { ledger_id: aliasMove.ledger_id, bug_id: aliasMove.bug_id };
    expect(db.prepare("SELECT duplicate_of_uid,revision FROM bugs WHERE uid=?").get(sourceUid)).toEqual({ duplicate_of_uid: aliasUid, revision: 2 });
    expect(() => mark(source, alias, 2, 3)).toThrowError(expect.objectContaining({ code: "BUG_MOVED", field: "canonical_bug_ref" }));
    expect(() => mark(alias, movedRoot, 3, 2)).toThrowError(expect.objectContaining({ code: "BUG_MOVED", field: "bug_id" }));
    expect(mark(source, movedAlias, 2, 3)).toMatchObject({ revision: 2, canonical_bug_ref: movedRoot });
  });
  it("keeps old numeric history and records new UID and event-time address JSON", () => {
    const source = bug(), target = bug(), targetUid = uid(target);
    db.prepare("INSERT INTO edit_log VALUES (?,?,?,'old','duplicate_of','7','9',0,NULL)").run(source.ledger_id, 1, "2000-01-01T00:00:00Z");
    const old = db.prepare("SELECT * FROM edit_log").all(); mark(source, target);
    const entry = db.prepare("SELECT old_value,new_value FROM edit_log WHERE field='duplicate_of_uid'").get() as { old_value: string | null; new_value: string };
    expect(entry.old_value).toBeNull(); expect(JSON.parse(entry.new_value)).toEqual({ uid: targetUid, bug_ref: target });
    expect(db.prepare("SELECT * FROM edit_log WHERE field='duplicate_of'").all()).toEqual(old);
    expect(view(source).history).toContainEqual(expect.objectContaining({ field: "duplicate_of", old_value: "7", new_value: "9", legacy_reference: true }));
    moveBug(db, { ...target, target_ledger_id: ledger(), expected_revision: 1, actor_id: "mover" });
    expect(db.prepare("SELECT new_value FROM edit_log WHERE field='duplicate_of_uid'").get()).toEqual({ new_value: entry.new_value });
  });
  it("ignores frozen numeric evidence and rejects corrupt graph cycles and terminal addresses", () => {
    const source = bug(), target = bug(); db.prepare("UPDATE bugs SET legacy_duplicate_of_seq=999 WHERE uid=?").run(uid(source));
    expect(listBugs(db, { ledger_id: source.ledger_id }).total).toBe(1); expect(view(source).duplicate_of).toBeNull();
    mark(source, target); const targetUid = uid(target); db.prepare("UPDATE bugs SET public_id='B-bad-1' WHERE uid=?").run(targetUid);
    expect(() => view(source)).toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
    db.prepare("UPDATE bugs SET public_id=NULL,duplicate_of_uid=? WHERE uid=?").run(uid(source), targetUid);
    expect(() => view(source)).toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
  });
  it("rejects a terminal unsafe sequence even when reached by a valid UID", () => {
    const source = bug(), target = bug(); mark(source, target);
    db.pragma("foreign_keys = OFF");
    db.exec("DROP TRIGGER bugs_safe_seq_update");
    db.prepare("UPDATE bugs SET seq=9007199254740992 WHERE uid=?").run(uid(target));
    expect(() => view(source)).toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
  });
});
