import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addListItem, appendTaskNote, assignListItems, createLedger, createList, getListItem, listItems, listLists,
  removeList, removeListItem, reopenListItems, setListItemsDone,
} from "../src/ops.js";
import { appendLedgerNote, listLedgerNotes, moveTask, searchTasks, setItemTags } from "../src/extended-ops.js";

let work: string, db: Db, writer: Db, ledgerId: string, otherLedgerId: string, listNumber: number;
const at = "2026-10-25T12:00:00.123Z";
const firstSuffix = "4000000000000000", lastSuffix = "8000000000000000", earlierSuffix = "1000000000000000";
const kinds = ["lists", "notes", "tasks", "task-query"] as const;
type Kind = typeof kinds[number];
type Page = { total: number; next_cursor: string | null; ids: string[] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(at));
  work = mkdtempSync(join(tmpdir(), "ledger-dated-pagination-"));
  const project = join(work, "project"); mkdirSync(project);
  const database = join(work, "ledger.db"); db = openDb(database); writer = openDb(database);
  ledgerId = createLedger(db, { project_key: "pagination", repo_path: project, name: "selected" }).ledger_id;
  otherLedgerId = createLedger(db, { project_key: "pagination", repo_path: project, name: "other" }).ledger_id;
  listNumber = 0;
});

afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  writer.close(); db.close(); rmSync(work, { recursive: true, force: true });
});

function list(owner = ledgerId): string {
  return createList(writer, { ledger_id: owner, name: `fixture ${++listNumber}`, actor_id: "fixture" }).list_id;
}

function task(listId: string, suffix?: string): string {
  const added = addListItem(writer, { list_id: listId, content: "\u00c9TUDES fixture", actor_id: "fixture" }).item_id;
  if (!suffix) return added;
  const fixed = `I-${suffix}`;
  // Valid fixture IDs force an ordering possible with random production IDs.
  writer.prepare("UPDATE list_items SET id=? WHERE id=?").run(fixed, added);
  writer.prepare("UPDATE work_events SET subject_id=? WHERE subject_kind='item' AND subject_id=?").run(fixed, added);
  return fixed;
}

function fixture(kind: Kind) {
  const prefix = kind === "lists" ? "L" : kind === "notes" ? "N" : "I";
  const container = kind.startsWith("task") ? list() : undefined;
  const table = kind === "lists" ? "lists" : kind === "notes" ? "ledger_notes" : "list_items";
  function insert(suffix: string): string {
    if (container) return task(container, suffix);
    const original = kind === "lists" ? list() : appendLedgerNote(writer, { ledger_id: ledgerId, actor_id: "fixture", text: "fixture context" }).note_id;
    const fixed = `${prefix}-${suffix}`;
    writer.prepare(`UPDATE ${table} SET id=? WHERE id=?`).run(fixed, original);
    return fixed;
  }
  const first = insert(firstSuffix), last = insert(lastSuffix);
  function read(cursor?: string, limit = 1, owner = ledgerId): Page {
    if (kind === "lists") {
      const result = listLists(db, { ledger_id: owner, cursor, limit, include_data: false });
      return { ...result, ids: result.lists.map(row => row.list_id) };
    }
    if (kind === "notes") {
      const result = listLedgerNotes(db, { ledger_id: owner, cursor, limit });
      return { ...result, ids: result.notes.map(row => row.note_id) };
    }
    const result = searchTasks(db, { ledger_ids: [owner], query: kind === "task-query" ? "\u00e9tudes" : undefined, cursor, limit });
    return { ...result, ids: result.tasks.map(row => row.item_id) };
  }
  const page = read();
  expect(page).toMatchObject({ total: 2, ids: [first] }); expect(page.next_cursor).not.toBeNull();
  return { read, insert, first, last, table, cursor: page.next_cursor!, container };
}

function rewrite(cursor: string, values: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")), ...values })).toString("base64url");
}

