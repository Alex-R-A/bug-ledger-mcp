import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, addListItem, createLedger, createList, removeListItem } from "../src/ops.js";
import { addRelatedLink, appendLedgerNote, listLedgerNotes, listRelatedLinks, moveBug, moveTask } from "../src/extended-ops.js";
import { MAX_FIELD_CHARS } from "../src/util.js";

let work: string, project: string, db: Db, a: string, b: string, names: number;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-efficient-extended-test-"));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "file.ts"), "fixture\n");
  db = openDb(join(work, "fixture.db")); names = 0;
  a = createLedger(db, { project_key: "fixture", repo_path: project, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "fixture", repo_path: project, name: "B", bug_prefix: "EFF" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function list(owner = a) { return createList(db, { ledger_id: owner, name: `list-${++names}`, actor_id: "fixture" }).list_id; }
function task(listId: string, content = "fixture") { return addListItem(db, { list_id: listId, content, actor_id: "fixture" }).item_id; }
function revision(listId: string) { return (db.prepare("SELECT revision FROM lists WHERE id=?").get(listId) as { revision: number }).revision; }
function request(itemId: string, source: string, target: string) {
  return { item_id: itemId, source_list_id: source, target_list_id: target,
    expected_source_revision: revision(source), expected_target_revision: revision(target), actor_id: "mover" };
}
function snapshot() {
  return ["lists", "list_items", "attachments", "work_events"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
function trace() {
  const original = db.prepare;
  const reads: { sql: string; params: unknown[] }[] = [], writes: { sql: string; params: unknown[] }[] = [];
  db.prepare = ((sql: string) => {
    const statement = Reflect.apply(original, db, [sql]) as ReturnType<Db["prepare"]>;
    for (const method of ["get", "all", "run"] as const) {
      const execute = statement[method];
      Object.defineProperty(statement, method, { configurable: true, writable: true, value: (...params: unknown[]) => {
        (method === "run" ? writes : reads).push({ sql, params });
        return Reflect.apply(execute, statement, params);
      } });
    }
    return statement;
  }) as Db["prepare"];
  return { reads, writes, restore: () => { db.prepare = original; } };
}

describe("move_item_across_ledgers avoids redundant work", () => {
  it("moves a canonical tail with one position write and retains exact list order and revisions", () => {
    const source = list(), target = list(); const sourceIds = [task(source), task(source), task(source)], targetIds = [task(target), task(target)];
    const args = request(sourceIds[2], source, target), queries = trace();
    const result = moveTask(db, args); queries.restore();
    expect(result).toMatchObject({ moved: true, source_list_revision: args.expected_source_revision + 1, target_list_revision: args.expected_target_revision + 1 });
    expect(queries.writes.filter(row => row.sql.startsWith("UPDATE list_items SET list_id="))).toHaveLength(1);
    const rows = (id: string) => db.prepare("SELECT id,position FROM list_items WHERE list_id=? ORDER BY position,id").all(id);
    expect(rows(source)).toEqual(sourceIds.slice(0, 2).map((id, i) => ({ id, position: (i + 1) * 1000 })));
    expect(rows(target)).toEqual([...targetIds, sourceIds[2]].map((id, i) => ({ id, position: (i + 1) * 1000 })));
    const event = db.prepare("SELECT * FROM work_events WHERE actor_id='mover'").get() as Record<string, unknown>;
    expect(event).toMatchObject({ event_type: "moved", list_id: target, related_list_id: source, subject_id: sourceIds[2] });
    expect(JSON.parse(event.old_value_json as string)).toEqual({ ledger_id: a, list_id: source });
    expect(JSON.parse(event.new_value_json as string)).toEqual({ ledger_id: a, list_id: target });
  });

  it("normalizes duplicate, negative and gapped legacy positions in the same SQLite order", () => {
    const source = list(), target = list(); const ids = [task(source), task(source), task(source), task(source)];
    const others = [task(target), task(target), task(target)];
    [1000, -9, 1000, 9000].forEach((position, i) => db.prepare("UPDATE list_items SET position=? WHERE id=?").run(position, ids[i]));
    [5, 5, 77000].forEach((position, i) => db.prepare("UPDATE list_items SET position=? WHERE id=?").run(position, others[i]));
    const order = (id: string) => (db.prepare("SELECT id FROM list_items WHERE list_id=? ORDER BY position,id").all(id) as { id: string }[]).map(row => row.id);
    const sourceOrder = order(source).filter(id => id !== ids[0]), targetOrder = [...order(target), ids[0]];
    moveTask(db, request(ids[0], source, target));
    for (const [listId, expected] of [[source, sourceOrder], [target, targetOrder]] as const) {
      expect(db.prepare("SELECT id,position FROM list_items WHERE list_id=? ORDER BY position,id").all(listId))
        .toEqual(expected.map((id, i) => ({ id, position: (i + 1) * 1000 })));
    }
  });

  it("skips same-ledger ownership writes but still advances descendant revisions and records the root move", () => {
    const source = list(), target = list(), nested = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
    const child = nested.child_list_id!, leaf = task(child);
    addAttachment(db, { ledger_id: a, item_id: leaf, actor_id: "fixture", name: "proof", content: "valuable evidence" });
    const before = revision(child), args = request(nested.item_id, source, target), queries = trace();
    moveTask(db, args); queries.restore();
    expect(queries.writes.filter(row => /^UPDATE (lists SET ledger_id|attachments SET ledger_id)/.test(row.sql))).toHaveLength(0);
    expect(revision(child)).toBe(before + 1);
    expect(db.prepare("SELECT ledger_id,content FROM attachments").all()).toEqual([{ ledger_id: a, content: "valuable evidence" }]);
    expect(db.prepare("SELECT event_type,subject_id FROM work_events WHERE actor_id='mover'").all()).toEqual([{ event_type: "moved", subject_id: nested.item_id }]);
  });

  it("uses discovered descendant ownership without loading leaf payloads and retains ordered cross-ledger events", () => {
    const source = list(), target = list(b), root = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
    const child = root.child_list_id!, leaves = [task(child, "first"), task(child, "second")];
    const payload = JSON.stringify({ programme: "x".repeat(30_000) });
    for (const leaf of leaves) db.prepare("UPDATE list_items SET data_json=? WHERE id=?").run(payload, leaf);
    addAttachment(db, { ledger_id: a, item_id: leaves[0], actor_id: "fixture", name: "proof", content: "valuable evidence" });
    // Index order by creation time deliberately disagrees with list order.
    db.prepare("UPDATE list_items SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(leaves[1]);
    const args = request(root.item_id, source, target), queries = trace(); moveTask(db, args); queries.restore();
    expect(queries.reads.filter(row => row.sql.startsWith("SELECT i.*, l.ledger_id") && leaves.includes(row.params[0] as string))).toHaveLength(0);
    const events = db.prepare("SELECT event_type,ledger_id,list_id,subject_kind,subject_id,old_value_json,new_value_json FROM work_events WHERE actor_id='mover' ORDER BY id").all() as Record<string, string>[];
    expect(events.map(row => [row.subject_kind, row.subject_id, row.event_type, row.ledger_id])).toEqual([
      ...[root.item_id, ...leaves].flatMap(id => [["item", id, "moved_out", a], ["item", id, "moved_in", b]]),
      ["list", child, "moved_out", a], ["list", child, "moved_in", b],
    ]);
    for (const event of events.filter(row => row.subject_id !== root.item_id)) {
      expect(event.list_id).toBe(child);
      expect(JSON.parse(event.old_value_json)).toEqual({ ledger_id: a, list_id: child });
      expect(JSON.parse(event.new_value_json)).toEqual({ ledger_id: b, list_id: child });
    }
    expect(db.prepare("SELECT ledger_id FROM lists WHERE id=?").get(child)).toEqual({ ledger_id: b });
    expect(db.prepare("SELECT data_json FROM list_items WHERE list_id=? ORDER BY id").all(child)).toEqual(leaves.map(() => ({ data_json: payload })));
    expect(db.prepare("SELECT ledger_id,content FROM attachments").all()).toEqual([{ ledger_id: b, content: "valuable evidence" }]);
  });

  it("retains atomic rollback when a move event cannot be written", () => {
    const source = list(), target = list(b), root = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
    const leaf = task(root.child_list_id!); addAttachment(db, { ledger_id: a, item_id: leaf, actor_id: "fixture", name: "proof", content: "saved" });
    const args = request(root.item_id, source, target), before = snapshot();
    db.exec("CREATE TRIGGER fail_move_event BEFORE INSERT ON work_events WHEN NEW.actor_id='mover' BEGIN SELECT RAISE(ABORT,'fixture-event-failure'); END");
    expect(() => moveTask(db, args)).toThrow("fixture-event-failure"); expect(snapshot()).toEqual(before);
  });

  it("retains stale revision rejection and true same-list no-op behavior", () => {
    const source = list(), target = list(), id = task(source), args = request(id, source, target), before = snapshot();
    expect(() => moveTask(db, { ...args, expected_source_revision: args.expected_source_revision - 1 })).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    expect(snapshot()).toEqual(before);
    expect(moveTask(db, request(id, source, source))).toMatchObject({ moved: false }); expect(snapshot()).toEqual(before);
  });

  it.each(["", " \t"])("preserves the legacy descendant ID %j and its payload across a move", descendantId => {
    const source = list(), target = list(b), root = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
    const leaf = task(root.child_list_id!); db.prepare("UPDATE list_items SET id=? WHERE id=?").run(descendantId, leaf);
    const before = db.prepare("SELECT * FROM list_items WHERE id=?").get(descendantId);
    expect(moveTask(db, request(root.item_id, source, target))).toMatchObject({ moved: true, moved_lists: 1, ledger_id: b });
    expect(db.prepare("SELECT * FROM list_items WHERE id=?").get(descendantId)).toEqual(before);
    expect(db.prepare("SELECT ledger_id FROM lists WHERE id=?").get(root.child_list_id)).toEqual({ ledger_id: b });
    expect(db.prepare("SELECT event_type FROM work_events WHERE subject_id=? AND actor_id='mover' ORDER BY id").all(descendantId))
      .toEqual([{ event_type: "moved_out" }, { event_type: "moved_in" }]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rejects an oversized descendant ID and rolls all move work back", () => {
    const source = list(), target = list(b), root = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
    const leaf = task(root.child_list_id!);
    db.prepare("UPDATE list_items SET id=? WHERE id=?").run("x".repeat(MAX_FIELD_CHARS + 1), leaf);
    const args = request(root.item_id, source, target), before = snapshot();
    expect(() => moveTask(db, args)).toThrowError(expect.objectContaining({ code: "INVALID_FIELD", field: "item_id" }));
    expect(snapshot()).toEqual(before);
  });

  it("retains descendant-cycle rejection without partial writes", () => {
    const source = list(), target = list(), root = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
    db.prepare("UPDATE list_items SET list_id=? WHERE id=?").run(root.child_list_id, root.item_id);
    const args = request(root.item_id, root.child_list_id!, target), before = snapshot();
    expect(() => moveTask(db, args)).toThrowError(expect.objectContaining({ code: "LIST_CYCLE" })); expect(snapshot()).toEqual(before);
  });
});

describe("extended read metadata reuse", () => {
  it("counts ledger notes in the fingerprint stream and preserves exact cursor bytes and stale errors", () => {
    const at = "2026-01-01T00:00:00.000Z", ids = ["N-0000000000000001", "N-0000000000000002"];
    ids.forEach(id => db.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES (?,?,'fixture','history',?)").run(id, a, at));
    appendLedgerNote(db, { ledger_id: b, actor_id: "fixture", text: "outside scope" });
    const queries = trace(), page = listLedgerNotes(db, { ledger_id: a, limit: 1 }); queries.restore();
    expect(queries.reads.filter(row => /COUNT\(/i.test(row.sql))).toHaveLength(0);
    const hash = createHash("sha256"); for (const id of ids) hash.update(JSON.stringify([at, id])).update("\n");
    const expectedCursor = Buffer.from(JSON.stringify({ version: 1, scope: JSON.stringify({ ledger_id: a }), after: [at, ids[0]], fingerprint: hash.digest("hex") })).toString("base64url");
    expect(page).toMatchObject({ total: 2, returned: 1, next_cursor: expectedCursor });
    expect(listLedgerNotes(db, { ledger_id: a, cursor: expectedCursor })).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    appendLedgerNote(db, { ledger_id: a, actor_id: "fixture", text: "new" });
    expect(() => listLedgerNotes(db, { ledger_id: a, cursor: expectedCursor })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("retains empty note counts and first-record soft-budget behavior", () => {
    expect(listLedgerNotes(db, { ledger_id: a })).toMatchObject({ total: 0, returned: 0, next_cursor: null });
    appendLedgerNote(db, { ledger_id: a, actor_id: "fixture", text: "first" }); appendLedgerNote(db, { ledger_id: a, actor_id: "fixture", text: "second" });
    const first = listLedgerNotes(db, { ledger_id: a, max_chars: 1 });
    expect(first).toMatchObject({ total: 2, returned: 1 }); expect(first.serialized_chars).toBeGreaterThan(1);
    expect(listLedgerNotes(db, { ledger_id: a, cursor: first.next_cursor!, max_chars: 1 })).toMatchObject({ total: 2, returned: 1, next_cursor: null });
  });

  it("resolves a repeated link owner once per page and refreshes it on the next read", () => {
    const ownerList = list(), ownerId = task(ownerList, "owner"), target = list(b), owner = { kind: "item" as const, ledger_id: a, record_id: ownerId };
    for (let i = 0; i < 5; i++) addRelatedLink(db, { left: owner, right: { kind: "item", ledger_id: b, record_id: task(target, `target-${i}`) }, actor_id: "fixture" });
    const queries = trace(), page = listRelatedLinks(db, owner); queries.restore();
    expect(page).toMatchObject({ total: 5, returned: 5, next_cursor: null });
    expect(queries.reads.filter(row => row.sql.startsWith("SELECT l.ledger_id,i.content") && row.params[0] === ownerId)).toHaveLength(1);
    const ownerViews = page.links.map(link => [link.left, link.right].find(value => value.record_id === ownerId)!);
    expect(ownerViews[0]).not.toBe(ownerViews[1]);
    ownerViews[0].title = "caller mutation";
    expect(ownerViews[1].title).toBe("owner");
    db.prepare("UPDATE list_items SET content='updated owner' WHERE id=?").run(ownerId);
    const fresh = listRelatedLinks(db, owner);
    for (const link of fresh.links) expect([link.left, link.right]).toContainEqual(expect.objectContaining({ record_id: ownerId, title: "updated owner", available: true }));
  });

  it("preserves moved bug public IDs and moved-then-removed task ownership in related links", () => {
    const ownerList = list(), ownerId = task(ownerList), owner = { kind: "item" as const, ledger_id: a, record_id: ownerId };
    const report: Parameters<typeof addBug>[1] = { ledger_id: b, title: "fixture", location: { path: "file.ts", start_line: 1 }, actor_id: "fixture", model: "fixture/model",
      code_path: "fixture", invariant: "fixture", failure: "fixture", evidence: "fixture", smallest_safe_fix: "fixture", severity: "low", confidence: "high", categories: ["logic_bug"],
      reproduction: { steps: ["fixture"], observed: "fixture", expected: "fixture" } };
    const found = addBug(db, report); addBug(db, { ...report, ledger_id: a });
    expect(found.bug_id).toBe("B-EFF-001");
    addRelatedLink(db, { left: owner, right: { kind: "bug", ledger_id: b, record_id: found.bug_id }, actor_id: "fixture" });
    const destination = list(b), removed = task(ownerList);
    addRelatedLink(db, { left: owner, right: { kind: "item", ledger_id: a, record_id: removed }, actor_id: "fixture" });
    const moved = moveBug(db, { ledger_id: b, bug_id: found.bug_id, target_ledger_id: a, expected_revision: 1, actor_id: "mover" });
    expect(moved.bug_id).toBe("B-EFF-001");
    expect(db.prepare("SELECT seq FROM bugs WHERE public_id='B-EFF-001'").get()).toEqual({ seq: 2 });
    moveTask(db, request(removed, ownerList, destination)); removeListItem(db, { item_id: removed, actor_id: "remover" });
    const endpoints = listRelatedLinks(db, owner).links.flatMap(link => [link.left, link.right]);
    expect(endpoints).toContainEqual(expect.objectContaining({ kind: "bug", ledger_id: a, record_id: "B-EFF-001", available: true }));
    expect(endpoints).toContainEqual(expect.objectContaining({ kind: "item", ledger_id: b, record_id: removed, available: false, title: null }));
  });
});
