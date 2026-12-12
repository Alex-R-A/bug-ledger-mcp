import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger } from "../src/ops.js";

let work: string, project: string, database: string, db: Db, ledger: string;
let client: Client | undefined;
const actor = "legacy-work-id-fixture", at = "2026-01-01T00:00:00.000Z";
type Item = { item_id: string; list_id: string; content: string; status: string; tags: string[]; data: unknown };
type ItemRead = { ledger_id: string; list_revision: number; item: Item };
type ItemPage = { list: { list_id: string; revision: number }; items: Item[]; total: number; next_cursor: string | null };
type History = { events: { subject_id: string; subject_kind: string; event_type: string }[] };

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-work-input-")));
  project = join(work, "project"); mkdirSync(project);
  database = join(work, "ledger.db"); db = openDb(database);
  ledger = createLedger(db, { project_key: "legacy-work-input", repo_path: project, name: "fixture" }).ledger_id;
});
afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    if (db?.open) db.close();
    rmSync(work, { recursive: true, force: true });
  }
});

function list(id: string, name = "legacy", ledgerId = ledger) {
  db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES(?,?,?,?,?)").run(id, ledgerId, name, actor, at);
}
function task(id: string, listId: string, content = "original legacy instructions") {
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,data_json,position,status,created_by,created_at)
    VALUES(?,?,'task',?,?,1000,'pending',?,?)`).run(id, listId, content, '{"programme":"legacy payload"}', actor, at);
}
function nested() {
  list("L-root", "root"); list("", "nested");
  db.prepare("UPDATE lists SET parent_item_id='' WHERE id=''").run();
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,created_by,created_at,child_list_id)
    VALUES('','L-root','list','nested',1000,?,?,'')`).run(actor, at);
  task("I-leaf", "");
}
async function connect() {
  client = new Client({ name: "legacy-work-input", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
}
async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
function state() {
  return ["ledgers", "lists", "list_items", "work_events", "attachments", "record_links", "queues", "queue_items", "queue_claims"]
    .map(table => ({ table, rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all() }));
}
async function rejected(name: string, args: Record<string, unknown>, field?: string) {
  const before = state(), result = await client!.callTool({ name, arguments: args });
  expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  if (field) expect(JSON.stringify(result.content)).toContain(field);
  expect(state()).toEqual(before);
}

describe("exact legacy work IDs through MCP", () => {
  it("addresses escaped surrogate JSON keys literally in both bounded field readers", async () => {
    list(""); task("", "");
    const data = JSON.stringify({ "\ud800": "high surrogate key", "\udfff": "low surrogate key" });
    db.prepare("UPDATE list_items SET data_json=? WHERE id=''").run(data);
    writeFileSync(join(project, "fixture.ts"), "export const value = 1;\n");
    const bug = addBug(db, { ledger_id: ledger, title: "Stored JSON fixture", location: { path: "fixture.ts", start_line: 1 },
      code_path: "Read the value", invariant: "The value must be correct", failure: "The value is wrong", evidence: "Synthetic fixture",
      reproduction: { steps: ["Read the value"], observed: "Wrong value", expected: "Correct value" }, smallest_safe_fix: "Correct the value",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: actor, model: "synthetic/legacy-work-input/1" });
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=?").run(data, ledger);
    await connect();
    for (const [key, value] of Object.entries(JSON.parse(data))) {
      expect(await call("read_list_item_field", { item_id: "", field_path: ["data", key] })).toMatchObject({ value, value_type: "string" });
      expect(await call("read_bug_field", { ledger_id: ledger, bug_id: bug.bug_id, field_path: ["reproduction", key] })).toMatchObject({ value, value_type: "string" });
    }
    expect(db.prepare("SELECT data_json FROM list_items WHERE id=''").get()).toEqual({ data_json: data });
    expect(db.prepare("SELECT reproduction FROM bugs WHERE ledger_id=?").get(ledger)).toEqual({ reproduction: data });
    await rejected("read_list_item_field", { item_id: "", field_path: ["data", null] }, "field_path");
    await rejected("read_bug_field", { ledger_id: ledger, bug_id: bug.bug_id, field_path: ["reproduction", 1] }, "field_path");
  });

  it.each(["", " \t"])("reads and completes task/list ID %j without normalizing either identity", async id => {
    list(id); task(id, id);
    const original = db.prepare("SELECT id,list_id,content,data_json FROM list_items WHERE id=?").get(id);
    await connect();
    expect(await call<ItemRead>("get_list_item", { item_id: id })).toMatchObject({ ledger_id: ledger, item: { item_id: id, list_id: id } });
    expect(await call("read_list_item_field", { item_id: id, field_path: ["data", "programme"] })).toMatchObject({ value: "legacy payload" });
    expect(await call("assign_list_items", { item_ids: [id], assigned_to: "worker", actor_id: actor })).toEqual({ assigned: 1 });
    const current = await call<ItemRead>("get_list_item", { item_id: id });
    await call("set_item_tags", { item_id: id, list_id: id, tags: ["Legacy IDs"], expected_list_revision: current.list_revision, actor_id: actor });
    expect(await call<ItemRead>("get_list_item", { item_id: id })).toMatchObject({ item: { item_id: id, list_id: id, tags: ["legacy_ids"] } });
    expect(await call("mark_list_items_done", { item_ids: [id], actor_id: actor })).toEqual({ marked_done: 1, already_done: 0 });
    expect(await call<ItemRead>("get_list_item", { item_id: id })).toMatchObject({ item: { status: "done" } });
    expect(await call("reopen_list_items", { item_ids: [id], actor_id: actor })).toEqual({ reopened: 1 });
    expect(await call<ItemRead>("get_list_item", { item_id: id })).toMatchObject({ item: { status: "pending" } });
    await call("mark_list_items_done", { item_ids: [id], actor_id: actor });
    const history = await call<History>("list_work_history", { ledger_id: ledger, item_id: id });
    expect(history.events.length).toBeGreaterThan(0);
    expect(history.events.every(event => event.subject_id === id && event.subject_kind === "item")).toBe(true);
    expect(db.prepare("SELECT id,list_id,content,data_json FROM list_items WHERE id=?").get(id)).toEqual(original);
    expect(await call("close_ledger", { ledger_id: ledger })).toMatchObject({ status: "closed" });
  });

  it("removes empty-ID work and retains exact-ID historical membership", async () => {
    list(""); task("", ""); await connect();
    expect(await call("remove_list_item", { item_id: "", actor_id: actor })).toEqual({ removed: true });
    expect(await call("remove_list", { list_id: "", actor_id: actor })).toEqual({ removed: true });
    const history = await call<History>("list_work_history", { ledger_id: ledger, item_id: "" });
    expect(history.events).toHaveLength(1);
    expect(history.events[0]).toMatchObject({ subject_id: "", subject_kind: "item", event_type: "removed" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM lists").get()).toEqual({ count: 0 });
    expect(await call("close_ledger", { ledger_id: ledger })).toMatchObject({ status: "closed" });
  });

  it("distinguishes an empty selected subtree and sibling anchor from omission", async () => {
    list(""); task("", ""); list("L-other", "other"); task("I-other", "L-other"); await connect();
    await call("assign_lists", { list_ids: [""], assigned_to: "lead", actor_id: actor });
    const selected = await call<{ root_list_id: string; entries: { entry_kind: string; list?: { list_id: string }; item?: { list_id: string } }[] }>("get_list_tree", { ledger_id: ledger, root_list_id: "" });
    expect(selected.root_list_id).toBe(""); expect(selected.entries).toHaveLength(2);
    expect(selected.entries.every(entry => (entry.list ?? entry.item)?.list_id === "")).toBe(true);
    const inserted = await call<{ item_id: string }>("add_list_item", { list_id: "", content: "before legacy anchor", before_item_id: "", actor_id: actor });
    const page = await call<ItemPage>("list_items", { list_id: "" });
    expect(page.items.map(item => item.item_id)).toEqual([inserted.item_id, ""]);
    await rejected("add_list_item", { list_id: "", content: "invalid double anchor", before_item_id: "", after_item_id: inserted.item_id, actor_id: actor });
    const original = await call<ItemRead>("get_list_item", { item_id: "" });
    await call("move_list_item", { item_id: "", source_list_id: "", target_list_id: "", before_item_id: inserted.item_id,
      expected_source_revision: original.list_revision, expected_target_revision: original.list_revision, actor_id: actor });
    expect((await call<ItemPage>("list_items", { list_id: "" })).items.map(item => item.item_id)).toEqual(["", inserted.item_id]);
  });

  it("moves an empty-ID task into an empty-ID list while retaining revision guards", async () => {
    list("L-source"); task("", "L-source"); list("", "target"); await connect();
    const current = await call<ItemRead>("get_list_item", { item_id: "" });
    const target = await call<ItemPage>("list_items", { list_id: "" });
    await rejected("move_list_item", { item_id: "", source_list_id: "L-source", target_list_id: "", actor_id: actor }, "expected_source_revision");
    await call("move_list_item", { item_id: "", source_list_id: "L-source", target_list_id: "",
      expected_source_revision: current.list_revision, expected_target_revision: target.list.revision, actor_id: actor });
    expect(await call<ItemRead>("get_list_item", { item_id: "" })).toMatchObject({ item: { item_id: "", list_id: "" } });
  });

  it("moves an empty-ID task across ledgers from an empty-ID source list", async () => {
    list(""); task("", "");
    const other = createLedger(db, { project_key: "legacy-work-input", repo_path: project, name: "other" }).ledger_id;
    list("L-destination", "destination", other); await connect();
    const current = await call<ItemRead>("get_list_item", { item_id: "" });
    const target = await call<ItemPage>("list_items", { list_id: "L-destination" });
    await call("move_item_across_ledgers", { item_id: "", source_list_id: "", target_list_id: "L-destination",
      expected_source_revision: current.list_revision, expected_target_revision: target.list.revision, actor_id: actor });
    expect(await call<ItemRead>("get_list_item", { item_id: "" })).toMatchObject({ ledger_id: other, item: { item_id: "", list_id: "L-destination", data: { programme: "legacy payload" } } });
    const history = await call<History>("list_work_history", { ledger_id: ledger, item_id: "" });
    expect(history.events.some(event => event.event_type === "moved_out")).toBe(true);
    expect(history.events.every(event => event.subject_id === "")).toBe(true);
  });

  it("preserves nonempty nested work and cycle guards when parent and child IDs are empty", async () => {
    nested(); await connect();
    const tree = await call<{ entries: { entry_kind: string; item?: { item_id: string } }[] }>("get_list_tree", { ledger_id: ledger, root_list_id: "L-root" });
    expect(tree.entries).toHaveLength(4);
    expect(tree.entries.some(entry => entry.item?.item_id === "I-leaf")).toBe(true);
    await rejected("remove_list_item", { item_id: "", actor_id: actor });
    const current = await call<ItemRead>("get_list_item", { item_id: "" });
    const child = await call<ItemPage>("list_items", { list_id: "" });
    await rejected("move_list_item", { item_id: "", source_list_id: "L-root", target_list_id: "",
      expected_source_revision: current.list_revision, expected_target_revision: child.list.revision, actor_id: actor });
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("moves the complete empty-ID subtree and propagates later revisions through its empty parent ID", async () => {
    nested();
    const other = createLedger(db, { project_key: "legacy-work-input", repo_path: project, name: "other" }).ledger_id;
    list("L-destination", "destination", other); await connect();
    const leafBefore = db.prepare("SELECT id,list_id,content,data_json FROM list_items WHERE id='I-leaf'").get();
    const current = await call<ItemRead>("get_list_item", { item_id: "" });
    const destination = await call<ItemPage>("list_items", { list_id: "L-destination" });
    await call("move_item_across_ledgers", { item_id: "", source_list_id: "L-root", target_list_id: "L-destination",
      expected_source_revision: current.list_revision, expected_target_revision: destination.list.revision, actor_id: actor });
    expect(db.prepare("SELECT ledger_id,parent_item_id FROM lists WHERE id=''").get()).toEqual({ ledger_id: other, parent_item_id: "" });
    expect(db.prepare("SELECT id,list_id,content,data_json FROM list_items WHERE id='I-leaf'").get()).toEqual(leafBefore);
    const leaf = await call<ItemRead>("get_list_item", { item_id: "I-leaf" });
    expect(leaf.ledger_id).toBe(other);
    const parentBefore = (await call<ItemPage>("list_items", { list_id: "L-destination" })).list.revision;
    await call("set_item_tags", { item_id: "I-leaf", list_id: "", tags: ["after move"], expected_list_revision: leaf.list_revision, actor_id: actor });
    expect((await call<ItemPage>("list_items", { list_id: "L-destination" })).list.revision).toBe(parentBefore + 1);
    await call("remove_list_item", { item_id: "I-leaf", actor_id: actor });
    await call("remove_list_item", { item_id: "", actor_id: actor });
    expect(db.prepare("SELECT id FROM lists WHERE id=''").get()).toBeUndefined();
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("keeps item-owned evidence and references distinct from omitted owners and bug IDs", async () => {
    list(""); task("", ""); task("I-other", ""); await connect();
    const original = db.prepare("SELECT * FROM list_items ORDER BY id").all();
    await call("add_attachment", { ledger_id: ledger, item_id: "", name: "item evidence", content: "kept", actor_id: actor });
    await call("add_attachment", { ledger_id: ledger, name: "ledger evidence", content: "different", actor_id: actor });
    expect(await call("list_attachments", { ledger_id: ledger, item_id: "" })).toMatchObject({ total: 1, attachments: [{ subject_kind: "item", subject_id: "", name: "item evidence" }] });
    expect(await call("list_attachments", { ledger_id: ledger })).toMatchObject({ total: 1, attachments: [{ subject_kind: "ledger", name: "ledger evidence" }] });
    expect(await call("search_attachments", { ledger_ids: [ledger], query: "evidence", owner: { ledger_id: ledger, kind: "item", record_id: "" } }))
      .toMatchObject({ total: 1, attachments: [{ subject_kind: "item", subject_id: "" }] });
    const endpoint = { kind: "item", ledger_id: ledger, record_id: "" };
    await call("add_related_link", { left: endpoint, right: { ...endpoint, record_id: "I-other" }, actor_id: actor });
    expect(await call("list_related_links", endpoint)).toMatchObject({ total: 1 });
    const queue = await call<{ queue: { queue_id: string } }>("create_queue", { ledger_id: ledger, name: "Review", mode: "fifo", actor_id: actor });
    expect(await call("enqueue_queue_item", { queue_id: queue.queue.queue_id, request_id: "legacy-reference", actor_id: actor, reference: endpoint }))
      .toMatchObject({ item: { reference: { kind: "item", ledger_id: ledger, record_id: "", available: true } } });
    await rejected("enqueue_queue_item", { queue_id: queue.queue.queue_id, request_id: "blank-bug", actor_id: actor, reference: { ...endpoint, kind: "bug" } }, "record_id");
    await rejected("list_related_links", { ...endpoint, kind: "bug" }, "record_id");
    expect(db.prepare("SELECT * FROM list_items ORDER BY id").all()).toEqual(original);
  });

  it("reads an intact selected field without parsing unrelated damaged resolution JSON", async () => {
    list(""); task("", "");
    db.prepare("UPDATE list_items SET resolution_json='invalid legacy JSON' WHERE id=''").run();
    const before = state(); await connect();
    await rejected("get_list_item", { item_id: "" }, "INVALID_JSON");
    type Chunk = { value: string; hash: string; next_offset: number | null };
    const first = await call<Chunk>("read_list_item_field", { item_id: "", field_path: ["data", "programme"], max_chars: 7 });
    expect(first).toMatchObject({ value: "legacy ", next_offset: 7 });
    const second = await call<Chunk>("read_list_item_field", { item_id: "", field_path: ["data", "programme"],
      max_chars: 7, offset: first.next_offset, expected_hash: first.hash });
    expect(second).toMatchObject({ value: "payload", hash: first.hash, next_offset: null });
    expect(state()).toEqual(before);
  });

  it.each(["fractional", "large integer"])("pages exact stored %s positions through the compiled MCP", async kind => {
    list(""); task("", ""); task("I-second", ""); task("I-third", "");
    const positions = kind === "fractional" ? [1.5, 2.5, 3.5] : [9007199254740992n, 9007199254740993n, 9007199254740994n];
    const update = db.prepare("UPDATE list_items SET position=? WHERE id=?");
    ["", "I-second", "I-third"].forEach((id, index) => update.run(positions[index], id));
    const before = db.prepare("SELECT id,position FROM list_items ORDER BY position,id").raw().safeIntegers().all();
    await connect();
    const ids: string[] = []; let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
      const page = await call<ItemPage>("list_items", { list_id: "", limit: 1, ...(cursor === undefined ? {} : { cursor }) });
      expect(page).toMatchObject({ total: 3, returned: 1 }); ids.push(page.items[0].item_id);
      if (pageIndex < 2) { expect(page.next_cursor).not.toBeNull(); cursor = page.next_cursor!; }
      else expect(page.next_cursor).toBeNull();
    }
    expect(ids).toEqual(["", "I-second", "I-third"]);
    expect(db.prepare("SELECT id,position FROM list_items ORDER BY position,id").raw().safeIntegers().all()).toEqual(before);
  });

  it("continues notes and links using exact preserved cursor keys", async () => {
    list(""); task("I-owner", ""); task("I-target1", ""); task("I-target2", "");
    const insertNote = db.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES(?,?,?,?,?)");
    insertNote.run("", ledger, actor, "First note", "");
    insertNote.run("legacy-note", ledger, actor, "Second note", "invalid historical timestamp");
    const insertLink = db.prepare(`INSERT INTO record_links
      (id,left_kind,left_id,left_ledger_id,right_kind,right_id,right_ledger_id,actor_id,created_at)
      VALUES(?,'item','I-owner',?,'item',?,?,?,?)`);
    insertLink.run("", ledger, "I-target1", ledger, actor, at);
    insertLink.run("legacy-link", ledger, "I-target2", ledger, actor, at);
    const notesBefore = db.prepare("SELECT * FROM ledger_notes ORDER BY rowid").all(), before = state();
    await connect();
    type NotePage = { notes: { note_id: string }[]; next_cursor: string | null };
    const notes = await call<NotePage>("list_ledger_notes", { ledger_id: ledger, limit: 1 });
    expect(notes.notes.map(note => note.note_id)).toEqual([""]); expect(notes.next_cursor).not.toBeNull();
    expect(await call<NotePage>("list_ledger_notes", { ledger_id: ledger, cursor: notes.next_cursor, limit: 1 }))
      .toMatchObject({ notes: [{ note_id: "legacy-note" }], next_cursor: null });
    type LinkPage = { links: { link_id: string }[]; next_cursor: string | null };
    const owner = { ledger_id: ledger, kind: "item", record_id: "I-owner" };
    const links = await call<LinkPage>("list_related_links", { ...owner, limit: 1 });
    expect(links.links.map(link => link.link_id)).toEqual([""]); expect(links.next_cursor).not.toBeNull();
    expect(await call<LinkPage>("list_related_links", { ...owner, cursor: links.next_cursor, limit: 1 }))
      .toMatchObject({ links: [{ link_id: "legacy-link" }], next_cursor: null });
    expect(db.prepare("SELECT * FROM ledger_notes ORDER BY rowid").all()).toEqual(notesBefore); expect(state()).toEqual(before);
  });

  it("exposes preserved legacy resolver attribution in bug history after reopening", async () => {
    writeFileSync(join(project, "fixture.ts"), "export const value = 1;\n");
    const bug = addBug(db, { ledger_id: ledger, title: "Legacy resolver fixture", location: { path: "fixture.ts", start_line: 1 },
      code_path: "Read the value", invariant: "The value must be correct", failure: "The value is wrong", evidence: "Synthetic fixture",
      reproduction: { steps: ["Read the value"], observed: "Wrong value", expected: "Correct value" }, smallest_safe_fix: "Correct the value",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: actor, model: "synthetic/legacy-resolver/1" });
    db.prepare("UPDATE bugs SET resolution='already_fixed',resolver_actor='original-resolver',resolved_at=? WHERE ledger_id=?")
      .run(at, ledger);
    await connect();
    expect(await call("reopen_bug", { ledger_id: ledger, bug_id: bug.bug_id, expected_revision: 1, actor_id: "reviewer", reason: "Still reproducible" }))
      .toMatchObject({ resolution: "open", revision: 2 });
    const result = await call<{ bugs: { history: Record<string, unknown>[] }[] }>("get_bugs", {
      ledger_id: ledger, bug_ids: [bug.bug_id], check_files: false, include_history: true });
    expect(result.bugs[0].history).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "resolver_actor", old_value: "original-resolver", new_value: null, actor: "reviewer" }),
      expect.objectContaining({ field: "resolved_at", old_value: at, new_value: null, actor: "reviewer" }),
    ]));
  });

  it("continues rejecting omitted, null and nonstring IDs and blank non-ID inputs without writes", async () => {
    list(""); task("", ""); await connect();
    for (const args of [{}, { item_id: null }, { item_id: 0 }, { item_id: [] }]) await rejected("get_list_item", args, "item_id");
    for (const args of [{}, { list_id: null }, { list_id: false }]) await rejected("list_items", args, "list_id");
    for (const item_ids of [null, [], [null], [0]]) await rejected("mark_list_items_done", { item_ids, actor_id: actor }, "item_ids");
    await rejected("mark_list_items_done", { item_ids: [""], actor_id: " " }, "actor_id");
    await rejected("create_list", { ledger_id: ledger, name: "", actor_id: actor }, "name");
    await rejected("add_list_item", { list_id: "", content: "", actor_id: actor }, "content");
    await rejected("list_lists", { ledger_id: "" }, "ledger_id");
    await rejected("take_queue_item", { queue_id: "", request_id: "request", actor_id: actor }, "queue_id");
    for (const item_id of [null, 0])
      await rejected("finish_queue_item", { queue_id: "Q-existing", item_id, reservation_token: "QC-existing", actor_id: actor }, "item_id");
  });
});
