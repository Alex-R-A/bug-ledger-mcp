import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, ADDITIONS_19_TO_20, SCHEMA_VERSION,
  assertCurrentSchema, assertSchema13, assertSchema14, assertSchema15, migrateQueueItemsToParking, openDb, type Db,
} from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string;
let sourcePath: string;
let destinationPath: string;
let source: Db | undefined;
const at = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-schema16-")));
  sourcePath = join(work, "source.db");
  destinationPath = join(work, "copy.db");
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  if (source?.open) source.close();
  source = undefined;
  rmSync(work, { recursive: true, force: true });
});

function fixture(version: 13 | 14 | 15, wal = false, options: {
  bugConstraint?: string; uidCollation?: "NOCASE"; duplicateDefinition?: string; emptyBugs?: boolean;
} = {}): Db {
  const db = new Database(sourcePath);
  source = db;
  let originalSchema = readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8");
  if (options.duplicateDefinition) {
    originalSchema = originalSchema.replace("duplicate_of INTEGER,", `duplicate_of ${options.duplicateDefinition},`);
    if (options.duplicateDefinition === "INTEGER PRIMARY KEY") originalSchema = originalSchema.replace("PRIMARY KEY (ledger_id, seq)", "UNIQUE (ledger_id, seq)");
    db.exec("CREATE TABLE duplicate_targets (value INTEGER PRIMARY KEY); INSERT INTO duplicate_targets VALUES (1),(2)");
  }
  db.exec(options.bugConstraint ? originalSchema.replace("PRIMARY KEY (ledger_id, seq)", `${options.bugConstraint}, PRIMARY KEY (ledger_id, seq)`) : originalSchema);
  if (version >= 14) db.exec(ADDITIONS_13_TO_14);
  if (version === 15) {
    if (options.uidCollation) db.pragma("foreign_keys = OFF");
    db.exec(options.uidCollation ? ADDITIONS_14_TO_15
      .replace("ADD COLUMN uid TEXT;", `ADD COLUMN uid TEXT COLLATE ${options.uidCollation};`)
      .replace("CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid);", "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid COLLATE BINARY);")
      : ADDITIONS_14_TO_15);
  }
  db.pragma(`user_version = ${version}`);
  if (wal) {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
  }
  const ledger = db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES (?,?,?,?,?)");
  ledger.run("L-main", "main", work, "main", at);
  ledger.run("L-other", "other", work, "other", at);
  const insert = db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,
      confidence,categories,reporter_actor,created_at,duplicate_of${version === 15 ? ",uid" : ""})
    VALUES (?,?,?,'path','invariant','failure','evidence','reproduction','fix','high','high','[]','finder',?,?
      ${version === 15 ? ",?" : ""})`);
  const bugs = [
    ["L-main", 1, null, "bug:L-main:1"],
    ["L-main", 2, 1, "bug:L-origin:87"],
    ["L-main", 3, 2, "bug:L-main:3"],
    ["L-other", 1, null, "bug:L-other:1"],
  ] as const;
  for (const [ledgerId, seq, edge, uid] of options.emptyBugs ? [] : bugs) {
    insert.run(ledgerId, seq, `bug ${seq}`, at, options.bugConstraint ? null : edge, ...(version === 15 ? [uid] : []));
  }
  db.exec(`ALTER TABLE bugs ADD COLUMN user_extra BLOB;
    CREATE TABLE user_extra (value, derived TEXT GENERATED ALWAYS AS (typeof(value)) VIRTUAL);
    CREATE TABLE user_without_rowid (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
    CREATE TABLE user_shadowed_rowid (rowid TEXT, value BLOB);
    INSERT INTO user_extra(rowid,value) VALUES (42,9007199254740993),(43,1.5),(44,'text'),(45,NULL);
    INSERT INTO work_events (id,ledger_id,subject_kind,subject_id,actor_id,event_type,created_at)
      VALUES (60,'L-main','item','unused','finder','removed','${at}');
    DELETE FROM work_events WHERE id=60;`);
  db.prepare("UPDATE bugs SET user_extra=? WHERE ledger_id='L-main' AND seq=2").run(Buffer.from([0, 255, 9]));
  db.prepare("INSERT INTO user_extra(rowid,value) VALUES (46,?)").run(Buffer.from([0, 255, 1]));
  db.prepare("INSERT INTO user_without_rowid VALUES ('kept',?)").run(Buffer.from([0, 255, 2]));
  db.prepare("INSERT INTO user_shadowed_rowid(_rowid_,rowid,value) VALUES (47,'visible',?)").run(Buffer.from([0, 255, 3]));
  if (version >= 14 && !options.emptyBugs) {
    db.prepare(`INSERT INTO bug_events (id,ledger_id,bug_seq,event_type,at,actor_id)
      VALUES (90,'L-main',1,'filed',?,'finder')`).run(at);
    db.exec("DELETE FROM bug_events WHERE id=90");
  }
  chmodSync(sourcePath, 0o640);
  return db;
}

function snapshot(db: Db) {
  const stat = statSync(sourcePath);
  return {
    bytes: readFileSync(sourcePath), logical: db.serialize(), version: db.pragma("user_version", { simple: true }),
    identity: [stat.dev, stat.ino, stat.mode, stat.mtimeMs, stat.ctimeMs], path: realpathSync(sourcePath),
  };
}

async function rejectedWithoutSourceChange(db: Db, message: string | RegExp) {
  const before = snapshot(db);
  await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow(message);
  expect(snapshot(db)).toEqual(before);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(existsSync(`${destinationPath}${suffix}`)).toBe(false);
}

describe("schema 16 copy migration", () => {
  it.each([13, 14, 15] as const)("preserves schema %i data, WAL rows, direct edges, rowids, and counters", async version => {
    const db = fixture(version, true);
    db.prepare("INSERT INTO bug_notes VALUES ('L-main',3,?,'late','WAL-only note')").run(at);
    expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);
    const before = snapshot(db);
    const originals = db.prepare("SELECT rowid,ledger_id,seq,duplicate_of,user_extra FROM bugs ORDER BY rowid").all();
    const extras = db.prepare("SELECT rowid,* FROM user_extra ORDER BY rowid").safeIntegers().all();
    const counters = db.prepare("SELECT rowid,name,seq FROM sqlite_sequence ORDER BY rowid").all();
    const validators = { 13: assertSchema13, 14: assertSchema14, 15: assertSchema15 };
    expect(() => validators[version](db, sourcePath)).not.toThrow();

    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });

    expect(result).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION, backfilled_events: version === 13 ? 4 : 0 });
    expect(snapshot(db)).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.prepare("SELECT rowid,ledger_id,seq,legacy_duplicate_of_seq AS duplicate_of,user_extra FROM bugs ORDER BY rowid").all()).toEqual(originals);
      expect(copy.prepare("SELECT seq,uid,duplicate_of_uid FROM bugs WHERE ledger_id='L-main' ORDER BY seq").all()).toEqual([
        { seq: 1, uid: "bug:L-main:1", duplicate_of_uid: null },
        { seq: 2, uid: version === 15 ? "bug:L-origin:87" : "bug:L-main:2", duplicate_of_uid: "bug:L-main:1" },
        { seq: 3, uid: "bug:L-main:3", duplicate_of_uid: version === 15 ? "bug:L-origin:87" : "bug:L-main:2" },
      ]);
      expect(copy.prepare("SELECT rowid,* FROM user_extra ORDER BY rowid").safeIntegers().all()).toEqual(extras);
      expect(copy.prepare("SELECT * FROM user_without_rowid").all()).toEqual([{ key: "kept", value: Buffer.from([0, 255, 2]) }]);
      expect(copy.prepare("SELECT _rowid_,* FROM user_shadowed_rowid").all()).toEqual([{ rowid: "visible", value: Buffer.from([0, 255, 3]) }]);
      expect(copy.prepare("SELECT _rowid_ AS actual FROM user_shadowed_rowid").get()).toEqual({ actual: 47 });
      for (const counter of counters) {
        expect(copy.prepare("SELECT rowid,name,seq FROM sqlite_sequence WHERE name=?").get((counter as { name: string }).name)).toEqual(counter);
      }
      expect(copy.prepare("SELECT text FROM bug_notes WHERE actor='late'").get()).toEqual({ text: "WAL-only note" });
      expect(copy.pragma("foreign_key_check")).toEqual([]);
      expect(copy.prepare("PRAGMA table_info(bugs)").all()).not.toContainEqual(expect.objectContaining({ name: "duplicate_of" }));
      // Reversibility keeps the original source and frozen evidence; clearing
      // an active edge never revives the historical numeric relationship.
      copy.exec("UPDATE bugs SET duplicate_of_uid=NULL WHERE ledger_id='L-main' AND seq=3");
      expect(copy.prepare("SELECT duplicate_of_uid,legacy_duplicate_of_seq FROM bugs WHERE ledger_id='L-main' AND seq=3").get())
        .toEqual({ duplicate_of_uid: null, legacy_duplicate_of_seq: 2 });
      expect(db.prepare("SELECT duplicate_of FROM bugs WHERE ledger_id='L-main' AND seq=3").get()).toEqual({ duplicate_of: 2 });
    } finally { copy.close(); }
  });

  it.each([
    ["self", "UPDATE bugs SET duplicate_of=3 WHERE ledger_id='L-main' AND seq=3", /itself/],
    ["cycle", "UPDATE bugs SET duplicate_of=3 WHERE ledger_id='L-main' AND seq=1", /cycle/],
    ["dangling", "UPDATE bugs SET duplicate_of=999 WHERE ledger_id='L-main' AND seq=3", /same ledger/],
    ["other ledger only", "UPDATE bugs SET seq=4 WHERE ledger_id='L-main' AND seq=1", /same ledger/],
    ["zero", "UPDATE bugs SET duplicate_of=0 WHERE ledger_id='L-main' AND seq=3", /safe integer/],
    ["negative", "UPDATE bugs SET duplicate_of=-1 WHERE ledger_id='L-main' AND seq=3", /safe integer/],
    ["unsafe", "UPDATE bugs SET duplicate_of=9007199254740992 WHERE ledger_id='L-main' AND seq=3", /safe integer/],
    ["real", "UPDATE bugs SET duplicate_of=1.5 WHERE ledger_id='L-main' AND seq=3", /safe integer/],
    ["text", "UPDATE bugs SET duplicate_of='missing' WHERE ledger_id='L-main' AND seq=3", /safe integer/],
    ["blob", "UPDATE bugs SET duplicate_of=x'31' WHERE ledger_id='L-main' AND seq=3", /safe integer/],
    ["null UID", "UPDATE bugs SET uid=NULL WHERE ledger_id='L-main' AND seq=3", /unique text UID/],
    ["empty UID", "UPDATE bugs SET uid='' WHERE ledger_id='L-main' AND seq=3", /unique text UID/],
    ["blob UID", "UPDATE bugs SET uid=x'3132' WHERE ledger_id='L-main' AND seq=3", /unique text UID/],
    ["repeated UID", "DROP INDEX idx_bugs_uid; CREATE INDEX idx_bugs_uid ON bugs(uid); UPDATE bugs SET uid='same'", /unique text UID/],
  ])("rejects %s corruption without repairing the original", async (_name, sql, message) => {
    const db = fixture(15, true);
    db.pragma("foreign_keys = OFF");
    db.exec(sql as string);
    await rejectedWithoutSourceChange(db, message as RegExp);
  });

  it.each([13, 14] as const)("rejects malformed legacy edges in schema %i before accepting a copy", async version => {
    const db = fixture(version);
    db.exec("UPDATE bugs SET duplicate_of=x'31' WHERE seq=3");
    await rejectedWithoutSourceChange(db, /safe integer/);
  });

  it.each(([13, 14, 15] as const).flatMap(version => [
    { version, kind: "CHECK", bugConstraint: 'CHECK ("DuPliCaTe_Of" IS NULL)' },
    { version, kind: "UNIQUE", bugConstraint: "UNIQUE (ledger_id, duplicate_of)" },
    { version, kind: "FOREIGN KEY", bugConstraint: "FOREIGN KEY (ledger_id, duplicate_of) REFERENCES bugs(ledger_id, seq)" },
  ]))("refuses inline $kind references in schema $version even with null edges", async ({ version, bugConstraint }) => {
    const db = fixture(version, false, { bugConstraint });
    expect(db.prepare("SELECT duplicate_of FROM bugs WHERE duplicate_of IS NOT NULL").all()).toEqual([]);
    await rejectedWithoutSourceChange(db, /additional duplicate_of references.*manual review/);
  });

  it.each(([13, 14, 15] as const).flatMap(version => [
    { version, kind: "UNIQUE", duplicateDefinition: "INTEGER UNIQUE", emptyBugs: false },
    { version, kind: "FOREIGN KEY", duplicateDefinition: "INTEGER REFERENCES duplicate_targets(value)", emptyBugs: false },
    { version, kind: "DEFAULT", duplicateDefinition: "INTEGER DEFAULT 0", emptyBugs: false },
    { version, kind: "NOT NULL", duplicateDefinition: "INTEGER NOT NULL", emptyBugs: true },
    { version, kind: "TYPE", duplicateDefinition: "NUMERIC", emptyBugs: false },
    { version, kind: "PRIMARY KEY", duplicateDefinition: "INTEGER PRIMARY KEY", emptyBugs: true },
  ]))("refuses column-level $kind in schema $version with one identifier mention", async ({ version, duplicateDefinition, emptyBugs }) => {
    const db = fixture(version, false, { duplicateDefinition, emptyBugs });
    const sql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name='bugs' AND type='table'").get() as { sql: string }).sql;
    expect(sql.match(/\bduplicate_of\b/gi)).toHaveLength(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    await rejectedWithoutSourceChange(db, /duplicate_of.*manual review/);
  });

  it.each([13, 14, 15] as const)("refuses an unreferenced real sequence in schema %i", async version => {
    const db = fixture(version);
    db.pragma("foreign_keys = OFF");
    db.exec("UPDATE bugs SET seq=1.5 WHERE ledger_id='L-other'");
    if (version >= 14) db.exec("UPDATE bug_events SET bug_seq=1.5 WHERE ledger_id='L-other'");
    db.pragma("foreign_keys = ON");
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.prepare("SELECT typeof(seq) AS storage,duplicate_of FROM bugs WHERE ledger_id='L-other'").get())
      .toEqual({ storage: "real", duplicate_of: null });
    await rejectedWithoutSourceChange(db, /ledger "L-other" bug 1.5.*stored sequence.*positive safe integer/);
  });

  it.each([
    ["invalid edge", "UPDATE bugs SET duplicate_of=-1 WHERE ledger_id='L-main' AND seq=3", /ledger "L-main" bug 3/],
    ["cycle", "UPDATE bugs SET duplicate_of=3 WHERE ledger_id='L-main' AND seq=1", /cycle through ledger "L-main" bug 1/],
    ["invalid UID", "UPDATE bugs SET uid='' WHERE ledger_id='L-main' AND seq=3", /ledger "L-main" bug 3/],
  ])("identifies the bug responsible for an %s failure", async (_name, sql, message) => {
    const db = fixture(15);
    db.pragma("foreign_keys = OFF");
    db.exec(sql as string);
    await rejectedWithoutSourceChange(db, message as RegExp);
  });

  it.each([
    ["direct edge", "duplicate_of IS NOT NULL"],
    ["unrelated derivation", "length(title)"],
  ])("refuses a generated bugs column for %s before silently changing its meaning", async (_name, expression) => {
    const db = fixture(15);
    db.exec(`ALTER TABLE bugs ADD COLUMN custom_derived INTEGER GENERATED ALWAYS AS (${expression}) VIRTUAL`);
    await rejectedWithoutSourceChange(db, /generated columns on bugs require explicit review: custom_derived/);
  });

  it("accepts the maximum safe legacy target without reconstructing its UID", async () => {
    const db = fixture(15);
    db.exec(`UPDATE bugs SET seq=9007199254740991 WHERE ledger_id='L-main' AND seq=1;
      UPDATE bugs SET duplicate_of=9007199254740991 WHERE ledger_id='L-main' AND seq=2;`);
    const before = snapshot(db);
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(snapshot(db)).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.prepare("SELECT duplicate_of_uid,legacy_duplicate_of_seq FROM bugs WHERE ledger_id='L-main' AND seq=2").get())
        .toEqual({ duplicate_of_uid: "bug:L-main:1", legacy_duplicate_of_seq: Number.MAX_SAFE_INTEGER });
    } finally { copy.close(); }
  });

  it("refuses to claim preservation when every rowid alias is shadowed", async () => {
    const db = fixture(15);
    db.exec("CREATE TABLE hidden_rowid (rowid TEXT, _rowid_ TEXT, oid TEXT); INSERT INTO hidden_rowid VALUES ('r','u','o')");
    await rejectedWithoutSourceChange(db, /every rowid alias is shadowed/);
  });

  it.each([
    ["view", "CREATE VIEW custom_duplicate_view AS SELECT duplicate_of FROM bugs", "view:custom_duplicate_view"],
    ["trigger", "CREATE TRIGGER custom_duplicate_trigger AFTER UPDATE OF duplicate_of ON bugs BEGIN SELECT NEW.duplicate_of; END", "trigger:custom_duplicate_trigger"],
    ["index", "CREATE INDEX custom_duplicate_index ON bugs(duplicate_of)", "index:custom_duplicate_index"],
  ])("refuses unexpected %s rewrites and retains the source object", async (_kind, sql, name) => {
    const db = fixture(15);
    db.exec(sql);
    await rejectedWithoutSourceChange(db, name);
  });

  it("detects a backfill that flattens a direct chain even when all referenced UIDs exist", async () => {
    const db = fixture(15);
    const exec = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function(this: Db, sql) {
      const result = exec.call(this, sql);
      if (sql.includes("UPDATE bugs AS child SET duplicate_of_uid")) {
        exec.call(this, "UPDATE bugs SET duplicate_of_uid='bug:L-main:1' WHERE ledger_id='L-main' AND seq=3");
      }
      return result;
    });
    await rejectedWithoutSourceChange(db, /original direct UID edges/);
  });

  it.each([
    ["ordinary cell", "UPDATE bugs SET title='changed' WHERE seq=3"],
    ["integer storage class", "UPDATE user_extra SET value=CAST(value AS REAL) WHERE rowid=42"],
    ["hidden rowid", "UPDATE user_shadowed_rowid SET _rowid_=48"],
    ["event highwater", "UPDATE sqlite_sequence SET seq=4 WHERE name='bug_events'"],
  ])("detects corruption of %s in the copied original data", async (_name, sql) => {
    const db = fixture(15);
    const backup = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      const result = await backup.call(this, path, options);
      const copy = new Database(path, { fileMustExist: true });
      try { copy.exec(sql); } finally { copy.close(); }
      return result;
    });
    await rejectedWithoutSourceChange(db, /original row changed/);
  });

  it("refuses a concurrent commit and preserves the new source data", async () => {
    const db = fixture(15, true);
    const identity = statSync(sourcePath);
    const backup = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      const result = await backup.call(this, path, options);
      db.prepare("INSERT INTO bug_notes VALUES ('L-main',3,?,'concurrent','keep new data')").run(at);
      return result;
    });
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("source changed");
    expect(db.prepare("SELECT text FROM bug_notes WHERE actor='concurrent'").get()).toEqual({ text: "keep new data" });
    expect(db.pragma("user_version", { simple: true })).toBe(15);
    expect(statSync(sourcePath).ino).toBe(identity.ino);
    expect(statSync(sourcePath).mode).toBe(identity.mode);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("removes its own copy after a failure following the schema 16 commit", async () => {
    const db = fixture(15);
    let committed = false;
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function(this: Db, sql, options) {
      if (sql === "integrity_check") {
        committed = !this.inTransaction && pragma.call(this, "user_version", { simple: true }) === SCHEMA_VERSION;
        throw new Error("simulated verification failure after commit");
      }
      return pragma.call(this, sql, options);
    });
    await rejectedWithoutSourceChange(db, /verification failure after commit/);
    expect(committed).toBe(true);
  });
});

describe("schema 16 copy failure cleanup", () => {
  // Faults before publication now target the private file, not the final name.
  let stagingPath: string;
  beforeEach(() => {
    const create = fs.mkdtempSync;
    vi.spyOn(fs, "mkdtempSync").mockImplementation((...args) => {
      const dir = Reflect.apply(create, fs, args);
      if (args[0] === join(work, ".ledger-upgrade-")) stagingPath = join(String(dir), "ledger.partial");
      return dir;
    });
    syncBuiltinESMExports();
  });

  function errorsIn(error: unknown): unknown[] {
    return error instanceof AggregateError ? [error, ...error.errors.flatMap(errorsIn)] : [error];
  }

  it("removes its captured destination after an initial descriptor-close failure and retries closure", async () => {
    const db = fixture(15), originalOpen = fs.openSync, originalClose = fs.closeSync;
    const closeDatabase = Database.prototype.close;
    let descriptor: number | undefined, failed = false, sourceCloseAttempts = 0;
    vi.spyOn(fs, "openSync").mockImplementation((...args) => {
      const fd = Reflect.apply(originalOpen, fs, args);
      if (args[0] === stagingPath && args[1] === "wx") descriptor = fd;
      return fd;
    });
    vi.spyOn(fs, "closeSync").mockImplementation(fd => {
      if (fd === descriptor && !failed) { failed = true; throw new Error("initial descriptor close failed"); }
      originalClose(fd);
    });
    vi.spyOn(Database.prototype, "close").mockImplementation(function(this: Db) {
      if (this !== db && this.name === sourcePath) sourceCloseAttempts += 1;
      return closeDatabase.call(this);
    });
    syncBuiltinESMExports();
    await rejectedWithoutSourceChange(db, /initial descriptor close failed/);
    expect(failed).toBe(true);
    expect(sourceCloseAttempts).toBe(1);
    expect(() => fs.fstatSync(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
  });

  it("preserves both identity-capture and close failures and reports an unverified retained file", async () => {
    const db = fixture(15), before = snapshot(db);
    const originalOpen = fs.openSync, originalClose = fs.closeSync, originalStat = fs.fstatSync;
    const closeDatabase = Database.prototype.close;
    const primary = new Error("identity capture failed"), closing = new Error("descriptor close failed");
    let descriptor: number | undefined, closeFailed = false, sourceCloseAttempts = 0;
    vi.spyOn(fs, "openSync").mockImplementation((...args) => {
      const fd = Reflect.apply(originalOpen, fs, args);
      if (args[0] === stagingPath && args[1] === "wx") descriptor = fd;
      return fd;
    });
    vi.spyOn(fs, "fstatSync").mockImplementation((...args) => {
      if (args[0] === descriptor) throw primary;
      return Reflect.apply(originalStat, fs, args);
    });
    vi.spyOn(fs, "closeSync").mockImplementation(fd => {
      if (fd === descriptor && !closeFailed) { closeFailed = true; throw closing; }
      originalClose(fd);
    });
    vi.spyOn(Database.prototype, "close").mockImplementation(function(this: Db) {
      if (this !== db && this.name === sourcePath) sourceCloseAttempts += 1;
      return closeDatabase.call(this);
    });
    syncBuiltinESMExports();
    const error = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }).catch(error => error);
    expect(error).toBeInstanceOf(AggregateError);
    expect(errorsIn(error)).toEqual(expect.arrayContaining([primary, closing]));
    expect(error.message).toContain(destinationPath);
    expect(error.message).toMatch(/retained.*Do not activate/);
    expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(stagingPath)).toBe(true);
    expect(sourceCloseAttempts).toBe(1);
    expect(() => originalStat(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
    expect(snapshot(db)).toEqual(before);
  });

  it("removes the owned copy when the final source stat fails", async () => {
    const db = fixture(15), before = snapshot(db), originalStat = fs.statSync;
    const primary = new Error("final source stat failed");
    let sourceStats = 0;
    vi.spyOn(fs, "statSync").mockImplementation((...args) => {
      if (args[0] === sourcePath && ++sourceStats === 2) throw primary;
      return Reflect.apply(originalStat, fs, args);
    });
    syncBuiltinESMExports();
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toBe(primary);
    expect(sourceStats).toBe(2);
    expect(existsSync(destinationPath)).toBe(false);
    expect(snapshot(db)).toEqual(before);
  });

  it.each(["verification", "destination close"])("attempts both database closes and file cleanup after %s fails", async stage => {
    const db = fixture(15), before = snapshot(db), closeDatabase = Database.prototype.close;
    const verification = new Error("verification failed"), destinationClose = new Error("destination close failed"), sourceClose = new Error("source close failed");
    const held = new Set<Db>();
    let sourceCloseAttempts = 0, destinationCloseAttempts = 0;
    if (stage === "verification") {
      const pragma = Database.prototype.pragma;
      vi.spyOn(Database.prototype, "pragma").mockImplementation(function(this: Db, sql, options) {
        if (sql === "integrity_check") throw verification;
        return pragma.call(this, sql, options);
      });
    }
    vi.spyOn(Database.prototype, "close").mockImplementation(function(this: Db) {
      if (this.name === stagingPath) { held.add(this); destinationCloseAttempts += 1; throw destinationClose; }
      if (this !== db && this.name === sourcePath) { held.add(this); sourceCloseAttempts += 1; throw sourceClose; }
      return closeDatabase.call(this);
    });
    try {
      const error = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }).catch(error => error);
      expect(error).toBeInstanceOf(AggregateError);
      expect(errorsIn(error)).toEqual(expect.arrayContaining([destinationClose, sourceClose,
        ...(stage === "verification" ? [verification] : [])]));
      expect(sourceCloseAttempts).toBe(1);
      expect(destinationCloseAttempts).toBe(stage === "verification" ? 1 : 2);
      expect(error.message).toContain(destinationPath);
      if (existsSync(stagingPath)) expect(error.message).toMatch(/retained/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      // Injected permanent close failures cannot promise handle cleanup. Release
      // these test-owned handles with the real method after checking the errors.
      for (const connection of held) if (connection.open) closeDatabase.call(connection);
    }
  });

  it.each(["lstatSync", "unlinkSync"] as const)("retains the copy and primary error when cleanup %s fails", async operation => {
    const db = fixture(15), before = snapshot(db), backup = Database.prototype.backup;
    const primary = new Error("backup completion failed"), cleanup = Object.assign(new Error("cleanup denied"), { code: "EACCES" });
    let failed = false;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      await backup.call(this, path, options);
      failed = true;
      throw primary;
    });
    const original = fs[operation];
    vi.spyOn(fs, operation).mockImplementation((...args: unknown[]) => {
      if (failed && args[0] === stagingPath) throw cleanup;
      return Reflect.apply(original, fs, args);
    });
    syncBuiltinESMExports();
    const error = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }).catch(error => error);
    expect(error).toBeInstanceOf(AggregateError);
    expect(errorsIn(error)).toEqual(expect.arrayContaining([primary, cleanup]));
    expect(error.message).toContain(destinationPath);
    expect(error.message).toMatch(/retained.*Do not activate/);
    expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(stagingPath)).toBe(true);
    expect(snapshot(db)).toEqual(before);
  });

  it.each(["replacement", "sidecar"])("does not delete an unverified %s after failure", async kind => {
    const db = fixture(15), before = snapshot(db), backup = Database.prototype.backup;
    const primary = new Error("backup completion failed");
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      await backup.call(this, path, options);
      if (kind === "replacement") fs.renameSync(path, `${path}.owned`);
      fs.writeFileSync(kind === "replacement" ? path : `${path}-wal`, "retain these unrelated bytes");
      throw primary;
    });
    const error = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }).catch(error => error);
    expect(errorsIn(error)).toContain(primary);
    expect(error.message).toContain(destinationPath);
    expect(error.message).toMatch(/retained.*Do not activate/);
    expect(readFileSync(kind === "replacement" ? stagingPath : `${stagingPath}-wal`, "utf8")).toBe("retain these unrelated bytes");
    expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(stagingPath)).toBe(true);
    expect(snapshot(db)).toEqual(before);
  });

  it.each(["before", "after"] as const)("rejects a destination replaced %s its final open and retains replacement bytes", async stage => {
    const db = fixture(15), before = snapshot(db), originalOpen = fs.openSync;
    const replacement = "unverified replacement must survive";
    let replaced = false, descriptor: number | undefined;
    const replace = () => {
      fs.renameSync(stagingPath, `${stagingPath}.verified`);
      fs.writeFileSync(stagingPath, replacement);
      replaced = true;
    };
    vi.spyOn(fs, "openSync").mockImplementation((...args) => {
      if (args[0] !== stagingPath || args[1] !== "r") return Reflect.apply(originalOpen, fs, args);
      if (stage === "before") replace();
      const fd = Reflect.apply(originalOpen, fs, args);
      descriptor = fd;
      if (stage === "after") replace();
      return fd;
    });
    syncBuiltinESMExports();
    const error = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }).catch(error => error);
    expect(replaced).toBe(true);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.message).toMatch(/retained.*Do not activate/);
    expect(readFileSync(stagingPath, "utf8")).toBe(replacement);
    expect(existsSync(`${stagingPath}.verified`)).toBe(true);
    expect(() => fs.fstatSync(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
    expect(snapshot(db)).toEqual(before);
  });

  it.each(["after backup", "after verification", "after directory sync"] as const)("rejects a destination replaced %s without deleting it", async stage => {
    const db = fixture(15), before = snapshot(db);
    const originalBackup = Database.prototype.backup, originalPragma = Database.prototype.pragma;
    const originalOpen = fs.openSync, originalSync = fs.fsyncSync;
    const replacement = "retain the replacement without activating it";
    let replaced = false, directoryDescriptor: number | undefined;
    const affected = () => stage === "after directory sync" ? destinationPath : stagingPath;
    const replace = () => {
      fs.renameSync(affected(), `${affected()}.verified`);
      fs.writeFileSync(affected(), replacement);
      replaced = true;
    };
    if (stage === "after backup") {
      vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
        const result = await originalBackup.call(this, path, options);
        replace();
        return result;
      });
    } else if (stage === "after verification") {
      vi.spyOn(Database.prototype, "pragma").mockImplementation(function(this: Db, sql, options) {
        const result = originalPragma.call(this, sql, options);
        if (this.name === stagingPath && sql === "foreign_key_check") replace();
        return result;
      });
    } else {
      vi.spyOn(fs, "openSync").mockImplementation((...args) => {
        const fd = Reflect.apply(originalOpen, fs, args);
        if (args[0] === work && args[1] === "r") directoryDescriptor = fd;
        return fd;
      });
      vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
        originalSync(fd);
        if (fd === directoryDescriptor) replace();
      });
      syncBuiltinESMExports();
    }
    const error = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }).catch(error => error);
    expect(replaced).toBe(true);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.message).toMatch(/retained.*Do not activate/);
    expect(readFileSync(affected(), "utf8")).toBe(replacement);
    expect(existsSync(`${affected()}.verified`)).toBe(true);
    expect(snapshot(db)).toEqual(before);
  });
});

describe("UID edge startup shape", () => {
  function claimedCurrent(edgeDefinition = "TEXT DEFAULT NULL REFERENCES bugs(uid)", uidCollation?: "NOCASE"): Db {
    const db = fixture(15, false, { uidCollation });
    db.pragma("foreign_keys = OFF");
    db.exec(`ALTER TABLE bugs RENAME COLUMN duplicate_of TO legacy_duplicate_of_seq;
      ALTER TABLE bugs ADD COLUMN duplicate_of_uid ${edgeDefinition};`);
    db.exec(ADDITIONS_16_TO_17);
    db.exec(ADDITIONS_17_TO_18);
    migrateQueueItemsToParking(db);
    db.exec(ADDITIONS_18_TO_19); db.exec(ADDITIONS_19_TO_20);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    return db;
  }

  it("initializes the same nullable FK shape and enforces the authoritative edge", () => {
    const db = openDb(destinationPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(() => assertCurrentSchema(db, destinationPath)).not.toThrow();
      expect(db.prepare("PRAGMA table_info(bugs)").all()).toContainEqual(expect.objectContaining({ name: "duplicate_of_uid", notnull: 0, dflt_value: "NULL" }));
      expect(db.prepare("PRAGMA foreign_key_list(bugs)").all()).toContainEqual(expect.objectContaining({ from: "duplicate_of_uid", table: "bugs", to: "uid" }));
      db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES ('L','p',?,'n',?)").run(work, at);
      db.prepare(`INSERT INTO bugs (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,
        severity,confidence,categories,reporter_actor,created_at)
        VALUES ('L',1,'t','p','i','f','e','r','s','high','high','[]','a',?)`).run(at);
      expect(db.prepare("SELECT uid,duplicate_of_uid,legacy_duplicate_of_seq FROM bugs").get())
        .toEqual({ uid: "bug:L:1", duplicate_of_uid: null, legacy_duplicate_of_seq: null });
      expect(() => db.exec("UPDATE bugs SET duplicate_of_uid='missing'")).toThrow(/FOREIGN KEY/);
    } finally { db.close(); }
  });

  it.each([
    ["missing foreign key", "TEXT DEFAULT NULL", /foreign key/],
    ["incorrect parent column", "TEXT DEFAULT NULL REFERENCES bugs(public_id)", /foreign key/],
    ["incorrect parent table", "TEXT DEFAULT NULL REFERENCES ledgers(id)", /foreign key/],
    ["delete nulling", "TEXT DEFAULT NULL REFERENCES bugs(uid) ON DELETE SET NULL", /foreign key/],
    ["nonnull edge", "TEXT NOT NULL DEFAULT 'value' REFERENCES bugs(uid)", /nullable/],
    ["non-null default", "TEXT DEFAULT 'value' REFERENCES bugs(uid)", /nullable/],
    ["wrong type", "INTEGER DEFAULT NULL REFERENCES bugs(uid)", /nullable/],
  ])("rejects %s before opening for writes", (_name, definition, message) => {
    const db = claimedCurrent(definition as string);
    const before = snapshot(db);
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(message as RegExp);
    expect(snapshot(db)).toEqual(before);
  });

  it.each([
    ["nonunique", "CREATE INDEX idx_bugs_uid ON bugs(uid)"],
    ["partial", "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid) WHERE uid IS NOT NULL"],
    ["wrong column", "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(public_id)"],
    ["composite", "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid,ledger_id)"],
    ["wrong collation", "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid COLLATE NOCASE)"],
    ["expression", "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(lower(uid))"],
  ])("rejects a %s UID index", (_name, sql) => {
    const db = claimedCurrent();
    db.exec(`DROP INDEX idx_bugs_uid; ${sql}`);
    const before = snapshot(db);
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(/unique, non-partial/);
    expect(snapshot(db)).toEqual(before);
  });

  it("rejects a parent-column collation mismatch without changing the read-only source", () => {
    const db = claimedCurrent(undefined, "NOCASE");
    expect(db.prepare("PRAGMA index_xinfo(idx_bugs_uid)").all()).toContainEqual(expect.objectContaining({ name: "uid", coll: "BINARY", key: 1 }));
    db.pragma("foreign_keys = ON");
    expect(() => db.prepare("EXPLAIN UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=?"))
      .toThrow(/foreign key mismatch/);
    db.pragma("foreign_keys = OFF");
    const before = snapshot(db), changes = db.prepare("SELECT total_changes() AS n").get();
    expect(() => assertCurrentSchema(db, sourcePath)).toThrow(/unusable.*foreign key/);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(0);
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(/unusable.*foreign key/);
    expect(snapshot(db)).toEqual(before);
  });

  it.each([
    "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid COLLATE BINARY)",
    "CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid COLLATE BINARY DESC)",
  ])("accepts a usable custom UID index without reads of bug data or mutations: %s", sql => {
    const db = claimedCurrent();
    db.exec(`DROP INDEX idx_bugs_uid; ${sql}; CREATE INDEX custom_title_index ON bugs(title)`);
    const before = snapshot(db);
    const preview = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try {
      preview.pragma("foreign_keys = OFF");
      const prepare = preview.prepare.bind(preview);
      const statements: string[] = [];
      vi.spyOn(preview, "prepare").mockImplementation((statement: string) => { statements.push(statement); return prepare(statement); });
      expect(() => assertCurrentSchema(preview, sourcePath)).not.toThrow();
      expect(preview.pragma("foreign_keys", { simple: true })).toBe(0);
      expect(statements.filter(statement => /\b(?:FROM|UPDATE) bugs\b/i.test(statement)))
        .toEqual(["EXPLAIN UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=?"]);
      expect(preview.prepare("SELECT total_changes() AS n").get()).toEqual({ n: 0 });
    } finally { preview.close(); }
    expect(snapshot(db)).toEqual(before);
  });

  it.each([false, true])("does not silently disable FK validation inside a transaction, enabled=%s", enabled => {
    const db = claimedCurrent();
    db.pragma(`foreign_keys = ${enabled ? "ON" : "OFF"}`);
    const before = snapshot(db), changes = db.prepare("SELECT total_changes() AS n").get();
    db.exec("BEGIN");
    try {
      if (enabled) expect(() => assertCurrentSchema(db, sourcePath)).not.toThrow();
      else expect(() => assertCurrentSchema(db, sourcePath)).toThrow(/transaction with foreign_keys disabled/);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(enabled ? 1 : 0);
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    } finally { db.exec("ROLLBACK"); }
    expect(snapshot(db)).toEqual(before);
  });

  it.each(["INTEGER", "INTEGER GENERATED ALWAYS AS (legacy_duplicate_of_seq) VIRTUAL"])("rejects an old column declared %s even when all new objects exist", definition => {
    const db = claimedCurrent();
    db.exec(`ALTER TABLE bugs ADD COLUMN duplicate_of ${definition}`);
    const before = snapshot(db);
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(/active legacy/);
    expect(snapshot(db)).toEqual(before);
  });

  it("rejects a missing preserved legacy column", () => {
    const db = claimedCurrent();
    db.exec("ALTER TABLE bugs DROP COLUMN legacy_duplicate_of_seq");
    const before = snapshot(db);
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(/legacy_duplicate_of_seq/);
    expect(snapshot(db)).toEqual(before);
  });

  it("keeps schema 15 validation frozen and refuses in-place upgrades", () => {
    const db = fixture(15);
    const before = snapshot(db);
    expect(() => assertSchema15(db, sourcePath)).not.toThrow();
    expect(() => openDb(sourcePath)).toThrow(/unsupported schema version 15/);
    expect(snapshot(db)).toEqual(before);
  });
});
