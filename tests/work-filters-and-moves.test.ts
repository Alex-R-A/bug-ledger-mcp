import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { findSimilarToBug, findSimilarToDraft } from "../src/discovery.js";
import {
  addRelatedLink, appendLedgerNote, editTask, listLedgerNotes, listRelatedLinks, moveBug, moveTask, removeRelatedLink, searchTasks, setItemTags, tagCloud,
} from "../src/extended-ops.js";
import { addBug, addListItem, closeBug, createLedger, createList, getBug, getListItem, listAttachments, listWorkHistory, MAX_LIST_DEPTH, removeList, removeListItem, setListItemsDone, type AddBugArgs } from "../src/ops.js";
import { appendProjectNote, createProject, findProjects, getProject, linkChildProject, linkProjectLedger, listProjectLedgers, listProjectNotes, unlinkChildProject, updateProject } from "../src/projects.js";
import { MAX_FIELD_CHARS } from "../src/util.js";

let work: string, db: Db, one: string, two: string;
const a = "a";
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-filters-"))); mkdirSync(join(work, "sub")); mkdirSync(join(work, "subway"));
  for (const file of ["a.ts", "b.ts", "sub/c.ts", "subway/d.ts"]) writeFileSync(join(work, file), Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
  db = openDb(join(work, "l.db")); one = createLedger(db, { project_key: "p", repo_path: work, name: "one" }).ledger_id; two = createLedger(db, { project_key: "p", repo_path: work, name: "two" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const TABLES = ["bugs", "bug_locations", "lists", "list_items", "work_events", "record_links", "projects", "project_links", "project_ledgers", "project_notes", "ledger_notes", "edit_log"];
const snapshot = () => TABLES.map(table => db.prepare(`SELECT * FROM ${table}`).all());
function refuses(operation: () => unknown, code: string, field?: string) {
  const before = snapshot(); expect(operation).toThrowError(expect.objectContaining({ code, ...(field === undefined ? {} : { field }) })); expect(snapshot()).toEqual(before);
}
const bug = (ledger_id: string, patch: Partial<AddBugArgs> = {}) => addBug(db, { ledger_id, title: "t", location: { path: "a.ts", start_line: 1, end_line: 1 }, code_path: "c", invariant: "i", failure: "f",
  reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/w/1", ...patch }).bug_id;
const list = (ledger_id: string, name = "l") => createList(db, { ledger_id, name, actor_id: a }).list_id;
const task = (list_id: string, content: string, patch: object = {}) => addListItem(db, { list_id, content, actor_id: a, ...patch }).item_id;
const revision = (list_id: string) => db.prepare("SELECT revision FROM lists WHERE id=?").pluck().get(list_id) as number;
const close = (ledger_id: string) => db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(ledger_id);
// Notes written within one millisecond are ordered by their random IDs.
const spaceOut = (table: string) => db.prepare(`UPDATE ${table} SET created_at='2026-01-01T00:00:0' || rowid || '.000Z'`).run();
const seal = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const open = (cursor: string) => JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>;

describe("the tag cloud", () => {
  it("counts only the chosen ledgers, kinds and states, most used first and then by name", () => {
    const first = list(one), second = list(two);
    bug(one, { tags: ["zeta", "ui"] }); closeBug(db, { ledger_id: one, bug_id: bug(one, { tags: ["ui", "done"], location: { path: "b.ts", start_line: 1 } }), actor_id: a, resolution: "already_fixed" }); bug(two, { tags: ["ui"] });
    task(first, "t", { tags: ["ui", "alpha"] }); setListItemsDone(db, { item_ids: [task(first, "d", { tags: ["done"] })], actor_id: a }); task(second, "t", { tags: ["zeta"] });
    const cloud = (args: Parameters<typeof tagCloud>[1] = {}) => tagCloud(db, args).tags.map(entry => `${entry.tag}:${entry.bug_count}/${entry.task_count}`);
    expect(cloud()).toEqual(["ui:3/1", "done:1/1", "zeta:1/1", "alpha:0/1"]);
    expect(cloud({ ledger_ids: [one] })).toEqual(["ui:2/1", "done:1/1", "alpha:0/1", "zeta:1/0"]); expect(cloud({ ledger_ids: [two] })).toEqual(["ui:1/0", "zeta:0/1"]);
    expect(cloud({ status: "open" })).toEqual(["ui:2/1", "zeta:1/1", "alpha:0/1"]); expect(cloud({ status: "closed" })).toEqual(["done:1/1", "ui:1/0"]);
    expect(cloud({ kind: "bug" })).toEqual(["ui:3/0", "done:1/0", "zeta:1/0"]); expect(cloud({ kind: "task", status: "closed" })).toEqual(["done:0/1"]);
    expect(tagCloud(db, { limit: 4 })).toMatchObject({ total_tags: 4, returned: 4, truncated: false }); expect(tagCloud(db, { limit: 3 })).toMatchObject({ total_tags: 4, returned: 3, truncated: true });
  });
  it("refuses unknown kinds, states and selections, and names the record whose tags are damaged", () => {
    refuses(() => tagCloud(db, { kind: "list" as never }), "INVALID_FILTER", "kind"); refuses(() => tagCloud(db, { status: "done" as never }), "INVALID_FILTER", "status");
    for (const ledger_ids of [[], "x", Array.from({ length: 501 }, () => one)]) refuses(() => tagCloud(db, { ledger_ids: ledger_ids as never }), "INVALID_LEDGER_SELECTION", "ledger_ids");
    refuses(() => tagCloud(db, { ledger_ids: [one, "L-none"] }), "LEDGER_NOT_FOUND"); for (const limit of [0, 501, 1.5]) refuses(() => tagCloud(db, { limit }), "INVALID_LIMIT", "limit");
    const item_id = task(list(one), "t"); for (const tags of ['"ui"', '["ui",1]']) { db.prepare("UPDATE list_items SET tags=?").run(tags); expect(() => tagCloud(db, {})).toThrowError(expect.objectContaining({ code: "INVALID_STORED_TAGS", extra: expect.objectContaining({ item_id, ledger_id: one }) as unknown })); }
    db.prepare("UPDATE list_items SET tags='[\" \"]'").run(); expect(() => tagCloud(db, {})).toThrowError(expect.objectContaining({ code: "INVALID_TAG", extra: expect.objectContaining({ item_id }) as unknown }));
  });
});

describe("task search", () => {
  it("applies state, assignee, text and tag filters separately and together", () => {
    const first = list(one); const mine = task(first, "Alpha mine", { assigned_to: "w", tags: ["x", "y"] }), free = task(first, "alpha free", { tags: ["x"] }), done = task(first, "beta done", { data: { k: 1 } }); const other = task(list(two), "alpha other");
    setListItemsDone(db, { item_ids: [done], actor_id: "closer", resolution: { r: 1 } });
    const ids = (args: Parameters<typeof searchTasks>[1]) => new Set(searchTasks(db, args).tasks.map(entry => entry.item_id));
    expect(ids({})).toEqual(new Set([mine, free, done, other])); expect(ids({ status: "done" })).toEqual(new Set([done])); expect(ids({ status: "pending" })).toEqual(new Set([mine, free, other]));
    expect(ids({ assigned_to: null })).toEqual(new Set([free, done, other])); expect(ids({ assigned_to: " w " })).toEqual(new Set([mine])); expect(ids({ query: "ALPHA", ledger_ids: [one] })).toEqual(new Set([mine, free]));
    expect(ids({ tags: ["X"] })).toEqual(new Set([mine, free])); expect(ids({ tags: ["x", "y"] })).toEqual(new Set([mine])); expect(ids({ query: "alpha", assigned_to: null, status: "pending", tags: ["x"] })).toEqual(new Set([free]));
    const view = (args: object) => searchTasks(db, { ledger_ids: [one], status: "done", ...args }).tasks[0];
    expect(view({})).toMatchObject({ resolution: { r: 1 }, completed_by: "closer" }); expect(view({})).not.toHaveProperty("data"); expect(view({ include_data: true })).toMatchObject({ data: { k: 1 } }); expect(view({ include_resolution: false })).not.toHaveProperty("resolution");
    expect(searchTasks(db, { query: "free", include_data: true }).tasks[0]).toMatchObject({ data: null, resolution: null });
  });
  it("refuses bad filters and forged positions", () => {
    const first = list(one); task(first, "a"); task(first, "b");
    refuses(() => searchTasks(db, { status: "open" as never }), "INVALID_FILTER", "status"); refuses(() => searchTasks(db, { query: " " }), "INVALID_FIELD", "query"); refuses(() => searchTasks(db, { assigned_to: "" }), "INVALID_FIELD", "assigned_to"); refuses(() => searchTasks(db, { query: "x".repeat(MAX_FIELD_CHARS + 1) }), "INVALID_FIELD", "query");
    for (const tags of ["x", [1], ["x".repeat(MAX_FIELD_CHARS * 3 + 1)]]) refuses(() => searchTasks(db, { tags: tags as never }), "INVALID_TAG", "tags");
    const cursor = searchTasks(db, { limit: 1 }).next_cursor!, parts = open(cursor);
    for (const patch of [{ version: 2 }, { scope: 1 }, { after: "x" }, { after: [1, 2] }, { after: ["only"] }, { after: ["2026", "I-none"] }, { fingerprint: 1 }, { fingerprint: "0".repeat(65) }]) refuses(() => searchTasks(db, { limit: 1, cursor: seal({ ...parts, ...patch }) }), "INVALID_CURSOR", "cursor");
    refuses(() => searchTasks(db, { cursor: seal(null) }), "INVALID_CURSOR", "cursor"); refuses(() => searchTasks(db, { cursor, status: "done" }), "CURSOR_MISMATCH", "cursor"); expect(searchTasks(db, { cursor })).toMatchObject({ returned: 1, next_cursor: null });
  });
});

describe("editing a task's data", () => {
  it("records whole values when either side is not an object, and only changed fields otherwise", () => {
    const list_id = list(one), item_id = task(list_id, "c"), events = () => listWorkHistory(db, { ledger_id: one, item_id }).events.filter(entry => entry.event_type === "edited").map(entry => [entry.old_value, entry.new_value]);
    const edit = (data: unknown) => editTask(db, { item_id, list_id, actor_id: a, expected_list_revision: revision(list_id), data });
    for (const data of [[1], { x: 1, y: undefined }, { x: 1, z: null }, "text", false]) edit(data);
    expect(events()).toEqual([[{ data: null }, { data: [1] }], [{ data: [1] }, { data: { x: 1 } }], [{ data_fields: {} }, { data_fields: { z: null } }], [{ data: { x: 1, z: null } }, { data: "text" }], [{ data: "text" }, { data: false }]]);
    expect(getListItem(db, { item_id }).item.data).toBe(false); refuses(() => edit("x".repeat(MAX_FIELD_CHARS)), "LEDGER_ERROR", "data");
    const content = (value: string) => editTask(db, { item_id, list_id, actor_id: a, expected_list_revision: revision(list_id), content: value }); refuses(() => content(" "), "INVALID_FIELD", "content"); refuses(() => content("c".repeat(MAX_FIELD_CHARS + 1)), "INVALID_FIELD", "content");
    expect(content("c".repeat(MAX_FIELD_CHARS))).toMatchObject({ changed: ["content"] }); expect(getListItem(db, { item_id }).item.data).toBe(false);
  });
  it("marks every list above it as changed, so stale readers notice", () => {
    const top = list(one), nested = task(top, "n", { kind: "list" }), inner = getListItem(db, { item_id: nested }).item.child_list_id!, item_id = task(inner, "c"), before = [revision(top), revision(inner)];
    setItemTags(db, { item_id, list_id: inner, tags: ["t"], expected_list_revision: before[1], actor_id: a }); editTask(db, { item_id, list_id: inner, expected_list_revision: before[1] + 1, actor_id: a, content: "d" });
    expect([revision(top), revision(inner)]).toEqual([before[0] + 2, before[1] + 2]);
  });
});

describe("moving records", () => {
  it("moves a bug only between open ledgers, and only where its files still belong", () => {
    const bug_id = bug(one), inside = bug(one, { location: { path: "sub/c.ts", start_line: 1 } }), beside = bug(one, { location: { path: "subway/d.ts", start_line: 1 } }); const sub = createLedger(db, { project_key: "p", repo_path: join(work, "sub"), name: "sub" }).ledger_id;
    const move = (id: string, target_ledger_id: string, expected_revision = 1) => () => moveBug(db, { ledger_id: one, bug_id: id, target_ledger_id, expected_revision, actor_id: a });
    const before = snapshot(); expect(move(bug_id, one)()).toMatchObject({ moved: false, bug_id, revision: 1, locations_remapped: 0 }); expect(snapshot()).toEqual(before);
    refuses(move(bug_id, two, 2), "REVISION_CONFLICT"); refuses(move(bug_id, sub), "BUG_MOVE_LOCATION_OUTSIDE_TARGET", "target_ledger_id"); refuses(move(beside, sub), "BUG_MOVE_LOCATION_OUTSIDE_TARGET", "target_ledger_id");
    const moved = move(inside, sub)(); expect(moved).toMatchObject({ moved: true, revision: 2, locations_remapped: 1 }); expect(db.prepare("SELECT path FROM bug_locations WHERE ledger_id=?").pluck().all(sub)).toEqual(["c.ts"]);
    expect(move(beside, two)()).toMatchObject({ moved: true, locations_remapped: 0 }); refuses(() => getBug(db, { ledger_id: one, bug_id: beside }), "BUG_MOVED");
    close(two); refuses(move(bug_id, two), "LEDGER_CLOSED"); db.prepare("UPDATE ledgers SET status='open' WHERE id=?").run(two); close(one); refuses(move(bug_id, two), "LEDGER_CLOSED");
    db.prepare("UPDATE ledgers SET status='open'").run(); db.prepare("UPDATE bugs SET revision=?").run(Number.MAX_SAFE_INTEGER); refuses(move(bug_id, two, Number.MAX_SAFE_INTEGER), "REVISION_EXHAUSTED");
  });

  it("moves a nested list up to the depth limit and no deeper, and never into itself", () => {
    const chain = (ledger_id: string, depth: number, name: string) => { const lists = [list(ledger_id, name)], items: string[] = []; while (lists.length < depth) { items.push(task(lists.at(-1)!, "n", { kind: "list" })); lists.push(getListItem(db, { item_id: items.at(-1)! }).item.child_list_id!); } return { lists, items }; };
    const source = chain(one, 3, "source"), target = chain(two, MAX_LIST_DEPTH - 1, "target"), [item_id] = source.items;
    const move = (target_list_id: string, patch = {}) => () => moveTask(db, { item_id, source_list_id: source.lists[0], target_list_id, expected_source_revision: revision(source.lists[0]), expected_target_revision: revision(target_list_id), actor_id: a, ...patch });
    refuses(move(target.lists.at(-1)!), "LIST_DEPTH_EXCEEDED", "target_list_id"); refuses(move(source.lists[2]), "LIST_CYCLE", "target_list_id"); refuses(move(target.lists[0], { expected_target_revision: 999 }), "REVISION_CONFLICT", "expected_target_revision"); refuses(move(target.lists[0], { source_list_id: target.lists[0] }), "ITEM_MOVED", "source_list_id");
    close(two); refuses(move(target.lists[0]), "LEDGER_CLOSED"); db.prepare("UPDATE ledgers SET status='open'").run();
    expect(move(target.lists.at(-2)!)()).toMatchObject({ moved: true, from_ledger_id: one, ledger_id: two, moved_lists: 2 });
    expect(db.prepare("SELECT DISTINCT ledger_id FROM lists WHERE id IN (?,?)").pluck().all(source.lists[1], source.lists[2])).toEqual([two]);
    const history = listWorkHistory(db, { ledger_id: two, item_id }).events.at(-1)!; expect(history).toMatchObject({ event_type: "moved_in", list_id: target.lists.at(-2), related_list_id: source.lists[0] });
    expect(listWorkHistory(db, { ledger_id: one, item_id: source.items[1] }).events.filter(event => event.ledger_id === one).at(-1)).toMatchObject({ event_type: "moved_out", list_id: source.lists[1], related_list_id: null });
  });
});

describe("empty work reads", () => {
  it("distinguishes unknown lists from quiet polls, including historical and related-only membership", () => {
    const list_id = list(one), address = { ledger_id: one, list_id };
    for (const id of ["", "not-a-list"]) refuses(() => listWorkHistory(db, { ...address, list_id: id }), "LIST_NOT_FOUND", "list_id");
    expect(() => listWorkHistory(db, { ledger_id: two, list_id })).toThrowError(expect.objectContaining({
      code: "LIST_LEDGER_MISMATCH", field: "ledger_id", extra: expect.objectContaining({ current_ledger_id: one }),
    }));
    removeList(db, { list_id, actor_id: a });
    const last = listWorkHistory(db, address).events.at(-1)!;
    expect(last.event_type).toBe("removed");
    const poll = { ...address, after_event_id: last.event_id };
    expect(listWorkHistory(db, poll).returned).toBe(0);
    db.exec("UPDATE work_events SET related_list_id=list_id, list_id=NULL");
    expect(listWorkHistory(db, address).events.at(-1)?.event_id).toBe(last.event_id);
    expect(listWorkHistory(db, poll).returned).toBe(0);
  });

  it("keeps legacy owners without history readable and rejects an unknown attachment owner", () => {
    const list_id = list(one), item_id = task(list_id, "legacy");
    db.exec("DELETE FROM work_events");
    expect(listWorkHistory(db, { ledger_id: one, list_id }).returned).toBe(0);
    expect(listAttachments(db, { ledger_id: one, item_id }).total).toBe(0);
    refuses(() => listAttachments(db, { ledger_id: one, item_id: "typo" }), "ITEM_NOT_FOUND", "item_id");
  });
});

describe("related records", () => {
  it("link only open, different records, and keep the address of one that is gone", () => {
    const left = { kind: "bug" as const, ledger_id: one, record_id: bug(one) }, item_id = task(list(two), "target text"), right = { kind: "item" as const, ledger_id: two, record_id: item_id };
    refuses(() => addRelatedLink(db, { left, right: left, actor_id: a }), "SELF_LINK"); refuses(() => addRelatedLink(db, { left, right: { ...right, ledger_id: one }, actor_id: a }), "ITEM_WRONG_LEDGER"); refuses(() => addRelatedLink(db, { left, right: { ...right, kind: "list" as never }, actor_id: a }), "INVALID_RECORD_KIND", "kind"); refuses(() => addRelatedLink(db, { left: { ...left, record_id: " " }, right, actor_id: a }), "INVALID_FIELD", "record_id");
    for (const ledger of [one, two]) { close(ledger); refuses(() => addRelatedLink(db, { left, right, actor_id: a }), "LEDGER_CLOSED"); db.prepare("UPDATE ledgers SET status='open'").run(); }
    const link = addRelatedLink(db, { left: right, right: left, actor_id: a }); expect(addRelatedLink(db, { left, right, actor_id: a })).toEqual({ ...link, created: false });
    for (const ledger of [one, two]) { close(ledger); refuses(() => removeRelatedLink(db, { link_id: link.link_id, actor_id: a }), "LEDGER_CLOSED"); db.prepare("UPDATE ledgers SET status='open'").run(); }
    const seen = () => { const [entry] = listRelatedLinks(db, left).links; return [entry.left, entry.right].find(end => end.kind === "item"); };
    expect(seen()).toEqual({ ...right, title: "target text", task_status: "pending", available: true });
    removeListItem(db, { item_id, actor_id: a });
    expect(seen()).toEqual({ ...right, title: null, available: false });
    db.prepare("DELETE FROM work_events").run();
    expect(seen()).toEqual({ ...right, title: null, available: false });
    expect(removeRelatedLink(db, { link_id: link.link_id, actor_id: a })).toMatchObject({ removed: true }); expect(removeRelatedLink(db, { link_id: link.link_id, actor_id: a })).toMatchObject({ removed: false });
  });
  it("name only the files where two bugs really overlap", () => {
    const at = (path: string, start_line: number, end_line: number) => ({ path, start_line, end_line });
    const seed = bug(one, { location: at("a.ts", 5, 10), additional_locations: [at("b.ts", 5, 10)] }), both = bug(one, { location: at("b.ts", 10, 12), additional_locations: [at("a.ts", 1, 5)] });
    const single = bug(one, { location: at("a.ts", 10, 10), additional_locations: [at("b.ts", 11, 20)] }); bug(one, { location: at("a.ts", 11, 20), additional_locations: [at("b.ts", 1, 4)] });
    const expected = new Map([[both, [join(work, "a.ts"), join(work, "b.ts")]], [single, [join(work, "a.ts")]]]);
    const paths = (matches: { bug_id: string; why?: object }[]) => new Map(matches.map(match => [match.bug_id, (match.why as { overlap_paths: string[] }).overlap_paths]));
    expect(paths(findSimilarToBug(db, { ledger_id: one, bug_id: seed, ledger_ids: [one], mode: "location" }).matches)).toEqual(expected);
    expect(paths(findSimilarToDraft(db, { ledger_id: one, mode: "location", locations: [at("b.ts", 5, 10), at("a.ts", 5, 10)] }).matches.filter(match => match.bug_id !== seed))).toEqual(expected);
  });
  it("lists ledger notes within the budget and refuses forged positions", () => {
    for (const text of ["one", "two", "three"]) appendLedgerNote(db, { ledger_id: one, actor_id: a, text });
    spaceOut("ledger_notes");
    for (const max_chars of [0, 1.5, MAX_FIELD_CHARS + 1]) refuses(() => listLedgerNotes(db, { ledger_id: one, max_chars }), "INVALID_MAX_CHARS", "max_chars");
    const exact = listLedgerNotes(db, { ledger_id: one, limit: 2 }); expect(listLedgerNotes(db, { ledger_id: one, max_chars: exact.serialized_chars }).returned).toBe(2); expect(listLedgerNotes(db, { ledger_id: one, max_chars: exact.serialized_chars - 1 }).returned).toBe(1);
    for (const after of [["x"], ["x", "N-none"], []]) refuses(() => listLedgerNotes(db, { ledger_id: one, cursor: seal({ ...open(exact.next_cursor!), after }) }), "INVALID_CURSOR", "cursor"); expect(listLedgerNotes(db, { ledger_id: one, cursor: exact.next_cursor! }).notes.map(note => note.text)).toEqual(["three"]);
  });
});

describe("projects", () => {
  const project = (project_key: string, name = project_key) => createProject(db, { project_key, name, actor_id: a }).project_id;
  const at = (project_id: string) => getProject(db, { project_id }).revision;
  const child = (parent_id: string, child_id: string) => linkChildProject(db, { parent_id, child_id, expected_revision: at(parent_id), actor_id: a });

  it("are found by key, part of the name or parent, and each filter really filters", () => {
    const shop = project("shop", "Web Shop"), api = project("api", "Shop API"), tool = project("tool", "Tools"); child(shop, api); child(shop, tool); child(tool, api);
    const names = (args: Parameters<typeof findProjects>[1]) => findProjects(db, args).projects.map(entry => entry.project_id).sort();
    expect(names({})).toHaveLength(4); expect(names({ project_key: "shop" })).toEqual([shop]); expect(names({ name_fragment: "SHOP" })).toEqual([shop, api].sort()); expect(names({ parent_id: shop })).toEqual([api, tool].sort()); expect(names({ parent_id: shop, name_fragment: "shop" })).toEqual([api]);
    refuses(() => findProjects(db, { project_key: " " }), "INVALID_TEXT", "project_key"); refuses(() => findProjects(db, { project_key: "x\ud800" }), "INVALID_TEXT", "project_key"); refuses(() => findProjects(db, { name_fragment: "" }), "INVALID_TEXT", "name_fragment"); refuses(() => findProjects(db, { parent_id: "P-none" }), "PROJECT_NOT_FOUND");
    for (const limit of [0, 1.5]) refuses(() => findProjects(db, { limit }), "INVALID_LIMIT", "limit"); for (const max_chars of [0, 1.5]) refuses(() => findProjects(db, { max_chars }), "INVALID_MAX_CHARS", "max_chars");
    const cursor = findProjects(db, { limit: 1 }).next_cursor!, parts = open(cursor);
    for (const bad of ["", "%%", seal(null), seal([]), seal({ ...parts, version: 2 }), seal({ ...parts, scope: 1 }), seal({ ...parts, after: 1 }), seal({ ...parts, fingerprint: "x" })]) refuses(() => findProjects(db, { cursor: bad }), "INVALID_CURSOR", "cursor");
    refuses(() => findProjects(db, { cursor, parent_id: shop }), "CURSOR_MISMATCH", "cursor"); expect(findProjects(db, { cursor }).returned).toBe(3);
  });

  it("share children without counting a ledger twice, and refuse loops", () => {
    const top = project("top"), left = project("left"), right = project("right"), shared = project("shared"); child(top, left); child(top, right); child(left, shared); child(right, shared);
    for (const project_id of [left, shared]) linkProjectLedger(db, { project_id, ledger_id: one, expected_revision: at(project_id), actor_id: a }); linkProjectLedger(db, { project_id: top, ledger_id: two, expected_revision: at(top), actor_id: a });
    const ledgers = (include_descendants?: boolean) => listProjectLedgers(db, { project_id: top, include_descendants }).ledgers.map(entry => entry.ledger_id).sort(); expect(ledgers()).toEqual([two]); expect(ledgers(false)).toEqual([two]); expect(ledgers(true)).toEqual([one, two].sort());
    refuses(() => child(top, top), "PROJECT_CYCLE", "child_id"); refuses(() => child(shared, top), "PROJECT_CYCLE"); refuses(() => listProjectLedgers(db, { project_id: top, include_descendants: "yes" as never }), "LEDGER_ERROR", "include_descendants");
    const before = at(left), again = child(left, shared); expect(again).toMatchObject({ changed: false, revision: before }); const removed = unlinkChildProject(db, { parent_id: left, child_id: shared, expected_revision: before, actor_id: a }); expect(removed).toMatchObject({ linked: false, changed: true, revision: before + 1, child_revision: at(shared) }); expect(at(left)).toBe(before + 1);
    refuses(() => linkProjectLedger(db, { project_id: top, ledger_id: "L-none", expected_revision: at(top), actor_id: a }), "LEDGER_NOT_FOUND", "ledger_id");
    db.pragma("foreign_keys = OFF"); db.prepare("DELETE FROM projects WHERE id=?").run(right); refuses(() => listProjectLedgers(db, { project_id: top, include_descendants: true }), "PROJECT_GRAPH_INVALID");
  });

  it("change only what is given, and keep notes in order with their author's model", () => {
    const project_id = createProject(db, { project_key: "Mine", name: " Mine ", description: "first", actor_id: a, model: "m" }).project_id; expect(getProject(db, { project_id })).toMatchObject({ name: "Mine", description: "first", creator_model: "m" });
    const update = (patch: object) => updateProject(db, { project_id, expected_revision: at(project_id), actor_id: a, ...patch });
    expect(update({ name: " New " })).toMatchObject({ name: "New", description: "first", revision: 2 }); expect(update({ description: "" })).toMatchObject({ name: "New", description: "", revision: 3 }); expect(update({ name: "New " })).toMatchObject({ revision: 3 });
    refuses(() => update({}), "EMPTY_PROJECT_UPDATE"); refuses(() => update({ name: " " }), "INVALID_TEXT", "name"); refuses(() => update({ description: 4 }), "INVALID_TEXT", "description"); refuses(() => update({ name: "x", actor_id: "" }), "INVALID_TEXT", "actor_id"); for (const expected_revision of [0, 1.5]) refuses(() => update({ name: "x", expected_revision }), "INVALID_REVISION", "expected_revision");
    refuses(() => appendProjectNote(db, { project_id, text: "t", actor_id: a, model: " " }), "INVALID_TEXT", "model"); appendProjectNote(db, { project_id, text: "one", actor_id: a, model: "m1" }); appendProjectNote(db, { project_id, text: "two", actor_id: a }); spaceOut("project_notes");
    const page = listProjectNotes(db, { project_id, limit: 1 }); expect(page.notes).toMatchObject([{ text: "one", model: "m1" }]); expect(listProjectNotes(db, { project_id, cursor: page.next_cursor! }).notes).toMatchObject([{ text: "two", model: null }]);
    for (const after of ["x", "{}", "[1,2]", '["a"]', '["a",1]']) refuses(() => listProjectNotes(db, { project_id, cursor: seal({ ...open(page.next_cursor!), after }) }), "INVALID_CURSOR", "cursor");
    db.pragma("ignore_check_constraints = ON"); db.prepare("UPDATE projects SET revision=0 WHERE id=?").run(project_id); expect(() => getProject(db, { project_id })).toThrowError(expect.objectContaining({ code: "PROJECT_REVISION_INVALID", extra: { project_id } }));
  });
});
