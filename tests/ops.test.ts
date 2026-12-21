import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { openDb, type Db } from "../src/db.js";
import {
  addBug, appendBugNote, BATCH_CAP, SAME_FILE_HINT_CAP, closeBug, closeLedger,
  createLedger, editBug, findLedgers, getBug, getBugsBatch, hotspots, ledgerDetail, listBugs,
  createList, addListItem, moveListItem, removeListItem, removeList, setListItemsDone, reopenListItems,
  listItems, assignListItems, listLists, getListTree, assignLists, listWorkHistory, projectSummary, remainingWork,
  getListItem, readListItemField,
} from "../src/ops.js";
import { LedgerError } from "../src/util.js";

let db: Db;
let work: string;
let project: string;

function makeFile(rel: string, lines: number): void {
  const abs = join(project, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n"));
}

function makeLedger(name = "test run"): string {
  return createLedger(db, { project_key: "test_project", repo_path: project, name }).ledger_id as string;
}

const BUG_FIELDS = {
  title: "off-by-one in pager",
  code_path: "pager builds the slice from limit then offset",
  invariant: "page N must continue exactly where page N-1 ended",
  failure: "offset is applied after limit, so one row is skipped per page",
  evidence: "traced query construction by hand",
  reproduction: { steps: ["request page 1", "request page 2"], observed: "row 11 is missing", expected: "row 11 is present" },
  smallest_safe_fix: "apply offset before limit in the slice",
  severity: "medium",
  confidence: "high",
  categories: ["logic_bug"],
  actor_id: "finder-1",
};

function addStdBug(ledgerId: string, file = "src/app.ts", start = 3, end = 5) {
  return addBug(db, { ledger_id: ledgerId, location: { path: file, start_line: start, end_line: end }, ...BUG_FIELDS });
}

function holdDbLockInChild(holdMs: number): { proc: ReturnType<typeof spawn>; held: Promise<void> } {
  const code = `
    const Database = require(${JSON.stringify(join(process.cwd(), "node_modules", "better-sqlite3"))});
    const db = new Database(${JSON.stringify(join(work, "test.db"))});
    db.pragma("busy_timeout = 5000");
    db.prepare("BEGIN IMMEDIATE").run();
    db.prepare("UPDATE ledgers SET name = name").run();
    process.stdout.write("LOCK_HELD\\n");
    setTimeout(() => {
      db.prepare("COMMIT").run();
      db.close();
    }, ${holdMs});
  `;
  const proc = spawn("node", ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  const held = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("child never took the lock")), 5000);
    const finish = (action: () => void) => {
      clearTimeout(timeout);
      action();
    };
    proc.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("LOCK_HELD")) finish(() => resolve());
    });
    proc.on("error", (error) => finish(() => reject(error)));
    proc.on("exit", (code) => {
      if (code !== null && code !== 0 && code !== 130) {
        finish(() => reject(new Error(`child exited with code ${code}`)));
      }
    });
  });
  return { proc, held };
}

function afterFirstBugRowRead(connection: Db, callback: () => void): () => void {
  const originalPrepare = connection.prepare;
  let fired = false;
  connection.prepare = ((source: string) => {
    const statement = Reflect.apply(originalPrepare, connection, [source]) as ReturnType<Db["prepare"]>;
    if (source === "SELECT * FROM bugs WHERE ledger_id = ? AND seq = ?") {
      const originalGet = statement.get;
      statement.get = ((...params: unknown[]) => {
        const result = Reflect.apply(originalGet, statement, params);
        if (!fired && result !== undefined) {
          fired = true;
          callback();
        }
        return result;
      }) as typeof statement.get;
    }
    return statement;
  }) as Db["prepare"];
  return () => { connection.prepare = originalPrepare; };
}

interface ExecutedStatement {
  source: string;
  params: unknown[];
}

function traceStatementReads(connection: Db): { reads: ExecutedStatement[]; restore: () => void } {
  const originalPrepare = connection.prepare;
  const reads: ExecutedStatement[] = [];
  connection.prepare = ((source: string) => {
    const statement = Reflect.apply(originalPrepare, connection, [source]) as ReturnType<Db["prepare"]>;
    const originalGet = statement.get;
    const originalAll = statement.all;
    statement.get = ((...params: unknown[]) => {
      reads.push({ source, params });
      return Reflect.apply(originalGet, statement, params);
    }) as typeof statement.get;
    statement.all = ((...params: unknown[]) => {
      reads.push({ source, params });
      return Reflect.apply(originalAll, statement, params);
    }) as typeof statement.all;
    return statement;
  }) as Db["prepare"];
  return { reads, restore: () => { connection.prepare = originalPrepare; } };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-test-"));
  project = join(work, "proj");
  mkdirSync(project, { recursive: true });
  makeFile("src/app.ts", 100);
  makeFile("src/deep/nested/util.ts", 30);
  db = openDb(join(work, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("get_bugs batched fetch", () => {
  it("returns empty results for an empty bug_ids request", () => {
    const l = makeLedger();
    const res = getBugsBatch(db, { ledger_id: l, bug_ids: [] }) as { bugs: unknown[]; omitted: string[] };
    expect(res).toEqual({ bugs: [], omitted: [] });
  });

  it("returns records in request order, deduplicating a repeated id", () => {
    const l = makeLedger();
    addStdBug(l); addStdBug(l); addStdBug(l); // B-001..B-003
    const res = getBugsBatch(db, { ledger_id: l, bug_ids: ["B-003", "B-001", "B-003"] }) as unknown as { bugs: { bug_id: string }[] };
    // A repeated id is returned once, in first-occurrence order.
    expect(res.bugs.map((b) => b.bug_id)).toEqual(["B-003", "B-001"]);
  });

  it("a repeated id never lands in both bugs and omitted under a tight budget", () => {
    const l = makeLedger();
    addStdBug(l); // B-001
    const res = getBugsBatch(db, { ledger_id: l, bug_ids: ["B-001", "B-001"], max_chars: 1000 }) as unknown as { bugs: { bug_id: string }[]; omitted: string[] };
    expect(res.bugs.map((b) => b.bug_id)).toEqual(["B-001"]);
    expect(res.omitted).toEqual([]);
  });

  // A lazy implementation could pass without a budget because it eventually reaches the missing id.
  it("throws BUG_NOT_FOUND when an omitted-tail id is absent from the batch", () => {
    const l = makeLedger();
    addStdBug(l); // B-001
    addStdBug(l); // B-002, the budget starts the omitted tail here
    expect(() => getBugsBatch(db, { ledger_id: l, bug_ids: ["B-001", "B-002", "B-999"], max_chars: 1 }))
      .toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND", field: "bug_id" }));
  });

  it("groups each bug's own locations, notes, and history in one batch", () => {
    const l = makeLedger();
    const a = addStdBug(l, "src/app.ts", 1, 2).bug_id as string;              // B-001
    const b = addStdBug(l, "src/deep/nested/util.ts", 3, 4).bug_id as string; // B-002
    appendBugNote(db, { ledger_id: l, bug_id: b, actor_id: "v", text: "note on B-002" });
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    const res = getBugsBatch(db, { ledger_id: l, bug_ids: [a, b], include_history: true }) as unknown as {
      bugs: { locations: { path: string }[]; notes: { text: string }[]; history: { field: string }[] }[];
    };
    expect(res.bugs[0].locations[0].path).toBe("src/app.ts");
    expect(res.bugs[0].notes).toEqual([]);
    expect(res.bugs[0].history.map((h) => h.field)).toContain("verdict");
    expect(res.bugs[1].locations[0].path).toBe("src/deep/nested/util.ts");
    expect(res.bugs[1].notes[0].text).toBe("note on B-002");
    expect(res.bugs[1].history).toEqual([]);
  });

  // A bulk implementation could pass response assertions while still selecting the omitted tail.
  it("does not load related rows for the bounded tail", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    appendBugNote(db, { ledger_id: l, bug_id: b, actor_id: "v", text: "x".repeat(10_000) });
    appendBugNote(db, { ledger_id: l, bug_id: c, actor_id: "v", text: "tail note" });
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    const first = getBug(db, { ledger_id: l, bug_id: a, include_history: true }) as Record<string, unknown>;
    const trace = traceStatementReads(db);
    try {
      const result = getBugsBatch(db, {
        ledger_id: l,
        bug_ids: [a, b, c],
        include_history: true,
        max_chars: JSON.stringify(first).length,
      }) as { bugs: { bug_id: string }[]; omitted: string[] };
      expect(result.bugs.map(({ bug_id }) => bug_id)).toEqual([a]);
      expect(result.omitted).toEqual([b, c]);
    } finally {
      trace.restore();
    }
    const relatedTailReads = trace.reads.filter(({ source, params }) =>
      (source.includes("FROM bug_locations") || source.includes("FROM bug_notes") || source.includes("FROM edit_log"))
      && params[1] === 3);
    expect(trace.reads.some(({ source, params }) => source.includes("FROM bug_locations") && params[1] === 1)).toBe(true);
    expect(trace.reads.some(({ source, params }) => source.includes("FROM bug_notes") && params[1] === 2)).toBe(true);
    expect(relatedTailReads).toEqual([]);
    expect(trace.reads.some(({ source, params }) =>
      source === "SELECT * FROM bugs WHERE ledger_id = ? AND seq = ?" && params[1] === 3)).toBe(false);
  });

  // Checking only the returned shape could pass while SQLite still selects omitted columns and tables.
  it("uses narrow projections when excerpts, notes, and history are disabled", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    appendBugNote(db, { ledger_id: l, bug_id: a, actor_id: "v", text: "hidden note" });
    const trace = traceStatementReads(db);
    try {
      getBugsBatch(db, {
        ledger_id: l,
        bug_ids: [a],
        include_excerpts: false,
        include_notes: false,
        include_history: false,
      });
    } finally {
      trace.restore();
    }
    const locationRead = trace.reads.find(({ source }) => source.includes("FROM bug_locations"));
    expect(locationRead).toBeDefined();
    // Only a bounded prefix is read, to find moved code; never the stored excerpt itself.
    expect(locationRead?.source.replace("substr(excerpt,1,2000) AS anchor", "")).not.toContain("excerpt");
    expect(trace.reads.some(({ source }) => source.includes("FROM bug_notes"))).toBe(false);
    expect(trace.reads.some(({ source }) => source.includes("FROM edit_log"))).toBe(false);
  });

  // A rough or wrapper-inclusive estimate could pass loose caps while violating the record-sum boundary.
  it("applies max_chars to the exact sum of serialized individual records", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const view = { include_excerpts: false, include_notes: false };
    const first = getBug(db, { ledger_id: l, bug_id: a, ...view });
    const second = getBug(db, { ledger_id: l, bug_id: b, ...view });
    const exact = JSON.stringify(first).length + JSON.stringify(second).length;
    const admitted = getBugsBatch(db, {
      ledger_id: l, bug_ids: [a, b], max_chars: exact, ...view,
    }) as { bugs: { bug_id: string }[]; omitted: string[] };
    expect(admitted.bugs.map(({ bug_id }) => bug_id)).toEqual([a, b]);
    expect(admitted.omitted).toEqual([]);
    const bounded = getBugsBatch(db, {
      ledger_id: l, bug_ids: [a, b], max_chars: exact - 1, ...view,
    }) as { bugs: { bug_id: string }[]; omitted: string[] };
    expect(bounded.bugs.map(({ bug_id }) => bug_id)).toEqual([a]);
    expect(bounded.omitted).toEqual([b]);
  });

  it("throws INVALID_JSON_ARRAY when a requested bug has malformed array JSON", () => {
    const l = makeLedger();
    addStdBug(l); // B-001
    addStdBug(l); // B-002
    db.prepare(`UPDATE bugs SET categories = '["logic_bug", "memory"]', tags = '["logic_bug", 7]' WHERE ledger_id = ? AND seq = 2`).run(l);
    expect(() => getBugsBatch(db, { ledger_id: l, bug_ids: ["B-001", "B-002"] })).toThrowError(
      expect.objectContaining({
        code: "INVALID_JSON_ARRAY",
        field: "tags",
        extra: expect.objectContaining({ index: 1, ledger_id: l, bug_id: "B-002" }),
      }),
    );
  });
});

describe("bug read snapshots", () => {
  // A test without a forced interleave could pass even if every SELECT autocommits independently.
  it("keeps the bug row and edit history in one database snapshot", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const writer = openDb(join(work, "test.db"));
    let interleaved = false;
    const restore = afterFirstBugRowRead(db, () => {
      interleaved = true;
      editBug(writer, {
        ledger_id: l,
        bug_id: id,
        actor_id: "writer",
        verdict: "confirmed",
        verdict_rationale: "verified concurrently",
        counter_evidence: "none",
      });
    });
    try {
      const record = getBugsBatch(db, {
        ledger_id: l,
        bug_ids: [id],
        include_history: true,
      }) as unknown as { bugs: { verdict: string; history: { field: string }[] }[] };
      expect(interleaved).toBe(true);
      expect(record.bugs[0].verdict).toBe("pending");
      expect(record.bugs[0].history).toEqual([]);
      expect((getBug(writer, { ledger_id: l, bug_id: id }) as { verdict: string }).verdict).toBe("confirmed");
    } finally {
      restore();
      writer.close();
    }
  });

  // Verdict/history consistency alone could pass while duplicate traversal escapes the snapshot.
  it("resolves a duplicate root inside the same database snapshot", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    const writer = openDb(join(work, "test.db"));
    let interleaved = false;
    const restore = afterFirstBugRowRead(db, () => {
      interleaved = true;
      editBug(writer, { ledger_id: l, bug_id: a, actor_id: "writer", ...duplicateEditArgs(writer, l, a, c) });
    });
    try {
      const record = getBug(db, { ledger_id: l, bug_id: b }) as { duplicate_of: { ledger_id: string; bug_id: string } };
      expect(interleaved).toBe(true);
      expect(record.duplicate_of).toEqual({ ledger_id: l, bug_id: a });
      expect((getBug(writer, { ledger_id: l, bug_id: b }) as { duplicate_of: { ledger_id: string; bug_id: string } }).duplicate_of).toEqual({ ledger_id: l, bug_id: c });
    } finally {
      restore();
      writer.close();
    }
  });

  it("rejects a stored duplicate cycle without inventing a canonical address", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    db.prepare("UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=?").run(`bug:${l}:2`, l, 1);
    db.prepare("UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=?").run(`bug:${l}:1`, l, 2);
    expect(() => getBugsBatch(db, { ledger_id: l, bug_ids: [a, b] }))
      .toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
  });

  // A mocked drift value could pass without proving where real filesystem I/O occurs.
  it("ends the database transaction before reading a source file for drift", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const originalReadSync = fs.readSync;
    const transactionStates: boolean[] = [];
    fs.readSync = ((...params: unknown[]) => {
      if (params[4] === 0) transactionStates.push(db.inTransaction);
      return Reflect.apply(originalReadSync, fs, params);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      getBugsBatch(db, { ledger_id: l, bug_ids: [id] });
    } finally {
      fs.readSync = originalReadSync;
      syncBuiltinESMExports();
    }
    expect(transactionStates.length).toBeGreaterThan(0);
    expect(transactionStates).toEqual(transactionStates.map(() => false));
  });
});

