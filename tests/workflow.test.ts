import { duplicateRevision } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  appendNoteIntent, closeLedgerIntent, correctBug, createLedgerIntent, getBugs, markDuplicate,
  reopenBug, reopenLedgerIntent, reportBug, resolveBug, verifyBug,
} from "../src/workflow.js";
import { LedgerError } from "../src/util.js";

let db: Db;
let work: string;
let project: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-workflow-"));
  project = join(work, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), [
    "export function run(value: number) {",
    "  return value + 1;",
    "}",
  ].join("\n"));
  db = openDb(join(work, "ledger.db"));
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function createLedger(): string {
  return createLedgerIntent(db, {
    project_key: "test_project",
    repo_path: project,
    name: "run",
  }).ledger_id as string;
}

function reportArgs(ledgerId: string) {
  return {
    ledger_id: ledgerId,
    title: "incorrect result",
    location: { path: "src/app.ts", snippet: "return value + 1;" },
    code_path: "run(value) reaches the return expression directly",
    invariant: "run must return the supplied value unchanged",
    failure: "the return expression increments the value",
    reproduction: {
      steps: ["call run(4)"],
      observed: "returns 5",
      expected: "returns 4",
    },
    evidence: "the exact matched return expression adds one",
    smallest_safe_fix: "return value",
    severity: "medium",
    confidence: "super_high",
    categories: ["logic_bug"],
    actor_id: "finder",
  };
}

function report(ledgerId: string) {
  return reportBug(db, reportArgs(ledgerId));
}

describe("report_bug location echo", () => {
  it("echoes deduped locations that match what is stored", () => {
    const ledgerId = createLedger();
    const r = reportBug(db, {
      ...reportArgs(ledgerId),
      location: { path: "src/app.ts", start_line: 2 },
      additional_locations: [{ path: "src/app.ts", start_line: 2 }], // identical range
    }) as { bug_id: string; locations: unknown[] };
    expect(r.locations).toHaveLength(1); // echo deduped
    const stored = getBugs(db, { ledger_id: ledgerId, bug_ids: [r.bug_id] }).bugs[0] as { locations: unknown[] };
    expect(stored.locations).toHaveLength(1); // storage matches echo
  });
});

function bugCount(): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM bugs").get() as { count: number }).count;
}

describe("create and report, no idempotency layer", () => {
  it("rejects a report for an unknown ledger without storing anything", () => {
    try {
      report("L-does-not-exist");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).toPayload()).toMatchObject({
        code: "LEDGER_NOT_FOUND",
        field: "ledger_id",
        retry: "after_refresh",
        suggested_tools: ["create_ledger", "find_ledgers"],
      });
      expect((error as Error).message).toBe(
        'No ledger with id "L-does-not-exist". Use create_ledger to start an audit or find_ledgers to recover an existing ledger id.',
      );
    }
    expect(bugCount()).toBe(0);
  });

  it("creates a separate bug for each report, with no write-time dedup", () => {
    const ledgerId = createLedger();
    const first = report(ledgerId);
    const second = report(ledgerId);
    // Identical args, two distinct bugs: deduplication is the job of
    // find_duplicate_candidates + mark_duplicate, not the write path.
    expect(second.bug_id).not.toBe(first.bug_id);
    expect(bugCount()).toBe(2);
  });

  it("echoes the resolved location in the report response", () => {
    const ledgerId = createLedger();
    const result = report(ledgerId) as {
      locations: { primary: boolean; path: string; start_line: number; end_line: number; truncated: boolean }[];
    };
    expect(result.locations).toHaveLength(1);
    expect(result.locations[0]).toMatchObject({ primary: true, path: "src/app.ts", truncated: false });
    expect(result.locations[0].start_line).toBeGreaterThan(0);
    // single-line snippet resolves to one line
    expect(result.locations[0].end_line).toBe(result.locations[0].start_line);
  });

  it("rejects a second ledger with the same name in the same project", () => {
    const first = createLedgerIntent(db, { project_key: "test_project", repo_path: project, name: "run" });
    expect(() => createLedgerIntent(db, { project_key: "test_project", repo_path: project, name: "run" }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_NAME_TAKEN", field: "name" }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledgers").get()).toEqual({ count: 1 });
    const second = createLedgerIntent(db, { project_key: "test_project", repo_path: project, name: "run-2" });
    expect(second.ledger_id).not.toBe(first.ledger_id);
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledgers").get()).toEqual({ count: 2 });
  });

  it("appends a note on every call (no dedup; a retry duplicates the note)", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    const args = {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      actor_id: "reviewer",
      text: "checked the failing path",
    };
    appendNoteIntent(db, args);
    appendNoteIntent(db, args);
    const record = getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id as string],
    }).bugs[0] as { notes: unknown[] };
    expect(record.notes).toHaveLength(2);
  });

  it("close_ledger is idempotent by nature: a second close reports already closed", () => {
    const ledgerId = createLedger();
    const first = closeLedgerIntent(db, { ledger_id: ledgerId });
    expect(first).toEqual({ ledger_id: ledgerId, status: "closed" });
    expect(closeLedgerIntent(db, { ledger_id: ledgerId }))
      .toMatchObject({ ledger_id: ledgerId, status: "closed", note: "already closed" });
  });

  it("reopen_ledger is idempotent by nature and restores writes", () => {
    const ledgerId = createLedger();
    closeLedgerIntent(db, { ledger_id: ledgerId });
    expect(reopenLedgerIntent(db, { ledger_id: ledgerId }))
      .toMatchObject({ ledger_id: ledgerId, status: "open" });
    expect(reopenLedgerIntent(db, { ledger_id: ledgerId }))
      .toMatchObject({ ledger_id: ledgerId, status: "open", note: "already open" });
  });
});

