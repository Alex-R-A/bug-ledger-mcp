import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { editTask, searchTasks, setItemTags } from "../src/extended-ops.js";
import { addListItem, closeLedger, createLedger, createList, getListItem, listWorkHistory, setListItemsDone } from "../src/ops.js";
import { createQueue, enqueueQueueItem, enqueueQueueItems, finishQueueItem, listQueueItems, releaseQueueItem, takeQueueItem } from "../src/queues.js";

let db: Db, work: string, dbPath: string, id: string, queue_id: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-batch-")); mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "1\n");
  dbPath = join(work, "l.db"); db = openDb(dbPath); id = createLedger(db, { project_key: "p", repo_path: join(work, "repo"), name: "n" }).ledger_id as string;
  queue_id = createQueue(db, { ledger_id: id, name: "q", mode: "fifo", actor_id: "boss" }).queue.queue_id;
});
afterEach(() => { if (db.open) db.close(); rmSync(work, { recursive: true, force: true }); });
const code = (value: string, field?: string) => expect.objectContaining({ code: value, ...(field === undefined ? {} : { field }) });
const batch = (items: object[], request_id = "r") => enqueueQueueItems(db, { queue_id, request_id, actor_id: "boss", items });
const entries = () => listQueueItems(db, { queue_id, include_data: true }).items;
const take = (request_id: string) => { const taken = takeQueueItem(db, { queue_id, request_id, actor_id: "w" }); return { queue_id, item_id: taken.item!.item_id, reservation_token: taken.claim.reservation_token, actor_id: "w" }; };

describe("enqueueing several entries", () => {
  it.each([false, true])("separates literal retry keys from batch members (single first %s)", singleFirst => {
    const solo = () => enqueueQueueItem(db, { queue_id, request_id: "r\tbatch\t1", actor_id: "boss", content: "single" });
    const multi = () => batch([{ content: "one" }, { content: "two" }]);
    const actions = singleFirst ? [solo, multi] : [multi, solo];
    for (const action of actions) expect(action().created).toBe(true);
    for (const action of actions) expect(action().created).toBe(false);
    expect(entries().map(row => row.content).sort()).toEqual(["one", "single", "two"]);
  });

  it("replays receipts from the original batch and literal key formats", () => {
    const items = [{ content: "one" }, { content: "two" }];
    const saved = batch(items);
    const input = { queue_id, request_id: "other\tbatch\t0", actor_id: "boss", content: "solo" };
    const solo = enqueueQueueItem(db, input);
    const change = db.prepare("UPDATE queue_items SET enqueue_request_id=? WHERE seq=?");
    change.run("r\tbatch\t0", 1); change.run("r\tbatch\t1", 2); change.run(input.request_id, 3);
    expect(saved.queue_revision).toBe(2);
    expect(batch(items)).toEqual({ ...saved, queue_revision: 3, created: false });
    expect(enqueueQueueItem(db, input)).toEqual({ ...solo, created: false });
    expect(entries()).toHaveLength(3);
  });

  it("keeps order and data, and returns the same entries on a retry", () => {
    enqueueQueueItem(db, { queue_id, request_id: "single", actor_id: "boss", content: "zero" });
    const first = batch([{ content: "one", data: { b: 1, a: 2 } }, { content: "two" }]);
    expect(first).toMatchObject({ created: true, items: [{ sequence: 2 }, { sequence: 3 }] });
    expect(batch([{ content: "one", data: { a: 2, b: 1 } }, { content: "two" }])).toEqual({ ...first, created: false });
    expect(entries().map(entry => [entry.content, entry.data])).toEqual([["zero", null], ["one", { b: 1, a: 2 }], ["two", null]]);
  });

  it("adds nothing when one entry is bad, and names that entry", () => {
    const missing = { kind: "bug", ledger_id: id, record_id: "B-099" };
    for (const [items, expected] of [[[{ content: "ok" }, {}], code("QUEUE_ITEM_EMPTY", "items.1.content")], [[{ content: "ok" }, { reference: missing }], code("BUG_NOT_FOUND")],
      [[], code("INVALID_ITEMS")], [Array.from({ length: 201 }, () => ({ content: "x" })), code("INVALID_ITEMS")]] as const) {
      expect(() => batch([...items])).toThrowError(expected);
    }
    expect(entries()).toEqual([]);
  });

  it("rejects one request_id for different work, whether single or batch", () => {
    batch([{ content: "one" }, { content: "two" }]);
    for (const items of [[{ content: "one" }], [{ content: "one" }, { content: "changed" }], [{ content: "one" }, { content: "two" }, { content: "three" }]]) expect(() => batch(items)).toThrowError(code("REQUEST_ID_CONFLICT"));
    expect(() => enqueueQueueItem(db, { queue_id, request_id: "r", actor_id: "boss", content: "one" })).toThrowError(code("REQUEST_ID_CONFLICT"));
    enqueueQueueItem(db, { queue_id, request_id: "s", actor_id: "boss", content: "solo" }); expect(() => batch([{ content: "solo" }], "s")).toThrowError(code("REQUEST_ID_CONFLICT"));
    expect(entries()).toHaveLength(3);
  });
});