describe("create_ledger", () => {
  it("identifies an existing audit before reporting a genuine prefix collision", () => {
    const args = { project_key: "Retry Audit", repo_path: project, name: "First audit", bug_prefix: "RETRY-AUDIT" };
    const existing = createLedger(db, args);
    for (const attempt of [args, { ...args, bug_prefix: "DIFFERENT-PREFIX" }]) {
      expect(() => createLedger(db, attempt)).toThrowError(expect.objectContaining({
        code: "LEDGER_NAME_TAKEN", field: "name", extra: { existing_ledger_id: existing.ledger_id, suggested_tools: ["find_ledgers"] },
      }));
    }
    expect(() => createLedger(db, { ...args, name: "Different audit" }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_PREFIX_TAKEN", field: "bug_prefix" }));
    expect(findLedgers(db, { project_key: "retry_audit", name_fragment: "First audit" }).ledgers.map(row => row.ledger_id))
      .toEqual([existing.ledger_id]);
  });

  it("prioritizes the existing audit even when a uniqueness collision occurs after prechecks", () => {
    const args = { project_key: "race", repo_path: project, name: "First audit", bug_prefix: "RACE-AUDIT" };
    const existing = createLedger(db, args), originalPrepare = db.prepare;
    let nameChecks = 0, prefixChecks = 0;
    db.prepare = ((source: string) => {
      const statement = Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
      if (source.startsWith("SELECT id FROM ledgers WHERE project_key = ?") && ++nameChecks === 1) {
        statement.get = (() => undefined) as typeof statement.get;
      }
      if (source.startsWith("SELECT 1 FROM ledgers WHERE bug_prefix=?") && ++prefixChecks === 1) {
        statement.get = (() => undefined) as typeof statement.get;
      }
      return statement;
    }) as typeof db.prepare;
    try {
      expect(() => createLedger(db, args)).toThrowError(expect.objectContaining({
        code: "LEDGER_NAME_TAKEN", extra: { existing_ledger_id: existing.ledger_id, suggested_tools: ["find_ledgers"] },
      }));
      expect(nameChecks).toBeGreaterThan(1);
    } finally { db.prepare = originalPrepare; }
    expect(findLedgers(db, { project_key: "race" }).total).toBe(1);
  });

  it("returns an unguessable id and tree_state none for non-git paths", () => {
    const rec = createLedger(db, { project_key: "test_project", repo_path: project, name: "run" });
    expect(rec.ledger_id).toMatch(/^L-[0-9a-f]{16}$/);
    expect(rec.tree_state).toBe("none");
    expect(rec.status).toBe("open");
  });

  it("captures commit and dirty flag in a git repo", () => {
    execFileSync("git", ["init", "-q"], { cwd: project });
    execFileSync("git", ["add", "-A"], { cwd: project });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: project });
    writeFileSync(join(project, "dirty.txt"), "x");
    const rec = createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }) as { tree_state: { commit: string; dirty: boolean } };
    expect(rec.tree_state.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(rec.tree_state.dirty).toBe(true);
  });

  it("captures clean-tree state in a git repo", () => {
    execFileSync("git", ["init", "-q"], { cwd: project });
    execFileSync("git", ["add", "-A"], { cwd: project });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: project });
    const rec = createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }) as { tree_state: { commit: string; dirty: boolean } };
    expect(rec.tree_state.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(rec.tree_state.dirty).toBe(false);
  });

  it("rejects relative project paths", () => {
    expect(() => createLedger(db, { project_key: "test_project", repo_path: "rel/path", name: "x" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("repo_path must be absolute"),
      }));
  });

  it("translates concurrent UNIQUE violations to LEDGER_NAME_TAKEN", () => {
    const originalPrepare = db.prepare;
    db.prepare = ((source: string) => {
      const statement = Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
      if (typeof source === "string" && source.includes("INSERT INTO ledgers")) {
        statement.run = (() => {
          const error = new Error("simulated concurrent insert") as Error & { code?: string };
          error.code = "SQLITE_CONSTRAINT_UNIQUE";
          throw error;
        }) as unknown as typeof statement.run;
      }
      return statement;
    }) as typeof db.prepare;

    try {
      expect(() => createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }))
        .toThrowError(expect.objectContaining({
          code: "LEDGER_NAME_TAKEN",
          field: "name",
          retry: "never",
          extra: { suggested_tools: ["find_ledgers"] },
        }));
      expect((db.prepare("SELECT COUNT(*) AS count FROM ledgers WHERE repo_path = ? AND name = ?").get(project, "run") as { count: number }).count)
        .toBe(0);
    } finally {
      db.prepare = originalPrepare;
    }
  });

  it("rethrows non-constraint SQL errors when creating ledgers", () => {
    const originalPrepare = db.prepare;
    db.prepare = ((source: string) => {
      const statement = Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
      if (typeof source === "string" && source.includes("INSERT INTO ledgers")) {
        statement.run = (() => {
          const error = new Error("simulated storage failure") as Error & { code?: string };
          error.code = "SQLITE_IOERR";
          throw error;
        }) as unknown as typeof statement.run;
      }
      return statement;
    }) as typeof db.prepare;

    try {
      expect(() => createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }))
        .toThrowError(expect.objectContaining({ code: "SQLITE_IOERR", message: "simulated storage failure" }));
    } finally {
      db.prepare = originalPrepare;
    }
  });
});

describe("add_bug location validation", () => {
  it("rejects files outside the project root", () => {
    expect(() => addBug(db, { ledger_id: makeLedger(), location: { path: "../escape.ts", start_line: 1 }, ...BUG_FIELDS }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_OUTSIDE_PROJECT",
        message: expect.stringContaining("Path is outside the project root:"),
        extra: { repo_path: expect.any(String) },
        example: { path: "src/example.ts" },
      }));
  });

  it("rejects nonexistent files", () => {
    expect(() => addBug(db, { ledger_id: makeLedger(), location: { path: "src/ghost.ts", start_line: 1 }, ...BUG_FIELDS }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_FILE_MISSING",
        message: expect.stringContaining("File does not exist under the project:"),
        extra: { repo_path: expect.any(String) },
      }));
  });

  it("rejects out-of-bounds ranges and reports the current line count", () => {
    try {
      addBug(db, { ledger_id: makeLedger(), location: { path: "src/app.ts", start_line: 90, end_line: 150 }, ...BUG_FIELDS });
      expect.unreachable();
    } catch (e) {
      const err = e as LedgerError;
      expect(err.message).toBe('Line range 90-150 is out of bounds for "src/app.ts", which currently has 100 lines. Re-read the file and resubmit with current line numbers.');
      expect(err.code).toBe("LOCATION_RANGE_INVALID");
      expect(err.extra?.current_line_count).toBe(100);
    }
  });

  it("truncates excerpts beyond the line limit with a marker", () => {
    const l = makeLedger();
    const id = addStdBug(l, "src/app.ts", 1, 100).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { excerpt: string; truncated: boolean }[] };
    expect(bug.locations[0].truncated).toBe(true);
    expect(bug.locations[0].excerpt).toContain("[truncated: showing 50 of 100 lines]");
  });

  it("accepts absolute paths and stores them project-relative", () => {
    const l = makeLedger();
    const res = addBug(db, { ledger_id: l, location: { path: join(project, "src/app.ts"), start_line: 1 }, ...BUG_FIELDS });
    const bug = getBug(db, { ledger_id: l, bug_id: res.bug_id as string }) as { locations: { path: string }[] };
    expect(bug.locations[0].path).toBe("src/app.ts");
  });

  it("rejects empty categories", () => {
    expect(() => addBug(db, {
      ledger_id: makeLedger(),
      location: { path: "src/app.ts", start_line: 1 },
      ...BUG_FIELDS,
      categories: [],
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: "categories is required and must be non-empty.",
    }));
  });

  it("rejects malformed reproduction payloads", () => {
    expect(() => addBug(db, {
      ledger_id: makeLedger(),
      location: { path: "src/app.ts", start_line: 1 },
      ...BUG_FIELDS,
      reproduction: { steps: [], observed: "throws", expected: "returns" },
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: "reproduction requires non-empty steps, observed, and expected.",
    }));
  });

  it("rejects reproduction where observed is whitespace", () => {
    expect(() => addBug(db, {
      ledger_id: makeLedger(),
      location: { path: "src/app.ts", start_line: 1 },
      ...BUG_FIELDS,
      reproduction: { steps: ["request page 1"], observed: "  ", expected: "returns row 1" },
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: "reproduction requires non-empty steps, observed, and expected.",
    }));
  });

  it("rejects adding a bug when the next sequence would exceed JS safe integers", () => {
    const l = makeLedger();
    db.prepare(`
      INSERT INTO bugs (
        ledger_id, seq, title, code_path, invariant, failure, evidence, reproduction,
        smallest_safe_fix, severity, confidence, categories, tags, reporter_actor, created_at
      ) VALUES (?, ?, 't', 'c', 'inv', 'f', 'e', '{"steps":["s"],"observed":"o","expected":"x"}',
        'fix', 'low', 'high', '["logic_bug"]', '[]', 'seed', ?)
    `).run(l, Number.MAX_SAFE_INTEGER, new Date().toISOString());

    expect(() =>
      addBug(db, { ledger_id: l, location: { path: "src/app.ts", start_line: 1 }, ...BUG_FIELDS }),
    ).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: "The next bug id is outside the supported safe-integer range.",
    }));
  });
});

describe("enum normalization", () => {
  it("normalizes case, spaces, hyphens, apostrophes", () => {
    const l = makeLedger();
    const id = addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 1 },
      ...BUG_FIELDS, severity: "  Medium ", confidence: "Super High", categories: ["Logic-Bug"],
    }).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "Confirmed", verdict_rationale: "r", counter_evidence: "c" });
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "WON'T FIX", resolution_reason: "by design", actor_id: "f" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as Record<string, unknown>;
    expect(bug.severity).toBe("medium");
    expect(bug.confidence).toBe("super_high");
    expect(bug.verdict).toBe("confirmed");
    expect(bug.resolution).toBe("wont_fix");
  });

  it("rejects unknown enums and lists allowed values", () => {
    try {
      addBug(db, { ledger_id: makeLedger(), location: { path: "src/app.ts", start_line: 1 }, ...BUG_FIELDS, severity: "catastrophic" });
      expect.unreachable();
    } catch (e) {
      expect((e as LedgerError).allowed).toContain("critical");
    }
  });

  it("parses lenient bug id forms", () => {
    const l = makeLedger();
    addStdBug(l);
    expect((getBug(db, { ledger_id: l, bug_id: "b-1" }) as { bug_id: string }).bug_id).toBe("B-001");
    expect((getBug(db, { ledger_id: l, bug_id: "1" }) as { bug_id: string }).bug_id).toBe("B-001");
  });
});

