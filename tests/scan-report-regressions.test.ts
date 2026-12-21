import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { searchTasks } from "../src/extended-ops.js";
import {
  addAttachment, addBug, addListItem, addScanTargets, assignListItems, assignLists,
  createLedger, createList, findLedgers, getListItem, listAttachments, listBugs,
  listItems, listLists, listScanTargets, listWorkHistory, markFilesScanned,
  remainingWork, resetScanFiles,
} from "../src/ops.js";

let db: Db;
let second: Db;
let work: string;
let project: string;
let ledgerId: string;
let otherLedgerId: string;
let listId: string;
let secondListId: string;
let itemId: string;

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function rewrite(cursor: string, values: Record<string, unknown>): string {
  const original = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return encode({ ...original, ...values });
}
function expectCursorError(call: () => unknown, code: "INVALID_CURSOR" | "CURSOR_MISMATCH" | "CURSOR_STALE"): void {
  expect(call).toThrowError(expect.objectContaining({
    code, field: "cursor", ...(code === "INVALID_CURSOR" ? {} : { retry: "after_refresh" }),
  }));
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-scan-report-regressions-"));
  project = join(work, "project");
  mkdirSync(project);
  for (const name of ["a.ts", "m.ts", "z.ts"]) writeFileSync(join(project, name), "const value = 1;\n");
  const dbPath = join(work, "ledger.db");
  db = openDb(dbPath);
  second = openDb(dbPath);
  ledgerId = createLedger(db, { project_key: "scan-regressions", repo_path: project, name: "first" }).ledger_id;
  otherLedgerId = createLedger(db, { project_key: "scan-regressions", repo_path: project, name: "second" }).ledger_id;
  for (let index = 0; index < 2; index++) addBug(db, {
    ledger_id: ledgerId, title: `Synthetic fixture ${index}`, location: { path: "m.ts", start_line: 1 },
    code_path: "fixture branch", invariant: "fixture invariant", failure: "fixture failure", evidence: "fixture evidence",
    reproduction: { steps: ["inspect fixture"], observed: "fixture", expected: "fixture" },
    smallest_safe_fix: "fixture change", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder",
  });
  listId = createList(db, { ledger_id: ledgerId, name: "first work", actor_id: "planner" }).list_id;
  secondListId = createList(db, { ledger_id: ledgerId, name: "second work", actor_id: "planner" }).list_id;
  itemId = addListItem(db, { list_id: listId, content: "first fixture task", actor_id: "planner" }).item_id;
  addListItem(db, { list_id: listId, content: "second fixture task", actor_id: "planner" });
  addScanTargets(db, { ledger_id: ledgerId, paths: ["m.ts", "z.ts"], actor_id: "planner" });
  addAttachment(db, { ledger_id: ledgerId, name: "first evidence", content: "first", actor_id: "finder" });
  addAttachment(db, { ledger_id: ledgerId, name: "second evidence", content: "second", actor_id: "finder" });
});

