import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import { addListItem, assignLists, createLedger, createList, getListItem, listItems, listWorkHistory, moveListItem, removeList } from "../src/ops.js";

let work: string, database: string, db: Db, second: Db, client: Client | undefined;
let ledgerId: string, source: string, firstTarget: string, secondTarget: string, task: string;
type Move = Parameters<typeof moveListItem>[1];
type Result = Awaited<ReturnType<Client["callTool"]>>;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-list-move-concurrency-")));
  const project = join(work, "project"); mkdirSync(project);
  database = join(work, "ledger.db"); db = openDb(database); second = openDb(database);
  ledgerId = createLedger(db, { project_key: "list-move", repo_path: project, name: "move fixture" }).ledger_id;
  [source, firstTarget, secondTarget] = ["source", "first target", "second target"].map(name =>
    createList(db, { ledger_id: ledgerId, name, actor_id: "fixture" }).list_id);
  task = addListItem(db, { list_id: source, content: "task", actor_id: "fixture" }).item_id;
});

afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    if (second?.open) second.close();
    if (db?.open) db.close();
    rmSync(work, { recursive: true, force: true });
  }
});

function observed(connection: Db, item_id = task, target_list_id = firstTarget): Move {
  const current = getListItem(connection, { item_id });
  const target = listItems(connection, { list_id: target_list_id });
  return { item_id, source_list_id: current.item.list_id, target_list_id,
    expected_source_revision: current.list_revision, expected_target_revision: target.list.revision, actor_id: "fixture" };
}

function state() {
  return ["lists", "list_items", "work_events"].map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
}

function rejected(args: Move, expected: Record<string, unknown>) {
  const before = state(), version = db.pragma("data_version", { simple: true });
  expect(() => moveListItem(second, args)).toThrowError(expect.objectContaining(expected));
  expect(state()).toEqual(before);
  expect(db.pragma("data_version", { simple: true })).toBe(version);
}

function error(result: Result): Record<string, unknown> {
  expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text);
}

