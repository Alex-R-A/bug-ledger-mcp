import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, closeBug, closeLedger, createLedger, editBug, getBug, reopenLedger } from "../src/ops.js";
import { LedgerError } from "../src/util.js";

let db: Db;
let work: string;
let project: string;

const BUG_FIELDS = {
  title: "t", code_path: "c", invariant: "inv", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "fix",
  severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "finder",
};

function makeLedger(): string {
  return createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }).ledger_id as string;
}

function addStdBug(ledgerId: string) {
  return addBug(db, { ledger_id: ledgerId, location: { path: "src/app.ts", start_line: 1, end_line: 2 }, ...BUG_FIELDS });
}

function makeNonActionable(ledgerId: string, bugId: string): void {
  editBug(db, { ledger_id: ledgerId, bug_id: bugId, actor_id: "verifier", verdict: "refuted", verdict_rationale: "not a defect", counter_evidence: "checked" });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-guards-"));
  project = join(work, "proj");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
  db = openDb(join(work, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("sealed-ledger guard across every mutating call", () => {
  it("add_bug on a closed ledger is guarded and force-escapable", () => {
    const l = makeLedger();
    closeLedger(db, { ledger_id: l });
    expect(() => addStdBug(l)).toThrowError(expect.objectContaining({
      code: "LEDGER_CLOSED",
      retry: "manual_decision",
      extra: { suggested_tools: ["reopen_ledger"] },
    }));
    const res = addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 1 }, ...BUG_FIELDS,
      force: true, reason: "straggler finding from interrupted run",
    });
    expect(res.bug_id).toBe("B-001");
  });

  it("edit_bug on a closed ledger is guarded and force-escapable", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    makeNonActionable(l,id);
    closeLedger(db, { ledger_id: l });
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low", force: true, reason: "late adjustment" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { severity: string }).severity).toBe("low");
  });

  it("close_ledger is idempotent and reports it", () => {
    const l = makeLedger();
    closeLedger(db, { ledger_id: l });
    const second = closeLedger(db, { ledger_id: l }) as { status: string; note?: string };
    expect(second.status).toBe("closed");
    expect(second.note).toBe("already closed");
  });

  it("reopen_ledger unseals a closed ledger so normal writes resume, and is idempotent", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    makeNonActionable(l,id);
    closeLedger(db, { ledger_id: l });
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    const reopened = reopenLedger(db, { ledger_id: l }) as { status: string; note?: string };
    expect(reopened.status).toBe("open");
    // A normal mutation succeeds again after reopen, no force needed.
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { severity: string }).severity).toBe("low");
    // Idempotent: reopening an already-open ledger reports it.
    const again = reopenLedger(db, { ledger_id: l }) as { status: string; note?: string };
    expect(again.status).toBe("open");
    expect(again.note).toBe("already open");
  });

  it("the closed-ledger error points only at the recovery that works for every write", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    makeNonActionable(l,id);
    closeLedger(db, { ledger_id: l });
    try {
      editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(LedgerError);
      const payload = (e as LedgerError).toPayload() as { code: string; suggested_tools?: string[] };
      expect(payload.code).toBe("LEDGER_CLOSED");
      expect(payload.suggested_tools).toEqual(["reopen_ledger"]);
      expect((e as Error).message).not.toContain("correct_bug");
    }
  });
});