describe("verdict axis", () => {
  it("requires rationale and counter-evidence atomically", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "confirmed" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_VERDICT",
        example: {
          verdict: "confirmed",
          verdict_rationale: "<why this verdict>",
          counter_evidence: "<what was considered against it>",
        },
      }));
  });

  it("one-shot: second verdict write rejected, error names prior actor and next move", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    try {
      editBug(db, { ledger_id: l, bug_id: id, actor_id: "v2", verdict: "refuted", verdict_rationale: "r2", counter_evidence: "c2" });
      expect.unreachable();
    } catch (e) {
      const err = e as LedgerError;
      expect(err.message).toContain('already "confirmed"');
      expect(err.message).toContain("v1");
      expect(err.message).toContain("append_bug_note");
      expect(err.code).toBe("VERDICT_ALREADY_SET");
    }
  });

  it("force overwrites a verdict; force without reason rejected", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v2", verdict: "refuted", verdict_rationale: "r2", counter_evidence: "c2", force: true }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("force=true requires a non-empty reason."),
      }));
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v2", verdict: "refuted", verdict_rationale: "r2", counter_evidence: "c2", force: true, reason: "consensus" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { verdict: string }).verdict).toBe("refuted");
  });

  it("pending reset requires force and clears the verification layer; next write unguarded", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "orch", verdict: "pending", force: true, reason: "refutation was wrong, re-verify" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as Record<string, unknown>;
    expect(bug.verdict).toBe("pending");
    expect(bug.verdict_rationale).toBeNull();
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v3", verdict: "confirmed", verdict_rationale: "r3", counter_evidence: "c3" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { verdict: string }).verdict).toBe("confirmed");
  });

  it("pending reset clears prior counter evidence", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    const before = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'counter_evidence'",
    ).get(l, 1) as { c: number }).c;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "orch", verdict: "pending", force: true, reason: "rerun" });
    const after = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'counter_evidence'",
    ).get(l, 1) as { c: number }).c;
    expect(after).toBe(before + 1);
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { verdict: string; counter_evidence: string | null }).counter_evidence).toBeNull();
  });

  it("pending reset only clears counter evidence when rationale was already cleared", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    db.prepare("UPDATE bugs SET verdict_rationale = NULL WHERE ledger_id = ? AND seq = 1").run(l);
    const before = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'counter_evidence'",
    ).get(l, 1) as { c: number }).c;
    const beforeRationale = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'verdict_rationale'",
    ).get(l, 1) as { c: number }).c;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "orch", verdict: "pending", force: true, reason: "rerun" });
    const after = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'counter_evidence'",
    ).get(l, 1) as { c: number }).c;
    const afterRationale = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'verdict_rationale'",
    ).get(l, 1) as { c: number }).c;
    expect(after).toBe(before + 1);
    expect(afterRationale).toBe(beforeRationale);
    expect((db.prepare("SELECT verdict_rationale FROM bugs WHERE ledger_id = ? AND seq = 1").get(l) as { verdict_rationale: string | null }).verdict_rationale).toBeNull();
  });

  it("pending reset skips missing counter-evidence cleanup when it was already null", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v1", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    db.prepare("UPDATE bugs SET counter_evidence = NULL WHERE ledger_id = ? AND seq = 1").run(l);
    const before = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'verdict_rationale'",
    ).get(l, 1) as { c: number }).c;
    const beforeCounter = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'counter_evidence'",
    ).get(l, 1) as { c: number }).c;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "orch", verdict: "pending", force: true, reason: "rerun" });
    const after = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'verdict_rationale'",
    ).get(l, 1) as { c: number }).c;
    const afterCounter = (db.prepare(
      "SELECT COUNT(*) AS c FROM edit_log WHERE ledger_id = ? AND bug_seq = ? AND field = 'counter_evidence'",
    ).get(l, 1) as { c: number }).c;
    expect(after).toBe(before + 1);
    expect(afterCounter).toBe(beforeCounter);
  });

  it("reports unknown prior actor and time when overwriting a prior terminal verdict", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    db.prepare("UPDATE bugs SET verdict='confirmed', verifier_actor=NULL, verified_at=NULL, verdict_rationale='r', counter_evidence='c' WHERE ledger_id = ? AND seq = ?").run(l, 1);
    try {
      editBug(db, { ledger_id: l, bug_id: id, actor_id: "v2", verdict: "refuted", verdict_rationale: "r2", counter_evidence: "c2" });
      expect.unreachable();
    } catch (e) {
      const err = e as LedgerError;
      expect(err.code).toBe("VERDICT_ALREADY_SET");
      expect(err.message).toContain('Verdict is already "confirmed", set by unknown at unknown.');
      expect(err.message).toMatch(/correct_bug.*override_reason.*verdict, verdict_rationale and counter_evidence in changes.*append_bug_note/);
    }
  });

  it("is a no-op when forcing the same non-open resolution", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    const before = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as {
      revision: number;
      history: { field: string }[];
    };
    const beforeResolutionLogs = before.history.filter((h) => h.field === "resolution").length;
    const direct = editBug(db, {
      ledger_id: l,
      bug_id: id,
      actor_id: "admin",
      resolution: "fixed",
      force: true,
      reason: "state is already fixed",
    }) as { changed: string[]; note?: string };

    expect(direct.changed).toEqual([]);
    expect(direct.note).toBe("no fields changed");
    const bug = getBug(db, {
      ledger_id: l,
      bug_id: id,
      include_history: true,
    }) as {
      resolution: string;
      revision: number;
      history: { field: string }[];
    };
    expect(bug.resolution).toBe("fixed");
    expect(bug.revision).toBe(before.revision);
    expect(bug.history.filter((h) => h.field === "resolution")).toHaveLength(beforeResolutionLogs);
  });

  it("cross-axis: refuting a closed-fixed bug requires force", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
      }));
  });
});

describe("resolution axis", () => {
  it("close_bug rejects resolution=open and points at the reopen contract", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "open", actor_id: "f" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("Use reopen_bug"),
        example: { tool: "reopen_bug", ledger_id: l, bug_id: id, expected_revision: 1,
          actor_id: "f", reason: expect.any(String) },
      }));
  });

  it("wont_fix requires a reason", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", actor_id: "f" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("wont_fix requires resolution_reason."),
      }));
  });

  it("patch semantics: re-close merges the commit hash, omitted fields never clear", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "fixer" });
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "abc123", actor_id: "orch" });
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "stale-retry" });
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { commit_hash: string };
    expect(bug.commit_hash).toBe("abc123");
  });

  it("disposition change and different-hash replacement require force", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "abc123", actor_id: "f" });
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", resolution_reason: "x", actor_id: "f" }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
      }));
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "def456", actor_id: "f" }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
      }));
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "def456", actor_id: "f", force: true, reason: "first hash was the wrong branch" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { commit_hash: string }).commit_hash).toBe("def456");
  });

  it("reopen contract: edit-force reopens, unforced edit rejected", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "f2", resolution: "open" }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
      }));
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "f2", resolution: "open", force: true, reason: "fix verified still broken" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { resolution: string }).resolution).toBe("open");
  });

  it("allows forced non-open resolution corrections through edit_bug", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const reopened = editBug(db, { ledger_id: l, bug_id: id, actor_id: "f", resolution: "fixed", force: true, reason: "classification mistake" });
    expect(reopened.changed).toContain("resolution");
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { resolution: string }).resolution).toBe("fixed");
  });

  it("reopen force clears commit hash and resolution reason", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, {
      ledger_id: l,
      bug_id: id,
      resolution: "fixed",
      commit_hash: "abc123",
      actor_id: "f",
    });
    const seq = Number(id.slice(2));
    db.prepare("UPDATE bugs SET resolution_reason = 'by design' WHERE ledger_id = ? AND seq = ?").run(l, seq);
    const reopened = editBug(db, {
      ledger_id: l,
      bug_id: id,
      actor_id: "admin",
      resolution: "open",
      force: true,
      reason: "still open on repro",
    }) as { changed: string[] };

    expect(reopened.changed.sort()).toEqual(["commit_hash", "resolution", "resolution_reason"]);
    const reopenedBug = getBug(db, { ledger_id: l, bug_id: id }) as {
      resolution: string; commit_hash: string | null; resolution_reason: string | null;
    };
    expect(reopenedBug.resolution).toBe("open");
    expect(reopenedBug.commit_hash).toBeNull();
    expect(reopenedBug.resolution_reason).toBeNull();
  });

  it("reopens with force can patch an existing non-open bug from edit_bug", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const reopened = editBug(db, {
      ledger_id: l,
      bug_id: id,
      actor_id: "admin",
      resolution: "fixed",
      force: true,
      reason: "backfill missing resolution",
    }) as { changed: string[] };
    expect(reopened.changed).toEqual(["resolution"]);
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { resolution: string }).resolution).toBe("fixed");
  });

  it("updates categories when a new set differs and rejects empty edits", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => editBug(db, {
      ledger_id: l,
      bug_id: id,
      actor_id: "v",
      categories: [],
      force: true,
      reason: "categories cannot be empty",
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: expect.stringContaining("categories must be non-empty."),
    }));

    const updated = editBug(db, {
      ledger_id: l,
      bug_id: id,
      actor_id: "v",
      categories: ["security", "logic_bug"],
    }) as { changed: string[] };
    expect(updated.changed).toEqual(["categories"]);
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { categories: string[] }).categories)
      .toEqual(["logic_bug", "security"]);
  });
});

describe("append_bug_note", () => {
  it("rejects empty note text", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => appendBugNote(db, { ledger_id: l, bug_id: id, actor_id: "v", text: "   " }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("Note text must be non-empty."),
      }));
  });
});

describe("duplicate_of", () => {
  it("stores the asserted edge while presenting the canonical root", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, b) });
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE ledger_id = ? AND seq = 3").get(l))
      .toEqual({ duplicate_of_uid: `bug:${l}:2` });
    expect((getBug(db, { ledger_id: l, bug_id: c }) as { duplicate_of: { ledger_id: string; bug_id: string } }).duplicate_of).toEqual({ ledger_id: l, bug_id: a });
  });

  it("restores the asserted target when an intermediate edge is cleared", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", ...duplicateEditArgs(db, l, a, c) });
    expect((getBug(db, { ledger_id: l, bug_id: b }) as { duplicate_of: { ledger_id: string; bug_id: string } }).duplicate_of).toEqual({ ledger_id: l, bug_id: c });
    editBug(db, {
      ledger_id: l, bug_id: a, actor_id: "admin", ...duplicateEditArgs(db, l, a, null),
      force: true, reason: "the intermediate duplicate assertion was wrong",
    });
    const restored = getBug(db, { ledger_id: l, bug_id: b, include_history: true }) as {
      duplicate_of: { ledger_id: string; bug_id: string };
      revision: number;
      history: { field: string; actor: string; new_value: string | null }[];
    };
    expect(restored.duplicate_of).toEqual({ ledger_id: l, bug_id: a });
    expect(restored.revision).toBe(2);
    expect(restored.history.filter((entry) => entry.field === "duplicate_of_uid"))
      .toEqual([expect.objectContaining({ actor: "v", new_value: JSON.stringify({ uid: `bug:${l}:1`, bug_ref: { ledger_id: l, bug_id: a } }) })]);
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE ledger_id = ? AND seq = 2").get(l))
      .toEqual({ duplicate_of_uid: `bug:${l}:1` });
  });

  it("rejects cycles regardless of force", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    expect(() => editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", ...duplicateEditArgs(db, l, a, b), force: true, reason: "x" }))
      .toThrowError(expect.objectContaining({
        code: "DUPLICATE_CYCLE",
        message: expect.stringContaining("would create a cycle"),
      }));
  });

  it("duplicate-marking a closed bug requires force; clearing requires force", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: b, resolution: "fixed", actor_id: "f" });
    expect(() => editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
      }));
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, a) });
    expect(() => editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, null) }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        retry: "manual_decision",
        example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
      }));
  });

  it("close_bug on a duplicate names the canonical bug", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    try {
      closeBug(db, { ledger_id: l, bug_id: b, resolution: "fixed", actor_id: "f" });
      expect.unreachable();
    } catch (e) {
      expect((e as LedgerError).extra?.canonical_bug_ref).toEqual({ ledger_id: l, bug_id: a });
    }
  });

  it("treats duplicate_of null as a no-op when duplicate is already unset", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const result = editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", ...duplicateEditArgs(db, l, id, null) }) as { changed: string[]; note?: string };
    expect(result).toEqual({ bug_id: id, changed: [], note: "no fields changed", revision: 1 });
  });
});

