import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs, {
  chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import Database from "better-sqlite3";
import {
  APPLICATION_ID, canonicalDbPath, defaultDbPath, openDb, SCHEMA_VERSION, type Db,
} from "../src/db.js";
import { addBug, appendBugNote, closeBug, closeLedger, createLedger, editBug, getBug, listBugs, createList, listItems } from "../src/ops.js";

let db: Db;
let work: string;
let project: string;
let dbPath: string;

const BUG_FIELDS = {
  title: "t", code_path: "c", invariant: "inv", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "fix",
  severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "finder",
};

function makeLedger(): string {
  return createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }).ledger_id as string;
}

function addStdBug(ledgerId: string) {
  return addBug(db, { ledger_id: ledgerId, location: { path: "src/app.ts", start_line: 1, end_line: 2 }, ...BUG_FIELDS });
}

function databaseSnapshot(path: string) {
  const bytes = readFileSync(path);
  const mode = statSync(path).mode & 0o777;
  const check = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return {
      bytes,
      mode,
      journalMode: check.pragma("journal_mode", { simple: true }),
      applicationId: check.pragma("application_id", { simple: true }),
      userVersion: check.pragma("user_version", { simple: true }),
      objects: check.prepare(
        "SELECT type, name, sql FROM sqlite_schema WHERE substr(name, 1, 7) != 'sqlite_' ORDER BY type, name",
      ).all(),
    };
  } finally {
    check.close();
  }
}

function expectRejectedUnchanged(path: string, message: string | RegExp): void {
  const before = databaseSnapshot(path);
  const expected = typeof message === "string"
    ? message.replaceAll(`"${path}"`, `"${canonicalDbPath(path)}"`)
    : message;
  expect(() => {
    const unexpected = openDb(path);
    unexpected.close();
  }).toThrow(expected);
  expect(databaseSnapshot(path)).toEqual(before);
}

function withCanonicalPath(path: string, message: string): string {
  return message.replaceAll(`"${path}"`, `"${canonicalDbPath(path)}"`);
}