function stale(read: () => unknown) {
  expect(read).toThrowError(expect.objectContaining({ code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" }));
}

describe.each(kinds)("%s dated membership pagination", (kind) => {
  it("continues unchanged membership with a new page size", () => {
    const f = fixture(kind);
    expect(f.read(f.cursor, 5)).toMatchObject({ total: 2, ids: [f.last], next_cursor: null });
    expect(() => f.read(f.cursor, 1, otherLedgerId)).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH", field: "cursor" }));
  });

  it("rejects an earlier random ID inserted at the same millisecond", () => {
    const f = fixture(kind), earlier = f.insert(earlierSuffix);
    stale(() => f.read(f.cursor));
    // Ledger handoffs use append order for tied instants. Other indexes break ties by ID.
    const ids = kind === "notes" ? [f.first, f.last, earlier] : [earlier, f.first, f.last];
    expect(f.read(undefined, 5)).toMatchObject({ total: 3, ids });
  });

  it("rejects deleted members and replacements even when the total stays equal", () => {
    const f = fixture(kind);
    if (kind === "lists") removeList(writer, { list_id: f.last, actor_id: "fixture" });
    else if (kind === "notes") writer.prepare("DELETE FROM ledger_notes WHERE id=?").run(f.last);
    else removeListItem(writer, { item_id: f.last, actor_id: "fixture" });
    stale(() => f.read(f.cursor));
    const replacement = f.insert(earlierSuffix);
    const ids = kind === "notes" ? [f.first, replacement] : [replacement, f.first];
    expect(f.read(undefined, 5)).toMatchObject({ total: 2, ids });
    stale(() => f.read(f.cursor));
  });

  it("detects order-key changes without changing matching IDs", () => {
    const f = fixture(kind);
    writer.prepare(`UPDATE ${f.table} SET created_at=? WHERE id=?`).run("2026-10-25T11:00:00.123Z", f.last);
    stale(() => f.read(f.cursor));
  });

  it("keeps displayed values live and ignores writes outside the selection", () => {
    const f = fixture(kind);
    if (kind === "lists") {
      writer.prepare("UPDATE lists SET name='updated name',data_json='not JSON' WHERE id=?").run(f.last); list(otherLedgerId);
      expect(listLists(db, { ledger_id: ledgerId, cursor: f.cursor, include_data: false }).lists[0].name).toBe("updated name");
    } else if (kind === "notes") {
      writer.prepare("UPDATE ledger_notes SET text='updated text' WHERE id=?").run(f.last);
      appendLedgerNote(writer, { ledger_id: otherLedgerId, actor_id: "fixture", text: "outside selection" });
      expect(listLedgerNotes(db, { ledger_id: ledgerId, cursor: f.cursor }).notes[0].text).toBe("updated text");
    } else {
      writer.prepare("UPDATE list_items SET content='\u00c9TUDES fixture updated',data_json='not JSON' WHERE id=?").run(f.last); task(list(otherLedgerId));
      expect(searchTasks(db, { ledger_ids: [ledgerId], query: kind === "task-query" ? "\u00e9tudes" : undefined, cursor: f.cursor }).tasks[0].content)
        .toBe("\u00c9TUDES fixture updated");
    }
    expect(f.read(f.cursor)).toMatchObject({ total: 2, ids: [f.last], next_cursor: null });
  });

  it("rejects legacy or malformed membership hashes with restart guidance", () => {
    const f = fixture(kind);
    for (const fingerprint of [undefined, null, "", "bad", "F".repeat(64), 42]) {
      expect(() => f.read(rewrite(f.cursor, { fingerprint })))
        .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" }));
      if (fingerprint === undefined) expect(() => f.read(rewrite(f.cursor, { fingerprint }))).toThrow(/Restart without a cursor/);
    }
    expect(() => f.read(rewrite(f.cursor, { after: kind === "lists" ? "{}" : [at, "wrong-id"] })))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
  });

  it("hashes only narrow ordered keys without opaque payload fields", () => {
    const f = fixture(kind), prepare = vi.spyOn(db, "prepare");
    expect(f.read(f.cursor).ids).toEqual([f.last]);
    const metadata = prepare.mock.calls.map(([sql]) => sql).filter(sql => kind === "lists" || kind === "notes"
      ? sql.startsWith("SELECT created_at,id FROM ") : sql.startsWith("SELECT i.id,i.created_at"));
    expect(metadata).toHaveLength(1);
    expect(metadata[0]).not.toMatch(/\bdata_json|resolution_json|old_value_json|new_value_json/);
    if (kind !== "task-query") expect(metadata[0]).not.toMatch(/i\.content|attachments/);
    else {
      expect(metadata[0]).toContain("SELECT a.id FROM attachments");
      expect(metadata[0]).toContain("END='note' THEN ledger_text_contains(a.content");
    }
  });
});

it("invalidates a task search when a new note brings in an earlier match, keeping content-only pages independent", () => {
  const f = fixture("task-query"), query = "\u00e9tudes";
  const item_id = addListItem(writer, { list_id: f.container!, content: "different", actor_id: "fixture" }).item_id;
  writer.prepare("UPDATE list_items SET created_at=? WHERE id=?").run("2026-10-25T12:00:00.000Z", item_id);
  const args = { ledger_ids: [ledgerId], query, limit: 1, search_notes: false };
  const prepare = vi.spyOn(db, "prepare"), page = searchTasks(db, args);
  const keys = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.startsWith("SELECT i.id,i.created_at"));
  expect(keys).toHaveLength(1);
  expect(keys[0]).not.toMatch(/data_json|resolution_json|attachments|old_value_json|new_value_json/);
  expect(() => searchTasks(db, { ...args, cursor: f.cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  const note = appendTaskNote(writer, { ledger_id: ledgerId, item_id, actor_id: "reviewer", request_id: "update", text: query });
  stale(() => f.read(f.cursor));
  expect(searchTasks(db, { ...args, cursor: page.next_cursor! }).tasks[0].item_id).toBe(f.last);
  expect(searchTasks(db, { ...args, search_notes: true })).toMatchObject({ total: 3, tasks: [{ item_id, matching_note_id: note.note_id }] });
});

describe.each([undefined, "\u00e9tudes"])("task membership changes with query %s", (query) => {
  it.each(["tags", "status", "assignment", "ledger"] as const)("detects an older task entering %s filters at distinct timestamps", (change) => {
    const selected = list(), outside = list(otherLedgerId);
    vi.setSystemTime(new Date("2026-10-25T12:00:00.000Z")); const older = task(change === "ledger" ? outside : selected);
    vi.setSystemTime(new Date("2026-10-25T12:00:01.000Z")); const first = task(selected);
    vi.setSystemTime(new Date("2026-10-25T12:00:02.000Z")); const last = task(selected);
    for (const id of [first, last]) {
      if (change === "tags") {
        const current = getListItem(writer, { item_id: id });
        setItemTags(writer, { item_id: id, list_id: current.item.list_id, expected_list_revision: current.list_revision, tags: ["focus"], actor_id: "fixture" });
      } else if (change === "assignment") assignListItems(writer, { item_ids: [id], assigned_to: "focus", actor_id: "fixture" });
    }
    if (change === "status") setListItemsDone(writer, { item_ids: [older], actor_id: "fixture" });
    const args = { ledger_ids: [ledgerId], query, tags: change === "tags" ? ["focus"] : undefined,
      assigned_to: change === "assignment" ? "focus" : undefined, status: change === "status" ? "pending" as const : undefined };
    const page = searchTasks(db, { ...args, limit: 1 });
    expect(page.tasks.map(row => row.item_id)).toEqual([first]); expect(page.next_cursor).not.toBeNull();
    const current = getListItem(writer, { item_id: older });
    if (change === "tags") setItemTags(writer, { item_id: older, list_id: current.item.list_id, expected_list_revision: current.list_revision, tags: ["focus"], actor_id: "fixture" });
    else if (change === "status") reopenListItems(writer, { item_ids: [older], actor_id: "fixture" });
    else if (change === "assignment") assignListItems(writer, { item_ids: [older], assigned_to: "focus", actor_id: "fixture" });
    else moveTask(writer, { item_id: older, source_list_id: current.item.list_id, target_list_id: selected,
      expected_source_revision: current.list_revision, expected_target_revision: listItems(writer, { list_id: selected }).list.revision, actor_id: "fixture" });
    stale(() => searchTasks(db, { ...args, cursor: page.next_cursor! }));
    expect(searchTasks(db, args).tasks.map(row => row.item_id)).toEqual([older, first, last]);
  });

  it("detects moving an unreturned task out of the selected ledger", () => {
    const selected = list(), outside = list(otherLedgerId);
    const first = task(selected, firstSuffix), last = task(selected, lastSuffix);
    const args = { ledger_ids: [ledgerId], query };
    const page = searchTasks(db, { ...args, limit: 1 }); expect(page.tasks[0].item_id).toBe(first);
    const current = getListItem(writer, { item_id: last });
    moveTask(writer, { item_id: last, source_list_id: selected, target_list_id: outside, expected_source_revision: current.list_revision,
      expected_target_revision: listItems(writer, { list_id: outside }).list.revision, actor_id: "fixture" });
    stale(() => searchTasks(db, { ...args, cursor: page.next_cursor! }));
  });
});
