import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { openDb, type Db } from "../src/db.js";
import { createLedger, findLedgers } from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

function expectFixtureIncident(): void {
  const directory = join(work, ".ledger", "logs");
  const files = readdirSync(directory).filter(name => name.endsWith(".jsonl"));
  expect(files.length).toBeGreaterThan(0);
  expect(readFileSync(join(directory, files[0]), "utf8").trim().split("\n").map(line => JSON.parse(line)).length).toBeGreaterThan(0);
}

describe("database hard-link safety", () => {
  it("reclaims an abandoned marker only when the previous name and sidecars are absent", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-stale-marker-"));
    const database = join(work, "new.db"), previous = join(work, "old.db"), home = join(work, "account");
    openDb(database).close();
    const info = statSync(database, { bigint: true }), directory = join(home, ".ledger", "inode-guards");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const marker = join(directory, `${info.dev.toString(16)}-${info.ino.toString(16)}`), hook = join(work, "account.mjs");
    writeFileSync(hook, `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';
      const info=os.userInfo; os.userInfo=(...args)=>({...info(...args),homedir:${JSON.stringify(home)}}); syncBuiltinESMExports();`);
    const run = () => spawnSync(process.execPath, ["--import", hook, "--input-type=module", "-e",
      `import {openDb} from ${JSON.stringify(new URL("../dist/db.js", import.meta.url).href)};
       import {readFileSync} from 'node:fs';
       const db=openDb(process.argv[1],{initialize:false}); process.stdout.write(readFileSync(process.argv[2],'utf8')); db.close();`,
      database, marker], { env: { ...process.env, HOME: work }, encoding: "utf8", timeout: 8000 });
    writeFileSync(marker, previous, { mode: 0o600 });
    writeFileSync(previous + "-wal", "retained");
    const blockedSidecar = run();
    expect(blockedSidecar.status).not.toBe(0);
    expect(blockedSidecar.stderr).toContain("shutdown could not be verified");
    expect(readFileSync(marker, "utf8")).toBe(previous);
    unlinkSync(previous + "-wal");
    symlinkSync(join(work, "missing"), previous);
    expect(run().status).not.toBe(0);
    expect(readFileSync(marker, "utf8")).toBe(previous);
    unlinkSync(previous);
    const reclaimed = run();
    expect(reclaimed.status, reclaimed.stderr).toBe(0);
    expect(reclaimed.stdout).toBe(realpathSync(database));
    expect(existsSync(marker)).toBe(false);
  });
  it("does not change the process umask while synchronizing an identity guard", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-umask-"));
    const database = join(work, "ledger.db"), expected = process.umask(), observed: number[] = [], sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      observed.push(process.umask());
      return sync(fd);
    });
    syncBuiltinESMExports();
    try {
      openDb(database).close();
      openDb(database, { initialize: false }).close();
      const pragma = Database.prototype.pragma;
      vi.spyOn(Database.prototype, "pragma").mockImplementation(function(this: Db, query, options) {
        if (query === "journal_mode = WAL") throw new Error("injected WAL failure");
        return Reflect.apply(pragma, this, [query, options]);
      });
      expect(() => openDb(database, { initialize: false })).toThrow("injected WAL failure");
      expect(observed.length).toBeGreaterThanOrEqual(2);
      expect(observed.every(value => value === expected)).toBe(true);
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
  });
  it("fails before opening a database when its identity marker cannot be synchronized", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-sync-"));
    const database = join(work, "ledger.db"), hook = join(work, "sync-failure.mjs");
    openDb(database).close(); const before = readFileSync(database);
    writeFileSync(hook, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const sync=fs.fsyncSync; fs.fsyncSync=fd=>{if(fs.fstatSync(fd).isFile()) throw new Error('injected marker sync failure'); return sync(fd);}; syncBuiltinESMExports();`);
    const child = spawnSync(process.execPath, ["--import", hook, resolve("dist/index.js")], {
      env: { ...process.env, HOME: work, LEDGER_DB: database, LEDGER_REQUIRE_EXISTING_DB: "1" }, input: "", encoding: "utf8", timeout: 8000,
    });
    expect(child.status).not.toBe(0); expect(child.stderr).toContain("injected marker sync failure");
    expectFixtureIncident();
    expect(readFileSync(database)).toEqual(before); expect(existsSync(database + "-wal")).toBe(false);
    openDb(database, { initialize: false }).close();
  });
  it("fails before opening a database when its identity guard directory is not private", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-permissions-"));
    const database = join(work, "ledger.db"), home = join(work, "account"), guard = join(home, ".ledger", "inode-guards"), hook = join(work, "home.mjs");
    openDb(database).close(); const before = readFileSync(database);
    mkdirSync(guard, { recursive: true }); chmodSync(guard, 0o755);
    writeFileSync(hook, `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';
      const info=os.userInfo; os.userInfo=(...args)=>({...info(...args),homedir:${JSON.stringify(home)}}); syncBuiltinESMExports();`);
    const child = spawnSync(process.execPath, ["--import", hook, resolve("dist/index.js")], {
      env: { ...process.env, HOME: work, LEDGER_DB: database, LEDGER_REQUIRE_EXISTING_DB: "1" }, input: "", encoding: "utf8", timeout: 8000,
    });
    expect(child.status).not.toBe(0); expect(child.stderr).toContain("guard directory must be private");
    expectFixtureIncident();
    expect(readFileSync(database)).toEqual(before); expect(existsSync(database + "-wal")).toBe(false);
  });
  it("removes a clean identity marker when a stdio server exits normally", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-stdio-exit-"));
    const database = join(work, "ledger.db"), alias = join(work, "renamed.db");
    openDb(database).close();
    const start = (path: string) => spawnSync(process.execPath, [resolve("dist/index.js")], {
      env: { ...process.env, LEDGER_DB: path, LEDGER_REQUIRE_EXISTING_DB: "1" },
      input: "", encoding: "utf8", timeout: 8000,
    });
    const original = start(database);
    expect(original.status, original.stderr).toBe(0);
    linkSync(database, alias); unlinkSync(database);
    const renamed = start(alias);
    expect(renamed.status, renamed.stderr).toBe(0);
    linkSync(alias, database); unlinkSync(alias);
    openDb(database, { initialize: false }).close();
  });
  it("refuses a renamed live database and retains the old WAL after its first connection closes", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-live-hardlink-"));
    const database = join(work, "ledger.db"), alias = join(work, "alias.db"), project = join(work, "project");
    mkdirSync(project); openDb(database).close();
    const first = openDb(database, { initialize: false });
    createLedger(first, { project_key: "hardlinks", repo_path: project, name: "saved before move" });
    linkSync(database, alias); unlinkSync(database);
    const tryAlias = () => spawnSync(process.execPath, [resolve("dist/index.js")], {
      env: { ...process.env, HOME: work, LEDGER_DB: alias, LEDGER_REQUIRE_EXISTING_DB: "1" },
      input: "", encoding: "utf8", timeout: 8000,
    });
    const active = tryAlias();
    expect(active.status).not.toBe(0); expect(active.stderr).toContain("already open under a different path");
    expect(existsSync(alias + "-wal")).toBe(false);
    first.close();
    expect(existsSync(database + "-wal")).toBe(true);
    const stopped = tryAlias();
    expect(stopped.status).not.toBe(0); expect(stopped.stderr).toContain("shutdown could not be verified");
    expect(existsSync(alias + "-wal")).toBe(false);
    linkSync(alias, database); unlinkSync(alias);
    const recovered = openDb(database, { initialize: false });
    try { expect(findLedgers(recovered, { project_key: "hardlinks" }).total).toBe(1); }
    finally { recovered.close(); }
  });

  it("retains the identity marker until the last same-process connection closes", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-local-connections-"));
    const database = join(work, "ledger.db"), alias = join(work, "alias.db");
    openDb(database).close();
    const first = openDb(database, { initialize: false });
    const second = openDb(database, { initialize: false });
    second.close();
    linkSync(database, alias); unlinkSync(database);
    const competing = spawnSync(process.execPath, [resolve("dist/index.js")], {
      env: { ...process.env, HOME: work, LEDGER_DB: alias, LEDGER_REQUIRE_EXISTING_DB: "1" },
      input: "", encoding: "utf8", timeout: 8000,
    });
    expect(competing.status).not.toBe(0);
    expect(competing.stderr).toContain("already open under a different path");
    expectFixtureIncident();
    linkSync(alias, database); unlinkSync(alias);
    first.close();
  });

  it("allows independent processes on the same path and recovers a crashed writer on that path", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-processes-"));
    const database = join(work, "ledger.db"), project = join(work, "project");
    mkdirSync(project); openDb(database).close();
    const first = openDb(database, { initialize: false });
    const module = new URL("../dist/db.js", import.meta.url).href, operations = new URL("../dist/ops.js", import.meta.url).href;
    const program = `import {openDb} from ${JSON.stringify(module)}; import {createLedger} from ${JSON.stringify(operations)};
      const db=openDb(process.argv[1],{initialize:false}); createLedger(db,{project_key:'hardlinks',repo_path:process.argv[2],name:process.argv[3]});
      if(process.argv[4]==='crash') process.kill(process.pid,'SIGKILL'); else db.close();`;
    try {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", program, database, project, "second", "close"], {
        env: { ...process.env, HOME: work }, encoding: "utf8", timeout: 8000,
      });
      expect(child.status, child.stderr).toBe(0);
      expect(findLedgers(first, { project_key: "hardlinks" }).total).toBe(1);
    } finally { first.close(); }
    const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", program, database, project, "crashed", "crash"], {
      env: { ...process.env, HOME: work }, encoding: "utf8", timeout: 8000,
    });
    expect(crashed.signal, crashed.stderr).toBe("SIGKILL");
    const recovered = openDb(database, { initialize: false });
    try { expect(findLedgers(recovered, { project_key: "hardlinks" }).total).toBe(2); }
    finally { recovered.close(); }
  });

  it("allows concurrent starts and writes from multiple processes sharing one path", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-multiwriter-"));
    const database = join(work, "ledger.db"), project = join(work, "project");
    mkdirSync(project); openDb(database).close();
    const module = new URL("../dist/db.js", import.meta.url).href, operations = new URL("../dist/ops.js", import.meta.url).href;
    const program = `import {openDb} from ${JSON.stringify(module)}; import {createLedger} from ${JSON.stringify(operations)};
      const db=openDb(process.argv[1],{initialize:false}); createLedger(db,{project_key:'hardlinks',repo_path:process.argv[2],name:process.argv[3]}); db.close();`;
    const children = Array.from({ length: 8 }, (_, index) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", program, database, project, `writer-${index}`], {
        env: { ...process.env, HOME: work }, stdio: ["ignore", "ignore", "pipe"], timeout: 10000, killSignal: "SIGKILL",
      });
      let stderr = ""; child.stderr.on("data", chunk => { stderr += String(chunk); });
      return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
        child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal, stderr }));
      });
    });
    const results = await Promise.all(children);
    expect(results.map(result => result.code), JSON.stringify(results)).toEqual(Array(8).fill(0));
    const db = openDb(database, { initialize: false });
    try { expect(findLedgers(db, { project_key: "hardlinks" }).total).toBe(8); }
    finally { db.close(); }
  }, 15000);

  it("retains the original path after a writer is killed with its database renamed", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-crash-move-"));
    const database = join(work, "ledger.db"), alias = join(work, "alias.db"), project = join(work, "project");
    mkdirSync(project); openDb(database).close();
    const module = new URL("../dist/db.js", import.meta.url).href, operations = new URL("../dist/ops.js", import.meta.url).href;
    const program = `import {openDb} from ${JSON.stringify(module)}; import {createLedger} from ${JSON.stringify(operations)};
      import {linkSync,unlinkSync} from 'node:fs';
      const db=openDb(process.argv[1],{initialize:false}); createLedger(db,{project_key:'hardlinks',repo_path:process.argv[3],name:'crashed'});
      linkSync(process.argv[1],process.argv[2]); unlinkSync(process.argv[1]); process.kill(process.pid,'SIGKILL');`;
    const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", program, database, alias, project], {
      env: { ...process.env, HOME: work }, encoding: "utf8", timeout: 8000,
    });
    expect(crashed.signal, crashed.stderr).toBe("SIGKILL");
    expect(() => openDb(alias, { initialize: false })).toThrowError(expect.objectContaining({ message: expect.stringContaining("shutdown could not be verified") }));
    expect(existsSync(database + "-wal")).toBe(true); expect(existsSync(alias + "-wal")).toBe(false);
    linkSync(alias, database); unlinkSync(alias);
    const recovered = openDb(database, { initialize: false });
    try { expect(findLedgers(recovered, { project_key: "hardlinks" }).total).toBe(1); }
    finally { recovered.close(); }
  });

  it("refuses an upgrade source renamed while another Ledger connection owns it", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-upgrade-source-"));
    const source = join(work, "source.db"), alias = join(work, "alias.db"), destination = join(work, "destination.db");
    const live = openDb(source);
    linkSync(source, alias); unlinkSync(source);
    try {
      await expect(copyUpgradeDb({ source: alias, destination, writers_paused: true })).rejects.toThrow("already open under a different path");
      expect(existsSync(destination)).toBe(false);
    } finally { linkSync(alias, source); unlinkSync(alias); live.close(); }
  });

  it("guards a newly created upgrade destination during the SQLite backup", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-upgrade-destination-"));
    const source = join(work, "source.db"), destination = join(work, "destination.db"), alias = join(work, "alias.db");
    const legacy = new Database(source);
    legacy.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8")); legacy.close();
    const backup = Database.prototype.backup;
    const attempt = vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path, options) {
      expect(existsSync(destination)).toBe(false);
      linkSync(path, alias); unlinkSync(path);
      try { expect(() => openDb(alias, { initialize: false })).toThrow("already open under a different path"); }
      finally { linkSync(alias, path); unlinkSync(alias); }
      return backup.call(this, path, options);
    });
    try {
      expect(await copyUpgradeDb({ source, destination, writers_paused: true })).toMatchObject({ source_version: 13 });
      expect(attempt).toHaveBeenCalledOnce();
      expect(existsSync(destination)).toBe(true);
    } finally { vi.restoreAllMocks(); }
  });
  it("removes a failed upgrade destination's identity marker before deleting the copy", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-guard-upgrade-cleanup-"));
    const source = join(work, "source.db"), destination = join(work, "destination.db");
    const legacy = new Database(source);
    legacy.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8")); legacy.close();
    const userInfo = os.userInfo;
    vi.spyOn(os, "userInfo").mockImplementation((...args) => ({ ...userInfo(...args), homedir: work }));
    syncBuiltinESMExports();
    let marker = "";
    vi.spyOn(Database.prototype, "backup").mockImplementation(async path => {
      const identity = fs.statSync(path, { bigint: true });
      marker = join(work, ".ledger", "inode-guards", `${identity.dev.toString(16)}-${identity.ino.toString(16)}`);
      throw new Error("injected backup failure");
    });
    try {
      await expect(copyUpgradeDb({ source, destination, writers_paused: true })).rejects.toThrow("injected backup failure");
      expect(existsSync(destination)).toBe(false);
      expect(marker).not.toBe("");
      expect(existsSync(marker)).toBe(false);
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
  });
  it("refuses each hard-link name before either server starts, then supports two connections to one name", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-hardlinks-"));
    const database = join(work, "ledger.db"), alias = join(work, "alias.db"), project = join(work, "project");
    mkdirSync(project);
    openDb(database).close(); linkSync(database, alias);
    for (const path of [database, alias]) {
      expect(() => openDb(path, { initialize: false })).toThrow("multiple hard links");
      const child = spawnSync(process.execPath, [resolve("dist/index.js")], {
        env: { ...process.env, HOME: work, LEDGER_DB: path, LEDGER_REQUIRE_EXISTING_DB: "1" },
        input: "", encoding: "utf8", timeout: 8000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).not.toBe(0);
      expect(child.stderr).toContain("multiple hard links");
      expect(existsSync(path + "-wal")).toBe(false);
      expect(existsSync(path + "-shm")).toBe(false);
    }
    unlinkSync(alias);
    const first = openDb(database, { initialize: false }), second = openDb(database, { initialize: false });
    try {
      createLedger(first, { project_key: "hardlinks", repo_path: project, name: "first" });
      createLedger(second, { project_key: "hardlinks", repo_path: project, name: "second" });
      expect(findLedgers(first, { project_key: "hardlinks" }).total).toBe(2);
      expect(findLedgers(second, { project_key: "hardlinks" }).total).toBe(2);
    } finally { second.close(); first.close(); }
    const reopened = openDb(database, { initialize: false });
    try { expect(findLedgers(reopened, { project_key: "hardlinks" }).total).toBe(2); }
    finally { reopened.close(); }
  });

  it("refuses a hard-linked upgrade source before creating a destination", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-hardlink-upgrade-"));
    const database = join(work, "source.db"), alias = join(work, "alias.db"), destination = join(work, "upgraded.db");
    openDb(database).close(); linkSync(database, alias);
    await expect(copyUpgradeDb({ source: database, destination, writers_paused: true })).rejects.toThrow("multiple hard links");
    expect(existsSync(destination)).toBe(false);
  });
});

describe("database descriptor lock safety", () => {
  it("retains SQLite main and shared-memory locks across a second same-process open", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-descriptor-locks-"));
    const database = join(work, "ledger.db"), probeSource = join(work, "probe.c"), probe = join(work, "probe");
    openDb(database).close();
    writeFileSync(probeSource, `
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc != 3) return 2;
  int descriptor = open(argv[1], O_RDWR);
  if (descriptor < 0) return 3;
  struct flock lock = {0};
  lock.l_type = F_WRLCK;
  lock.l_whence = SEEK_SET;
  lock.l_start = (off_t)strtoull(argv[2], NULL, 10);
  lock.l_len = 1;
  if (fcntl(descriptor, F_GETLK, &lock) < 0) return 4;
  puts(lock.l_type == F_UNLCK ? "unlocked" : "locked");
  close(descriptor);
  return 0;
}`);
    const compile = spawnSync(process.env.CC || "cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", probeSource, "-o", probe], {
      encoding: "utf8",
    });
    expect(compile.status, compile.stderr).toBe(0);
    const dbUrl = pathToFileURL(resolve("dist/db.js")).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { openDb } = await import(${JSON.stringify(dbUrl)});
      const first = openDb(${JSON.stringify(database)}, { initialize: false });
      first.exec("BEGIN"); first.prepare("SELECT count(*) FROM ledgers").get();
      const second = openDb(${JSON.stringify(database)}, { initialize: false });
      second.exec("BEGIN"); second.prepare("SELECT count(*) FROM ledgers").get();
      console.log("READY");
      process.stdin.resume();
      process.stdin.on("end", () => {
        second.exec("ROLLBACK"); first.exec("ROLLBACK");
        second.close(); first.close();
      });
    `], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const ready = new Promise<void>((resolveReady, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Timed out waiting for child: ${stderr}`)), 10000);
      child.stdout.on("data", () => {
        if (!stdout.includes("READY\n")) return;
        clearTimeout(timeout); resolveReady();
      });
      child.on("error", reject);
    });
    try {
      await ready;
      for (const [path, offset] of [[database, "1073741826"], [database + "-shm", "128"]]) {
        const result = spawnSync(probe, [path, offset], { encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("locked");
      }
    } finally {
      child.stdin.end();
      const result = await new Promise<number | null>(resolveClose => child.on("close", resolveClose));
      expect(result, stderr).toBe(0);
    }
  }, 30000);

  it("keeps a peer's acknowledged WAL write durable after an earlier process closes", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-sidecar-lifecycle-"));
    const database = join(work, "ledger.db"), project = join(work, "project");
    mkdirSync(project);
    const first = openDb(database);
    createLedger(first, { project_key: "lifecycle_seed", repo_path: project, name: "first-write" });
    const dbUrl = pathToFileURL(resolve("dist/db.js")).href;
    const opsUrl = pathToFileURL(resolve("dist/ops.js")).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { openDb } = await import(${JSON.stringify(dbUrl)});
      const { createLedger } = await import(${JSON.stringify(opsUrl)});
      const db = openDb(${JSON.stringify(database)}, { initialize: false });
      console.log("READY");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", value => {
        if (!value.includes("WRITE")) return;
        createLedger(db, { project_key: "lifecycle", repo_path: ${JSON.stringify(project)}, name: "peer-write" });
        console.log("WRITTEN");
      });
      process.stdin.on("end", () => db.close());
    `], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout });
    const closed = once(child, "close");
    try {
      expect((await once(lines, "line"))[0], stderr).toBe("READY");
      first.close();
      const written = once(lines, "line");
      child.stdin.write("WRITE\n");
      expect((await written)[0], stderr).toBe("WRITTEN");
      child.kill("SIGKILL");
      const [code, signal] = await closed;
      expect(code, stderr).toBeNull();
      expect(signal, stderr).toBe("SIGKILL");
    } finally {
      lines.close();
      if (first.open) first.close();
      if (child.exitCode === null) child.kill();
    }
    const verified = openDb(database, { initialize: false });
    try {
      expect(verified.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(verified.prepare("SELECT count(*) AS count FROM ledgers WHERE project_key='lifecycle'").get())
        .toEqual({ count: 1 });
    } finally { verified.close(); }
  }, 30000);

  it("preserves every successful row across repeated concurrent startups", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-concurrent-startups-"));
    const database = join(work, "ledger.db"), project = join(work, "project");
    mkdirSync(project); openDb(database).close();
    const dbUrl = pathToFileURL(resolve("dist/db.js")).href;
    const opsUrl = pathToFileURL(resolve("dist/ops.js")).href;
    const writers = 8, rounds = 8;
    for (let round = 0; round < rounds; round++) {
      const children = Array.from({ length: writers }, (_, writer) => {
        const name = `round-${round}-writer-${writer}`;
        return spawn(process.execPath, ["--input-type=module", "-e", `
          const { openDb } = await import(${JSON.stringify(dbUrl)});
          const { createLedger } = await import(${JSON.stringify(opsUrl)});
          const db = openDb(${JSON.stringify(database)}, { initialize: false });
          createLedger(db, { project_key: "descriptor-locks", repo_path: ${JSON.stringify(project)}, name: ${JSON.stringify(name)} });
          db.close();
        `], { stdio: ["ignore", "ignore", "pipe"] });
      });
      const results = await Promise.all(children.map(child => new Promise<{ code: number | null; stderr: string }>((resolveClose, reject) => {
        let stderr = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr += chunk; });
        child.on("error", reject); child.on("close", code => resolveClose({ code, stderr }));
      })));
      for (const result of results) expect(result.code, result.stderr).toBe(0);
    }
    const verified = openDb(database, { initialize: false });
    try {
      expect(verified.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(verified.prepare("SELECT count(*) AS count FROM ledgers WHERE project_key='descriptor_locks'").get())
        .toEqual({ count: writers * rounds });
    } finally { verified.close(); }
  }, 60000);
});
