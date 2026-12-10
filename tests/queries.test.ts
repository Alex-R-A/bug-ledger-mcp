import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, closeBug, createLedger, DUPLICATE_CLUSTER_MEMBER_CAP, editBug, findDuplicateCandidates, findSimilarBugs, hotspots, ledgerDetail, listBugs, searchBugs } from "../src/ops.js";

let db: Db;
let work: string;
let project: string;
let dbPath: string;

const BUG_FIELDS = {
  title: "t", code_path: "c", invariant: "inv", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "fix",
  severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "finder",
};

function makeLedger(): string {
  return createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }).ledger_id as string;
}

function addOn(connection: Db, ledgerId: string, overrides: Record<string, unknown> = {}, file = "src/app.ts") {
  return addBug(connection, {
    ledger_id: ledgerId, location: { path: file, start_line: 1, end_line: 2 },
    ...BUG_FIELDS, ...overrides,
  } as Parameters<typeof addBug>[1]);
}

function add(ledgerId: string, overrides: Record<string, unknown> = {}, file = "src/app.ts") {
  return addOn(db, ledgerId, overrides, file);
}

function afterLedgerRead(connection: Db, callback: () => void) {
  const originalPrepare = connection.prepare;
  let fired = false;
  connection.prepare = ((source: string) => {
    const statement = Reflect.apply(originalPrepare, connection, [source]) as ReturnType<Db["prepare"]>;
    if (source === "SELECT * FROM ledgers WHERE id = ?") {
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
  return {
    didFire: () => fired,
    restore: () => { connection.prepare = originalPrepare; },
  };
}

function traceConsumption(connection: Db) {
  const originalPrepare = connection.prepare;
  const all: string[] = [];
  const iterated: string[] = [];
  connection.prepare = ((source: string) => {
    const statement = Reflect.apply(originalPrepare, connection, [source]) as ReturnType<Db["prepare"]>;
    const originalAll = statement.all;
    const originalIterate = statement.iterate;
    statement.all = ((...params: unknown[]) => {
      all.push(source);
      return Reflect.apply(originalAll, statement, params);
    }) as typeof statement.all;
    statement.iterate = ((...params: unknown[]) => {
      iterated.push(source);
      return Reflect.apply(originalIterate, statement, params);
    }) as typeof statement.iterate;
    return statement;
  }) as Db["prepare"];
  return {
    all,
    iterated,
    restore: () => { connection.prepare = originalPrepare; },
  };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-q-"));
  project = join(work, "proj");
  mkdirSync(join(project, "src/a"), { recursive: true });
  mkdirSync(join(project, "src/b"), { recursive: true });
  for (const f of ["src/app.ts", "src/a/one.ts", "src/a/two.ts", "src/b/three.ts"]) {
    writeFileSync(join(project, f), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
  }
  dbPath = join(work, "test.db");
  db = openDb(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("ledger_detail aggregates", () => {
  it("severity counts use effective severity after adjustment", () => {
    const l = makeLedger();
    const id = add(l).bug_id as string;
    add(l, { severity: "low" });
    editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "critical" });
    const d = ledgerDetail(db, { ledger_id: l }) as { severity_counts: Record<string, number> };
    expect(d.severity_counts.critical).toBe(1);
    expect(d.severity_counts.medium).toBe(0);
    expect(d.severity_counts.low).toBe(1);
  });

  it("tree_state.dirty is null when the dirty flag was unavailable, not false", () => {
    const l = makeLedger();
    // A captured commit with an unavailable dirty flag (git status failed) stores
    // tree_dirty NULL; it must serialize as null, not as a clean (false) tree.
    db.prepare("UPDATE ledgers SET tree_commit = 'abc123', tree_dirty = NULL WHERE id = ?").run(l);
    const d = ledgerDetail(db, { ledger_id: l }) as { tree_state: { commit: string; dirty: boolean | null } };
    expect(d.tree_state).toEqual({ commit: "abc123", dirty: null });
  });

  it("confidence distribution is reported", () => {
    const l = makeLedger();
    add(l, { confidence: "very low" });
    add(l, { confidence: "very_low" });
    add(l, { confidence: "super high" });
    const d = ledgerDetail(db, { ledger_id: l }) as { confidence_counts: Record<string, number> };
    expect(d.confidence_counts.very_low).toBe(2);
    expect(d.confidence_counts.super_high).toBe(1);
  });

  it("category counts are non-exclusive: totals may exceed bug count", () => {
    const l = makeLedger();
    add(l, { categories: ["security", "authorization"] });
    add(l, { categories: ["security"] });
    const d = ledgerDetail(db, { ledger_id: l }) as { total_bugs: number; category_counts: Record<string, number> };
    expect(d.total_bugs).toBe(2);
    expect(d.category_counts.security).toBe(2);
    expect(d.category_counts.authorization).toBe(1);
    const sum = Object.values(d.category_counts).reduce((a, b) => a + b, 0);
    expect(sum).toBeGreaterThan(d.total_bugs);
  });

  it("matrix places each bug in exactly one resolution x verdict cell, including forced states", () => {
    const l = makeLedger();
    const a = add(l).bug_id as string; // open x pending
    const b = add(l).bug_id as string; // fixed x refuted (forced)
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    closeBug(db, { ledger_id: l, bug_id: b, resolution: "fixed", actor_id: "f", force: true, reason: "refutation wrong" });
    const d = ledgerDetail(db, { ledger_id: l }) as { resolution_verdict_matrix: Record<string, Record<string, number>>; buckets: Record<string, number> };
    expect(d.resolution_verdict_matrix.open.pending).toBe(1);
    expect(d.resolution_verdict_matrix.fixed.refuted).toBe(1);
    const cellSum = Object.values(d.resolution_verdict_matrix).flatMap((row) => Object.values(row)).reduce((x, y) => x + y, 0);
    expect(cellSum).toBe(2);
    // Forced refuted+fixed bug lands in the fixed bucket (own resolution first).
    expect(d.buckets.fixed).toBe(1);
    expect(d.buckets.refuted).toBe(0);
    void a;
  });

  // A result-only assertion would pass even if the narrow aggregate rows were
  // still materialized with .all(); record which statement API consumes them.
  it("streams narrow aggregate rows", () => {
    const l = makeLedger();
    add(l);
    add(l, { severity: "high" });
    const trace = traceConsumption(db);
    const detail = (() => {
      try {
        return ledgerDetail(db, { ledger_id: l }) as { total_bugs: number };
      } finally {
        trace.restore();
      }
    })();
    const aggregateQuery = "SELECT seq, public_id, severity, confidence, categories, resolution, verdict, duplicate_of_uid, reporter_actor, verifier_actor FROM bugs WHERE ledger_id = ?";
    expect(detail.total_bugs).toBe(2);
    expect(trace.iterated).toContain(aggregateQuery);
    expect(trace.all).not.toContain(aggregateQuery);
  });
});

describe("hotspots", () => {
  it("returns an empty dir rollup for ledgers without bug locations", () => {
    const l = makeLedger();
    const byDir = hotspots(db, { ledger_id: l, group_by: "dir" }) as unknown as { top: { dir: string; bug_count: number }[] };
    expect(byDir.top).toHaveLength(0);
  });

  it("caps at top N, ordered descending", () => {
    const l = makeLedger();
    add(l, {}, "src/a/one.ts");
    add(l, {}, "src/a/one.ts");
    add(l, {}, "src/a/one.ts");
    add(l, {}, "src/a/two.ts");
    add(l, {}, "src/a/two.ts");
    add(l, {}, "src/b/three.ts");
    const res = hotspots(db, { ledger_id: l, group_by: "file", top: 2 }) as unknown as { top: { file: string; bug_count: number }[] };
    expect(res.top).toHaveLength(2);
    expect(res.top[0]).toMatchObject({ file: "src/a/one.ts", bug_count: 3 });
    expect(res.top[1]).toMatchObject({ file: "src/a/two.ts", bug_count: 2 });
  });

  it("a bug citing the same file in primary and additional locations counts once", () => {
    const l = makeLedger();
    addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 1 },
      additional_locations: [{ path: "src/app.ts", start_line: 10 }],
      ...BUG_FIELDS,
    });
    const res = hotspots(db, { ledger_id: l, group_by: "file", include_additional: true }) as unknown as { top: { bug_count: number }[] };
    expect(res.top).toHaveLength(1);
    expect(res.top[0].bug_count).toBe(1);
  });

  it("dir rollup attributes a deep bug to every ancestor including the root", () => {
    const l = makeLedger();
    add(l, {}, "src/a/one.ts");
    const res = hotspots(db, { ledger_id: l, group_by: "dir" }) as unknown as { top: { dir: string; bug_count: number }[] };
    const dirs = Object.fromEntries(res.top.map((r) => [r.dir, r.bug_count]));
    expect(dirs["."]).toBe(1);
    expect(dirs["src"]).toBe(1);
    expect(dirs["src/a"]).toBe(1);
  });

  // Counts alone would pass with the prior global Set-per-directory reduction.
  // Assert files aggregate in SQL and directory inputs flow through an iterator.
  it("aggregates files in SQL and streams directory inputs", () => {
    const l = makeLedger();
    add(l, {}, "src/a/one.ts");
    add(l, {}, "src/a/one.ts");
    const trace = traceConsumption(db);
    const results = (() => {
      try {
        return {
          files: hotspots(db, { ledger_id: l, group_by: "file" }) as { top: { bug_count: number }[] },
          dirs: hotspots(db, { ledger_id: l, group_by: "dir" }) as { top: { dir: string; bug_count: number }[] },
        };
      } finally {
        trace.restore();
      }
    })();
    expect(results.files.top[0].bug_count).toBe(2);
    expect(results.dirs.top.find(({ dir }) => dir === "src/a")?.bug_count).toBe(2);
    expect(trace.all.some((source) => source.includes("COUNT(DISTINCT l.bug_seq) AS bug_count"))).toBe(true);
    expect(trace.iterated.some((source) => source.includes("SELECT DISTINCT l.bug_seq, l.path"))).toBe(true);
    expect(trace.all.some((source) => source.includes("SELECT DISTINCT l.bug_seq, l.path"))).toBe(false);
  });
});

describe("list_bugs filters and paging", () => {
  it("filters by severity, confidence, category, and tag with normalization", () => {
    const l = makeLedger();
    add(l, { severity: "high", confidence: "low", categories: ["security"], tags: ["user decision required"] });
    add(l);
    expect((listBugs(db, { ledger_id: l, severity: "High" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, confidence: "LOW" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, category: "Security" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, tag: "User-Decision-Required" }) as { total: number }).total).toBe(1);
  });

  it("rejects a direct tag filter that normalizes to empty", () => {
    const l = makeLedger();
    expect(() => listBugs(db, { ledger_id: l, tag: "   " }))
      .toThrowError(expect.objectContaining({ code: "INVALID_TAG", field: "tags" }));
  });

  it("file filter matches non-primary locations", () => {
    const l = makeLedger();
    addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 1 },
      additional_locations: [{ path: "src/a/one.ts", start_line: 1 }],
      ...BUG_FIELDS,
    });
    expect((listBugs(db, { ledger_id: l, file: "src/a/one.ts" }) as { total: number }).total).toBe(1);
  });

  it("canonicalizes existing file aliases and dot segments without rejecting outside filters", () => {
    const l = makeLedger();
    add(l, {}, "src/a/one.ts");
    symlinkSync(join(project, "src/a/one.ts"), join(project, "src/a/alias.ts"));

    expect((listBugs(db, { ledger_id: l, file: "src/a/alias.ts" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, file: "src/b/../a/one.ts" }) as { total: number }).total).toBe(1);
    expect((listBugs(db, { ledger_id: l, file: join(work, "outside.ts") }) as { total: number }).total).toBe(0);
  });

  it("uses physical traversal for parent components following a symlink", () => {
    const ledger_id = makeLedger();
    mkdirSync(join(project, "src/a/child"));
    writeFileSync(join(project, "src/b/one.ts"), "line 1\nline 2\n");
    symlinkSync(join(project, "src/a/child"), join(project, "src/b/alias"));
    const physical = add(ledger_id, {}, "src/a/one.ts"), lexical = add(ledger_id, {}, "src/b/one.ts");
    const file = "src/b/alias/../one.ts";
    expect(listBugs(db, { ledger_id, file }).bugs.map(bug => bug.bug_id)).toEqual([physical.bug_id]);
    expect(searchBugs(db, { ledger_ids: [ledger_id], file: `${project}/${file}` }).bugs.map(bug => bug.bug_id)).toEqual([physical.bug_id]);
    expect(physical.bug_id).not.toBe(lexical.bug_id);
  });

  it("preserves a literal POSIX backslash when filtering a stored file", () => {
    const l = makeLedger();
    const file = "src/we\\ird.ts";
    writeFileSync(join(project, file), "line 1\nline 2\n");
    add(l, {}, file);

    expect((listBugs(db, { ledger_id: l, file }) as { total: number }).total).toBe(1);
  });

  it("oversized limit is accepted and the final page has no continuation cursor", () => {
    const l = makeLedger();
    for (let i = 0; i < 7; i++) add(l);
    const big = listBugs(db, { ledger_id: l, limit: 9999 }) as { total: number; returned: number };
    expect(big.total).toBe(7);
    expect(big.returned).toBe(7);
    const pages = listBugs(db, { ledger_id: l, limit: 6 }) as { next_cursor: string };
    const last = listBugs(db, { ledger_id: l, limit: 6, cursor: pages.next_cursor }) as {
      total: number; returned: number; next_cursor: string | null;
    };
    expect(last.total).toBe(7);
    expect(last.returned).toBe(1);
    expect(last.next_cursor).toBeNull();
  });

  it("cursor pagination does not duplicate a row after a concurrent insert", () => {
    const l = makeLedger();
    add(l, { title: "first" });
    add(l, { title: "second" });
    const page1 = listBugs(db, { ledger_id: l, limit: 1 }) as {
      next_cursor: string; bugs: { bug_id: string }[];
    };
    add(l, { title: "inserted between pages" });
    const page2 = listBugs(db, { ledger_id: l, limit: 1, cursor: page1.next_cursor }) as {
      bugs: { bug_id: string }[];
    };
    expect(page1.bugs[0].bug_id).toBe("B-002");
    expect(page2.bugs[0].bug_id).toBe("B-001");
  });

  it("rejects a cursor reused with different filters", () => {
    const l = makeLedger();
    add(l, { severity: "high" });
    add(l, { severity: "low" });
    const first = listBugs(db, { ledger_id: l, limit: 1 }) as { next_cursor: string };
    expect(() => listBugs(db, {
      ledger_id: l, limit: 1, severity: "high", cursor: first.next_cursor,
    })).toThrowError(expect.objectContaining({
      code: "CURSOR_MISMATCH",
      message: "The list_bugs cursor does not match this ledger or filter set. Start a new page without a cursor.",
    }));
  });

  it("newest first within a page", () => {
    const l = makeLedger();
    add(l, { title: "first" });
    add(l, { title: "second" });
    const rows = (listBugs(db, { ledger_id: l }) as { bugs: { bug_id: string }[] }).bugs;
    expect(rows[0].bug_id).toBe("B-002");
    expect(rows[1].bug_id).toBe("B-001");
  });

  it("filters by case-insensitive title fragment and scopes the cursor to it", () => {
    const l = makeLedger();
    add(l, { title: "Null deref in parser" });
    add(l, { title: "off-by-one in lexer" });
    const page = listBugs(db, { ledger_id: l, title_fragment: "NULL DEREF" }) as
      { total: number; bugs: { bug_id: string }[]; next_cursor: string | null };
    expect(page.total).toBe(1);
    expect(page.bugs[0].bug_id).toBe("B-001");

    const first = listBugs(db, { ledger_id: l, title_fragment: "in", limit: 1 }) as { next_cursor: string };
    expect(() => listBugs(db, { ledger_id: l, title_fragment: "other", cursor: first.next_cursor }))
      .toThrowError(expect.objectContaining({
        code: "CURSOR_MISMATCH",
        message: "The list_bugs cursor does not match this ledger or filter set. Start a new page without a cursor.",
      }));
  });

  it("walks every page to exhaustion returning the full set in order with no gaps or repeats", () => {
    const l = makeLedger();
    const total = 20;
    for (let i = 0; i < total; i++) add(l, { title: `bug ${i + 1}` });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = listBugs(db, cursor === null
        ? { ledger_id: l, limit: 3 }
        : { ledger_id: l, limit: 3, cursor }) as {
        total: number; next_cursor: string | null; bugs: { bug_id: string }[];
      };
      expect(page.total).toBe(total);
      for (const b of page.bugs) seen.push(b.bug_id);
      cursor = page.next_cursor;
      pages++;
      expect(pages).toBeLessThanOrEqual(total + 1); // guard a non-terminating cursor
    } while (cursor !== null);
    // Newest-first, contiguous B-020..B-001, every id exactly once.
    const expected = Array.from({ length: total }, (_, i) => `B-${String(total - i).padStart(3, "0")}`);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(total);
  });

  it("populates the primary file for rows on a non-first page", () => {
    const l = makeLedger();
    add(l, {}, "src/a/one.ts");   // B-001
    add(l, {}, "src/a/two.ts");   // B-002
    add(l, {}, "src/b/three.ts"); // B-003
    const p1 = listBugs(db, { ledger_id: l, limit: 2 }) as { next_cursor: string; bugs: { bug_id: string; file: string }[] };
    const p2 = listBugs(db, { ledger_id: l, limit: 2, cursor: p1.next_cursor }) as { bugs: { bug_id: string; file: string }[] };
    expect(p1.bugs.map((b) => [b.bug_id, b.file])).toEqual([["B-003", "src/b/three.ts"], ["B-002", "src/a/two.ts"]]);
    expect(p2.bugs.map((b) => [b.bug_id, b.file])).toEqual([["B-001", "src/a/one.ts"]]);
  });

  it("paginates a SQL-pushed filter with a cursor-independent total", () => {
    const l = makeLedger();
    for (let i = 0; i < 5; i++) add(l, { severity: "high" }); // B-001..B-005
    for (let i = 0; i < 3; i++) add(l, { severity: "low" });  // B-006..B-008
    const p1 = listBugs(db, { ledger_id: l, severity: "high", limit: 2 }) as
      { total: number; bugs: { bug_id: string }[]; next_cursor: string | null };
    expect(p1.total).toBe(5);
    expect(p1.bugs.map((b) => b.bug_id)).toEqual(["B-005", "B-004"]);
    const p2 = listBugs(db, { ledger_id: l, severity: "high", limit: 2, cursor: p1.next_cursor as string }) as
      { total: number; bugs: { bug_id: string }[]; next_cursor: string | null };
    expect(p2.total).toBe(5);
    expect(p2.bugs.map((b) => b.bug_id)).toEqual(["B-003", "B-002"]);
    const p3 = listBugs(db, { ledger_id: l, severity: "high", limit: 2, cursor: p2.next_cursor as string }) as
      { bugs: { bug_id: string }[]; next_cursor: string | null };
    expect(p3.bugs.map((b) => b.bug_id)).toEqual(["B-001"]);
    expect(p3.next_cursor).toBeNull();
  });

  it("paginates a residual title_fragment filter with a correct total", () => {
    const l = makeLedger();
    add(l, { title: "null deref in parser" }); // B-001
    add(l, { title: "off-by-one in lexer" });   // B-002
    add(l, { title: "null deref in writer" });  // B-003
    const p1 = listBugs(db, { ledger_id: l, title_fragment: "null deref", limit: 1 }) as
      { total: number; bugs: { bug_id: string }[]; next_cursor: string | null };
    expect(p1.total).toBe(2);
    expect(p1.bugs.map((b) => b.bug_id)).toEqual(["B-003"]);
    const p2 = listBugs(db, { ledger_id: l, title_fragment: "null deref", limit: 1, cursor: p1.next_cursor as string }) as
      { bugs: { bug_id: string }[]; next_cursor: string | null };
    expect(p2.bugs.map((b) => b.bug_id)).toEqual(["B-001"]);
    expect(p2.next_cursor).toBeNull();
  });

  // Paging assertions would pass after materializing every narrowed row. Record
  // iterator use and require the canonical tag predicate in the same SQL scan.
  it("streams Unicode title candidates with SQL tag filtering and bounded page output", () => {
    const l = makeLedger();
    for (let i = 0; i < 8; i++) add(l, { title: `CAFÉ failure ${i}`, tags: ["needs review"] });
    add(l, { title: "other", tags: ["needs review"] });
    add(l, { title: "CAFÉ outside tag", tags: ["other"] });
    const trace = traceConsumption(db);
    const page = (() => {
      try {
        return listBugs(db, {
          ledger_id: l,
          title_fragment: "café failure",
          tag: "Needs-Review",
          limit: 1,
        }) as { total: number; returned: number; bugs: { bug_id: string }[] };
      } finally {
        trace.restore();
      }
    })();
    expect(page.total).toBe(8);
    expect(page.returned).toBe(1);
    expect(page.bugs).toHaveLength(1);
    const residualQuery = trace.iterated.find((source) => source.includes("SELECT seq,title FROM bugs"));
    expect(residualQuery).toContain("json_each(tags)");
    expect(residualQuery).toContain("ORDER BY seq DESC");
    const summaryQueries = trace.all.filter((source) => /\bFROM bugs\b/.test(source));
    expect(summaryQueries).toHaveLength(1);
    expect(summaryQueries[0]).toContain("AND seq IN (?,?)");
  });

  it("summaries carry the current revision", () => {
    const l = makeLedger();
    add(l, { title: "bumped" });
    add(l, { title: "fresh" });
    db.prepare("UPDATE bugs SET revision = 5 WHERE ledger_id = ? AND seq = 1").run(l);
    const rows = (listBugs(db, { ledger_id: l }) as { bugs: { bug_id: string; revision: number }[] }).bugs;
    expect(rows.find((r) => r.bug_id === "B-001")?.revision).toBe(5);
    expect(rows.find((r) => r.bug_id === "B-002")?.revision).toBe(1);
  });
});