describe("ledger sealing", () => {
  it("rejects writes when a stored ledger has an unknown status", () => {
    const ledger_id = makeLedger();
    db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE ledgers SET status='sealed' WHERE id=?").run(ledger_id);
    db.pragma("ignore_check_constraints = OFF");
    expect(() => createList(db, { ledger_id, name: "must not be created", actor_id: "worker" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "status" }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM lists WHERE ledger_id=?").get(ledger_id)).toEqual({ count: 0 });
  });
  it("rejects closure while either actionable bugs or pending task leaves remain", () => {
    const bugLedger=makeLedger("bug-work");
    addStdBug(bugLedger);
    expect(()=>closeLedger(db,{ledger_id:bugLedger})).toThrowError(expect.objectContaining({
      code:"WORK_REMAINS",extra:{actionable_bugs:1,pending_tasks:0,suggested_tools:["remaining_work","ledger_summary"]},
    }));

    const taskLedger=makeLedger("task-work");
    const list=createList(db,{ledger_id:taskLedger,name:"work",actor_id:"orchestrator"}).list_id as string;
    addListItem(db,{list_id:list,content:"finish review",actor_id:"agent"});
    expect(()=>closeLedger(db,{ledger_id:taskLedger})).toThrowError(expect.objectContaining({
      code:"WORK_REMAINS",extra:expect.objectContaining({actionable_bugs:0,pending_tasks:1}),
    }));
  });

  it("closed ledger rejects writes without force, allows with force, reads still work", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    closeLedger(db, { ledger_id: l });
    expect(() => addStdBug(l))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    expect(() => appendBugNote(db, { ledger_id: l, bug_id: id, text: "late note", actor_id: "z" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "abc", actor_id: "orch", force: true, reason: "late hash enrichment" });
    expect((getBug(db, { ledger_id: l, bug_id: id }) as { commit_hash: string }).commit_hash).toBe("abc");
  });
});

describe("project-wide work discovery",()=>{
  it("groups repository-rooted ledgers and pages compact actionable records",()=>{
    const secondRepo=join(work,"second-repo");
    mkdirSync(join(secondRepo,"src"),{recursive:true});
    writeFileSync(join(secondRepo,"src/app.ts"),"line 1\nline 2\nline 3\n");
    const first=createLedger(db,{project_key:"Billing Platform",repo_path:project,name:"api-audit"}).ledger_id as string;
    const second=createLedger(db,{project_key:"billing-platform",repo_path:secondRepo,name:"worker-audit"}).ledger_id as string;
    addStdBug(first);
    const list=createList(db,{ledger_id:second,name:"cleanup",actor_id:"orchestrator"}).list_id as string;
    addListItem(db,{list_id:list,content:"remove fallback",actor_id:"orchestrator",assigned_to:"agent-a"});

    expect(projectSummary(db,{project_key:"BILLING PLATFORM"})).toMatchObject({
      project_key:"billing_platform",ledger_counts:{total:2,open:2,closed:0},
      actionable_bugs:1,task_counts:{total:1,done:0,remaining:1},remaining_total:2,
    });
    expect(findLedgers(db,{project_key:"billing platform"}).total).toBe(2);

    const firstPage=remainingWork(db,{project_key:"billing-platform",limit:1});
    expect(firstPage).toMatchObject({total:2,returned:1,scope:{ledger_id:null,project_key:"billing_platform"}});
    expect(firstPage.next_cursor).toBeTruthy();
    const secondPage=remainingWork(db,{project_key:"billing-platform",limit:1,cursor:firstPage.next_cursor as string});
    expect(secondPage.returned).toBe(1);
    expect([...firstPage.records,...secondPage.records].map(record=>record.kind).sort()).toEqual(["bug","task"]);
    expect(remainingWork(db,{project_key:"billing-platform",assigned_to:"agent-a"})).toMatchObject({total:1,records:[{kind:"task",assigned_to:"agent-a"}]});
    expect(()=>remainingWork(db,{ledger_id:first,project_key:"billing-platform"})).toThrowError(expect.objectContaining({code:"WORK_SCOPE_REQUIRED"}));
  });
});

describe("list_bugs", () => {
  it("filters by resolution and title fragment", () => {
    const l = makeLedger();
    const alpha = addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 1 },
      ...BUG_FIELDS,
      title: "alpha token mismatch",
    }).bug_id as string;
    const beta = addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 2 },
      ...BUG_FIELDS,
      title: "beta fixed bug",
    }).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: beta, resolution: "fixed", actor_id: "f" });

    const fixed = listBugs(db, { ledger_id: l, resolution: "fixed" }) as { total: number; bugs: { bug_id: string; resolution: string; title: string }[] };
    expect(fixed.total).toBe(1);
    expect(fixed.bugs).toHaveLength(1);
    expect(fixed.bugs[0]).toMatchObject({ bug_id: beta, resolution: "fixed", title: "beta fixed bug" });

    const alphaOnly = listBugs(db, { ledger_id: l, title_fragment: "alpha" }) as { total: number; bugs: { bug_id: string; title: string }[] };
    expect(alphaOnly.total).toBe(1);
    expect(alphaOnly.bugs[0]).toMatchObject({ bug_id: alpha, title: "alpha token mismatch" });
  });

  it("actionable_only default excludes refuted, duplicates, and closed; false includes all", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    const d = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, a) });
    closeBug(db, { ledger_id: l, bug_id: d, resolution: "fixed", actor_id: "f" });
    expect((listBugs(db, { ledger_id: l }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, actionable_only: false }) as { total: number }).total).toBe(4);
  });

  it("pages with a stable cursor and reports the full total", () => {
    const l = makeLedger();
    for (let i = 0; i < 7; i++) addStdBug(l);
    const first = listBugs(db, { ledger_id: l, limit: 3 }) as { total: number; returned: number; next_cursor: string };
    const second = listBugs(db, { ledger_id: l, limit: 3, cursor: first.next_cursor }) as { total: number; returned: number };
    expect(first.total).toBe(7);
    expect(first.returned).toBe(3);
    expect(second.total).toBe(7);
    expect(second.returned).toBe(3);
  });

  it("summaries carry canonical id for duplicates and categories", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    const rows = (listBugs(db, { ledger_id: l, actionable_only: false }) as { bugs: { bug_id: string; canonical_bug_ref?: { ledger_id: string; bug_id: string }; categories: string[] }[] }).bugs;
    const dup = rows.find((r) => r.bug_id === b);
    expect(dup?.canonical_bug_ref).toEqual({ ledger_id: l, bug_id: a });
    expect(dup?.categories).toEqual(["logic_bug"]);
  });

  it("filters only non-duplicate bugs when is_duplicate is explicitly false", () => {
    const l = makeLedger();
    const canonical = addStdBug(l).bug_id as string;
    const duplicate = addStdBug(l).bug_id as string;
    const separate = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: duplicate, actor_id: "v", ...duplicateEditArgs(db, l, duplicate, canonical) });
    const result = listBugs(db, { ledger_id: l, is_duplicate: false, actionable_only: false }) as { total: number; bugs: { bug_id: string }[] };
    expect(result.total).toBe(2);
    expect(result.bugs.map((bug) => bug.bug_id)).toEqual([separate, canonical]);
  });

  it("returns null file when a bug is missing its primary location row", () => {
    const l = makeLedger();
    const withLocation = addStdBug(l).bug_id as string;
    const withoutLocation = addStdBug(l).bug_id as string;
    db.prepare("DELETE FROM bug_locations WHERE ledger_id = ? AND bug_seq = 2").run(l);

    const rows = listBugs(db, { ledger_id: l, actionable_only: false }) as { bugs: { bug_id: string; file: string | null }[] };
    const missing = rows.bugs.find((bug) => bug.bug_id === withoutLocation);
    const present = rows.bugs.find((bug) => bug.bug_id === withLocation);

    expect(missing?.file).toBeNull();
    expect(present?.file).toBe("src/app.ts");
  });

  it("covers the non-Error parse path in stored JSON parsing", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    db.prepare("UPDATE bugs SET reproduction = '{' WHERE ledger_id = ? AND seq = 1").run(l);
    const originalParse = JSON.parse;
    JSON.parse = ((value: string, reviver?: (this: any, key: string, value: any) => any) => {
      if (value === "{") throw "non-error";
      return originalParse(value, reviver);
    }) as typeof JSON.parse;
    try {
      expect(() => getBug(db, { ledger_id: l, bug_id: id })).toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "reproduction" }));
    } finally {
      JSON.parse = originalParse;
    }
  });

  it("throws INVALID_JSON_ARRAY when stored category JSON is not an array", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    db.prepare("UPDATE bugs SET categories = '123', tags = '[\"logic_bug\", \"security\"]' WHERE ledger_id = ? AND seq = 1").run(l);
    expect(() => getBug(db, { ledger_id: l, bug_id: id })).toThrowError(expect.objectContaining({
      code: "INVALID_JSON_ARRAY",
      field: "categories",
    }));
  });

  it("throws INVALID_JSON_ARRAY when stored tag JSON has non-string members", () => {
    const l = makeLedger();
    addStdBug(l);
    db.prepare("UPDATE bugs SET tags = '[\"logic_bug\", 7]' WHERE ledger_id = ? AND seq = 1").run(l);
    expect(() => listBugs(db, { ledger_id: l, actionable_only: false })).toThrowError(expect.objectContaining({
      code: "INVALID_JSON_ARRAY",
      field: "tags",
      extra: expect.objectContaining({ index: 1, ledger_id: l, bug_id: "B-001" }),
    }));
  });

  it("throws INVALID_JSON_ARRAY when stored tag JSON is not parseable", () => {
    const l = makeLedger();
    addStdBug(l);
    db.prepare("UPDATE bugs SET tags = '[\"logic_bug\", ' WHERE ledger_id = ? AND seq = 1").run(l);
    expect(() => listBugs(db, { ledger_id: l, actionable_only: false })).toThrowError(expect.objectContaining({
      code: "INVALID_JSON_ARRAY",
      field: "tags",
    }));
  });

  it("throws INVALID_JSON when stored reproduction JSON is not parseable", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    db.prepare("UPDATE bugs SET reproduction = '{' WHERE ledger_id = ? AND seq = 1").run(l);
    expect(() => getBug(db, { ledger_id: l, bug_id: id })).toThrowError(expect.objectContaining({
      code: "INVALID_JSON",
      field: "reproduction",
    }));
  });

  it("throws a LedgerError when list_bugs cursor is not parseable JSON", () => {
    const l = makeLedger();
    addStdBug(l);
    expect(() => listBugs(db, { ledger_id: l, cursor: "not-a-cursor" })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid list_bugs cursor. Use the next_cursor returned by the previous page.",
    }));
  });

  it("throws a LedgerError when list_bugs cursor shape is invalid", () => {
    const l = makeLedger();
    addStdBug(l);
    const malformedCursor = Buffer.from(JSON.stringify({ version: 1, ledger_id: l }), "utf8").toString("base64url");
    expect(() => listBugs(db, { ledger_id: l, cursor: malformedCursor })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid list_bugs cursor. Use the next_cursor returned by the previous page.",
    }));
  });

  it("rejects a list_bugs cursor with a non-integer before_seq", () => {
    const l = makeLedger();
    addStdBug(l);
    addStdBug(l);
    const first = listBugs(db, { ledger_id: l, actionable_only: false, limit: 1 }) as { next_cursor: string | null };
    expect(first.next_cursor).not.toBeNull();
    const payload = JSON.parse(Buffer.from(first.next_cursor as string, "base64url").toString("utf8")) as Record<string, unknown>;
    payload.before_seq = 3.14;
    const malformedCursor = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    expect(() => listBugs(db, { ledger_id: l, cursor: malformedCursor })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid list_bugs cursor. Use the next_cursor returned by the previous page.",
    }));
  });

  it("rejects a list_bugs cursor with an out-of-range before_seq", () => {
    const l = makeLedger();
    addStdBug(l);
    addStdBug(l);
    const first = listBugs(db, { ledger_id: l, actionable_only: false, limit: 1 }) as { next_cursor: string | null };
    expect(first.next_cursor).not.toBeNull();
    const payload = JSON.parse(Buffer.from(first.next_cursor as string, "base64url").toString("utf8")) as Record<string, unknown>;
    payload.before_seq = 0;
    const malformedCursor = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    expect(() => listBugs(db, { ledger_id: l, cursor: malformedCursor })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid list_bugs cursor. Use the next_cursor returned by the previous page.",
    }));
  });

  it("rethrows non-location errors encountered while normalizing list_bugs file filters", () => {
    const l = makeLedger();
    addStdBug(l);
    const originalRealpathNative = (fs.realpathSync as { native: typeof fs.realpathSync.native }).native;
    (fs.realpathSync as { native: typeof fs.realpathSync.native }).native = (() => {
      const error = new Error("simulated canonicalization failure") as Error & { code: string };
      error.code = "ELOOP";
      throw error;
    }) as typeof fs.realpathSync.native;
    try {
      expect(() => listBugs(db, { ledger_id: l, file: "src/app.ts" }))
        .toThrowError(expect.objectContaining({
          code: "ELOOP",
          message: expect.stringContaining("simulated canonicalization failure"),
        }));
    } finally {
      fs.realpathSync.native = originalRealpathNative;
    }
  });
});

describe("batch caps", () => {
  it("enforces both caps with chunking instructions", () => {
    const l = makeLedger();
    const ids = Array.from({ length: BATCH_CAP + 1 }, () => addStdBug(l).bug_id as string);
    const expectedMessage = `Requested ${ids.length} bugs; the cap is ${BATCH_CAP}. Chunk the request into batches of at most ${BATCH_CAP} ids.`;
    expect(() => getBugsBatch(db, { ledger_id: l, bug_ids: ids }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_ERROR", message: expectedMessage }));
    expect(() => getBugsBatch(db, { ledger_id: l, bug_ids: ids, include_history: true }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_ERROR", message: expectedMessage }));
    // Generous max_chars isolates the id-count cap from the response-size budget.
    expect((getBugsBatch(db, { ledger_id: l, bug_ids: ids.slice(0, BATCH_CAP), max_chars: 10_000_000 }) as unknown as { bugs: unknown[] }).bugs).toHaveLength(BATCH_CAP);
  });
});

describe("dedup hint", () => {
  it("counts a prior report once across relative and historical absolute ranges", () => {
    const ledger_id = makeLedger();
    const first = addBug(db, { ledger_id, ...BUG_FIELDS, location: { path: "src/app.ts", start_line: 3 },
      additional_locations: [{ path: "src/app.ts", start_line: 8 }] });
    expect(first.existing_bugs_on_same_file_total).toBe(0);
    db.prepare("UPDATE bug_locations SET path=(SELECT repo_path FROM ledgers WHERE id=?) || '/' || path WHERE ledger_id=? AND idx=1")
      .run(ledger_id, ledger_id);
    expect(addStdBug(ledger_id)).toMatchObject({ existing_bugs_on_same_file_total: 1,
      existing_bugs_on_same_file: [{ bug_id: first.bug_id }] });
  });

  it("lists existing bugs on the same file with verdict and resolution", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    const res = addStdBug(l) as {
      existing_bugs_on_same_file: { bug_id: string; verdict: string; resolution: string }[];
      existing_bugs_on_same_file_total: number;
    };
    expect(res.existing_bugs_on_same_file).toHaveLength(1);
    expect(res.existing_bugs_on_same_file_total).toBe(1);
    expect(res.existing_bugs_on_same_file[0]).toMatchObject({ bug_id: a, verdict: "refuted", resolution: "open" });
  });

  it("caps the hint list on a hotspot file and reports the full count", () => {
    const l = makeLedger();
    const ids = Array.from({ length: SAME_FILE_HINT_CAP + 2 }, () => addStdBug(l).bug_id as string);
    const res = addStdBug(l) as {
      existing_bugs_on_same_file: { bug_id: string }[];
      existing_bugs_on_same_file_total: number;
    };
    expect(res.existing_bugs_on_same_file).toHaveLength(SAME_FILE_HINT_CAP);
    expect(res.existing_bugs_on_same_file_total).toBe(SAME_FILE_HINT_CAP + 2);
    // Oldest bugs first: the stable head of the list, not a shifting tail.
    expect(res.existing_bugs_on_same_file[0].bug_id).toBe(ids[0]);
  });
});

describe("location dedup", () => {
  it("drops exact-duplicate location ranges, keeping the primary and distinct ones", () => {
    const l = makeLedger();
    const res = addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 3, end_line: 5 },
      additional_locations: [
        { path: "src/app.ts", start_line: 3, end_line: 5 }, // exact duplicate of primary
        { path: "src/app.ts", start_line: 3, end_line: 5 }, // and again
        { path: "src/app.ts", start_line: 10, end_line: 12 }, // distinct range
      ],
      ...BUG_FIELDS,
    });
    const rec = getBug(db, { ledger_id: l, bug_id: res.bug_id as string }) as {
      locations: { start_line: number; primary: boolean }[];
    };
    expect(rec.locations).toHaveLength(2);
    expect(rec.locations[0]).toMatchObject({ primary: true, start_line: 3 });
    expect(rec.locations[1]).toMatchObject({ start_line: 10 });
  });
});

