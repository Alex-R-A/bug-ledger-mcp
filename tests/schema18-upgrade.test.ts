import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, APPLICATION_ID, SCHEMA_VERSION,
  assertCurrentSchema, assertSchema16, assertSchema17, migrateDuplicateEdgesToUid, openDb, type Db,
} from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string, sourcePath: string, destinationPath: string, source: Db | undefined;
const at = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-reference-upgrade-")));
  sourcePath = join(work, "source.db"); destinationPath = join(work, "copy.db");
});
afterEach(() => {
  if (source?.open) source.close(); source = undefined;
  rmSync(work, { recursive: true, force: true });
});

function fixture(version: 16 | 17, wal = false): Db {
  const db = new Database(sourcePath); source = db;
  db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
  db.exec(ADDITIONS_13_TO_14); db.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(db);
  if (version === 17) db.exec(ADDITIONS_16_TO_17);
  db.pragma("foreign_keys = ON");
  const ledger = db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)");
  ledger.run("L-main", "project", work, "main", at); ledger.run("L-other", "project", work, "other", at);
  const bug = db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,
      confidence,categories,reporter_actor,reporter_model,created_at,uid)
    VALUES(?,1,?,'path','invariant','failure','evidence',?,'fix','high','high','[]','finder','model',?,?)`);
  bug.run("L-main", "first", ' { "steps" : ["one"], "observed" : "two", "expected" : "three" } ', at, "stable:first");
  bug.run("L-other", "second", '{"steps":[]}', at, "stable:second");
  db.exec("UPDATE bugs SET duplicate_of_uid='stable:second' WHERE uid='stable:first'");
  db.prepare("INSERT INTO bug_notes VALUES('L-main',1,?,'author','duplicate note')").run(at);
  db.prepare("INSERT INTO bug_notes VALUES('L-main',1,?,'author','duplicate note')").run(at);
  db.exec(`CREATE TABLE user_extra(id INTEGER PRIMARY KEY, value BLOB, raw_json TEXT);
    CREATE TABLE user_without_rowid(key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
    CREATE INDEX custom_bug_title ON bugs(title);
    CREATE TRIGGER custom_user_trigger AFTER INSERT ON user_extra BEGIN SELECT NEW.raw_json; END;`);
  db.prepare("INSERT INTO user_extra VALUES(?,?,?)").run(9007199254740993n, Buffer.from([0, 255, 3]), ' { "keep" : null } ');
  db.prepare("INSERT INTO user_without_rowid VALUES('original',?)").run(Buffer.from([0, 255, 4]));
  db.prepare(`INSERT INTO work_events(id,ledger_id,subject_kind,subject_id,actor_id,event_type,created_at)
    VALUES(90,'L-main','item','old','worker','removed',?)`).run(at);
  db.exec("DELETE FROM work_events WHERE id=90");
  if (version === 17) {
    db.prepare("INSERT INTO queues(id,ledger_id,name,mode,created_by,created_at,revision) VALUES('Q-main','L-main','later','fifo','manager',?,7)").run(at);
    const item = db.prepare(`INSERT INTO queue_items(id,queue_id,seq,content,data_json,enqueued_by,created_at,enqueue_request_id,enqueue_payload)
      VALUES(?,'Q-main',?,'original work',?,'manager',?,?,?)`);
    item.run("QI-waiting", 1, ' { "payload" : ["original",null] } ', at, "enqueue-waiting", "a".repeat(64));
    item.run("QI-reserved", 2, '{"preserve":false}', at, "enqueue-reserved", "b".repeat(64));
    item.run("QI-done", 3, null, at, "enqueue-done", "c".repeat(64));
    const claim = db.prepare(`INSERT INTO queue_claims(id,queue_id,request_id,actor_id,item_id,state,reserved_at,finished_at,finished_by)
      VALUES(?,'Q-main',?,'worker',?,?,?,?,?)`);
    db.transaction(() => {
      claim.run("QC-active", "take-active", "QI-reserved", "reserved", at, null, null);
      db.exec("UPDATE queue_items SET state='reserved',active_claim_id='QC-active' WHERE id='QI-reserved'");
      claim.run("QC-done", "take-done", "QI-done", "done", at, at, "worker");
      db.prepare("UPDATE queue_items SET state='done',active_claim_id='QC-done',completed_by='worker',completed_at=? WHERE id='QI-done'").run(at);
      claim.run("QC-released", "take-released", "QI-waiting", "released", at, at, "recoverer");
      claim.run("QC-empty", "take-empty", null, "empty", at, null, null);
    }).immediate();
  }
  db.pragma(`user_version = ${version}`);
  if (wal) {
    db.pragma("journal_mode = WAL"); db.pragma("wal_autocheckpoint = 0");
    db.prepare("INSERT INTO bug_notes VALUES('L-main',1,?,'late','WAL-only note')").run(at);
  }
  chmodSync(sourcePath, 0o640);
  return db;
}

function snapshot(db: Db) {
  const file = statSync(sourcePath);
  return { bytes: readFileSync(sourcePath), logical: db.serialize(), mode: file.mode, ino: file.ino,
    version: db.pragma("user_version", { simple: true }) };
}
function rows(db: Db, table: string, columns: string[], withoutRowid = false) {
  const projection = columns.map(name => `"${name.replaceAll('"', '""')}"`).join(",");
  return db.prepare(`SELECT ${withoutRowid ? "" : "rowid,"}${projection} FROM "${table}" ORDER BY ${withoutRowid ? "key" : "rowid"}`)
    .raw().safeIntegers().all();
}