describe("compound read snapshots", () => {
  // This would pass if the callback never ran. didFire and the follow-up read
  // prove a second connection committed a row during the compound response.
  it("keeps ledger_detail on one database snapshot", () => {
    const l = makeLedger();
    add(l);
    const second = openDb(dbPath);
    const hook = afterLedgerRead(db, () => { addOn(second, l, { title: "concurrent" }); });
    const detail = (() => {
      try {
        return ledgerDetail(db, { ledger_id: l }) as { total_bugs: number };
      } finally {
        hook.restore();
        second.close();
      }
    })();
    expect(hook.didFire()).toBe(true);
    expect(detail.total_bugs).toBe(1);
    expect((ledgerDetail(db, { ledger_id: l }) as { total_bugs: number }).total_bugs).toBe(2);
  });

  // A count-only assertion could miss a mixed page. Require the pre-write total
  // and row together, then verify the committed row is visible afterward.
  it("keeps list_bugs totals, page rows, and locations on one database snapshot", () => {
    const l = makeLedger();
    add(l, { title: "original" });
    const second = openDb(dbPath);
    const hook = afterLedgerRead(db, () => { addOn(second, l, { title: "concurrent" }); });
    const page = (() => {
      try {
        return listBugs(db, { ledger_id: l }) as {
          total: number; returned: number; bugs: { bug_id: string; file: string }[];
        };
      } finally {
        hook.restore();
        second.close();
      }
    })();
    expect(hook.didFire()).toBe(true);
    expect(page).toMatchObject({ total: 1, returned: 1 });
    expect(page.bugs).toEqual([{
      bug_id: "B-001",
      revision: 1,
      title: "original",
      file: "src/app.ts",
      severity: "medium",
      confidence: "high",
      verdict: "pending",
      resolution: "open",
      self_verified: false,
      categories: ["logic_bug"],
      tags: [],
    }]);
    expect((listBugs(db, { ledger_id: l }) as { total: number }).total).toBe(2);
  });

  // This could pass if the concurrent bug were grouped elsewhere. Both writes
  // cite the same file, and the post-write call must increase that file's count.
  it("keeps hotspots on one database snapshot", () => {
    const l = makeLedger();
    add(l);
    const second = openDb(dbPath);
    const hook = afterLedgerRead(db, () => { addOn(second, l, { title: "concurrent" }); });
    const during = (() => {
      try {
        return hotspots(db, { ledger_id: l, group_by: "file" }) as { top: { file: string; bug_count: number }[] };
      } finally {
        hook.restore();
        second.close();
      }
    })();
    expect(hook.didFire()).toBe(true);
    expect(during.top).toEqual([{ file: "src/app.ts", bug_count: 1 }]);
    const after = hotspots(db, { ledger_id: l, group_by: "file" }) as { top: { file: string; bug_count: number }[] };
    expect(after.top).toEqual([{ file: "src/app.ts", bug_count: 2 }]);
  });
});

