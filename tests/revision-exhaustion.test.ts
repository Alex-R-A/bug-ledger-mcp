import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import {
  addBug, addListItem, assignLists, createLedger, createList, getListItem, listItems,
  moveListItem, setListItemsDone,
} from "../src/ops.js";
import { correctBug, setBugWork } from "../src/workflow.js";

let work: string, database: string, db: Db, client: Client | undefined;
let ledgerId: string, bugId: string, listId: string, taskId: string;
const maximum = Number.MAX_SAFE_INTEGER;
type Result = Awaited<ReturnType<Client["callTool"]>>;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-revision-exhaustion-")));
  const project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  database = join(work, "ledger.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "revision-boundary", repo_path: project, name: "temporary fixture" }).ledger_id;
  bugId = addBug(db, {
    ledger_id: ledgerId, title: "boundary fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "read fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["read fixture"], observed: "one", expected: "zero" },
    smallest_safe_fix: "return zero", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "fixture", model: "synthetic/revision-boundary/1",
  }).bug_id;
  listId = createList(db, { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" }).list_id;
  taskId = addListItem(db, { list_id: listId, content: "initial task", actor_id: "fixture" }).item_id;
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function state() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all() }));
}

function rejectMutation(mutate: () => unknown) {
  const before = state();
  expect(mutate).toThrowError(expect.objectContaining({ code: "REVISION_EXHAUSTED" }));
  expect(state()).toEqual(before);
}

function bugRevision(revision: number) { db.prepare("UPDATE bugs SET revision=? WHERE ledger_id=?").run(revision, ledgerId); }
function listRevision(revision: number, id = listId) { db.prepare("UPDATE lists SET revision=? WHERE id=?").run(revision, id); }
function workChange(expected_revision = maximum, work_state = "reviewed") {
  return { ledger_id: ledgerId, bug_id: bugId, expected_revision, actor_id: "fixture", work_state };
}

