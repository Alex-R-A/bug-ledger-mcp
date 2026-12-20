import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import { createLedger, createList, addListItem } from "../src/ops.js";
import { createQueue, enqueueQueueItem, type takeQueueItem } from "../src/queues.js";

let work: string, db: Db, ledger: string;
const clients: Client[] = [];
type Taken = ReturnType<typeof takeQueueItem>;
type Result = Awaited<ReturnType<Client["callTool"]>>;

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-queue-sdk-")));
  const project = join(work, "project"), database = join(work, "ledger.db"); mkdirSync(project);
  db = openDb(database);
  ledger = createLedger(db, { project_key: "queue-sdk", repo_path: project, name: "test" }).ledger_id;
  for (let index = 0; index < 2; index++) {
    const client = new Client({ name: `queue-worker-${index}`, version: "test" }); clients.push(client);
    const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
    transport.stderr?.on("data", () => {});
    await client.connect(transport);
  }
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
function error(result: Result) {
  expect(result.isError).toBe(true);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected text error");
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}
function reservation(result: Taken) {
  expect(result.claim.state).toBe("reserved");
  if (!result.item) throw new Error("Expected queue item");
  return { queue_id: result.queue_id, item_id: result.item.item_id, actor_id: result.claim.actor_id, reservation_token: result.claim.reservation_token };
}