describe("find_duplicate_candidates", () => {
  function addAt(l: string, file: string, start: number, end: number, over: Record<string, unknown> = {}): string {
    return addBug(db, {
      ledger_id: l, location: { path: file, start_line: start, end_line: end }, ...BUG_FIELDS, ...over,
    } as Parameters<typeof addBug>[1]).bug_id as string;
  }

  it("clusters bugs that share at least one line in the same file", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    const b = addAt(l, "src/app.ts", 7, 10); // shares lines 7-8 with a
    addAt(l, "src/app.ts", 15, 18); // disjoint
    addAt(l, "src/a/one.ts", 5, 8); // other file, alone
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      total_clusters: number;
      clusters: { file: string; line_span: { start: number; end: number }; bugs: { bug_id: string }[] }[];
    };
    expect(res.total_clusters).toBe(1);
    expect(res.clusters[0].file).toBe("src/app.ts");
    expect(res.clusters[0].line_span).toEqual({ start: 5, end: 10 });
    expect(res.clusters[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
  });

  it("merges overlapping additional ranges before returning ranges for a bug", () => {
    const l = makeLedger();
    const sameBug = addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 5, end_line: 8 },
      additional_locations: [{ path: "src/app.ts", start_line: 5, end_line: 10 }],
      ...BUG_FIELDS,
    } as Parameters<typeof addBug>[1]).bug_id as string;
    const overlap = addAt(l, "src/app.ts", 6, 7);
    const res = findDuplicateCandidates(db, { ledger_id: l, include_additional: true }) as {
      clusters: { file: string; line_span: { start: number; end: number }; bugs: { bug_id: string; ranges: { start_line: number; end_line: number }[] }[] }[];
    };
    const match = (res.clusters.find((c) => c.file === "src/app.ts") as {
      file: string;
      line_span: { start: number; end: number };
      bugs: { bug_id: string; ranges: { start_line: number; end_line: number }[] }[];
    }) ?? null;
    expect(match).not.toBeNull();
    expect(match?.line_span).toEqual({ start: 5, end: 10 });
    const normalized = Object.fromEntries(match?.bugs.map((b) => [b.bug_id, b.ranges]) ?? []);
    expect(normalized[sameBug]).toEqual([{ start_line: 5, end_line: 10 }]);
    expect(normalized[overlap]).toEqual([{ start_line: 6, end_line: 7 }]);
  });

  it("orders clusters deterministically when duplicate counts and similarity tie", () => {
    const l = makeLedger();
    addAt(l, "src/a/one.ts", 1, 2, { title: "login page fails" });
    addAt(l, "src/a/one.ts", 2, 3, { title: "login page broken" });
    addAt(l, "src/app.ts", 1, 2, { title: "login page fails" });
    addAt(l, "src/app.ts", 2, 3, { title: "login page broken" });
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      clusters: { file: string; title_similarity: number }[];
    };
    expect(res.clusters.map((c) => c.file)).toEqual(["src/a/one.ts", "src/app.ts"]);
    expect(new Set(res.clusters.map((c) => c.title_similarity)).size).toBe(1);
  });

  it("uses the start-line tie-breaker when file and similarity tie", () => {
    const l = makeLedger();
    addAt(l, "src/app.ts", 5, 8, { title: "notification status filter is dropped" });
    addAt(l, "src/app.ts", 6, 9, { title: "notification status filter is dropped" });
    addAt(l, "src/app.ts", 15, 18, { title: "notification status filter is dropped" });
    addAt(l, "src/app.ts", 16, 19, { title: "notification status filter is dropped" });
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      clusters: { file: string; line_span: { start: number; end: number } }[];
    };
    expect(res.clusters).toHaveLength(2);
    expect(res.clusters[0].file).toBe("src/app.ts");
    expect(res.clusters[0].line_span.start).toBe(5);
    expect(res.clusters[1].line_span.start).toBe(15);
  });

  it("does not cluster ranges that touch but share no line", () => {
    const l = makeLedger();
    addAt(l, "src/app.ts", 5, 8);
    addAt(l, "src/app.ts", 9, 12); // adjacent, no shared line
    expect((findDuplicateCandidates(db, { ledger_id: l }) as { total_clusters: number }).total_clusters).toBe(0);
  });

  it("chains transitively overlapping bugs into one cluster", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    const b = addAt(l, "src/app.ts", 7, 11); // overlaps a
    const c = addAt(l, "src/app.ts", 10, 14); // overlaps b, not a
    const res = findDuplicateCandidates(db, { ledger_id: l }) as { clusters: { bugs: { bug_id: string }[] }[] };
    expect(res.clusters).toHaveLength(1);
    expect(res.clusters[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b, c].sort());
  });

  it("reports members_total alongside the (high-capped) bugs list", () => {
    const l = makeLedger();
    addAt(l, "src/app.ts", 5, 8);
    addAt(l, "src/app.ts", 6, 9);
    addAt(l, "src/app.ts", 7, 10);
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      clusters: { members_total: number; bugs: { bug_id: string }[] }[];
    };
    // Below the cap, members_total equals the returned member count.
    expect(res.clusters[0].members_total).toBe(3);
    expect(res.clusters[0].bugs).toHaveLength(3);
  });

  it("caps cluster members at the high sanity bound while members_total reports the true count", () => {
    const l = makeLedger();
    const N = DUPLICATE_CLUSTER_MEMBER_CAP + 1;
    // Raw-insert N bugs overlapping the same lines so they form one cluster, fast enough to
    // exercise the over-cap path (the public add helper per call would be needlessly slow).
    const insBug = db.prepare(
      "INSERT INTO bugs (ledger_id, seq, title, code_path, invariant, failure, evidence, reproduction, smallest_safe_fix, severity, confidence, categories, reporter_actor, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    const insLoc = db.prepare(
      "INSERT INTO bug_locations (ledger_id, bug_seq, idx, path, start_line, end_line, excerpt) VALUES (?,?,?,?,?,?,?)",
    );
    const repro = JSON.stringify({ steps: ["s"], observed: "o", expected: "x" });
    const cats = JSON.stringify(["logic_bug"]);
    db.transaction(() => {
      for (let i = 1; i <= N; i++) {
        insBug.run(l, i, "dup title", "c", "inv", "f", "e", repro, "fix", "medium", "high", cats, "finder", "2026-01-01T00:00:00Z");
        insLoc.run(l, i, 0, "src/app.ts", 5, 6, "x");
      }
    })();
    const res = findDuplicateCandidates(db, { ledger_id: l, top: 1 }) as {
      clusters: { members_total: number; bugs: { bug_id: string }[] }[];
    };
    expect(res.clusters[0].members_total).toBe(N);
    expect(res.clusters[0].bugs).toHaveLength(DUPLICATE_CLUSTER_MEMBER_CAP);
  });

  it("excludes refuted and already-duplicate bugs by default, includes refuted when actionable_only=false", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    const b = addAt(l, "src/app.ts", 6, 9);
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    // b is refuted: only one eligible bug on the overlap, no cluster.
    expect((findDuplicateCandidates(db, { ledger_id: l }) as { total_clusters: number }).total_clusters).toBe(0);
    // Including non-actionable brings b back and the pair clusters.
    const all = findDuplicateCandidates(db, { ledger_id: l, actionable_only: false }) as {
      clusters: { bugs: { bug_id: string }[] }[];
    };
    expect(all.clusters[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
  });

  it("matches secondary locations only when include_additional is set", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    // b's primary is elsewhere; its additional location overlaps a.
    const b = addBug(db, {
      ledger_id: l,
      location: { path: "src/a/one.ts", start_line: 1, end_line: 2 },
      additional_locations: [{ path: "src/app.ts", start_line: 6, end_line: 9 }],
      ...BUG_FIELDS,
    } as Parameters<typeof addBug>[1]).bug_id as string;
    expect((findDuplicateCandidates(db, { ledger_id: l }) as { total_clusters: number }).total_clusters).toBe(0);
    const withAdd = findDuplicateCandidates(db, { ledger_id: l, include_additional: true }) as {
      clusters: { file: string; bugs: { bug_id: string }[] }[];
    };
    const onAppTs = withAdd.clusters.find((c) => c.file === "src/app.ts");
    expect(onAppTs?.bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
  });

  it("returns no clusters when nothing overlaps", () => {
    const l = makeLedger();
    addAt(l, "src/app.ts", 1, 2);
    addAt(l, "src/app.ts", 10, 12);
    addAt(l, "src/a/one.ts", 1, 2);
    const res = findDuplicateCandidates(db, { ledger_id: l }) as { total_clusters: number; returned: number; clusters: unknown[] };
    expect(res).toMatchObject({ total_clusters: 0, returned: 0, clusters: [] });
  });

  it("clusters ranges that share exactly one boundary line", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    const b = addAt(l, "src/app.ts", 8, 11); // shares only line 8
    const res = findDuplicateCandidates(db, { ledger_id: l }) as { clusters: { bugs: { bug_id: string }[] }[] };
    expect(res.clusters).toHaveLength(1);
    expect(res.clusters[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
  });

  it("excludes a bug already marked duplicate_of", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    const b = addAt(l, "src/app.ts", 6, 9);
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", ...duplicateEditArgs(db, l, b, a) });
    // Only a remains eligible on the overlap, so no candidate pair.
    expect((findDuplicateCandidates(db, { ledger_id: l }) as { total_clusters: number }).total_clusters).toBe(0);
  });

  it("excludes resolved bugs by default and includes them with actionable_only=false", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8);
    const b = addAt(l, "src/app.ts", 6, 9);
    closeBug(db, { ledger_id: l, bug_id: b, resolution: "fixed", actor_id: "f" });
    expect((findDuplicateCandidates(db, { ledger_id: l }) as { total_clusters: number }).total_clusters).toBe(0);
    const all = findDuplicateCandidates(db, { ledger_id: l, actionable_only: false }) as { clusters: { bugs: { bug_id: string }[] }[] };
    expect(all.clusters[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
  });

  it("orders clusters by size and caps at top while counting all", () => {
    const l = makeLedger();
    addAt(l, "src/app.ts", 5, 7);
    addAt(l, "src/app.ts", 6, 8);
    addAt(l, "src/app.ts", 7, 9); // a 3-bug cluster on app.ts
    addAt(l, "src/a/one.ts", 3, 5);
    addAt(l, "src/a/one.ts", 4, 6); // a 2-bug cluster on a/one.ts
    const res = findDuplicateCandidates(db, { ledger_id: l, top: 1 }) as {
      total_clusters: number; returned: number; clusters: { file: string; bugs: unknown[] }[];
    };
    expect(res.total_clusters).toBe(2);
    expect(res.returned).toBe(1);
    expect(res.clusters[0].file).toBe("src/app.ts");
    expect(res.clusters[0].bugs).toHaveLength(3);
  });

  it("scores title_similarity high for restated titles on an overlapping range", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8, { title: "currency amount stored in dollars not cents" });
    const b = addAt(l, "src/app.ts", 6, 9, { title: "currency amount stored in dollars instead of cents" });
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      clusters: { title_similarity: number; bugs: { bug_id: string }[] }[];
    };
    expect(res.clusters).toHaveLength(1);
    expect(res.clusters[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
    expect(res.clusters[0].title_similarity).toBeGreaterThanOrEqual(0.6);
  });

  it("ranks a title-alike cluster above a same-size cluster that only shares a line", () => {
    const l = makeLedger();
    // Genuine restatement: near-identical titles -> similarity ~1.
    addAt(l, "src/a/one.ts", 5, 8, { title: "notification status filter silently dropped" });
    addAt(l, "src/a/one.ts", 6, 9, { title: "notification status filter is silently dropped" });
    // Coincidental co-location: same cluster size, unrelated titles -> similarity ~0.
    addAt(l, "src/app.ts", 5, 8, { title: "board forum populate virtual is removed" });
    addAt(l, "src/app.ts", 6, 9, { title: "superadmin bypass tombstone resolves to null" });
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      clusters: { file: string; title_similarity: number }[];
    };
    expect(res.clusters).toHaveLength(2);
    expect(res.clusters[0].file).toBe("src/a/one.ts");
    expect(res.clusters[0].title_similarity).toBeGreaterThan(res.clusters[1].title_similarity);
  });

  it("does not cluster a single bug with two of its own overlapping locations", () => {
    const l = makeLedger();
    addBug(db, {
      ledger_id: l,
      location: { path: "src/app.ts", start_line: 5, end_line: 8 },
      additional_locations: [{ path: "src/app.ts", start_line: 6, end_line: 9 }],
      ...BUG_FIELDS,
    } as Parameters<typeof addBug>[1]);
    expect((findDuplicateCandidates(db, { ledger_id: l, include_additional: true }) as { total_clusters: number }).total_clusters).toBe(0);
  });

  it("carries each bug's range, verdict, and resolution into the cluster", () => {
    const l = makeLedger();
    const a = addAt(l, "src/app.ts", 5, 8, { title: "primary defect" });
    addAt(l, "src/app.ts", 6, 9);
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "v", verdict: "partial", verdict_rationale: "r", counter_evidence: "c" });
    const res = findDuplicateCandidates(db, { ledger_id: l }) as {
      clusters: { line_span: { start: number; end: number }; bugs: { bug_id: string; title: string; ranges: { start_line: number; end_line: number }[]; verdict: string; resolution: string }[] }[];
    };
    expect(res.clusters[0].line_span).toEqual({ start: 5, end: 9 });
    const entryA = res.clusters[0].bugs.find((x) => x.bug_id === a);
    expect(entryA).toMatchObject({ title: "primary defect", ranges: [{ start_line: 5, end_line: 8 }], verdict: "partial", resolution: "open" });
  });

  it("reports a bug's disjoint intervals as separate ranges, never a gap-spanning span", () => {
    const l = makeLedger();
    // Bug A has two disjoint locations in the same file; bug B bridges them into one run.
    const a = add(l, {
      title: "split bug",
      location: { path: "src/app.ts", start_line: 1, end_line: 2 },
      additional_locations: [{ path: "src/app.ts", start_line: 10, end_line: 11 }],
    }).bug_id as string;
    add(l, { title: "bridge", location: { path: "src/app.ts", start_line: 2, end_line: 10 } });
    const res = findDuplicateCandidates(db, { ledger_id: l, include_additional: true }) as {
      clusters: { bugs: { bug_id: string; ranges: { start_line: number; end_line: number }[] }[] }[];
    };
    const entryA = res.clusters[0].bugs.find((x) => x.bug_id === a);
    // The two intervals stay separate; the old builder collapsed them to [1,11], a span over lines 3-9 the bug never anchored.
    expect(entryA?.ranges).toEqual([{ start_line: 1, end_line: 2 }, { start_line: 10, end_line: 11 }]);
  });

  it("rejects an unknown ledger", () => {
    expect(() => findDuplicateCandidates(db, { ledger_id: "L-does-not-exist" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_NOT_FOUND",
        field: "ledger_id",
        retry: "after_refresh",
        extra: { suggested_tools: ["create_ledger", "find_ledgers"] },
      }));
  });
});

