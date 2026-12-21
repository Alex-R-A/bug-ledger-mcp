import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { findDuplicateCandidates, getListTree } from "../src/ops.js";

let directory: string, db: Db;
const ledger = "L-efficiency", root = "L-root", at = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-remaining-efficiency-"));
  db = openDb(join(directory, "fixture.db"));
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
    .run(ledger, "efficiency", directory, "fixture", at);
});
afterEach(() => { vi.restoreAllMocks(); if (db?.open) db.close(); rmSync(directory, { recursive: true, force: true }); });

function list(id = root, parent: string | null = null) {
  db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at,parent_item_id) VALUES(?,?,?,?,?,?)")
    .run(id, ledger, id, "fixture", at, parent);
}
function task(id: string, owner = root, position = 1000, content = "task", data = "null") {
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,data_json,position,status,created_by,created_at)
    VALUES(?,?,'task',?,?,?,'pending','fixture',?)`).run(id, owner, content, data, position, at);
}
function wide(count: number, payloadSize = 0) {
  list();
  const content = "x".repeat(payloadSize) || "task", data = JSON.stringify({ payload: "y".repeat(Math.max(0, payloadSize - 14)) });
  db.transaction(() => {
    for (let index = 0; index < count; index++) task(`I-${String(index).padStart(4, "0")}`, root, index + 1, content, data);
  })();
}

function traceTree(onRow?: (row: Record<string, unknown>) => void) {
  const stats = { rows: 0, active: 0, units: 0 }, original = db.prepare;
  const account = (row: Record<string, unknown>) => {
    stats.rows++;
    for (const field of ["content", "data_json"]) if (typeof row[field] === "string") stats.units += row[field].length;
    onRow?.(row);
  };
  db.prepare = ((sql: string) => {
    const statement = Reflect.apply(original, db, [sql]) as ReturnType<Db["prepare"]>;
    if (!/FROM list_items i WHERE i\.list_id=\? ORDER BY i\.position,i\.id LIMIT \?/.test(sql)) return statement;
    const all = statement.all, iterate = statement.iterate;
    statement.all = ((...params: unknown[]) => {
      const rows = Reflect.apply(all, statement, params) as Record<string, unknown>[];
      rows.forEach(account);
      return rows;
    }) as typeof statement.all;
    statement.iterate = ((...params: unknown[]) => {
      const rows = Reflect.apply(iterate, statement, params) as IterableIterator<Record<string, unknown>>;
      return (function* () {
        stats.active++;
        try { for (const row of rows) { account(row); yield row; } }
        finally { stats.active--; }
      })();
    }) as typeof statement.iterate;
    return statement;
  }) as Db["prepare"];
  return { stats, restore: () => { db.prepare = original; } };
}

function listEntry(id: string, depth: number, total: number, parent: string | null = null, parentList: string | null = null) {
  return { entry_kind: "list", depth, list: { list_id: id, name: id, data: null, assigned_to: null,
    parent_item_id: parent, created_by: "fixture", created_at: at, revision: 1, parent_list_id: parentList,
    counts: { total, done: 0, remaining: total } } };
}
function itemEntry(id: string, owner: string, depth: number, child: string | null = null) {
  return { entry_kind: "item", depth, item: { item_id: id, list_id: owner, kind: child === null ? "task" : "list",
    content: child === null ? "task" : "branch", tags: [], data: null, status: child === null ? "pending" : null,
    resolution: null, assigned_to: null, created_by: "fixture", created_at: at, completed_by: null,
    completed_at: null, child_list_id: child, done: child === null ? false : null,
    child_counts: child === null ? null : { total: 1, done: 0, remaining: 1 } } };
}

describe("tree reads stop hydrating at the actual response boundary", () => {
  it("hydrates only the first omitted row in a wide tree with large valid payloads", () => {
    wide(500, 40000);
    const tracked = traceTree();
    const result = getListTree(db, { ledger_id: ledger, root_list_id: root, max_chars: 1000 });
    tracked.restore();
    const entry = listEntry(root, 0, 500);
    expect(result).toEqual({ ledger_id: ledger, root_list_id: root, max_chars: 1000, entry_limit: 500,
      serialized_entry_chars: JSON.stringify(entry).length, returned: 1, truncated: true, truncated_reason: "max_chars",
      truncated_at: { entry_kind: "item", subject_id: "I-0000", list_id: root, depth: 1 }, entries: [entry] });
    expect(tracked.stats).toEqual({ rows: 1, active: 0, units: 80000 });
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE lists SET name='after read' WHERE id=?").run(root).changes).toBe(1);
  });

  it("preserves depth-first nested traversal and closes both iterators at an omitted child", () => {
    list(); list("L-child", "I-branch");
    task("I-first", root, 1000);
    db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,created_by,created_at,child_list_id)
      VALUES('I-branch',?,'list','branch',2000,'fixture',?,'L-child')`).run(root, at);
    task("I-tail", root, 3000); task("I-leaf", "L-child");
    const expected = [listEntry(root, 0, 3), itemEntry("I-first", root, 1), itemEntry("I-branch", root, 1, "L-child"),
      listEntry("L-child", 2, 1, "I-branch", root), itemEntry("I-leaf", "L-child", 3), itemEntry("I-tail", root, 1)];
    const budget = expected.slice(0, 4).reduce((size, entry) => size + JSON.stringify(entry).length, 0);
    const tracked = traceTree(), result = getListTree(db, { ledger_id: ledger, root_list_id: root, max_chars: budget });
    tracked.restore();
    expect(result.entries).toEqual(expected.slice(0, 4));
    expect(result).toMatchObject({ returned: 4, serialized_entry_chars: budget, truncated: true, truncated_reason: "max_chars",
      truncated_at: { entry_kind: "item", subject_id: "I-leaf", list_id: "L-child", depth: 3 } });
    expect(tracked.stats.rows).toBe(3); expect(tracked.stats.active).toBe(0);
    expect(getListTree(db, { ledger_id: ledger, root_list_id: root, max_chars: 100000 }).entries).toEqual(expected);
  });

  it("preserves the hard entry cap and first-root exception", () => {
    wide(505);
    const tracked = traceTree(), result = getListTree(db, { ledger_id: ledger, root_list_id: root, max_chars: 1000000 });
    tracked.restore();
    expect(result).toMatchObject({ returned: 500, truncated: true, truncated_reason: "entry_limit",
      truncated_at: { entry_kind: "item", subject_id: "I-0499", list_id: root, depth: 1 } });
    expect(tracked.stats.rows).toBe(500); expect(tracked.stats.active).toBe(0);
    expect(result.entries.at(-1)).toMatchObject({ item: { item_id: "I-0498" } });
    const tiny = getListTree(db, { ledger_id: ledger, root_list_id: root, max_chars: 1 });
    expect(tiny.entries).toEqual([listEntry(root, 0, 505)]);
    expect(tiny.serialized_entry_chars).toBeGreaterThan(1);
    expect(tiny.truncated_at).toEqual({ entry_kind: "item", subject_id: "I-0000", list_id: root, depth: 1 });
  });

  it("closes the item iterator and snapshot when a selected payload throws", () => {
    wide(12); db.prepare("UPDATE list_items SET data_json='broken' WHERE id='I-0000'").run();
    const tracked = traceTree();
    expect(() => getListTree(db, { ledger_id: ledger, root_list_id: root }))
      .toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "data" }));
    tracked.restore();
    expect(tracked.stats.rows).toBe(1); expect(tracked.stats.active).toBe(0); expect(db.inTransaction).toBe(false);
    db.prepare("UPDATE list_items SET data_json='null' WHERE id='I-0000'").run();
    expect(getListTree(db, { ledger_id: ledger, root_list_id: root }).returned).toBe(13);
  });

  it("retains a single snapshot while streaming parent and child rows", () => {
    wide(3);
    const writer = openDb(join(directory, "fixture.db"));
    try {
      let changed = false;
      const tracked = traceTree(() => {
        if (!changed) { changed = true; writer.prepare("UPDATE list_items SET content='external' WHERE id='I-0002'").run(); }
      });
      const result = getListTree(db, { ledger_id: ledger, root_list_id: root }); tracked.restore();
      expect(changed).toBe(true);
      expect(result.entries.at(-1)).toMatchObject({ item: { item_id: "I-0002", content: "task" } });
      expect(tracked.stats.active).toBe(0);
      expect(db.prepare("SELECT content FROM list_items WHERE id='I-0002'").get()).toEqual({ content: "external" });
    } finally { writer.close(); }
  });
});

