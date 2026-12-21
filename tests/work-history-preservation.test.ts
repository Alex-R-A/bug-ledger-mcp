import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, type Db } from "../src/db.js";
import { editTask } from "../src/extended-ops.js";
import { addListItem, createLedger, createList, removeList, removeListItem, reopenListItems, setListItemsDone } from "../src/ops.js";

let work: string, db: Db, list_id: string;
const actor_id = "editor";
beforeEach(() => { work = mkdtempSync(join(tmpdir(), "ledger-history-")); });
afterEach(() => { if (db?.open) db.close(); rmSync(work, { recursive: true }); });

function setup(encoding = "UTF-8") {
  const path = join(work, "audit.db"), seed = new Database(path);
  seed.pragma("encoding='" + encoding + "'");
  seed.exec("CREATE TABLE seed(v); DROP TABLE seed"); seed.close();
  db = openDb(path);
  expect(db.pragma("encoding", { simple: true })).toBe(encoding);
  const ledger_id = createLedger(db, { name: "audit", project_key: "fixture", repo_path: work }).ledger_id;
  list_id = createList(db, { name: "work", actor_id, ledger_id }).list_id;
}

function unchanged(action: () => unknown, field: string) {
  const state = () => ["lists", "list_items", "work_events"].map(table =>
    db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all());
  const before = state();
  expect(action).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field }));
  expect(state()).toEqual(before);
  expect(db.inTransaction).toBe(false);
}

describe("preserving imported work before replacing or deleting it", () => {
  it.each([["UTF-8", "ff"], ["UTF-16le", "00d8"], ["UTF-16be", "d800"]])("preserves %s input bytes", (encoding, hex) => {
    setup(encoding);
    const { item_id } = addListItem(db, { list_id, actor_id, content: "task" });
    const set = db.prepare("UPDATE list_items SET content=CAST(? AS TEXT) WHERE id=?");
    set.run(Buffer.from(hex, "hex"), item_id);
    const edit = () => editTask(db, { item_id, list_id, actor_id, expected_list_revision: 2, content: "replacement" });
    unchanged(edit, "content");
    unchanged(() => removeListItem(db, { item_id, actor_id }), "content");
    expect(db.prepare("SELECT hex(CAST(content AS BLOB)) FROM list_items WHERE id=?").pluck().get(item_id)).toBe(hex.toUpperCase());
    db.prepare("UPDATE list_items SET content=? WHERE id=?").run("\ufeffA\ufffd", item_id);
    expect(edit().changed).toEqual(["content"]);
    const old = db.prepare("SELECT old_value_json FROM work_events WHERE event_type='edited'").pluck().get() as string;
    expect(JSON.parse(old)).toEqual({ content: "\ufeffA\ufffd" });
  });

  it.each(['{"k":1,"k":2}', '{"a":[{"k":1,"\\u006b":2}]}'])("refuses repeated decoded keys in %s", raw => {
    setup();
    const { item_id } = addListItem(db, { list_id, actor_id, content: "task" });
    const update = db.prepare("UPDATE list_items SET data_json=? WHERE id=?");
    update.run(raw, item_id);
    const edit = () => editTask(db, { item_id, list_id, actor_id, expected_list_revision: 2, data: null });
    unchanged(edit, "data_json");
    unchanged(() => removeListItem(db, { actor_id, item_id }), "data_json");
    update.run('[{"k":1},{"k":2}]', item_id);
    expect(edit().changed).toEqual(["data"]);
    setListItemsDone(db, { actor_id, item_ids: [item_id] });
    db.prepare("UPDATE list_items SET resolution_json=? WHERE id=?").run(raw, item_id);
    unchanged(() => reopenListItems(db, { actor_id, item_ids: [item_id] }), "resolution_json");
  });

  it("checks both sides of a nested removal, ignores generated fields and permits null extensions", () => {
    setup();
    db.exec("ALTER TABLE lists ADD COLUMN extra TEXT; ALTER TABLE list_items ADD COLUMN extra BLOB; ALTER TABLE lists ADD COLUMN derived AS (upper(name))");
    const nested = addListItem(db, { list_id, actor_id, content: "child", kind: "list" });
    const child = nested.child_list_id!;
    const byItem = () => removeListItem(db, { actor_id, item_id: nested.item_id });
    const byList = () => removeList(db, { actor_id, list_id: child });
    db.prepare("UPDATE lists SET extra='' WHERE id=?").run(child);
    unchanged(byItem, "extra"); unchanged(byList, "extra");
    db.exec("UPDATE lists SET extra=NULL; UPDATE list_items SET extra=x'00'");
    unchanged(byItem, "extra"); unchanged(byList, "extra");
    db.exec("UPDATE list_items SET extra=NULL");
    expect(byList()).toEqual({ removed: true });
    const { item_id } = addListItem(db, { list_id, actor_id, content: "task" });
    db.exec("UPDATE list_items SET extra=x'01'");
    unchanged(() => removeListItem(db, { actor_id, item_id }), "extra");
    db.exec("UPDATE list_items SET extra=NULL");
    removeListItem(db, { actor_id, item_id });
    db.exec("UPDATE lists SET extra='keep'");
    unchanged(() => removeList(db, { actor_id, list_id }), "extra");
    db.exec("UPDATE lists SET extra=NULL");
    expect(removeList(db, { actor_id, list_id })).toEqual({ removed: true });
  });
});