describe("find_similar_bugs", () => {
  it("pairs bugs with similar titles regardless of file or line", () => {
    const l = makeLedger();
    // Same defect, two finders, different files and lines: line-overlap dedup misses these.
    const a = add(l, { title: "session expired returns http 200 instead of 401" }, "src/a/one.ts").bug_id as string;
    const b = add(l, { title: "session expired returns http 200 not 401" }, "src/a/two.ts").bug_id as string;
    add(l, { title: "currency stored in dollars not cents" }, "src/b/three.ts"); // unrelated
    const res = findSimilarBugs(db, { ledger_id: l }) as {
      total_pairs: number;
      pairs: { title_similarity: number; bugs: { bug_id: string; file: string | null }[] }[];
    };
    expect(res.total_pairs).toBe(1);
    expect(res.pairs[0].bugs.map((x) => x.bug_id).sort()).toEqual([a, b].sort());
    expect(res.pairs[0].title_similarity).toBeGreaterThanOrEqual(0.6);
    expect(res.pairs[0].bugs[0].file).toBe("src/a/one.ts");
  });

  it("does not pair dissimilar titles", () => {
    const l = makeLedger();
    add(l, { title: "null pointer dereference in parser" });
    add(l, { title: "missing authorization check on delete" });
    expect((findSimilarBugs(db, { ledger_id: l }) as { total_pairs: number }).total_pairs).toBe(0);
  });

  it("respects min_title_similarity", () => {
    const l = makeLedger();
    add(l, { title: "null deref in parser" }, "src/a/one.ts"); // tokens {null, deref, parser}
    add(l, { title: "null deref in writer" }, "src/a/two.ts"); // {null, deref, writer}, Jaccard 0.5
    expect((findSimilarBugs(db, { ledger_id: l, min_title_similarity: 0.5 }) as { total_pairs: number }).total_pairs).toBe(1);
    expect((findSimilarBugs(db, { ledger_id: l, min_title_similarity: 0.6 }) as { total_pairs: number }).total_pairs).toBe(0);
  });

  it("excludes refuted bugs by default and includes them with actionable_only=false", () => {
    const l = makeLedger();
    add(l, { title: "session expired returns 200 not 401" }, "src/a/one.ts");
    const b = add(l, { title: "session expired returns 200 not 401 again" }, "src/a/two.ts").bug_id as string;
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    expect((findSimilarBugs(db, { ledger_id: l }) as { total_pairs: number }).total_pairs).toBe(0);
    expect((findSimilarBugs(db, { ledger_id: l, actionable_only: false }) as { total_pairs: number }).total_pairs).toBe(1);
  });

  it("ranks by the exact score, not the rounded score, for near-tied pairs", () => {
    const l = makeLedger();
    // Pair (B-001,B-002): Jaccard exactly 0.5.
    add(l, { title: "alpha bravo charlie" }, "src/a/one.ts");
    add(l, { title: "alpha bravo delta" }, "src/a/two.ts");
    // Pair (B-003,B-004): Jaccard 100/199 = 0.50251, strictly stronger, but rounds to 0.50.
    const shared = Array.from({ length: 100 }, (_, i) => `s${String(i).padStart(3, "0")}`);
    const t3 = shared.concat(Array.from({ length: 50 }, (_, i) => `u3${String(i).padStart(3, "0")}`)).join(" ");
    const t4 = shared.concat(Array.from({ length: 49 }, (_, i) => `u4${String(i).padStart(3, "0")}`)).join(" ");
    add(l, { title: t3 }, "src/b/three.ts");
    add(l, { title: t4 }, "src/app.ts");
    // top=1 must keep the strictly-stronger pair, even though both display as 0.5.
    const res = findSimilarBugs(db, { ledger_id: l, min_title_similarity: 0.5, top: 1 }) as {
      pairs: { bugs: { bug_id: string }[] }[];
    };
    expect(res.pairs[0].bugs.map((b) => b.bug_id).sort()).toEqual(["B-003", "B-004"]);
  });

  it("pairs identical non-ASCII (Japanese) titles", () => {
    const l = makeLedger();
    add(l, { title: "ヌルポインタ参照のバグ" }, "src/a/one.ts");
    add(l, { title: "ヌルポインタ参照のバグ" }, "src/a/two.ts");
    expect((findSimilarBugs(db, { ledger_id: l, min_title_similarity: 0.5 }) as { total_pairs: number }).total_pairs).toBe(1);
  });

  it("bounds the working set at a low threshold and still reports the true total", () => {
    const l = makeLedger();
    for (let i = 0; i < 5; i++) add(l, { title: "identical defect title across reports" });
    // 5 identical-title bugs => C(5,2) = 10 qualifying pairs; top caps the output and
    // the internal trim keeps the working set at O(top) even at threshold 0.
    const res = findSimilarBugs(db, { ledger_id: l, min_title_similarity: 0, top: 2 }) as {
      total_pairs: number; returned: number; pairs: { title_similarity: number }[];
    };
    expect(res.total_pairs).toBe(10);
    expect(res.returned).toBe(2);
    expect(res.pairs).toHaveLength(2);
    for (const pair of res.pairs) {
      expect(pair.title_similarity).toBe(1);
    }
  });
});

