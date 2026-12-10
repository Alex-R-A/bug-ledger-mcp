import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb } from "../src/db.js";
import { createLedger, createList } from "../src/ops.js";
import { sqliteLockKind } from "../src/util.js";

const require = createRequire(import.meta.url);
let work: string, client: Client | undefined;
const connections: Database.Database[] = [];
beforeEach(() => { work = mkdtempSync(join(tmpdir(), "ledger-sqlite-lock-recovery-")); });
afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined; vi.restoreAllMocks();
    for (const connection of connections.splice(0)) if (connection.open) connection.close();
    rmSync(work, { recursive: true, force: true });
  }
});

describe("SQLite lock-code recovery", () => {
  it.each([
    ["SQLITE_BUSY", "busy"], ["SQLITE_BUSY_RECOVERY", "busy"], ["SQLITE_BUSY_TIMEOUT", "busy"],
    ["SQLITE_BUSY_FUTURE", "busy"], ["SQLITE_BUSY_SNAPSHOT", "snapshot"],
    ["SQLITE_LOCKED", "locked"], ["SQLITE_LOCKED_SHAREDCACHE", "locked"], ["SQLITE_LOCKED_VTAB", "locked"],
    ["SQLITE_BUSYNESS", undefined], ["SQLITE_LOCKEDNESS", undefined], ["SQLITE_IOERR", undefined],
    ["SQLITE_ERROR", undefined], [undefined, undefined], [null, undefined], [42, undefined],
  ])("classifies %s without accepting prefix lookalikes", (code, kind) => {
    expect(sqliteLockKind(code)).toBe(kind);
  });

  it("requires a new transaction after a native stale-snapshot error", () => {
    const path = join(work, "snapshot.db"), reader = new Database(path);
    connections.push(reader);
    reader.pragma("journal_mode = WAL"); reader.pragma("busy_timeout = 0");
    reader.exec("CREATE TABLE fixture (value INTEGER); INSERT INTO fixture VALUES (1)");
    const writer = new Database(path); connections.push(writer); writer.pragma("busy_timeout = 0");
    reader.exec("BEGIN");
    expect(reader.prepare("SELECT value FROM fixture").get()).toEqual({ value: 1 });
    writer.prepare("UPDATE fixture SET value=2").run();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => reader.prepare("UPDATE fixture SET value=3").run())
        .toThrowError(expect.objectContaining({ code: "SQLITE_BUSY_SNAPSHOT" }));
      expect(reader.inTransaction).toBe(true);
    }
    reader.exec("ROLLBACK");
    expect(reader.prepare("SELECT value FROM fixture").get()).toEqual({ value: 2 });
    reader.transaction(() => reader.prepare("UPDATE fixture SET value=3").run()).immediate();
    expect(reader.prepare("SELECT value FROM fixture").get()).toEqual({ value: 3 });
  });

  it("returns exact recovery codes after rolling back a public mutation", async () => {
    const project = join(work, "project"); mkdirSync(project);
    const path = join(work, "ledger.db"), db = openDb(path); connections.push(db);
    const ledgerId = createLedger(db, { project_key: "lock-recovery", repo_path: project, name: "fixture" }).ledger_id;
    const listId = createList(db, { ledger_id: ledgerId, name: "fixture", actor_id: "fixture" }).list_id;
    const marker = join(work, "injected-code"), preload = join(work, "inject-lock.mjs");
    // Throw inside the real add-item transaction, after its item/revision writes
    // and before its history insert. Only this disposable child receives the hook.
    writeFileSync(preload, `import {createRequire} from "node:module";
import {existsSync,readFileSync,rmSync} from "node:fs";
const require=createRequire(import.meta.url), Database=require(${JSON.stringify(require.resolve("better-sqlite3"))});
const original=Database.prototype.prepare, marker=${JSON.stringify(marker)};
Database.prototype.prepare=function(sql) {
  if (sql.startsWith("INSERT INTO work_events") && existsSync(marker)) {
    const code=readFileSync(marker,"utf8"); rmSync(marker);
    throw new Database.SqliteError("controlled lock",code);
  }
  return Reflect.apply(original,this,[sql]);
};
`);
    client = new Client({ name: "lock-recovery-contract", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: ["--import", preload, resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: path },
    });
    transport.stderr?.on("data", () => {});
    await client.connect(transport); await client.listTools();
    const state = () => ["lists", "list_items", "work_events"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    for (const [code, retry] of [
      ["SQLITE_BUSY", "after_delay"], ["SQLITE_BUSY_RECOVERY", "after_delay"], ["SQLITE_BUSY_TIMEOUT", "after_delay"],
      ["SQLITE_BUSY_SNAPSHOT", "after_refresh"], ["SQLITE_LOCKED", "manual_decision"],
      ["SQLITE_LOCKED_SHAREDCACHE", "manual_decision"], ["SQLITE_LOCKED_VTAB", "manual_decision"], ["SQLITE_IOERR", "never"],
    ]) {
      const before = state(), version = db.pragma("data_version", { simple: true });
      writeFileSync(marker, code);
      const result = await client.callTool({ name: "add_list_item", arguments: { list_id: listId, content: "must roll back", actor_id: "fixture" } });
      expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined(); expect(result.content).toHaveLength(1);
      if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
      const payload = JSON.parse(result.content[0].text);
      expect(payload).toMatchObject({ code, retry });
      if (code === "SQLITE_BUSY_SNAPSHOT") expect(payload.error).toContain("Discard the old transaction");
      if (sqliteLockKind(code) === "locked") expect(payload.error).toContain("release the blocking resource");
      expect(state()).toEqual(before); expect(db.pragma("data_version", { simple: true })).toBe(version);
    }
    const success = await client.callTool({ name: "add_list_item", arguments: { list_id: listId, content: "new complete call", actor_id: "fixture" } });
    expect(success.isError).not.toBe(true); expect(success.structuredContent).toHaveProperty("item_id");
    expect(db.prepare("SELECT content FROM list_items").all()).toEqual([{ content: "new complete call" }]);
  });
});