afterEach(() => {
  second.close();
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function readers(): { name: string; cursor: string; read: (cursor: string) => unknown }[] {
  const first = [
    { name: "find_ledgers", page: findLedgers(db, { project_key: "scan-regressions", limit: 1 }), read: (cursor: string) => findLedgers(db, { project_key: "scan-regressions", cursor, limit: 1 }) },
    { name: "list_bugs", page: listBugs(db, { ledger_id: ledgerId, limit: 1 }), read: (cursor: string) => listBugs(db, { ledger_id: ledgerId, cursor, limit: 1 }) },
    { name: "list_files", page: listScanTargets(db, { ledger_id: ledgerId, limit: 1 }), read: (cursor: string) => listScanTargets(db, { ledger_id: ledgerId, cursor, limit: 1 }) },
    { name: "list_lists", page: listLists(db, { ledger_id: ledgerId, limit: 1 }), read: (cursor: string) => listLists(db, { ledger_id: ledgerId, cursor, limit: 1 }) },
    { name: "list_items", page: listItems(db, { list_id: listId, limit: 1 }), read: (cursor: string) => listItems(db, { list_id: listId, cursor, limit: 1 }) },
    { name: "list_work_history", page: listWorkHistory(db, { ledger_id: ledgerId, limit: 1 }), read: (cursor: string) => listWorkHistory(db, { ledger_id: ledgerId, cursor, limit: 1 }) },
    { name: "list_attachments", page: listAttachments(db, { ledger_id: ledgerId, limit: 1 }), read: (cursor: string) => listAttachments(db, { ledger_id: ledgerId, cursor, limit: 1 }) },
  ];
  return first.map(({ name, page, read }) => {
    expect(page.next_cursor, name).toBeTypeOf("string");
    return { name, cursor: page.next_cursor!, read };
  });
}

describe("scan report cursor regressions", () => {
  it("returns INVALID_CURSOR for malformed outer wrappers in every existing list reader", () => {
    for (const reader of readers()) {
      for (const invalid of ["not-json", encode(null), encode({}), encode([]), rewrite(reader.cursor, { version: 9 }), rewrite(reader.cursor, { scope: {} })]) {
        expectCursorError(() => reader.read(invalid), "INVALID_CURSOR");
      }
    }
  });

  it("distinguishes valid cursors reused under another scope from malformed cursors", () => {
    for (const reader of readers()) {
      expectCursorError(() => reader.read(rewrite(reader.cursor, { scope: "different-scope" })), "CURSOR_MISMATCH");
    }
  });

  it("rejects malformed list-list continuation tuples without escaping as a TypeError", () => {
    const cursor = listLists(db, { ledger_id: ledgerId, limit: 1 }).next_cursor!;
    for (const after of ["not-json", "null", "{}", "[]", '["only-one"]', '[4,"L-abc"]', '["2026-01-01T00:00:00.000Z",4]', '["2026-01-01T00:00:00.000Z","L-abc","extra"]']) {
      expectCursorError(() => listLists(db, { ledger_id: ledgerId, cursor: rewrite(cursor, { after }) }), "INVALID_CURSOR");
    }
  });

  it("rejects malformed list-item tuples and unsafe positions with structured errors", () => {
    const cursor = listItems(db, { list_id: listId, limit: 1 }).next_cursor!;
    for (const after of ["not-json", "null", "{}", "[]", "[1000]", '["1000","I-abc"]', '[1000,4]', '[1000,"I-abc","extra"]', '[9007199254740992,"I-abc"]']) {
      expectCursorError(() => listItems(db, { list_id: listId, cursor: rewrite(cursor, { after }) }), "INVALID_CURSOR");
    }
  });

  it("rejects malformed history positions rather than coercing them to zero or NaN", () => {
    const cursor = listWorkHistory(db, { ledger_id: ledgerId, limit: 1 }).next_cursor!;
    for (const after of ["", "not-number", "null", "{}", "-0", "01", "1.5", "9223372036854775808", "-9223372036854775809"]) {
      expectCursorError(() => listWorkHistory(db, { ledger_id: ledgerId, cursor: rewrite(cursor, { after }) }), "INVALID_CURSOR");
    }
  });

  it("paginates existing negative and zero item positions without changing stored records", () => {
    const original = listItems(db, { list_id: listId }).items;
    const update = db.prepare("UPDATE list_items SET position=? WHERE id=?");
    for (const positions of [[-1000, 0], [0, 1000]]) {
      original.forEach((row, index) => update.run(positions[index], row.item_id));
      const first = listItems(db, { list_id: listId, limit: 1 });
      expect(first.next_cursor).toBeTypeOf("string");
      const next = listItems(second, { list_id: listId, limit: 1, cursor: first.next_cursor! });
      expect([...first.items, ...next.items]).toEqual(original);
      expect(next.next_cursor).toBeNull();
      expect((db.prepare("SELECT position FROM list_items WHERE list_id=? ORDER BY position,id").all(listId) as { position: number }[])
        .map(row => row.position)).toEqual(positions);
    }
  });

  it("rejects malformed typed positions for ledger, bug, scan and attachment cursors", () => {
    const selected = new Map(readers().map(reader => [reader.name, reader]));
    for (const [name, values] of [
      ["find_ledgers", { before_created_at: 1 }], ["find_ledgers", { before_id: null }],
      ["list_bugs", { before_seq: "1" }], ["list_bugs", { before_seq: 9007199254740992 }],
      ["list_files", { after_path: {} }], ["list_attachments", { after: "A-invalid" }],
    ] as const) {
      const reader = selected.get(name)!;
      expectCursorError(() => reader.read(rewrite(reader.cursor, values)), "INVALID_CURSOR");
    }
  });

  it("refuses old scan and attachment cursors without a fingerprint and explains how to restart", () => {
    for (const reader of readers().filter(value => ["list_files", "list_attachments"].includes(value.name))) {
      const original = JSON.parse(Buffer.from(reader.cursor, "base64url").toString("utf8"));
      delete original.fingerprint;
      expect(() => reader.read(encode(original))).toThrowError(expect.objectContaining({
        code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh", message: expect.stringContaining("cursor"),
      }));
    }
  });

  it("continues an unchanged scan result without omissions or repeated rows", () => {
    const first = listScanTargets(db, { ledger_id: ledgerId, limit: 1 });
    const next = listScanTargets(second, { ledger_id: ledgerId, limit: 1, cursor: first.next_cursor! });
    expect([...first.files, ...next.files].map(file => file.path)).toEqual(["m.ts", "z.ts"]);
    expect(next.next_cursor).toBeNull();
  });

  it("rejects missing and terminal scan positions on the same or a new connection", () => {
    const first = listScanTargets(db, { ledger_id: ledgerId, limit: 1 });
    for (const connection of [db, second]) {
      for (const after_path of ["a.ts", "n.ts", "z.ts", "zz.ts"]) {
        const cursor = rewrite(first.next_cursor!, { after_path });
        expectCursorError(() => listScanTargets(connection, { ledger_id: ledgerId, cursor }), "INVALID_CURSOR");
      }
    }
  });

  it("keeps rolled-back scan metadata out of later pages and detects local changes", () => {
    const args = { ledger_id: ledgerId, limit: 1 };
    const cursor = listScanTargets(db, args).next_cursor!;
    const assign = db.prepare("UPDATE scan_targets SET assigned_to='worker' WHERE ledger_id=? AND path='z.ts'");
    let uncommitted: string;
    db.exec("BEGIN IMMEDIATE");
    try {
      assign.run(ledgerId);
      expectCursorError(() => listScanTargets(db, { ...args, cursor }), "CURSOR_STALE");
      uncommitted = listScanTargets(db, args).next_cursor!;
      expect(listScanTargets(db, { ...args, cursor: uncommitted }).files[0].assigned_to).toBe("worker");
    } finally { db.exec("ROLLBACK"); }
    expectCursorError(() => listScanTargets(db, { ...args, cursor: uncommitted }), "CURSOR_STALE");
    expect(listScanTargets(db, { ...args, cursor }).files[0].assigned_to).toBeNull();
    assign.run(ledgerId);
    expectCursorError(() => listScanTargets(db, { ...args, cursor }), "CURSOR_STALE");
  });

  it("rejects a scan cursor after another connection adds a path behind it", () => {
    const first = listScanTargets(db, { ledger_id: ledgerId, limit: 1 });
    expect(first.files[0].path).toBe("m.ts");
    addScanTargets(second, { ledger_id: ledgerId, paths: ["a.ts"], actor_id: "other-writer" });
    expectCursorError(() => listScanTargets(db, { ledger_id: ledgerId, cursor: first.next_cursor! }), "CURSOR_STALE");
    expect(listScanTargets(db, { ledger_id: ledgerId }).files.map(file => file.path)).toEqual(["a.ts", "m.ts", "z.ts"]);
  });

  it("rejects a pending-scan cursor after membership changes behind it even when the total is unchanged", () => {
    addScanTargets(db, { ledger_id: ledgerId, paths: ["a.ts"], actor_id: "planner" });
    markFilesScanned(db, { ledger_id: ledgerId, paths: ["a.ts"], actor_id: "scanner" });
    const first = listScanTargets(db, { ledger_id: ledgerId, status: "pending", limit: 1 });
    expect(first.files[0].path).toBe("m.ts");
    resetScanFiles(second, { ledger_id: ledgerId, paths: ["a.ts"] });
    markFilesScanned(second, { ledger_id: ledgerId, paths: ["z.ts"], actor_id: "other-writer" });
    const current = listScanTargets(db, { ledger_id: ledgerId, status: "pending" });
    expect(current.total).toBe(first.total);
    expect(current.files.map(row => row.path)).toEqual(["a.ts", "m.ts"]);
    expectCursorError(() => listScanTargets(db, { ledger_id: ledgerId, status: "pending", cursor: first.next_cursor! }), "CURSOR_STALE");
  });

  it("continues unchanged attachment pages across independent connections", () => {
    const expected = listAttachments(db, { ledger_id: ledgerId }).attachments.map(row => row.attachment_id);
    const first = listAttachments(db, { ledger_id: ledgerId, limit: 1 });
    const next = listAttachments(second, { ledger_id: ledgerId, limit: 1, cursor: first.next_cursor! });
    expect([...first.attachments, ...next.attachments].map(row => row.attachment_id)).toEqual(expected);
    expect(next.next_cursor).toBeNull();
  });

  it("keeps cursors usable when another connection writes outside their result scopes", () => {
    const files = listScanTargets(db, { ledger_id: ledgerId, limit: 1 });
    const attachments = listAttachments(db, { ledger_id: ledgerId, limit: 1 });
    addScanTargets(second, { ledger_id: otherLedgerId, paths: ["a.ts"], actor_id: "other-writer" });
    addAttachment(second, { ledger_id: ledgerId, item_id: itemId, name: "other owner", content: "outside scope", actor_id: "other-writer" });
    expect(listScanTargets(db, { ledger_id: ledgerId, cursor: files.next_cursor! }).files.map(row => row.path)).toEqual(["z.ts"]);
    const continued = listAttachments(db, { ledger_id: ledgerId, cursor: attachments.next_cursor! });
    expect(continued.returned).toBe(1);
    expect(continued.next_cursor).toBeNull();
  });

  it("rejects an attachment cursor after another connection inserts a deterministic earlier ID", () => {
    const rows = listAttachments(db, { ledger_id: ledgerId }).attachments;
    db.prepare("UPDATE attachments SET id=? WHERE id=?").run("A-4000000000000000", rows[0].attachment_id);
    db.prepare("UPDATE attachments SET id=? WHERE id=?").run("A-8000000000000000", rows[1].attachment_id);
    const first = listAttachments(db, { ledger_id: ledgerId, limit: 1 });
    expect(first.attachments[0].attachment_id).toBe("A-4000000000000000");
    const added = addAttachment(second, { ledger_id: ledgerId, name: "later evidence", content: "third", actor_id: "other-writer" });
    second.prepare("UPDATE attachments SET id=? WHERE id=?").run("A-1000000000000000", added.attachment_id);
    expectCursorError(() => listAttachments(db, { ledger_id: ledgerId, cursor: first.next_cursor! }), "CURSOR_STALE");
    expect(listAttachments(db, { ledger_id: ledgerId }).attachments.map(row => row.attachment_id))
      .toEqual(["A-1000000000000000", "A-4000000000000000", "A-8000000000000000"]);
  });
});

describe("scan report assignment regressions", () => {
  const padded = "\u2003 worker \u00a0";

  it("canonicalizes list and task assignment on creation and exact-filter reads", () => {
    const list = createList(db, { ledger_id: ledgerId, name: "assigned", assigned_to: padded, actor_id: "planner" });
    const task = addListItem(db, { list_id: list.list_id, content: "assigned fixture", assigned_to: padded, actor_id: "planner" });
    const nested = addListItem(db, { list_id: list.list_id, kind: "list", content: "assigned child", assigned_to: padded, actor_id: "planner" });
    expect(listItems(db, { list_id: list.list_id }).list.assigned_to).toBe("worker");
    expect(getListItem(db, { item_id: task.item_id }).item.assigned_to).toBe("worker");
    expect(listItems(db, { list_id: nested.child_list_id! }).list.assigned_to).toBe("worker");
    expect(db.prepare("SELECT assigned_to FROM lists WHERE id=?").get(list.list_id)).toEqual({ assigned_to: "worker" });
    expect(db.prepare("SELECT assigned_to FROM lists WHERE id=?").get(nested.child_list_id)).toEqual({ assigned_to: "worker" });
    expect(db.prepare("SELECT assigned_to FROM list_items WHERE id=?").get(task.item_id)).toEqual({ assigned_to: "worker" });
    expect(remainingWork(db, { ledger_id: ledgerId, assigned_to: "worker" }).total).toBe(1);
    expect(remainingWork(db, { ledger_id: ledgerId, assigned_to: padded }).total).toBe(1);
    for (const assigned_to of ["worker", padded]) {
      expect(searchTasks(db, { ledger_ids: [ledgerId], assigned_to }).tasks.map(row => row.item_id)).toEqual([task.item_id]);
    }
  });

  it("canonicalizes reassignment, preserves no-op revisions and supports clearing", () => {
    expect(assignLists(db, { list_ids: [listId], assigned_to: padded, actor_id: "planner" })).toEqual({ assigned: 1 });
    expect(assignListItems(db, { item_ids: [itemId], assigned_to: padded, actor_id: "planner" })).toEqual({ assigned: 1 });
    const before = listItems(db, { list_id: listId });
    expect(before.list.assigned_to).toBe("worker");
    expect(before.items.find(value => value.item_id === itemId)?.assigned_to).toBe("worker");
    expect(assignLists(db, { list_ids: [listId], assigned_to: "worker", actor_id: "planner" })).toEqual({ assigned: 0 });
    expect(assignListItems(db, { item_ids: [itemId], assigned_to: "worker", actor_id: "planner" })).toEqual({ assigned: 0 });
    expect(listItems(db, { list_id: listId }).list.revision).toBe(before.list.revision);
    assignLists(db, { list_ids: [listId], assigned_to: null, actor_id: "planner" });
    assignListItems(db, { item_ids: [itemId], assigned_to: null, actor_id: "planner" });
    const after = listItems(db, { list_id: listId });
    expect(after.list.assigned_to).toBeNull();
    expect(after.items.find(value => value.item_id === itemId)?.assigned_to).toBeNull();
  });

  it("canonicalizes scan assignment and both padded and canonical exact filters", () => {
    markFilesScanned(db, { ledger_id: ledgerId, paths: ["m.ts"], assigned_to: padded, actor_id: "scanner" });
    expect(db.prepare("SELECT assigned_to FROM scan_targets WHERE ledger_id=? AND path='m.ts'").get(ledgerId))
      .toEqual({ assigned_to: "worker" });
    for (const assigned_to of ["worker", padded]) {
      const result = listScanTargets(db, { ledger_id: ledgerId, status: "done", assigned_to });
      expect(result.files).toHaveLength(1);
      expect(result.files[0]).toMatchObject({ path: "m.ts", assigned_to: "worker" });
    }
  });

  it("preserves access to literal legacy padded assignments without rewriting historical values", () => {
    const canonical = addListItem(db, { list_id: listId, content: "canonical assignment", assigned_to: "worker", actor_id: "planner" });
    // Simulate data recorded before new-write canonicalization. Migration must
    // preserve these exact historical strings, and callers can still use them.
    db.prepare("UPDATE list_items SET assigned_to=? WHERE id=?").run(padded, itemId);
    markFilesScanned(db, { ledger_id: ledgerId, paths: ["m.ts", "z.ts"], assigned_to: "worker", actor_id: "scanner" });
    db.prepare("UPDATE scan_targets SET assigned_to=? WHERE ledger_id=? AND path='m.ts'").run(padded, ledgerId);
    const tasks = searchTasks(db, { ledger_ids: [ledgerId], assigned_to: padded });
    expect(new Set(tasks.tasks.map(row => row.item_id))).toEqual(new Set([itemId, canonical.item_id]));
    expect(tasks.tasks.find(row => row.item_id === itemId)?.assigned_to).toBe(padded);
    expect(remainingWork(db, { ledger_id: ledgerId, assigned_to: padded }).total).toBe(2);
    const files = listScanTargets(db, { ledger_id: ledgerId, status: "done", assigned_to: padded });
    expect(files.files.map(row => row.path)).toEqual(["m.ts", "z.ts"]);
    expect(files.files[0].assigned_to).toBe(padded);
    expect(getListItem(db, { item_id: itemId }).item.assigned_to).toBe(padded);
    expect(db.prepare("SELECT assigned_to FROM list_items WHERE id=?").get(itemId)).toEqual({ assigned_to: padded });
  });

  it("still separates a valid foreign-ledger scope from absent data", () => {
    const cursor = listLists(db, { ledger_id: ledgerId, limit: 1 }).next_cursor!;
    expectCursorError(() => listLists(db, { ledger_id: otherLedgerId, cursor }), "CURSOR_MISMATCH");
    const itemCursor = listItems(db, { list_id: listId, limit: 1 }).next_cursor!;
    expectCursorError(() => listItems(db, { list_id: secondListId, cursor: itemCursor }), "CURSOR_MISMATCH");
  });
});
