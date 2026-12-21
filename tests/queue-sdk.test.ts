import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

it("pages UTF-8 work previews without skipping entries and keeps unbounded reads intact", async () => {
  const [reader] = clients, ledger_id = ledger, actor_id = "writer";
  await reader.listTools();
  const { list_id } = createList(db, { ledger_id, name: "List", actor_id });
  const title = "\u754c".repeat(200), content = title + "\n" + "x".repeat(9000);
  const ids = Array.from({ length: 7 }, (_, index) => addListItem(db, {
    list_id, actor_id, content, data: { index }, assigned_to: index ? undefined : "worker",
  }).item_id);
  expect(await call(reader, "remaining_work", { ledger_id, assigned_to: null })).toMatchObject({ total: 6, filters: { unassigned: true } });
  const all = await call<{ records: { title: string }[] }>(reader, "remaining_work", { ledger_id });
  expect(all.records.map(r => r.title)).toEqual(ids.map(() => content));
  const direct = await call<{ items: unknown[] }>(reader, "list_items", { list_id });
  expect(direct.items[0]).toMatchObject({ content, data: { index: 0 }, resolution: null });
  for (const [name, scope, key, id] of [
    ["remaining_work", { ledger_id }, "records", "record_id"],
    ["list_items", { list_id }, "items", "item_id"],
  ] as const) {
    type WorkPage = { items: Record<string, string>[]; records: Record<string, string>[]; next_cursor: string | null };
    expect(error(await reader.callTool({ name, arguments: { ...scope, max_bytes: 1 } })).code).toBe("BUDGET_TOO_SMALL");
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const max_bytes = cursor ? 3300 : 2600;
      const page: WorkPage = await call<WorkPage>(reader, name, { ...scope, max_bytes, ...(cursor && { cursor }) });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(max_bytes);
      expect(page).toMatchObject({ total: ids.length, max_bytes, budget_scope: "result_data" });
      expect(page[key].length).toBeGreaterThan(0);
      if (!seen.length) {
        expect(page.next_cursor).toBeTruthy();
        expect(error(await reader.callTool({ name, arguments: { ...scope, cursor: page.next_cursor } })).code).toBe("CURSOR_MISMATCH");
      }
      for (const entry of page[key]) {
        expect(entry).toMatchObject(key === "items" ? { content: title, content_truncated: true } : { title, title_truncated: true });
        expect(entry).not.toHaveProperty("data");
        expect(entry).not.toHaveProperty("resolution");
        seen.push(entry[id]);
      }
      expect(seen.length).toBeLessThanOrEqual(ids.length);
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen.sort()).toEqual([...ids].sort());
  }
  await call(reader, "mark_list_items_done", { item_ids: [ids[0]], actor_id, resolution: "ok" });
  expect(await call(reader, "list_items", { list_id, status: "done", max_bytes: 4096, include_data: true, include_resolution: true }))
    .toMatchObject({ items: [{ content: title, data: { index: 0 }, resolution: "ok" }] });
});

it("lets only one coordinator conditionally assign an unassigned scan", async () => {
  const ledger_id = ledger, paths = ["file.ts"];
  writeFileSync(join(work, "project", paths[0]), "test");
  await Promise.all(clients.map(client => client.listTools()));
  await call(clients[0], "add_files", { ledger_id, paths, actor_id: "lead" });
  const results = await Promise.all(clients.map((client, i) => client.callTool({ name: "assign_files", arguments: {
    ledger_id, paths, actor_id: "lead-" + i, assigned_to: "worker-" + i, expected_assigned_to: null, request_id: "assign-" + i,
  } })));
  const winner = results.findIndex(r => !r.isError);
  expect(results[winner]?.structuredContent).toMatchObject({ changed: 1 });
  expect(error(results[1 - winner]).code).toBe("ASSIGNMENT_CONFLICT");
  const assigned_to = "worker-" + winner;
  expect(await call(clients[0], "list_files", { ledger_id, assigned_to: null })).toMatchObject({ total: 0 });
  expect(await call(clients[1], "list_files", { ledger_id, assigned_to })).toMatchObject({ files: [{ assigned_to, done: false }] });
  expect(await call(clients[0], "assign_files", { ledger_id, paths, actor_id: "lead", expected_assigned_to: assigned_to, assigned_to: null }))
    .toMatchObject({ changed: 1 });
  for (const value of [" ", 3, undefined]) {
    expect((await clients[1].callTool({ name: "assign_files", arguments: { ledger_id, paths, actor_id: "lead", assigned_to: value } })).isError).toBe(true);
  }
});

it("rejects stale reviews and resets atomically and replays only the original scan", async () => {
  const [worker, lead] = clients, ledger_id = ledger, actor_id = "worker", paths = ["one.ts", "two.ts"];
  await worker.listTools();
  for (const path of paths) writeFileSync(join(work, "project", path), "original");
  const target = { ledger_id, paths, actor_id };
  await call(lead, "add_files", target);
  type File = { path: string; current_file_sha256: string; done_at: string; done_by: string };
  const files = async (status: string) => (await call<{ files: File[] }>(worker, "list_files", { ledger_id, status, check_files: true })).files;
  const expected_hashes = (await files("pending")).map(({ path, current_file_sha256 }) => ({ path, sha256: current_file_sha256 }));
  const args = { ...target, expected_hashes, expected_assigned_to: null, request_id: "finish" };
  const reject = async (changes: object) => error(await worker.callTool({ name: "mark_files_done", arguments: { ...args, ...changes } })).code;
  expect(await reject({ expected_hashes: expected_hashes.slice(1) })).toBe("INVALID_EXPECTATION");
  expect(await reject({ capture_hashes: false })).toBe("INVALID_FILTER");
  await call(lead, "assign_files", { ...target, paths: paths.slice(1), assigned_to: "other" });
  expect(await reject({})).toBe("ASSIGNMENT_CONFLICT");
  expect(await files("pending")).toHaveLength(2);
  await call(lead, "assign_files", { ...target, assigned_to: null });
  const path = join(work, "project", paths[1]);
  writeFileSync(path, "changed");
  expect(await reject({})).toBe("FILE_CHANGED");
  expect(await files("pending")).toHaveLength(2);
  writeFileSync(path, "original");
  const saved = await call(worker, "mark_files_done", args);
  expect(saved).toMatchObject({ marked_done: 2 });
  const completed = await files("done");
  expect(completed).toMatchObject([{ file_changed: false }, { file_changed: false }]);
  const expected_completions = completed.map(({ path, done_at, done_by }) => ({ path, done_at, done_by }));
  const reset = { ...target, expected_completions };
  const last = { ...target, paths: paths.slice(1), expected_completions: expected_completions.slice(1), request_id: "reset" };
  expect(await call(lead, "reset_files", last)).toMatchObject({ reset: 1 });
  expect(await call(worker, "mark_files_done", args)).toEqual(saved);
  expect(await files("pending")).toHaveLength(1);
  await call(lead, "mark_files_done", { ledger_id, paths: paths.slice(1), actor_id: "other" });
  expect(error(await worker.callTool({ name: "reset_files", arguments: reset })).code).toBe("COMPLETION_CHANGED");
  await call(lead, "reset_files", last);
  expect(await files("done")).toMatchObject([{ done_by: actor_id }, { done_by: "other" }]);
});

