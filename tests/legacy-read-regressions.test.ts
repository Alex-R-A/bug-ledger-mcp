import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, ADDITIONS_19_TO_20,
  SCHEMA_VERSION, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb, type Db,
} from "../src/db.js";
import { findLedgers, listItems, listLists, remainingWork, searchBugs } from "../src/ops.js";
import { addRelatedLink } from "../src/extended-ops.js";

let work: string, db: Db;
const at = "2026-10-27T12:00:00.000Z";
beforeEach(() => { work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-read-regressions-"))); });
afterEach(() => {
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function open(encoding: "UTF-8" | "UTF-16le" = "UTF-8") {
  const path = join(work, "ledger.db");
  if (encoding === "UTF-16le") {
    const legacy = new Database(path);
    try {
      legacy.pragma("encoding = 'UTF-16le'");
      legacy.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      legacy.exec(ADDITIONS_13_TO_14); legacy.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(legacy);
      legacy.exec(ADDITIONS_16_TO_17); legacy.exec(ADDITIONS_17_TO_18);
      legacy.pragma("foreign_keys=OFF");
      migrateQueueItemsToParking(legacy); legacy.exec(ADDITIONS_18_TO_19); legacy.exec(ADDITIONS_19_TO_20);
      legacy.pragma("foreign_keys=ON");
      legacy.pragma(`user_version = ${SCHEMA_VERSION}`);
    } finally { legacy.close(); }
  }
  db = openDb(path);
}
function ledger(id: string, name = id) {
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
    .run(id, "legacy_read", work, name, at);
}
function list(id: string, ledgerId: string, name: string) {
  db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES(?,?,?,?,?)")
    .run(id, ledgerId, name, "fixture", at);
}
function task(id: string, listId: string, position: number) {
  db.prepare("INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at) VALUES(?,?,'task','fixture',?,'pending','fixture',?)")
    .run(id, listId, position, at);
}
function bug(ledgerId: string) {
  db.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES(?,1,'fixture','fixture','fixture','fixture','fixture','{"steps":["read"],"observed":"one","expected":"two"}','fixture','low','high','[]','fixture',?)`)
    .run(ledgerId, at);
}
function rows() {
  return ["ledgers", "lists", "list_items", "bugs"].map(table => ({ table,
    rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).raw().all(),
  }));
}

describe("preserved legacy work IDs", () => {
  it.each(["", " \t"])("continues past exact task ID %j without rewriting stored rows", id => {
    open(); ledger("L-legacy"); list("list", "L-legacy", "tasks"); task(id, "list", 1000); task("I-second", "list", 2000);
    const before = rows();
    const items = listItems(db, { list_id: "list", limit: 1 });
    expect(items.items.map(item => item.item_id)).toEqual([id]); expect(items.next_cursor).not.toBeNull();
    expect(listItems(db, { list_id: "list", limit: 1, cursor: items.next_cursor! })).toMatchObject({ total: 2, returned: 1, next_cursor: null, items: [{ item_id: "I-second" }] });
    const workPage = remainingWork(db, { ledger_id: "L-legacy", kind: "task", limit: 1 });
    expect(workPage.records.map(item => item.record_id)).toEqual([id]); expect(workPage.next_cursor).not.toBeNull();
    expect(remainingWork(db, { ledger_id: "L-legacy", kind: "task", limit: 1, cursor: workPage.next_cursor! }))
      .toMatchObject({ total: 2, returned: 1, next_cursor: null, records: [{ record_id: "I-second" }] });
    expect(rows()).toEqual(before);
  });

  it("continues past an empty list ID without rewriting it", () => {
    open(); ledger("L-legacy"); list("", "L-legacy", "first"); list("L-second", "L-legacy", "second");
    const before = rows(), first = listLists(db, { ledger_id: "L-legacy", limit: 1 });
    expect(first.lists.map(entry => entry.list_id)).toEqual([""]); expect(first.next_cursor).not.toBeNull();
    expect(listLists(db, { ledger_id: "L-legacy", limit: 1, cursor: first.next_cursor! }))
      .toMatchObject({ total: 2, returned: 1, next_cursor: null, lists: [{ list_id: "L-second" }] });
    expect(rows()).toEqual(before);
  });
});

describe("native SQLite continuation ordering", () => {
  it.each(["UTF-8", "UTF-16le"] as const)("returns both Unicode ledger IDs with %s database encoding", encoding => {
    open(encoding);
    const ids = ["\uE000", "\u{10000}"];
    ledger(ids[0], "bmp"); ledger(ids[1], "supplementary"); bug(ids[0]); bug(ids[1]);
    expect(db.pragma("encoding", { simple: true })).toBe(encoding);
    const before = rows();
    const firstBug = searchBugs(db, { ledger_ids: ids, limit: 1 });
    expect(firstBug).toMatchObject({ total: 2, returned: 1 }); expect(firstBug.next_cursor).not.toBeNull();
    const lastBug = searchBugs(db, { ledger_ids: ids, limit: 1, cursor: firstBug.next_cursor! });
    expect(lastBug).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    expect(new Set([...firstBug.bugs, ...lastBug.bugs].map(entry => entry.ledger_id))).toEqual(new Set(ids));
    const firstLedger = findLedgers(db, { project_key: "legacy_read", limit: 1 });
    expect(firstLedger).toMatchObject({ total: 2, returned: 1 }); expect(firstLedger.next_cursor).not.toBeNull();
    const lastLedger = findLedgers(db, { project_key: "legacy_read", limit: 1, cursor: firstLedger.next_cursor! });
    expect(lastLedger).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    expect(new Set([...firstLedger.ledgers, ...lastLedger.ledgers].map(entry => entry.ledger_id))).toEqual(new Set(ids));
    expect(rows()).toEqual(before);
  });

  it.each(["UTF-8", "UTF-16le"] as const)("stores Unicode item links in native CHECK ordering with %s encoding", encoding => {
    open(encoding); ledger("L-legacy"); list("list", "L-legacy", "tasks");
    const ids = ["\uE000", "\u{10000}"];
    task(ids[0], "list", 1000); task(ids[1], "list", 2000);
    const before = rows();
    const first = addRelatedLink(db, {
      left: { kind: "item", ledger_id: "L-legacy", record_id: ids[0] },
      right: { kind: "item", ledger_id: "L-legacy", record_id: ids[1] }, actor_id: "fixture",
    });
    expect(first.created).toBe(true);
    expect(new Set([first.left.record_id, first.right.record_id])).toEqual(new Set(ids));
    const repeated = addRelatedLink(db, {
      left: { kind: "item", ledger_id: "L-legacy", record_id: ids[1] },
      right: { kind: "item", ledger_id: "L-legacy", record_id: ids[0] }, actor_id: "another fixture",
    });
    expect(repeated.created).toBe(false); expect(repeated.link_id).toBe(first.link_id);
    expect(db.prepare("SELECT COUNT(*) AS count FROM record_links").get()).toEqual({ count: 1 });
    expect(rows()).toEqual(before);
  });
});
