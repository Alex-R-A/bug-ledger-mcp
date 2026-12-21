import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSafeDefaultSelection, canonicalDbPath, connectSqlite, defaultDbPath, openDb, SCHEMA_VERSION } from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let home: string, directory: string;
const currentName = `ledger-v${SCHEMA_VERSION}.db`;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ledger-default-selection-")); directory = join(home, ".ledger");
  vi.stubEnv("HOME", home); vi.stubEnv("LEDGER_DB", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
function marker(name: string): string {
  mkdirSync(directory, { recursive: true }); const path = join(directory, name);
  writeFileSync(path, "preserve existing data", { mode: 0o640 }); return path;
}

describe("version-independent default database selection", () => {
  it("refuses new paths inside replaceable output, including symlinked directories", () => {
    const output = resolve("dist");
    symlinkSync(output, join(home, "alias"), "dir");
    for (const root of [output, join(home, "alias")]) {
      expect(() => canonicalDbPath(join(root, "nested", "ledger"))).toThrow("outside this package");
    }
    expect(canonicalDbPath(join(home, "dist", "ledger"))).toBe(join(realpathSync(home), "dist", "ledger"));
  });
  it.each(["ledger.db", `ledger-v${SCHEMA_VERSION}-current-20261220.db`, "work.sqlite", "prior.SQLITE3"])("prevents an implicit one-shot database beside %s", name => {
    mkdirSync(directory);
    const selected = join(directory, name);
    openDb(selected).close();
    expect(() => defaultDbPath()).toThrow("LEDGER_DB explicitly");
    const call = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, ["scripts/mcp-call.mjs", "server_info", "{}"],
      { encoding: "utf8", env, timeout: 15000 });
    expect(call(process.env).status).not.toBe(0);
    expect(existsSync(join(directory, currentName))).toBe(false);
    const explicit = call({ ...process.env, LEDGER_DB: selected });
    expect(explicit.status, explicit.stderr).toBe(0);
    expect(JSON.parse(explicit.stdout).db_path).toBe(realpathSync(selected));
  });
  it.each(["old.sqlite-wal", "other.sqlite3-shm", "prior.Sqlite3-Journal"])("keeps an empty default untouched beside %s", name => {
    const other = marker(name);
    const empty = join(directory, currentName);
    writeFileSync(empty, "");
    expect(() => defaultDbPath()).toThrow("LEDGER_DB explicitly");
    expect(statSync(empty).size).toBe(0);
    expect(readFileSync(other, "utf8")).toBe("preserve existing data");
  });
  it("allows a concurrent initializer's journal but refuses an orphan without its database", () => {
    mkdirSync(directory);
    const main = join(directory, currentName);
    const writer = connectSqlite(main);
    try {
      writer.exec("BEGIN IMMEDIATE; CREATE TABLE fixture (id INTEGER)");
      expect(statSync(main).size).toBe(0);
      expect(existsSync(main + "-journal")).toBe(true);
      expect(defaultDbPath()).toBe(realpathSync(main));
    } finally { writer.close(); }
    rmSync(main);
    writeFileSync(main + "-journal", "preserve");
    expect(() => defaultDbPath()).toThrow("LEDGER_DB explicitly");
    expect(existsSync(main)).toBe(false);
    expect(readFileSync(main + "-journal", "utf8")).toBe("preserve");
  });
  it("allows first initialization without creating a directory", () => {
    expect(assertSafeDefaultSelection()).toEqual({ initialize: true }); expect(existsSync(directory)).toBe(false);
  });
  it("allows the current default alone without opening or changing it", () => {
    const path = marker(currentName);
    expect(assertSafeDefaultSelection()).toEqual({ initialize: true });
    expect(readFileSync(path, "utf8")).toBe("preserve existing data"); expect(statSync(path).mode & 0o777).toBe(0o640);
  });
  it.each(["ledger-v0.db", "ledger-v12.db", "ledger-v13.db", "ledger-v14.db", "ledger-v15.db", `ledger-v${SCHEMA_VERSION + 1}.db`, "ledger-v999.db", "ledger-v015.db"])
    ("requires explicit selection for %s without opening any database", name => {
      const path = marker(name);
      expect(() => assertSafeDefaultSelection()).toThrow("LEDGER_DB explicitly");
      expect(assertSafeDefaultSelection(undefined, true)).toEqual({ initialize: false });
      expect(readFileSync(path, "utf8")).toBe("preserve existing data"); expect(statSync(path).mode & 0o777).toBe(0o640);
      for (const suffix of ["-wal", "-shm"]) expect(existsSync(`${path}${suffix}`)).toBe(false);
      expect(existsSync(join(directory, currentName))).toBe(false);
    });
  it("requires selection even when the current default also exists", () => {
    const current = marker(currentName), other = marker(`ledger-v${SCHEMA_VERSION + 1}.db`);
    expect(() => assertSafeDefaultSelection()).toThrow("LEDGER_DB explicitly");
    for (const path of [current, other]) expect(readFileSync(path, "utf8")).toBe("preserve existing data");
  });
  it("preserves explicit selection of an initialized current database", () => {
    mkdirSync(directory); const selected = join(directory, currentName); openDb(selected).close();
    const other = marker(`ledger-v${SCHEMA_VERSION + 1}.db`);
    const db = openDb(selected, assertSafeDefaultSelection(undefined, true));
    try { expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION); } finally { db.close(); }
    expect(readFileSync(other, "utf8")).toBe("preserve existing data");
  });
  it("does not initialize a missing explicit target when another default exists", () => {
    marker(`ledger-v${SCHEMA_VERSION + 1}.db`); const selected = join(directory, "selected.db");
    expect(() => openDb(selected, assertSafeDefaultSelection(undefined, true))).toThrow("does not exist");
    expect(existsSync(selected)).toBe(false);
  });
  it("ignores explicit copy names, backups and sidecars", () => {
    for (const name of ["ledger-v14-current-20261025.db", "ledger-v16.db.bak", "ledger-v16.db-wal", "ledger-v16.db-shm", "notes.json"]) marker(name);
    expect(assertSafeDefaultSelection()).toEqual({ initialize: true });
  });
  it("refuses dangling versioned defaults without creating their targets", () => {
    mkdirSync(directory); const target = join(home, "missing.db");
    symlinkSync(target, join(directory, `ledger-v${SCHEMA_VERSION + 1}.db`));
    expect(() => assertSafeDefaultSelection()).toThrow("LEDGER_DB explicitly"); expect(existsSync(target)).toBe(false);
  });
  it("fails closed when the Ledger directory cannot be listed", () => {
    writeFileSync(directory, "not a directory"); expect(() => assertSafeDefaultSelection()).toThrow();
    expect(readFileSync(directory, "utf8")).toBe("not a directory");
  });
  it("starts only the explicitly selected existing database when the default directory cannot be listed", () => {
    const selected = join(home, "selected.db"); openDb(selected).close();
    writeFileSync(directory, "not a directory");
    const env = { ...process.env, HOME: home, LEDGER_DB: selected, LEDGER_REQUIRE_EXISTING_DB: "1" };
    const script = resolve("scripts/mcp-call.mjs");
    const success = spawnSync(process.execPath, [script, "server_info"], { env, encoding: "utf8", timeout: 10000 });
    expect(success.error).toBeUndefined(); expect(success.status, success.stderr).toBe(0);
    expect(JSON.parse(success.stdout)).toMatchObject({ schema_version: SCHEMA_VERSION, db_path: realpathSync(selected) });
    const missing = join(home, "missing.db");
    const rejected = spawnSync(process.execPath, [script, "server_info"], { env: { ...env, LEDGER_DB: missing }, encoding: "utf8", timeout: 10000 });
    expect(rejected.error).toBeUndefined(); expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("does not exist"); expect(existsSync(missing)).toBe(false);
    expect(readFileSync(directory, "utf8")).toBe("not a directory");
  }, 25000);
  it("refuses actual startup with an unrecognized versioned default", () => {
    const path = marker(`ledger-v${SCHEMA_VERSION + 1}.db`);
    const result = spawnSync(process.execPath, [resolve("dist/index.js")], {
      env: { ...process.env, HOME: home, LEDGER_DB: undefined }, encoding: "utf8", timeout: 5000,
    });
    expect(result.error).toBeUndefined(); expect(result.status).not.toBe(0); expect(result.stderr).toContain("LEDGER_DB explicitly");
    expect(readFileSync(path, "utf8")).toBe("preserve existing data"); expect(existsSync(join(directory, currentName))).toBe(false);
  });
  it("does not accept an upgrade source without an implemented migration", async () => {
    const source = join(home, "current.db"), destination = join(home, "destination.db"); openDb(source).close();
    const before = readFileSync(source);
    await expect(copyUpgradeDb({ source, destination, writers_paused: true })).rejects.toThrow(`unsupported schema version ${SCHEMA_VERSION}`);
    expect(readFileSync(source)).toEqual(before); expect(existsSync(destination)).toBe(false);
  });
});