describe("force-without-reason rejected on every write path", () => {
  it("rejects on close_bug disposition change", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "already_fixed", actor_id: "f", force: true }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("force=true requires a non-empty reason."),
      }));
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "already_fixed", actor_id: "f", force: true, reason: "  " }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("force=true requires a non-empty reason."),
      }));
  });

  it("rejects on duplicate_of change and on sealed-ledger bypass", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, a) });
    expect(() => editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, b), force: true }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("force=true requires a non-empty reason."),
      }));
    closeBug(db,{ledger_id:l,bug_id:a,resolution:"fixed",actor_id:"f"});
    closeBug(db,{ledger_id:l,bug_id:b,resolution:"fixed",actor_id:"f"});
    closeLedger(db, { ledger_id: l });
    expect(() => appendBugNote(db, { ledger_id: l, bug_id: a, text: "n", actor_id: "z", force: true }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("force=true requires a non-empty reason."),
      }));
  });

  it("rolls back guardless forced add, edit, close, and note writes", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const initialLocations = (db.prepare("SELECT COUNT(*) AS count FROM bug_locations").get() as { count: number }).count;

    expect(() => addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 3 },
      ...BUG_FIELDS,
      force: true,
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: expect.stringContaining("force=true requires a non-empty reason."),
    }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM bugs").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM bug_locations").get()).toEqual({ count: initialLocations });

    expect(() => editBug(db, {
      ledger_id: l, bug_id: id, actor_id: "admin", severity: "low", force: true,
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: expect.stringContaining("force=true requires a non-empty reason."),
    }));
    expect(() => closeBug(db, {
      ledger_id: l, bug_id: id, actor_id: "admin", resolution: "fixed", force: true,
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: expect.stringContaining("force=true requires a non-empty reason."),
    }));
    expect(() => appendBugNote(db, {
      ledger_id: l, bug_id: id, actor_id: "admin", text: "forced note", force: true,
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: expect.stringContaining("force=true requires a non-empty reason."),
    }));

    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as {
      severity: string;
      resolution: string;
      resolver: unknown;
      notes: unknown[];
      history: unknown[];
    };
    expect(bug).toMatchObject({
      severity: "medium",
      resolution: "open",
      resolver: null,
      notes: [],
      history: [],
    });
  });
});

describe("verdict-axis edges", () => {
  it("resetting an already-pending verdict is a no-op, not an error", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    // Was an error; now a no-op so a redundant pending cannot abort a co-submitted change.
    const res = editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "pending", force: true, reason: "x" }) as { changed: string[] };
    expect(res.changed).toEqual([]);
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { verdict: string }).verdict).toBe("pending");
  });

  it("verdict write with only one of rationale/counter-evidence is rejected", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "confirmed", verdict_rationale: "r" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_VERDICT",
        example: expect.objectContaining({
          verdict: "confirmed",
          verdict_rationale: expect.any(String),
          counter_evidence: expect.any(String),
        }),
      }));
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "confirmed", counter_evidence: "c" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_VERDICT",
        example: expect.objectContaining({
          verdict: "confirmed",
          verdict_rationale: expect.any(String),
          counter_evidence: expect.any(String),
        }),
      }));
  });

  it("required verdict fields are not force-bypassable (shape rule, not guard)", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "confirmed", force: true, reason: "trying to skip" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_VERDICT",
        example: expect.objectContaining({
          verdict: "confirmed",
          verdict_rationale: expect.any(String),
          counter_evidence: expect.any(String),
        }),
      }));
  });

  it("duplicate-marking a refuted bug is legal (cross-axis guards resolution only)", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    expect((getBug(db, { ledger_id: l, bug_id: b }) as { duplicate_of: { ledger_id: string; bug_id: string } }).duplicate_of).toEqual({ ledger_id: l, bug_id: a });
  });
});