describe("ledger_detail", () => {
  it("counts legacy classification labels that match inherited object properties", () => {
    const ledger_id = makeLedger();
    addStdBug(ledger_id);
    db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE bugs SET severity='__proto__', confidence='constructor' WHERE ledger_id=?").run(ledger_id);
    db.pragma("ignore_check_constraints = OFF");
    const detail = ledgerDetail(db, { ledger_id });
    expect(detail.total_bugs).toBe(1);
    expect(Object.hasOwn(detail.severity_counts, "__proto__")).toBe(true);
    expect(detail.severity_counts["__proto__"]).toBe(1);
    expect(detail.confidence_counts.constructor).toBe(1);
    expect(JSON.parse(JSON.stringify(detail.severity_counts))["__proto__"]).toBe(1);
  });

  it("does not report an unknown stored dirty flag as a clean tree", () => {
    const ledger_id = makeLedger();
    for (const [stored, expected] of [[null, null], [0, false], [1, true]] as const) {
      db.prepare("UPDATE ledgers SET tree_commit='deadbeef',tree_dirty=? WHERE id=?").run(stored, ledger_id);
      expect(ledgerDetail(db, { ledger_id }).tree_state).toEqual({ commit: "deadbeef", dirty: expected });
    }
    db.prepare("UPDATE ledgers SET tree_dirty=2 WHERE id=?").run(ledger_id);
    expect(() => ledgerDetail(db, { ledger_id })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "tree_dirty" }));
    expect(() => findLedgers(db, { project_key: "test_project" })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "tree_dirty" }));
  });

  it("does not report an unknown location truncation flag as complete", () => {
    const ledger_id = makeLedger(), bug_id = addStdBug(ledger_id, "src/app.ts", 1, 60).bug_id;
    for (const [stored, expected] of [[0, false], [1, true]] as const) {
      db.prepare("UPDATE bug_locations SET truncated=? WHERE ledger_id=?").run(stored, ledger_id);
      const result = getBug(db, { ledger_id, bug_id, check_files: false }) as { locations: { truncated: boolean }[] };
      expect(result.locations[0].truncated).toBe(expected);
    }
    db.prepare("UPDATE bug_locations SET truncated=2 WHERE ledger_id=?").run(ledger_id);
    expect(() => getBug(db, { ledger_id, bug_id, check_files: false })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "truncated" }));
  });
  it("buckets are disjoint and follow the total ordering; forced fixed duplicate counts as fixed", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string; // actionable
    const b = addStdBug(l).bug_id as string; // refuted
    const c = addStdBug(l).bug_id as string; // duplicate
    const d = addStdBug(l).bug_id as string; // fixed
    const e = addStdBug(l).bug_id as string; // fixed AND duplicate (forced) -> fixed bucket
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, a) });
    closeBug(db, { ledger_id: l, bug_id: d, resolution: "fixed", actor_id: "f" });
    closeBug(db, { ledger_id: l, bug_id: e, resolution: "fixed", actor_id: "f" });
    editBug(db, { ledger_id: l, bug_id: e, actor_id: "v", ...duplicateEditArgs(db, l, e, a), force: true, reason: "late dedup discovery" });
    const detail = ledgerDetail(db, { ledger_id: l }) as { total_bugs: number; buckets: Record<string, number> };
    expect(detail.total_bugs).toBe(5);
    expect(detail.buckets).toMatchObject({ actionable_open: 1, refuted: 1, duplicate: 1, fixed: 2 });
    const sum = Object.values(detail.buckets).reduce((x, y) => x + y, 0);
    expect(sum).toBe(5);
  });

  it("suggests closure only when an open ledger has bugs but none actionable", () => {
    const l = makeLedger();
    // Empty ledger: no suggestion.
    expect((ledgerDetail(db, { ledger_id: l }) as { suggested_action: string | null }).suggested_action).toBeNull();
    const id = addStdBug(l).bug_id as string;
    // Open ledger with an actionable bug: no suggestion.
    expect((ledgerDetail(db, { ledger_id: l }) as { suggested_action: string | null }).suggested_action).toBeNull();
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    const done = ledgerDetail(db, { ledger_id: l }) as { buckets: Record<string, number>; suggested_action: string | null };
    expect(done.buckets.actionable_open).toBe(0);
    expect(done.suggested_action).toContain("close_ledger");
  });

  it("throws INVALID_JSON_ARRAY when the stored ledger tags are malformed", () => {
    const l = makeLedger();
    db.prepare("UPDATE ledgers SET tags = '123' WHERE id = ?").run(l);
    expect(() => ledgerDetail(db, { ledger_id: l })).toThrowError(
      expect.objectContaining({
        code: "INVALID_JSON_ARRAY",
        field: "tags",
        extra: { ledger_id: l },
      }),
    );
  });

  it("tolerates non-enumerated severity and confidence values in legacy rows", () => {
    const l = makeLedger();
    addStdBug(l);
    const originalPrepare = db.prepare;
    db.prepare = ((source: string) => {
      const statement = Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
      if (source === "SELECT seq, public_id, severity, confidence, categories, resolution, verdict, duplicate_of_uid, reporter_actor, verifier_actor FROM bugs WHERE ledger_id = ?") {
        const originalIterate = statement.iterate;
        statement.iterate = ((...params: unknown[]) => {
          const rows = [...Reflect.apply(originalIterate, statement, params)] as Array<Record<string, string | number | null>>;
          if (rows[0]) {
            rows[0] = { ...rows[0], severity: "impossible", confidence: "uncertain" };
          }
          return rows[Symbol.iterator]() as unknown as ReturnType<typeof statement.iterate>;
        }) as typeof statement.iterate;
      }
      return statement;
    }) as typeof db.prepare;

    try {
      const detail = ledgerDetail(db, { ledger_id: l }) as {
        severity_counts: Record<string, number>;
        confidence_counts: Record<string, number>;
      };
      expect(detail.severity_counts.impossible).toBe(1);
      expect(detail.confidence_counts.uncertain).toBe(1);
    } finally {
      db.prepare = originalPrepare;
    }
  });
});

describe("hotspots", () => {
  it("rolls directories up recursively and respects actionable_only", () => {
    const l = makeLedger();
    addStdBug(l, "src/deep/nested/util.ts", 1, 2);
    addStdBug(l, "src/deep/nested/util.ts", 3, 4);
    const refuted = addStdBug(l, "src/app.ts").bug_id as string;
    editBug(db, { ledger_id: l, bug_id: refuted, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    const byDir = hotspots(db, { ledger_id: l, group_by: "dir" }) as unknown as { top: { dir: string; bug_count: number }[] };
    const counts = Object.fromEntries(byDir.top.map((r) => [r.dir, r.bug_count]));
    expect(counts["src/deep/nested"]).toBe(2);
    expect(counts["src/deep"]).toBe(2);
    expect(counts["src"]).toBe(2); // refuted bug on src/app.ts excluded
    const raw = hotspots(db, { ledger_id: l, group_by: "dir", actionable_only: false }) as unknown as { top: { dir: string; bug_count: number }[] };
    expect(Object.fromEntries(raw.top.map((r) => [r.dir, r.bug_count]))["src"]).toBe(3);
  });

  it("groups by file with primary locations only by default", () => {
    const l = makeLedger();
    addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 1 },
      additional_locations: [{ path: "src/deep/nested/util.ts", start_line: 1 }],
      ...BUG_FIELDS,
    });
    const byFile = hotspots(db, { ledger_id: l, group_by: "file" }) as unknown as { top: { file: string }[] };
    expect(byFile.top).toHaveLength(1);
    const withAdd = hotspots(db, { ledger_id: l, group_by: "file", include_additional: true }) as unknown as { top: { file: string }[] };
    expect(withAdd.top).toHaveLength(2);
  });
});

describe("find_ledgers", () => {
  it("matches equal dirs and ancestors in both directions, filters by status", () => {
    const id = makeLedger("alpha run");
    expect((findLedgers(db, { dir: project }) as { total: number }).total).toBe(1);
    expect((findLedgers(db, { dir: join(project, "src") }) as { total: number }).total).toBe(1);
    expect((findLedgers(db, { dir: work }) as { total: number }).total).toBe(1);
    expect((findLedgers(db, { dir: join(work, "other") }) as { total: number }).total).toBe(0);
    expect((findLedgers(db, { name_fragment: "ALPHA" }) as { total: number }).total).toBe(1);
    closeLedger(db, { ledger_id: id });
    expect((findLedgers(db, { status: "open" }) as { total: number }).total).toBe(0);
    expect((findLedgers(db, { status: "closed" }) as { total: number }).total).toBe(1);
  });

  it("pushes status, directory, and tag filters into SQLite", () => {
    createLedger(db, {
      project_key: "test_project",
      repo_path: project,
      name: "tagged run",
      tags: ["needs-review", "security"],
    });
    const originalPrepare = db.prepare;
    let query = "";
    db.prepare = ((source: string) => {
      if (/\bAS is_after_cursor\s+FROM ledgers\b/.test(source)) query = source;
      return Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
    }) as Db["prepare"];
    let result: ReturnType<typeof findLedgers>;
    try {
      result = findLedgers(db, {
        dir: join(project, "src"),
        status: "open",
        tags: ["Needs Review"],
        name_fragment: "TAGGED",
      });
    } finally {
      db.prepare = originalPrepare;
    }
    expect(result.total).toBe(1);
    expect(query).toContain("status = ?");
    expect(query).toContain("repo_path = ?");
    expect(query).toContain("json_each(ledgers.tags)");
  });

  it("supports name_fragment filtering without matching every row", () => {
    makeLedger("alpha run");
    const alphaRow = "alpha run";
    let iteratedRows = 0;
    const originalPrepare = db.prepare;
    db.prepare = ((source: string) => {
      const statement = Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
      if (/\bAS is_after_cursor\s+FROM ledgers\b/.test(source)) {
        const originalIterate = statement.iterate;
        statement.iterate = ((...params: unknown[]) => {
          const rows = [...Reflect.apply(originalIterate, statement, params)] as {
            id: string;
            project_key: string;
            repo_path: string;
            name: string;
            tags: string;
            status: string;
            tree_commit: string | null;
            tree_dirty: number | null;
            creator_model: string | null;
            created_at: string;
          }[];
          rows.push({
            id: "L-extra",
            project_key: "test_project",
            repo_path: project,
            name: "beta run",
            tags: "[]",
            status: "open",
            tree_commit: null,
            tree_dirty: null,
            creator_model: null,
            created_at: "2025-01-01T00:00:00.000Z",
          });
          iteratedRows = rows.length;
          return rows[Symbol.iterator]() as unknown as ReturnType<typeof statement.iterate>;
        }) as typeof statement.iterate;
      }
      return statement;
    }) as typeof db.prepare;

    try {
      const result = findLedgers(db, { name_fragment: "alpha" }) as { total: number; returned: number; ledgers: { name: string }[] };
      expect(iteratedRows).toBe(2);
      expect(result.total).toBe(1);
      expect(result.returned).toBe(1);
      expect(result.ledgers.map((ledger) => ledger.name)).toEqual([alphaRow]);
    } finally {
      db.prepare = originalPrepare;
    }
  });

  it("pages tied timestamps without repeats when a newer ledger is inserted", () => {
    const ids = ["a", "b", "c", "d"].map((name) => makeLedger(`page-${name}`));
    const tiedAt = "2026-01-01T00:00:00.000Z";
    db.prepare("UPDATE ledgers SET created_at = ?").run(tiedAt);
    const expected = [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    const originalPrepare = db.prepare;
    let iterated = false;
    db.prepare = ((source: string) => {
      const statement = Reflect.apply(originalPrepare, db, [source]) as ReturnType<Db["prepare"]>;
      if (/\bAS is_after_cursor\s+FROM ledgers\b/.test(source)) {
        const originalIterate = statement.iterate;
        statement.all = (() => { throw new Error("find_ledgers must not materialize every ledger with all()"); }) as typeof statement.all;
        statement.iterate = ((...params: unknown[]) => {
          iterated = true;
          return Reflect.apply(originalIterate, statement, params);
        }) as typeof statement.iterate;
      }
      return statement;
    }) as Db["prepare"];

    let first: ReturnType<typeof findLedgers>;
    let second: ReturnType<typeof findLedgers>;
    try {
      first = findLedgers(db, { limit: 2 });
      const inserted = makeLedger("page-newest");
      db.prepare("UPDATE ledgers SET created_at = ? WHERE id = ?").run("9999-01-01T00:00:00.000Z", inserted);
      second = findLedgers(db, { limit: 2, cursor: first.next_cursor as string });
      expect(second.ledgers.some(({ ledger_id }) => ledger_id === inserted)).toBe(false);
    } finally {
      db.prepare = originalPrepare;
    }

    expect(iterated).toBe(true);
    expect(first).toMatchObject({ total: 4, returned: 2 });
    expect(second).toMatchObject({ total: 5, returned: 2, next_cursor: null });
    expect([...first.ledgers, ...second.ledgers].map(({ ledger_id }) => ledger_id)).toEqual(expected);
  });

  it("rejects a cursor reused with a different filter set", () => {
    makeLedger("cursor-a");
    makeLedger("cursor-b");
    const first = findLedgers(db, { limit: 1 });
    expect(() => findLedgers(db, { limit: 1, name_fragment: "cursor", cursor: first.next_cursor as string }))
      .toThrowError(expect.objectContaining({
        code: "CURSOR_MISMATCH",
        field: "cursor",
        retry: "after_refresh",
        message: "The find_ledgers cursor does not match this filter set. Start a new page without a cursor.",
      }));
  });

  it("throws INVALID_JSON_ARRAY when stored ledger tags are malformed", () => {
    const id = makeLedger("tag-corrupt");
    db.prepare("UPDATE ledgers SET tags = '123' WHERE id = ?").run(id);
    expect(() => findLedgers(db, {})).toThrowError(expect.objectContaining({
      code: "INVALID_JSON_ARRAY",
      field: "tags",
      extra: { ledger_id: id },
    }));
  });

  it("throws a LedgerError when find_ledgers cursor is not parseable JSON", () => {
    expect(() => findLedgers(db, { cursor: "not-a-cursor" })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid find_ledgers cursor. Use the next_cursor returned by the previous page.",
    }));
  });

  it("throws a LedgerError when find_ledgers cursor shape is invalid", () => {
    const malformedCursor = Buffer.from(JSON.stringify({ version: 1 }), "utf8").toString("base64url");
    expect(() => findLedgers(db, { cursor: malformedCursor })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid find_ledgers cursor. Use the next_cursor returned by the previous page.",
    }));
  });

  it("rejects a find_ledgers cursor with invalid field types", () => {
    const malformedCursor = Buffer.from(JSON.stringify({
      version: 1,
      scope: 1,
      before_created_at: 0,
      before_id: 2,
    }), "utf8").toString("base64url");
    expect(() => findLedgers(db, { cursor: malformedCursor })).toThrowError(expect.objectContaining({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
      message: "Invalid find_ledgers cursor. Use the next_cursor returned by the previous page.",
    }));
  });
});

