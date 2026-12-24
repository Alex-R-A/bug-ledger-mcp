import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addListItem, createLedger, createList, searchBugs } from "../src/ops.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { searchPriorWork } from "../src/prior-work.js";
import { reportBug } from "../src/workflow.js";
import { LedgerError } from "../src/util.js";

let work: string, db: Db, ledger_id: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-cursor-alone-"))); mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "one\n");
  db = openDb(join(work, "l.db"));
  ledger_id = createLedger(db, { project_key: "p", repo_path: join(work, "repo"), name: "n" }).ledger_id;
  const { list_id } = createList(db, { ledger_id, name: "w", actor_id: "a" });
  for (const n of ["one", "two", "three"]) addListItem(db, { list_id, actor_id: "a", content: `retry ${n}` });
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const refusal = (fn: () => unknown): LedgerError => {
  try { fn(); } catch (error) { if (error instanceof LedgerError) return error; throw error; }
  throw new Error("expected a refusal");
};
const search = { ledger_ids: undefined as string[] | undefined, questions: ["retry"], limit: 1 };

it("a cursor without the original search asks for the arguments, not for a new selection", () => {
  const { next_cursor } = searchPriorWork(db, { ...search, ledger_ids: [ledger_id] });
  expect(next_cursor).not.toBeNull();
  // Everything missing, then only the questions missing: both once advised how to begin a search.
  for (const args of [{ cursor: next_cursor! }, { cursor: next_cursor!, ledger_ids: [ledger_id] }]) {
    const { message } = refusal(() => searchPriorWork(db, args));
    expect(message).toMatch(/Repeat every original argument together with the cursor/);
    expect(message).not.toMatch(/find_ledgers|Supply questions/);
  }
  // Following the advice works.
  expect(searchPriorWork(db, { ...search, ledger_ids: [ledger_id], cursor: next_cursor! }).returned).toBe(1);
});

it("a first search without a selection still explains how to choose one", () => {
  expect(refusal(() => searchPriorWork(db, search)).message).toMatch(/project_key.*find_ledgers/);
  expect(refusal(() => searchPriorWork(db, { ledger_ids: [ledger_id] })).message).toMatch(/Supply questions/);
});

it("search_bugs names the same remedy when the filters are dropped, in both views", () => {
  for (const title of ["a", "b"]) reportBug(db, { ledger_id, actor_id: "a", model: "m", title, code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "s", severity: "low", confidence: "high",
    categories: ["logic_bug"], location: { path: "a.ts", start_line: 1 } });
  for (const read of [searchBugs, searchCompactBugs]) {
    const { next_cursor } = read(db, { ledger_ids: [ledger_id], limit: 1 }) as { next_cursor: string };
    const error = refusal(() => read(db, { limit: 1, cursor: next_cursor }));
    expect(error.code).toBe("CURSOR_MISMATCH"); expect(error.message).toMatch(/Repeat every original argument/);
  }
});