describe("resolution-axis edges", () => {
  it("wont_fix reason survives same-resolution re-close via patch semantics", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", resolution_reason: "by design", actor_id: "f" });
    // Re-close without repeating the reason: patch keeps it, and the
    // wont_fix-requires-reason check accepts the inherited value.
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", actor_id: "f2" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { resolution_reason: string };
    expect(bug.resolution_reason).toBe("by design");
  });

  it("reopening clears metadata from the failed resolution attempt", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, {
      ledger_id: l, bug_id: id, resolution: "fixed",
      commit_hash: "failed-fix", actor_id: "f1",
    });
    editBug(db, {
      ledger_id: l, bug_id: id, actor_id: "v",
      resolution: "open", force: true, reason: "fix failed verification",
    });
    const reopened = getBug(db, { ledger_id: l, bug_id: id }) as {
      resolution: string; commit_hash: string | null; resolution_reason: string | null; resolver: unknown;
    };
    expect(reopened).toMatchObject({
      resolution: "open",
      commit_hash: null,
      resolution_reason: null,
      resolver: null,
    });
    const reclosed = closeBug(db, {
      ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f2",
    }) as { commit_hash: string | null };
    expect(reclosed.commit_hash).toBeNull();
  });

  it("a guard block names correct_bug, the public override path, not force", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    try {
      closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", resolution_reason: "x", actor_id: "f" });
      expect.unreachable();
    } catch (error) {
      const payload = (error as LedgerError).toPayload() as { code: string; error: string; example: Record<string, string> };
      expect(payload.code).toBe("FORCE_REQUIRED");
      expect(payload.error).toContain('Resolution is already "fixed"');
      expect(payload.error).toContain("changes.resolution");
      expect(payload.error).toContain("correct_bug with override_reason");
      expect(payload.error).not.toMatch(/\bforce\b/i);
      expect(payload.example).toMatchObject({ tool: "correct_bug" });
    }
  });

  it("closing a refuted bug is guarded, force-escapable", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: expect.objectContaining({ tool: "correct_bug" }),
      }));
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f", force: true, reason: "refutation was wrong, fix verified" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { resolution: string }).resolution).toBe("fixed");
  });

  it("closing a duplicate with force works after the guard names the canonical", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    closeBug(db, { ledger_id: l, bug_id: b, resolution: "fixed", actor_id: "f", force: true, reason: "fixed independently before dedup known" });
    expect((getBug(db, { ledger_id: l, bug_id: b }) as { resolution: string }).resolution).toBe("fixed");
  });

  it("same-hash re-close is a merge, not a guarded replacement", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "aaa", actor_id: "f" });
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "aaa", actor_id: "f2" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { commit_hash: string }).commit_hash).toBe("aaa");
  });

  it("explicit null clears optional close metadata while omission preserves it", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, {
      ledger_id: l, bug_id: id, resolution: "already_fixed", actor_id: "fixer",
      commit_hash: "abc", resolution_reason: "fixed upstream",
    });
    closeBug(db, {
      ledger_id: l, bug_id: id, resolution: "already_fixed", actor_id: "admin",
      commit_hash: null, resolution_reason: null, force: true, reason: "metadata was incorrect",
    });
    const cleared = getBug(db, { ledger_id: l, bug_id: id }) as {
      resolution: string;
      commit_hash: string | null;
      resolution_reason: string | null;
    };
    expect(cleared).toMatchObject({
      resolution: "already_fixed",
      commit_hash: null,
      resolution_reason: null,
    });
    const noop = closeBug(db, {
      ledger_id: l, bug_id: id, resolution: "already_fixed", actor_id: "admin",
      commit_hash: null, resolution_reason: null,
    }) as { note?: string };
    expect(noop.note).toBe("no fields changed");
  });

  it("transitioning to fixed clears a retained resolution_reason", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "already_fixed", resolution_reason: "handled elsewhere", actor_id: "f" });
    // Disposition change requires force; fixed must not keep the already_fixed reason.
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f", force: true, reason: "actually fixed here" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { resolution: string; resolution_reason: string | null };
    expect(bug.resolution).toBe("fixed");
    expect(bug.resolution_reason).toBeNull();
  });
});

