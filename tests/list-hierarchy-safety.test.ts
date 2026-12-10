import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addListItem, closeLedger, createLedger, createList, getListItem, getListTree, listItems, removeList, setListItemsDone } from "../src/ops.js";
import { moveTask, setItemTags } from "../src/extended-ops.js";

let db: Db, work: string, first: string, second: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-hierarchy-safety-"));
  const project = join(work, "project"); mkdirSync(project);
  db = openDb(join(work, "ledger.db"));
  first = createLedger(db, { project_key: "hierarchy", repo_path: project, name: "first" }).ledger_id;
  second = createLedger(db, { project_key: "hierarchy", repo_path: project, name: "second" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function list(ledger_id: string, name: string): string {
  return createList(db, { ledger_id, name, actor_id: "fixture" }).list_id;
}
function snapshot() {
  return ["ledgers", "lists", "list_items", "attachments", "work_events"].map(table =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
function move(item_id: string, target_list_id: string) {
  const current = getListItem(db, { item_id });
  const target = db.prepare("SELECT revision FROM lists WHERE id=?").get(target_list_id) as { revision: number };
  return moveTask(db, { item_id, source_list_id: current.item.list_id, target_list_id,
    expected_source_revision: current.list_revision, expected_target_revision: target.revision, actor_id: "fixture" });
}

describe("list hierarchy ownership", () => {
  it("rolls back both ancestor bump paths when a parent points into a sealed ledger", () => {
    const openList = list(first, "open"), closedList = list(second, "closed");
    const openTask = addListItem(db, { list_id: openList, content: "open task", actor_id: "fixture" });
    const closedTask = addListItem(db, { list_id: closedList, content: "closed task", actor_id: "fixture" });
    setListItemsDone(db, { item_ids: [closedTask.item_id], actor_id: "fixture" });
    closeLedger(db, { ledger_id: second });
    db.prepare("UPDATE lists SET parent_item_id=? WHERE id=?").run(closedTask.item_id, openList);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const before = snapshot(), revision = getListItem(db, { item_id: openTask.item_id }).list_revision;
    expect(() => addListItem(db, { list_id: openList, content: "new", actor_id: "fixture" }))
      .toThrowError(expect.objectContaining({ code: "LIST_PARENT_MISMATCH" }));
    expect(snapshot()).toEqual(before);
    expect(() => setItemTags(db, { item_id: openTask.item_id, list_id: openList, expected_list_revision: revision, tags: ["tag"], actor_id: "fixture" }))
      .toThrowError(expect.objectContaining({ code: "LIST_PARENT_MISMATCH" }));
    expect(snapshot()).toEqual(before);
    expect(getListItem(db, { item_id: closedTask.item_id })).toMatchObject({ ledger_id: second, item: { status: "done" } });
  });

  it("keeps valid same-ledger ancestor revision propagation", () => {
    const root = list(first, "root");
    const wrapper = addListItem(db, { list_id: root, kind: "list", content: "nested", actor_id: "fixture" });
    const task = addListItem(db, { list_id: wrapper.child_list_id!, content: "task", actor_id: "fixture" });
    const revisions = () => db.prepare("SELECT id,revision FROM lists WHERE id IN (?,?) ORDER BY id").all(root, wrapper.child_list_id) as Array<{id:string;revision:number}>;
    const before = revisions(), revision = getListItem(db, { item_id: task.item_id }).list_revision;
    setItemTags(db, { item_id: task.item_id, list_id: wrapper.child_list_id!, expected_list_revision: revision, tags: ["tag"], actor_id: "fixture" });
    expect(revisions()).toEqual(before.map(row => ({ ...row, revision: row.revision + 1 })));
  });

  it("rejects a foreign child before exposing its task or counts", () => {
    const openRoot = list(first, "open"), sealedRoot = list(second, "sealed");
    const openWrapper = addListItem(db, { list_id: openRoot, kind: "list", content: "open child", actor_id: "fixture" });
    const sealedWrapper = addListItem(db, { list_id: sealedRoot, kind: "list", content: "sealed child", actor_id: "fixture" });
    const secret = addListItem(db, { list_id: sealedWrapper.child_list_id!, content: "sealed evidence", actor_id: "fixture" });
    setListItemsDone(db, { item_ids: [secret.item_id], actor_id: "fixture" });
    closeLedger(db, { ledger_id: second });
    db.prepare("DELETE FROM list_items WHERE id=?").run(sealedWrapper.item_id);
    db.prepare("UPDATE lists SET parent_item_id=? WHERE id=?").run(openWrapper.item_id, sealedWrapper.child_list_id);
    db.prepare("UPDATE list_items SET child_list_id=? WHERE id=?").run(sealedWrapper.child_list_id, openWrapper.item_id);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const before = snapshot();
    for (const read of [
      () => getListTree(db, { ledger_id: first }),
      () => getListTree(db, { ledger_id: first, root_list_id: openRoot }),
      () => getListTree(db, { ledger_id: first, root_list_id: sealedWrapper.child_list_id! }),
      () => listItems(db, { list_id: openRoot }),
    ]) expect(read).toThrowError(expect.objectContaining({ code: "LIST_LEDGER_MISMATCH" }));
    expect(snapshot()).toEqual(before);
    expect(getListItem(db, { item_id: secret.item_id })).toMatchObject({ ledger_id: second, item: { content: "sealed evidence" } });
  });

  it("does not remove a task in a closed ledger through an inconsistent parent pointer", () => {
    const empty = list(first, "empty"), owner = list(second, "completed");
    const task = addListItem(db, { list_id: owner, content: "valuable task", actor_id: "fixture" });
    setListItemsDone(db, { item_ids: [task.item_id], actor_id: "fixture" });
    closeLedger(db, { ledger_id: second });
    db.prepare("UPDATE lists SET parent_item_id=? WHERE id=?").run(task.item_id, empty);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const before = snapshot();
    expect(() => removeList(db, { list_id: empty, actor_id: "fixture" }))
      .toThrowError(expect.objectContaining({ code: "LIST_PARENT_MISMATCH" }));
    expect(snapshot()).toEqual(before);
    expect(getListItem(db, { item_id: task.item_id })).toMatchObject({ ledger_id: second, item: { status: "done" } });
    db.prepare("UPDATE lists SET parent_item_id=NULL WHERE id=?").run(empty);
    expect(removeList(db, { list_id: empty, actor_id: "fixture" })).toEqual({ removed: true });
  });

  it("does not transfer an independent root and its evidence through an inconsistent child link", () => {
    const source = list(first, "source"), independent = list(first, "independent"), target = list(second, "target");
    const wrapper = addListItem(db, { list_id: source, kind: "list", content: "nested", actor_id: "fixture" });
    const resident = addListItem(db, { list_id: independent, content: "independent task", actor_id: "fixture" });
    const actual = addListItem(db, { list_id: wrapper.child_list_id!, content: "nested task", actor_id: "fixture" });
    addAttachment(db, { ledger_id: first, item_id: resident.item_id, actor_id: "fixture", name: "proof", content: "valuable evidence" });
    db.prepare("UPDATE list_items SET child_list_id=? WHERE id=?").run(independent, wrapper.item_id);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const before = snapshot();
    expect(() => move(wrapper.item_id, target)).toThrowError(expect.objectContaining({ code: "LIST_PARENT_MISMATCH" }));
    expect(snapshot()).toEqual(before);
    expect(getListItem(db, { item_id: resident.item_id }).ledger_id).toBe(first);
    db.prepare("UPDATE list_items SET child_list_id=? WHERE id=?").run(wrapper.child_list_id, wrapper.item_id);
    expect(move(wrapper.item_id, target)).toMatchObject({ moved: true, moved_lists: 1, ledger_id: second });
    expect(getListItem(db, { item_id: actual.item_id }).ledger_id).toBe(second);
    expect(getListItem(db, { item_id: resident.item_id }).ledger_id).toBe(first);
  });

  it("removes a properly linked empty nested list", () => {
    const root = list(first, "root");
    const wrapper = addListItem(db, { list_id: root, kind: "list", content: "nested", actor_id: "fixture" });
    expect(removeList(db, { list_id: wrapper.child_list_id!, actor_id: "fixture" })).toEqual({ removed: true });
    expect(() => getListItem(db, { item_id: wrapper.item_id })).toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND" }));
  });
});
