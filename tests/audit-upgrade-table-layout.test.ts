import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDITIONS_13_TO_14, SCHEMA_VERSION } from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string;
beforeEach(() => { work = mkdtempSync(join(tmpdir(), "ledger-upgrade-layout-")); });
afterEach(() => { rmSync(work, { recursive: true, force: true }); });

describe("copy-upgrade table storage metadata", () => {
  it.each([13, 14])("preserves ordinary misleading DDL and genuine WITHOUT ROWID tables from schema %i", async version => {
    const sourcePath = join(work, "source.db"), destinationPath = join(work, "upgraded.db");
    const source = new Database(sourcePath);
    try {
      source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      if (version === 14) { source.exec(ADDITIONS_13_TO_14); source.pragma("user_version = 14"); }
      source.exec(`
        CREATE TABLE ordinary_literal (value TEXT DEFAULT 'WITHOUT ROWID');
        CREATE TABLE ordinary_comment (value TEXT /* WITHOUT ROWID */);
        CREATE TABLE ordinary_identifier ("WITHOUT ROWID" TEXT);
        CREATE TABLE ordinary_primary_key (key TEXT PRIMARY KEY, value TEXT DEFAULT 'WITHOUT ROWID');
        CREATE TABLE actual_without_rowid (
          left_key TEXT, right_key INTEGER, value BLOB, PRIMARY KEY(left_key, right_key)
        ) WITHOUT ROWID;
        INSERT INTO ordinary_literal(rowid) VALUES (41);
        INSERT INTO ordinary_comment(rowid,value) VALUES (42,'comment remains ordinary');
        INSERT INTO ordinary_identifier(rowid,"WITHOUT ROWID") VALUES (43,'identifier remains ordinary');
        INSERT INTO ordinary_primary_key(rowid,key) VALUES (44,'preserved-key');
      `);
      source.prepare("INSERT INTO actual_without_rowid VALUES (?,?,?)").run("kept", 2, Buffer.from([0, 255, 7]));
    } finally { source.close(); }
    const originalBytes = readFileSync(sourcePath), originalMode = statSync(sourcePath).mode;

    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });

    expect(result).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION });
    expect(readFileSync(sourcePath)).toEqual(originalBytes);
    expect(statSync(sourcePath).mode).toBe(originalMode);
    const copy = new Database(destinationPath, { readonly: true, fileMustExist: true });
    try {
      expect(copy.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(copy.prepare("SELECT rowid,value FROM ordinary_literal").all()).toEqual([{ rowid: 41, value: "WITHOUT ROWID" }]);
      expect(copy.prepare("SELECT rowid,value FROM ordinary_comment").all()).toEqual([{ rowid: 42, value: "comment remains ordinary" }]);
      expect(copy.prepare('SELECT rowid,"WITHOUT ROWID" AS value FROM ordinary_identifier').all()).toEqual([{ rowid: 43, value: "identifier remains ordinary" }]);
      expect(copy.prepare("SELECT rowid,key,value FROM ordinary_primary_key").all()).toEqual([{ rowid: 44, key: "preserved-key", value: "WITHOUT ROWID" }]);
      expect(copy.prepare("SELECT * FROM actual_without_rowid").all()).toEqual([{ left_key: "kept", right_key: 2, value: Buffer.from([0, 255, 7]) }]);
      expect(() => copy.prepare("SELECT rowid FROM actual_without_rowid")).toThrow(/no such column/i);
    } finally { copy.close(); }
  });
});
