import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, SCHEMA_VERSION } from "../src/db.js";
import { createLedger } from "../src/ops.js";

let work: string;
let dbPath: string;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-index-validation-")));
  dbPath = join(work, "ledger.db");
});
afterEach(() => { rmSync(work, { recursive: true, force: true }); });

describe("global work-event index validation", () => {
  it("creates the existing schema-15 index and preserves records and schema on a valid reopen", () => {
    const project = join(work, "project");
    mkdirSync(project);
    const created = openDb(dbPath);
    let ledgerId: string;
    let schema: unknown[];
    try {
      ledgerId = createLedger(created, { project_key: "index-check", repo_path: project, name: "preserved ledger" }).ledger_id;
      expect(created.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(created.prepare("PRAGMA index_info(idx_work_events_subject_global)").all()
        .map(row => (row as { name: string }).name)).toEqual(["subject_kind", "subject_id", "id"]);
      schema = created.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all();
    } finally { created.close(); }

    const reopened = openDb(dbPath, { initialize: false });
    try {
      expect(reopened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(reopened.prepare("SELECT id,name FROM ledgers").all()).toEqual([{ id: ledgerId!, name: "preserved ledger" }]);
      expect(reopened.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all()).toEqual(schema!);
      expect(reopened.prepare("SELECT total_changes() AS count").get()).toEqual({ count: 0 });
    } finally { reopened.close(); }
  });

  it("rejects a missing global work-event index without repairing or modifying the database", () => {
    const candidate = openDb(dbPath);
    try { candidate.exec("DROP INDEX idx_work_events_subject_global"); }
    finally { candidate.close(); }
    chmodSync(dbPath, 0o640);
    const before = readFileSync(dbPath);

    expect(() => {
      const unexpected = openDb(dbPath);
      unexpected.close();
    }).toThrow("missing required schema objects: index idx_work_events_subject_global");
    expect(readFileSync(dbPath)).toEqual(before);
    expect(statSync(dbPath).mode & 0o777).toBe(0o640);

    const check = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      expect(check.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(check.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='idx_work_events_subject_global'").get())
        .toEqual({ count: 0 });
    } finally { check.close(); }
  });
});
