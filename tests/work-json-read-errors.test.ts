import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, addListItem, createLedger, createList } from "../src/ops.js";

let work: string, db: Db, client: Client | undefined;
let ledgerId: string, listId: string, goodItem: string, badItem: string, bugId: string;
const broken = '{"private":"DO_NOT_ECHO_PRIVATE_FRAGMENT"';

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-work-json-errors-")));
  const project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "return 1;\n");
  const path = join(work, "ledger.db"); db = openDb(path);
  ledgerId = createLedger(db, { project_key: "json-errors", repo_path: project, name: "selected", bug_prefix: "JSON-READ" }).ledger_id;
  listId = createList(db, { ledger_id: ledgerId, name: "tasks", actor_id: "fixture", data: { purpose: "fixture" } }).list_id;
  goodItem = addListItem(db, { list_id: listId, content: "needle good", assigned_to: "focus", tags: ["pipeline"], actor_id: "fixture" }).item_id;
  badItem = addListItem(db, { list_id: listId, content: "needle bad", assigned_to: "focus", tags: ["pipeline"], actor_id: "fixture" }).item_id;
  bugId = addBug(db, {
    ledger_id: ledgerId, title: "fixture finding", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture evidence",
    reproduction: { steps: ["read"], observed: "one", expected: "zero" }, smallest_safe_fix: "zero",
    severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["pipeline"], actor_id: "fixture", model: "synthetic/json-test",
  }).bug_id as string;
  client = new Client({ name: "work-json-errors", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: path },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport); await client.listTools();
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function state() {
  return ["ledgers", "lists", "list_items", "work_events", "bugs", "bug_notes", "edit_log", "attachments"]
    .map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
}
async function success<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
async function failure(name: string, args: Record<string, unknown>, expected: Record<string, unknown>) {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  expect(result.content[0].text).not.toContain("DO_NOT_ECHO_PRIVATE_FRAGMENT");
  const error = JSON.parse(result.content[0].text);
  expect(error).toMatchObject(expected);
  return error;
}

