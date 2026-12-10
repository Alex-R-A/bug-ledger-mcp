import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addBug, appendBugNote, closeBug, createLedger, editBug, findLedgers, getBug, getBugsBatch, listBugs,
} from "../src/ops.js";
import { formatBugId } from "../src/util.js";

let db: Db;
let work: string;
let project: string;

const BUG_FIELDS = {
  title: "t", code_path: "c", invariant: "inv", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "fix",
  severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "finder-1",
};

function makeLedger(tags: string[] = [], name = "run"): string {
  // Names are unique per project; callers creating several pass distinct names.
  return createLedger(db, { project_key: "test_project", repo_path: project, name, tags, model: "test-model-1" }).ledger_id as string;
}

function add(ledgerId: string) {
  return addBug(db, { ledger_id: ledgerId, location: { path: "src/app.ts", start_line: 1, end_line: 2 }, ...BUG_FIELDS, model: "finder-model" });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-shape-"));
  project = join(work, "proj");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
  db = openDb(join(work, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("record shapes and attribution", () => {
  it("ledger record carries creator model, ISO timestamp, and tags", () => {
    const rec = createLedger(db, { project_key: "test_project", repo_path: project, name: "n", tags: ["audit"], model: "opus-x" }) as Record<string, unknown>;
    expect(rec.project_key).toBe("test_project");
    expect(rec.repo_path).toBe(realpathSync.native(project));
    expect(rec.creator_model).toBe("opus-x");
    expect(rec.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(rec.tags).toEqual(["audit"]);
  });

  it("reporter, verifier, and resolver attribution flow through the lifecycle", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "verifier-9", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "fixer-4" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as {
      reporter: { actor_id: string; model: string };
      verifier: { actor_id: string; at: string };
      resolver: { actor_id: string; at: string };
    };
    expect(bug.reporter).toEqual({ actor_id: "finder-1", model: "finder-model" });
    expect(bug.verifier.actor_id).toBe("verifier-9");
    expect(bug.resolver.actor_id).toBe("fixer-4");
  });

  it("verifier and resolver are null before their phases", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { verifier: unknown; resolver: unknown };
    expect(bug.verifier).toBeNull();
    expect(bug.resolver).toBeNull();
  });

  it("self_verified flags a bug whose verifier is its reporter, via record and list filter", () => {
    const l = makeLedger();
    const selfId = add(l).bug_id as string; // reporter finder-1
    const otherId = add(l).bug_id as string; // reporter finder-1
    const pendingId = add(l).bug_id as string; // never verified
    // Same actor reports and verifies: the rubber-stamp signature.
    editBug(db, { ledger_id: l, bug_id: selfId, actor_id: "finder-1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    // Independently verified by a different actor.
    editBug(db, { ledger_id: l, bug_id: otherId, actor_id: "reviewer-2", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });

    const self = getBug(db, { ledger_id: l, bug_id: selfId }) as { self_verified: boolean };
    const other = getBug(db, { ledger_id: l, bug_id: otherId }) as { self_verified: boolean };
    const pending = getBug(db, { ledger_id: l, bug_id: pendingId }) as { self_verified: boolean };
    expect(self.self_verified).toBe(true);
    expect(other.self_verified).toBe(false);
    expect(pending.self_verified).toBe(false);

    const onlySelf = listBugs(db, { ledger_id: l, self_verified: true, actionable_only: false }) as {
      bugs: { bug_id: string; self_verified: boolean }[];
    };
    expect(onlySelf.bugs.map((b) => b.bug_id)).toEqual([selfId]);
    expect(onlySelf.bugs[0].self_verified).toBe(true);

    // Complement: a different verifier and a still-pending bug are both not self-verified.
    const notSelf = listBugs(db, { ledger_id: l, self_verified: false, actionable_only: false }) as {
      bugs: { bug_id: string }[];
    };
    expect(notSelf.bugs.map((b) => b.bug_id).sort()).toEqual([otherId, pendingId].sort());
  });

  it("canonical claim fields round-trip and carry no legacy aliases", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as Record<string, unknown>;
    expect(bug.code_path).toBe("c");
    expect(bug.invariant).toBe("inv");
    expect(bug.failure).toBe("f");
    expect(bug.smallest_safe_fix).toBe("fix");
    expect(bug.reproduction).toEqual({ steps: ["s"], observed: "o", expected: "x" });
    for (const k of ["issue", "why_bug", "repro_steps", "expected_behavior", "suggested_fix"]) {
      expect(k in bug).toBe(false);
    }
  });

  it("bug id formatting pads to three digits and grows beyond", () => {
    expect(formatBugId(7)).toBe("B-007");
    expect(formatBugId(10)).toBe("B-010");
    expect(formatBugId(1000)).toBe("B-1000");
    const l = makeLedger();
    let last = "";
    for (let i = 0; i < 10; i++) last = add(l).bug_id as string;
    expect(last).toBe("B-010");
  });
});

describe("notes and history", () => {
  it("notes preserve insertion order with actor and timestamp", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    appendBugNote(db, { ledger_id: l, bug_id: id, text: "first note", actor_id: "a1" });
    appendBugNote(db, { ledger_id: l, bug_id: id, text: "second note", actor_id: "a2" });
    appendBugNote(db, { ledger_id: l, bug_id: id, text: "third note", actor_id: "a3" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { notes: { text: string; actor: string; created_at: string }[] };
    expect(bug.notes.map((n) => n.text)).toEqual(["first note", "second note", "third note"]);
    expect(bug.notes[0].actor).toBe("a1");
  });

  it("history is absent without the flag and ordered with it", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low" });
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "high" });
    const plain = getBug(db, { ledger_id: l, bug_id: id }) as Record<string, unknown>;
    expect(plain.history).toBeUndefined();
    const withHist = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as { history: { old_value: string; new_value: string }[] };
    expect(withHist.history.map((h) => [h.old_value, h.new_value])).toEqual([["medium", "low"], ["low", "high"]]);
  });

  it("verdict force-overwrite history records the transition chain", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "orch", verdict: "pending", force: true, reason: "re-verify" });
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v2", verdict: "refuted", verdict_rationale: "r2", counter_evidence: "c2" });
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as { history: { field: string; old_value: string; new_value: string }[] };
    const verdicts = bug.history.filter((h) => h.field === "verdict").map((h) => `${h.old_value}->${h.new_value}`);
    expect(verdicts).toEqual(["pending->confirmed", "confirmed->pending", "pending->refuted"]);
  });
});