describe("revision-controlled transitions", () => {
  it("a repeated change at an already-applied revision conflicts", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    const args = {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier",
      verdict: "confirmed" as const,
      rationale: "reproduced",
      counter_evidence: "none",
    };
    const first = verifyBug(db, args);
    expect(first.revision).toBe(2);
    // No operation_id replay: re-submitting the same expected_revision is a
    // stale write, caught by REVISION_CONFLICT.
    expect(() => verifyBug(db, args))
      .toThrowError(expect.objectContaining({
        code: "REVISION_CONFLICT",
        retry: "after_refresh",
        field: "expected_revision",
        message: expect.stringContaining("Bug B-001 changed since it was read"),
        extra: expect.objectContaining({
          expected_revision: 1,
          current_revision: 2,
        }),
      }));
    expect(getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id as string],
    }).bugs[0]).toMatchObject({ revision: 2, verdict: "confirmed" });
  });

  it("distinguishes missing ledgers from missing bugs across revision-controlled tools", () => {
    const ledgerId = createLedger();
    const existing = report(ledgerId).bug_id as string;
    const calls: [string, (targetLedger: string, bugId: string) => unknown][] = [
      ["verify_bug", (targetLedger, bugId) => verifyBug(db, {
        ledger_id: targetLedger, bug_id: bugId, expected_revision: 1, actor_id: "v",
        verdict: "confirmed", rationale: "r", counter_evidence: "c",
      })],
      ["mark_duplicate", (targetLedger, bugId) => markDuplicate(db, {
        ledger_id: targetLedger, bug_id: bugId, canonical_bug_ref: { ledger_id: targetLedger, bug_id: existing }, expected_target_revision: duplicateRevision(db, targetLedger, existing),
        expected_revision: 1, actor_id: "v",
      })],
      ["resolve_bug", (targetLedger, bugId) => resolveBug(db, {
        ledger_id: targetLedger, bug_id: bugId, expected_revision: 1,
        actor_id: "f", resolution: "fixed",
      })],
      ["reopen_bug", (targetLedger, bugId) => reopenBug(db, {
        ledger_id: targetLedger, bug_id: bugId, expected_revision: 1,
        actor_id: "f", reason: "retry",
      })],
      ["correct_bug", (targetLedger, bugId) => correctBug(db, {
        ledger_id: targetLedger, bug_id: bugId, expected_revision: 1,
        actor_id: "admin", override_reason: "correct title", changes: { title: "corrected" },
      })],
    ];
    for (const [tool, call] of calls) {
      expect(() => call("L-missing", "B-999"), `${tool} should classify a missing ledger`)
        .toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND", field: "ledger_id" }));
      expect(() => call(ledgerId, "B-999"), `${tool} should classify a missing bug`)
        .toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND", field: "bug_id" }));
    }
  });

  it("identifies an unknown duplicate target as canonical_bug_ref", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    try {
      markDuplicate(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        canonical_bug_ref: { ledger_id: ledgerId, bug_id: "B-999" }, expected_target_revision: duplicateRevision(db, ledgerId, "B-999"),
        expected_revision: 1,
        actor_id: "verifier",
      });
      expect.unreachable();
    } catch (error) {
      expect((error as LedgerError).toPayload()).toMatchObject({
        code: "BUG_NOT_FOUND",
        field: "canonical_bug_ref",
        retry: "after_refresh",
        bug_ref: { ledger_id: ledgerId, bug_id: "B-999" },
      });
    }
  });

  it("rejects a stale verifier without changing the first verdict", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    const first = verifyBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier-1",
      verdict: "confirmed",
      rationale: "reproduced",
      counter_evidence: "checked the stated contract",
    });
    expect(first.revision).toBe(2);

    try {
      verifyBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        expected_revision: 1,
        actor_id: "verifier-2",
        verdict: "refuted",
        rationale: "stale opinion",
        counter_evidence: "none",
      });
      expect.unreachable();
    } catch (error) {
      expect((error as LedgerError).toPayload()).toMatchObject({
        code: "REVISION_CONFLICT",
        retry: "after_refresh",
        expected_revision: 1,
        current_revision: 2,
      });
    }
    const current = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string],
    }).bugs[0] as { revision: number; verdict: string };
    expect(current).toMatchObject({ revision: 2, verdict: "confirmed" });
  });

  it("resolves and reopens without carrying stale resolution metadata", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    verifyBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier",
      verdict: "confirmed",
      rationale: "reproduced",
      counter_evidence: "none",
    });
    const resolved = resolveBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 2,
      actor_id: "fixer",
      resolution: "fixed",
      commit_hash: "abc123",
    });
    expect(resolved.revision).toBe(3);
    const reopened = reopenBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 3,
      actor_id: "verifier",
      reason: "fix failed",
    });
    expect(reopened.revision).toBe(4);
    const current = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string],
    }).bugs[0] as {
      revision: number;
      resolution: string;
      commit_hash: string | null;
      resolver: unknown;
    };
    expect(current).toMatchObject({
      revision: 4,
      resolution: "open",
      commit_hash: null,
      resolver: null,
    });
  });

  it("revision-controls duplicate marking", () => {
    const ledgerId = createLedger();
    const canonical = report(ledgerId);
    writeFileSync(join(project, "src/app.ts"), [
      "export function run(value: number) {",
      "  return value + 1;",
      "}",
      "// second report anchor",
    ].join("\n"));
    const duplicate = reportBug(db, {
      ...reportArgs(ledgerId),
      title: "same defect",
      location: { path: "src/app.ts", snippet: "// second report anchor" },
    });
    const result = markDuplicate(db, {
      ledger_id: ledgerId,
      bug_id: duplicate.bug_id as string,
      canonical_bug_ref: { ledger_id: ledgerId, bug_id: canonical.bug_id as string }, expected_target_revision: duplicateRevision(db, ledgerId, canonical.bug_id as string),
      expected_revision: 1,
      actor_id: "verifier",
    });
    expect(result).toMatchObject({ revision: 2, canonical_bug_ref: { ledger_id: ledgerId, bug_id: canonical.bug_id } });
  });

  it("keeps asserted duplicate edges reversible without implicit revisions or attribution", () => {
    const ledgerId = createLedger();
    const a = report(ledgerId).bug_id as string;
    const b = report(ledgerId).bug_id as string;
    const c = report(ledgerId).bug_id as string;
    markDuplicate(db, {
      ledger_id: ledgerId, bug_id: b, canonical_bug_ref: { ledger_id: ledgerId, bug_id: a }, expected_target_revision: duplicateRevision(db, ledgerId, a),
      expected_revision: 1, actor_id: "verifier-1",
    });
    markDuplicate(db, {
      ledger_id: ledgerId, bug_id: a, canonical_bug_ref: { ledger_id: ledgerId, bug_id: c }, expected_target_revision: duplicateRevision(db, ledgerId, c),
      expected_revision: 1, actor_id: "verifier-2",
    });
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE ledger_id = ? AND seq = 2").get(ledgerId))
      .toEqual({ duplicate_of_uid: `bug:${ledgerId}:1` });
    expect(getBugs(db, { ledger_id: ledgerId, bug_ids: [b] }).bugs[0])
      .toMatchObject({ duplicate_of: { ledger_id: ledgerId, bug_id: c }, revision: 2 });

    const repeat = markDuplicate(db, {
      ledger_id: ledgerId, bug_id: b, canonical_bug_ref: { ledger_id: ledgerId, bug_id: c }, expected_target_revision: duplicateRevision(db, ledgerId, c),
      expected_revision: 2, actor_id: "retrying-verifier",
    });
    expect(repeat).toMatchObject({ revision: 2, canonical_bug_ref: { ledger_id: ledgerId, bug_id: c } });
    expect(() => markDuplicate(db, {
      ledger_id: ledgerId, bug_id: b, canonical_bug_ref: { ledger_id: ledgerId, bug_id: c }, expected_target_revision: duplicateRevision(db, ledgerId, c),
      expected_revision: 1, actor_id: "stale-verifier",
    })).toThrowError(expect.objectContaining({
      code: "REVISION_CONFLICT",
      extra: expect.objectContaining({
        suggested_tools: ["get_bugs"],
        current_state: expect.objectContaining({ duplicate_of: { ledger_id: ledgerId, bug_id: c } }),
      }),
    }));

    const clearedIntermediate = correctBug(db, {
      ledger_id: ledgerId, bug_id: a, expected_revision: 2, actor_id: "admin",
      override_reason: "the intermediate duplicate assertion was wrong",
      changes: { duplicate_of: null },
    }) as { revision: number };
    expect(clearedIntermediate.revision).toBe(3);
    const restored = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [b], include_history: true,
    }).bugs[0] as {
      duplicate_of: { ledger_id: string; bug_id: string };
      revision: number;
      history: { field: string; actor: string; new_value: string | null }[];
    };
    expect(restored).toMatchObject({ duplicate_of: { ledger_id: ledgerId, bug_id: a }, revision: 2 });
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE ledger_id = ? AND seq = 2").get(ledgerId))
      .toEqual({ duplicate_of_uid: `bug:${ledgerId}:1` });
    expect(restored.history.filter((entry) => entry.field === "duplicate_of_uid"))
      .toEqual([expect.objectContaining({ actor: "verifier-1", new_value: JSON.stringify({ uid: `bug:${ledgerId}:1`, bug_ref: { ledger_id: ledgerId, bug_id: a } }) })]);
  });

  it("re-resolving with the same outcome keeps the revision", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    verifyBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier",
      verdict: "confirmed",
      rationale: "reproduced",
      counter_evidence: "none",
    });
    const first = resolveBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 2,
      actor_id: "fixer-1",
      resolution: "fixed",
      commit_hash: "abc123",
    });
    expect(first.revision).toBe(3);
    const repeat = resolveBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 3,
      actor_id: "fixer-2",
      resolution: "fixed",
      commit_hash: "abc123",
    });
    expect(repeat).toMatchObject({ revision: 3, resolution: "fixed" });
    expect(getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string],
    }).bugs[0]).toMatchObject({ revision: 3, resolution: "fixed", commit_hash: "abc123" });
  });

  it("reopening an already-open bug keeps the revision", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    const result = reopenBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier",
      reason: "already open",
    });
    expect(result).toMatchObject({ revision: 1, resolution: "open" });
    expect(getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string], include_history: true,
    }).bugs[0]).toMatchObject({ revision: 1, resolution: "open", history: [] });
  });

  it("administratively corrects structured finding fields with one revision", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    const corrected = correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "orchestrator",
      override_reason: "finder described the wrong invariant",
      changes: {
        invariant: "run must increment by exactly two",
        failure: "the expression increments by only one",
        reproduction: {
          steps: ["call run(4)"],
          observed: "returns 5",
          expected: "returns 6",
        },
        smallest_safe_fix: "return value + 2",
      },
    });
    expect(corrected.revision).toBe(2);
    const record = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string], include_history: true,
    }).bugs[0] as Record<string, any>;
    expect(record).toMatchObject({
      revision: 2,
      invariant: "run must increment by exactly two",
      failure: "the expression increments by only one",
      reproduction: {
        observed: "returns 5",
        expected: "returns 6",
      },
      smallest_safe_fix: "return value + 2",
    });
    expect(record.history.map((entry: { field: string }) => entry.field)).toContain("invariant");
  });

  it("sets and clears nullable finding metadata with one revision per correction", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    const set = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "admin",
      override_reason: "record review caveats",
      changes: { false_positive_risk: "platform dependent", possible_duplicate_note: "compare B-010" },
    }) as { revision: number; changed: string[] };
    expect(set).toMatchObject({ revision: 2 });
    expect(set.changed).toEqual(expect.arrayContaining(["false_positive_risk", "possible_duplicate_note"]));

    const cleared = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "admin",
      override_reason: "the caveats were attached to the wrong finding",
      changes: { false_positive_risk: null, possible_duplicate_note: null },
    }) as { revision: number; changed: string[] };
    expect(cleared).toMatchObject({ revision: 3 });
    expect(cleared.changed).toEqual(expect.arrayContaining(["false_positive_risk", "possible_duplicate_note"]));
    const record = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [id], include_history: true,
    }).bugs[0] as {
      revision: number;
      verdict: string;
      resolution: string;
      resolver: unknown;
      false_positive_risk: string | null;
      possible_duplicate_note: string | null;
      history: { field: string; actor: string; forced: number }[];
    };
    expect(record).toMatchObject({
      revision: 3,
      verdict: "pending",
      resolution: "open",
      resolver: null,
      false_positive_risk: null,
      possible_duplicate_note: null,
    });
    expect(record.history.filter((entry) => entry.actor === "admin" && entry.forced === 1)).toHaveLength(4);

    const noop = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "admin",
      override_reason: "confirm metadata remains clear",
      changes: { false_positive_risk: null, possible_duplicate_note: null },
    }) as { revision: number; changed: string[] };
    expect(noop).toMatchObject({ revision: 3, changed: [] });
  });

  it("clears resolution metadata without replacing disposition attribution", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "verifier",
      verdict: "confirmed", rationale: "reproduced", counter_evidence: "none",
    });
    resolveBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "fixer",
      resolution: "already_fixed", commit_hash: "abc123", resolution_reason: "fixed upstream",
    });
    const cleared = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "admin",
      override_reason: "the linked fix metadata was incorrect",
      changes: { commit_hash: null, resolution_reason: null },
    }) as { revision: number; changed: string[] };
    expect(cleared).toMatchObject({ revision: 4 });
    expect(cleared.changed).toEqual(expect.arrayContaining(["commit_hash", "resolution_reason"]));
    const record = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [id], include_history: true,
    }).bugs[0] as {
      revision: number;
      verdict: string;
      resolution: string;
      commit_hash: string | null;
      resolution_reason: string | null;
      resolver: { actor_id: string };
      history: { field: string; actor: string; forced: number; reason: string | null }[];
    };
    expect(record).toMatchObject({
      revision: 4,
      verdict: "confirmed",
      resolution: "already_fixed",
      commit_hash: null,
      resolution_reason: null,
      resolver: { actor_id: "fixer" },
    });
    expect(record.history.filter((entry) => entry.actor === "admin")).toEqual([
      expect.objectContaining({ field: "commit_hash", forced: 1, reason: "the linked fix metadata was incorrect" }),
      expect.objectContaining({ field: "resolution_reason", forced: 1, reason: "the linked fix metadata was incorrect" }),
    ]);

    const noop = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 4, actor_id: "admin",
      override_reason: "confirm metadata remains clear",
      changes: { commit_hash: null, resolution_reason: null },
    }) as { revision: number; changed: string[] };
    expect(noop).toMatchObject({ revision: 4, changed: [] });
  });

  it("rejects a blank wont_fix reason unless the same correction changes disposition", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "verifier",
      verdict: "confirmed", rationale: "reproduced", counter_evidence: "none",
    });
    resolveBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "resolver",
      resolution: "wont_fix", resolution_reason: "intended behavior",
    });
    expect(() => correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "admin",
      override_reason: "remove an invalid reason", changes: { resolution_reason: null },
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: "wont_fix requires resolution_reason.",
    }));
    expect(getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0])
      .toMatchObject({ revision: 3, resolution: "wont_fix", resolution_reason: "intended behavior" });

    const reopened = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "admin",
      override_reason: "the disposition was incorrect",
      changes: { resolution: "open", resolution_reason: null },
    }) as { revision: number };
    expect(reopened.revision).toBe(4);
    expect(getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0]).toMatchObject({
      revision: 4,
      verdict: "confirmed",
      resolution: "open",
      resolution_reason: null,
      resolver: null,
    });
  });

  it("correcting a fixed bug to wont_fix drops the fix commit hash", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "r", counter_evidence: "n" });
    resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "f", resolution: "fixed", commit_hash: "abc123" });
    correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "o",
      override_reason: "reclassified as intended behavior",
      changes: { resolution: "wont_fix", resolution_reason: "by design" },
    });
    const record = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { resolution: string; commit_hash: string | null };
    expect(record).toMatchObject({ resolution: "wont_fix", commit_hash: null });
  });

  it("rejects setting resolution_reason on a fixed bug instead of silently dropping it", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "r", counter_evidence: "n" });
    resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "f", resolution: "fixed", commit_hash: "abc123" });
    // fixed carries a commit, not a reason; correct_bug must reject (as resolve_bug does)
    // rather than pass it to closeBug, which would null it and return changed: [].
    expect(() => correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "o",
      override_reason: "attach a reason to a fixed bug",
      changes: { resolution_reason: "should be rejected" },
    })).toThrowError(expect.objectContaining({
      code: "INVALID_RESOLUTION_METADATA",
      field: "changes",
      retry: "never",
    }));
    // No reason stored, no revision spent.
    const record = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { resolution: string; resolution_reason: string | null; revision: number };
    expect(record).toMatchObject({ resolution: "fixed", resolution_reason: null, revision: 3 });
  });

  it("logs verdict_rationale and counter_evidence changes on an administrative re-verdict", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "ORIGINAL rationale", counter_evidence: "ORIGINAL counter" });
    // A re-verdict via correct_bug overwrites the reasoning; the edit_log must capture the
    // before/after, not just a meaningless "confirmed -> confirmed" on the verdict field.
    correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "admin",
      override_reason: "revise the recorded reasoning",
      changes: { verdict: "confirmed", verdict_rationale: "REVISED rationale", counter_evidence: "REVISED counter" },
    });
    const record = getBugs(db, { ledger_id: ledgerId, bug_ids: [id], include_history: true }).bugs[0] as {
      verdict_rationale: string;
      history: { field: string; old_value: string | null; new_value: string | null }[];
    };
    expect(record.verdict_rationale).toBe("REVISED rationale");
    expect(record.history.find((h) => h.field === "verdict_rationale"))
      .toMatchObject({ old_value: "ORIGINAL rationale", new_value: "REVISED rationale" });
    expect(record.history.find((h) => h.field === "counter_evidence"))
      .toMatchObject({ old_value: "ORIGINAL counter", new_value: "REVISED counter" });
  });

  it("an identical correct_bug verdict patch is a no-op: verifier, self_verified, and revision preserved", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string; // reporter actor is "finder"
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "independent", verdict: "confirmed", rationale: "R", counter_evidence: "C" });
    const before = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { revision: number; self_verified: boolean; verifier: { actor_id: string } };
    expect(before.self_verified).toBe(false);
    // Re-affirm the identical verdict AS THE REPORTER: without the no-op guard this would
    // reassign the verifier to "finder", flip self_verified to true, and bump the revision.
    const res = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: before.revision, actor_id: "finder",
      override_reason: "re-affirm identical verdict",
      changes: { verdict: "confirmed", verdict_rationale: "R", counter_evidence: "C" },
    }) as { changed: string[]; revision: number };
    expect(res.changed).toEqual([]);
    expect(res.revision).toBe(before.revision);
    const after = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { self_verified: boolean; verifier: { actor_id: string } };
    expect(after.verifier.actor_id).toBe("independent");
    expect(after.self_verified).toBe(false);
  });

  it("stores valid tags as a normalized, deduped, sorted set", () => {
    const ledgerId = createLedger();
    const r = reportBug(db, {
      ...reportArgs(ledgerId),
      tags: ["Zebra", "alpha", "ALPHA", "beta-gamma"],
    }) as { bug_id: string };
    const stored = getBugs(db, { ledger_id: ledgerId, bug_ids: [r.bug_id] }).bugs[0] as { tags: string[] };
    // ALPHA dedups into alpha; "beta-gamma" normalizes to "beta_gamma"; result sorted.
    expect(stored.tags).toEqual(["alpha", "beta_gamma", "zebra"]);
  });

  it("re-submitting the same tag set reordered or recased is a no-op; a different set still changes", () => {
    const ledgerId = createLedger();
    const id = (reportBug(db, { ...reportArgs(ledgerId), tags: ["security-sweep", "audit"] }) as { bug_id: string }).bug_id;
    const before = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { revision: number; tags: string[] };
    expect(before.tags).toEqual(["audit", "security_sweep"]);
    // Same set, different order + case + spacing: canonical form is identical, so no write and no revision bump.
    const noop = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: before.revision, actor_id: "admin",
      override_reason: "re-tag with the same labels", changes: { tags: ["Security Sweep", "AUDIT"] },
    }) as { changed: string[]; revision: number };
    expect(noop.changed).toEqual([]);
    expect(noop.revision).toBe(before.revision);
    // A genuinely different set still registers and bumps the revision.
    const changed = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: before.revision, actor_id: "admin",
      override_reason: "drop a tag", changes: { tags: ["audit"] },
    }) as { changed: string[]; revision: number };
    expect(changed.changed).toContain("tags");
    expect(changed.revision).toBe(before.revision + 1);
  });

  it("correct_bug carrying only verdict_rationale reports INVALID_VERDICT_METADATA, not EMPTY_PATCH", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    try {
      correctBug(db, {
        ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "admin",
        override_reason: "a rationale without a verdict",
        changes: { verdict_rationale: "some reasoning" },
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(LedgerError);
      // The satellite-field guard now fires before the empty-patch guard, so the caller
      // gets the specific cause instead of an edit_bug-worded "empty patch".
      expect((e as LedgerError).toPayload()).toMatchObject({ code: "INVALID_VERDICT_METADATA" });
    }
  });

  it("a no-op revision-controlled mutation keeps the revision and never leaks the internal mutated flag", () => {
    const ledgerId = createLedger();
    const canonical = report(ledgerId).bug_id as string;
    const dup = reportBug(db, { ...reportArgs(ledgerId), title: "dup" }).bug_id as string;
    const first = markDuplicate(db, {
      ledger_id: ledgerId, bug_id: dup, canonical_bug_ref: { ledger_id: ledgerId, bug_id: canonical }, expected_target_revision: duplicateRevision(db, ledgerId, canonical), expected_revision: 1, actor_id: "o",
    }) as { revision: number };
    expect(first.revision).toBe(2);
    // Re-marking the same canonical changes nothing; revisioned() must keep the revision
    // (no spurious bump for other clients) and strip the internal mutated signal it gates on.
    const again = markDuplicate(db, {
      ledger_id: ledgerId, bug_id: dup, canonical_bug_ref: { ledger_id: ledgerId, bug_id: canonical }, expected_target_revision: duplicateRevision(db, ledgerId, canonical), expected_revision: 2, actor_id: "o",
    }) as Record<string, unknown>;
    expect(again.revision).toBe(2);
    expect(again.canonical_bug_ref).toEqual({ ledger_id: ledgerId, bug_id: canonical });
    expect(again).not.toHaveProperty("mutated");
  });

  it("resetting a verdict to pending logs the cleared rationale and counter_evidence", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "ORIG rationale", counter_evidence: "ORIG counter" });
    correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "admin",
      override_reason: "send back for re-review", changes: { verdict: "pending" },
    });
    const rec = getBugs(db, { ledger_id: ledgerId, bug_ids: [id], include_history: true }).bugs[0] as {
      verdict: string; verdict_rationale: string | null;
      history: { field: string; old_value: string | null; new_value: string | null }[];
    };
    expect(rec.verdict).toBe("pending");
    expect(rec.verdict_rationale).toBeNull();
    expect(rec.history.find((h) => h.field === "verdict_rationale")).toMatchObject({ old_value: "ORIG rationale", new_value: null });
    expect(rec.history.find((h) => h.field === "counter_evidence")).toMatchObject({ old_value: "ORIG counter", new_value: null });
  });

  it.each(["pending", " PENDING "])("rejects verdict_rationale or counter_evidence supplied with verdict=%s", verdict => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "R", counter_evidence: "C" });
    const before = db.prepare("SELECT * FROM bugs WHERE ledger_id=?").all(ledgerId);
    const history = db.prepare("SELECT * FROM edit_log WHERE ledger_id=?").all(ledgerId);
    for (const field of ["verdict_rationale", "counter_evidence"] as const) {
      expect(() => correctBug(db, {
        ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "admin",
        override_reason: "reset but try to attach reasoning",
        changes: { verdict, [field]: "should be rejected", title: "must roll back" },
      })).toThrowError(expect.objectContaining({ code: "INVALID_VERDICT_METADATA", field: "changes" }));
      expect(db.prepare("SELECT * FROM bugs WHERE ledger_id=?").all(ledgerId)).toEqual(before);
      expect(db.prepare("SELECT * FROM edit_log WHERE ledger_id=?").all(ledgerId)).toEqual(history);
    }
    const rec = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { verdict: string; revision: number };
    expect(rec).toMatchObject({ verdict: "confirmed", revision: 2 });
  });

  it("a redundant verdict=pending is a no-op and does not abort a co-submitted change", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string; // verdict starts pending
    const res = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "admin",
      override_reason: "rename and re-affirm pending",
      changes: { verdict: "pending", title: "CORRECTED title" },
    }) as { changed: string[] };
    expect(res.changed).toContain("title");
    expect(res.changed).not.toContain("verdict");
    const rec = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { title: string; verdict: string };
    expect(rec).toMatchObject({ title: "CORRECTED title", verdict: "pending" });
  });

  it("a disposition change to wont_fix does not inherit the prior resolution's reason", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "R", counter_evidence: "C" });
    const resolved = resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "f", resolution: "already_fixed", resolution_reason: "implemented in another subsystem" }) as { revision: number };
    // Changing already_fixed -> wont_fix without a fresh reason must not carry the old one over.
    expect(() => correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: resolved.revision, actor_id: "admin",
      override_reason: "reclassify", changes: { resolution: "wont_fix" },
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: "wont_fix requires resolution_reason.",
    }));
    // With a fresh reason it is used, not the inherited already_fixed reason.
    correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: resolved.revision, actor_id: "admin",
      override_reason: "reclassify", changes: { resolution: "wont_fix", resolution_reason: "intended behavior" },
    });
    const rec = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { resolution: string; resolution_reason: string };
    expect(rec).toMatchObject({ resolution: "wont_fix", resolution_reason: "intended behavior" });
  });

  it("reordering the same categories is a no-op in canonical order", () => {
    const ledgerId = createLedger();
    const id = reportBug(db, { ...reportArgs(ledgerId), categories: ["security", "logic_bug"] }).bug_id as string;
    const before = getBugs(db, { ledger_id: ledgerId, bug_ids: [id] }).bugs[0] as { revision: number; categories: string[] };
    expect(before.categories).toEqual(["logic_bug", "security"]); // stored sorted
    const res = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: before.revision, actor_id: "admin",
      override_reason: "reorder categories", changes: { categories: ["security", "logic_bug"] },
    }) as { changed: string[]; revision: number };
    expect(res.changed).not.toContain("categories");
    expect(res.revision).toBe(before.revision);
  });

  it("a no-op re-close reports the retained commit hash, not null", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "r", counter_evidence: "n" });
    resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 2, actor_id: "f", resolution: "fixed", commit_hash: "abc123" });
    const again = resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 3, actor_id: "f", resolution: "fixed" }) as { revision: number; commit_hash: string | null };
    expect(again).toMatchObject({ revision: 3, commit_hash: "abc123" });
  });

  it("mark_duplicate against an alias returns the canonical root", () => {
    const ledgerId = createLedger();
    const a = report(ledgerId); // B-001
    const b = report(ledgerId); // B-002
    const c = report(ledgerId); // B-003
    markDuplicate(db, { ledger_id: ledgerId, bug_id: b.bug_id as string, canonical_bug_ref: { ledger_id: ledgerId, bug_id: a.bug_id as string }, expected_target_revision: duplicateRevision(db, ledgerId, a.bug_id as string), expected_revision: 1, actor_id: "o" });
    const result = markDuplicate(db, { ledger_id: ledgerId, bug_id: c.bug_id as string, canonical_bug_ref: { ledger_id: ledgerId, bug_id: b.bug_id as string }, expected_target_revision: duplicateRevision(db, ledgerId, b.bug_id as string), expected_revision: 1, actor_id: "o" }) as { canonical_bug_ref: { ledger_id: string; bug_id: string } };
    expect(result.canonical_bug_ref).toEqual({ ledger_id: ledgerId, bug_id: a.bug_id });
  });

  it("re-submitting identical categories via correct_bug does not bump the revision", () => {
    const ledgerId = createLedger();
    const id = report(ledgerId).bug_id as string; // categories ["logic_bug"], revision 1
    const result = correctBug(db, {
      ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "o",
      override_reason: "re-affirm categories",
      changes: { categories: ["logic_bug"] },
    }) as { revision: number; changed: string[] };
    expect(result.changed).toEqual([]);
    expect(result.revision).toBe(1);
  });

  it("rejects an empty administrative correction", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    expect(() => correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "orchestrator",
      override_reason: "nothing supplied",
      changes: {},
    })).toThrowError(expect.objectContaining({
      code: "EMPTY_PATCH",
      field: "changes",
    }));
    expect(getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id as string],
      include_history: true,
    }).bugs[0]).toMatchObject({ revision: 1, title: "incorrect result", history: [] });
  });

  it("rejects invalid resolution metadata before applying another correction field", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    expect(() => correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "orchestrator",
      override_reason: "attempt invalid combined correction",
      changes: {
        title: "must roll back",
        resolution: "open",
        commit_hash: "abc123",
      },
    })).toThrowError(expect.objectContaining({
      code: "INVALID_RESOLUTION_METADATA",
      field: "changes",
    }));
    expect(getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id as string],
      include_history: true,
    }).bugs[0]).toMatchObject({ revision: 1, title: "incorrect result", history: [] });
  });
});