it("fetches one indexed ledger or project note within its owner and filters", async () => {
  const [writer, reader] = clients, actor_id = "author";
  await reader.listTools();
  const other = createLedger(db, { project_key: "other", repo_path: join(work, "project"), name: "Other" }).ledger_id;
  const project = async (ledger_id: string) => (await call<{ projects: { project_id: string }[] }>(reader,
    "find_projects", { ledger_id })).projects[0].project_id;
  for (const [kind, owner, foreign] of [
    ["ledger", { ledger_id: ledger }, { ledger_id: other }],
    ["project", { project_id: await project(ledger) }, { project_id: await project(other) }],
  ] as const) {
    const name = "list_" + kind + "_notes";
    for (const text of ["First", "Second"]) await call(writer, "append_" + kind + "_note", { ...owner, actor_id, text });
    const index = await call<{ notes: { note_id: string }[]; next_cursor: string }>(reader, name, { ...owner, limit: 1, include_text: false });
    expect(index.notes[0]).not.toHaveProperty("text");
    const { note_id } = index.notes[0];
    const result = await call<{ notes: { text: string }[] }>(reader, name, { ...owner, note_id });
    expect(result).toMatchObject({ total: 1, returned: 1, notes: [{ note_id }], next_cursor: null });
    const query = result.notes[0].text.toUpperCase();
    const filtered = await call<typeof index>(reader, name, { ...owner, note_id, query, include_text: false });
    expect(filtered.notes).toEqual(index.notes);
    expect(await call(reader, name, { ...owner, note_id, query: "missing" })).toMatchObject({ total: 0, notes: [] });
    expect(await call(reader, name, { ...foreign, note_id })).toMatchObject({ total: 0, notes: [] });
    expect(error(await reader.callTool({ name, arguments: { ...owner, note_id, cursor: index.next_cursor } })).code).toBe("CURSOR_MISMATCH");
  }
});

it("finds retained queue references after a task moves and is removed, without allowing new links", async () => {
  const [reader, writer] = clients, actor_id = "lead", ledger_id = ledger;
  await reader.listTools();
  const target = createLedger(db, { project_key: "queue-sdk", repo_path: join(work, "project"), name: "Archive" }).ledger_id;
  const { list_id } = createList(db, { ledger_id, name: "Source", actor_id });
  const target_list_id = createList(db, { ledger_id: target, name: "Target", actor_id }).list_id;
  const { item_id } = addListItem(db, { list_id, actor_id, content: "Inspect" });
  const { queue_id } = createQueue(db, { ledger_id, name: "Jobs", mode: "fifo", actor_id }).queue;
  const reference = { kind: "item" as const, ledger_id, record_id: item_id };
  const queued = enqueueQueueItem(db, { queue_id, actor_id, request_id: "original", reference }).item;
  await call(writer, "move_item_across_ledgers", { item_id, source_list_id: list_id, target_list_id,
    expected_source_revision: 2, expected_target_revision: 1, actor_id });
  const name = "find_queue_items", moved = { ...reference, ledger_id: target };
  const failed = async () => error(await reader.callTool({ name, arguments: { reference } }));
  expect((await failed()).error).not.toContain("enqueue");
  await call(writer, "remove_list_item", { item_id, actor_id });
  expect(await failed()).toMatchObject({ code: "ITEM_WRONG_LEDGER", current_ledger_id: target });
  expect(await call(reader, name, { reference: moved, ledger_ids: [ledger], queue_id }))
    .toMatchObject({ total: 1, items: [{ item_id: queued.item_id, reference: { ...moved, available: false } }] });
  expect(await call(reader, name, { reference: moved, ledger_ids: [target] })).toMatchObject({ total: 0 });
  expect(error(await writer.callTool({ name: "enqueue_queue_item", arguments: { actor_id, queue_id, request_id: "new", reference: moved } })))
    .toMatchObject({ code: "ITEM_NOT_FOUND", field: "reference.record_id", removed: true, last_ledger_id: target });
  expect(await call(reader, "list_queue_items", { queue_id })).toMatchObject({ total: 1 });
});

it("replays one project note across clients after later edits and scopes literal searches to the query", async () => {
  const [one, two] = clients, actor_id = "owner";
  await one.listTools();
  const { project_id } = await call<{ project_id: string }>(one, "create_project", { project_key: "notes", actor_id, name: "Project" });
  const append = "append_project_note", list = "list_project_notes";
  const args = { actor_id, project_id, text: "alpha %_", request_id: "one" };
  const table = () => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ledger_project_note_receipts'").get();
  await call(one, append, { actor_id, project_id, text: "unrelated" });
  expect(table()).toBeUndefined();
  const [saved, replay] = await Promise.all(clients.map(client => call(client, append, args)));
  expect(saved).toMatchObject({ revision: 3 });
  expect(replay).toEqual(saved);
  expect(table()).toBeDefined();
  await call(two, append, { ...args, text: "alpha %_ again", request_id: "two" });
  expect(await call(two, append, args)).toEqual(saved);
  expect(error(await one.callTool({ name: append, arguments: { ...args, actor_id: "other" } })).code).toBe("REQUEST_ID_CONFLICT");
  expect(await call(one, list, { project_id })).toMatchObject({ total: 3 });
  const search = { project_id, query: "ALPHA %_", limit: 1 };
  const page = await call<{ notes: { note_id: string }[]; next_cursor: string }>(two, list, search);
  expect(page).toMatchObject({ total: 2, returned: 1 });
  const cursor = page.next_cursor;
  expect(await call(one, list, { ...search, cursor })).toMatchObject({ returned: 1, next_cursor: null });
  expect(error(await one.callTool({ name: list, arguments: { ...search, query: "alpha", cursor } })).code).toBe("CURSOR_MISMATCH");
  const latest = await call<typeof page>(one, list, { ...search, order: "newest", include_text: false });
  expect(latest.notes[0]).not.toHaveProperty("text");
  expect(latest.notes[0].note_id).not.toBe(page.notes[0].note_id);
  const again = openDb(join(work, "ledger.db"));
  try { expect(again.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION); } finally { again.close(); }
});