describe("batch and list read shapes", () => {
  it("getBugsBatch returns records in request order", () => {
    const l = makeLedger();
    const a = add(l).bug_id as string;
    const b = add(l).bug_id as string;
    const c = add(l).bug_id as string;
    const res = getBugsBatch(db, { ledger_id: l, bug_ids: [c, a, b] }) as unknown as { bugs: { bug_id: string }[] };
    expect(res.bugs.map((x) => x.bug_id)).toEqual([c, a, b]);
  });

  it("get_bugs bounds the response by max_chars and pages the rest into omitted", () => {
    const l = makeLedger();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(add(l).bug_id as string);
    // A budget below one record forces at-least-one and omits the contiguous tail.
    const first = getBugsBatch(db, { ledger_id: l, bug_ids: ids, max_chars: 1 }) as
      { bugs: { bug_id: string }[]; omitted: string[] };
    expect(first.bugs).toHaveLength(1);
    expect(first.bugs[0].bug_id).toBe(ids[0]); // request order preserved
    expect(first.omitted).toEqual(ids.slice(1));
    // Re-requesting the omitted set continues the page from where it left off.
    const next = getBugsBatch(db, { ledger_id: l, bug_ids: first.omitted, max_chars: 1 }) as
      { bugs: { bug_id: string }[]; omitted: string[] };
    expect(next.bugs[0].bug_id).toBe(ids[1]);
    // A generous budget returns everything with nothing omitted.
    const all = getBugsBatch(db, { ledger_id: l, bug_ids: ids, max_chars: 1_000_000 }) as
      { bugs: unknown[]; omitted: string[] };
    expect(all.bugs).toHaveLength(5);
    expect(all.omitted).toEqual([]);
  });

  it("an unknown id throws BUG_NOT_FOUND even when it would fall in the omitted tail", () => {
    const l = makeLedger();
    const a = add(l).bug_id as string;
    add(l);
    expect(() => getBugsBatch(db, { ledger_id: l, bug_ids: [a, "B-999"], max_chars: 1 }))
      .toThrowError(expect.objectContaining({
        code: "BUG_NOT_FOUND",
        field: "bug_id",
        message: expect.stringContaining("No bug B-999 exists"),
        retry: "after_refresh",
        extra: {
          bug_id: "B-999",
          ledger_id: l,
          suggested_tools: ["list_bugs"],
        },
      }));
  });

  it("summary canonical id follows a live re-point of the chain", () => {
    const l = makeLedger();
    const a = add(l).bug_id as string;
    const b = add(l).bug_id as string;
    const c = add(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", ...duplicateEditArgs(db, l, a, c) });
    const rows = (listBugs(db, { ledger_id: l, actionable_only: false }) as { bugs: { bug_id: string; canonical_bug_ref?: { ledger_id: string; bug_id: string } }[] }).bugs;
    expect(rows.find((r) => r.bug_id === b)?.canonical_bug_ref).toEqual({ ledger_id: l, bug_id: c });
  });

  it("original_severity appears in summaries only when adjusted", () => {
    const l = makeLedger();
    const a = add(l).bug_id as string;
    add(l);
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", severity: "critical" });
    const rows = (listBugs(db, { ledger_id: l }) as { bugs: { bug_id: string; severity: string; original_severity?: string }[] }).bugs;
    const adjusted = rows.find((r) => r.bug_id === a);
    const untouched = rows.find((r) => r.bug_id !== a);
    expect(adjusted).toMatchObject({ severity: "critical", original_severity: "medium" });
    expect(untouched?.original_severity).toBeUndefined();
  });

  it("drift reports unchanged after an identical rewrite of the file", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    writeFileSync(join(project, "src/app.ts"), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { drift: string }[] };
    expect(bug.locations[0].drift).toBe("unchanged");
  });
});

describe("find_ledgers shapes", () => {
  it("multi-tag AND semantics with normalization", () => {
    makeLedger(["audit", "Security Sweep"], "run-a");
    makeLedger(["audit"], "run-b");
    expect((findLedgers(db, { tags: ["AUDIT"] }) as { total: number }).total).toBe(2);
    expect((findLedgers(db, { tags: ["audit", "security-sweep"] }) as { total: number }).total).toBe(1);
    expect((findLedgers(db, { tags: ["audit", "missing"] }) as { total: number }).total).toBe(0);
  });
});