describe("resolution requires a verdict", () => {
  it("rejects resolving a pending bug without changing state", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    try {
      resolveBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        expected_revision: 1,
        actor_id: "fixer",
        resolution: "fixed",
        commit_hash: "abc123",
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).toPayload()).toMatchObject({
        code: "BUG_NOT_VERIFIED",
        field: "bug_id",
        retry: "manual_decision",
        current_verdict: "pending",
        suggested_tools: ["verify_bug"],
      });
    }
    expect(getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string], include_history: true,
    }).bugs[0]).toMatchObject({
      revision: 1,
      verdict: "pending",
      resolution: "open",
      commit_hash: null,
      history: [],
    });
  });

  it("rejects resolving a refuted bug", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    verifyBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier",
      verdict: "refuted",
      rationale: "not reproducible",
      counter_evidence: "the contract allows this result",
    });
    expect(() => resolveBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 2,
      actor_id: "fixer",
      resolution: "fixed",
    })).toThrowError(expect.objectContaining({
      code: "BUG_NOT_VERIFIED",
      field: "bug_id",
      retry: "manual_decision",
      extra: { current_verdict: "refuted", suggested_tools: ["append_bug_note", "correct_bug"] },
    }));
    expect(getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string],
    }).bugs[0]).toMatchObject({ revision: 2, verdict: "refuted", resolution: "open" });
  });

  it("resolves a bug with a partial verdict", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    verifyBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 1,
      actor_id: "verifier",
      verdict: "partial",
      rationale: "reproduced with caveats",
      counter_evidence: "edge case only",
    });
    expect(resolveBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 2,
      actor_id: "fixer",
      resolution: "fixed",
      commit_hash: "abc123",
    })).toMatchObject({ revision: 3, resolution: "fixed" });
  });
});

