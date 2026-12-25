import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { assignBugs, createLedgerIntent, reportBug, setBugWork } from "../src/workflow.js";

let db: Db;
let directory: string;
let ledgerId: string;

function report(title: string) {
  return reportBug(db, {
    ledger_id: ledgerId, title, location: { path: "app.ts", start_line: 1 },
    code_path: "read result", invariant: "zero", failure: "one", evidence: "read the source",
    reproduction: { steps: ["Read result."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/assign-bugs/1",
  }).bug_id;
}

function rows() {
  return db.prepare("SELECT seq,revision,assigned_to,work_state,blocking_reason FROM bugs WHERE ledger_id=? ORDER BY seq").all(ledgerId);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-assign-bugs-"));
  writeFileSync(join(directory, "app.ts"), "export const result = 1;\n");
  db = openDb(join(directory, "ledger.db"));
  ledgerId = createLedgerIntent(db, { project_key: "assign-bugs", repo_path: directory, name: "temporary fixture" }).ledger_id;
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("assign_bugs", () => {
  it("gives every listed bug the assignee and work state, and bumps only changed revisions", () => {
    const [a, b, c] = [report("a"), report("b"), report("c")];
    setBugWork(db, { ledger_id: ledgerId, bug_id: c, expected_revision: 1, actor_id: "lead", assigned_to: "agent-A", work_state: "in progress" });
    const result = assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", assigned_to: "agent-A", work_state: "in progress",
      bugs: [{ bug_id: a, expected_revision: 1 }, { bug_id: b, expected_revision: 1 }, { bug_id: c, expected_revision: 2 }] });
    expect(result.changed_count).toBe(2);
    expect(result.bugs.map(bug => [bug.bug_id, bug.revision, bug.changed])).toEqual([
      [a, 2, ["assigned_to", "work_state"]], [b, 2, ["assigned_to", "work_state"]], [c, 2, []]]);
    expect(rows()).toEqual([1, 2, 3].map(seq => expect.objectContaining({ seq, revision: 2, assigned_to: "agent-A", work_state: "in progress" })));
  });

  it("refuses the whole batch when any bug is stale, names every stale bug, and changes nothing", () => {
    const [a, b, c] = [report("a"), report("b"), report("c")];
    setBugWork(db, { ledger_id: ledgerId, bug_id: b, expected_revision: 1, actor_id: "other", work_state: "taken" });
    setBugWork(db, { ledger_id: ledgerId, bug_id: c, expected_revision: 1, actor_id: "other", work_state: "taken" });
    const before = rows();
    expect(() => assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", assigned_to: "agent-A",
      bugs: [{ bug_id: a, expected_revision: 1 }, { bug_id: b, expected_revision: 1 }, { bug_id: c, expected_revision: 1 }] }))
      .toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT", extra: expect.objectContaining({ stale_bugs: [
        { bug_id: b, expected_revision: 1, current_revision: 2 }, { bug_id: c, expected_revision: 1, current_revision: 2 }] }) }));
    expect(rows()).toEqual(before);
  });

  it("clears a field with null and keeps omitted fields", () => {
    const a = report("a");
    setBugWork(db, { ledger_id: ledgerId, bug_id: a, expected_revision: 1, actor_id: "lead", assigned_to: "x", work_state: "w", blocking_reason: "r" });
    assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", assigned_to: null, bugs: [{ bug_id: a, expected_revision: 2 }] });
    expect(rows()).toEqual([expect.objectContaining({ assigned_to: null, work_state: "w", blocking_reason: "r", revision: 3 })]);
  });

  it("refuses an empty change, a repeated bug, an unknown bug and an empty list without writing", () => {
    const a = report("a");
    const before = rows();
    expect(() => assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", bugs: [{ bug_id: a, expected_revision: 1 }] }))
      .toThrowError(expect.objectContaining({ code: "EMPTY_CHANGE_SET" }));
    expect(() => assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", assigned_to: "x",
      bugs: [{ bug_id: a, expected_revision: 1 }, { bug_id: a, expected_revision: 1 }] }))
      .toThrowError(expect.objectContaining({ code: "DUPLICATE_BUG_IN_BATCH" }));
    expect(() => assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", assigned_to: "x",
      bugs: [{ bug_id: a, expected_revision: 1 }, { bug_id: "B-999", expected_revision: 1 }] })).toThrow();
    expect(() => assignBugs(db, { ledger_id: ledgerId, actor_id: "lead", assigned_to: "x", bugs: [] }))
      .toThrowError(expect.objectContaining({ code: "INVALID_BATCH" }));
    expect(rows()).toEqual(before);
  });
});
