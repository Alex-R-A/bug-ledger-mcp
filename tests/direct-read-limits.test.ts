import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addBug, addListItem, addScanTargets, createLedger, createList, findDuplicateCandidates,
  findLedgers, findSimilarBugs, hotspots, listBugs, listItems, listLists,
  listScanTargets, listWorkHistory, remainingWork,
} from "../src/ops.js";

let work: string, db: Db, ledgerId: string, listId: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-direct-limits-"));
  const project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.js"), "return 1;\n");
  db = openDb(join(work, "test.db"));
  ledgerId = createLedger(db, { project_key: "limits", repo_path: project, name: "fixture" }).ledger_id;
  for (let index = 0; index < 2; index++) addBug(db, {
    ledger_id: ledgerId, title: "same synthetic finding", location: { path: "app.js", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture",
  });
  listId = createList(db, { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" }).list_id;
  addListItem(db, { list_id: listId, content: "first task", actor_id: "fixture" });
  addListItem(db, { list_id: listId, content: "second task", actor_id: "fixture" });
  addScanTargets(db, { ledger_id: ledgerId, paths: ["app.js"], actor_id: "fixture" });
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function readers(): [string, string, (value?: number) => unknown][] {
  return [
    ["findLedgers", "limit", limit => findLedgers(db, { project_key: "limits", limit })],
    ["remainingWork", "limit", limit => remainingWork(db, { ledger_id: ledgerId, limit })],
    ["listBugs", "limit", limit => listBugs(db, { ledger_id: ledgerId, limit })],
    ["listScanTargets", "limit", limit => listScanTargets(db, { ledger_id: ledgerId, limit })],
    ["listItems", "limit", limit => listItems(db, { list_id: listId, limit })],
    ["listLists", "limit", limit => listLists(db, { ledger_id: ledgerId, limit })],
    ["listWorkHistory", "limit", limit => listWorkHistory(db, { ledger_id: ledgerId, limit })],
    ["hotspots(file)", "top", top => hotspots(db, { ledger_id: ledgerId, group_by: "file", top })],
    ["hotspots(dir)", "top", top => hotspots(db, { ledger_id: ledgerId, group_by: "dir", top })],
    ["findDuplicateCandidates", "top", top => findDuplicateCandidates(db, { ledger_id: ledgerId, top })],
    ["findSimilarBugs", "top", top => findSimilarBugs(db, { ledger_id: ledgerId, top })],
  ];
}

describe("direct operation page and analytics limits", () => {
  it.each([0, -2, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, "1"])(
    "rejects invalid runtime value %j with a structured field error", value => {
      const before = db.serialize();
      for (const [name, field, read] of readers()) {
        expect(() => read(value as number), name).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT", field }));
      }
      expect(db.serialize()).toEqual(before);
    },
  );

  it("accepts omitted, one, and upper-bound limits on populated readers", () => {
    for (const [name, , read] of readers()) {
      for (const value of [undefined, 1, 500]) expect(() => read(value), `${name}: ${value}`).not.toThrow();
    }
    const first = listItems(db, { list_id: listId, limit: 1 });
    expect(first).toMatchObject({ total: 2, returned: 1 }); expect(first.next_cursor).not.toBeNull();
    const second = listItems(db, { list_id: listId, limit: 1, cursor: first.next_cursor! });
    expect(second.returned).toBe(1); expect(second.next_cursor).toBeNull();
    expect(second.items[0].item_id).not.toBe(first.items[0].item_id);
  });

  it("preserves the 500-row clamp and keeps the continuation usable", () => {
    const insert = db.prepare(`INSERT INTO list_items
      (id,list_id,kind,content,position,status,created_by,created_at)
      VALUES (?,?,'task','bulk fixture',?,'pending','fixture','2026-01-01T00:00:00Z')`);
    db.transaction(() => { for (let index = 2; index < 501; index++) insert.run(`I-bulk-${index}`, listId, index); })();
    const first = listItems(db, { list_id: listId, limit: Number.MAX_SAFE_INTEGER });
    expect(first).toMatchObject({ total: 501, returned: 500 }); expect(first.next_cursor).not.toBeNull();
    const second = listItems(db, { list_id: listId, limit: 500, cursor: first.next_cursor! });
    expect(second.returned).toBe(1); expect(second.next_cursor).toBeNull();
  });
});
