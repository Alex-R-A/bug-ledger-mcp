import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addAttachment, addBug, addListItem, assignListItems, assignLists, createLedger, createList, findCrossLedgerDuplicates, getListItem, getListTree,
  listBugChanges, listLists, moveListItem, remainingWork, removeList, removeListItem, reopenListItems, searchBugs, setListItemsDone, summarizeLedgers,
} from "../src/ops.js";
import { MAX_FIELD_CHARS, MAX_JSON_DEPTH } from "../src/util.js";

let work: string, db: Db, ledger: string, list: string, first: string, second: string;
const a = "a";
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-task-input-"))); writeFileSync(join(work, "a.ts"), "1\n2\n3\n");
  db = openDb(join(work, "l.db")); ledger = createLedger(db, { project_key: "p", repo_path: work, name: "n" }).ledger_id;
  list = createList(db, { ledger_id: ledger, name: "l", actor_id: a }).list_id;
  first = addListItem(db, { list_id: list, content: "one", actor_id: a }).item_id; second = addListItem(db, { list_id: list, content: "two", actor_id: a }).item_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const tables = () => ["bugs", "lists", "list_items", "work_events", "attachments"].map(table => db.prepare(`SELECT * FROM ${table}`).all());
function refuses(operation: () => unknown, code: string, field?: string) {
  const before = tables();
  expect(operation).toThrowError(expect.objectContaining({ code, ...(field === undefined ? {} : { field }) }));
  expect(tables()).toEqual(before);
}
const revision = () => getListItem(db, { item_id: first }).list_revision;
const bug = (title: string) => addBug(db, { ledger_id: ledger, title, location: { path: "a.ts", start_line: 1, end_line: 1 }, code_path: "c", invariant: "i", failure: "f",
  reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/t/1" }).bug_id;
const open = (cursor: string) => JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>;
const seal = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("stale or malformed expectations about tasks", () => {
  it("change nothing when they do not name every task exactly once", () => {
    const at = (item_id: unknown, patch = {}) => ({ item_id, list_id: list, list_revision: revision(), ...patch }) as never;
    const ids = [first, second], bad: unknown[] = [[], [at(first)], [at(first), at(first)], [at(first), at("I-other")], [at(first), null], [at(first), at(7)], "ab",
      [at(first), at(second, { list_id: 3 })], [at(first), at(second, { list_revision: 0 })], [at(first), at(second, { list_revision: 1.5 })]];
    for (const value of bad) {
      const expected_items = value as never;
      for (const call of [() => setListItemsDone(db, { item_ids: ids, actor_id: a, expected_items }), () => reopenListItems(db, { item_ids: ids, actor_id: a, expected_items }),
        () => assignListItems(db, { item_ids: ids, assigned_to: "w", actor_id: a, expected_items })]) refuses(call, "INVALID_EXPECTATION");
    }
    expect(setListItemsDone(db, { item_ids: ids, actor_id: a, expected_items: [at(second), at(first)] })).toMatchObject({ marked_done: 2 });
  });

  it("refuse a batch when one task was changed, without completing the others", () => {
    const old = revision(); setListItemsDone(db, { item_ids: [second], actor_id: a });
    refuses(() => setListItemsDone(db, { item_ids: [first], actor_id: a, expected_items: [{ item_id: first, list_id: list, list_revision: old }] }), "REVISION_CONFLICT");
    refuses(() => setListItemsDone(db, { item_ids: [first], actor_id: a, expected_items: [{ item_id: first, list_id: "L-x", list_revision: revision() }] }), "ITEM_MOVED");
    refuses(() => removeListItem(db, { item_id: first, actor_id: a, expected_owner: { list_id: list, list_revision: 0 } }), "INVALID_EXPECTATION", "expected_owner");
  });

  it("are checked the same way when a list is removed or assigned", () => {
    const empty = createList(db, { ledger_id: ledger, name: "empty", actor_id: a }).list_id, owner = { ledger_id: ledger, parent_list_id: null, list_revision: 1 };
    const remove = (expected_owner: unknown) => () => removeList(db, { list_id: empty, actor_id: a, expected_owner: expected_owner as never });
    for (const bad of [null, {}, { ...owner, ledger_id: 1 }, { ...owner, parent_list_id: 1 }, { ...owner, parent_list_id: undefined }, { ...owner, list_revision: 0 }, { ...owner, list_revision: 1.5 }]) refuses(remove(bad), "INVALID_EXPECTATION", "expected_owner");
    refuses(remove({ ...owner, ledger_id: "L-other" }), "LIST_MOVED"); refuses(remove({ ...owner, parent_list_id: list }), "LIST_MOVED"); refuses(remove({ ...owner, list_revision: 2 }), "REVISION_CONFLICT");
    const assign = (expected_lists: unknown) => () => assignLists(db, { list_ids: [empty], assigned_to: "w", actor_id: a, expected_lists: expected_lists as never });
    const good = { list_id: empty, ledger_id: ledger, list_revision: 1 };
    for (const bad of ["x", [], [good, good], [null], [{ ...good, list_id: list }], [{ ...good, list_id: 1 }], [{ ...good, ledger_id: " " }], [{ ...good, list_revision: 0 }]]) refuses(assign(bad), "INVALID_EXPECTATION", "expected_lists");
    expect(assign([good])()).toEqual({ assigned: 1 }); remove({ ...owner, list_revision: 2 })();
    expect(listLists(db, { ledger_id: ledger }).lists.map(entry => entry.list_id)).toEqual([list]);
  });
});

describe("new lists and tasks", () => {
  it("refuse blank names, assignees and unusable places", () => {
    refuses(() => createList(db, { ledger_id: ledger, name: " ", actor_id: a }), "LEDGER_ERROR"); refuses(() => createList(db, { ledger_id: ledger, name: "x", actor_id: a, assigned_to: " " }), "LEDGER_ERROR");
    const add = (patch: object) => () => addListItem(db, { list_id: list, content: "c", actor_id: a, ...patch });
    refuses(add({ content: " " }), "LEDGER_ERROR"); refuses(add({ assigned_to: "" }), "LEDGER_ERROR"); refuses(add({ kind: "note" }), "LEDGER_ERROR");
    refuses(add({ child_list_data: 1 }), "LEDGER_ERROR", "child_list_data"); refuses(add({ kind: "list", tags: ["t"] }), "INVALID_TAG_OWNER", "tags");
    refuses(add({ before_item_id: first, after_item_id: second }), "LIST_ANCHOR_CONFLICT");
    const elsewhere = createList(db, { ledger_id: ledger, name: "m", actor_id: a }).list_id;
    refuses(add({ list_id: elsewhere, before_item_id: first }), "LIST_ANCHOR_MISMATCH", "before_item_id"); refuses(add({ list_id: elsewhere, after_item_id: first }), "LIST_ANCHOR_MISMATCH", "after_item_id");
  });

  it("go exactly before or after the named task", () => {
    addListItem(db, { list_id: list, content: "zero", actor_id: a, before_item_id: first }); addListItem(db, { list_id: list, content: "middle", actor_id: a, after_item_id: first });
    const last = addListItem(db, { list_id: list, content: "end", actor_id: a, after_item_id: second }).item_id;
    const order = () => db.prepare("SELECT content FROM list_items WHERE list_id=? ORDER BY position").pluck().all(list);
    expect(order()).toEqual(["zero", "one", "middle", "two", "end"]);
    moveListItem(db, { item_id: last, source_list_id: list, target_list_id: list, expected_source_revision: revision(), expected_target_revision: revision(), before_item_id: first, actor_id: a }); expect(order()).toEqual(["zero", "end", "one", "middle", "two"]);
  });

  it("store data up to the size and depth limits and refuse anything beyond", () => {
    const nest = (depth: number) => { let value: unknown = 0; for (let index = 0; index < depth; index++) value = [value]; return value; };
    const add = (data: unknown) => addListItem(db, { list_id: list, content: "c", data, actor_id: a }).item_id;
    for (const data of ["d".repeat(MAX_FIELD_CHARS - 2), nest(MAX_JSON_DEPTH), null, false, 0, ""]) expect(getListItem(db, { item_id: add(data) }).item.data).toEqual(data);
    refuses(() => add("d".repeat(MAX_FIELD_CHARS - 1)), "LEDGER_ERROR", "data"); refuses(() => add(nest(MAX_JSON_DEPTH + 1)), "JSON_TOO_DEEP", "data");
    refuses(() => add(1n), "LEDGER_ERROR", "data"); refuses(() => add(() => 1), "LEDGER_ERROR", "data"); refuses(() => add(-0), "UNREPRESENTABLE_JSON_NUMBER", "data");
    refuses(() => add(Array.from({ length: MAX_FIELD_CHARS + 1 }, () => 0)), "INVALID_JSON", "data");
  });

  it("are shown in a tree only with a usable character budget", () => {
    for (const max_chars of [0, -1, 1.5, Number.NaN]) refuses(() => getListTree(db, { ledger_id: ledger, max_chars }), "INVALID_MAX_CHARS", "max_chars");
  });
});

describe("attachment owners and text", () => {
  it("refuse an unclear owner and anything that is not text", () => {
    const add = (patch: object) => () => addAttachment(db, { ledger_id: ledger, name: "log", content: "x", actor_id: a, ...patch });
    refuses(add({ item_id: first, bug_id: "B-001" }), "ATTACHMENT_OWNER_CONFLICT", "item_id"); refuses(add({ item_id: 5 }), "INVALID_ATTACHMENT_OWNER", "item_id");
    for (const name of ["", " ", 4, "n".repeat(MAX_FIELD_CHARS + 1)]) refuses(add({ name }), "INVALID_ATTACHMENT_NAME", "name");
    for (const actor_id of ["", 4, "n".repeat(MAX_FIELD_CHARS + 1)]) refuses(add({ actor_id }), "INVALID_ACTOR", "actor_id");
    for (const content of [undefined, 5, Buffer.from("x"), "x\ud800"]) refuses(add({ content }), "INVALID_ATTACHMENT_CONTENT", "content");
    expect(add({ name: "n".repeat(MAX_FIELD_CHARS), content: "" })()).toMatchObject({ char_length: 0, byte_length: 0 });
  });
});

describe("bug search filters", () => {
  it("name the filter that has the wrong type or no text", () => {
    const bad: Record<string, unknown[]> = { status: ["pending", 1], query: ["", " ", 5], whole_word: ["yes", 1], queries: [[], [" "], [1], "x", Array.from({ length: 51 }, () => "x"), Array.from({ length: 2 })],
      reporter_actor: ["", 4], assigned_to: ["", " ", 4], work_state: ["", 4], has_blocker: ["true", 1], actionable_only: ["true", 0] };
    for (const [field, values] of Object.entries(bad)) for (const value of values) refuses(() => searchBugs(db, { [field]: value } as never), "INVALID_FILTER", field);
    refuses(() => searchBugs(db, { query: "a", queries: ["b"] }), "INVALID_FILTER", "queries"); refuses(() => searchBugs(db, { whole_word: true }), "INVALID_FILTER", "whole_word");
    refuses(() => searchBugs(db, { resolved_since: "2026-01-01T00:00:00Z", status: "open" }), "INVALID_FILTER", "resolved_since");
    for (const limit of [0, 501, 1.5]) refuses(() => searchBugs(db, { limit }), "INVALID_LIMIT", "limit");
    expect(searchBugs(db, { queries: Array.from({ length: 50 }, (_, index) => `t${index}`) })).toMatchObject({ total: 0 });
  });

  it("refuse forged cursors and cursors from other searches", () => {
    bug("one"); bug("two"); const cursor = searchBugs(db, { limit: 1 }).next_cursor!, parts = open(cursor);
    for (const after of ["nope", "{}", "[1,1]", '["",1]', '["L",0]', '["L",1.5]', '["L"]']) refuses(() => searchBugs(db, { limit: 1, cursor: seal({ ...parts, after }) }), "INVALID_CURSOR", "cursor");
    const { fingerprint, ...older } = parts; expect(fingerprint).toBeTypeOf("string"); refuses(() => searchBugs(db, { cursor: seal(older) }), "INVALID_CURSOR", "cursor");
    refuses(() => searchBugs(db, { cursor, query: "o" }), "CURSOR_MISMATCH", "cursor"); expect(searchBugs(db, { limit: 1, cursor })).toMatchObject({ returned: 1, next_cursor: null });
  });

  it("refuse unusable duplicate-search settings", () => {
    for (const mode of ["both", 1]) refuses(() => findCrossLedgerDuplicates(db, { mode: mode as never }), "INVALID_FILTER", "mode");
    for (const min_similarity of [-0.1, 1.1, Number.NaN, "1"]) refuses(() => findCrossLedgerDuplicates(db, { min_similarity: min_similarity as never }), "INVALID_FILTER", "min_similarity");
    for (const include_resolved of ["no", 1]) refuses(() => findCrossLedgerDuplicates(db, { include_resolved: include_resolved as never }), "INVALID_FILTER", "include_resolved");
  });
});

describe("cursors for remaining work and the change feed", () => {
  it("refuse a forged position in remaining work", () => {
    bug("one"); const cursor = remainingWork(db, { ledger_id: ledger, limit: 1 }).next_cursor!, parts = open(cursor);
    for (const after of ["nope", "{}", "[]", '["x","note","y"]', '["","bug","y"]', '["x","bug",3]']) refuses(() => remainingWork(db, { ledger_id: ledger, limit: 1, cursor: seal({ ...parts, after }) }), "INVALID_CURSOR", "cursor");
    refuses(() => remainingWork(db, { ledger_id: ledger, kind: "task", cursor }), "CURSOR_MISMATCH", "cursor");
    expect(remainingWork(db, { ledger_id: ledger, cursor }).returned).toBe(2);
  });

  it("refuse a change-feed position that is malformed, foreign or ahead of the database", () => {
    const cursor = summarizeLedgers(db, {}).change_cursor, parts = open(cursor);
    bug("one"); expect(listBugChanges(db, { cursor }).changes).toHaveLength(1);
    for (const bad of [null, [], { ...parts, version: 2 }, { ...parts, scope: [1] }, { ...parts, scope: "all" }, { ...parts, after_id: "x" }, { ...parts, after_id: "9".repeat(25) }]) refuses(() => listBugChanges(db, { cursor: seal(bad) }), "INVALID_CURSOR", "cursor");
    refuses(() => listBugChanges(db, { cursor: "%%" }), "INVALID_CURSOR", "cursor"); refuses(() => listBugChanges(db, { cursor, ledger_ids: [ledger] }), "CURSOR_MISMATCH", "cursor");
    for (const ahead of [{ after_id: "999" }, { after_triage_id: "999" }]) refuses(() => listBugChanges(db, { cursor: seal({ ...parts, ...ahead }) }), "INVALID_CURSOR", "cursor");
  });
});