describe("finding shape and anchoring", () => {
  it("stores the structured finding and resolved snippet line", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    const record = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [bug.bug_id as string],
    }).bugs[0] as Record<string, any>;
    expect(record.locations[0]).toMatchObject({
      path: "src/app.ts",
      start_line: 2,
      end_line: 2,
    });
    expect(record).toMatchObject({
      revision: 1,
      code_path: "run(value) reaches the return expression directly",
      invariant: "run must return the supplied value unchanged",
      failure: "the return expression increments the value",
      reproduction: {
        steps: ["call run(4)"],
        observed: "returns 5",
        expected: "returns 4",
      },
      smallest_safe_fix: "return value",
    });
  });

  it("rejects missing and ambiguous snippets without storing partial mutations", () => {
    const ledgerId = createLedger();
    expect(() => reportBug(db, {
      ...reportArgs(ledgerId),
      location: { path: "src/app.ts", snippet: "not in this file" },
    })).toThrowError(expect.objectContaining({
      code: "LOCATION_SNIPPET_NOT_FOUND",
      field: "location.snippet",
      retry: "after_refresh",
      extra: { candidate_lines: expect.any(Array) },
    }));
    expect(bugCount()).toBe(0);

    writeFileSync(join(project, "src/app.ts"), "same anchor\nsame anchor\n");
    try {
      reportBug(db, {
        ...reportArgs(ledgerId),
        location: { path: "src/app.ts", snippet: "same anchor" },
      });
      expect.unreachable();
    } catch (error) {
      expect((error as LedgerError).toPayload()).toMatchObject({
        code: "LOCATION_SNIPPET_AMBIGUOUS",
        candidate_lines: [1, 2],
      });
    }
    expect(bugCount()).toBe(0);
  });

  it("rejects a bad additional location without storing the valid primary location", () => {
    const ledgerId = createLedger();
    expect(() => reportBug(db, {
      ...reportArgs(ledgerId),
      location: { path: "src/app.ts", start_line: 1 },
      additional_locations: [{ path: "src/app.ts", snippet: "not in this file" }],
    })).toThrowError(expect.objectContaining({
      code: "LOCATION_SNIPPET_NOT_FOUND",
      field: "location.snippet",
      retry: "after_refresh",
      extra: { candidate_lines: expect.any(Array) },
    }));
    expect(bugCount()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM bug_locations").get()).toEqual({ count: 0 });
  });
});

