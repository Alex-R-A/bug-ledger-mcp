import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import {
  addListItem, createLedger, createList, getListTree, listItems, listLists, MAX_LIST_DEPTH, setListItemsDone,
} from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string, project: string, database: string, db: Db, ledgerId: string;
const at = "2026-01-01T00:00:00.000Z";
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-cyclic-task-counts-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.ts"), "fixture\n");
  database = join(work, "current.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "cycle-fixture", repo_path: project, name: "temporary fixture" }).ledger_id;
});
afterEach(() => { if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); });

function insertList(target: Db, ledger: string, id: string, parent: string | null) {
  target.prepare("INSERT INTO lists (id,ledger_id,name,created_by,parent_item_id,created_at) VALUES (?,?,?,'fixture',?,?)")
    .run(id, ledger, id, parent, at);
}
function insertLink(target: Db, id: string, owner: string, child: string) {
  target.prepare("INSERT INTO list_items (id,list_id,kind,content,position,created_by,created_at,child_list_id) VALUES (?,?,'list',?,1000,'fixture',?,?)")
    .run(id, owner, id, at, child);
}
function insertCycle(target: Db, ledger: string, self: boolean) {
  const root = `${ledger}/legacy/root`, child = self ? root : `${ledger}/child`, forward = `${ledger}/forward`, back = `${ledger}/back`;
  insertList(target, ledger, root, self ? forward : back);
  if (!self) insertList(target, ledger, child, forward);
  insertLink(target, forward, root, child);
  if (!self) insertLink(target, back, child, root);
  expect(target.pragma("foreign_key_check")).toEqual([]);
  expect(target.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
  return { root, item: forward };
}
function rows(target: Db) {
  return { lists: target.prepare("SELECT * FROM lists ORDER BY id").all(), items: target.prepare("SELECT * FROM list_items ORDER BY id").all() };
}

// A regressed recursive query must fail within this child timeout rather than
// blocking the test runner's synchronous SQLite connection indefinitely.
function childRead(path: string, name: string, args: Record<string, unknown>) {
  const program = `
    import { openDb } from ${JSON.stringify(pathToFileURL(resolve("dist/db.js")).href)};
    import * as ops from ${JSON.stringify(pathToFileURL(resolve("dist/ops.js")).href)};
    const db = openDb(process.env.LEDGER_DB, { initialize: false });
    try { console.log(JSON.stringify({ result: ops[process.argv[1]](db, JSON.parse(process.argv[2])) })); }
    catch (error) { console.log(JSON.stringify({ error: { code: error.code, field: error.field, extra: error.extra } })); }
    finally { db.close(); }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", program, name, JSON.stringify(args)], {
    env: { ...process.env, HOME: work, LEDGER_DB: path }, encoding: "utf8", timeout: 5000,
  });
  expect(result.error, `child failed: ${result.stderr}`).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
function calls(ledger: string, root: string, item: string) {
  return [
    ["listItems", { list_id: root }], ["listLists", { ledger_id: ledger }],
    ["getListTree", { ledger_id: ledger, root_list_id: root }], ["getListItem", { item_id: item }],
  ] as const;
}

describe("bounded cyclic task-count reads", () => {
  it.each([false, true])("returns LIST_CYCLE on all read surfaces for a self-cycle=%s with no task leaves", self => {
    const { root, item } = insertCycle(db, ledgerId, self), before = rows(db);
    for (const [name, args] of calls(ledgerId, root, item)) {
      expect(childRead(database, name, args)).toMatchObject({ error: { code: "LIST_CYCLE" } });
    }
    expect(rows(db)).toEqual(before);
  }, 25000);

  it("preserves a cyclic legacy graph through copy upgrade and reports its cycle without modifying it", async () => {
    const source = join(work, "source13.db"), destination = join(work, "upgraded.db"), legacy = new Database(source);
    let graph: { root: string; item: string };
    try {
      legacy.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      legacy.pragma("foreign_keys = ON");
      legacy.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES ('L-legacy','legacy',?,'legacy',?)").run(project, at);
      graph = insertCycle(legacy, "L-legacy", false);
    } finally { legacy.close(); }
    expect(await copyUpgradeDb({ source, destination, writers_paused: true })).toMatchObject({ source_version: 13, schema_version: SCHEMA_VERSION });
    const upgraded = openDb(destination, { initialize: false });
    try {
      const before = rows(upgraded);
      for (const [name, args] of calls("L-legacy", graph!.root, graph!.item)) {
        expect(childRead(destination, name, args)).toMatchObject({ error: { code: "LIST_CYCLE" } });
      }
      expect(rows(upgraded)).toEqual(before);
    } finally { upgraded.close(); }
  }, 25000);

  it("does not visit an unrelated ledger's cycle", () => {
    const root = createList(db, { ledger_id: ledgerId, name: "healthy root", actor_id: "fixture" }).list_id;
    const nested = addListItem(db, { list_id: root, kind: "list", content: "healthy child", actor_id: "fixture" });
    addListItem(db, { list_id: nested.child_list_id!, content: "healthy task", actor_id: "fixture" });
    const other = createLedger(db, { project_key: "cycle-fixture", repo_path: project, name: "unrelated" }).ledger_id;
    insertCycle(db, other, false);
    const before = rows(db);
    for (const [name, args] of calls(ledgerId, root, nested.item_id)) expect(childRead(database, name, args)).not.toHaveProperty("error");
    expect(rows(db)).toEqual(before);
  }, 25000);
});

describe("acyclic recursive counts", () => {
  it("keeps exact leaf counts at multiple depths and across completion states", () => {
    const root = createList(db, { ledger_id: ledgerId, name: "root", actor_id: "fixture" }).list_id;
    addListItem(db, { list_id: root, content: "root task", actor_id: "fixture" });
    const child = addListItem(db, { list_id: root, kind: "list", content: "child", actor_id: "fixture" }).child_list_id!;
    const completed = addListItem(db, { list_id: child, content: "done task", actor_id: "fixture" }).item_id;
    setListItemsDone(db, { item_ids: [completed], actor_id: "fixture" });
    const deep = addListItem(db, { list_id: child, kind: "list", content: "deep", actor_id: "fixture" }).child_list_id!;
    addListItem(db, { list_id: deep, content: "deep task", actor_id: "fixture" });
    const expected = { total: 3, done: 1, remaining: 2 };
    expect(listItems(db, { list_id: root }).counts).toEqual(expected);
    expect(listLists(db, { ledger_id: ledgerId }).lists.find(row => row.list_id === root)?.counts).toEqual(expected);
    expect(getListTree(db, { ledger_id: ledgerId, root_list_id: root }).entries[0]).toMatchObject({ list: { counts: expected } });
    expect(listItems(db, { list_id: deep }).counts).toEqual({ total: 1, done: 0, remaining: 1 });
  });

  it("does not mistake delimiter-bearing legacy IDs or their suffixes for cycles", () => {
    insertList(db, ledgerId, "legacy/root", null); insertList(db, ledgerId, "root", "link/root");
    insertLink(db, "link/root", "legacy/root", "root");
    db.prepare("INSERT INTO list_items (id,list_id,kind,content,position,status,created_by,created_at) VALUES ('leaf','root','task','task',1000,'pending','fixture',?)").run(at);
    expect(listItems(db, { list_id: "legacy/root" }).counts).toEqual({ total: 1, done: 0, remaining: 1 });
    expect(listLists(db, { ledger_id: ledgerId }).lists.map(row => row.counts)).toEqual([
      { total: 1, done: 0, remaining: 1 }, { total: 1, done: 0, remaining: 1 },
    ]);
  });

  it("counts task leaves at the supported maximum depth without changing the depth boundary", () => {
    const root = createList(db, { ledger_id: ledgerId, name: "root", actor_id: "fixture" }).list_id;
    let deepest = root;
    for (let depth = 1; depth < MAX_LIST_DEPTH; depth++) {
      deepest = addListItem(db, { list_id: deepest, kind: "list", content: `depth ${depth}`, actor_id: "fixture" }).child_list_id!;
    }
    addListItem(db, { list_id: deepest, content: "last supported task", actor_id: "fixture" });
    expect(listItems(db, { list_id: root }).counts).toEqual({ total: 1, done: 0, remaining: 1 });
    expect(listLists(db, { ledger_id: ledgerId }).lists).toHaveLength(MAX_LIST_DEPTH);
    expect(() => addListItem(db, { list_id: deepest, kind: "list", content: "too deep", actor_id: "fixture" }))
      .toThrowError(expect.objectContaining({ code: "LIST_DEPTH_EXCEEDED" }));
  });
});