describe("duplicate_of edges", () => {
  it("targeting a nonexistent bug fails with the bug id named", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    try {
      editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", ...duplicateEditArgs(db, l, a, "B-404") });
      expect.unreachable();
    } catch (error) {
      const payload = (error as LedgerError).toPayload() as { code: string; field: string; bug_id: string };
      expect(payload).toMatchObject({
        code: "BUG_NOT_FOUND",
        field: "duplicate_of",
        bug_ref: { ledger_id: l, bug_id: "B-404" },
      });
    }
  });

  it("re-setting duplicate_of to the same canonical root is a no-op, not a guard", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    // c keeps its asserted edge to b. Re-targeting it to the same visible root is
    // a no-op, so it needs no force and must not replace that edge.
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, b) });
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v2", ...duplicateEditArgs(db, l, c, a) });
    expect((getBug(db, { ledger_id: l, bug_id: c }) as { duplicate_of: { ledger_id: string; bug_id: string } }).duplicate_of).toEqual({ ledger_id: l, bug_id: a });
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE ledger_id = ? AND seq = 3").get(l))
      .toEqual({ duplicate_of_uid: `bug:${l}:2` });
  });

  it("self-duplicate is rejected as a cycle", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    expect(() => editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", ...duplicateEditArgs(db, l, a, a), force: true, reason: "x" }))
      .toThrowError(expect.objectContaining({
        code: "DUPLICATE_CYCLE",
        message: expect.stringContaining("would create a cycle"),
      }));
  });
});

describe("edit bookkeeping", () => {
  it("rejects an empty patch but permits an explicit same-value retry", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v" }))
      .toThrowError(expect.objectContaining({
        code: "EMPTY_PATCH",
        message: expect.stringContaining("edit_bug requires at least one field to change."),
      }));
    const same = editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "medium" }) as { changed: string[] };
    expect(same.changed).toEqual([]);
  });

  it("rejects edits that blank required claim fields", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    for (const field of ["title", "evidence"] as const) {
      expect(() => editBug(db, {
        ledger_id: l, bug_id: id, actor_id: "v", [field]: "   ",
      })).toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: `${field} must be non-empty.`,
      }));
    }
  });

  it("general-field edits record old and new values with actor and force flag", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "verifier-2", evidence: "stronger proof" });
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as
      { history: { field: string; old_value: string; new_value: string; actor: string; forced: number; reason: string | null }[] };
    expect(bug.history).toHaveLength(1);
    expect(bug.history[0]).toMatchObject({
      field: "evidence", old_value: "e", new_value: "stronger proof", actor: "verifier-2", forced: 0, reason: null,
    });
  });

  it("explicit null clears optional edit metadata and clearing null is a no-op", () => {
    const l = makeLedger();
    const id = addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 1 }, ...BUG_FIELDS,
      false_positive_risk: "platform dependent", possible_duplicate_note: "compare B-010",
    }).bug_id as string;
    const cleared = editBug(db, {
      ledger_id: l, bug_id: id, actor_id: "admin",
      false_positive_risk: null, possible_duplicate_note: null,
    }) as { changed: string[] };
    expect(cleared.changed).toEqual(expect.arrayContaining(["false_positive_risk", "possible_duplicate_note"]));
    expect(getBug(db, { ledger_id: l, bug_id: id })).toMatchObject({
      false_positive_risk: null,
      possible_duplicate_note: null,
    });
    const noop = editBug(db, {
      ledger_id: l, bug_id: id, actor_id: "admin",
      false_positive_risk: null, possible_duplicate_note: null,
    }) as { changed: string[] };
    expect(noop.changed).toEqual([]);
  });

  it("forced edits record the reason in the log", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "f2", resolution: "open", force: true, reason: "fix did not hold" });
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as
      { history: { field: string; forced: number; reason: string | null }[] };
    const reopen = bug.history.find((h) => h.field === "resolution" && h.forced === 1);
    expect(reopen?.reason).toBe("fix did not hold");
  });

  it("LedgerError payloads carry allowed values and an example for enum failures", () => {
    const l = makeLedger();
    try {
      addBug(db, { ledger_id: l, location: { path: "src/app.ts", start_line: 1 }, ...BUG_FIELDS, confidence: "absolutely" });
      expect.unreachable();
    } catch (e) {
      const payload = (e as LedgerError).toPayload() as { allowed: string[]; example: Record<string, string> };
      expect(payload.allowed).toContain("super_high");
      expect(payload.example).toBeDefined();
    }
  });
});