describe("closed ledger workflow", () => {
  it("reports when a correction leaves actionable work in a closed ledger", () => {
    const ledgerId = createLedger(), bugId = report(ledgerId).bug_id as string;
    verifyBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: "checked", counter_evidence: "none" });
    resolveBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 2, actor_id: "fixer", resolution: "fixed" });
    closeLedgerIntent(db, { ledger_id: ledgerId });
    const title = correctBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 3, actor_id: "editor",
      override_reason: "correct title", changes: { title: "corrected title" } });
    expect(title).not.toHaveProperty("reopen_ledger_required");
    const reopened = correctBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: title.revision, actor_id: "editor",
      override_reason: "the defect remains", changes: { resolution: "open" } });
    expect(reopened).toMatchObject({ reopen_ledger_required: true, suggested_tools: ["reopen_ledger"] });
    expect(() => resolveBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: reopened.revision, actor_id: "fixer", resolution: "fixed" }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    reopenLedgerIntent(db, { ledger_id: ledgerId });
    const openCorrection = correctBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: reopened.revision, actor_id: "editor",
      override_reason: "correct title", changes: { title: "corrected again" } });
    expect(openCorrection).not.toHaveProperty("reopen_ledger_required");
    expect(resolveBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: openCorrection.revision, actor_id: "fixer", resolution: "fixed" }))
      .toMatchObject({ resolution: "fixed" });
  });

  it("reports reopening guidance for verdict and duplicate corrections on closed ledgers", () => {
    const source = createLedger(), refuted = report(source).bug_id as string;
    verifyBug(db, { ledger_id: source, bug_id: refuted, expected_revision: 1, actor_id: "v", verdict: "refuted", rationale: "checked", counter_evidence: "none" });
    closeLedgerIntent(db, { ledger_id: source });
    expect(correctBug(db, { ledger_id: source, bug_id: refuted, expected_revision: 2, actor_id: "editor", override_reason: "new evidence",
      changes: { verdict: "confirmed", verdict_rationale: "new evidence", counter_evidence: "reviewed" } }))
      .toMatchObject({ reopen_ledger_required: true, suggested_tools: ["reopen_ledger"] });

    const duplicateLedger = createLedgerIntent(db, { project_key: "test_project", repo_path: project, name: "duplicate ledger" }).ledger_id;
    const targetLedger = createLedgerIntent(db, { project_key: "test_project", repo_path: project, name: "target ledger" }).ledger_id;
    const duplicate = report(duplicateLedger).bug_id as string, target = report(targetLedger).bug_id as string;
    markDuplicate(db, { ledger_id: duplicateLedger, bug_id: duplicate, expected_revision: 1, actor_id: "reviewer",
      canonical_bug_ref: { ledger_id: targetLedger, bug_id: target }, expected_target_revision: 1 });
    closeLedgerIntent(db, { ledger_id: duplicateLedger });
    expect(correctBug(db, { ledger_id: duplicateLedger, bug_id: duplicate, expected_revision: 2, actor_id: "editor", override_reason: "not a duplicate",
      changes: { duplicate_of: null } })).toMatchObject({ reopen_ledger_required: true, suggested_tools: ["reopen_ledger"] });
  });

  it("rejects a known-closed ledger before resolving report locations", () => {
    const ledgerId = createLedger();
    closeLedgerIntent(db, { ledger_id: ledgerId });

    expect(() => reportBug(db, {
      ...reportArgs(ledgerId),
      location: { path: "src/does-not-exist.ts", start_line: 1 },
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_CLOSED",
      extra: { suggested_tools: ["reopen_ledger"] },
    }));
    expect(bugCount()).toBe(0);
  });

  it("rejects normal public writes after closure, leaving the bug untouched", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    verifyBug(db,{ledger_id:ledgerId,bug_id:bug.bug_id as string,expected_revision:1,actor_id:"verifier",verdict:"refuted",rationale:"not a defect",counter_evidence:"checked"});
    closeLedgerIntent(db, { ledger_id: ledgerId });

    const attempts = [
      () => report(ledgerId),
      () => appendNoteIntent(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        actor_id: "reviewer",
        text: "late note",
      }),
      () => verifyBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        expected_revision: 2,
        actor_id: "verifier",
        verdict: "confirmed",
        rationale: "late verdict",
        counter_evidence: "none",
      }),
      () => resolveBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        expected_revision: 2,
        actor_id: "fixer",
        resolution: "fixed",
      }),
      // reopen forces past the resolution-axis guard, so it must still be rejected
      // on a sealed ledger rather than slipping through on that force.
      () => reopenBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id as string,
        expected_revision: 2,
        actor_id: "reopener",
        reason: "late reopen",
      }),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    }

    const record = getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id as string],
      include_history: true,
    }).bugs[0] as Record<string, unknown>;
    expect(record).toMatchObject({
      revision: 2,
      verdict: "refuted",
      resolution: "open",
      notes: [],
      history: expect.arrayContaining([expect.objectContaining({field:"verdict",new_value:"refuted"})]),
    });
    expect(bugCount()).toBe(1);
  });

  it("allows an explicit administrative correction after closure", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId);
    verifyBug(db,{ledger_id:ledgerId,bug_id:bug.bug_id as string,expected_revision:1,actor_id:"verifier",verdict:"refuted",rationale:"not a defect",counter_evidence:"checked"});
    closeLedgerIntent(db, { ledger_id: ledgerId });
    expect(correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id as string,
      expected_revision: 2,
      actor_id: "orchestrator",
      override_reason: "repair a title after final review",
      changes: { title: "corrected after closure" },
    })).toMatchObject({ revision: 3, changed: ["title"] });
  });
});