interface ClusterFixture { size: number; shared: 1 | 2; file: string; first: number; titles: string[] }
function clusters(specs: { size: number; shared: 1 | 2 }[]) {
  const fixtures: ClusterFixture[] = [];
  const insert = db.prepare(`INSERT INTO bugs(ledger_id,seq,uid,title,code_path,invariant,failure,evidence,reproduction,
    smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES(?,?,?,?,'path','invariant','failure','proof','{}','fix','low','high','[]','fixture',?)`);
  const location = db.prepare(`INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,truncated,content_hash)
    VALUES(?,?,0,?,1,1,'fixture',0,'hash')`);
  let sequence = 0;
  db.transaction(() => specs.forEach((spec, group) => {
    const file = `cluster-${String(group).padStart(3, "0")}.ts`, titles: string[] = [], first = sequence + 1;
    for (let member = 0; member < spec.size; member++) {
      const title = spec.shared === 2 ? `fixturetoken anchor${group} distinct${group}member${member}`
        : `fixturetoken distinct${group}member${member} unique${group}member${member}`;
      titles.push(title); sequence++;
      insert.run(ledger, sequence, `uid-${sequence}`, title, at); location.run(ledger, sequence, file);
    }
    fixtures.push({ ...spec, file, first, titles });
  }))();
  return fixtures;
}
function expectedClusters(fixtures: ClusterFixture[], top: number) {
  const eligible = fixtures.filter(fixture => fixture.size >= 2);
  const ranked = [...eligible].sort((a, b) => b.size - a.size || b.shared - a.shared || (a.file < b.file ? -1 : 1));
  return { total_clusters: eligible.length, returned: Math.min(top, ranked.length), clusters: ranked.slice(0, top).map(fixture => ({
    file: fixture.file, line_span: { start: 1, end: 1 }, title_similarity: fixture.shared === 2 ? 0.5 : 0.2,
    members_total: fixture.size, bugs: fixture.titles.map((title, index) => ({ bug_id: `B-${String(fixture.first + index).padStart(3, "0")}`,
      revision: 1, title, ranges: [{ start_line: 1, end_line: 1 }], verdict: "pending", resolution: "open" })),
  })) };
}