describe("revision exhaustion source paths", () => {
  it("spends the final safe bug revision, rejects another change, and permits a desired-state no-op", () => {
    bugRevision(maximum - 1);
    expect(setBugWork(db, workChange(maximum - 1))).toMatchObject({ revision: maximum, changed: ["work_state"] });
    rejectMutation(() => setBugWork(db, workChange(maximum, "different")));
    const before = state();
    expect(setBugWork(db, workChange())).toMatchObject({ revision: maximum, changed: [] });
    expect(state()).toEqual(before);
  });

  it("rolls back ordinary and structured corrections together when the bug revision is exhausted", () => {
    bugRevision(maximum);
    rejectMutation(() => correctBug(db, {
      ledger_id: ledgerId, bug_id: bugId, expected_revision: maximum, actor_id: "fixture", override_reason: "boundary fixture",
      changes: { title: "must not persist", code_path: "must not persist either" },
    }));
  });

  it.each([maximum + 1, 1.5])("rejects a pre-existing invalid bug revision %s without further changes", revision => {
    bugRevision(revision);
    rejectMutation(() => setBugWork(db, workChange(revision)));
  });

  it("spends the final safe list revision and rolls back item and nested-list creation afterward", () => {
    listRevision(maximum - 1);
    const added = addListItem(db, { list_id: listId, content: "last safe task", actor_id: "fixture" });
    expect(getListItem(db, { item_id: added.item_id }).list_revision).toBe(maximum);
    rejectMutation(() => addListItem(db, { list_id: listId, content: "must not persist", actor_id: "fixture" }));
    rejectMutation(() => addListItem(db, { list_id: listId, kind: "list", content: "no orphan child", actor_id: "fixture" }));
  });

  it("rolls back completion metadata and history while preserving completion no-ops", () => {
    listRevision(maximum);
    rejectMutation(() => setListItemsDone(db, { item_ids: [taskId], actor_id: "fixture", resolution: { outcome: "must not persist" } }));
    listRevision(maximum - 1);
    expect(setListItemsDone(db, { item_ids: [taskId], actor_id: "fixture" })).toEqual({ marked_done: 1, already_done: 0 });
    const before = state();
    expect(setListItemsDone(db, { item_ids: [taskId], actor_id: "fixture" })).toEqual({ marked_done: 0, already_done: 1 });
    expect(state()).toEqual(before);
  });

  it("rolls back an earlier child increment and new item when an ancestor is exhausted", () => {
    const nested = addListItem(db, { list_id: listId, kind: "list", content: "nested", actor_id: "fixture" });
    const child = nested.child_list_id!;
    listRevision(maximum);
    rejectMutation(() => addListItem(db, { list_id: child, content: "must not persist", actor_id: "fixture" }));
  });

  it("rolls back movement, order and an earlier target increment when the source is exhausted", () => {
    const target = createList(db, { ledger_id: ledgerId, name: "target", actor_id: "fixture" }).list_id;
    listRevision(maximum);
    rejectMutation(() => moveListItem(db, {
      item_id: taskId, source_list_id: listId, target_list_id: target,
      expected_source_revision: maximum, expected_target_revision: listItems(db, { list_id: target }).list.revision,
      actor_id: "fixture",
    }));
  });

  it("spends the final safe assignment revision and permits an unchanged assignment", () => {
    listRevision(maximum - 1);
    expect(assignLists(db, { list_ids: [listId], assigned_to: "owner", actor_id: "fixture" })).toEqual({ assigned: 1 });
    expect(listItems(db, { list_id: listId }).list.revision).toBe(maximum);
    const before = state();
    expect(assignLists(db, { list_ids: [listId], assigned_to: "owner", actor_id: "fixture" })).toEqual({ assigned: 0 });
    expect(state()).toEqual(before);
    rejectMutation(() => assignLists(db, { list_ids: [listId], assigned_to: null, actor_id: "fixture" }));
  });

  it("rolls back earlier batch assignments and their history if a later list is exhausted", () => {
    const exhausted = createList(db, { ledger_id: ledgerId, name: "exhausted", actor_id: "fixture" }).list_id;
    listRevision(maximum - 1); listRevision(maximum, exhausted);
    rejectMutation(() => assignLists(db, { list_ids: [listId, exhausted], assigned_to: "owner", actor_id: "fixture" }));
  });

  it.each([maximum + 1, 1.5])("rejects pre-existing invalid list revision %s without changing data", revision => {
    listRevision(revision);
    rejectMutation(() => addListItem(db, { list_id: listId, content: "must not persist", actor_id: "fixture" }));
    rejectMutation(() => assignLists(db, { list_ids: [listId], assigned_to: "owner", actor_id: "fixture" }));
  });
});

describe("revision exhaustion through the real SDK", () => {
  it("returns actionable errors without committing and still returns the final safe revision", async () => {
    client = new Client({ name: "revision-exhaustion", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database },
    });
    transport.stderr?.on("data", () => {});
    await client.connect(transport); await client.listTools();
    bugRevision(maximum); listRevision(maximum);
    const calls = [
      { name: "set_bug_work", arguments: workChange() },
      { name: "add_list_item", arguments: { list_id: listId, content: "must not persist", actor_id: "fixture" } },
      { name: "assign_lists", arguments: { list_ids: [listId], assigned_to: "owner", actor_id: "fixture" } },
    ];
    for (const call of calls) {
      const before = state(), version = db.pragma("data_version", { simple: true });
      const result = await client.callTool(call);
      expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
      expect(result.content).toHaveLength(1);
      if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
      expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "REVISION_EXHAUSTED", retry: "never" });
      expect(state()).toEqual(before); expect(db.pragma("data_version", { simple: true })).toBe(version);
    }
    bugRevision(maximum - 1);
    for (const expected_revision of [maximum - 1, maximum]) {
      const result: Result = await client.callTool({ name: "set_bug_work", arguments: workChange(expected_revision) });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ revision: maximum, changed: expected_revision === maximum ? [] : ["work_state"] });
    }
    const listed = await client.callTool({ name: "list_items", arguments: { list_id: listId } });
    expect(listed.isError).not.toBe(true); expect(listed.structuredContent).toMatchObject({ list: { revision: maximum } });
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });
});