describe("report_bug with initial verdict", () => {
  it("lands verified at revision 1 and resolves without a separate verify pass", () => {
    const ledgerId = createLedger();
    const r = reportBug(db, {
      ...reportArgs(ledgerId),
      verdict: "confirmed",
      verdict_rationale: "the increment is unconditional",
      counter_evidence: "checked call sites for a compensating decrement; none exists",
    }) as { bug_id: string; revision: number; status: string };
    expect(r.status).toBe("confirmed");
    expect(r.revision).toBe(1);
    const record = getBugs(db, { ledger_id: ledgerId, bug_ids: [r.bug_id] }).bugs[0] as {
      verdict: string; self_verified: boolean; verifier: { actor_id: string };
    };
    expect(record.verdict).toBe("confirmed");
    expect(record.self_verified).toBe(true);
    expect(record.verifier.actor_id).toBe("finder");
    const resolved = resolveBug(db, {
      ledger_id: ledgerId, bug_id: r.bug_id, expected_revision: 1,
      actor_id: "fixer", resolution: "fixed",
    }) as { resolution: string };
    expect(resolved.resolution).toBe("fixed");
  });

  it("lands as pending when the group is omitted, as before", () => {
    const ledgerId = createLedger();
    const r = report(ledgerId) as { status: string };
    expect(r.status).toBe("pending");
  });

  it("threads view toggles through the single-id get_bugs path", () => {
    const ledgerId = createLedger();
    const r = report(ledgerId) as { bug_id: string };
    appendNoteIntent(db, { ledger_id: ledgerId, bug_id: r.bug_id, actor_id: "v", text: "note" });
    const rec = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [r.bug_id],
      include_excerpts: false, include_notes: false,
    }).bugs[0] as { locations: Record<string, unknown>[] } & Record<string, unknown>;
    expect("notes" in rec).toBe(false);
    expect("excerpt" in rec.locations[0]).toBe(false);
    expect(rec.locations[0].drift).toBe("unchanged");
  });

  it("uses batched get_bugs semantics when multiple ids are requested", () => {
    const ledgerId = createLedger();
    const first = report(ledgerId) as { bug_id: string };
    const second = report(ledgerId) as { bug_id: string };
    const rec = getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [first.bug_id, second.bug_id],
      include_excerpts: false,
      include_notes: false,
    }) as { bugs: { bug_id: string; revision: number }[]; omitted: string[] };
    expect(rec.bugs.map((b) => b.bug_id)).toEqual([first.bug_id, second.bug_id]);
    expect(rec.omitted).toEqual([]);
  });

  it("rejects an empty override_reason in correct_bug", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId) as { bug_id: string };
    expect(() => correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id,
      expected_revision: 1,
      actor_id: "admin",
      override_reason: "   ",
      changes: { title: "revised title" },
    })).toThrowError(expect.objectContaining({
      code: "INVALID_OVERRIDE_REASON",
      field: "override_reason",
    }));
  });

  it("applies override_reason validation before structured corrections", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId) as { bug_id: string };
    expect(() => correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id,
      expected_revision: 1,
      actor_id: "admin",
      override_reason: "   ",
      changes: { code_path: "run(value) reaches return expression directly" },
    })).toThrowError(expect.objectContaining({
      code: "INVALID_OVERRIDE_REASON",
      field: "override_reason",
    }));

    const record = getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id],
      include_history: true,
    }).bugs[0] as { code_path: string; revision: number; history: { field: string }[] };
    expect(record).toMatchObject({
      revision: 1,
      code_path: "run(value) reaches the return expression directly",
    });
    expect(record.history).toEqual([]);
  });

  it("surfaces INVALID_OVERRIDE_REASON if logCorrection sees an effectively empty override_reason", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId) as { bug_id: string };
    const originalTrim = String.prototype.trim;
    let trimCalls = 0;

    try {
      String.prototype.trim = function (this: string) {
        trimCalls += 1;
        const raw = `${this}`;
        if (raw !== "   ") return originalTrim.call(this);
        return trimCalls === 1 ? "override ok" : "";
      } as any;

      expect(() => correctBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id,
        expected_revision: 1,
        actor_id: "admin",
        override_reason: "   ",
        changes: { code_path: "a different path than the original" },
      })).toThrowError(expect.objectContaining({
        code: "INVALID_OVERRIDE_REASON",
        field: "override_reason",
      }));
      expect(trimCalls).toBeGreaterThanOrEqual(2);
    } finally {
      String.prototype.trim = originalTrim;
    }

    const record = getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id],
      include_history: true,
    }).bugs[0] as { revision: number; code_path: string; history: { field: string }[] };
    expect(record).toMatchObject({
      revision: 1,
      code_path: "run(value) reaches the return expression directly",
    });
    expect(record.history).toEqual([]);
  });

  it("re-checks override_reason validity during structured correction logging", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId) as { bug_id: string };
    const originalTrim = String.prototype.trim;
    let trimCalls = 0;

    try {
      String.prototype.trim = function (this: string) {
        trimCalls += 1;
        const raw = `${this}`;
        if (raw === "override ok") {
          return trimCalls === 2 ? "override ok" : "";
        }
        return originalTrim.call(this);
      } as any;

      expect(() => correctBug(db, {
        ledger_id: ledgerId,
        bug_id: bug.bug_id,
        expected_revision: 1,
        actor_id: "admin",
        override_reason: "override ok",
        changes: { code_path: "run(value) returns null for null input" },
      })).toThrowError(expect.objectContaining({
        code: "INVALID_OVERRIDE_REASON",
        field: "override_reason",
      }));
      expect(trimCalls).toBeGreaterThanOrEqual(2);
    } finally {
      String.prototype.trim = originalTrim;
    }

    const record = getBugs(db, {
      ledger_id: ledgerId,
      bug_ids: [bug.bug_id],
      include_history: true,
    }).bugs[0] as { revision: number; history: { field: string }[] };
    expect(record).toMatchObject({ revision: 1 });
    expect(record.history).toEqual([]);
  });

  it("rejects a wont_fix correction carrying a commit_hash", () => {
    const ledgerId = createLedger();
    const bug = report(ledgerId) as { bug_id: string };
    expect(() => correctBug(db, {
      ledger_id: ledgerId,
      bug_id: bug.bug_id,
      expected_revision: 1,
      actor_id: "admin",
      override_reason: "reclassify with explicit reason",
      changes: {
        resolution: "wont_fix",
        resolution_reason: "intended behavior",
        commit_hash: "abc123",
      },
    })).toThrowError(expect.objectContaining({
      code: "INVALID_RESOLUTION_METADATA",
      field: "changes",
      retry: "never",
    }));
    const record = getBugs(db, { ledger_id: ledgerId, bug_ids: [bug.bug_id] }).bugs[0] as { revision: number; resolution: string };
    expect(record).toMatchObject({ revision: 1, resolution: "open" });
  });
});