describe("duplicate cluster scoring respects the member-count cutoff", () => {
  it.each([1, 2, 3, 20])("scores every cutoff tie and no impossible lower-size candidate for top=%i", top => {
    const fixtures = clusters([{ size: 6, shared: 1 }, { size: 4, shared: 1 }, { size: 4, shared: 2 }, { size: 3, shared: 2 }]);
    const lower = String.prototype.toLowerCase; let tokenizations = 0;
    const spy = vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string) {
      if (String(this).startsWith("fixturetoken ")) tokenizations++;
      return Reflect.apply(lower, this, []);
    });
    const result = findDuplicateCandidates(db, { ledger_id: ledger, top }); spy.mockRestore();
    expect(result).toEqual(expectedClusters(fixtures, top));
    expect(tokenizations).toBe(top === 1 ? 6 : top <= 3 ? 14 : 17);
  });

  it("scores all equal-size clusters because title similarity can decide the winner", () => {
    const fixtures = clusters([{ size: 4, shared: 1 }, { size: 4, shared: 2 }, { size: 4, shared: 2 }]);
    const lower = String.prototype.toLowerCase; let tokenizations = 0;
    const spy = vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string) {
      if (String(this).startsWith("fixturetoken ")) tokenizations++;
      return Reflect.apply(lower, this, []);
    });
    const result = findDuplicateCandidates(db, { ledger_id: ledger, top: 1 }); spy.mockRestore();
    expect(result).toEqual(expectedClusters(fixtures, 1)); expect(tokenizations).toBe(12);
  });

  it("does not score empty or singleton-only candidate sets", () => {
    expect(findDuplicateCandidates(db, { ledger_id: ledger, top: 1 })).toEqual({ total_clusters: 0, returned: 0, clusters: [] });
    clusters([{ size: 1, shared: 1 }, { size: 1, shared: 2 }]);
    expect(findDuplicateCandidates(db, { ledger_id: ledger, top: 1 })).toEqual({ total_clusters: 0, returned: 0, clusters: [] });
  });
});