// Spawn a child process that takes BEGIN IMMEDIATE on the test DB and holds it
// for holdMs before committing. Returns the child; resolves the returned
// promise once the child signals (via stdout) that it holds the lock.
function holdLockInChild(holdMs: number): { proc: ReturnType<typeof spawn>; held: Promise<void> } {
  const code = `
    const Database = require(${JSON.stringify(join(process.cwd(), "node_modules", "better-sqlite3"))});
    const db = new Database(${JSON.stringify(dbPath)});
    db.pragma("busy_timeout = 5000");
    db.prepare("BEGIN IMMEDIATE").run();
    db.prepare("UPDATE ledgers SET name = name").run();
    process.stdout.write("HELD\\n");
    setTimeout(() => {
      db.prepare("COMMIT").run();
      db.close();
    }, ${holdMs});
  `;
  const proc = spawn("node", ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  const held = new Promise<void>((resolveHeld, reject) => {
    const timer = setTimeout(() => reject(new Error("child never took the lock")), 5000);
    const finish = (action: () => void) => {
      clearTimeout(timer);
      action();
    };
    proc.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes("HELD")) finish(() => resolveHeld());
    });
    proc.on("error", (error) => finish(() => reject(error)));
    proc.on("exit", () => clearTimeout(timer));
  });
  return { proc, held };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-conc-"));
  project = join(work, "proj");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
  dbPath = join(work, "test.db");
  db = openDb(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("configuration regressions", () => {
  it("initializes the current schema identity before enabling WAL and foreign keys", () => {
    expect(db.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
  });

  it("rejects blank and relative database paths", () => {
    expect(() => openDb("")).toThrowError(expect.objectContaining({ message: "Ledger database path must not be blank." }));
    expect(() => openDb("   ")).toThrowError(expect.objectContaining({ message: "Ledger database path must not be blank." }));
    expect(() => openDb("relative.db")).toThrowError(expect.objectContaining({
      message: 'Ledger database path must be absolute; received "relative.db".',
    }));

    const original = process.env.LEDGER_DB;
    try {
      process.env.LEDGER_DB = "";
      expect(() => defaultDbPath()).toThrowError(expect.objectContaining({ message: "Ledger database path must not be blank." }));
      process.env.LEDGER_DB = "relative.db";
      expect(() => defaultDbPath()).toThrowError(expect.objectContaining({
        message: 'Ledger database path must be absolute; received "relative.db".',
      }));
      process.env.LEDGER_DB = " \t ";
      expect(() => defaultDbPath()).toThrowError(expect.objectContaining({ message: "Ledger database path must not be blank." }));
    } finally {
      if (original === undefined) delete process.env.LEDGER_DB;
      else process.env.LEDGER_DB = original;
    }
  });

  it.each([" ", "\t", "\n", "\u00a0"])("rejects a database path ending in %j before the driver can trim it", suffix => {
    const target = join(work, "unopened.db");
    expect(() => {
      const unexpected = openDb(`${target}${suffix}`);
      unexpected.close();
    }).toThrow("whitespace");
    expect(existsSync(target)).toBe(false);
    expect(existsSync(`${target}${suffix}`)).toBe(false);
  });

  it("rejects a symlink whose resolved database filename ends in whitespace", () => {
    const target = join(work, "unopened.db");
    const actual = `${target} `;
    const alias = join(work, "selected.db");
    writeFileSync(actual, "");
    symlinkSync(actual, alias);
    expect(() => canonicalDbPath(alias)).toThrow("whitespace");
    expect(() => {
      const unexpected = openDb(alias);
      unexpected.close();
    }).toThrow("whitespace");
    expect(readFileSync(actual)).toHaveLength(0);
    expect(existsSync(target)).toBe(false);
  });

  it("canonicalizes symlink aliases before opening and reporting a path", () => {
    const realDirectory = join(work, "real-db-dir");
    const aliasDirectory = join(work, "db-alias");
    mkdirSync(realDirectory);
    symlinkSync(realDirectory, aliasDirectory);
    const selected = join(aliasDirectory, "new.db");
    const canonical = join(realpathSync(realDirectory), "new.db");

    expect(canonicalDbPath(selected)).toBe(canonical);
    const original = process.env.LEDGER_DB;
    try {
      process.env.LEDGER_DB = selected;
      expect(defaultDbPath()).toBe(canonical);
    } finally {
      if (original === undefined) delete process.env.LEDGER_DB;
      else process.env.LEDGER_DB = original;
    }

    const aliasConnection = openDb(selected);
    aliasConnection.close();
    expect(realpathSync(selected)).toBe(canonical);
  });

  it("rethrows unexpected filesystem errors from canonical path resolution", () => {
    const target = join(work, "permission-test.db");
    const originalLstatSync = fs.lstatSync;
    try {
      fs.lstatSync = (() => {
        const error = new Error("permission denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }) as typeof fs.lstatSync;
      syncBuiltinESMExports();

      expect(() => canonicalDbPath(target)).toThrowError(expect.objectContaining({
        code: "EACCES",
        message: expect.stringContaining("permission denied"),
      }));
    } finally {
      fs.lstatSync = originalLstatSync;
      syncBuiltinESMExports();
    }
  });

  it("uses the default home path when LEDGER_DB is not set", () => {
    const original = process.env.LEDGER_DB;
    try {
      delete process.env.LEDGER_DB;
      expect(defaultDbPath()).toBe(
        canonicalDbPath(join(homedir(), ".ledger", `ledger-v${SCHEMA_VERSION}.db`)),
      );
    } finally {
      if (original === undefined) delete process.env.LEDGER_DB;
      else process.env.LEDGER_DB = original;
    }
  });

  it("reports an irrecoverable root-resolution failure for a path with no reachable ancestor", () => {
    const originalExistsSync = fs.existsSync;
    const originalLstatSync = fs.lstatSync;
    try {
      fs.existsSync = (() => false) as typeof fs.existsSync;
      fs.lstatSync = (() => {
        const error = new Error("cannot stat path") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }) as typeof fs.lstatSync;
      syncBuiltinESMExports();
      expect(() => canonicalDbPath(join(work, "impossible", "ledger.db")))
        .toThrowError(expect.objectContaining({
          message: `Ledger database path cannot be resolved: "${join(work, "impossible", "ledger.db")}".`,
        }));
    } finally {
      fs.existsSync = originalExistsSync;
      fs.lstatSync = originalLstatSync;
      syncBuiltinESMExports();
    }
  });

  it("rejects dangling symlinks during canonical database path resolution", () => {
    const dangling = join(work, "dangling-db-link");
    symlinkSync("/does-not-exist", dangling);

    try {
      canonicalDbPath(dangling);
      expect.unreachable("dangling symlink path should fail canonicalization");
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
  });

  it("canonicalizes a symlinked parent while allowing missing path components", () => {
    const realDirectory = join(work, "real-db-dir-2");
    const aliasDirectory = join(work, "db-alias-2");
    mkdirSync(realDirectory);
    symlinkSync(realDirectory, aliasDirectory);
    const selected = join(aliasDirectory, "nested", "new.db");
    const canonical = join(realpathSync(realDirectory), "nested", "new.db");

    expect(canonicalDbPath(selected)).toBe(canonical);

    const aliasConnection = openDb(selected);
    aliasConnection.close();
    expect(realpathSync(selected)).toBe(canonical);
  });

  it("follows parent traversal after a symlink for existing and new databases", () => {
    const parent = realpathSync.native(work);
    const lexical = join(parent, "lexical"), physical = join(parent, "physical");
    mkdirSync(lexical); mkdirSync(join(physical, "child"), { recursive: true });
    symlinkSync(join(physical, "child"), join(lexical, "alias"));
    const existing = join(physical, "chosen.db");
    openDb(join(lexical, "chosen.db")).close();
    const chosen = openDb(existing);
    const id = createLedger(chosen, { project_key: "fixture", repo_path: project, name: "Physical target" }).ledger_id;
    chosen.close();

    const opened = openDb(`${lexical}/alias/../chosen.db`);
    try { expect(opened.prepare("SELECT id FROM ledgers").pluck().all()).toEqual([id]); }
    finally { opened.close(); }
    openDb(`${lexical}/alias/../new.db`).close();
    expect(existsSync(join(physical, "new.db"))).toBe(true);
    expect(existsSync(join(lexical, "new.db"))).toBe(false);
    expect(() => canonicalDbPath(`${lexical}/absent/../must-not-open.db`)).toThrow("unresolved directory");
  });

  it("rejects uppercase legacy defaults before initializing through the new implicit path", () => {
    const directory = join(work, ".ledger"); mkdirSync(directory);
    const legacy = join(directory, "LEDGER-V13.DB"); writeFileSync(legacy, "preserve legacy");
    const dbUrl = pathToFileURL(join(process.cwd(), "dist", "db.js")).href;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { assertSafeDefaultSelection, openDb } = await import(${JSON.stringify(dbUrl)});
      const options = assertSafeDefaultSelection(undefined, false);
      openDb(process.argv[1], options).close();
    `, join(directory, `ledger-v${SCHEMA_VERSION}.db`)], { env: { ...process.env, HOME: work }, encoding: "utf8", timeout: 3000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Another versioned Ledger default database path exists");
    expect(readFileSync(legacy, "utf8")).toBe("preserve legacy");
    expect(existsSync(join(directory, `ledger-v${SCHEMA_VERSION}.db`))).toBe(false);
  });

  it("rejects a real database at a case-insensitive sidecar name", () => {
    const main = join(work, "parent.db"), reserved = `${main}-WAL`;
    const original = readFileSync(dbPath);
    writeFileSync(reserved, original);
    expect(() => openDb(reserved).close()).toThrow("SQLite sidecar filename");
    expect(readFileSync(reserved)).toEqual(original);
    expect(existsSync(main)).toBe(false);
  });

  it.each([false, true])("preserves a committed WAL when the main database is missing or empty (%s)", emptyMain => {
    const ledger = makeLedger();
    const wal = readFileSync(`${dbPath}-wal`);
    expect(wal.length).toBeGreaterThan(32);
    const target = join(work, "orphan.db");
    if (emptyMain) writeFileSync(target, "");
    writeFileSync(`${target}-wal`, wal);
    expect(() => openDb(target).close()).toThrow("has a SQLite sidecar");
    expect(readFileSync(`${target}-wal`)).toEqual(wal);
    expect(existsSync(target)).toBe(emptyMain);
    if (emptyMain) expect(statSync(target).size).toBe(0);
    const intact = openDb(dbPath);
    try { expect(intact.prepare("SELECT id FROM ledgers").pluck().all()).toEqual([ledger]); }
    finally { intact.close(); }
  });

  it("rejects a named pipe without blocking on the database header", () => {
    const pipe = join(work, "database.pipe");
    expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
    const dbUrl = pathToFileURL(join(process.cwd(), "dist", "db.js")).href;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { openDb } = await import(${JSON.stringify(dbUrl)});
      openDb(process.argv[1]).close();
    `, pipe], { encoding: "utf8", timeout: 2500 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("must be a regular file");
    expect(statSync(pipe).isFIFO()).toBe(true);
  });

  it("falls back through a file ancestor path component (ENOTDIR) and still canonicalizes", () => {
    const file = join(work, "regular-file.db");
    writeFileSync(file, "file");
    const selected = join(file, "nested", "ledger.db");
    const canonical = join(realpathSync(file), "nested", "ledger.db");

    expect(canonicalDbPath(selected)).toBe(canonical);
  });

  it("foreign keys reject orphan locations", () => {
    expect(() =>
      db.prepare("INSERT INTO bug_locations (ledger_id, bug_seq, idx, path, start_line, end_line, excerpt) VALUES ('L-x', 1, 0, 'p', 1, 1, '')").run(),
    ).toThrowError(expect.objectContaining({ message: "FOREIGN KEY constraint failed" }));
  });

  it("database triggers reject bug ids outside JavaScript's safe-integer range", () => {
    const l = makeLedger();
    expect(() => db.prepare(`
      INSERT INTO bugs (
        ledger_id, seq, title, code_path, invariant, failure, evidence, reproduction,
        smallest_safe_fix, severity, confidence, categories, reporter_actor, created_at
      ) VALUES (?, ?, 't', 'c', 'inv', 'f', 'e', '{}', 'fix', 'low', 'high', '["logic_bug"]', 'f', ?)
    `).run(l, 9007199254740993n, new Date().toISOString()))
      .toThrowError(expect.objectContaining({
        message: "bug seq is outside the JavaScript safe-integer range",
      }));
  });

  it("schema init is idempotent across sequential opens and creates the read-path indexes", () => {
    const again = openDb(dbPath);
    expect(again.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(again.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
    expect(again.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name IN ('idx_notes_bug', 'idx_edit_log_bug')",
    ).get()).toEqual({ count: 2 });
    expect(again.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name IN ('idx_lists_root_name','idx_lists_discovery','idx_list_items_order','idx_work_events_list','idx_work_events_related_list','idx_work_events_subject')",
    ).get()).toEqual({ count: 6 });
    again.close();
  });

  it.each([9, SCHEMA_VERSION + 1])("rejects schema version %s without mutating the file", (version) => {
    const path = join(work, `version-${version}.db`);
    const candidate = new Database(path);
    candidate.exec("CREATE TABLE sentinel (value TEXT)");
    candidate.pragma(`user_version = ${version}`);
    candidate.close();
    chmodSync(path, 0o640);

    expectRejectedUnchanged(
      path,
      `Database at "${path}" has unsupported schema version ${version}. This check requires ${SCHEMA_VERSION}. Check LEDGER_DB`,
    );
  });

  it.each([[13, "older schema"], [19, "older schema"], [SCHEMA_VERSION + 1, "newer schema"]] as const)(
    "explains the direction of schema mismatch %s without changing the file", (version, direction) => {
      const path = join(work, `identified-${version}.db`);
      openDb(path).close();
      const candidate = new Database(path);
      candidate.pragma(`user_version = ${version}`);
      candidate.close();
      expectRejectedUnchanged(path, new RegExp(`unsupported schema version ${version}.*${direction}`));
      if (version < SCHEMA_VERSION) expectRejectedUnchanged(path, /back up.*\.backup.*new file.*source checkout.*upgrade-db/);
      else expectRejectedUnchanged(path, /release that supports this newer schema/);
    },
  );

  it.each(["foreign_data", "sqliteXorders"])("rejects a foreign version-zero database containing %s without mutation", table => {
    const path = join(work, `${table}.db`);
    const foreign = new Database(path);
    foreign.exec(`CREATE TABLE ${table} (value TEXT); INSERT INTO ${table} VALUES ('existing row')`);
    foreign.close();
    chmodSync(path, 0o640);

    expectRejectedUnchanged(path, withCanonicalPath(path, `Database at "${path}" is not empty and has no Ledger identity.`));
  });

  it("rejects a non-SQLite file without mutating it", () => {
    const path = join(work, "not-sqlite.db");
    writeFileSync(path, "not-a-sqlite-database");
    const before = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(() => openDb(path)).toThrow(withCanonicalPath(path, `Database at "${path}" is not a valid SQLite database.`));
    const after = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(after).toEqual(before);
  });

  it("rejects short non-SQLite files without mutating them", () => {
    const path = join(work, "short.db");
    writeFileSync(path, Buffer.from([0x53, 0x51]));
    const before = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(() => openDb(path)).toThrow(withCanonicalPath(path, `Database at "${path}" is not a valid SQLite database.`));
    const after = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(after).toEqual(before);
  });

  it("does not initialize when initialize is disabled and path is an empty file", () => {
    const path = join(work, "empty-disabled-init.db");
    writeFileSync(path, "");
    const before = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(() => openDb(path, { initialize: false }))
      .toThrow(withCanonicalPath(path, `Database at "${path}" is empty and is not an initialized Ledger database.`));
    const after = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(after).toEqual(before);
  });

  it("rejects non-ledger SQLite files with no user objects when initialization is disabled", () => {
    const path = join(work, "header-empty-disabled-init.db");
    const candidate = new Database(path);
    candidate.close();
    const before = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(() => openDb(path, { initialize: false }))
      .toThrow(withCanonicalPath(path, `Database at "${path}" is empty and is not an initialized Ledger database.`));
    const after = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(after).toEqual(before);
  });

  it("rejects a structurally empty SQLite file with a SQLite header when initialization is disabled", () => {
    const path = join(work, "transient-schema-disabled-init.db");
    const candidate = new Database(path);
    candidate.prepare("CREATE TABLE t(x INTEGER)").run();
    candidate.prepare("DROP TABLE t").run();
    const before = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    candidate.close();

    expect(() => openDb(path, { initialize: false }))
      .toThrow(withCanonicalPath(path, `Database at "${path}" is empty and is not an initialized Ledger database.`));
    const after = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(after).toEqual(before);
  });

  it("rejects a valid empty SQLite file lacking Ledger identity when initialization is disabled", () => {
    const path = join(work, "sqlite-empty-disabled-init.db");
    const candidate = new Database(path);
    candidate.exec("CREATE TABLE other(value TEXT)");
    candidate.close();
    const before = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(() => openDb(path, { initialize: false }))
      .toThrow(withCanonicalPath(path, `Database at "${path}" is not empty and has no Ledger identity.`));
    const after = { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    expect(after).toEqual(before);
  });

  it("rejects missing paths when initialization is disabled", () => {
    const path = join(work, "missing-disabled-init.db");
    expect(fs.existsSync(path)).toBe(false);
    expect(() => openDb(path, { initialize: false })).toThrow(withCanonicalPath(path, `Ledger database does not exist at "${path}".`));
  });

  it("initializes a pre-existing empty file when initialization is enabled", () => {
    const path = join(work, "empty-enabled-init.db");
    writeFileSync(path, "");
    const dbInstance = openDb(path);
    try {
      expect(dbInstance.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
      expect(dbInstance.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      dbInstance.close();
    }
  });

  it("rejects a database that mutates to legacy version between header probe and schema inspection", () => {
    const path = join(work, "legacy-after-header-check.db");
    const initialized = openDb(path);
    initialized.close();

    const tampered = new Database(path);
    tampered.pragma(`application_id = ${APPLICATION_ID}`);
    tampered.pragma("user_version = 0");
    tampered.close();

    expect(() => openDb(path)).toThrow(
      withCanonicalPath(path, `Ledger database at "${path}" has unsupported schema version 0. This check requires ${SCHEMA_VERSION}. Preserve`),
    );
  });

  it("rejects a schema-matching file that drops application_id after header probe", () => {
    const path = join(work, "wrong-app-after-header-check.db");
    const initialized = openDb(path);
    initialized.close();

    const tampered = new Database(path);
    tampered.pragma("application_id = 0");
    tampered.close();

    expect(() => openDb(path)).toThrow(withCanonicalPath(path, `Database at "${path}" has application_id 0, not Ledger application_id ${APPLICATION_ID}.`));
  });

  it("rejects a current-version database with the wrong application ID without mutating it", () => {
    const path = join(work, "wrong-id.db");
    const candidate = openDb(path);
    candidate.pragma(`application_id = ${APPLICATION_ID + 1}`);
    candidate.close();
    chmodSync(path, 0o640);

    expectRejectedUnchanged(
      path,
      withCanonicalPath(path, `Database at "${path}" has application_id ${APPLICATION_ID + 1}, not Ledger application_id ${APPLICATION_ID}.`),
    );
  });

  it("rejects an identified current database missing a required schema object without mutating it", () => {
    const path = join(work, "incomplete.db");
    const candidate = openDb(path);
    candidate.exec("DROP INDEX idx_notes_bug");
    candidate.close();
    chmodSync(path, 0o640);

    expectRejectedUnchanged(
      path,
      withCanonicalPath(path, `Ledger database at "${path}" is missing required schema objects: index idx_notes_bug.`),
    );
  });

  it("creates database and WAL files with owner-only permissions", () => {
    makeLedger();
    const canonical = canonicalDbPath(dbPath);
    expect(statSync(canonical).mode & 0o777).toBe(0o600);
    expect(statSync(`${canonical}-wal`).mode & 0o777).toBe(0o600);
    expect(statSync(`${canonical}-shm`).mode & 0o777).toBe(0o600);
  });

  it("keeps a read-only database read-only through a second startup", () => {
    const path = join(work, "read-only.db");
    openDb(path).close();
    chmodSync(path, 0o444);
    for (const name of ["first", "second"]) {
      const reopened = openDb(path);
      try {
        expect(statSync(path).mode & 0o777).toBe(0o400);
        expect(reopened.prepare("SELECT COUNT(*) FROM ledgers").pluck().get()).toBe(0);
        if (process.getuid?.() !== 0) {
          expect(() => createLedger(reopened, { project_key: "test_project", repo_path: project, name }))
            .toThrowError(expect.objectContaining({ code: "SQLITE_READONLY" }));
        }
      } finally { reopened.close(); }
    }
  });

  it("re-secures permissions for an already-created database and companion WAL files", () => {
    const canonical = canonicalDbPath(join(work, "permissions-reopen.db"));
    const first = openDb(canonical);
    first.pragma("journal_mode = WAL");
    createLedger(first, { project_key: "test_project", repo_path: project, name: "run-permissions" });
    first.close();

    chmodSync(canonical, 0o644);
    if (existsSync(`${canonical}-wal`)) chmodSync(`${canonical}-wal`, 0o644);
    if (existsSync(`${canonical}-shm`)) chmodSync(`${canonical}-shm`, 0o644);

    const reopened = openDb(canonical);
    try {
      expect(statSync(canonical).mode & 0o777).toBe(0o600);
      if (existsSync(`${canonical}-wal`)) {
        expect(statSync(`${canonical}-wal`).mode & 0o777).toBe(0o600);
      }
      if (existsSync(`${canonical}-shm`)) {
        expect(statSync(`${canonical}-shm`).mode & 0o777).toBe(0o600);
      }
    } finally {
      reopened.close();
    }
  });

  it("retries WAL setup when SQLite reports SQLITE_BUSY", () => {
    const busyDbPath = join(work, "wal-retry.db");
    const originalPragma = Database.prototype.pragma;
    let calls = 0;
    try {
      Database.prototype.pragma = function (query: string, options?: { simple?: boolean }) {
        if (query === "journal_mode = WAL") {
          calls++;
          if (calls === 1) {
            const error = new Error("busy") as NodeJS.ErrnoException;
            error.code = "SQLITE_BUSY";
            throw error;
          }
        }
        return Reflect.apply(originalPragma, this, [query, options]);
      };

      const retryDb = openDb(busyDbPath);
      try {
        expect(calls).toBe(2);
        expect(retryDb.pragma("journal_mode", { simple: true })).toBe("wal");
      } finally {
        retryDb.close();
      }
    } finally {
      Database.prototype.pragma = originalPragma;
    }
  });

  it("rejects a database whose schema header has current schema version but no application id", () => {
    const path = join(work, "header-version-no-app-id.db");
    const headerVersioned = new Database(path);
    try {
      headerVersioned.pragma(`user_version = ${SCHEMA_VERSION}`);
    } finally {
      headerVersioned.close();
    }
    expect(() => openDb(path)).toThrow(withCanonicalPath(path, `Database at "${path}" has application_id 0, not Ledger application_id ${APPLICATION_ID}.`));
  });

  it("throws application-id mismatch when the DB header is replaced between inspection and schema verification", () => {
    const path = join(work, "header-race.db");
    const seed = new Database(path);
    seed.close();

    const originalPragma = Database.prototype.pragma;
    try {
      let applicationIdCalls = 0;
      let forceInitializeMismatch = false;
      Database.prototype.pragma = function (query: string, options?: { simple?: boolean }) {
        if (query === "application_id") {
          applicationIdCalls += 1;
          if (applicationIdCalls === 2) {
            forceInitializeMismatch = true;
            return APPLICATION_ID + 1;
          }
        }
        if (query === "user_version" && forceInitializeMismatch) {
          forceInitializeMismatch = false;
          return SCHEMA_VERSION;
        }
        return originalPragma.call(this, query, options);
      };

      expect(() => openDb(path)).toThrow(withCanonicalPath(path, `Database at "${path}" has application_id ${APPLICATION_ID + 1}, not Ledger application_id ${APPLICATION_ID}.`));
    } finally {
      Database.prototype.pragma = originalPragma;
    }
  });

  it("rejects a database that becomes structurally empty between preflight and schema verification", () => {
    const path = join(work, "empty-after-header-check.db");
    const seed = openDb(path);
    seed.close();

    const originalPragma = Database.prototype.pragma;
    const originalPrepare = Database.prototype.prepare;
    let inspectPhase = 0;
    let sqliteSchemaChecks = 0;
    try {
      Database.prototype.pragma = function (query: string, options?: { simple?: boolean }) {
        if (query === "application_id") {
          if (inspectPhase === 0) return APPLICATION_ID;
          if (inspectPhase === 1) return 0;
        }
        if (query === "user_version") {
          if (inspectPhase === 0) {
            inspectPhase = 1;
            return SCHEMA_VERSION;
          }
          if (inspectPhase === 1) {
            inspectPhase = 2;
            return 0;
          }
        }
        return Reflect.apply(originalPragma, this, [query, options]);
      };

      Database.prototype.prepare = function (query: string) {
        if (query.startsWith("SELECT type, name, sql FROM sqlite_schema WHERE")) {
          const checkIndex = sqliteSchemaChecks;
          sqliteSchemaChecks += 1;
          if (checkIndex === 0) return originalPrepare.call(this, query);
          if (checkIndex === 1) return { all: () => [] } as any;
        }
        return originalPrepare.call(this, query);
      };

    expect(() => openDb(path, { initialize: false }))
      .toThrow(withCanonicalPath(path, `Database at "${path}" is empty and is not an initialized Ledger database.`));
    expect(sqliteSchemaChecks).toBe(2);
    } finally {
      Database.prototype.pragma = originalPragma;
      Database.prototype.prepare = originalPrepare;
    }
  });

  it("rejects databases when SQLite refuses journal mode transition to WAL", () => {
    const noWalPath = join(work, "wal-refused.db");
    const originalPragma = Database.prototype.pragma;
    try {
      Database.prototype.pragma = function (query: string, options?: { simple?: boolean }) {
        if (query === "journal_mode = WAL") {
          return "delete";
        }
        return Reflect.apply(originalPragma, this, [query, options]);
      };
      expect(() => openDb(noWalPath)).toThrowError(
        expect.objectContaining({ message: `SQLite refused WAL mode; effective journal_mode is "delete".` }),
      );
    } finally {
      Database.prototype.pragma = originalPragma;
    }
  });

  it("restores process umask even when WAL setup fails", () => {
    const originalUmask = process.umask(0o022);
    const failPath = join(work, "wal-setup-fail.db");
    const originalPragma = Database.prototype.pragma;
    let restoredUmask: number | undefined;
    try {
      Database.prototype.pragma = function (query: string, options?: { simple?: boolean }) {
        if (query === "journal_mode = WAL") {
          const error = new Error("cannot enable WAL") as NodeJS.ErrnoException;
          error.code = "SQLITE_ERROR";
          throw error;
        }
        return Reflect.apply(originalPragma, this, [query, options]);
      };
      expect(() => openDb(failPath)).toThrowError(expect.objectContaining({
        message: "cannot enable WAL",
        code: "SQLITE_ERROR",
      }));
      restoredUmask = process.umask();
    } finally {
      Database.prototype.pragma = originalPragma;
      process.umask(originalUmask);
    }
    expect(restoredUmask).toBe(0o022);
  });
});

describe("cross-process lock waits (BEGIN IMMEDIATE regression)", () => {
  // Each of these deadlocked instantly with SQLITE_BUSY under the old
  // DEFERRED transactions; with IMMEDIATE the writer waits out busy_timeout.
  it("editBug waits out a foreign write lock", async () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const { proc, held } = holdLockInChild(300);
    await held;
    try {
      editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
      expect((getBug(db, { ledger_id: l, bug_id: id }) as { verdict: string }).verdict).toBe("confirmed");
    } finally { proc.kill(); }
  });

  it("closeBug waits out a foreign write lock", async () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    const { proc, held } = holdLockInChild(300);
    await held;
    try {
      closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
      expect((getBug(db, { ledger_id: l, bug_id: id }) as { resolution: string }).resolution).toBe("fixed");
    } finally { proc.kill(); }
  });

  it("appendBugNote and closeLedger wait out a foreign write lock", async () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", actor_id: "f" });
    const { proc, held } = holdLockInChild(300);
    await held;
    try {
      appendBugNote(db, { ledger_id: l, bug_id: id, text: "n", actor_id: "a" });
      closeLedger(db, { ledger_id: l });
      expect((getBug(db, { ledger_id: l, bug_id: id }) as { notes: unknown[] }).notes).toHaveLength(1);
    } finally { proc.kill(); }
  });

  it("a too-short busy_timeout surfaces SQLITE_BUSY as a typed SqliteError (boundary contract)", async () => {
    const l = makeLedger();
    // Separate connection with a 50ms timeout: the held lock outlives it.
    const impatient = new Database(dbPath);
    impatient.pragma("journal_mode = WAL");
    impatient.pragma("busy_timeout = 50");
    impatient.pragma("foreign_keys = ON");
    const { proc, held } = holdLockInChild(600);
    await held;
    try {
      addBug(impatient as Db, { ledger_id: l, location: { path: "src/app.ts", start_line: 1 }, ...BUG_FIELDS });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).name).toBe("SqliteError");
      expect((e as Error & { code?: string }).code).toBe("SQLITE_BUSY");
    } finally {
      proc.kill();
      impatient.close();
    }
  });

  it("simultaneous list appends preserve both items", async () => {
    const ledger=makeLedger();const list=createList(db,{ledger_id:ledger,name:"concurrent",actor_id:"a"}).list_id as string;
    const dbUrl=pathToFileURL(join(process.cwd(),"dist","db.js")).href;
    const opsUrl=pathToFileURL(join(process.cwd(),"dist","ops.js")).href;
    const child=(content:string)=>spawn("node",["--input-type=module","-e",`
      const {openDb}=await import(${JSON.stringify(dbUrl)});
      const {addListItem}=await import(${JSON.stringify(opsUrl)});
      const db=openDb(${JSON.stringify(dbPath)});
      addListItem(db,{list_id:${JSON.stringify(list)},content:${JSON.stringify(content)},actor_id:"child"});
      db.close();
    `],{stdio:["ignore","ignore","pipe"]});
    const wait=(proc:ReturnType<typeof spawn>)=>new Promise<{code:number|null;error:string}>(resolve=>{let error="";proc.stderr!.on("data",(chunk:Buffer)=>{error+=chunk.toString();});proc.on("exit",code=>resolve({code,error}));});
    const results=await Promise.all([wait(child("a")),wait(child("b"))]);
    for(const result of results)expect(result.code,result.error).toBe(0);
    expect(listItems(db,{list_id:list}).items.map(item=>item.content).sort()).toEqual(["a","b"]);
  });
});

describe("simultaneous first startup", () => {
  it("starts an existing-only MCP and reads a committed snapshot while another connection holds a WAL write", () => {
    const ledgerId = makeLedger();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE ledgers SET name='uncommitted fixture' WHERE id=?").run(ledgerId);
      const env = { ...process.env, HOME: work, LEDGER_DB: dbPath, LEDGER_REQUIRE_EXISTING_DB: "1" };
      const script = join(process.cwd(), "scripts", "mcp-call.mjs");
      const info = spawnSync(process.execPath, [script, "server_info"], { env, encoding: "utf8", timeout: 12000 });
      expect(info.error).toBeUndefined(); expect(info.status, info.stderr).toBe(0);
      expect(JSON.parse(info.stdout)).toMatchObject({ schema_version: SCHEMA_VERSION });
      const summary = spawnSync(process.execPath, [script, "ledger_summary", JSON.stringify({ ledger_id: ledgerId })], { env, encoding: "utf8", timeout: 12000 });
      expect(summary.error).toBeUndefined(); expect(summary.status, summary.stderr).toBe(0);
      expect(JSON.parse(summary.stdout)).toMatchObject({ ledger_id: ledgerId, name: "run" });
      expect(db.inTransaction).toBe(true);
    } finally { db.exec("ROLLBACK"); }
    expect(db.prepare("SELECT name FROM ledgers WHERE id=?").get(ledgerId)).toEqual({ name: "run" });
  }, 30000);

  it("two processes opening a fresh DB both initialize it without DDL races", () => {
    const freshPath = join(work, "fresh.db");
    const dbUrl = pathToFileURL(join(process.cwd(), "dist", "db.js")).href;
    const childCode = `
      const m = await import(${JSON.stringify(dbUrl)});
      const d = m.openDb(${JSON.stringify(freshPath)});
      d.close();
    `;
    const a = spawn("node", ["--input-type=module", "-e", childCode], { stdio: ["ignore", "ignore", "pipe"] });
    const b = spawn("node", ["--input-type=module", "-e", childCode], { stdio: ["ignore", "ignore", "pipe"] });
    const wait = (p: ReturnType<typeof spawn>) =>
      new Promise<{ code: number | null; err: string }>((res) => {
        let err = "";
        p.stderr!.on("data", (d: Buffer) => { err += d.toString(); });
        p.on("exit", (code) => res({ code, err }));
      });
    return Promise.all([wait(a), wait(b)]).then(([ra, rb]) => {
      expect(ra.code, ra.err).toBe(0);
      expect(rb.code, rb.err).toBe(0);
      const check = new Database(freshPath);
      expect(check.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(check.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
      expect(check.prepare("SELECT count(*) AS c FROM sqlite_master WHERE name = 'ledgers'").get()).toEqual({ c: 1 });
      check.close();
    });
  }, 15000);
});

describe("transaction atomicity", () => {
  it("editBug rolls back earlier field writes when a later field fails", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    // severity processes before categories; empty categories throws inside the tx.
    expect(() => editBug(db, { ledger_id: l, bug_id: id, actor_id: "v", severity: "low", categories: [] }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("categories must be non-empty."),
      }));
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as { severity: string; history: unknown[] };
    expect(bug.severity).toBe("medium");
    expect(bug.history).toHaveLength(0);
  });

  it("editBug rolls back a verdict write when duplicate_of targets a missing bug", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    expect(() => editBug(db, {
      ledger_id: l, bug_id: id, actor_id: "v",
      verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c",
      ...duplicateEditArgs(db, l, id, "B-999"),
    })).toThrowError(expect.objectContaining({
      code: "BUG_NOT_FOUND",
      message: expect.stringContaining("No bug B-999 exists in ledger"),
    }));
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as { verdict: string; history: unknown[] };
    expect(bug.verdict).toBe("pending");
    expect(bug.history).toHaveLength(0);
  });

  it("a failed closeBug guard leaves resolution, hash, and history untouched", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "aaa", actor_id: "f" });
    expect(() => closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "bbb", actor_id: "f2" }))
      .toThrowError(expect.objectContaining({
        code: "FORCE_REQUIRED",
        message: expect.stringContaining("already recorded"),
      }));
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as
      { commit_hash: string; history: { field: string }[] };
    expect(bug.commit_hash).toBe("aaa");
    expect(bug.history.filter((h) => h.field === "commit_hash")).toHaveLength(1); // only the original null->aaa
  });

  it("successful closeBug commits the state change and its log entries together", () => {
    const l = makeLedger();
    const id = addStdBug(l).bug_id as string;
    closeBug(db, { ledger_id: l, bug_id: id, resolution: "fixed", commit_hash: "abc", actor_id: "f" });
    const bug = getBug(db, { ledger_id: l, bug_id: id, include_history: true }) as
      { resolution: string; history: { field: string; new_value: string }[] };
    expect(bug.resolution).toBe("fixed");
    expect(bug.history.map((h) => h.field).sort()).toEqual(["commit_hash", "resolution"]);
  });
});

describe("cross-connection visibility and integrity", () => {
  it("a second connection sees committed writes and continues the seq series", () => {
    const l = makeLedger();
    addStdBug(l);
    const conn2 = openDb(dbPath);
    try {
      const res = addBug(conn2, { ledger_id: l, location: { path: "src/app.ts", start_line: 3 }, ...BUG_FIELDS });
      expect(res.bug_id).toBe("B-002");
      expect((listBugs(db, { ledger_id: l }) as { total: number }).total).toBe(2);
    } finally { conn2.close(); }
  });

  it("a ledger closed through one connection rejects writes through another", () => {
    const l = makeLedger();
    const conn2 = openDb(dbPath);
    try {
      closeLedger(conn2, { ledger_id: l });
      expect(() => addStdBug(l)).toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    } finally { conn2.close(); }
  });
});