describe("append-only follow-ups across two MCP sessions", () => {
  type Receipt = { note_id: string; created_at: string };
  type Page = { notes: { note_id: string; text: string }[]; next_before_note_id: string | null };
  const note = { actor_id: "reviewer", request_id: "review-1", text: "Retry with staged input" };
  async function retry(name: string, args: Record<string, unknown>) {
    const [saved, replay] = await Promise.all(clients.map(client => call<Receipt>(client, name, args)));
    expect(replay).toEqual(saved);
    expect(saved.note_id).toBeTruthy();
    expect(error(await clients[1].callTool({ name, arguments: { ...args, text: "different" } })).code).toBe("REQUEST_ID_CONFLICT");
    return saved;
  }

  it("uses the original counts to detect evidence added between pages of a review", async () => {
    const [reader, writer] = clients, actor_id = "worker", ledger_id = ledger, model = "test/model";
    await reader.listTools();
    const { list_id } = createList(db, { ledger_id, name: "Tasks", actor_id });
    const { item_id } = addListItem(db, { list_id, actor_id, content: "Review" });
    const { queue_id } = createQueue(db, { ledger_id, name: "Review", actor_id, mode: "fifo" }).queue;
    const entry = enqueueQueueItem(db, { queue_id, actor_id, content: "Review", request_id: "add" }).item;
    const { feedback_id } = await call<{ feedback_id: string }>(reader, "report_mcp_feedback",
      { actor_id, model, request_id: "submit", kind: "feature", title: "Review", description: "Example" });
    for (const [name, owner, append, extra] of [
      ["get_list_item", { item_id }, "append_task_note", { ledger_id }],
      ["get_queue_item", { queue_id, item_id: entry.item_id }, "append_queue_item_note", {}],
      ["get_mcp_feedback", { feedback_id }, "append_mcp_feedback_note", { model }],
    ] as const) {
      const add = (n: number) => call<Receipt>(writer, append, { ...owner, ...extra, ...note, request_id: "n" + n });
      await call(reader, name, { ...owner, expected_note_count: 0 });
      expect((await reader.callTool({ name, arguments: { ...owner, expected_note_count: -1 } })).isError).toBe(true);
      for (let n = 1; n <= 11; n++) await add(n);
      const first = await call<Page>(reader, name, owner);
      expect(first.notes).toHaveLength(10);
      const older = { ...owner, before_note_id: first.next_before_note_id };
      const guarded = { ...older, expected_note_count: 11 };
      expect((await call<Page>(reader, name, guarded)).notes).toHaveLength(1);
      if (name === "get_list_item") {
        const both = { ...guarded, expected_attachment_count: 11 };
        await call(reader, name, both);
        await call(writer, "add_attachment", { ledger_id, item_id, actor_id, name: "log", content: "Trace" });
        expect(error(await reader.callTool({ name, arguments: both })).code).toBe("EVIDENCE_CHANGED");
        await call(reader, name, guarded);
      }
      await add(12);
      expect(error(await reader.callTool({ name, arguments: guarded })).code).toBe("EVIDENCE_CHANGED");
      expect((await call<Page>(reader, name, older)).notes).toHaveLength(1);
      await call(reader, name, { ...owner, expected_note_count: 12 });
    }
  });

  it("keeps a scoped search usable after another team's matching notes change", async () => {
    const [reader, writer] = clients, actor_id = "worker", ledger_id = ledger;
    await reader.listTools();
    const teams = [];
    for (const name of ["A", "B"]) {
      const { list_id } = createList(db, { ledger_id, name, actor_id });
      const { queue_id } = createQueue(db, { ledger_id, name, actor_id, mode: "fifo" }).queue;
      const tasks = [], items = [];
      for (let i = 0; i < 2; i++) {
        const request_id = name + i;
        const task = addListItem(db, { list_id, actor_id, content: "x".repeat(10000) }).item_id;
        const item = enqueueQueueItem(db, { queue_id, actor_id, content: "Review", request_id }).item.item_id;
        await call(writer, "append_task_note", { ledger_id, item_id: task, ...note, request_id });
        await call(writer, "append_queue_item_note", { queue_id, item_id: item, ...note, request_id });
        tasks.push(task);
        items.push(item);
      }
      teams.push({ list_id, queue_id, tasks, items });
    }
    const [a, b] = teams;
    for (const [name, field, key, filter, append, other] of [
      ["search_tasks", "list_id", "tasks", { query: "staged", max_bytes: 4096 }, "append_task_note", { ledger_id }],
      ["find_queue_items", "queue_id", "items", { note_query: "staged" }, "append_queue_item_note", { queue_id: b.queue_id }],
    ] as const) {
      type Results = { next_cursor: string | null; tasks: { item_id: string }[]; items: { item_id: string }[] };
      const args = { ...filter, ledger_ids: [ledger_id], noted_since: "2020-01-01T00:00:00Z", limit: 1, [field]: a[field] };
      const first = await call<Results>(reader, name, args);
      expect(first).toMatchObject({ total: 2, next_cursor: expect.any(String), [key]: [{ [field]: a[field], matching_note_id: expect.any(String) }] });
      if (key === "tasks") expect(first.tasks[0]).toMatchObject({ truncated: true, note_count: 1, attachment_count: 1 });
      const next = { ...args, cursor: first.next_cursor };
      expect(error(await reader.callTool({ name, arguments: { ...next, [field]: b[field] } })).code).toBe("CURSOR_MISMATCH");
      await call(writer, append, { ...note, ...other, item_id: b[key][0], request_id: "later" });
      const second = await call<Results>(reader, name, next);
      expect(second.next_cursor).toBeNull();
      expect([first[key][0].item_id, second[key][0].item_id].sort()).toEqual(a[key].sort());
    }
  });

  it("rejects removal after late notes or other evidence without changing the task or history", async () => {
    const [reader, writer] = clients, actor_id = "reader", ledger_id = ledger;
    await reader.listTools();
    const { list_id } = createList(db, { ledger_id, actor_id, name: "Review" });
    const { item_id } = addListItem(db, { list_id, actor_id, content: "Check results" });
    const owner = { ledger_id, item_id };
    const { list_revision } = await call<{ list_revision: number }>(reader, "get_list_item", { item_id });
    const args = (counts: object) => ({ item_id, actor_id, expected_owner: { list_id, list_revision, ...counts } });
    const reject = async (counts: object) => error(await reader.callTool({ name: "remove_list_item", arguments: args(counts) }));
    const saved = await call<Receipt>(writer, "append_task_note", { ...owner, ...note });
    expect(await reject({ note_count: 0 })).toMatchObject({ code: "EVIDENCE_CHANGED", field: "expected_owner", note_count: 1 });
    await call(writer, "add_attachment", { ...owner, name: "Trace", content: "new", actor_id: "writer" });
    expect(await reject({ note_count: 1, attachment_count: 1 })).toMatchObject({ code: "EVIDENCE_CHANGED", attachment_count: 2 });
    expect(await call(reader, "list_work_history", owner)).toMatchObject({ events: [{ event_type: "created" }] });
    expect(await call(reader, "get_list_item", { item_id })).toMatchObject({ list_revision, item: { note_count: 1, attachment_count: 2 } });
    expect(await call(reader, "remove_list_item", args({ note_count: 1, attachment_count: 2 }))).toEqual({ removed: true });
    expect(await call(reader, "list_attachments", owner)).toMatchObject({ total: 2 });
    expect(await call(reader, "read_attachment", { attachment_id: saved.note_id })).toMatchObject({ value: note.text });
  });

  it("agrees on task note instants across offsets, ties, paging and prior work", async () => {
    const [reader, writer] = clients, actor_id = "reader", ledger_id = ledger;
    await reader.listTools();
    const { list_id } = createList(db, { ledger_id, actor_id, name: "Handoffs" });
    const { item_id } = addListItem(db, { list_id, actor_id, content: "Instructions" });
    const add = async (time: string, text: string) => {
      const { note_id } = await call<Receipt>(writer, "append_task_note", { ledger_id, item_id, actor_id, request_id: text, text });
      db.prepare("UPDATE attachments SET created_at=? WHERE id=?").run(time, note_id);
      return note_id;
    };
    const early = await add("2026-11-01T10:00:00+02:00", "handoff run");
    const latest = await add("2026-11-01T09:00:00Z", "handoff stop");
    const middle = [];
    for (let i = 9; i >= 2; i--) middle.push(await add(`2026-11-01T08:0${i}:00Z`, "middle " + i));
    const tied = [await add("2026-11-01T08:01:00Z", "tie A"), await add("2026-11-01T07:01:00-01:00", "tie B")].sort().reverse();
    const ledger_ids = [ledger_id];
    for (const filter of [{}, { noted_since: "2026-11-01T08:00:00Z" }]) {
      expect(await call(reader, "search_tasks", { ledger_ids, query: "handoff", ...filter }))
        .toMatchObject({ tasks: [{ matching_note_id: latest }] });
    }
    expect(await call(reader, "search_prior_work", { ledger_ids, questions: ["handoff run"] }))
      .toMatchObject({ results: [{ notes: { latest_id: latest, match_id: early, newer_than_match: 11 } }] });
    const unknown = await add("unknown", "undated");
    const first = await call<Page>(reader, "get_list_item", { item_id });
    expect(first.next_before_note_id).toBe(tied[0]);
    const second = await call<Page>(reader, "get_list_item", { item_id, before_note_id: first.next_before_note_id });
    expect(second.next_before_note_id).toBeNull();
    expect([...first.notes, ...second.notes].map(n => n.note_id)).toEqual([latest, ...middle, ...tied, early, unknown]);
    expect((await call<Page>(reader, "get_list_item", { item_id, before_note_id: unknown })).notes).toEqual([]);
  });

  it("checks late task evidence across the whole batch and finds the newest qualifying note", async () => {
    const [worker, reviewer] = clients, actor_id = "worker", ledger_id = ledger;
    await worker.listTools();
    const { list_id } = createList(db, { ledger_id, name: "Review", actor_id });
    const item_ids = ["First", "older instruction"].map(content => addListItem(db, { list_id, content, actor_id }).item_id);
    const item_id = item_ids[1], target = { ledger_id, item_id };
    const { list_revision } = await call<{ list_revision: number }>(worker, "get_list_item", { item_id });
    const expected_items = item_ids.map(item_id => ({ item_id, list_id, list_revision, note_count: 0, attachment_count: 0 }));
    const args = { item_ids, actor_id, expected_items }, name = "mark_list_items_done";
    const first = await call<Receipt>(reviewer, "append_task_note", { ...target, ...note, text: "Older match" });
    db.prepare("UPDATE attachments SET created_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", first.note_id);
    const last = await call<Receipt>(reviewer, "append_task_note", { ...target, ...note, text: "Newer match", request_id: "review-2" });
    const search = { ledger_ids: [ledger_id], query: "MATCH" };
    for (const filter of [search, { ...search, noted_since: last.created_at }, { noted_since: last.created_at }]) {
      expect(await call(worker, "search_tasks", filter)).toMatchObject({ total: 1, tasks: [{ matching_note_id: last.note_id }] });
    }
    expect(await call(worker, "search_tasks", { query: "older", noted_since: last.created_at })).toMatchObject({ total: 0 });
    expect(error(await worker.callTool({ name: "search_tasks", arguments: { search_notes: false, noted_since: last.created_at } })).code).toBe("INVALID_FILTER");
    expected_items[1].attachment_count = 2;
    expect(error(await worker.callTool({ name, arguments: args })).code).toBe("EVIDENCE_CHANGED");
    expected_items[1].note_count = 2;
    await call(reviewer, "add_attachment", { ...target, name: "log", actor_id, content: "Trace" });
    expect(error(await worker.callTool({ name, arguments: args })).code).toBe("EVIDENCE_CHANGED");
    expect(await call(worker, "list_items", { list_id, status: "pending" })).toMatchObject({ total: 2 });
    expected_items[1].attachment_count = 3;
    expect(await call(worker, name, args)).toMatchObject({ marked_done: 2 });
  });

  it("reads a match by owner, filters the same reply by time and guards queue completion and triage", async () => {
    const [worker, other] = clients, actor_id = "worker", model = "test/model";
    await worker.listTools();
    const { queue_id } = createQueue(db, { ledger_id: ledger, actor_id, mode: "fifo", name: "Review" }).queue;
    const { item_id } = enqueueQueueItem(db, { queue_id, request_id: "add", actor_id, content: "Check" }).item;
    const queue = { queue_id, item_id };
    const held = reservation(await call<Taken>(worker, "take_queue_item", { queue_id, actor_id, request_id: "take" }));
    const { feedback_id } = await call<{ feedback_id: string }>(worker, "report_mcp_feedback",
      { actor_id, model, title: "Check", description: "Original", kind: "feature", request_id: "report" });
    const ticket = { feedback_id }, read = "read_follow_up_note";
    const finish = "finish_queue_item", triage = "triage_mcp_feedback";
    const decision = { ...ticket, status: "accepted", actor_id, model, expected_revision: 1, reason: "Reviewed" };
    for (const [append, search, owner, scope, key] of [
      ["append_queue_item_note", "find_queue_items", queue, { reserved_by: actor_id }, "items"],
      ["append_mcp_feedback_note", "list_mcp_feedback", { ...ticket, model }, { kind: "feature" }, "feedback"],
    ] as const) {
      const parent = key === "items" ? queue : ticket;
      const old = await call<Receipt>(other, append, { ...owner, ...note, text: "older" });
      db.prepare("UPDATE ledger_record_notes SET created_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", old.note_id);
      const { note_id, created_at } = await call<Receipt>(other, append, { ...owner, ...note, request_id: "latest" });
      const recent = { ...scope, noted_since: created_at };
      expect(await call(worker, search, { ...scope, noted_since: "9999-12-31T23:59:59-01:00" })).toMatchObject({ [key]: [] });
      expect(await call(worker, search, { ...scope, noted_since: "0000-01-01T00:00:00+01:00" }))
        .toMatchObject({ [key]: [{ matching_note_id: note_id }] });
      expect(await call(worker, search, recent)).toMatchObject({ [key]: [{ ...parent, matching_note_id: note_id }] });
      expect(await call(worker, search, { ...recent, note_query: "OLDER" })).toMatchObject({ [key]: [] });
      expect(await call(worker, search, { ...recent, note_query: "staged" })).toMatchObject({ [key]: [{ matching_note_id: note_id }] });
      expect(await call(worker, read, { ...parent, note_id })).toMatchObject({ text: note.text, note_id, created_at, ...(key === "feedback" && { model }) });
      const wrong = key === "items" ? { ...queue, queue_id: "different" } : queue;
      expect(error(await worker.callTool({ name: read, arguments: { ...wrong, note_id } })).code).toBe("NOTE_NOT_FOUND");
      expect(error(await worker.callTool({ name: read, arguments: { ...ticket, ...queue, note_id } })).code).toBe("INVALID_FILTER");
    }
    expect(error(await worker.callTool({ name: finish, arguments: { ...held, expected_note_count: 0 } })).code).toBe("EVIDENCE_CHANGED");
    expect(error(await worker.callTool({ name: triage, arguments: { ...decision, expected_note_count: 1 } })).code).toBe("EVIDENCE_CHANGED");
    expect(await call(worker, finish, { ...held, expected_note_count: 2 })).toMatchObject({ changed: true });
    expect(await call(worker, triage, { ...decision, expected_note_count: 2 })).toMatchObject({ changed: true, revision: 2 });
    await call(other, "append_queue_item_note", { ...queue, ...note, request_id: "correction" });
    expect(await call(worker, finish, { ...held, expected_note_count: 2 })).toMatchObject({ changed: false });
  });

  it("finds completed task notes through ordinary reads and searches without rewriting the completion", async () => {
    const [writer, reader] = clients, actor_id = "worker", ledger_id = ledger;
    await reader.listTools();
    const { list_id } = createList(db, { ledger_id, name: "Tasks", actor_id });
    const { item_id } = addListItem(db, { list_id, content: "Verify import", actor_id });
    const target = { ledger_id, item_id };
    await call(writer, "add_attachment", { ...target, actor_id, name: "trace", content: "private trace" });
    await call(writer, "add_attachment", { ...target, actor_id, name: "legacy", content: "old follow-up", metadata: { role: "note" } });
    await call(writer, "mark_list_items_done", { item_ids: [item_id], actor_id, resolution: { passed: true } });
    const before = await call<{ list_revision: number }>(reader, "get_list_item", { item_id });
    const history = await call(reader, "list_work_history", target);
    const args = { ...target, ...note };
    const saved = await retry("append_task_note", args);
    const count = { item_id, note_count: 2, attachment_count: 3 };
    const detail = await call<Page>(reader, "get_list_item", { item_id });
    expect(detail).toMatchObject({ list_revision: before.list_revision, item: { ...count, status: "done", resolution: { passed: true } } });
    expect(detail.notes).toHaveLength(2);
    expect(detail.notes).toContainEqual({ note_id: saved.note_id, created_at: saved.created_at, actor_id: note.actor_id, text: note.text });
    expect(await call(reader, "list_items", { list_id })).toMatchObject({ items: [count] });
    expect(await call(reader, "get_list_tree", { ledger_id })).toMatchObject({ entries: [{ entry_kind: "list" }, { item: count }] });
    expect(await call(reader, "list_work_history", target)).toEqual(history);
    const query = { query: "STAGED INPUT", status: "done", max_bytes: 1000 };
    expect(await call(reader, "search_tasks", query)).toMatchObject({ total: 1, tasks: [{ ...count, matching_note_id: saved.note_id }] });
    expect(await call(reader, "search_tasks", { ...query, search_notes: false })).toMatchObject({ total: 0 });
    expect(await call(reader, "search_tasks", { query: "private trace" })).toMatchObject({ total: 0 });
    expect(await call(reader, "search_tasks", { query: "old follow-up" })).toMatchObject({ total: 1 });
    expect(await call(reader, "read_attachment", { attachment_id: saved.note_id })).toMatchObject({ value: note.text });
    await call(writer, "close_ledger", { ledger_id });
    const prior = { ledger_ids: [ledger_id], questions: ["STAGED INPUT"] };
    expect(await call(reader, "search_prior_work", prior)).toMatchObject({ total: 1, results: [
      { record_id: item_id, notes: { total: 2, match_id: saved.note_id },
        excerpts: expect.arrayContaining([expect.objectContaining({ reader: "read_attachment", note_id: saved.note_id })]) },
    ] });
    expect(await call(reader, "search_prior_work", { ...prior, search_task_notes: false })).toMatchObject({ total: 0 });
    expect(await call(reader, "append_task_note", args)).toEqual(saved);
    expect(error(await writer.callTool({ name: "append_task_note", arguments: { ...args, request_id: "new" } })).code).toBe("LEDGER_CLOSED");
    expect(await call(reader, "get_list_item", { item_id })).toEqual(detail);
  });

  it("pages task notes across moves, including existing long attachments, and replays only in the original ledger", async () => {
    const [writer, reader] = clients, actor_id = "worker";
    await reader.listTools();
    const target = createLedger(db, { project_key: "queue-sdk", repo_path: join(work, "project"), name: "target" }).ledger_id;
    const list_id = createList(db, { ledger_id: ledger, name: "Source", actor_id }).list_id;
    const target_list_id = createList(db, { ledger_id: target, name: "Target", actor_id }).list_id;
    const { item_id } = addListItem(db, { list_id, content: "Test move", actor_id });
    const owner = { ledger_id: ledger, item_id }, args = { ...owner, ...note };
    expect(await call(reader, "list_attachments", owner)).toEqual({ total: 0, returned: 0, next_cursor: null, attachments: [] });
    const saved = await call<Receipt>(writer, "append_task_note", args);
    for (let i = 0; i < 9; i++) await call(writer, "append_task_note", { ...args, request_id: "more-" + i });
    const long = await call<{ attachment_id: string }>(writer, "add_attachment", {
      ...owner, actor_id, metadata: { role: "note" }, name: "Long", content: "x".repeat(4096) + "tail",
    });
    const page = await call<Page>(reader, "get_list_item", { item_id });
    expect(page.notes).toHaveLength(10);
    expect(page.notes).toContainEqual(expect.objectContaining({ note_id: long.attachment_id, next_offset: 4096 }));
    expect(await call(reader, "read_attachment", { attachment_id: long.attachment_id, offset: 4096 })).toMatchObject({ value: "tail" });
    const first = await call<{ next_cursor: string }>(reader, "list_attachments", { ...owner, limit: 1 });
    expect(first.next_cursor).toBeTruthy();
    await call(writer, "move_item_across_ledgers", { item_id, source_list_id: list_id, target_list_id,
      expected_source_revision: 2, expected_target_revision: 1, actor_id });
    expect(error(await reader.callTool({ name: "list_attachments", arguments: { ...owner, cursor: first.next_cursor } })))
      .toMatchObject({ code: "CURSOR_STALE" });
    const moved = error(await reader.callTool({ name: "list_attachments", arguments: owner }));
    expect(moved).toMatchObject({ code: "ITEM_MOVED", current_ledger_id: target, current_list_id: target_list_id, retry: "after_refresh" });
    expect(await call(reader, "list_attachments", { ledger_id: moved.current_ledger_id, item_id }))
      .toMatchObject({ total: 11, attachments: expect.arrayContaining([expect.objectContaining({ attachment_id: saved.note_id })]) });
    const last = await call<Page>(reader, "get_list_item", { item_id, before_note_id: page.next_before_note_id });
    expect(last).toMatchObject({ ledger_id: target, next_before_note_id: null, item: { note_count: 11 } });
    const ids = [...page.notes, ...last.notes].map(n => n.note_id);
    expect(ids).toHaveLength(11);
    expect(new Set(ids).size).toBe(11);
    expect(ids).toContain(saved.note_id);
    for (const closed of [false, true]) {
      if (closed) await call(writer, "close_ledger", { ledger_id: ledger, actor_id });
      expect(await call(reader, "append_task_note", args)).toEqual(saved);
      for (const [name, input] of [
        ["append_task_note", { ...args, request_id: "wrong-owner" }],
        ["add_attachment", { ...owner, name: "trace", content: "moved", actor_id }],
      ] as const) {
        expect(error(await reader.callTool({ name, arguments: input }))).toMatchObject({
          code: "ATTACHMENT_OWNER_MISMATCH", retry: "after_refresh", field: "item_id",
          current_ledger_id: target, current_list_id: target_list_id, suggested_tools: ["get_list_item"],
        });
      }
    }
    expect(await call(reader, "list_attachments", { ledger_id: target, item_id })).toMatchObject({ total: 11 });
    expect(await call(reader, "search_tasks", { ledger_ids: [ledger], query: note.text })).toMatchObject({ total: 0 });
    expect(await call(reader, "search_tasks", { ledger_ids: [target], query: note.text })).toMatchObject({ total: 1, tasks: [{ item_id, note_count: 11 }] });
    const prior = { ledger_ids: [ledger, target], questions: [note.text] };
    expect(await call(reader, "search_prior_work", prior)).toMatchObject({ total: 1 });
    await call(writer, "remove_list_item", { item_id, actor_id });
    expect(await call(reader, "search_tasks", { ledger_ids: prior.ledger_ids, query: note.text })).toMatchObject({ total: 0 });
    expect(await call(reader, "search_prior_work", prior)).toMatchObject({ total: 0 });
    const history = await call<{ events: { event_type: string; ledger_id: string }[] }>(reader, "list_work_history", owner);
    const removed = history.events.at(-1)!;
    expect(removed).toMatchObject({ event_type: "removed", ledger_id: target });
    const recovery = { removed: true, last_ledger_id: target };
    expect(await call(reader, "list_attachments", owner)).toMatchObject({ total: 0, attachments: [], ...recovery });
    expect(await call(reader, "append_task_note", args)).toEqual(saved);
    for (const [name, input] of [
      ["get_list_item", { item_id }],
      ["read_list_item_field", { item_id, field_path: ["content"] }],
      ["remove_list_item", { item_id, actor_id }],
      ["edit_task", { item_id, list_id: target_list_id, expected_list_revision: 2, actor_id, content: "changed" }],
      ["append_task_note", { ...args, ledger_id: target, request_id: "after-removal" }],
      ["search_prior_work", { ledger_ids: [target], seed: { ledger_id: target, kind: "item", record_id: item_id } }],
    ] as const) {
      expect(error(await reader.callTool({ name, arguments: input }))).toMatchObject({
        ...recovery, code: "ITEM_NOT_FOUND", field: name === "search_prior_work" ? "record_id" : "item_id",
        retry: "never", suggested_tools: ["list_work_history", "list_attachments"],
      });
    }
    const missing = error(await reader.callTool({ name: "get_list_item", arguments: { item_id: "I-unknown" } }));
    expect(missing).toMatchObject({ code: "ITEM_NOT_FOUND", retry: "after_refresh" });
    expect(missing).not.toHaveProperty("removed");
    const retained = await call<{ attachments: { attachment_id: string; metadata: { role: string } }[] }>(
      reader, "list_attachments", { ledger_id: removed.ledger_id, item_id });
    const attachment = retained.attachments.find(a => a.attachment_id === saved.note_id);
    expect(attachment?.metadata.role).toBe("note");
    expect(await call(reader, "read_attachment", { attachment_id: attachment!.attachment_id })).toMatchObject({ value: note.text });
  });

  it("matches literal note text once per entry and binds both searches to their note filters", async () => {
    const [writer, reader] = clients, actor_id = "lead", model = "test/model", ledger_id = ledger;
    await reader.listTools();
    const { queue_id } = createQueue(db, { ledger_id, name: "Check", mode: "fifo", actor_id }).queue;
    const filters = { note_query: "RETRY %_\u03c2", limit: 1 };
    const text = "Retry %_\u03a3 in the client";
    const queue = "find_queue_items", tickets = "list_mcp_feedback";
    expect(await call(reader, queue, filters)).toMatchObject({ total: 0 });
    expect(await call(reader, tickets, filters)).toMatchObject({ feedback: [] });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='ledger_record_notes'").get()).toBeUndefined();
    const ids: string[] = [], feedback: string[] = [], matches: string[] = [], replies: string[] = [];
    for (const request_id of ["first", "second", "third"]) {
      const item_id = enqueueQueueItem(db, { queue_id, actor_id, content: text, request_id }).item.item_id;
      const { feedback_id } = await call<{ feedback_id: string }>(writer, "report_mcp_feedback",
        { actor_id, model, request_id, kind: "bug", title: "Failure", description: request_id });
      ids.push(item_id);
      feedback.push(feedback_id);
      for (const key of ["old", "new"]) {
        const message = { actor_id, request_id: key, text: request_id === "third" ? "Retry XX\u03a3" : text };
        const entry = await call<Receipt>(writer, "append_queue_item_note", { queue_id, item_id, ...message });
        const reply = await call<Receipt>(writer, "append_mcp_feedback_note", { model, feedback_id, ...message });
        if (key === "new") { matches.push(entry.note_id); replies.push(reply.note_id); }
      }
    }
    const scope = { ...filters, ledger_ids: [ledger_id], state: "waiting" };
    const page = await call<{ next_cursor: string }>(reader, queue, scope);
    expect(page).toMatchObject({ total: 2, items: [{ item_id: ids[0], note_count: 2, matching_note_id: matches[0] }] });
    expect(await call(reader, queue, { ...scope, cursor: page.next_cursor })).toMatchObject({
      items: [{ item_id: ids[1], matching_note_id: matches[1] }], next_cursor: null });
    expect(await call(reader, queue, { ...scope, state: "done" })).toMatchObject({ total: 0 });
    expect(await call(reader, queue, {})).toMatchObject({ total: 3 });
    expect(await call(reader, tickets, { query: filters.note_query })).toMatchObject({ feedback: [] });
    expect(await call(reader, tickets, { ...filters, query: "FIRST", kind: "bug" })).toMatchObject({
      feedback: [{ feedback_id: feedback[0], note_count: 2, matching_note_id: replies[0] }], next_cursor: null });
    const listed = await call<{ next_cursor: string }>(reader, tickets, filters);
    expect(listed).toMatchObject({ feedback: [{ feedback_id: feedback[1], matching_note_id: replies[1] }] });
    expect(await call(reader, tickets, { ...filters, cursor: listed.next_cursor })).toMatchObject({
      feedback: [{ feedback_id: feedback[0], matching_note_id: replies[0] }], next_cursor: null });
    for (const [name, args, cursor] of [[queue, scope, page.next_cursor], [tickets, filters, listed.next_cursor]] as const) {
      expect(cursor).toBeTruthy();
      expect(error(await reader.callTool({ name, arguments: { ...args, note_query: "other", cursor } })).code).toBe("CURSOR_MISMATCH");
      for (const note_query of [" ", null, "x".repeat(257)]) {
        expect((await reader.callTool({ name, arguments: { note_query } })).isError).toBe(true);
      }
    }
    await call(writer, "append_queue_item_note", { queue_id, item_id: ids[0], ...note });
    await call(writer, "append_mcp_feedback_note", { feedback_id: feedback[0], model, ...note });
    expect(error(await reader.callTool({ name: queue, arguments: { ...scope, cursor: page.next_cursor } })).code).toBe("CURSOR_STALE");
    expect(error(await reader.callTool({ name: tickets, arguments: { ...filters, cursor: listed.next_cursor } })).code).toBe("CURSOR_STALE");
  });

  it("keeps a finished queue result while exposing corrections and invalidating previous listings once", async () => {
    const [writer, reader] = clients, actor_id = "worker", ledger_id = ledger;
    await reader.listTools();
    const { queue_id } = createQueue(db, { ledger_id, name: "Check", mode: "fifo", actor_id }).queue;
    const add = (request_id: string) => enqueueQueueItem(db, { queue_id, request_id, actor_id, content: request_id }).item.item_id;
    const item_id = add("first"), other = add("second");
    const take = (request_id: string) => call<Taken>(writer, "take_queue_item", { queue_id, actor_id, request_id });
    const held = reservation(await take("claim"));
    const result = { verdict: "passed" };
    await call(writer, "finish_queue_item", { ...held, result });
    const listing = await call<{ next_cursor: string; queue: { revision: number } }>(reader, "list_queue_items", { queue_id, limit: 1 });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='ledger_record_notes'").get()).toBeUndefined();
    const args = { queue_id, item_id, ...note };
    const saved = await retry("append_queue_item_note", args);
    expect(error(await reader.callTool({ name: "list_queue_items", arguments: { queue_id, cursor: listing.next_cursor } })).code).toBe("CURSOR_STALE");
    expect(await call(reader, "get_queue_item", { queue_id, item_id })).toMatchObject({
      queue: { revision: listing.queue.revision + 1 }, item: { result, state: "done", note_count: 1 },
      notes: [{ note_id: saved.note_id, actor_id: note.actor_id, text: note.text }],
    });
    expect(await call(reader, "list_queue_items", { queue_id, state: "done" })).toMatchObject({ items: [{ item_id, note_count: 1, result }] });
    expect(await call(reader, "find_queue_items", { state: "done" })).toMatchObject({ items: [{ item_id, note_count: 1 }] });
    expect(error(await writer.callTool({ name: "finish_queue_item", arguments: { ...held, result: "changed" } })).code).toBe("RESULT_ALREADY_FINAL");
    expect(error(await reader.callTool({ name: "get_queue_item", arguments: { queue_id, item_id: other, before_note_id: saved.note_id } })).code).toBe("INVALID_CURSOR");
    const second = reservation(await take("claim2"));
    await call(reader, "append_queue_item_note", { ...args, item_id: other });
    await call(writer, "finish_queue_item", second);
    await call(writer, "close_ledger", { ledger_id });
    expect(await call(reader, "append_queue_item_note", args)).toEqual(saved);
    expect(error(await writer.callTool({ name: "append_queue_item_note", arguments: { ...args, request_id: "new" } })).code).toBe("LEDGER_CLOSED");
    expect(await call(reader, "get_queue_item", { queue_id, sequence: 1 })).toMatchObject({ item: { note_count: 1, result } });
  });

  it("answers needs_info without triage, pages older replies and preserves attribution and original history", async () => {
    const [writer, reader] = clients;
    await reader.listTools();
    const author = { actor_id: "reporter", model: "test/model" };
    const report = { ...author, kind: "feature", title: "Improve tool", description: "Original", request_id: "submit" };
    const { feedback_id } = await call<{ feedback_id: string }>(writer, "report_mcp_feedback", report);
    const triage = { feedback_id, status: "needs_info", actor_id: "maintainer", model: "test/other", expected_revision: 1, reason: "Which input?" };
    await call(reader, "triage_mcp_feedback", triage);
    const before = await call<{ history: unknown }>(reader, "get_mcp_feedback", { feedback_id });
    const name = "append_mcp_feedback_note", args = { feedback_id, ...note, ...author };
    expect(error(await writer.callTool({ name, arguments: { ...args, feedback_id: "missing" } })).code).toBe("FEEDBACK_NOT_FOUND");
    await call(writer, "report_mcp_feedback", { ...report, request_id: "second" });
    const listing = await call<{ next_cursor: string }>(reader, "list_mcp_feedback", { limit: 1 });
    for (const text of [" ", null, "x".repeat(4097)]) {
      expect((await writer.callTool({ name, arguments: { ...args, text } })).isError).toBe(true);
    }
    const saved = await retry(name, args);
    expect(await call(reader, "get_mcp_feedback", { feedback_id })).toMatchObject({
      description: "Original", status: "needs_info", revision: 2, history: before.history, note_count: 1,
      notes: [{ ...author, text: note.text, note_id: saved.note_id }], next_before_note_id: null,
    });
    expect(error(await reader.callTool({ name: "list_mcp_feedback", arguments: { cursor: listing.next_cursor } })).code).toBe("CURSOR_STALE");
    expect(await call(reader, "list_mcp_feedback", { status: "needs_info" })).toMatchObject({ feedback: [{ feedback_id, note_count: 1 }] });
    for (let i = 0; i < 10; i++) await call(writer, name, { ...args, request_id: "reply" + i, text: "detail " + i });
    const first = await call<Page>(reader, "get_mcp_feedback", { feedback_id });
    expect(first.notes.map(n => n.text)).toEqual(Array.from({ length: 10 }, (_, i) => "detail " + (9 - i)));
    expect(await call(reader, "list_mcp_feedback", { note_query: "STAGED", status: "needs_info" }))
      .toMatchObject({ feedback: [{ feedback_id, matching_note_id: saved.note_id, note_count: 11 }] });
    await call(writer, name, { ...args, request_id: "later", text: "x".repeat(4096) });
    expect(await call(reader, "get_mcp_feedback", { feedback_id, before_note_id: first.next_before_note_id })).toMatchObject({
      history: before.history, notes: [{ note_id: saved.note_id }], next_before_note_id: null,
    });
    await call(reader, "triage_mcp_feedback", { ...triage, expected_revision: 2, status: "accepted", reason: "Confirmed" });
    expect(await call(writer, name, args)).toEqual(saved);
    expect(await call(reader, "get_mcp_feedback", { feedback_id })).toMatchObject({ status: "accepted", revision: 3, note_count: 12 });
  });
});

