import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19,
  backfillLegacyProjects, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb,
} from "../src/db.js";
import { closeLedger, ledgerDetail, listItems, projectSummary, remainingWork, setListItemsDone } from "../src/ops.js";
import { searchTasks, tagCloud } from "../src/extended-ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

describe("legacy unfinished task status", () => {
  it("discovers and completes copied null-status tasks before allowing closure", async () => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-status-")));
    const sourcePath = join(work, "source.db"), destination = join(work, "copy.db");
    const source = new Database(sourcePath);
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.exec(ADDITIONS_13_TO_14); source.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(source);
    source.exec(ADDITIONS_16_TO_17); source.exec(ADDITIONS_17_TO_18);
    const at = "2026-01-01T00:00:00.000Z";
    for (const [name, status] of [["null", null], ["pending", "pending"], ["done", "done"]] as const) {
      source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?, 'legacy_tasks', ?, ?, ?)")
        .run(`L-${name}`, work, name, at);
      source.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES(?,?,?,'fixture',?)")
        .run(`W-${name}`, `L-${name}`, name, at);
      source.prepare("INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at) VALUES(?,?,'task',?,1000,?,'fixture',?)")
        .run(`I-${name}`, `W-${name}`, name, status, at);
    }
    source.pragma("foreign_keys = OFF");
    source.transaction(() => {
      migrateQueueItemsToParking(source); source.exec(ADDITIONS_18_TO_19);
      backfillLegacyProjects(source); source.pragma("user_version = 19");
    }).immediate();
    source.pragma("foreign_keys = ON");
    source.prepare("UPDATE list_items SET tags='[\"legacy\"]'").run();
    expect(source.pragma("foreign_key_check")).toEqual([]);
    source.close();
    expect(await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true })).toMatchObject({ source_version: 19 });
    const db = openDb(destination, { initialize: false });
    try {
      expect(ledgerDetail(db, { ledger_id: "L-null" }).task_counts).toEqual({ total: 1, done: 0, remaining: 1, unassigned_remaining: 1 });
      expect(projectSummary(db, { project_key: "legacy_tasks" }).task_counts).toEqual({ total: 3, done: 1, remaining: 2, unassigned_remaining: 2 });
      const ledgers = ["L-null", "L-pending", "L-done"];
      expect(listItems(db, { list_id: "W-null", status: "pending" }).items).toMatchObject([{ item_id: "I-null", status: null, done: false }]);
      expect(listItems(db, { list_id: "W-null", status: "done" }).total).toBe(0);
      expect(searchTasks(db, { ledger_ids: ledgers, status: "pending" }).tasks.map(task => [task.item_id, task.status]).sort())
        .toEqual([["I-null", "pending"], ["I-pending", "pending"]]);
      expect(searchTasks(db, { ledger_ids: ledgers, status: "all" }).tasks.map(task => [task.item_id, task.status]).sort())
        .toEqual([["I-done", "done"], ["I-null", "pending"], ["I-pending", "pending"]]);
      expect(tagCloud(db, { ledger_ids: ledgers, kind: "task", status: "open" }).tags).toMatchObject([{ tag: "legacy", task_count: 2 }]);
      expect(tagCloud(db, { ledger_ids: ledgers, kind: "task", status: "closed" }).tags).toMatchObject([{ tag: "legacy", task_count: 1 }]);
      for (const name of ["null", "pending"]) {
        expect(remainingWork(db, { ledger_id: `L-${name}`, kind: "task" })).toMatchObject({
          total: 1, records: [{ record_id: `I-${name}`, ledger_id: `L-${name}` }],
        });
        expect(() => closeLedger(db, { ledger_id: `L-${name}` })).toThrowError(expect.objectContaining({ code: "WORK_REMAINS" }));
      }
      expect(remainingWork(db, { ledger_id: "L-done", kind: "task" }).total).toBe(0);
      expect(closeLedger(db, { ledger_id: "L-done" })).toMatchObject({ status: "closed" });
      expect(setListItemsDone(db, { item_ids: ["I-null", "I-pending"], actor_id: "fixture" })).toMatchObject({ marked_done: 2 });
      for (const name of ["null", "pending"]) {
        expect(remainingWork(db, { ledger_id: `L-${name}`, kind: "task" }).total).toBe(0);
        expect(closeLedger(db, { ledger_id: `L-${name}` })).toMatchObject({ status: "closed" });
      }
    } finally { db.close(); }
    const original = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try { expect(original.prepare("SELECT status FROM list_items WHERE id='I-null'").get()).toEqual({ status: null }); }
    finally { original.close(); }
  });
});