describe("contextual stored work JSON errors through the real SDK", () => {
  it("identifies malformed list data in aggregate reads and preserves metadata-only access", async () => {
    db.prepare("UPDATE lists SET data_json=? WHERE id=?").run(broken, listId);
    const before = state();
    for (const [name, args] of [
      ["list_items", { list_id: listId }], ["list_lists", { ledger_id: ledgerId }], ["get_list_tree", { ledger_id: ledgerId }],
    ] as const) {
      await failure(name, args, { code: "INVALID_JSON", field: "data", ledger_id: ledgerId, list_id: listId });
      await success(name, { ...args, include_data: false });
    }
    expect(state()).toEqual(before);
  });

  it.each(["data_json", "resolution_json"] as const)("identifies the item with malformed %s without changing records", async column => {
    db.prepare(`UPDATE list_items SET ${column}=? WHERE id=?`).run(broken, badItem);
    const field = column === "data_json" ? "data" : "resolution", before = state();
    for (const [name, args] of [
      ["get_list_item", { item_id: badItem }], ["list_items", { list_id: listId }],
      ["get_list_tree", { ledger_id: ledgerId }], ["search_tasks", { ledger_ids: [ledgerId], include_data: true }],
    ] as const) await failure(name, args, { code: "INVALID_JSON", field, item_id: badItem, list_id: listId });
    if (column === "data_json") {
      const current = await success<{ item: Record<string, unknown> }>("get_list_item", { item_id: badItem, include_data: false });
      expect(current.item).not.toHaveProperty("data");
      await success("list_items", { list_id: listId, include_data: false });
      await success("get_list_tree", { ledger_id: ledgerId, include_data: false });
      await success("search_tasks", { ledger_ids: [ledgerId] });
    } else {
      await failure("get_list_item", { item_id: badItem, include_data: false }, { code: "INVALID_JSON", field, item_id: badItem });
      await failure("search_tasks", { ledger_ids: [ledgerId] }, { code: "INVALID_JSON", field, item_id: badItem, ledger_id: ledgerId });
    }
    expect(state()).toEqual(before);
  });

  it("identifies malformed work-event values without exposing their content", async () => {
    const event = db.prepare("SELECT id FROM work_events WHERE subject_id=? ORDER BY id DESC LIMIT 1").get(badItem) as { id: number };
    db.prepare("UPDATE work_events SET new_value_json=? WHERE id=?").run(broken, event.id);
    const before = state();
    await failure("list_work_history", { ledger_id: ledgerId }, { code: "INVALID_JSON", field: "new_value", event_id: String(event.id), ledger_id: ledgerId, item_id: badItem });
    expect(state()).toEqual(before);
  });

  it.each(["search_tasks", "tag_cloud"] as const)("identifies malformed task tags in %s", async name => {
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(broken, badItem);
    const before = state();
    await failure(name, { ledger_ids: [ledgerId] }, { code: "INVALID_JSON", field: "tags", item_id: badItem, ledger_id: ledgerId });
    expect(state()).toEqual(before);
  });

  it.each(["{}", '["pipeline",7]'])("retains INVALID_STORED_TAGS for a wrong tag shape: %s", async value => {
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(value, badItem);
    for (const name of ["search_tasks", "tag_cloud"]) {
      await failure(name, { ledger_ids: [ledgerId] }, { code: "INVALID_STORED_TAGS", field: "tags", item_id: badItem, ledger_id: ledgerId });
    }
  });

  it("identifies a bad bug tag owner by its complete public ID", async () => {
    db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=?").run(broken, ledgerId);
    await failure("tag_cloud", { ledger_ids: [ledgerId], kind: "bug" }, { code: "INVALID_JSON", field: "tags", ledger_id: ledgerId, bug_id: bugId });
  });

  it.each([undefined, "needle", "not present"])("validates scoped tags before SQL filtering and the later text query: %s", async query => {
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(broken, badItem);
    const before = state();
    await failure("search_tasks", { ledger_ids: [ledgerId], tags: ["pipeline"], ...(query === undefined ? {} : { query }) },
      { code: "INVALID_JSON", field: "tags", ledger_id: ledgerId, item_id: badItem });
    expect(state()).toEqual(before);
  });

  it("does not preflight malformed tags outside ledger, state, ownership, or time filters", async () => {
    const otherLedger = createLedger(db, { project_key: "json-errors", repo_path: join(work, "project"), name: "other" }).ledger_id;
    const otherList = createList(db, { ledger_id: otherLedger, name: "other", actor_id: "fixture" }).list_id;
    const elsewhere = addListItem(db, { list_id: otherList, content: "bad elsewhere", actor_id: "fixture", assigned_to: "focus" }).item_id;
    const done = addListItem(db, { list_id: listId, content: "bad done", actor_id: "fixture", assigned_to: "focus" }).item_id;
    const old = addListItem(db, { list_id: listId, content: "bad old", actor_id: "fixture", assigned_to: "focus" }).item_id;
    for (const id of [badItem, elsewhere, done, old]) db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(broken, id);
    db.prepare("UPDATE list_items SET assigned_to='other' WHERE id=?").run(badItem);
    db.prepare("UPDATE list_items SET status='done' WHERE id=?").run(done);
    db.prepare("UPDATE list_items SET created_at='2000-01-01T00:00:00Z' WHERE id=?").run(old);
    const before = state();
    for (const query of [undefined, "NEEDLE"]) {
      const result = await success<{ tasks: { item_id: string }[] }>("search_tasks", {
        ledger_ids: [ledgerId], status: "pending", assigned_to: "focus", created_since: "2020-01-01T00:00:00Z", tags: ["pipeline"],
        ...(query === undefined ? {} : { query }),
      });
      expect(result.tasks.map(row => row.item_id)).toEqual([goodItem]);
    }
    expect(state()).toEqual(before);
  });

  it.each([0, false, "legacy value", [1, { nested: true }], { nested: [false, 2] }, null].map(value => [value] as const))("preserves arbitrary valid data and resolution JSON: %j", async value => {
    db.prepare("UPDATE list_items SET data_json=?,resolution_json=? WHERE id=?").run(JSON.stringify(value), JSON.stringify(value), badItem);
    const before = state();
    const result = await success<{ tasks: { item_id: string; data: unknown; resolution: unknown }[] }>("search_tasks", { ledger_ids: [ledgerId], include_data: true });
    expect(result.tasks.find(row => row.item_id === badItem)).toMatchObject({ data: value, resolution: value });
    const metadata = await success<{ tasks: Record<string, unknown>[] }>("search_tasks", { ledger_ids: [ledgerId] });
    expect(metadata.tasks.every(row => !Object.hasOwn(row, "data"))).toBe(true);
    expect(state()).toEqual(before);
  });
});
