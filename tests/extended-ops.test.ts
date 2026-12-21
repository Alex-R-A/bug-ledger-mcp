import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, addListItem, appendBugNote, closeLedger, createLedger, createList, getListItem, listLists, listWorkHistory, MAX_LIST_DEPTH, removeListItem, searchBugs, setListItemsDone, summarizeLedgers } from "../src/ops.js";
import { resolveBug } from "../src/workflow.js";
import { nextBugSeq, publicBugId, resolveBugSeq } from "../src/identity.js";
import { addRelatedLink, appendLedgerNote, listLedgerNotes, listRelatedLinks, moveBug, moveTask, removeRelatedLink, searchTasks, setItemTags, tagCloud } from "../src/extended-ops.js";

let work: string, project: string, db: Db, a: string, b: string, listCounter: number;
beforeEach(() => {
  listCounter = 0;
  work = mkdtempSync(join(tmpdir(), "ledger-extended-")); project = join(work, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "app.ts"), "export function identity(value) {\n  return value + 1;\n}\n");
  db = openDb(join(work, "ledger.db"));
  a = createLedger(db, { project_key: "test", repo_path: project, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "test", repo_path: project, name: "B" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function bug(owner = a, title = "identity increments") {
  return addBug(db, { ledger_id: owner, title, location: { path: "src/app.ts", start_line: 2 }, actor_id: "finder", model: "test/model/1",
    code_path: "identity(4)", invariant: "return input unchanged", failure: "adds one", evidence: "return value + 1", smallest_safe_fix: "return value",
    reproduction: { steps: ["call identity(4)"], observed: "5", expected: "4" }, severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["pipeline"],
    verdict: "confirmed", verdict_rationale: "checked return", counter_evidence: "a deliberately broken fixture" });
}
function task(owner = a, content = "Pipeline work", data: unknown = { programme: "private evidence" }) {
  const listId = createList(db, { ledger_id: owner, actor_id: "finder", name: `tasks-${++listCounter}` }).list_id;
  const itemId = addListItem(db, { list_id: listId, actor_id: "finder", content, data }).item_id;
  return { listId, itemId };
}
function rev(listId: string): number { return (db.prepare("SELECT revision FROM lists WHERE id=?").get(listId) as { revision: number }).revision; }
function tagging(itemId: string, values: string[]) {
  const row = db.prepare("SELECT list_id FROM list_items WHERE id=?").get(itemId) as { list_id: string };
  return setItemTags(db, { item_id: itemId, list_id: row.list_id, tags: values, expected_list_revision: rev(row.list_id), actor_id: "finder" });
}
function moved(itemId: string, targetList: string) {
  const source = db.prepare("SELECT list_id FROM list_items WHERE id=?").get(itemId) as { list_id: string };
  return moveTask(db, { item_id: itemId, source_list_id: source.list_id, target_list_id: targetList, expected_source_revision: rev(source.list_id), expected_target_revision: rev(targetList), actor_id: "mover" });
}

describe("ledger notes and task discovery", () => {
  it("uses creation instants and tied IDs for list and task pages", () => {
    const rows = [task(), task(), task()];
    for (const [i, at] of ["2026-11-01T10:00:00+02:00", "2026-11-01T08:00:00Z", "2026-11-01T09:00:00Z"].entries()) {
      db.prepare("UPDATE lists SET created_at=? WHERE id=?").run(at, rows[i].listId);
      db.prepare("UPDATE list_items SET created_at=? WHERE id=?").run(at, rows[i].itemId);
    }
    const lists = [rows[0].listId, rows[1].listId].sort().concat(rows[2].listId);
    const items = [rows[0].itemId, rows[1].itemId].sort().concat(rows[2].itemId);
    expect(searchTasks(db, {}).tasks.map(row => row.item_id)).toEqual(items);
    let listCursor: string | undefined, taskCursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = listLists(db, { ledger_id: a, limit: 1, cursor: listCursor });
      const result = searchTasks(db, { ledger_ids: [a], limit: 1, cursor: taskCursor, max_bytes: 4096 });
      expect(page.lists.map(row => row.list_id)).toEqual([lists[i]]);
      expect(result.tasks.map(row => row.item_id)).toEqual([items[i]]);
      listCursor = page.next_cursor ?? undefined; taskCursor = result.next_cursor ?? undefined;
    }
    expect([listCursor, taskCursor]).toEqual([undefined, undefined]);
  });

  it("checks calendar validity before trusting the raw task index order", () => {
    const { listId: list_id, itemId: first } = task();
    const second = addListItem(db, { list_id, actor_id: "finder", content: "other" }).item_id;
    const set = db.prepare("UPDATE list_items SET created_at=? WHERE id=?");
    set.run("2026-01-01T00:00:00.000Z", first);
    set.run("2026-02-28T00:00:00.000Z", second);
    const ids = () => searchTasks(db, { list_id }).tasks.map(row => row.item_id);
    expect(ids()).toEqual([first, second]);
    set.run("2026-02-30T00:00:00.000Z", second);
    expect(ids()).toEqual([second, first]);
  });

  it("breaks ledger handoff ties by append order and rejects a cursor for the old ID order", () => {
    const at = "2026-11-01T08:00:00.000Z", ids = ["N-z", "N-a", "N-m"];
    const insert = db.prepare("INSERT INTO ledger_notes(rowid,id,ledger_id,actor_id,text,created_at) VALUES(?,?,?,'fixture',?,?)");
    ids.forEach((id, i) => insert.run(9007199254740992n + BigInt(i), id, a, "handoff " + i, at));
    for (const order of ["oldest", "newest"] as const) {
      const args = { ledger_id: a, order, limit: 2, query: "handoff", include_text: false };
      const page = listLedgerNotes(db, args);
      const rest = listLedgerNotes(db, { ...args, cursor: page.next_cursor!, limit: 1 });
      expect([...page.notes, ...rest.notes].map(note => note.note_id)).toEqual(order === "oldest" ? ids : [...ids].reverse());
      expect(rest.next_cursor).toBeNull();
    }
    const hash = createHash("sha256");
    for (const id of [...ids].sort()) hash.update(JSON.stringify([at, id])).update("\n");
    const oldCursor = { version: 1, scope: JSON.stringify({ ledger_id: a }), after: [at, "N-a"], fingerprint: hash.digest("hex") };
    expect(() => listLedgerNotes(db, { ledger_id: a, cursor: Buffer.from(JSON.stringify(oldCursor)).toString("base64url") }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("orders ledger notes by instant across offsets and pages", () => {
    const insert = db.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES(?,?,'fixture',?,?)");
    insert.run("N-unknown", a, "unknown", "unknown");
    insert.run("N-early-1", a, "early offset", "2026-11-01T10:00:00+02:00");
    insert.run("N-early-2", a, "early utc", "2026-11-01T08:00:00Z");
    insert.run("N-late", a, "late", "2026-11-01T09:00:00Z");
    const first = listLedgerNotes(db, { ledger_id: a, limit: 1 });
    const oldRows = db.prepare("SELECT created_at,id FROM ledger_notes WHERE ledger_id=? ORDER BY created_at,id").raw().all(a) as string[][];
    const hash = createHash("sha256");
    for (const row of oldRows) hash.update(JSON.stringify(row)).update("\n");
    const oldCursor = { version: 1, scope: JSON.stringify({ ledger_id: a }), after: oldRows[0], fingerprint: hash.digest("hex") };
    expect(() => listLedgerNotes(db, { ledger_id: a, cursor: Buffer.from(JSON.stringify(oldCursor)).toString("base64url") }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const notes = [...first.notes];
    let cursor = first.next_cursor;
    while (cursor) {
      const page = listLedgerNotes(db, { ledger_id: a, limit: 1, cursor });
      notes.push(...page.notes); cursor = page.next_cursor;
    }
    expect(notes.map(note => note.note_id)).toEqual(["N-unknown", "N-early-1", "N-early-2", "N-late"]);
    expect(notes[1].created_at).toBe("2026-11-01T10:00:00+02:00");
    expect(() => listLedgerNotes(db, { ledger_id: a, order: "latest" as never }))
      .toThrowError(expect.objectContaining({ code: "INVALID_FIELD", field: "order" }));
    const reverse = { ledger_id: a, order: "newest" as const, include_text: false, limit: 1 };
    expect(() => listLedgerNotes(db, { ...reverse, cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    const ids: string[] = [];
    for (let i = 0; i < notes.length; i++) {
      const page = listLedgerNotes(db, { ...reverse, cursor: cursor ?? undefined });
      expect(page.notes[0]).not.toHaveProperty("text");
      expect(page.serialized_chars).toBe(JSON.stringify(page.notes[0]).length);
      ids.push(page.notes[0].note_id);
      cursor = page.next_cursor;
    }
    expect(cursor).toBeNull();
    expect(ids).toEqual(["N-late", "N-early-2", "N-early-1", "N-unknown"]);
  });
  it("bounds new task tags while allowing searches and unchanged edits for oversized older sets", () => {
    const listId = createList(db, { ledger_id: a, actor_id: "finder", name: "large tags" }).list_id;
    const within = ["a".repeat(20000), "b".repeat(19993)], over = ["a".repeat(20000), "b".repeat(20000)];
    expect(JSON.stringify(within)).toHaveLength(40000); expect(JSON.stringify(over)).toHaveLength(40007);
    const good = addListItem(db, { list_id: listId, content: "at limit", actor_id: "finder", tags: within }).item_id;
    expect(tagging(good, [...within].reverse())).toMatchObject({ changed: false });
    expect(searchTasks(db, { ledger_ids: [a], tags: within }).tasks.map(row => row.item_id)).toContain(good);
    const beforeRevision = rev(listId), beforeCount = db.prepare("SELECT COUNT(*) AS n FROM list_items").get();
    expect(() => addListItem(db, { list_id: listId, content: "over limit", actor_id: "finder", tags: over }))
      .toThrowError(expect.objectContaining({ code: "INVALID_TAG", field: "tags" }));
    expect(rev(listId)).toBe(beforeRevision); expect(db.prepare("SELECT COUNT(*) AS n FROM list_items").get()).toEqual(beforeCount);
    const legacy = addListItem(db, { list_id: listId, content: "older oversized set", actor_id: "finder" }).item_id;
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(JSON.stringify(over), legacy);
    const revision = rev(listId), history = db.prepare("SELECT COUNT(*) AS n FROM work_events").get();
    expect(tagging(legacy, [...over].reverse())).toMatchObject({ changed: false, list_revision: revision });
    expect(searchTasks(db, { ledger_ids: [a], tags: over }).tasks.map(row => row.item_id)).toEqual([legacy]);
    expect(() => tagging(legacy, [over[0], "c".repeat(20000)]))
      .toThrowError(expect.objectContaining({ code: "INVALID_TAG", field: "tags" }));
    expect(rev(listId)).toBe(revision); expect(db.prepare("SELECT COUNT(*) AS n FROM work_events").get()).toEqual(history);
    expect(tagging(legacy, [over[0]])).toMatchObject({ changed: true });
    expect(searchTasks(db, { ledger_ids: [a], tags: over }).total).toBe(0);
  });
  it("appends attributed notes and pages without losing an over-budget first note", () => {
    const first = appendLedgerNote(db, { ledger_id: a, actor_id: "finder", text: "History one" });
    const second = appendLedgerNote(db, { ledger_id: a, actor_id: "reviewer", text: "History two" });
    appendLedgerNote(db, { ledger_id: b, actor_id: "other", text: "not selected" });
    const page = listLedgerNotes(db, { ledger_id: a, max_chars: 1 });
    expect(page).toMatchObject({ total: 2, returned: 1 });
    expect(page.serialized_chars).toBeGreaterThan(1);
    const next = listLedgerNotes(db, { ledger_id: a, cursor: page.next_cursor!, max_chars: 1 });
    expect(new Set([...page.notes, ...next.notes].map(note => note.note_id))).toEqual(new Set([first.note_id, second.note_id]));
    expect(next.next_cursor).toBeNull();
    expect(() => listLedgerNotes(db, { ledger_id: b, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    closeLedger(db, { ledger_id: a });
    expect(() => appendLedgerNote(db, { ledger_id: a, actor_id: "finder", text: "forbidden" })).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(listLedgerNotes(db, { ledger_id: a }).total).toBe(2);
  });

  it("normalizes task tags, keeps no-op revisions, and rejects stale or structural edits", () => {
    const t = task(), initial = rev(t.listId);
    const changed = setItemTags(db, { item_id: t.itemId, list_id: t.listId, tags: ["API", "pipeline", "api"], expected_list_revision: initial, actor_id: "finder" });
    expect(changed).toMatchObject({ tags: ["api", "pipeline"], changed: true, list_revision: initial + 1 });
    expect(setItemTags(db, { item_id: t.itemId, list_id: t.listId, tags: ["pipeline", "Api"], expected_list_revision: changed.list_revision, actor_id: "finder" }))
      .toMatchObject({ changed: false, list_revision: changed.list_revision });
    expect(() => setItemTags(db, { item_id: t.itemId, list_id: t.listId, tags: [], expected_list_revision: initial, actor_id: "finder" })).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    const nested = addListItem(db, { list_id: t.listId, actor_id: "finder", content: "nested", kind: "list" });
    expect(() => tagging(nested.item_id, ["invalid"])).toThrowError(expect.objectContaining({ code: "ITEM_NOT_TASK" }));
    const history = listWorkHistory(db, { ledger_id: a, item_id: t.itemId });
    expect(history.events.filter(event => event.event_type === "tags_changed")).toHaveLength(1);
  });

  it("searches selected ledgers with ANDed tags, content, status and timestamp filters", () => {
    const one = task(a, "Pipeline API work"), two = task(b, "Pipeline worker"), other = task(b, "Unrelated work");
    tagging(one.itemId, ["API", "pipeline"]); tagging(two.itemId, ["pipeline"]);
    setListItemsDone(db, { item_ids: [two.itemId], actor_id: "finisher", resolution: { kept: true } });
    expect(searchTasks(db, { query: "pipeline" }).total).toBe(2);
    expect(searchTasks(db, { ledger_ids: [a], tags: ["API", "pipeline"], assigned_to: null }).tasks.map(t => t.item_id)).toEqual([one.itemId]);
    expect(searchTasks(db, { status: "done", completed_since: "2000-01-01T00:00:00Z" }).tasks.map(t => t.item_id)).toEqual([two.itemId]);
    expect(searchTasks(db, { status: "pending" }).total).toBe(2);
    expect(searchTasks(db, { query: "private evidence" }).total).toBe(0);
    const metadata = searchTasks(db, { ledger_ids: [a] }).tasks[0];
    expect(metadata).not.toHaveProperty("data");
    expect(searchTasks(db, { ledger_ids: [a], include_data: true }).tasks[0]).toHaveProperty("data", { programme: "private evidence" });
    expect(() => searchTasks(db, { status: "pending", completed_since: "2000-01-01T00:00:00Z" })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => searchTasks(db, { created_since: "2026-02-30T00:00:00Z" })).toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP" }));
    const page = searchTasks(db, { limit: 1 }), next = searchTasks(db, { limit: 1, cursor: page.next_cursor! });
    expect(page.tasks[0].item_id).not.toBe(next.tasks[0].item_id);
    expect(() => searchTasks(db, { limit: 1, cursor: page.next_cursor!, tags: ["different"] })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(searchTasks(db, { ledger_ids: [b] }).tasks.map(t => t.item_id)).toContain(other.itemId);
  });

  it("counts bug and task tags separately without counting structural nested lists", () => {
    bug(); const t = task(); tagging(t.itemId, ["Pipeline", "API"]);
    addListItem(db, { list_id: t.listId, actor_id: "finder", kind: "list", content: "structural" });
    expect(tagCloud(db, { ledger_ids: [a] }).tags).toEqual([
      { tag: "pipeline", bug_count: 1, task_count: 1, total: 2 }, { tag: "api", bug_count: 0, task_count: 1, total: 1 },
    ]);
    setListItemsDone(db, { item_ids: [t.itemId], actor_id: "finisher" });
    expect(tagCloud(db, { kind: "task", status: "closed" }).tags).toHaveLength(2);
    expect(tagCloud(db, { kind: "task", status: "open" }).tags).toEqual([]);
    expect(tagCloud(db, { limit: 1 })).toMatchObject({ total_tags: 2, returned: 1, truncated: true });
  });

  it("matches non-ASCII letter case while preserving total, cursor and metadata-only reads", () => {
    const one = task(a, "\u00c9TUDES one", { marker: "first payload" });
    const two = task(b, "\u00e9tudes two", { marker: "second payload" });
    task(b, "unrelated");
    tagging(one.itemId, ["pipeline"]); tagging(two.itemId, ["pipeline"]);
    expect(searchTasks(db, { query: "\u00c9tUdEs" }).total).toBe(2);
    expect(searchTasks(db, { ledger_ids: [a], query: "\u00e9tudes" }).tasks.map(row => row.item_id)).toEqual([one.itemId]);
    const first = searchTasks(db, { query: "\u00e9TUDES", tags: ["Pipeline"], limit: 1 });
    expect(first).toMatchObject({ total: 2, returned: 1 });
    expect(first.tasks[0]).not.toHaveProperty("data");
    const second = searchTasks(db, { query: "\u00e9TUDES", tags: ["Pipeline"], limit: 1, cursor: first.next_cursor!, include_data: true });
    expect(second).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    expect(new Set([...first.tasks, ...second.tasks].map(row => row.item_id))).toEqual(new Set([one.itemId, two.itemId]));
    expect(second.tasks[0].data).toEqual(second.tasks[0].item_id === one.itemId ? { marker: "first payload" } : { marker: "second payload" });
  });

  it("rejects malformed inner cursor positions rather than silently skipping records", () => {
    appendLedgerNote(db, { ledger_id: a, actor_id: "finder", text: "one" });
    appendLedgerNote(db, { ledger_id: a, actor_id: "finder", text: "two" });
    const noteCursor = JSON.parse(Buffer.from(listLedgerNotes(db, { ledger_id: a, limit: 1 }).next_cursor!, "base64url").toString());
    for (const after of [[], ["not-a-time", "N-0000000000000001"], ["2026-01-01T00:00:00Z", "invalid"]]) {
      const bad = Buffer.from(JSON.stringify({ ...noteCursor, after })).toString("base64url");
      expect(() => listLedgerNotes(db, { ledger_id: a, cursor: bad })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    }
    task(); task();
    const taskCursor = JSON.parse(Buffer.from(searchTasks(db, { limit: 1 }).next_cursor!, "base64url").toString());
    const bad = Buffer.from(JSON.stringify({ ...taskCursor, after: ["2026-02-30T00:00:00Z", "I-0000000000000001"] })).toString("base64url");
    expect(() => searchTasks(db, { cursor: bad })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
  });

  it("rolls back tag changes if list revisions cannot advance safely", () => {
    const t = task(); db.prepare("UPDATE lists SET revision=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, t.listId);
    const before = db.prepare("SELECT * FROM work_events ORDER BY id").all();
    expect(() => tagging(t.itemId, ["must not persist"])).toThrowError(expect.objectContaining({ code: "REVISION_EXHAUSTED" }));
    expect((db.prepare("SELECT tags FROM list_items WHERE id=?").get(t.itemId) as { tags: string }).tags).toBe("[]");
    expect(db.prepare("SELECT * FROM work_events ORDER BY id").all()).toEqual(before);
  });
});

describe("related records", () => {
  it("shows the last actual owner of a moved and removed task instead of its original ledger", () => {
    const found = bug(b), t = task(a), destination = task(b);
    const left = { kind: "bug" as const, ledger_id: b, record_id: found.bug_id };
    const linked = addRelatedLink(db, { left, right: { kind: "item", ledger_id: a, record_id: t.itemId }, actor_id: "linker" });
    moved(t.itemId, destination.listId);
    removeListItem(db, { item_id: t.itemId, actor_id: "remover" });
    closeLedger(db, { ledger_id: a });
    const view = listRelatedLinks(db, left).links[0];
    expect([view.left, view.right]).toContainEqual(expect.objectContaining({ kind: "item", record_id: t.itemId, ledger_id: b, available: false }));
    expect(removeRelatedLink(db, { link_id: linked.link_id, actor_id: "remover" })).toMatchObject({ removed: true });
  });

  it("keeps a link readable at the last owners after both guarded removals", () => {
    const actor_id = "editor", one = task(), two = task(), target = task(b);
    moved(one.itemId, target.listId);
    const left = { kind: "item" as const, ledger_id: b, record_id: one.itemId };
    const right = { kind: "item" as const, ledger_id: a, record_id: two.itemId };
    const removals = [[target.listId, one.itemId], [two.listId, two.itemId]].map(([list_id, item_id]) => ({
      item_id, actor_id, expected_owner: { list_id, list_revision: rev(list_id) },
    }));
    const other = openDb(join(work, "ledger.db"));
    try { addRelatedLink(other, { actor_id, left, right }); } finally { other.close(); }
    for (const input of removals) removeListItem(db, input);
    for (const owner of [left, right]) {
      const result = listRelatedLinks(db, owner);
      expect(result).toMatchObject({ total: 1, links: [{ left: { available: false }, right: { available: false } }] });
      expect([result.links[0].left, result.links[0].right]).toContainEqual(expect.objectContaining(owner));
    }
    expect(() => listRelatedLinks(db, { ...left, ledger_id: a })).toThrowError(expect.objectContaining({ code: "ITEM_WRONG_LEDGER" }));
    expect(() => addRelatedLink(db, { actor_id, left, right })).toThrowError(expect.objectContaining({
      code: "ITEM_NOT_FOUND", extra: expect.objectContaining({ removed: true, last_ledger_id: left.ledger_id }),
    }));
  });

  it("deduplicates reversed links and follows moved bugs by stable identity", () => {
    const found = bug(), t = task(b);
    const left = { kind: "bug" as const, ledger_id: a, record_id: found.bug_id };
    const right = { kind: "item" as const, ledger_id: b, record_id: t.itemId };
    const linked = addRelatedLink(db, { left, right, actor_id: "linker" });
    expect(linked).toMatchObject({ created: true, relation: "related" });
    expect(addRelatedLink(db, { left: right, right: left, actor_id: "other" })).toMatchObject({ link_id: linked.link_id, created: false, actor_id: "linker" });
    const movedBug = moveBug(db, { ledger_id: a, bug_id: found.bug_id, target_ledger_id: b, expected_revision: 1, actor_id: "mover" });
    const links = listRelatedLinks(db, right).links;
    expect(links).toHaveLength(1);
    expect([links[0].left, links[0].right]).toContainEqual(expect.objectContaining({ kind: "bug", ledger_id: b, record_id: movedBug.bug_id, available: true }));
    removeListItem(db, { item_id: t.itemId, actor_id: "remover" });
    const orphan = listRelatedLinks(db, { kind: "bug", ledger_id: b, record_id: movedBug.bug_id }).links[0];
    expect([orphan.left, orphan.right]).toContainEqual(expect.objectContaining({ kind: "item", record_id: t.itemId, available: false }));
    expect(removeRelatedLink(db, { link_id: linked.link_id, actor_id: "remover" })).toMatchObject({ removed: true });
    expect(removeRelatedLink(db, { link_id: linked.link_id, actor_id: "remover" })).toMatchObject({ removed: false });
  });

  it("rejects self-links, wrong ownership and sealed endpoints without saving partial links", () => {
    const found = bug(), t = task(b);
    const endpoint = { kind: "bug" as const, ledger_id: a, record_id: found.bug_id };
    expect(() => addRelatedLink(db, { left: endpoint, right: endpoint, actor_id: "linker" })).toThrowError(expect.objectContaining({ code: "SELF_LINK" }));
    expect(() => addRelatedLink(db, { left: endpoint, right: { kind: "item", ledger_id: a, record_id: t.itemId }, actor_id: "linker" })).toThrowError(expect.objectContaining({ code: "ITEM_WRONG_LEDGER" }));
    setListItemsDone(db, { item_ids: [t.itemId], actor_id: "finisher" });
    closeLedger(db, { ledger_id: b });
    expect(() => addRelatedLink(db, { left: endpoint, right: { kind: "item", ledger_id: b, record_id: t.itemId }, actor_id: "linker" })).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect((db.prepare("SELECT COUNT(*) AS n FROM record_links").get() as { n: number }).n).toBe(0);
  });

  it("bounds link discovery with record-scoped cursors", () => {
    const found = bug(), one = task(b), two = task(b);
    const left = { kind: "bug" as const, ledger_id: a, record_id: found.bug_id };
    const ids = [one, two].map(t => addRelatedLink(db, { left, right: { kind: "item", ledger_id: b, record_id: t.itemId }, actor_id: "linker" }).link_id);
    const first = listRelatedLinks(db, { ...left, limit: 1 });
    const second = listRelatedLinks(db, { ...left, limit: 1, cursor: first.next_cursor! });
    expect(new Set([...first.links, ...second.links].map(link => link.link_id))).toEqual(new Set(ids));
    expect(second.next_cursor).toBeNull();
    expect(() => listRelatedLinks(db, { kind: "item", ledger_id: b, record_id: one.itemId, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  });
});

describe("moving bugs", () => {
  it("rejects a caught nested move without changing deferral or masking an outer deferred FK violation", () => {
    const found = bug(), before = db.prepare("SELECT rowid,* FROM bugs ORDER BY rowid").all();
    const deferral = db.pragma("defer_foreign_keys", { simple: true });
    expect(deferral).toBe(0);
    expect(() => db.transaction(() => {
      db.prepare("INSERT INTO bug_events (ledger_id,bug_seq,event_type,at,actor_id,bug_uid) VALUES (?,999,'filed','2026-01-01T00:00:00.000Z','outer','missing-bug-identity')").run(a);
      expect(() => moveBug(db, { ledger_id: a, bug_id: found.bug_id, target_ledger_id: b, expected_revision: 1, actor_id: "nested" }))
        .toThrowError(expect.objectContaining({ code: "NESTED_MOVE_UNSUPPORTED" }));
      expect(db.pragma("defer_foreign_keys", { simple: true })).toBe(deferral);
      expect(db.prepare("SELECT rowid,* FROM bugs ORDER BY rowid").all()).toEqual(before);
    }).immediate()).toThrow(/FOREIGN KEY constraint failed/);
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("SELECT rowid,* FROM bugs ORDER BY rowid").all()).toEqual(before);
    expect(db.prepare("SELECT * FROM bug_move_aliases").all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("preserves row identity, evidence, notes, attachments and historical lifecycle addresses", () => {
    const found = bug();
    appendBugNote(db, { ledger_id: a, bug_id: found.bug_id, actor_id: "reviewer", text: "valuable note" });
    const attachment = addAttachment(db, { ledger_id: a, bug_id: found.bug_id, actor_id: "reviewer", name: "proof", content: "valuable attachment" });
    const closed = resolveBug(db, { ledger_id: a, bug_id: found.bug_id, expected_revision: 1, actor_id: "reviewer", resolution: "wont_fix", resolution_reason: "fixture" });
    const before = db.prepare("SELECT rowid,* FROM bugs WHERE ledger_id=?").get(a) as { rowid: number; uid: string; evidence: string; created_at: string };
    const location = db.prepare("SELECT rowid,* FROM bug_locations WHERE ledger_id=?").get(a) as Record<string, unknown>;
    const events = db.prepare("SELECT * FROM bug_events ORDER BY id").all();
    const destination = bug(b);
    const result = moveBug(db, { ledger_id: a, bug_id: found.bug_id, target_ledger_id: b, expected_revision: closed.revision, actor_id: "mover" });
    expect(result).toMatchObject({ moved: true, bug_id: "B-002", revision: closed.revision + 1 });
    const after = db.prepare("SELECT rowid,* FROM bugs WHERE uid=?").get(before.uid) as Record<string, unknown>;
    expect(after).toMatchObject({ rowid: before.rowid, evidence: before.evidence, created_at: before.created_at, ledger_id: b, seq: 2 });
    expect(db.prepare("SELECT rowid,* FROM bug_locations WHERE ledger_id=? AND bug_seq=2").get(b)).toEqual({ ...location, ledger_id: b, bug_seq: 2 });
    expect(db.prepare("SELECT text FROM bug_notes WHERE ledger_id=? AND bug_seq=2").get(b)).toEqual({ text: "valuable note" });
    expect(db.prepare("SELECT ledger_id,subject_id,content FROM attachments WHERE id=?").get(attachment.attachment_id)).toEqual({ ledger_id: b, subject_id: "B-002", content: "valuable attachment" });
    expect(db.prepare("SELECT * FROM bug_events ORDER BY id").all()).toEqual([...events, expect.objectContaining({ ledger_id: b, bug_seq: 1 })]);
    expect(() => resolveBugSeq(db, a, found.bug_id)).toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
    expect(nextBugSeq(db, a)).toBe(2);
    expect(bug(a).bug_id).toBe("B-002");
    expect(resolveBugSeq(db, b, destination.bug_id)).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(searchBugs(db, { ledger_ids: [b], resolved_since: "2000-01-01T00:00:00Z" }).bugs.map(row => row.bug_id)).toContain(result.bug_id);
  });

  it("attributes interval events to their historical ledger while current counts follow a moved bug", () => {
    const found = bug();
    const closed = resolveBug(db, { ledger_id: a, bug_id: found.bug_id, expected_revision: 1, actor_id: "reviewer", resolution: "fixed" });
    moveBug(db, { ledger_id: a, bug_id: found.bug_id, target_ledger_id: b, expected_revision: closed.revision, actor_id: "mover" });
    const changes = db.prepare("SELECT total_changes() AS count").get();
    const since = "2000-01-01T00:00:00Z";
    expect(summarizeLedgers(db, { ledger_ids: [a], since })).toMatchObject({
      counts: { total: 0, closed: 0 }, interval: { filed: 1, closure_events: 1, reopening_events: 0 },
    });
    expect(summarizeLedgers(db, { ledger_ids: [b], since })).toMatchObject({
      counts: { total: 1, closed: 1 }, interval: { filed: 0, closure_events: 0, reopening_events: 0 },
    });
    expect(searchBugs(db, { ledger_ids: [b], resolved_since: since }).total).toBe(1);
    expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(changes);
  });

  it("preserves prefixed IDs and reserves each local address across A-B-A-B moves", () => {
    bug();
    db.prepare("UPDATE bugs SET public_id='B-REVIEW-A-001' WHERE ledger_id=? AND seq=1").run(a);
    const stable = "B-REVIEW-A-001";
    let owner = a, revision = 1;
    for (const target of [b, a, b]) {
      const result = moveBug(db, { ledger_id: owner, bug_id: stable, target_ledger_id: target, expected_revision: revision, actor_id: "mover" });
      expect(result.bug_id).toBe(stable); revision = result.revision; owner = target;
    }
    expect(resolveBugSeq(db, b, stable)).toBe(2);
    expect(publicBugId(db, b, 2)).toBe(stable);
    expect(db.prepare("SELECT source_ledger_id,source_seq,alias_id FROM bug_move_aliases ORDER BY source_ledger_id,source_seq").all()).toEqual(expect.arrayContaining([
      { source_ledger_id: a, source_seq: 1, alias_id: "B-001" }, { source_ledger_id: a, source_seq: 2, alias_id: "B-002" }, { source_ledger_id: b, source_seq: 1, alias_id: "B-001" },
    ]));
    expect(nextBugSeq(db, a)).toBe(3);
    expect(() => moveBug(db, { ledger_id: a, bug_id: stable, target_ledger_id: b, expected_revision: revision, actor_id: "stale" })).toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
  });

  it("remaps paths only when their absolute file identity remains inside the target repository", () => {
    const found = bug();
    const parent = createLedger(db, { project_key: "test", repo_path: work, name: "Parent root" }).ledger_id;
    const movedBug = moveBug(db, { ledger_id: a, bug_id: found.bug_id, target_ledger_id: parent, expected_revision: 1, actor_id: "mover" });
    expect(movedBug.locations_remapped).toBe(1);
    expect(db.prepare("SELECT path FROM bug_locations WHERE ledger_id=?").get(parent)).toEqual({ path: "project/src/app.ts" });
    const unrelated = join(work, "unrelated"); mkdirSync(unrelated);
    const outside = createLedger(db, { project_key: "test", repo_path: unrelated, name: "Outside" }).ledger_id;
    expect(() => moveBug(db, { ledger_id: parent, bug_id: movedBug.bug_id, target_ledger_id: outside, expected_revision: movedBug.revision, actor_id: "mover" }))
      .toThrowError(expect.objectContaining({ code: "BUG_MOVE_LOCATION_OUTSIDE_TARGET" }));
    expect((db.prepare("SELECT ledger_id FROM bugs").get() as { ledger_id: string }).ledger_id).toBe(parent);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rejects stale and sealed moves without dropping any data", () => {
    const canonical = bug(); bug();
    expect(() => moveBug(db, { ledger_id: a, bug_id: canonical.bug_id, target_ledger_id: b, expected_revision: 2, actor_id: "mover" })).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    closeLedger(db, { ledger_id: b });
    expect(() => moveBug(db, { ledger_id: a, bug_id: canonical.bug_id, target_ledger_id: b, expected_revision: 1, actor_id: "mover" })).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect((db.prepare("SELECT COUNT(*) AS n FROM bugs WHERE ledger_id=?").get(a) as { n: number }).n).toBe(2);
    expect(db.prepare("SELECT * FROM bug_move_aliases").all()).toEqual([]);
  });
});

describe("moving task subtrees", () => {
  it("preserves an untouched descendant's intermediate-ledger history across A-B-C moves", () => {
    const source = task();
    const nested = addListItem(db, { list_id: source.listId, actor_id: "finder", kind: "list", content: "moving subtree" });
    const child = addListItem(db, { list_id: nested.child_list_id!, actor_id: "finder", content: "untouched descendant" });
    const target = createList(db, { ledger_id: b, actor_id: "finder", name: "intermediate target" }).list_id;
    const c = createLedger(db, { project_key: "test", repo_path: project, name: "C" }).ledger_id;
    const final = createList(db, { ledger_id: c, actor_id: "finder", name: "final target" }).list_id;
    moved(nested.item_id, target);
    moved(nested.item_id, final);
    expect(getListItem(db, { item_id: child.item_id }).ledger_id).toBe(c);
    const history = listWorkHistory(db, { ledger_id: b, item_id: child.item_id }).events;
    const intermediate = history.filter(event => event.ledger_id === b);
    expect(intermediate.map(event => event.event_type)).toEqual(["moved_in", "moved_out"]);
    expect(intermediate.every(event => event.list_id === nested.child_list_id)).toBe(true);
    expect(history.some(event => event.ledger_id === a && event.event_type === "created")).toBe(true);
    expect(history.some(event => event.ledger_id === c && event.event_type === "moved_in")).toBe(true);
  });

  it("rejects stale move and tag requests when a different owning list has the same revision", () => {
    const source = task();
    const target = createList(db, { ledger_id: b, actor_id: "finder", name: "empty target" }).list_id;
    const third = createList(db, { ledger_id: b, actor_id: "finder", name: "third list" }).list_id;
    const staleRevision = rev(source.listId);
    expect(staleRevision).toBe(2);
    moved(source.itemId, target);
    expect(rev(target)).toBe(staleRevision);
    const targetRevision = rev(target), thirdRevision = rev(third);
    expect(() => moveTask(db, { item_id: source.itemId, source_list_id: source.listId, target_list_id: third,
      expected_source_revision: staleRevision, expected_target_revision: thirdRevision, actor_id: "stale caller" }))
      .toThrowError(expect.objectContaining({ code: "ITEM_MOVED", field: "source_list_id", extra: expect.objectContaining({ current_list_id: target }) }));
    expect(() => setItemTags(db, { item_id: source.itemId, list_id: source.listId, tags: ["stale"],
      expected_list_revision: staleRevision, actor_id: "stale caller" }))
      .toThrowError(expect.objectContaining({ code: "ITEM_MOVED", field: "list_id", extra: expect.objectContaining({ current_list_id: target }) }));
    expect(getListItem(db, { item_id: source.itemId }).item.list_id).toBe(target);
    expect(rev(target)).toBe(targetRevision);
    expect(rev(third)).toBe(thirdRevision);
    expect((db.prepare("SELECT tags FROM list_items WHERE id=?").get(source.itemId) as { tags: string }).tags).toBe("[]");
    expect(setItemTags(db, { item_id: source.itemId, list_id: target, tags: ["fresh"], expected_list_revision: targetRevision, actor_id: "fresh caller" }))
      .toMatchObject({ changed: true, tags: ["fresh"] });
  });

  it("rejects a subtree move that would exceed the existing depth boundary", () => {
    const source = task(), destination = task(b);
    const nested = addListItem(db, { list_id: source.listId, actor_id: "finder", kind: "list", content: "moving subtree" });
    let deepest = destination.listId;
    for (let depth = 1; depth < MAX_LIST_DEPTH; depth++) deepest = addListItem(db, { list_id: deepest, actor_id: "finder", kind: "list", content: `level ${depth}` }).child_list_id!;
    expect(() => moved(nested.item_id, deepest)).toThrowError(expect.objectContaining({ code: "LIST_DEPTH_EXCEEDED" }));
    expect(getListItem(db, { item_id: nested.item_id }).ledger_id).toBe(a);
  });

  it("moves a nested subtree, tags and attachments while preserving item IDs and historical events", () => {
    const source = task(), destination = task(b);
    const nested = addListItem(db, { list_id: source.listId, actor_id: "finder", kind: "list", content: "Nested", child_list_data: { valuable: "list metadata" } });
    const child = addListItem(db, { list_id: nested.child_list_id!, actor_id: "finder", content: "Child", data: { proof: 42 } });
    const grand = addListItem(db, { list_id: nested.child_list_id!, actor_id: "finder", kind: "list", content: "Grandchild" });
    const leaf = addListItem(db, { list_id: grand.child_list_id!, actor_id: "finder", content: "Deep task", data: { retained: true } });
    tagging(child.item_id, ["pipeline"]); tagging(leaf.item_id, ["API"]);
    const evidence = addAttachment(db, { ledger_id: a, item_id: leaf.item_id, actor_id: "finder", name: "evidence", content: "valuable evidence" });
    const original = db.prepare("SELECT * FROM list_items WHERE id=?").get(leaf.item_id);
    const oldEvents = db.prepare("SELECT * FROM work_events ORDER BY id").all() as { id: number }[];
    const result = moved(nested.item_id, destination.listId);
    expect(result).toMatchObject({ moved: true, ledger_id: b, moved_lists: 2 });
    expect(db.prepare("SELECT * FROM list_items WHERE id=?").get(leaf.item_id)).toEqual(original);
    expect(getListItem(db, { item_id: leaf.item_id })).toMatchObject({ ledger_id: b, item: { data: { retained: true } } });
    expect(db.prepare("SELECT ledger_id FROM lists WHERE id IN (?,?)").all(nested.child_list_id, grand.child_list_id)).toEqual([{ ledger_id: b }, { ledger_id: b }]);
    expect(db.prepare("SELECT ledger_id,subject_id,content FROM attachments WHERE id=?").get(evidence.attachment_id)).toEqual({ ledger_id: b, subject_id: leaf.item_id, content: "valuable evidence" });
    for (const event of oldEvents) expect(db.prepare("SELECT * FROM work_events WHERE id=?").get(event.id)).toEqual(event);
    expect(db.prepare("SELECT ledger_id,event_type FROM work_events WHERE subject_id=? AND event_type IN ('moved_out','moved_in') ORDER BY id").all(nested.item_id))
      .toEqual([{ ledger_id: a, event_type: "moved_out" }, { ledger_id: b, event_type: "moved_in" }]);
    expect(searchTasks(db, { ledger_ids: [a] }).tasks.map(t => t.item_id)).toEqual([source.itemId]);
    expect(searchTasks(db, { ledger_ids: [b], tags: ["API"] }).tasks.map(t => t.item_id)).toEqual([leaf.item_id]);
    expect(listWorkHistory(db, { ledger_id: b, item_id: leaf.item_id }).events.some(event => event.event_type === "created")).toBe(true);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("records each moved child list in both ledger histories, including empty lists", () => {
    const source = task(), destination = task(b);
    const outer = addListItem(db, { list_id: source.listId, kind: "list", content: "outer", actor_id: "finder" });
    const empty = addListItem(db, { list_id: outer.child_list_id!, kind: "list", content: "empty", actor_id: "finder" });
    const filled = addListItem(db, { list_id: outer.child_list_id!, kind: "list", content: "filled", actor_id: "finder" });
    addListItem(db, { list_id: filled.child_list_id!, content: "nested task", actor_id: "finder" });
    const listIds = [outer.child_list_id!, empty.child_list_id!, filled.child_list_id!];
    expect(moved(outer.item_id, destination.listId)).toMatchObject({ moved_lists: 3 });
    for (const listId of listIds) {
      for (const [ledgerId, eventType] of [[a, "moved_out"], [b, "moved_in"]] as const) {
        const events = listWorkHistory(db, { ledger_id: ledgerId, list_id: listId }).events
          .filter(event => event.subject_kind === "list" && event.subject_id === listId && event.event_type === eventType);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ ledger_id: ledgerId, list_id: listId, actor_id: "mover",
          old_value: { ledger_id: a, list_id: listId }, new_value: { ledger_id: b, list_id: listId } });
      }
    }
    const before = db.prepare("SELECT * FROM work_events WHERE subject_kind='list' AND event_type IN ('moved_out','moved_in') ORDER BY id").all();
    const another = createList(db, { ledger_id: b, name: "same ledger target", actor_id: "finder" }).list_id;
    moved(outer.item_id, another);
    expect(db.prepare("SELECT * FROM work_events WHERE subject_kind='list' AND event_type IN ('moved_out','moved_in') ORDER BY id").all()).toEqual(before);
  });

  it("rolls back a move when a child-list transfer event cannot be recorded", () => {
    const source = task(), destination = task(b);
    const nested = addListItem(db, { list_id: source.listId, kind: "list", content: "nested", actor_id: "finder" });
    db.exec("CREATE TRIGGER stop_list_move BEFORE INSERT ON work_events WHEN NEW.subject_kind='list' AND NEW.event_type='moved_in' BEGIN SELECT RAISE(ABORT,'list move audit failed'); END");
    const tables = ["lists", "list_items", "work_events", "attachments"];
    const before = tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    expect(() => moved(nested.item_id, destination.listId)).toThrow("list move audit failed");
    expect(tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())).toEqual(before);
  });

  it("rejects cycles, stale list revisions and sealed destinations without changing ownership", () => {
    const source = task(), destination = task(b);
    const nested = addListItem(db, { list_id: source.listId, actor_id: "finder", kind: "list", content: "Nested" });
    expect(() => moved(nested.item_id, nested.child_list_id!)).toThrowError(expect.objectContaining({ code: "LIST_CYCLE" }));
    expect(() => moveTask(db, { item_id: source.itemId, source_list_id: source.listId, target_list_id: destination.listId, expected_source_revision: rev(source.listId) - 1,
      expected_target_revision: rev(destination.listId), actor_id: "mover" })).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    setListItemsDone(db, { item_ids: [destination.itemId], actor_id: "finisher" });
    closeLedger(db, { ledger_id: b });
    expect(() => moved(nested.item_id, destination.listId)).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(getListItem(db, { item_id: nested.item_id })).toMatchObject({ ledger_id: a, item: { list_id: source.listId } });
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rolls back an injected failure after a partial subtree move", () => {
    const source = task(), destination = task(b);
    const nested = addListItem(db, { list_id: source.listId, actor_id: "finder", kind: "list", content: "Nested" });
    const child = addListItem(db, { list_id: nested.child_list_id!, actor_id: "finder", content: "Child" });
    db.exec("CREATE TRIGGER stop_move BEFORE INSERT ON work_events WHEN NEW.event_type='moved_in' BEGIN SELECT RAISE(ABORT,'injected move failure'); END");
    const items = db.prepare("SELECT * FROM list_items ORDER BY id").all(), lists = db.prepare("SELECT * FROM lists ORDER BY id").all(), history = db.prepare("SELECT * FROM work_events ORDER BY id").all();
    expect(() => moved(nested.item_id, destination.listId)).toThrow("injected move failure");
    expect(db.prepare("SELECT * FROM list_items ORDER BY id").all()).toEqual(items);
    expect(db.prepare("SELECT * FROM lists ORDER BY id").all()).toEqual(lists);
    expect(db.prepare("SELECT * FROM work_events ORDER BY id").all()).toEqual(history);
    expect(getListItem(db, { item_id: child.item_id }).ledger_id).toBe(a);
  });

  it("rolls back a bug move if its audit insertion fails after child updates", () => {
    const found = bug(); appendBugNote(db, { ledger_id: a, bug_id: found.bug_id, actor_id: "finder", text: "valuable" });
    db.exec("CREATE TRIGGER stop_bug_move BEFORE INSERT ON edit_log WHEN NEW.field='ledger_id' BEGIN SELECT RAISE(ABORT,'injected audit failure'); END");
    const tables = ["bugs", "bug_locations", "bug_notes", "bug_move_aliases", "edit_log", "bug_events"];
    const before = tables.map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
    expect(() => moveBug(db, { ledger_id: a, bug_id: found.bug_id, target_ledger_id: b, expected_revision: 1, actor_id: "mover" })).toThrow("injected audit failure");
    expect(tables.map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all())).toEqual(before);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });
});
