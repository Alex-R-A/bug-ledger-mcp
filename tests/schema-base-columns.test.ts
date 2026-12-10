import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, SCHEMA_VERSION, assertCurrentSchema, assertSchema13, assertSchema14, openDb, type Db,
} from "../src/db.js";

let work: string;
let dbPath: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-base-columns-")));
  dbPath = join(work, "ledger.db");
});
afterEach(() => { rmSync(work, { recursive: true, force: true }); });

function quote(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

function schemaImage(version: number): Buffer {
  const db = version === SCHEMA_VERSION ? openDb(dbPath) : new Database(":memory:");
  try {
    if (version !== SCHEMA_VERSION) {
      db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      if (version === 14) { db.exec(ADDITIONS_13_TO_14); db.pragma("user_version = 14"); }
    } else {
      // Serialized in-memory fixtures must not retain the file's WAL header.
      db.pragma("journal_mode = DELETE");
    }
    return db.serialize();
  } finally { db.close(); }
}

describe("required application columns", () => {
  it.each([13, 14, SCHEMA_VERSION])("requires every declared column of schema %s", (version) => {
    const image = schemaImage(version);
    const baseline = new Database(image);
    const validate = version === 13 ? assertSchema13 : version === 14 ? assertSchema14 : assertCurrentSchema;
    const columns: { table: string; name: string }[] = [];
    try {
      expect(() => validate(baseline, "in-memory baseline")).not.toThrow();
      const tables = baseline.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
      for (const table of tables) {
        for (const column of baseline.prepare(`PRAGMA table_info(${quote(table.name)})`).all() as { name: string }[]) {
          columns.push({ table: table.name, name: column.name });
        }
      }
    } finally { baseline.close(); }
    expect(columns.length).toBeGreaterThan(100);

    // Rename each real column independently. SQLite preserves and updates its
    // indexes, triggers and foreign keys, leaving only that required name absent.
    for (const column of columns) {
      const candidate = new Database(image);
      try {
        candidate.exec(`ALTER TABLE ${quote(column.table)} RENAME COLUMN ${quote(column.name)} TO ${quote(`missing_${column.name}`)}`);
        expect(() => validate(candidate, "in-memory candidate"), `${column.table}.${column.name}`)
          .toThrow(`missing required schema columns in ${column.table}: ${column.name}`);
      } finally { candidate.close(); }
    }
  }, 20000);

  it.each([
    ["bugs", "title"], ["bug_locations", "content_hash"], ["lists", "data_json"], ["work_events", "new_value_json"],
  ])("rejects missing %s.%s before changing an existing file", (table, column) => {
    const damaged = openDb(dbPath);
    try { damaged.exec(`ALTER TABLE ${quote(table)} DROP COLUMN ${quote(column)}`); }
    finally { damaged.close(); }
    chmodSync(dbPath, 0o640);
    const before = readFileSync(dbPath);
    expect(() => {
      const unexpected = openDb(dbPath);
      unexpected.close();
    }).toThrow(`missing required schema columns in ${table}: ${column}`);
    expect(readFileSync(dbPath)).toEqual(before);
    expect(statSync(dbPath).mode & 0o777).toBe(0o640);
  });

  it("accepts extra columns and preserves their typed values on reopen", () => {
    const created = openDb(dbPath);
    const value = Buffer.from([0, 255, 16]);
    let schema: unknown[];
    try {
      created.exec("ALTER TABLE ledgers ADD COLUMN user_extra BLOB");
      created.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at,user_extra) VALUES (?,?,?,?,?,?)")
        .run("L-extra", "extra", work, "retained", "2026-01-01T00:00:00Z", value);
      schema = created.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all();
    } finally { created.close(); }
    const reopened: Db = openDb(dbPath, { initialize: false });
    try {
      expect(reopened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(reopened.prepare("SELECT id,user_extra FROM ledgers").all()).toEqual([{ id: "L-extra", user_extra: value }]);
      expect(reopened.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all()).toEqual(schema!);
      expect(reopened.prepare("SELECT total_changes() AS count").get()).toEqual({ count: 0 });
    } finally { reopened.close(); }
  });
});