describe("compiled queue MCP tools", () => {
  it("bounds task titles on links, legacy retries and queue reads while preserving full task content", async () => {
    const client = clients[0], actor_id = "dispatcher", ledger_id = ledger;
    const list_id = createList(db, { ledger_id, name: "Tasks", actor_id }).list_id;
    const task = (content: string) => ({ kind: "item" as const, ledger_id,
      record_id: addListItem(db, { list_id, actor_id, content }).item_id });
    const content = "\n   \r\n" + " ".repeat(260) + "Investigate\r\n" + "details".repeat(4000);
    const left = task("placeholder"), right = task("a".repeat(239) + "\uD834\uDD1E");
    const taskId = left.record_id;
    const { list_revision } = await call<{ list_revision: number }>(client, "get_list_item", { item_id: taskId });
    await call(client, "edit_task", { actor_id, item_id: taskId, list_id, expected_list_revision: list_revision, content });
    const list = await call<{ items: unknown[] }>(client, "list_items", { list_id, max_bytes: 4096 });
    expect(list.items).toContainEqual(expect.objectContaining({ item_id: taskId, content: "Investigate", content_truncated: true }));
    const work = await call<{ records: unknown[] }>(client, "remaining_work", { ledger_id, max_bytes: 4096 });
    expect(work.records).toContainEqual(expect.objectContaining({ record_id: taskId, title: "Investigate", title_truncated: true }));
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
  it("warns a released worker that a fresh take can select a different entry", async () => {
    const queue_id = createQueue(db, { ledger_id: ledger, name: "Redispatch", mode: "lifo", actor_id: "manager" }).queue.queue_id;
    const original = enqueueQueueItem(db, { queue_id, request_id: "first", actor_id: "manager", content: "First" }).item;
    const args = { queue_id, actor_id: "worker", request_id: "review" };
    const first = await call<Taken>(clients[0], "take_queue_item", args);
    expect(first.item?.item_id).toBe(original.item_id);
    await call(clients[1], "release_queue_item", { ...reservation(first), actor_id: "manager" });
    const newer = enqueueQueueItem(db, { queue_id, request_id: "next", actor_id: "manager", content: "Next" }).item;
    expect(error(await clients[0].callTool({ name: "finish_queue_item", arguments: reservation(first) })))
      .toMatchObject({ code: "CLAIM_RELEASED", error: expect.stringMatching(/different entry.*claim\.state=reserved.*item\.item_id/) });
    expect(await call(clients[0], "take_queue_item", { ...args, request_id: "fresh" }))
      .toMatchObject({ claim: { state: "reserved" }, item: { item_id: newer.item_id } });
    expect(await call(clients[0], "take_queue_item", args))
      .toMatchObject({ replayed: true, claim: { state: "released" }, item: { item_id: original.item_id, state: "waiting" } });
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