describe("revision-guarded list-item moves", () => {
  it("rejects a second stale reader even when the new owner's revision equals the original revision", () => {
    const firstRead = observed(db), staleRead = observed(second, task, secondTarget);
    expect(firstRead.source_list_id).toBe(staleRead.source_list_id);
    expect(firstRead.expected_source_revision).toBe(staleRead.expected_source_revision);
    expect(moveListItem(db, { ...firstRead, actor_id: "first client" })).toEqual({ moved: true, list_id: firstTarget });
    expect(getListItem(second, { item_id: task }).list_revision).toBe(staleRead.expected_source_revision);
    rejected({ ...staleRead, actor_id: "second client" }, { code: "ITEM_MOVED", field: "source_list_id", retry: "after_refresh" });
    expect(getListItem(db, { item_id: task }).item.list_id).toBe(firstTarget);
    expect(db.prepare("SELECT actor_id FROM work_events WHERE event_type='moved' AND subject_id=?").all(task))
      .toEqual([{ actor_id: "first client" }]);
  });

  it("rejects a stale source revision without moving or recording an event", () => {
    const stale = observed(second);
    addListItem(db, { list_id: source, content: "source changed", actor_id: "another client" });
    rejected(stale, { code: "REVISION_CONFLICT", field: "expected_source_revision", retry: "after_refresh" });
  });

  it("rejects a stale target revision without moving or recording an event", () => {
    const stale = observed(second);
    addListItem(db, { list_id: firstTarget, content: "target changed", actor_id: "another client" });
    rejected(stale, { code: "REVISION_CONFLICT", field: "expected_target_revision", retry: "after_refresh" });
  });

  it("checks both revisions before accepting a same-list no-op", () => {
    const args = observed(second, task, source), before = state(), version = db.pragma("data_version", { simple: true });
    expect(moveListItem(second, args)).toEqual({ moved: false, list_id: source });
    expect(state()).toEqual(before); expect(db.pragma("data_version", { simple: true })).toBe(version);
    rejected({ ...args, expected_source_revision: args.expected_source_revision + 1 }, { code: "REVISION_CONFLICT", field: "expected_source_revision" });
    rejected({ ...args, expected_target_revision: args.expected_target_revision + 1 }, { code: "REVISION_CONFLICT", field: "expected_target_revision" });
  });

  it("rejects an anchor moved away from the caller's explicit target", () => {
    const anchor = addListItem(db, { list_id: firstTarget, content: "anchor", actor_id: "fixture" }).item_id;
    const stale = { ...observed(second), before_item_id: anchor };
    moveListItem(db, observed(db, anchor, secondTarget));
    rejected(stale, { code: "LIST_ANCHOR_MISMATCH", field: "target_list_id" });
    expect(getListItem(db, { item_id: task }).item.list_id).toBe(source);
  });

  it("preserves a complete nested subtree while moving its structural item", () => {
    const nested = addListItem(db, { list_id: source, kind: "list", content: "nested", actor_id: "fixture", child_list_data: { purpose: "retained" } });
    const child = nested.child_list_id!;
    const leaf = addListItem(db, { list_id: child, content: "nested leaf", actor_id: "fixture", tags: ["keep"], data: { payload: [1, 2] } }).item_id;
    const beforeLeaf = getListItem(db, { item_id: leaf }).item;
    const beforeChild = db.prepare("SELECT * FROM lists WHERE id=?").get(child) as { revision: number };
    expect(moveListItem(second, observed(second, nested.item_id, firstTarget))).toEqual({ moved: true, list_id: firstTarget });
    expect(getListItem(db, { item_id: nested.item_id }).item).toMatchObject({ list_id: firstTarget, child_list_id: child });
    expect(getListItem(db, { item_id: leaf }).item).toEqual(beforeLeaf);
    expect(db.prepare("SELECT * FROM lists WHERE id=?").get(child)).toEqual({ ...beforeChild, revision: beforeChild.revision + 1 });
    expect(listItems(db, { list_id: firstTarget }).items.map(item => item.item_id)).toEqual([nested.item_id]);
    expect(listItems(db, { list_id: source }).items.map(item => item.item_id)).toEqual([task]);
  });

  it("invalidates a grandchild observation even after a round trip", () => {
    const actor_id = "fixture";
    const parent = addListItem(db, { list_id: source, kind: "list", content: "parent", actor_id });
    const list_id = addListItem(db, { list_id: parent.child_list_id!, kind: "list", content: "child", actor_id }).child_list_id!;
    const owner = { ledger_id: ledgerId, list_revision: listItems(db, { list_id }).list.revision };
    expect(moveListItem(second, observed(second, parent.item_id, source)).moved).toBe(false);
    expect(listItems(db, { list_id }).list.revision).toBe(owner.list_revision);
    for (const target of [firstTarget, source]) moveListItem(second, observed(second, parent.item_id, target));
    expect(listItems(db, { list_id }).list.revision).toBe(owner.list_revision + 2);
    const conflict = expect.objectContaining({ code: "REVISION_CONFLICT" });
    expect(() => assignLists(db, { list_ids: [list_id], assigned_to: actor_id, actor_id, expected_lists: [{ list_id, ...owner }] })).toThrowError(conflict);
    expect(() => removeList(db, { list_id, actor_id, expected_owner: { ...owner, parent_list_id: parent.child_list_id } })).toThrowError(conflict);
  });

  it("pages moves once from either participating list, including a self-reference", () => {
    moveListItem(second, observed(second));
    db.prepare("UPDATE work_events SET related_list_id=list_id WHERE list_id=? AND subject_kind='list'").run(source);
    for (const list_id of [source, firstTarget]) {
      const full = listWorkHistory(db, { ledger_id: ledgerId }).events.filter(e => [e.list_id, e.related_list_id].includes(list_id));
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = listWorkHistory(db, { ledger_id: ledgerId, list_id, limit: 1, cursor });
        ids.push(...page.events.map(e => e.event_id));
        cursor = page.next_cursor ?? undefined;
      } while (cursor && ids.length <= full.length);
      expect(ids).toEqual(full.map(e => e.event_id));
      expect(full.at(-1)?.event_type).toBe("moved");
    }
  });

  it.each(["expected_source_revision", "expected_target_revision"] as const)("rejects invalid %s without writes", field => {
    const args = observed(second);
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, undefined, null]) {
      rejected({ ...args, [field]: invalid as number }, { code: "INVALID_REVISION", field });
    }
  });

  it("advertises required guards and returns actionable conflicts through the real SDK", async () => {
    client = new Client({ name: "guarded-list-move", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database },
    });
    transport.stderr?.on("data", () => {});
    await client.connect(transport);
    const tools = await client.listTools(), tool = tools.tools.find(entry => entry.name === "move_list_item");
    expect(tool?.inputSchema.required).toEqual(expect.arrayContaining(["source_list_id", "target_list_id", "expected_source_revision", "expected_target_revision"]));
    const before = state();
    const unguarded = await client.callTool({ name: "move_list_item", arguments: { item_id: task, target_list_id: firstTarget, actor_id: "old caller" } });
    expect(unguarded.isError).toBe(true); expect(unguarded.structuredContent).toBeUndefined();
    expect(JSON.stringify(unguarded.content)).toContain("source_list_id"); expect(state()).toEqual(before);
    const firstRead = observed(db), staleRead = observed(second, task, secondTarget);
    const moved = await client.callTool({ name: "move_list_item", arguments: firstRead });
    expect(moved.isError).not.toBe(true); expect(moved.structuredContent).toEqual({ moved: true, list_id: firstTarget });
    const after = state(), version = db.pragma("data_version", { simple: true });
    expect(error(await client.callTool({ name: "move_list_item", arguments: staleRead }))).toMatchObject({
      code: "ITEM_MOVED", field: "source_list_id", retry: "after_refresh", current_list_id: firstTarget, current_ledger_id: ledgerId,
    });
    expect(state()).toEqual(after); expect(db.pragma("data_version", { simple: true })).toBe(version);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });
});