describe("REVISION_CONFLICT current_state", () => {
  it("keeps the preview advisory and requires a get_bugs refresh", () => {
    const ledgerId = createLedger();
    const r = report(ledgerId) as { bug_id: string };
    verifyBug(db, {
      ledger_id: ledgerId, bug_id: r.bug_id, expected_revision: 1, actor_id: "v",
      verdict: "confirmed", rationale: "holds", counter_evidence: "checked",
    });
    let err: unknown;
    try {
      verifyBug(db, {
        ledger_id: ledgerId, bug_id: r.bug_id, expected_revision: 1, actor_id: "v",
        verdict: "confirmed", rationale: "holds", counter_evidence: "checked",
      });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: "REVISION_CONFLICT",
      message: expect.stringContaining("Refresh it with get_bugs"),
      extra: {
        expected_revision: 1,
        current_revision: 2,
        suggested_tools: ["get_bugs"],
        current_state: { verdict: "confirmed", resolution: "open", duplicate_of: null },
      },
    });
  });
});

describe("correct_bug confidence correction", () => {
  it("corrects a miscalibrated confidence and logs the prior value", () => {
    const ledgerId = createLedger();
    const r = report(ledgerId) as { bug_id: string }; // reported at super_high
    const res = correctBug(db, {
      ledger_id: ledgerId, bug_id: r.bug_id, expected_revision: 1, actor_id: "admin",
      override_reason: "reporter overclaimed certainty",
      changes: { confidence: "low" },
    }) as { changed: string[]; revision: number };
    expect(res.changed).toEqual(["confidence"]);
    expect(res.revision).toBe(2);
    const record = getBugs(db, {
      ledger_id: ledgerId, bug_ids: [r.bug_id], include_history: true,
    }).bugs[0] as unknown as {
      confidence: string;
      history: { field: string; old_value: string | null; new_value: string | null }[];
    };
    expect(record.confidence).toBe("low");
    expect(record.history.find((h) => h.field === "confidence"))
      .toMatchObject({ old_value: "super_high", new_value: "low" });
  });

  it("treats re-asserting the same confidence as a no-op", () => {
    const ledgerId = createLedger();
    const r = report(ledgerId) as { bug_id: string };
    const res = correctBug(db, {
      ledger_id: ledgerId, bug_id: r.bug_id, expected_revision: 1, actor_id: "admin",
      override_reason: "no-op check",
      changes: { confidence: "super_high" },
    }) as { changed: string[]; revision: number };
    expect(res.changed).toEqual([]);
    expect(res.revision).toBe(1);
  });
});