describe("bounded WAL setup recovery", () => {
  function inject(code: string, failures: number) {
    const original = Database.prototype.pragma;
    let calls = 0;
    const observedConnections = new Set<Database.Database>();
    const sleep = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, query: string, options?: { simple?: boolean }) {
      if (query === "journal_mode = WAL") {
        calls++; observedConnections.add(this);
        // Keep a broken retry budget from turning this regression into a hang.
        if (calls > 80) throw new Database.SqliteError("retry budget exceeded", "SQLITE_IOERR");
        if (calls <= failures) throw new Database.SqliteError("controlled WAL lock", code);
      }
      return Reflect.apply(original, this, [query, options]);
    });
    return { calls: () => calls, connection: () => observedConnections.values().next().value, sleep };
  }

  it.each(["SQLITE_BUSY", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_TIMEOUT"])("retries transient %s", code => {
    const probe = inject(code, 2), db = openDb(join(work, "wal.db")); connections.push(db);
    expect(probe.calls()).toBe(3); expect(probe.sleep).toHaveBeenCalledTimes(2);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  });

  it.each(["SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "SQLITE_LOCKED_SHAREDCACHE", "SQLITE_LOCKED_VTAB", "SQLITE_BUSYNESS", "SQLITE_IOERR"])("does not wait on %s and closes the failed connection", code => {
    const probe = inject(code, 1);
    expect(() => openDb(join(work, "wal.db"))).toThrowError(expect.objectContaining({ code }));
    expect(probe.calls()).toBe(1); expect(probe.sleep).not.toHaveBeenCalled(); expect(probe.connection()?.open).toBe(false);
  });

  it("keeps the existing retry budget and closes the exhausted connection", () => {
    const probe = inject("SQLITE_BUSY_RECOVERY", Number.POSITIVE_INFINITY);
    expect(() => openDb(join(work, "wal.db"))).toThrowError(expect.objectContaining({ code: "SQLITE_BUSY_RECOVERY" }));
    expect(probe.calls()).toBe(80); expect(probe.sleep).toHaveBeenCalledTimes(79); expect(probe.connection()?.open).toBe(false);
  });
});