describe("review fixes", () => {
  it("explicit contradicting filters override the actionable_only default", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a), force: true, reason: "test" });
    // Explicit verdict=refuted finds the refuted bug despite the default.
    expect((listBugs(db, { ledger_id: l, verdict: "refuted" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, is_duplicate: true }) as { total: number }).total).toBe(1);
    // Explicit actionable_only=true is honored even against a contradicting filter.
    expect((listBugs(db, { ledger_id: l, verdict: "refuted", actionable_only: true }) as { total: number }).total).toBe(0);
  });

  it("file filter normalizes ./ prefixes and absolute paths", () => {
    const l = makeLedger();
    addStdBug(l, "src/app.ts");
    expect((listBugs(db, { ledger_id: l, file: "./src/app.ts" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, file: join(project, "src/app.ts") }) as { total: number }).total).toBe(1);
  });

  it("rejects directory paths as locations with a LedgerError, not EISDIR", () => {
    expect(() => addBug(db, { ledger_id: makeLedger(), location: { path: "src", start_line: 1 }, ...BUG_FIELDS }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_NOT_FILE",
        example: { path: "src/example.ts", start_line: 10 },
      }));
  });

  it("empty-file excerpt compares as unchanged, not unavailable", () => {
    writeFileSync(join(project, "empty.ts"), "");
    const l = makeLedger();
    const id = addStdBug(l, "empty.ts", 1, 1).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { drift: string }[] };
    expect(bug.locations[0].drift).toBe("unchanged");
  });

  it("a write waits out a concurrent process's BEGIN IMMEDIATE instead of deadlocking", async () => {
    const l = makeLedger();
    const { proc, held } = holdDbLockInChild(400);
    await held;
    try {
      // with BEGIN IMMEDIATE on our side, this waits on busy_timeout and
      // succeeds; with the old DEFERRED transactions it deadlocked instantly.
      const res = addStdBug(l);
      expect(res.bug_id).toBe("B-001");
    } finally {
      proc.kill();
    }
  });
});

describe("edit history", () => {
  it("logs forced and unforced changes; original severity preserved under the plain name rule", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low" });
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as {
      severity: string; original_severity: string; history: { field: string; old_value: string; new_value: string; forced: number }[];
    };
    expect(bug.severity).toBe("low");
    expect(bug.original_severity).toBe("medium");
    const sevEntry = bug.history.find((h) => h.field === "severity");
    expect(sevEntry).toMatchObject({ old_value: "medium", new_value: "low", forced: 0 });
  });

  it("re-pointing duplicate_of at the same canonical (directly or via an alias) is a no-op", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l).bug_id as string;
    const c = addStdBug(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    editBug(db, { ledger_id: l, bug_id: c, actor_id: "v", ...duplicateEditArgs(db, l, c, a) });
    // Same value again: no force needed, reported as no change.
    const direct = editBug(db, { ledger_id: l, bug_id: c, actor_id: "v2", ...duplicateEditArgs(db, l, c, a) }) as { changed: string[] };
    expect(direct.changed).toEqual([]);
    // Alias resolving to the same root: also a no-op.
    const viaAlias = editBug(db, { ledger_id: l, bug_id: c, actor_id: "v2", ...duplicateEditArgs(db, l, c, b) }) as { changed: string[] };
    expect(viaAlias.changed).toEqual([]);
    const hist = (getBug(db, { ledger_id: l, bug_id: c, include_history: true }) as { history: { field: string }[] }).history;
    expect(hist.filter((h) => h.field === "duplicate_of_uid")).toHaveLength(1);
  });

  it("a no-op re-close keeps resolver attribution and writes no history", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "abc123", actor_id: "fixer" });
    const res = closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "stale-retry" }) as { note?: string };
    expect(res.note).toBe("no fields changed");
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as {
      resolver: { actor_id: string }; history: { field: string }[];
    };
    expect(bug.resolver.actor_id).toBe("fixer");
    expect(bug.history.filter((h) => h.field === "resolution" || h.field === "commit_hash")).toHaveLength(2); // first close only
  });

  it("is a no-op when reopening with the same resolution and no close metadata", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const res = editBug(db, {
      ledger_id: l,
      bug_id: id,
      resolution: "open",
      actor_id: "v",
      force: true,
      reason: "verify still open",
    }) as { changed: string[]; note?: string };

    expect(res.changed).toEqual([]);
    expect(res.note).toBe("no fields changed");
  });

  it("is a no-op when categories do not change", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const result = editBug(db, {
      ledger_id: l,
      bug_id: id,
      actor_id: "v",
      categories: ["logic_bug"],
    }) as { changed: string[]; note?: string };

    expect(result.changed).toEqual([]);
    expect(result.note).toBe("no fields changed");

    const history = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as { history: { field: string }[] };
    expect(history.history.filter((entry) => entry.field === "categories")).toEqual([]);
  });

  it("merging a new resolution_reason on re-close is applied and logged", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", resolution_reason: "by design", actor_id: "f1" });
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "wont_fix", resolution_reason: "by design per product decision", actor_id: "f2" });
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as {
      resolution_reason: string; resolver: { actor_id: string }; history: { field: string; old_value: string | null; new_value: string }[];
    };
    expect(bug.resolution_reason).toBe("by design per product decision");
    expect(bug.resolver.actor_id).toBe("f1");
    const reasonEntries = bug.history.filter((h) => h.field === "resolution_reason");
    expect(reasonEntries).toHaveLength(2);
    expect(reasonEntries[0]).toMatchObject({ old_value: null, new_value: "by design" });
    expect(reasonEntries[1]).toMatchObject({ old_value: "by design", new_value: "by design per product decision" });
  });

  it("drift detection reports unchanged, drifted, and file_missing", () => {
    const l = makeLedger();
    const id = addStdBug(l, "src/app.ts", 3, 5).bug_id as string;
    let bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { drift: string }[] };
    expect(bug.locations[0].drift).toBe("unchanged");
    makeFile("src/app.ts", 4); // shrink under the range
    bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { drift: string }[] };
    expect(bug.locations[0].drift).toBe("drifted");
    rmSync(join(project, "src/app.ts"));
    bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { drift: string }[] };
    expect(bug.locations[0].drift).toBe("file_missing");
  });
});

describe("initial verdict at insert", () => {
  const verdictGroup = {
    verdict: "refuted",
    verdict_rationale: "the offset is corrected one frame later",
    counter_evidence: "walked both call sites for a path that skips the correction",
  };

  it("stores verdict, reasoning, and verifier attribution atomically at birth", () => {
    const l = makeLedger();
    const added = addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 3 }, ...BUG_FIELDS, ...verdictGroup,
    }).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: added }) as {
      verdict: string; verdict_rationale: string; counter_evidence: string;
      self_verified: boolean; verifier: { actor_id: string; at: string }; revision: number;
    };
    expect(bug.verdict).toBe("refuted");
    expect(bug.verdict_rationale).toBe(verdictGroup.verdict_rationale);
    expect(bug.counter_evidence).toBe(verdictGroup.counter_evidence);
    expect(bug.verifier.actor_id).toBe(BUG_FIELDS.actor_id);
    expect(bug.self_verified).toBe(true);
    expect(bug.revision).toBe(1);
  });

  it("rejects pending as an initial verdict", () => {
    const l = makeLedger();
    expect(() => addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 3 }, ...BUG_FIELDS,
      ...verdictGroup, verdict: "pending",
    })).toThrowError(expect.objectContaining({ code: "INVALID_ENUM", field: "verdict" }));
  });

  it("rejects an initial verdict whose reasoning is missing or blank", () => {
    const l = makeLedger();
    expect(() => addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 3 }, ...BUG_FIELDS,
      verdict: "confirmed", verdict_rationale: "why",
    })).toThrowError(expect.objectContaining({
      code: "INVALID_VERDICT",
      example: {
        verdict: "confirmed",
        verdict_rationale: "<why this verdict>",
        counter_evidence: "<what was considered against it>",
      },
    }));
    expect(() => addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 3 }, ...BUG_FIELDS,
      ...verdictGroup, verdict_rationale: "   ",
    })).toThrowError(expect.objectContaining({
      code: "INVALID_VERDICT",
      example: {
        verdict: "confirmed",
        verdict_rationale: "<why this verdict>",
        counter_evidence: "<what was considered against it>",
      },
    }));
  });

  it("rejects reasoning fields without a verdict", () => {
    const l = makeLedger();
    expect(() => addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 3 }, ...BUG_FIELDS,
      counter_evidence: "checked",
    })).toThrowError(expect.objectContaining({
      code: "INVALID_VERDICT_METADATA",
      field: "verdict_rationale",
    }));
  });
});

describe("get_bugs view toggles", () => {
  it("omits excerpts and notes when the toggles are false, keeping drift", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const b = addStdBug(l, "src/deep/nested/util.ts", 3, 4).bug_id as string;
    appendBugNote(db, { ledger_id: l, bug_id: a, actor_id: "v", text: "a note" });
    const res = getBugsBatch(db, {
      ledger_id: l, bug_ids: [a, b], include_excerpts: false, include_notes: false,
    }) as unknown as { bugs: ({ locations: Record<string, unknown>[] } & Record<string, unknown>)[] };
    for (const bug of res.bugs) {
      expect("notes" in bug).toBe(false);
      expect("excerpt" in bug.locations[0]).toBe(false);
      expect(bug.locations[0].drift).toBe("unchanged");
    }
    const single = getBug(db, {
      ledger_id: l, bug_id: a, include_excerpts: false, include_notes: false,
    }) as unknown as { locations: Record<string, unknown>[] } & Record<string, unknown>;
    expect("notes" in single).toBe(false);
    expect("excerpt" in single.locations[0]).toBe(false);
  });

  it("defaults keep excerpts and notes present", () => {
    const l = makeLedger();
    const a = addStdBug(l).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: a }) as {
      locations: { excerpt: string }[]; notes: unknown[];
    };
    expect(bug.locations[0].excerpt).toContain("line 3");
    expect(bug.notes).toEqual([]);
  });
});