describe("directed-reference schema copy upgrade", () => {
  it.each([[16, false], [16, true], [17, false], [17, true]] as const)("preserves schema %s including WAL=%s and every original typed row", async (version, wal) => {
    const db = fixture(version, wal);
    expect(() => version === 17 ? assertSchema17(db, sourcePath) : assertSchema16(db, sourcePath)).not.toThrow();
    const before = snapshot(db);
    const objects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as {
      type: string; name: string; tbl_name: string; sql: string | null;
    }[];
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
      .map(({ name }) => {
        const columns = (db.prepare(`PRAGMA table_xinfo("${name}")`).all() as { name: string }[]).map(column => column.name);
        return { name, columns, rows: rows(db, name, columns, name === "user_without_rowid") };
      });
    if (wal) expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);

    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });

    expect(result).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION, backfilled_events: 0, verified_tables: tables.length });
    expect(snapshot(db)).toEqual(before);
    expect(statSync(destinationPath).mode & 0o777).toBe(0o600);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
      expect(() => assertCurrentSchema(copy, destinationPath)).not.toThrow();
      for (const table of tables) expect(rows(copy, table.name, table.columns, table.name === "user_without_rowid")).toEqual(table.rows);
      const copiedObjects = copy.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
      for (const object of objects) {
        if (object.type === "table" && ["bug_notes", "bug_locations"].includes(object.name)) continue;
        let sql = object.sql;
        if (object.type === "table" && object.name === "attachments") sql = sql!.replace(/\)$/, ", metadata_json TEXT)");
        if (object.type === "table" && object.name === "queue_items") {
          const changes = [
            ["CREATE TABLE queue_items", 'CREATE TABLE "queue_items"'],
            ["state IN ('waiting','reserved','done')", "state IN ('waiting','reserved','done','parked')"],
            ["    completed_at TEXT,", `    completed_at TEXT,
    -- Last parking metadata is retained after resuming the same queue item.
    parked_reason TEXT,
    parked_by TEXT,
    parked_at TEXT,`],
            ["(state = 'done' AND active_claim_id IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL)",
              `(state = 'done' AND active_claim_id IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL) OR
      (state = 'parked' AND active_claim_id IS NULL AND completed_by IS NULL AND completed_at IS NULL
        AND typeof(parked_reason) = 'text' AND length(CAST(trim(parked_reason, char(9,10,11,12,13,32)) AS BLOB)) > 0
        AND typeof(parked_by) = 'text' AND length(CAST(trim(parked_by, char(9,10,11,12,13,32)) AS BLOB)) > 0
        AND typeof(parked_at) = 'text' AND length(CAST(trim(parked_at, char(9,10,11,12,13,32)) AS BLOB)) > 0)`],
          ];
          for (const [before, after] of changes) { expect(sql).toContain(before); sql = sql!.replace(before, after); }
        }
        expect(copiedObjects).toContainEqual({ ...object, sql });
      }
      expect(copy.prepare("SELECT parked_reason,parked_by,parked_at FROM queue_items").all()).toEqual(
        Array.from({ length: version === 17 ? 3 : 0 }, () => ({ parked_reason: null, parked_by: null, parked_at: null })));
      expect(copy.prepare("SELECT COUNT(*) AS count FROM bug_references").get()).toEqual({ count: 0 });
      if (version === 17) {
        expect(copy.prepare("SELECT revision FROM queues").get()).toEqual({ revision: 7 });
        expect(copy.prepare("SELECT state,COUNT(*) AS count FROM queue_claims GROUP BY state ORDER BY state").all())
          .toEqual([{ state: "done", count: 1 }, { state: "empty", count: 1 }, { state: "released", count: 1 }, { state: "reserved", count: 1 }]);
      }
      expect(copy.prepare("SELECT uid,duplicate_of_uid FROM bugs ORDER BY uid").all()).toEqual([
        { uid: "stable:first", duplicate_of_uid: "stable:second" }, { uid: "stable:second", duplicate_of_uid: null },
      ]);
      expect(copy.pragma("foreign_key_check")).toEqual([]);
    } finally { copy.close(); }
  });

  it.each(["bug_references", "idx_bug_references_target"])("refuses collisions with %s without changing source or retaining its incomplete copy", async name => {
    const db = fixture(17, true);
    db.exec(`CREATE TABLE "${name}"(value BLOB)`);
    db.prepare(`INSERT INTO "${name}" VALUES(?)`).run(Buffer.from([0, 255, 5]));
    const before = snapshot(db);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow(/already exists|already a table named/);
    expect(snapshot(db)).toEqual(before);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(existsSync(`${destinationPath}${suffix}`)).toBe(false);
  });

  it("rejects incomplete identified schema 17 before creating a copy", async () => {
    const db = fixture(17);
    db.exec("ALTER TABLE queue_claims RENAME COLUMN request_id TO missing_request_id");
    const before = snapshot(db);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(/missing required schema columns.*request_id/);
    expect(snapshot(db)).toEqual(before); expect(existsSync(destinationPath)).toBe(false);
  });

  it("keeps schema-17 startup read-only and refuses an existing destination", async () => {
    const db = fixture(17, true), before = snapshot(db);
    expect(() => assertSchema17(db, sourcePath)).not.toThrow();
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(/unsupported schema version 17/);
    expect(snapshot(db)).toEqual(before);
    const destination = new Database(destinationPath);
    destination.exec("CREATE TABLE valuable(value TEXT); INSERT INTO valuable VALUES('keep')"); destination.close();
    const original = readFileSync(destinationPath);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow(/already exists/);
    expect(readFileSync(destinationPath)).toEqual(original); expect(snapshot(db)).toEqual(before);
  });

  it("enforces reference ownership edges and permits independent opposite directions", async () => {
    fixture(17);
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    const copy = openDb(destinationPath, { initialize: false });
    try {
      const insert = copy.prepare("INSERT INTO bug_references(id,source_bug_uid,target_bug_uid,actor_id,created_at) VALUES(?,?,?,'fixture',?)");
      expect(() => insert.run("BR-missing", "stable:first", "missing", at)).toThrow(/FOREIGN KEY/);
      expect(() => insert.run("BR-self", "stable:first", "stable:first", at)).toThrow(/CHECK constraint/);
      insert.run("BR-forward", "stable:first", "stable:second", at);
      expect(() => insert.run("BR-duplicate", "stable:first", "stable:second", at)).toThrow(/UNIQUE constraint/);
      insert.run("BR-backward", "stable:second", "stable:first", at);
      expect(copy.prepare("SELECT COUNT(*) AS count FROM bug_references").get()).toEqual({ count: 2 });
      expect(copy.pragma("foreign_key_check")).toEqual([]);
    } finally { copy.close(); }
  });
});