describe("compiled queue MCP tools", () => {
  it("bounds task titles on links, legacy retries and queue reads while preserving full task content", async () => {
    const client = clients[0], actor_id = "dispatcher", ledger_id = ledger;
    const list_id = createList(db, { ledger_id, name: "Tasks", actor_id }).list_id;
    const task = (content: string) => ({ kind: "item" as const, ledger_id,
      record_id: addListItem(db, { list_id, actor_id, content }).item_id });
    const content = "Investigate\r\n" + "details".repeat(4000);
    const left = task(content), right = task("a".repeat(239) + "\uD834\uDD1E");
    const args = { left, right, actor_id, request_id: "link" };
    const link = await call<{ left: typeof left; right: typeof right }>(client, "add_related_link", args);
    const titles = [link.left, link.right];
    expect(titles).toEqual(expect.arrayContaining([
      { ...left, title: "Investigate", title_truncated: true, available: true },
      { ...right, title: "a".repeat(239), title_truncated: true, available: true },
    ]));
    expect(await call(client, "list_related_links", left)).toMatchObject({ links: [{ left: link.left, right: link.right }] });
    const side = link.left.record_id === left.record_id ? "left" : "right";
    const old = db.prepare("SELECT result_json FROM operation_receipts WHERE operation='add_related_link'").pluck().get() as string;
    expect(JSON.parse(old)[side]).toEqual({ ...left, title: content, available: true });
    expect(await call(client, "add_related_link", args)).toEqual(link);
    expect(db.prepare("SELECT result_json FROM operation_receipts WHERE operation='add_related_link'").pluck().get()).toBe(old);
    expect(await call(client, "get_list_item", { item_id: left.record_id })).toMatchObject({ item: { content } });

    const make = (name: string) => createQueue(db, { ledger_id, actor_id, name, mode: "lifo" }).queue.queue_id;
    const queue_id = make("Review");
    enqueueQueueItem(db, { queue_id, actor_id, content: "First", request_id: "one" });
    const { item_id } = enqueueQueueItem(db, { queue_id, actor_id, request_id: "two", reference: left, data: 123 }).item;
    const taken = await call<Taken>(client, "take_queue_item", { queue_id, actor_id, request_id: "claim" });
    expect(taken.item?.reference).toEqual(link[side]);
    await call(client, "finish_queue_item", { ...reservation(taken), result: { verified: true } });
    const expected = { item_id, sequence: 2, result: { verified: true }, state: "done", reference: link[side] };
    const byId = await call<{ item: unknown }>(client, "get_queue_item", { queue_id, item_id });
    expect(byId.item).toMatchObject(expected);
    expect(byId.item).not.toHaveProperty("data");
    expect(await call(client, "get_queue_item", { queue_id, sequence: 2, include_data: true })).toMatchObject({ item: { ...expected, data: 123 } });
    expect(await call(client, "list_queue_items", { queue_id, state: "done" })).toMatchObject({ items: [expected] });
    for (const input of [{ queue_id }, { queue_id, sequence: 2, item_id }, { queue_id, sequence: 0 },
      { queue_id, sequence: 1.5 }, { queue_id, sequence: 3 }, { queue_id: make("Other"), item_id }]) {
      expect((await client.callTool({ name: "get_queue_item", arguments: input })).isError).toBe(true);
    }
  });

  it("replays and settles an entry with an empty legacy ID through the MCP", async () => {
    const queue_id = createQueue(db, { ledger_id: ledger, name: "Legacy", mode: "fifo", actor_id: "manager" }).queue.queue_id;
    const entry = enqueueQueueItem(db, { queue_id, request_id: "legacy", actor_id: "manager", content: "Legacy item" }).item;
    db.prepare("UPDATE queue_items SET id='' WHERE id=?").run(entry.item_id);
    const args = { queue_id, request_id: "take", actor_id: "worker" };
    const first = await call<Taken>(clients[0], "take_queue_item", args);
    expect(first.item?.item_id).toBe("");
    expect(await call<Taken>(clients[1], "take_queue_item", args)).toMatchObject({ replayed: true, item: { item_id: "" } });
    expect(await call(clients[0], "release_queue_item", reservation(first))).toMatchObject({ changed: true, item: { state: "waiting" } });
    const second = await call<Taken>(clients[0], "take_queue_item", { ...args, request_id: "take-again" });
    expect(await call(clients[0], "finish_queue_item", reservation(second))).toMatchObject({ changed: true, item: { state: "done" } });
  });
  it("advertises and executes every queue tool through the SDK without changing a linked task", async () => {
    const listed = await clients[0].listTools();
    for (const name of ["create_queue", "list_queues", "enqueue_queue_item", "take_queue_item", "finish_queue_item", "release_queue_item", "list_queue_items"]) {
      const tool = listed.tools.find(candidate => candidate.name === name);
      expect(tool?.description).toBeTruthy(); expect(tool?.outputSchema).toBeDefined();
    }
    const takeSchema = listed.tools.find(tool => tool.name === "take_queue_item")!.inputSchema;
    expect(takeSchema.required).toEqual(expect.arrayContaining(["queue_id", "request_id", "actor_id"]));
    const created = await call<ReturnType<typeof createQueue>>(clients[0], "create_queue", { ledger_id: ledger, name: "Later", mode: "FIFO", actor_id: "manager" });
    const queue_id = created.queue.queue_id;
    const list = createList(db, { ledger_id: ledger, name: "Work", actor_id: "manager" }).list_id;
    const target = addListItem(db, { list_id: list, content: "Original task", data: { keep: true }, actor_id: "manager" }).item_id;
    const before = db.prepare("SELECT rowid,* FROM list_items WHERE id=?").get(target);
    const args = { queue_id, request_id: "entry-1", actor_id: "manager", content: "Review this task", reference: { kind: "Item", ledger_id: ledger, record_id: target }, data: { request: "later" } };
    const entry = await call<ReturnType<typeof enqueueQueueItem>>(clients[0], "enqueue_queue_item", args);
    expect(entry.created).toBe(true); expect(entry.item.reference).toMatchObject({ record_id: target, available: true });
    expect((await call<ReturnType<typeof enqueueQueueItem>>(clients[1], "enqueue_queue_item", args)).created).toBe(false);
    const discovered = await call<{ total: number }>(clients[0], "list_queues", { ledger_id: ledger }); expect(discovered.total).toBe(1);
    const page = await call<{ items: Record<string, unknown>[] }>(clients[1], "list_queue_items", { queue_id, state: "WAITING" });
    expect(page.items).toHaveLength(1); expect(page.items[0]).not.toHaveProperty("data");
    const first = await call<Taken>(clients[0], "take_queue_item", { queue_id, request_id: "take-1", actor_id: "worker" });
    expect(first.item?.data).toEqual({ request: "later" });
    await call(clients[1], "release_queue_item", { ...reservation(first), actor_id: "recovery-manager" });
    const second = await call<Taken>(clients[1], "take_queue_item", { queue_id, request_id: "take-2", actor_id: "replacement" });
    expect(second.item?.item_id).toBe(first.item?.item_id);
    expect(error(await clients[0].callTool({ name: "finish_queue_item", arguments: reservation(first) })).code).toBe("CLAIM_RELEASED");
    const done = await call<{ changed: boolean; item: { state: string } }>(clients[1], "finish_queue_item", reservation(second));
    expect(done).toMatchObject({ changed: true, item: { state: "done" } });
    const replay = await call<Taken>(clients[0], "take_queue_item", { queue_id, request_id: "take-1", actor_id: "worker" });
    expect(replay).toMatchObject({ replayed: true, claim: { state: "released" }, item: { state: "done" } });
    expect(db.prepare("SELECT rowid,* FROM list_items WHERE id=?").get(target)).toEqual(before);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });

  it.each(["fifo", "lifo"] as const)("reserves distinct entries under simultaneous server-process contention in %s mode", async mode => {
    const queue_id = createQueue(db, { ledger_id: ledger, name: "Concurrent", mode, actor_id: "manager" }).queue.queue_id;
    const entries = Array.from({ length: 20 }, (_, index) => enqueueQueueItem(db, { queue_id, request_id: `enqueue-${index}`, actor_id: "manager", content: `Entry ${index}` }).item);
    const results = await Promise.all(entries.map((_, index) => call<Taken>(clients[index % 2], "take_queue_item", { queue_id, request_id: `take-${index}`, actor_id: `worker-${index % 2}` })));
    expect(results.every(result => result.claim.state === "reserved")).toBe(true);
    expect(new Set(results.map(result => result.item?.item_id)).size).toBe(entries.length);
    expect(new Set(results.map(result => result.item?.item_id))).toEqual(new Set(entries.map(entry => entry.item_id)));
    const empty = await call<Taken>(clients[0], "take_queue_item", { queue_id, request_id: "empty", actor_id: "manager" });
    expect(empty).toMatchObject({ item: null, claim: { state: "empty" } });
    expect(db.prepare("SELECT state,COUNT(*) AS count FROM queue_items GROUP BY state").all()).toEqual([{ state: "reserved", count: 20 }]);
  });

  it("returns one reservation when two processes race the same retry key", async () => {
    const queue_id = createQueue(db, { ledger_id: ledger, name: "Retry", mode: "fifo", actor_id: "manager" }).queue.queue_id;
    const first = enqueueQueueItem(db, { queue_id, request_id: "a", actor_id: "manager", content: "A" }).item;
    enqueueQueueItem(db, { queue_id, request_id: "b", actor_id: "manager", content: "B" });
    const args = { queue_id, request_id: "same-logical-take", actor_id: "same-worker" };
    const results = await Promise.all(clients.map(client => call<Taken>(client, "take_queue_item", args)));
    expect(results.map(result => result.item?.item_id)).toEqual([first.item_id, first.item_id]);
    expect(results[0].claim.reservation_token).toBe(results[1].claim.reservation_token);
    expect(results.filter(result => result.replayed)).toHaveLength(1);
    expect(db.prepare("SELECT state,COUNT(*) AS count FROM queue_items GROUP BY state ORDER BY state").all()).toEqual([{ state: "reserved", count: 1 }, { state: "waiting", count: 1 }]);
  });
});
