import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addBug, addListItem, appendBugNote, closeBug, createLedger, createList, editBug,
  remainingWork, removeListItem, searchBugs,
} from "../src/ops.js";

let work: string;
let project: string;
let db: Db;
let writer: Db;
let ledgerId: string;
let otherLedgerId: string;
let listId: string;
let otherListId: string;
const firstTask = "I-4000000000000000";
const lastTask = "I-8000000000000000";
const earlierTask = "I-1000000000000000";

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-work-search-pagination-"));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "return value + 1;\n");
  const path = join(work, "ledger.db");
  db = openDb(path);
  writer = openDb(path);
  ledgerId = createLedger(db, { project_key: "pagination", repo_path: project, name: "selected" }).ledger_id;
  otherLedgerId = createLedger(db, { project_key: "other", repo_path: project, name: "other" }).ledger_id;
  listId = createList(db, { ledger_id: ledgerId, name: "selected tasks", actor_id: "fixture" }).list_id;
  otherListId = createList(db, { ledger_id: otherLedgerId, name: "other tasks", actor_id: "fixture" }).list_id;
});

afterEach(() => {
  writer.close();
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function task(connection: Db, id: string, list = listId, assignedTo = "focus") {
  const added = addListItem(connection, { list_id: list, content: "fixture task", actor_id: "fixture", assigned_to: assignedTo });
  // Valid fixture IDs force the same ordering that random production IDs can produce.
  connection.prepare("UPDATE list_items SET id=? WHERE id=?").run(id, added.item_id);
  connection.prepare("UPDATE work_events SET subject_id=? WHERE subject_kind='item' AND subject_id=?").run(id, added.item_id);
  return id;
}

function bug(connection: Db, owner = ledgerId, title = "fixture finding") {
  return addBug(connection, {
    ledger_id: owner, title, location: { path: "app.ts", start_line: 1 },
    code_path: "fixture path", invariant: "fixture invariant", failure: "fixture failure",
    reproduction: { steps: ["inspect fixture"], observed: "adds one", expected: "returns input" },
    evidence: "fixture evidence", smallest_safe_fix: "return input", severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: "fixture", model: "synthetic/pagination/1",
    verdict: "confirmed", verdict_rationale: "fixture assessment", counter_evidence: "fixture alternatives",
  }).bug_id as string;
}

function expectCursorError(read: () => unknown, code = "CURSOR_STALE") {
  expect(read).toThrowError(expect.objectContaining({ code, field: "cursor", retry: "after_refresh" }));
}

function changedCursor(cursor: string, fingerprint: unknown, remove = false): string {
  const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  if (remove) delete decoded.fingerprint;
  else decoded.fingerprint = fingerprint;
  return Buffer.from(JSON.stringify(decoded)).toString("base64url");
}

describe("remaining work membership across connections", () => {
  it("continues unchanged membership with a different page size without omissions or repeats", () => {
    for (const id of [firstTask, lastTask, "I-c000000000000000"]) task(db, id);
    const first = remainingWork(db, { ledger_id: ledgerId, kind: "task", limit: 1 });
    expect(first.next_cursor).not.toBeNull();
    const next = remainingWork(writer, { ledger_id: ledgerId, kind: "task", limit: 2, cursor: first.next_cursor! });
    expect([...first.records, ...next.records].map(row => row.record_id)).toEqual([firstTask, lastTask, "I-c000000000000000"]);
    expect(next).toMatchObject({ total: 3, returned: 2, next_cursor: null });
  });

  it("rejects a continuation after a lower-sorting task is inserted", () => {
    task(db, firstTask); task(db, lastTask);
    const first = remainingWork(db, { ledger_id: ledgerId, kind: "task", limit: 1 });
    task(writer, earlierTask);
    expectCursorError(() => remainingWork(db, { ledger_id: ledgerId, kind: "task", cursor: first.next_cursor! }));
    expect(remainingWork(db, { ledger_id: ledgerId, kind: "task" }).records.map(row => row.record_id)).toEqual([earlierTask, firstTask, lastTask]);
  });

  it.each([false, true])("rejects membership removal even when replacement preserves the total: %s", (replace) => {
    task(db, firstTask); task(db, lastTask);
    const first = remainingWork(db, { ledger_id: ledgerId, kind: "task", limit: 1 });
    removeListItem(writer, { item_id: lastTask, actor_id: "fixture" });
    if (replace) task(writer, earlierTask);
    const fresh = remainingWork(db, { ledger_id: ledgerId, kind: "task" });
    expect(fresh.total).toBe(replace ? first.total : first.total - 1);
    expectCursorError(() => remainingWork(db, { ledger_id: ledgerId, kind: "task", cursor: first.next_cursor! }));
  });

  it("ignores writes outside the filtered membership and returns live task metadata", () => {
    task(db, firstTask); task(db, lastTask);
    const args = { ledger_id: ledgerId, kind: "task", assigned_to: "focus" };
    const first = remainingWork(db, { ...args, limit: 1 });
    task(writer, earlierTask, otherListId);
    task(writer, "I-2000000000000000", listId, "someone-else");
    bug(writer);
    writer.prepare("UPDATE list_items SET content=?,data_json=? WHERE id=?").run("updated task", '{"evidence":"new metadata"}', lastTask);
    const next = remainingWork(db, { ...args, cursor: first.next_cursor! });
    expect(next).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    expect(next.records[0]).toMatchObject({ record_id: lastTask, title: "updated task" });
  });
});

describe("bug search membership across connections", () => {
  it("detects a new finding in a ledger already passed by the cursor", () => {
    const [earlierLedger, laterLedger] = [ledgerId, otherLedgerId].sort();
    bug(db, earlierLedger); bug(db, laterLedger); const tail = bug(db, laterLedger);
    const args = { ledger_ids: [earlierLedger, laterLedger] };
    const first = searchBugs(db, { ...args, limit: 2 });
    expect(first.bugs[1].ledger_id).toBe(laterLedger);
    expect(first.next_cursor).not.toBeNull();
    const inserted = bug(writer, earlierLedger);
    expectCursorError(() => searchBugs(db, { ...args, cursor: first.next_cursor! }));
    const fresh = searchBugs(db, args);
    expect(fresh.total).toBe(4);
    expect(fresh.bugs.map(row => [row.ledger_id, row.bug_id])).toContainEqual([earlierLedger, inserted]);
    expect(fresh.bugs.map(row => [row.ledger_id, row.bug_id])).toContainEqual([laterLedger, tail]);
  });

  it.each([false, true])("detects current-status removal even with a replacement finding: %s", (replace) => {
    bug(db); const tail = bug(db);
    const args = { ledger_ids: [ledgerId], status: "open" as const };
    const first = searchBugs(db, { ...args, limit: 1 });
    closeBug(writer, { ledger_id: ledgerId, bug_id: tail, actor_id: "fixture", resolution: "fixed" });
    if (replace) bug(writer);
    const fresh = searchBugs(db, args);
    expect(fresh.total).toBe(replace ? first.total : first.total - 1);
    expectCursorError(() => searchBugs(db, { ...args, cursor: first.next_cursor! }));
  });

  it("detects a finding newly matched only through an appended note", () => {
    bug(db, ledgerId, "needle first"); bug(db, ledgerId, "needle second"); const noted = bug(db);
    const args = { ledger_ids: [ledgerId], query: "needle" };
    const first = searchBugs(db, { ...args, limit: 1 });
    appendBugNote(writer, { ledger_id: ledgerId, bug_id: noted, actor_id: "fixture", text: "needle observed here" });
    expectCursorError(() => searchBugs(db, { ...args, cursor: first.next_cursor! }));
    expect(searchBugs(db, args).total).toBe(3);
  });

  it("allows live title/evidence updates and writes outside query membership", () => {
    bug(db, ledgerId, "needle first"); const tail = bug(db, ledgerId, "needle second");
    const args = { ledger_ids: [ledgerId], query: "needle" };
    const first = searchBugs(db, { ...args, limit: 1 });
    bug(writer, otherLedgerId, "needle outside selected ledger");
    bug(writer, ledgerId, "unrelated finding");
    editBug(writer, { ledger_id: ledgerId, bug_id: tail, actor_id: "fixture", title: "needle revised", evidence: "updated evidence" });
    const next = searchBugs(db, { ...args, limit: 5, cursor: first.next_cursor! });
    expect(next).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    expect(next.bugs[0]).toMatchObject({ bug_id: tail, title: "needle revised" });
  });
});

describe("membership cursor validation", () => {
  it.each(["remaining_work", "search_bugs"] as const)("rejects legacy or malformed fingerprints and mismatched filters for %s", (name) => {
    task(db, firstTask); task(db, lastTask); bug(db); bug(db);
    const read = name === "remaining_work"
      ? (cursor?: string) => remainingWork(db, { ledger_id: ledgerId, kind: "task", limit: 1, cursor })
      : (cursor?: string) => searchBugs(db, { ledger_ids: [ledgerId], limit: 1, cursor });
    const first = read();
    expect(first.next_cursor).not.toBeNull();
    const cursor = first.next_cursor!;
    expectCursorError(() => read(changedCursor(cursor, undefined, true)), "INVALID_CURSOR");
    for (const fingerprint of ["bad", "", 7, null]) {
      expectCursorError(() => read(changedCursor(cursor, fingerprint)), "INVALID_CURSOR");
    }
    expectCursorError(() => read(changedCursor(cursor, "0".repeat(64))));
    expectCursorError(() => name === "remaining_work"
      ? remainingWork(db, { ledger_id: ledgerId, kind: "bug", cursor })
      : searchBugs(db, { ledger_ids: [ledgerId], status: "open", cursor }), "CURSOR_MISMATCH");
  });
});