describe("create_ledger root validation", () => {
  it("rejects a nonexistent path or a regular file as the project root", () => {
    expect(() => createLedger(db, { project_key: "test_project", repo_path: join(project, "does-not-exist"), name: "x" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_PROJECT_PATH",
        field: "repo_path",
      }));
    expect(() => createLedger(db, { project_key: "test_project", repo_path: join(project, "src/app.ts"), name: "y" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_PROJECT_PATH",
        field: "repo_path",
      }));
  });
});

describe("list_bugs actionable filter surfacing", () => {
  it("echoes the default actionable_only=true and counts only the filtered set", () => {
    const l = makeLedger();
    add(l);
    const refuted = add(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: refuted, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    const filtered = listBugs(db, { ledger_id: l }) as unknown as { total: number; actionable_only: boolean };
    expect(filtered.actionable_only).toBe(true);
    expect(filtered.total).toBe(1);
    const all = listBugs(db, { ledger_id: l, actionable_only: false }) as unknown as { total: number; actionable_only: boolean };
    expect(all.actionable_only).toBe(false);
    expect(all.total).toBe(2);
  });

  it("echoes false when a contradictory filter disables the default", () => {
    const l = makeLedger();
    const refuted = add(l).bug_id as string;
    editBug(db, { ledger_id: l, bug_id: refuted, actor_id: "v", verdict: "refuted", verdict_rationale: "r", counter_evidence: "c" });
    const res = listBugs(db, { ledger_id: l, verdict: "refuted" }) as unknown as { total: number; actionable_only: boolean };
    expect(res.actionable_only).toBe(false);
    expect(res.total).toBe(1);
  });
});

describe("ledger_summary self-verified count", () => {
  it("counts only verdicts recorded by the reporting actor", () => {
    const l = makeLedger();
    const a = add(l).bug_id as string;
    const b = add(l).bug_id as string;
    const c = add(l).bug_id as string; // stays pending
    editBug(db, { ledger_id: l, bug_id: a, actor_id: "finder", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    editBug(db, { ledger_id: l, bug_id: b, actor_id: "independent", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    void c;
    const detail = ledgerDetail(db, { ledger_id: l }) as unknown as { self_verified_count: number };
    expect(detail.self_verified_count).toBe(1);
  });
});