describe("ordered work lists", () => {
  it("preserves lists and history when a child link does not match its owner", () => {
    const source = makeLedger("source"), sealed = makeLedger("sealed");
    const root = createList(db, { ledger_id: source, name: "root", actor_id: "creator" }).list_id;
    const wrapper = addListItem(db, { list_id: root, kind: "list", content: "child", actor_id: "creator" });
    const independent = createList(db, { ledger_id: sealed, name: "independent", actor_id: "creator" }).list_id;
    closeLedger(db, { ledger_id: sealed });
    db.prepare("UPDATE list_items SET child_list_id=? WHERE id=?").run(independent, wrapper.item_id);
    const tables = () => ["lists", "list_items", "work_events"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = tables();
    expect(() => removeListItem(db, { item_id: wrapper.item_id, actor_id: "worker" }))
      .toThrowError(expect.objectContaining({ code: "LIST_PARENT_MISMATCH" }));
    expect(tables()).toEqual(before);
    db.prepare("UPDATE list_items SET child_list_id=? WHERE id=?").run(wrapper.child_list_id, wrapper.item_id);
    db.prepare("UPDATE lists SET parent_item_id=NULL WHERE id=?").run(wrapper.child_list_id);
    const nonreciprocal = tables();
    expect(() => removeListItem(db, { item_id: wrapper.item_id, actor_id: "worker" }))
      .toThrowError(expect.objectContaining({ code: "LIST_PARENT_MISMATCH" }));
    expect(tables()).toEqual(nonreciprocal);
    db.prepare("UPDATE lists SET parent_item_id=? WHERE id=?").run(wrapper.item_id, wrapper.child_list_id);
    expect(removeListItem(db, { item_id: wrapper.item_id, actor_id: "worker" })).toEqual({ removed: true });
    expect(db.prepare("SELECT id FROM lists WHERE id=?").get(independent)).toEqual({ id: independent });
    expect(db.prepare("SELECT id FROM lists WHERE id=?").get(wrapper.child_list_id)).toBeUndefined();
  });
  const itemIds = (listId: string) => listItems(db, { list_id: listId, limit: 500 }).items.map((item: any) => item.item_id);
  const moveGuards = (source: string, target: string) => ({
    source_list_id: source, target_list_id: target,
    expected_source_revision: listItems(db, { list_id: source }).list.revision,
    expected_target_revision: listItems(db, { list_id: target }).list.revision,
  });

  it("stores list metadata while deriving completion only from task leaves", () => {
    const ledger=makeLedger();
    const root=createList(db,{ledger_id:ledger,name:"review",actor_id:"creator",data:{phase:1},assigned_to:"lead"}).list_id as string;
    const nested=addListItem(db,{list_id:root,kind:"list",content:"security",actor_id:"creator",data:{wrapper:true},child_list_data:{scope:"auth"},assigned_to:"agent-b"});
    const child=nested.child_list_id as unknown as string;
    const task=addListItem(db,{list_id:child,content:"inspect tokens",actor_id:"agent-b",data:{file:"auth.ts"}}).item_id as string;
    expect(task).toMatch(/^I-[0-9a-f]{16}$/);expect(child).toMatch(/^L-[0-9a-f]{16}$/);
    expect(listItems(db,{list_id:root}).list).toMatchObject({list_id:root,data:{phase:1},assigned_to:"lead",created_by:"creator"});
    expect(listItems(db,{list_id:root}).items[0]).toMatchObject({item_id:nested.item_id,data:{wrapper:true},child_list_id:child,status:null,done:null,assigned_to:null});
    expect(listItems(db,{list_id:child}).list).toMatchObject({data:{scope:"auth"},assigned_to:"agent-b"});
    setListItemsDone(db,{item_ids:[task],actor_id:"agent-b",resolution:{result:"clean"}});
    expect(listItems(db,{list_id:root}).counts).toEqual({total:1,done:1,remaining:0});
    expect(listItems(db,{list_id:child}).items[0]).toMatchObject({status:"done",resolution:{result:"clean"}});
    expect(()=>setListItemsDone(db,{item_ids:[nested.item_id as string],actor_id:"lead"})).toThrowError(expect.objectContaining({code:"ITEM_NOT_TASK"}));
    expect(()=>assignListItems(db,{item_ids:[nested.item_id as string],assigned_to:"lead",actor_id:"lead"})).toThrowError(expect.objectContaining({code:"ITEM_NOT_TASK"}));
    expect(reopenListItems(db,{item_ids:[task],actor_id:"agent-b"})).toEqual({reopened:1});
  });

  it("returns a bounded depth-first tree with typed list and item state", () => {
    const ledger=makeLedger();
    const root=createList(db,{ledger_id:ledger,name:"root",actor_id:"creator",data:{phase:1}}).list_id as string;
    const task=addListItem(db,{list_id:root,content:"root task",actor_id:"creator",data:"task data"}).item_id as string;
    const nested=addListItem(db,{list_id:root,kind:"list",content:"nested",actor_id:"creator",data:{wrapper:true},child_list_data:{scope:"child"}});
    const child=nested.child_list_id as unknown as string;
    const leaf=addListItem(db,{list_id:child,content:"leaf",actor_id:"worker",data:[1,2]}).item_id as string;
    setListItemsDone(db,{item_ids:[leaf],actor_id:"worker",resolution:{result:"done"}});

    const tree=getListTree(db,{ledger_id:ledger,max_chars:100_000});
    expect(tree.entries.map((entry) => [entry.entry_kind,entry.depth])).toEqual([
      ["list",0],["item",1],["item",1],["list",2],["item",3],
    ]);
    expect(tree).toMatchObject({ledger_id:ledger,root_list_id:null,returned:5,truncated:false,truncated_at:null});
    expect(tree.entries[0]).toMatchObject({entry_kind:"list",list:{list_id:root,parent_list_id:null,data:{phase:1},counts:{total:2,done:1,remaining:1}}});
    expect(tree.entries[1]).toMatchObject({entry_kind:"item",item:{item_id:task,data:"task data"}});
    expect(tree.entries[2]).toMatchObject({entry_kind:"item",item:{item_id:nested.item_id,child_list_id:child,data:{wrapper:true},child_counts:{total:1,done:1,remaining:0}}});
    expect(tree.entries[3]).toMatchObject({entry_kind:"list",list:{list_id:child,parent_list_id:root,data:{scope:"child"},counts:{total:1,done:1,remaining:0}}});
    expect(tree.entries[4]).toMatchObject({entry_kind:"item",item:{item_id:leaf,status:"done",resolution:{result:"done"},data:[1,2]}});

    const scoped=getListTree(db,{ledger_id:ledger,root_list_id:child,max_chars:100_000});
    expect(scoped.entries.map((entry) => [entry.entry_kind,entry.depth])).toEqual([["list",0],["item",1]]);
    expect(scoped.entries[0]).toMatchObject({entry_kind:"list",list:{list_id:child,parent_list_id:root}});

    const firstSize=JSON.stringify(tree.entries[0]).length;
    const truncated=getListTree(db,{ledger_id:ledger,max_chars:firstSize});
    expect(truncated).toMatchObject({returned:1,truncated:true,truncated_reason:"max_chars",serialized_entry_chars:firstSize});
    expect(truncated.truncated_at).toMatchObject({entry_kind:"item",subject_id:task,list_id:root,depth:1});
  });

  it("enforces the hard tree-entry boundary without reading an unbounded outline", () => {
    const ledger=makeLedger();
    const root=createList(db,{ledger_id:ledger,name:"wide",actor_id:"creator"}).list_id as string;
    for(let index=0;index<500;index++) addListItem(db,{list_id:root,content:`task-${index}`,actor_id:"creator"});
    const tree=getListTree(db,{ledger_id:ledger,root_list_id:root,max_chars:10_000_000});
    expect(tree).toMatchObject({returned:500,entry_limit:500,truncated:true,truncated_reason:"entry_limit"});
    expect(tree.truncated_at).toMatchObject({entry_kind:"item",list_id:root,depth:1});
    expect(tree.entries.filter((entry) => entry.entry_kind==="list")).toHaveLength(1);
    expect(tree.entries.filter((entry) => entry.entry_kind==="item")).toHaveLength(499);
  });

  it("returns stable codes for list cursor, anchor, ledger, and non-empty errors", () => {
    const ledger=makeLedger();
    const root=createList(db,{ledger_id:ledger,name:"root",actor_id:"a"}).list_id as string;
    const target=createList(db,{ledger_id:ledger,name:"target",actor_id:"a"}).list_id as string;
    const one=addListItem(db,{list_id:root,content:"one",actor_id:"a"}).item_id as string;
    const two=addListItem(db,{list_id:root,content:"two",actor_id:"a"}).item_id as string;
    const targetOne=addListItem(db,{list_id:target,content:"target one",actor_id:"a"}).item_id as string;
    addListItem(db,{list_id:target,content:"target two",actor_id:"a"});
    const nested=addListItem(db,{list_id:root,kind:"list",content:"nested",actor_id:"a"});
    const child=nested.child_list_id as unknown as string;
    addListItem(db,{list_id:child,content:"leaf",actor_id:"a"});

    expect(()=>addListItem(db,{list_id:root,content:"bad",actor_id:"a",before_item_id:one,after_item_id:two}))
      .toThrowError(expect.objectContaining({code:"LIST_ANCHOR_CONFLICT"}));
    expect(()=>addListItem(db,{list_id:root,content:"bad",actor_id:"a",before_item_id:targetOne}))
      .toThrowError(expect.objectContaining({code:"LIST_ANCHOR_MISMATCH",field:"before_item_id"}));
    expect(()=>moveListItem(db,{item_id:one,actor_id:"a",...moveGuards(root,target),before_item_id:two,after_item_id:targetOne}))
      .toThrowError(expect.objectContaining({code:"LIST_ANCHOR_CONFLICT"}));
    expect(()=>moveListItem(db,{item_id:one,actor_id:"a",...moveGuards(root,target),before_item_id:two}))
      .toThrowError(expect.objectContaining({code:"LIST_ANCHOR_MISMATCH",field:"target_list_id"}));

    const foreignLedger=makeLedger("foreign");
    const foreign=createList(db,{ledger_id:foreignLedger,name:"foreign",actor_id:"a"}).list_id as string;
    expect(()=>moveListItem(db,{item_id:one,actor_id:"a",...moveGuards(root,foreign)}))
      .toThrowError(expect.objectContaining({code:"LIST_CROSS_LEDGER_MOVE",field:"target_list_id"}));
    expect(()=>removeListItem(db,{item_id:nested.item_id as string,actor_id:"a"}))
      .toThrowError(expect.objectContaining({code:"LIST_NOT_EMPTY",field:"item_id"}));
    expect(()=>removeList(db,{list_id:child,actor_id:"a"}))
      .toThrowError(expect.objectContaining({code:"LIST_NOT_EMPTY",field:"list_id"}));

    const rootPage=listItems(db,{list_id:root,limit:1});
    const targetPage=listItems(db,{list_id:target,limit:1});
    expect(()=>listItems(db,{list_id:root,limit:1,cursor:targetPage.next_cursor as string}))
      .toThrowError(expect.objectContaining({code:"CURSOR_MISMATCH",field:"cursor",retry:"after_refresh"}));
    addListItem(db,{list_id:root,content:"mutation",actor_id:"a"});
    expect(()=>listItems(db,{list_id:root,limit:1,cursor:rootPage.next_cursor as string}))
      .toThrowError(expect.objectContaining({code:"CURSOR_STALE",field:"cursor",retry:"after_refresh"}));
  });

  it("implements every same-list before/after move permutation", () => {
    const ledger=makeLedger(); let cases=0;
    for(let source=0;source<5;source++)for(let anchor=0;anchor<5;anchor++)for(const side of ["before","after"] as const){
      if(source===anchor)continue; cases++;
      const list=createList(db,{ledger_id:ledger,name:`case-${source}-${anchor}-${side}`,actor_id:"a"}).list_id as string;
      const ids=Array.from({length:5},(_,i)=>addListItem(db,{list_id:list,content:String(i),actor_id:"a"}).item_id as string);
      const expected=[...ids];const [moving]=expected.splice(source,1);const at=expected.indexOf(ids[anchor])+(side==="after"?1:0);expected.splice(at,0,moving);
      moveListItem(db,{item_id:ids[source],actor_id:"a",...moveGuards(list,list),[`${side}_item_id`]:ids[anchor]});
      expect(itemIds(list),`${source} ${side} ${anchor}`).toEqual(expected);
    }
    expect(cases).toBe(40);
  });

  it("inserts before and after every anchor without disturbing existing order", () => {
    const ledger=makeLedger();let cases=0;
    for(let anchor=0;anchor<4;anchor++)for(const side of ["before","after"] as const){cases++;
      const list=createList(db,{ledger_id:ledger,name:`insert-${anchor}-${side}`,actor_id:"a"}).list_id as string;
      const ids=Array.from({length:4},(_,i)=>addListItem(db,{list_id:list,content:String(i),actor_id:"a"}).item_id as string);
      const added=addListItem(db,{list_id:list,content:"new",actor_id:"a",[`${side}_item_id`]:ids[anchor]}).item_id as string;
      const expected=[...ids];expected.splice(anchor+(side==="after"?1:0),0,added);
      expect(itemIds(list)).toEqual(expected);
    }
    expect(cases).toBe(8);
  });

  it("moves items and nested subtrees across lists, appends to empty lists, and rejects cycles", () => {
    const ledger=makeLedger();
    const a=createList(db,{ledger_id:ledger,name:"a",actor_id:"a"}).list_id as string;
    const b=createList(db,{ledger_id:ledger,name:"b",actor_id:"a"}).list_id as string;
    const nested=addListItem(db,{list_id:a,kind:"list",content:"nested",actor_id:"a"});
    const child=nested.child_list_id as unknown as string;
    const leaf=addListItem(db,{list_id:child,content:"leaf",actor_id:"a"}).item_id as string;
    expect(moveListItem(db,{item_id:nested.item_id as string,...moveGuards(a,b),actor_id:"a"})).toEqual({moved:true,list_id:b});
    expect(itemIds(a)).toEqual([]);expect(itemIds(b)).toEqual([nested.item_id]);expect(itemIds(child)).toEqual([leaf]);
    expect(listWorkHistory(db,{ledger_id:ledger,list_id:a}).events.at(-1)).toMatchObject({event_type:"moved",list_id:b,related_list_id:a});
    expect(() => moveListItem(db,{item_id:nested.item_id as string,...moveGuards(b,child),actor_id:"a"})).toThrowError(expect.objectContaining({code:"LIST_CYCLE"}));
    expect(moveListItem(db,{item_id:nested.item_id as string,...moveGuards(b,b),actor_id:"a"})).toEqual({moved:false,list_id:b});
    const anchor=addListItem(db,{list_id:a,content:"anchor",actor_id:"a"}).item_id as string;
    expect(moveListItem(db,{item_id:leaf,...moveGuards(child,a),before_item_id:anchor,actor_id:"a"})).toEqual({moved:true,list_id:a});
    expect(itemIds(a)).toEqual([leaf,anchor]);
  });

  it("paginates lists and items and rejects stale item cursors", () => {
    const ledger=makeLedger();
    const lists=Array.from({length:4},(_,i)=>createList(db,{ledger_id:ledger,name:`list-${i}`,actor_id:"a"}).list_id as string);
    const ids=Array.from({length:5},(_,i)=>addListItem(db,{list_id:lists[0],content:String(i),actor_id:"a"}).item_id as string);
    const first=listItems(db,{list_id:lists[0],limit:2});expect(first.items.map((i:any)=>i.item_id)).toEqual(ids.slice(0,2));expect(first.next_cursor).toBeTruthy();
    const second=listItems(db,{list_id:lists[0],limit:2,cursor:first.next_cursor as string});expect(second.items.map((i:any)=>i.item_id)).toEqual(ids.slice(2,4));
    addListItem(db,{list_id:lists[0],content:"new",actor_id:"a"});
    expect(()=>listItems(db,{list_id:lists[0],limit:2,cursor:first.next_cursor as string})).toThrow();
    const listPage=listLists(db,{ledger_id:ledger,limit:2});expect(listPage.returned).toBe(2);expect(listPage.next_cursor).toBeTruthy();
    expect(listLists(db,{ledger_id:ledger,limit:2,cursor:listPage.next_cursor as string}).returned).toBe(2);
  });

  it("preserves attributable snapshots after item and list deletion", () => {
    const ledger=makeLedger();const root=createList(db,{ledger_id:ledger,name:"root",actor_id:"creator",data:{keep:true}}).list_id as string;
    const task=addListItem(db,{list_id:root,content:"remove me",actor_id:"creator",data:{reason:"test"}}).item_id as string;
    assignListItems(db,{item_ids:[task],assigned_to:"agent",actor_id:"lead"});removeListItem(db,{item_id:task,actor_id:"deleter"});
    const history=listWorkHistory(db,{ledger_id:ledger,item_id:task,limit:100}).events;
    expect(history.map(e=>e.event_type)).toEqual(["created","assigned","removed"]);
    expect(history.at(-1)).toMatchObject({actor_id:"deleter",old_value:{item_id:task,list_id:root,content:"remove me",data:{reason:"test"}},new_value:null});
    removeList(db,{list_id:root,actor_id:"deleter"});
    expect(listWorkHistory(db,{ledger_id:ledger,list_id:root}).events.at(-1)).toMatchObject({subject_kind:"list",event_type:"removed",old_value:{list_id:root,data:{keep:true}}});
  });

  it("allows repeated nested names while rejecting duplicate root names", () => {
    const ledger=makeLedger();const root=createList(db,{ledger_id:ledger,name:"root",actor_id:"a"}).list_id as string;
    expect(()=>createList(db,{ledger_id:ledger,name:"root",actor_id:"a"})).toThrowError(expect.objectContaining({code:"LIST_NAME_TAKEN"}));
    const p1=addListItem(db,{list_id:root,kind:"list",content:"p1",actor_id:"a"}).child_list_id as unknown as string;
    const p2=addListItem(db,{list_id:root,kind:"list",content:"p2",actor_id:"a"}).child_list_id as unknown as string;
    expect(addListItem(db,{list_id:root,kind:"list",content:"p1",actor_id:"a"}).child_list_id).toBeTruthy();
    expect(addListItem(db,{list_id:p1,kind:"list",content:"Review",actor_id:"a"}).child_list_id).toBeTruthy();
    expect(addListItem(db,{list_id:p2,kind:"list",content:"Review",actor_id:"a"}).child_list_id).toBeTruthy();
  });

  it("enforces the documented nesting depth", () => {
    const ledger=makeLedger();let current=createList(db,{ledger_id:ledger,name:"root",actor_id:"a"}).list_id as string;
    for(let depth=2;depth<=32;depth++) current=addListItem(db,{list_id:current,kind:"list",content:`level-${depth}`,actor_id:"a"}).child_list_id as unknown as string;
    expect(()=>addListItem(db,{list_id:current,kind:"list",content:"level-33",actor_id:"a"})).toThrowError(expect.objectContaining({code:"LIST_DEPTH_EXCEEDED"}));
  });

  it("bounds JSON and rejects non-empty deletion and writes to closed ledgers", () => {
    const ledger=makeLedger();const root=createList(db,{ledger_id:ledger,name:"root",actor_id:"a"}).list_id as string;
    expect(()=>addListItem(db,{list_id:root,content:"large",actor_id:"a",data:{text:"x".repeat(40001)}})).toThrow();
    const item=addListItem(db,{list_id:root,content:"keep",actor_id:"a"}).item_id as string;
    expect(()=>removeList(db,{list_id:root,actor_id:"a"})).toThrow();
    setListItemsDone(db,{item_ids:[item],actor_id:"a"});
    closeLedger(db,{ledger_id:ledger});
    expect(()=>assignListItems(db,{item_ids:[item],assigned_to:"b",actor_id:"a"})).toThrowError(expect.objectContaining({code:"LEDGER_CLOSED"}));
    expect(()=>assignLists(db,{list_ids:[root],assigned_to:"b",actor_id:"a"})).toThrowError(expect.objectContaining({code:"LEDGER_CLOSED"}));
  });

  it("assigns lists and items idempotently and records the actors", () => {
    const ledger=makeLedger();const root=createList(db,{ledger_id:ledger,name:"root",actor_id:"creator"}).list_id as string;
    const item=addListItem(db,{list_id:root,content:"task",actor_id:"creator"}).item_id as string;
    expect(assignLists(db,{list_ids:[root],assigned_to:"lead",actor_id:"dispatcher"})).toEqual({assigned:1});
    expect(assignLists(db,{list_ids:[root],assigned_to:"lead",actor_id:"dispatcher"})).toEqual({assigned:0});
    expect(assignListItems(db,{item_ids:[item],assigned_to:"worker",actor_id:"dispatcher"})).toEqual({assigned:1});
    expect(listWorkHistory(db,{ledger_id:ledger}).events.filter(e=>e.event_type==="assigned").map(e=>e.actor_id)).toEqual(["dispatcher","dispatcher"]);
  });
});

describe("direct work-item reads", () => {
  function createReadableItem(data: unknown = { programme: "stored recipe" }) {
    const ledger_id = makeLedger();
    const list_id = createList(db, { ledger_id, name: "recipes", actor_id: "creator", data: { purpose: "audit" } }).list_id as string;
    const item_id = addListItem(db, { list_id, content: "investigate", actor_id: "creator", data }).item_id as string;
    return { ledger_id, list_id, item_id };
  }

  it("fetches a known item without requiring its parent and remains readable after sealing", () => {
    const { ledger_id, list_id, item_id } = createReadableItem();
    expect(getListItem(db, { item_id })).toMatchObject({
      ledger_id, item: { item_id, list_id, kind: "task", content: "investigate", data: { programme: "stored recipe" }, done: false, child_counts: null },
    });
    setListItemsDone(db, { item_ids: [item_id], actor_id: "worker", resolution: { result: "done" } });
    closeLedger(db, { ledger_id });
    expect(getListItem(db, { item_id }).item).toMatchObject({ done: true, resolution: { result: "done" } });
    expect(readListItemField(db, { item_id, field_path: ["data", "programme"] }).value).toBe("stored recipe");
    expect(() => getListItem(db, { item_id: "I-missing" })).toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND" }));
  });

  it("returns nested-list completion counts for a structural item", () => {
    const { list_id } = createReadableItem();
    const nested = addListItem(db, { list_id, kind: "list", content: "nested", actor_id: "creator" });
    const child = addListItem(db, { list_id: nested.child_list_id as unknown as string, content: "child", actor_id: "creator" });
    expect(getListItem(db, { item_id: nested.item_id as string }).item).toMatchObject({ done: null, child_counts: { total: 1, done: 0, remaining: 1 } });
    setListItemsDone(db, { item_ids: [child.item_id as string], actor_id: "worker" });
    expect(getListItem(db, { item_id: nested.item_id as string }).item.child_counts).toEqual({ total: 1, done: 1, remaining: 0 });
  });

  it("omits data consistently from direct, parent, nested-list, and item records without changing defaults or history", () => {
    const { ledger_id, list_id, item_id } = createReadableItem();
    const nested = addListItem(db, { list_id, kind: "list", content: "nested", actor_id: "creator", data: { item: "nested" }, child_list_data: { list: "nested" } });
    addListItem(db, { list_id: nested.child_list_id as unknown as string, content: "child", actor_id: "creator", data: { child: true } });
    expect(getListItem(db, { item_id, include_data: false }).item).not.toHaveProperty("data");
    const page = listItems(db, { list_id, include_data: false });
    expect(page.list).not.toHaveProperty("data");
    for (const item of page.items) expect(item).not.toHaveProperty("data");
    for (const list of listLists(db, { ledger_id, include_data: false }).lists) expect(list).not.toHaveProperty("data");
    for (const entry of getListTree(db, { ledger_id, include_data: false }).entries) {
      expect(entry.entry_kind === "list" ? entry.list : entry.item).not.toHaveProperty("data");
    }
    expect(getListItem(db, { item_id }).item.data).toEqual({ programme: "stored recipe" });
    expect(listItems(db, { list_id }).list.data).toEqual({ purpose: "audit" });
    expect(listItems(db, { list_id }).items[0].data).toEqual({ programme: "stored recipe" });
    expect(listLists(db, { ledger_id }).lists.every(list => Object.hasOwn(list, "data"))).toBe(true);
    expect(getListTree(db, { ledger_id }).entries.every(entry => Object.hasOwn(entry.entry_kind === "list" ? entry.list : entry.item, "data"))).toBe(true);
    assignListItems(db, { item_ids: [item_id], assigned_to: "worker", actor_id: "dispatcher" });
    const assigned = listWorkHistory(db, { ledger_id, item_id }).events.at(-1);
    expect(assigned).toMatchObject({ event_type: "assigned", old_value: { data: { programme: "stored recipe" } }, new_value: { data: { programme: "stored recipe" } } });
  });

  it("does not parse or select stored data when it is omitted", () => {
    const { ledger_id, list_id, item_id } = createReadableItem();
    db.prepare("UPDATE lists SET data_json=? WHERE id=?").run("invalid JSON", list_id);
    db.prepare("UPDATE list_items SET data_json=? WHERE id=?").run("invalid JSON", item_id);
    const trace = traceStatementReads(db);
    try {
      expect(getListItem(db, { item_id, include_data: false }).item).not.toHaveProperty("data");
      expect(listItems(db, { list_id, include_data: false }).items).toHaveLength(1);
      expect(listLists(db, { ledger_id, include_data: false }).lists).toHaveLength(1);
      expect(getListTree(db, { ledger_id, include_data: false }).entries).toHaveLength(2);
      const projections = trace.reads.filter(({ source }) => /\bFROM (?:lists|list_items)\b/i.test(source)).map(({ source }) => source.split(/\bFROM\b/i)[0]);
      expect(projections.length).toBeGreaterThan(0);
      for (const projection of projections) {
        expect(projection).not.toMatch(/SELECT\s+(?:[a-z_]\w*\.)?\*/i);
        expect(projection.replace(/\bNULL\s+AS\s+data_json\b/gi, "")).not.toMatch(/\bdata_json\b/i);
      }
    } finally { trace.restore(); }
    expect(() => getListItem(db, { item_id })).toThrow();
  });

  it("reconstructs escaped text with bounded chunks and a hash of the complete typed field", () => {
    const programme = 'quote " and slash \\ and newline\n'.repeat(50);
    const { item_id, ledger_id } = createReadableItem({ programme });
    const expectedHash = createHash("sha256").update(JSON.stringify(programme)).digest("hex");
    let offset = 0;
    let reconstructed = "";
    do {
      const part = readListItemField(db, { item_id, field_path: ["data", "programme"], offset, max_chars: 17, expected_hash: expectedHash });
      expect(part).toMatchObject({ item_id, ledger_id, value_type: "string", length: programme.length, hash: expectedHash, offset });
      expect(part.value.length).toBeLessThanOrEqual(17);
      reconstructed += part.value;
      if (part.next_offset === null) break;
      expect(part.next_offset).toBeGreaterThan(offset);
      offset = part.next_offset;
    } while (offset < programme.length);
    expect(reconstructed).toBe(programme);
  });

  it.each([
    [null, "null", "null"],
    [false, "false", "boolean"],
    [0, "0", "number"],
    ["", "", "string"],
    [[1, "two"], '[1,"two"]', "array"],
    [{ nested: true }, '{"nested":true}', "object"],
  ])("preserves type and representation for %j", (field, text, value_type) => {
    const { item_id } = createReadableItem({ field });
    const part = readListItemField(db, { item_id, field_path: ["data", "field"] });
    expect(part).toMatchObject({ value: text, value_type, length: (text as string).length, offset: 0, next_offset: null });
    expect(part.hash).toBe(createHash("sha256").update(JSON.stringify(field)).digest("hex"));
  });

  it("traverses own JSON object keys and array indices without exposing prototype properties", () => {
    const data = JSON.parse('{"": {"a.b": [{"/~": "found"}]}, "constructor": "own", "__proto__": "own proto"}');
    const { item_id } = createReadableItem(data);
    expect(readListItemField(db, { item_id, field_path: ["data", "", "a.b", "0", "/~"] }).value).toBe("found");
    expect(readListItemField(db, { item_id, field_path: ["data", "constructor"] }).value).toBe("own");
    expect(readListItemField(db, { item_id, field_path: ["data", "__proto__"] }).value).toBe("own proto");
    for (const field_path of [["data", "toString"], ["data", "", "a.b", "length"], ["data", "", "a.b", "01"], ["data", "", "a.b", "1"], ["data", "missing"], ["content", "length"]]) {
      expect(() => readListItemField(db, { item_id, field_path })).toThrowError(expect.objectContaining({ field: "field_path" }));
    }
    expect(() => readListItemField(db, { item_id, field_path: [] })).toThrowError(LedgerError);
  });

  it("keeps surrogate pairs intact, rejects split offsets, and distinguishes lone-surrogate values", () => {
    const astral = "\uD801\uDC00";
    const programme = `ab${astral}cd`;
    const { item_id } = createReadableItem({ programme, high: "\uD800", low: "\uDC00" });
    expect(readListItemField(db, { item_id, field_path: ["data", "programme"], max_chars: 3 })).toMatchObject({ value: "ab", length: 6, next_offset: 2 });
    expect(readListItemField(db, { item_id, field_path: ["data", "programme"], offset: 2, max_chars: 2 })).toMatchObject({ value: astral, next_offset: 4 });
    expect(() => readListItemField(db, { item_id, field_path: ["data", "programme"], offset: 3 })).toThrowError(expect.objectContaining({ field: "offset" }));
    const high = readListItemField(db, { item_id, field_path: ["data", "high"] });
    const low = readListItemField(db, { item_id, field_path: ["data", "low"] });
    expect(high.hash).not.toBe(low.hash);
  });

  it("honors default and maximum budgets and accepts EOF without returning extra content", () => {
    const programme = "x".repeat(6001);
    const { item_id } = createReadableItem({ programme });
    expect(readListItemField(db, { item_id, field_path: ["data", "programme"] })).toMatchObject({ value: programme.slice(0, 4000), next_offset: 4000 });
    expect(readListItemField(db, { item_id, field_path: ["data", "programme"], max_chars: 40000 })).toMatchObject({ value: programme, next_offset: null });
    expect(readListItemField(db, { item_id, field_path: ["data", "programme"], offset: programme.length })).toMatchObject({ value: "", next_offset: null });
    expect(() => readListItemField(db, { item_id, field_path: ["data", "programme"], offset: programme.length + 1 })).toThrowError(expect.objectContaining({ field: "offset" }));
  });

  it("rejects invalid offsets, budgets, and hash guards", () => {
    const { item_id } = createReadableItem();
    for (const max_chars of [1, 0, -1, 40001, 2.5, NaN, Infinity]) {
      expect(() => readListItemField(db, { item_id, field_path: ["content"], max_chars })).toThrowError(expect.objectContaining({ field: "max_chars" }));
    }
    for (const offset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => readListItemField(db, { item_id, field_path: ["content"], offset })).toThrowError(expect.objectContaining({ field: "offset" }));
    }
    expect(() => readListItemField(db, { item_id, field_path: ["content"], expected_hash: "not a hash" })).toThrowError(expect.objectContaining({ field: "expected_hash" }));
  });

  it("rejects changed values between chunks, including a change that preserves printed text", () => {
    const { item_id } = createReadableItem();
    setListItemsDone(db, { item_ids: [item_id], actor_id: "worker", resolution: "true" });
    const first = readListItemField(db, { item_id, field_path: ["resolution"], max_chars: 2 });
    expect(first).toMatchObject({ value: "tr", value_type: "string", next_offset: 2 });
    expect(readListItemField(db, { item_id, field_path: ["resolution"], offset: 2, expected_hash: first.hash.toUpperCase() })).toMatchObject({ value: "ue", next_offset: null });
    reopenListItems(db, { item_ids: [item_id], actor_id: "worker" });
    setListItemsDone(db, { item_ids: [item_id], actor_id: "worker", resolution: true });
    const current = readListItemField(db, { item_id, field_path: ["resolution"] });
    expect(current).toMatchObject({ value: "true", value_type: "boolean" });
    expect(current.hash).not.toBe(first.hash);
    expect(() => readListItemField(db, { item_id, field_path: ["resolution"], offset: 2, expected_hash: first.hash })).toThrowError(expect.objectContaining({ code: "FIELD_CHANGED", retry: "after_refresh" }));
  });
});
