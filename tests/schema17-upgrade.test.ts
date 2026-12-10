import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, APPLICATION_ID, SCHEMA_VERSION,
  assertCurrentSchema, assertSchema15, assertSchema16, migrateDuplicateEdgesToUid, openDb, type Db,
} from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string;
let sourcePath: string;
let destinationPath: string;
let source: Db | undefined;
const at = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-schema17-")));
  sourcePath = join(work, "source-v16.db");
  destinationPath = join(work, "destination-v17.db");
});
afterEach(() => {
  if (source?.open) source.close();
  source = undefined;
  rmSync(work, { recursive: true, force: true });
});

function schema16(wal = false): Db {
  const db = new Database(sourcePath);
  source = db;
  db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
  db.exec(ADDITIONS_13_TO_14);
  db.exec(ADDITIONS_14_TO_15);
  db.pragma("foreign_keys = ON");
  const ledger = db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES (?,?,?,?,?)");
  ledger.run("L-main", "project", work, "main", at);
  ledger.run("L-other", "project", work, "other", at);
  const bug = db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,
      confidence,categories,reporter_actor,reporter_model,created_at,duplicate_of,uid)
    VALUES (?,?,?,'path','invariant','failure','evidence',?,'fix','high','high','[]','finder','model',?,?,?)`);
  bug.run("L-main", 1, "first", ' { "steps" : ["one"], "observed" : "two", "expected" : "three" } ', at, null, "stable:first");
  bug.run("L-main", 2, "second", ' { "steps" : [] } ', at, 1, "stable:second");
  bug.run("L-other", 1, "third", ' { "steps" : [] } ', at, null, "stable:third");
  migrateDuplicateEdgesToUid(db);
  // Current UID relationships can cross ledgers and differ from frozen legacy
  // sequence evidence. Reapplying the old numeric migration would corrupt this.
  db.exec("UPDATE bugs SET duplicate_of_uid='stable:third' WHERE uid='stable:second'");
  db.exec(`CREATE TABLE user_extra (id INTEGER PRIMARY KEY, value BLOB, raw_text TEXT);
    CREATE TABLE user_without_rowid (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
    CREATE INDEX custom_bug_title ON bugs(title);
    CREATE TRIGGER custom_user_trigger AFTER INSERT ON user_extra BEGIN SELECT NEW.raw_text; END;`);
  db.prepare("INSERT INTO user_extra VALUES (?,?,?)")
    .run(9007199254740993n, Buffer.from([0, 255, 2]), ' { "kept" : null } ');
  db.prepare("INSERT INTO user_without_rowid VALUES ('original',?)").run(Buffer.from([0, 255, 3]));
  db.prepare("INSERT INTO bug_notes VALUES ('L-main',1,?,'author','repeated note')").run(at);
  db.prepare("INSERT INTO bug_notes VALUES ('L-main',1,?,'author','repeated note')").run(at);
  db.exec(`INSERT INTO work_events (id,ledger_id,subject_kind,subject_id,actor_id,event_type,created_at)
    VALUES (90,'L-main','item','old','worker','removed','${at}'); DELETE FROM work_events WHERE id=90;`);
  db.pragma("user_version = 16");
  if (wal) {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    db.prepare("INSERT INTO bug_notes VALUES ('L-main',1,?,'late','WAL-only note')").run(at);
  }
  chmodSync(sourcePath, 0o640);
  return db;
}

function snapshot(db: Db) {
  const identity = statSync(sourcePath);
  return { bytes: readFileSync(sourcePath), logical: db.serialize(), mode: identity.mode, ino: identity.ino,
    version: db.pragma("user_version", { simple: true }) };
}

describe("queue schema copy upgrade", () => {
  it.each([false, true])("preserves schema-16 rows, current UID edges and custom objects, WAL=%s", async wal => {
    const db = schema16(wal);
    expect(() => assertSchema16(db, sourcePath)).not.toThrow();
    const before = snapshot(db);
    const originalBugs = db.prepare("SELECT rowid,* FROM bugs ORDER BY rowid").raw().safeIntegers().all();
    const originalNotes = db.prepare("SELECT rowid,ledger_id,bug_seq,created_at,actor,text FROM bug_notes ORDER BY rowid").raw().all();
    const originalObjects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as {
      type: string; name: string; tbl_name: string; sql: string | null;
    }[];
    const counters = db.prepare("SELECT rowid,* FROM sqlite_sequence ORDER BY rowid").all();
    if (wal) expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);

    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });

    expect(result).toMatchObject({ source_version: 16, schema_version: SCHEMA_VERSION, backfilled_events: 0 });
    expect(result.verified_tables).toBe(17);
    expect(snapshot(db)).toEqual(before);
    expect(statSync(destinationPath).mode & 0o777).toBe(0o600);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
      expect(() => assertCurrentSchema(copy, destinationPath)).not.toThrow();
      expect(copy.prepare("SELECT rowid,* FROM bugs ORDER BY rowid").raw().safeIntegers().all()).toEqual(originalBugs);
      expect(copy.prepare("SELECT rowid,ledger_id,bug_seq,created_at,actor,text FROM bug_notes ORDER BY rowid").raw().all()).toEqual(originalNotes);
      expect(copy.prepare("SELECT rowid,* FROM sqlite_sequence ORDER BY rowid").all()).toEqual(counters);
      expect(copy.prepare("SELECT * FROM user_extra").safeIntegers().all())
        .toEqual([{ id: 9007199254740993n, value: Buffer.from([0, 255, 2]), raw_text: ' { "kept" : null } ' }]);
      expect(copy.prepare("SELECT * FROM user_without_rowid").all()).toEqual([{ key: "original", value: Buffer.from([0, 255, 3]) }]);
      const copiedObjects = copy.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
      for (const object of originalObjects) {
        if (object.type === "table" && ["bug_notes", "bug_locations"].includes(object.name)) continue;
        const sql = object.type === "table" && object.name === "attachments"
          ? object.sql!.replace(/\)$/, ", metadata_json TEXT)") : object.sql;
        expect(copiedObjects).toContainEqual({ ...object, sql });
      }
      for (const table of ["queues", "queue_items", "queue_claims"]) {
        expect(copy.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
      expect(copy.pragma("foreign_key_check")).toEqual([]);
    } finally { copy.close(); }
  });

  it.each([
    ["missing column", "ALTER TABLE bugs RENAME COLUMN title TO missing_title", /missing required schema columns.*title/],
    ["missing index", "DROP INDEX idx_bugs_uid", /missing required schema objects.*idx_bugs_uid/],
    ["changed trigger", "DROP TRIGGER bugs_initialize_uid; CREATE TRIGGER bugs_initialize_uid AFTER INSERT ON bugs BEGIN SELECT 1; END", /unexpected definition.*bugs_initialize_uid/],
  ])("rejects a schema-16 source with a %s before creating a copy", async (_name, damage, message) => {
    const db = schema16();
    db.exec(damage as string);
    const before = snapshot(db);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(message as RegExp);
    expect(snapshot(db)).toEqual(before);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it.each(["queues", "queue_items", "queue_claims", "idx_queue_items_ready"])("does not replace a custom object colliding with %s", async name => {
    const db = schema16(true);
    db.exec(`CREATE TABLE "${name}" (value BLOB)`);
    db.prepare(`INSERT INTO "${name}" VALUES (?)`).run(Buffer.from([0, 255, 1]));
    const before = snapshot(db);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(/already exists|already a table named/);
    expect(snapshot(db)).toEqual(before);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(existsSync(`${destinationPath}${suffix}`)).toBe(false);
  });

  it("refuses startup on schema 16 without changing it and keeps old validation independent of queues", () => {
    const db = schema16();
    const before = snapshot(db);
    expect(() => assertSchema16(db, sourcePath)).not.toThrow();
    expect(() => assertSchema15(db, sourcePath)).toThrow(/unsupported schema version 16/);
    expect(() => openDb(sourcePath)).toThrow(/unsupported schema version 16/);
    expect(snapshot(db)).toEqual(before);
  });

  it("does not overwrite an existing upgrade destination", async () => {
    const db = schema16();
    const existing = new Database(destinationPath);
    existing.exec("CREATE TABLE valuable (value TEXT); INSERT INTO valuable VALUES ('keep')");
    existing.close();
    const before = snapshot(db), destinationBytes = readFileSync(destinationPath);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(/already exists/);
    expect(snapshot(db)).toEqual(before);
    expect(readFileSync(destinationPath)).toEqual(destinationBytes);
  });
});

describe("queue schema constraints", () => {
  it("validates state coherence and supports the deferred claim cycle within one transaction", () => {
    const db = openDb(destinationPath);
    try {
      db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES ('L','p',?,'audit',?)").run(work, at);
      db.prepare("INSERT INTO queues (id,ledger_id,name,mode,created_by,created_at) VALUES ('Q','L','work','fifo','owner',?)").run(at);
      db.prepare(`INSERT INTO queue_items
        (id,queue_id,seq,content,enqueued_by,created_at,enqueue_request_id,enqueue_payload)
        VALUES ('I','Q',1,'work','owner',?,'enqueue-1','{}')`).run(at);
      expect(() => db.exec("UPDATE queue_items SET state='reserved' WHERE id='I'")).toThrow(/CHECK constraint/);
      expect(() => db.exec("UPDATE queue_items SET reference_kind='bug' WHERE id='I'")).toThrow(/CHECK constraint/);
      expect(() => db.exec("UPDATE queues SET mode='random'")).toThrow(/CHECK constraint/);
      expect(() => db.exec("UPDATE queues SET revision=9007199254740992")).toThrow(/CHECK constraint/);
      expect(() => db.exec("UPDATE queue_items SET seq=1.5 WHERE id='I'")).toThrow(/CHECK constraint/);
      expect(() => db.exec("UPDATE queue_items SET seq=9007199254740992 WHERE id='I'")).toThrow(/CHECK constraint/);
      db.transaction(() => {
        db.prepare(`INSERT INTO queue_claims (id,queue_id,request_id,actor_id,item_id,state,reserved_at)
          VALUES ('C','Q','take-1','worker','I','reserved',?)`).run(at);
        db.exec("UPDATE queue_items SET state='reserved',active_claim_id='C' WHERE id='I'");
      }).immediate();
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(() => db.exec("DELETE FROM queue_claims")).toThrow(/FOREIGN KEY/);
      db.transaction(() => {
        db.exec("DELETE FROM queue_claims; DELETE FROM queue_items; DELETE FROM queues");
      }).immediate();
      expect(db.prepare("SELECT COUNT(*) AS count FROM queues").get()).toEqual({ count: 0 });
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally { db.close(); }
  });
});
