import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { searchTasks } from "../src/extended-ops.js";
import { findLedgers, getListTree, listLists } from "../src/ops.js";

let directory: string, db: Db;
const at = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-cursor-hierarchy-"));
  db = openDb(join(directory, "fixture.db"));
});
afterEach(() => {
  if (db?.open) db.close();
  rmSync(directory, { recursive: true, force: true });
});

function ledger(id: string, project: string, createdAt: string) {
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
    .run(id, project, directory, id, createdAt);
}
function list(id: string, ledgerId: string, createdAt: string, parentItemId: string | null = null) {
  db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at,parent_item_id) VALUES(?,?,?,?,?,?)")
    .run(id, ledgerId, id || "empty child", "fixture", createdAt, parentItemId);
}
function task(id: string, listId: string, createdAt: string, position: number) {
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at)
    VALUES(?,?,'task','fixture',?,'pending','fixture',?)`).run(id, listId, position, createdAt);
}
function rewriteCursor(cursor: string, changes: Record<string, unknown>) {
  const original = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return Buffer.from(JSON.stringify({ ...original, ...changes })).toString("base64url");
}

describe("preserved legacy hierarchy and cursor keys", () => {
  it("returns the parent list for an empty-ID parent item in both full and selected trees", () => {
    ledger("L-main", "hierarchy", at);
    list("L-root", "L-main", at);
    list("", "L-main", at, "");
    db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,created_by,created_at,child_list_id)
      VALUES('','L-root','list','nested',1000,'fixture',?,'')`).run(at);
    task("I-leaf", "", at, 1000);
    const before = db.serialize();

    expect(getListTree(db, { ledger_id: "L-main", include_data: false }).entries).toMatchObject([
      { entry_kind: "list", depth: 0, list: { list_id: "L-root", parent_item_id: null, parent_list_id: null } },
      { entry_kind: "item", depth: 1, item: { item_id: "", list_id: "L-root", child_list_id: "" } },
      { entry_kind: "list", depth: 2, list: { list_id: "", parent_item_id: "", parent_list_id: "L-root" } },
      { entry_kind: "item", depth: 3, item: { item_id: "I-leaf", list_id: "" } },
    ]);
    expect(getListTree(db, { ledger_id: "L-main", root_list_id: "" }).entries).toMatchObject([
      { entry_kind: "list", depth: 0, list: { list_id: "", parent_item_id: "", parent_list_id: "L-root" } },
      { entry_kind: "item", depth: 1, item: { item_id: "I-leaf", list_id: "" } },
    ]);
    expect(db.serialize()).toEqual(before);
  });

  it.each(["", "2020-02-30T00:00:00Z"])("continues task search after stored timestamp %j", createdAt => {
    ledger("L-main", "tasks", at);
    list("L-tasks", "L-main", at);
    task("I-first", "L-tasks", createdAt, 1000);
    task("I-tied", "L-tasks", createdAt, 2000);
    task("I-later", "L-tasks", at, 3000);
    const before = db.serialize();
    const first = searchTasks(db, { ledger_ids: ["L-main"], limit: 1 });
    expect(first).toMatchObject({ total: 3, returned: 1, tasks: [{ item_id: "I-first", created_at: createdAt }] });
    expect(first.next_cursor).not.toBeNull();
    const second = searchTasks(db, { ledger_ids: ["L-main"], limit: 1, cursor: first.next_cursor! });
    expect(second).toMatchObject({ total: 3, returned: 1, tasks: [{ item_id: "I-tied", created_at: createdAt }] });
    expect(second.next_cursor).not.toBeNull();
    expect(searchTasks(db, { ledger_ids: ["L-main"], limit: 1, cursor: second.next_cursor! }))
      .toMatchObject({ total: 3, returned: 1, next_cursor: null, tasks: [{ item_id: "I-later" }] });
    expect(() => searchTasks(db, { ledger_ids: ["L-main"], cursor: first.next_cursor!, status: "done" }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => searchTasks(db, { ledger_ids: ["L-main"], cursor: rewriteCursor(first.next_cursor!, { after: [createdAt, "I-missing"] }) }))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    expect(() => searchTasks(db, { ledger_ids: ["L-main"], created_since: "2020-02-30T00:00:00Z" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP", field: "created_since" }));
    expect(db.serialize()).toEqual(before);
    task("I-added", "L-tasks", at, 4000);
    expect(() => searchTasks(db, { ledger_ids: ["L-main"], cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("continues list discovery past empty timestamp keys and retains the membership guard", () => {
    ledger("L-main", "lists", at);
    ledger("L-other", "lists", at);
    list("L-first", "L-main", "");
    list("L-tied", "L-main", "");
    list("L-later", "L-main", "invalid legacy date");
    const before = db.serialize();
    const first = listLists(db, { ledger_id: "L-main", limit: 1 });
    expect(first).toMatchObject({ total: 3, lists: [{ list_id: "L-first", created_at: "" }] });
    const second = listLists(db, { ledger_id: "L-main", limit: 1, cursor: first.next_cursor! });
    expect(second).toMatchObject({ total: 3, lists: [{ list_id: "L-tied", created_at: "" }] });
    expect(listLists(db, { ledger_id: "L-main", limit: 1, cursor: second.next_cursor! }))
      .toMatchObject({ total: 3, next_cursor: null, lists: [{ list_id: "L-later", created_at: "invalid legacy date" }] });
    expect(() => listLists(db, { ledger_id: "L-other", cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(db.serialize()).toEqual(before);
    list("L-added", "L-main", at);
    expect(() => listLists(db, { ledger_id: "L-main", cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("continues ledger discovery past empty timestamp keys and preserves cursor validation", () => {
    ledger("L-a", "cursor_ledgers", "");
    ledger("L-z", "cursor_ledgers", "");
    ledger("L-later", "cursor_ledgers", "invalid legacy date");
    const before = db.serialize();
    const first = findLedgers(db, { project_key: "cursor_ledgers", limit: 1 });
    expect(first).toMatchObject({ total: 3, ledgers: [{ ledger_id: "L-later", created_at: "invalid legacy date" }] });
    const second = findLedgers(db, { project_key: "cursor_ledgers", limit: 1, cursor: first.next_cursor! });
    expect(second).toMatchObject({ total: 3, ledgers: [{ ledger_id: "L-z", created_at: "" }] });
    expect(findLedgers(db, { project_key: "cursor_ledgers", limit: 1, cursor: second.next_cursor! }))
      .toMatchObject({ total: 3, next_cursor: null, ledgers: [{ ledger_id: "L-a", created_at: "" }] });
    expect(() => findLedgers(db, { project_key: "other", cursor: second.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => findLedgers(db, { project_key: "cursor_ledgers", cursor: rewriteCursor(second.next_cursor!, { before_created_at: null }) }))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    expect(db.serialize()).toEqual(before);
  });
});
