import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDITIONS_13_TO_14, SCHEMA_VERSION, openDb, type Db } from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string;
let sourcePath: string;
let destinationPath: string;
let source: Db | undefined;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-upgrade-columns-")));
  sourcePath = join(work, "source.db");
  destinationPath = join(work, "destination", "copy.db");
});
afterEach(() => {
  vi.restoreAllMocks();
  if (source?.open) source.close();
  source = undefined;
  rmSync(work, { recursive: true, force: true });
});

function legacy(version: number): Db {
  const db = new Database(sourcePath);
  source = db;
  db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
  if (version === 14) { db.exec(ADDITIONS_13_TO_14); db.pragma("user_version = 14"); }
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  chmodSync(sourcePath, 0o640);
  return db;
}

describe("copy-upgrade required columns", () => {
  it.each([13, 14].flatMap(version => [
    { version, table: "bugs", column: "title" },
    { version, table: "bug_locations", column: "content_hash" },
    { version, table: "lists", column: "data_json" },
    { version, table: "work_events", column: "new_value_json" },
  ]))("rejects schema $version missing $table.$column before backup or destination creation", async ({ version, table, column }) => {
    const db = legacy(version);
    db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
    const bytes = readFileSync(sourcePath);
    const wal = readFileSync(`${sourcePath}-wal`);
    const logical = db.serialize();
    const backup = vi.spyOn(Database.prototype, "backup");
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(`missing required schema columns in ${table}: ${column}`);
    expect(backup).not.toHaveBeenCalled();
    expect(existsSync(join(work, "destination"))).toBe(false);
    expect(readFileSync(sourcePath)).toEqual(bytes);
    expect(readFileSync(`${sourcePath}-wal`)).toEqual(wal);
    expect(db.serialize()).toEqual(logical);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    expect(db.pragma("user_version", { simple: true })).toBe(version);
  });

  it.each([13, 14])("preserves additional columns and original values when upgrading valid schema %s", async (version) => {
    const db = legacy(version);
    const value = Buffer.from([0, 255, 17]);
    db.exec("ALTER TABLE ledgers ADD COLUMN user_extra BLOB");
    db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at,user_extra) VALUES (?,?,?,?,?,?)")
      .run("L-kept", "kept", work, "retained", "2026-01-01T00:00:00Z", value);
    const before = db.serialize();
    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(result).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION });
    expect(db.serialize()).toEqual(before);
    expect(db.pragma("user_version", { simple: true })).toBe(version);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.prepare("SELECT id,user_extra FROM ledgers").all()).toEqual([{ id: "L-kept", user_extra: value }]);
      expect(copy.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally { copy.close(); }
  });

  it("validates newly added destination columns before reporting a successful upgrade", async () => {
    const db = legacy(14);
    const before = db.serialize();
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function(this: Db, sql, options) {
      const result = pragma.call(this, sql, options);
      if (sql === `user_version = ${SCHEMA_VERSION}`) this.exec("ALTER TABLE ledger_notes DROP COLUMN text");
      return result;
    });
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow("missing required schema columns in ledger_notes: text");
    expect(existsSync(destinationPath)).toBe(false);
    expect(db.serialize()).toEqual(before);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
  });
});