describe("results of finished queue work", () => {
  it("are returned with the entry, survive a reopen and cannot change", () => {
    batch([{ content: "one" }, { content: "two" }]); const reservation = take("t1"), result = { summary: "clean", bug_ids: [] };
    expect(finishQueueItem(db, { ...reservation, result })).toMatchObject({ changed: true, item: { result } });
    expect(finishQueueItem(db, { ...reservation, result: { bug_ids: [], summary: "clean" } })).toMatchObject({ changed: false, item: { result } });
    expect(finishQueueItem(db, reservation)).toMatchObject({ changed: false, item: { result } });
    expect(() => finishQueueItem(db, { ...reservation, result: "other" })).toThrowError(code("RESULT_ALREADY_FINAL"));
    const plain = take("t2"); finishQueueItem(db, plain); expect(() => finishQueueItem(db, { ...plain, result: 1 })).toThrowError(code("RESULT_ALREADY_FINAL"));
    db.close(); db = openDb(dbPath);
    expect(entries()[0]).toMatchObject({ state: "done", result }); expect(entries()[1]).not.toHaveProperty("result");
  });

  it("save nothing when finishing fails, and add no table until one is needed", () => {
    const table = () => db.prepare("SELECT COUNT(*) FROM sqlite_schema WHERE name='ledger_queue_results'").pluck().get();
    batch([{ content: "one" }]); const reservation = take("t1"); releaseQueueItem(db, reservation); expect(table()).toBe(0);
    expect(() => finishQueueItem(db, { ...reservation, result: 1 })).toThrowError(code("CLAIM_RELEASED")); expect(table()).toBe(0);
    const again = take("t2"); expect(() => finishQueueItem(db, { ...again, result: "x".repeat(40001) })).toThrowError(code("INVALID_JSON", "result"));
    expect(entries()[0].state).toBe("reserved"); finishQueueItem(db, { ...again, result: null }); expect(entries()[0]).toMatchObject({ state: "done", result: null });
  });

  it("are removed by a database reset", () => {
    batch([{ content: "one" }]); finishQueueItem(db, { ...take("t1"), result: 1 }); db.close();
    execFileSync(process.execPath, [resolve("scripts/empty-db.mjs"), "--confirm-empty", dbPath], { stdio: "pipe" });
    db = openDb(dbPath); expect(db.prepare("SELECT COUNT(*) FROM ledger_queue_results").pluck().get()).toBe(0);
  });
});

describe("editing a task", () => {
  const setup = (data?: unknown) => { const { list_id } = createList(db, { ledger_id: id, name: "l", actor_id: "a" }); const { item_id } = addListItem(db, { list_id, content: "old text", data, actor_id: "a" }); return { list_id, item_id }; };
  const revision = (item_id: string) => getListItem(db, { item_id }).list_revision as number;
  const edit = (task: { list_id: string; item_id: string }, changes: object) => editTask(db, { ...task, actor_id: "editor", expected_list_revision: revision(task.item_id), ...changes });

  it("changes only what is given and keeps the old values in the history", () => {
    const task = setup({ keep: "x".repeat(5000), step: 1, gone: true }); setItemTags(db, { ...task, tags: ["t"], expected_list_revision: revision(task.item_id), actor_id: "a" });
    expect(edit(task, { content: "new text", data: { keep: "x".repeat(5000), step: 2, extra: null } }).changed).toEqual(["content", "data"]);
    expect(getListItem(db, { item_id: task.item_id }).item).toMatchObject({ content: "new text", data: { step: 2, extra: null }, tags: ["t"], status: "pending" });
    const event = listWorkHistory(db, { ledger_id: id, item_id: task.item_id }).events.find(entry => entry.event_type === "edited")!;
    expect(event).toMatchObject({ actor_id: "editor", old_value: { content: "old text", data_fields: { step: 1, gone: true } }, new_value: { content: "new text", data_fields: { step: 2, extra: null } } });
    expect(JSON.stringify(event).length).toBeLessThan(1000);
    expect(searchTasks(db, { query: "new text" }).total).toBe(1); expect(searchTasks(db, { query: "old text" }).total).toBe(0);
    expect(edit(task, { data: null }).changed).toEqual(["data"]); expect(getListItem(db, { item_id: task.item_id }).item).toMatchObject({ content: "new text", data: null });
  });

  it("does nothing for equal values and refuses stale, finished, nested and closed work", () => {
    const task = setup({ a: 1, b: 2 }), before = revision(task.item_id);
    expect(edit(task, { content: "old text", data: { b: 2, a: 1 } })).toMatchObject({ changed: [], list_revision: before });
    expect(() => edit(task, { content: "x", expected_list_revision: before + 1 })).toThrowError(code("REVISION_CONFLICT")); expect(() => edit(task, {})).toThrowError(code("NO_CHANGES"));
    expect(() => edit({ ...task, list_id: "L-other" }, { content: "x" })).toThrowError(code("ITEM_MOVED"));
    const nested = addListItem(db, { list_id: task.list_id, kind: "list", content: "n", actor_id: "a" }).item_id; expect(() => edit({ ...task, item_id: nested }, { content: "x" })).toThrowError(code("ITEM_NOT_TASK"));
    setListItemsDone(db, { item_ids: [task.item_id], actor_id: "a" }); expect(() => edit(task, { content: "x" })).toThrowError(code("TASK_DONE")); closeLedger(db, { ledger_id: id });
    expect(() => edit(task, { content: "x" })).toThrowError(code("LEDGER_CLOSED")); expect(getListItem(db, { item_id: task.item_id }).item).toMatchObject({ content: "old text" });
  });
});
