import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19,
  SCHEMA_VERSION, assertCurrentSchema, assertSchema18, assertSchema19, backfillLegacyProjects, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb, type Db,
} from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { addLegacyColumn } from "./support/legacy-columns.js";
import { appendBugNote } from "../src/ops.js";
import { executeWriteWithReceipt, prepareWriteRequest } from "../src/write-receipts.js";

let work: string, sourcePath: string, destinationPath: string, source: Db | undefined;
const at = "2026-01-01T00:00:00.000Z";
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-schema19-")));
  sourcePath = join(work, "source.db"); destinationPath = join(work, "copy.db");
});
afterEach(() => {
  vi.restoreAllMocks();
  if (source?.open) source.close(); source = undefined;
  rmSync(work, { recursive: true, force: true });
});

function fixture(version = 18, wal = false, queueSql = ADDITIONS_16_TO_17): Db {
  const db = new Database(sourcePath); source = db;
  db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
  if (version >= 14) db.exec(ADDITIONS_13_TO_14);
  if (version >= 15) db.exec(ADDITIONS_14_TO_15);
  if (version >= 16) migrateDuplicateEdgesToUid(db);
  if (version >= 17) db.exec(queueSql);
  if (version >= 18) db.exec(ADDITIONS_17_TO_18);
  db.pragma(`user_version = ${version}`);
  db.pragma("foreign_keys = ON");
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES('L','p',?,'main',?)").run(work, at);
  db.exec(`CREATE TABLE custom_values(value BLOB, raw_json TEXT);
    CREATE TABLE custom_without_rowid(key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
    CREATE TABLE custom_effects(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);`);
  db.prepare("INSERT INTO custom_values(rowid,value,raw_json) VALUES(?,?,?)")
    .run(9007199254740993n, Buffer.from([0, 255, 1]), ' { "preserved" : [null,1] } ');
  const typed = db.prepare("INSERT INTO custom_values(value,raw_json) VALUES(?,NULL)");
  for (const value of [9007199254740995n, 1.5, "raw text", null]) typed.run(value);
  db.prepare("INSERT INTO custom_without_rowid VALUES('kept',?)").run(Buffer.from([255, 0, 2]));
  db.exec("INSERT INTO custom_effects(id,value) VALUES(91,'deleted high'); DELETE FROM custom_effects");
  if (version >= 14) {
    db.prepare(`INSERT INTO attachments(id,ledger_id,subject_kind,subject_id,name,content,char_length,byte_length,content_hash,created_at,created_by)
      VALUES('A','L','ledger','L','raw','preserved',9,9,?,?,'owner')`).run("b".repeat(64), at);
  }
  if (version >= 17) {
    db.prepare("INSERT INTO queues(id,ledger_id,name,mode,created_by,created_at,revision) VALUES('Q','L','work','fifo','owner',?,7)").run(at);
    const item = db.prepare(`INSERT INTO queue_items(rowid,id,queue_id,seq,content,data_json,enqueued_by,created_at,enqueue_request_id,enqueue_payload)
      VALUES(?,?,'Q',?,'work',?,'owner',?,?,?)`);
    item.run(9007199254740993n, "I-waiting", 1, ' { "keep" : [null,"raw"] } ', at, "enqueue-waiting", "a".repeat(64));
    item.run(-17, "I-reserved", 2, Buffer.from([0, 255, 3]), at, "enqueue-reserved", "b".repeat(64));
    item.run(47, "I-done", 3, null, at, "enqueue-done", "c".repeat(64));
    const claim = db.prepare(`INSERT INTO queue_claims(rowid,id,queue_id,request_id,actor_id,item_id,state,reserved_at,finished_at,finished_by)
      VALUES(?,?,'Q',?,'worker',?,?,?,?,?)`);
    db.transaction(() => {
      claim.run(9007199254740995n, "C-reserved", "take-reserved", "I-reserved", "reserved", at, null, null);
      db.exec("UPDATE queue_items SET state='reserved',active_claim_id='C-reserved' WHERE id='I-reserved'");
      claim.run(44, "C-done", "take-done", "I-done", "done", at, at, "worker");
      db.prepare("UPDATE queue_items SET state='done',active_claim_id='C-done',completed_by='worker',completed_at=? WHERE id='I-done'").run(at);
      claim.run(-22, "C-released", "take-released", "I-waiting", "released", at, at, "recoverer");
      claim.run(80, "C-empty", "take-empty", null, "empty", at, null, null);
    }).immediate();
  }
  if (wal) {
    db.pragma("journal_mode = WAL"); db.pragma("wal_autocheckpoint = 0");
    db.prepare("INSERT INTO custom_values(value,raw_json) VALUES(?,?)").run(Buffer.from([0, 255, 4]), ' { "wal" : true } ');
  }
  chmodSync(sourcePath, 0o640);
  return db;
}

function snapshot(db: Db) {
  const file = statSync(sourcePath);
  return { bytes: readFileSync(sourcePath), wal: existsSync(`${sourcePath}-wal`) ? readFileSync(`${sourcePath}-wal`) : null,
    logical: db.serialize(), identity: [file.ino, file.mode, file.mtimeMs, file.ctimeMs], version: db.pragma("user_version", { simple: true }) };
}

function originalRows(db: Db) {
  return (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[]).map(({ name }) => {
    const columns = (db.prepare(`PRAGMA table_xinfo("${name}")`).all() as { name: string }[]).map(column => column.name);
    const withoutRowid = name === "custom_without_rowid";
    const rowid = ["rowid", "_rowid_", "oid"].find(alias => !columns.some(column => column.toLowerCase() === alias))!;
    const projection = [...(withoutRowid ? [] : [rowid]), ...columns].map(column => `"${column}"`).join(",");
    const where = name === "sqlite_sequence"
      ? ` WHERE name IN (${db.prepare("SELECT quote(name) FROM sqlite_sequence").pluck().all().join(",") || "NULL"})` : "";
    const sql = `SELECT ${projection} FROM "${name}"${where} ORDER BY ${withoutRowid ? "key" : rowid}`;
    return { name, sql, rows: db.prepare(sql).raw().safeIntegers().all() };
  });
}

async function expectRejected(db: Db, message: RegExp) {
  const before = snapshot(db);
  await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow(message);
  expect(snapshot(db)).toEqual(before);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(existsSync(`${destinationPath}${suffix}`)).toBe(false);
}

function injectAfterBackup(sql: string) {
  const backup = Database.prototype.backup;
  vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
    const result = await backup.call(this, path, options);
    const copy = new Database(path, { fileMustExist: true });
    try { copy.exec(sql); } finally { copy.close(); }
    return result;
  });
}

function addOldBug(db: Db, seq: number) {
  db.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES('L',?,?,'path','invariant','failure','evidence','{}','fix','low','high','[]','owner',?)`).run(seq, `report ${seq}`, at);
}

it.each([
  [13, "bugs", "UPDATE OF uid"],
  [14, "bug_events", "UPDATE OF bug_uid"],
  [15, "bugs", "UPDATE OF duplicate_of_uid"],
  [19, "bug_notes", "UPDATE OF note_id"],
] as const)("rejects a schema-%i custom backfill trigger on %s before copying", async (version, table, event) => {
  const db = version === 19 ? schema19WithBug() : fixture(version);
  if (version !== 19) addOldBug(db, 1);
  if (version === 15) { addOldBug(db, 2); db.prepare("UPDATE bugs SET duplicate_of=2 WHERE seq=1").run(); }
  if (version === 19) db.prepare("INSERT INTO bug_notes VALUES('L',1,?,'owner','note')").run(at);
  // For schema 13, bug_events is deliberately a forward reference.
  const body = version === 13 ? "INSERT INTO bug_events(ledger_id,bug_seq,event_type,at,actor_id) VALUES('L',1,'resolved','1999','trigger')" : "SELECT 1";
  db.exec(`CREATE TRIGGER custom_backfill AFTER ${event} ON ${table} BEGIN ${body}; END`);
  const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE name='custom_backfill'").pluck().get();
  const backup = vi.spyOn(Database.prototype, "backup");
  await expectRejected(db, /custom trigger "custom_backfill".*schema backfill/);
  expect(backup).not.toHaveBeenCalled();
  expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='custom_backfill'").pluck().get()).toBe(definition);
});

it("preserves custom insert and unrelated-column update triggers across note backfill", async () => {
  const db = schema19WithBug();
  db.prepare("INSERT INTO bug_notes VALUES('L',1,?,'owner','note')").run(at);
  db.exec(`CREATE TRIGGER custom_note_insert AFTER INSERT ON bug_notes BEGIN SELECT 1; END;
    CREATE TRIGGER custom_note_actor AFTER UPDATE OF "on", actor ON bug_notes BEGIN SELECT 1; END;`);
  const before = snapshot(db);
  await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(snapshot(db)).toEqual(before);
  const copy = openDb(destinationPath, { initialize: false });
  try {
    expect(copy.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'custom_note_%' ORDER BY name").pluck().all())
      .toEqual(["custom_note_actor", "custom_note_insert"]);
  } finally { copy.close(); }
});

describe("schema-19 copy upgrade", () => {
  it("preserves custom tables named after JavaScript object properties", async () => {
    const db = fixture(13);
    const names = ["custom_table", "constructor", "toString", "__proto__"];
    for (const name of names) {
      db.exec(`CREATE TABLE "${name}" (value TEXT)`);
      db.prepare(`INSERT INTO "${name}" VALUES (?)`).run(`value for ${name}`);
    }
    const before = snapshot(db);
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(snapshot(db)).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      for (const name of names) {
        expect(copy.prepare(`SELECT value FROM "${name}"`).all()).toEqual([{ value: `value for ${name}` }]);
      }
    } finally { copy.close(); }
  });

  it.each([13, 14, 15, 16, 17, 18])("upgrades supported schema %i without changing original typed rows or counters", async version => {
    const db = fixture(version);
    const rows = originalRows(db), before = snapshot(db);
    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(result).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION, verified_tables: rows.length });
    expect(snapshot(db)).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      for (const table of rows) {
        const sql = table.name === "bugs" && version <= 15 ? table.sql.replace('"duplicate_of"', '"legacy_duplicate_of_seq"') : table.sql;
        expect(copy.prepare(sql).raw().safeIntegers().all()).toEqual(table.rows);
      }
      expect(copy.prepare("SELECT COUNT(*) AS count FROM operation_receipts").get()).toEqual({ count: 0 });
      expect(copy.prepare("SELECT parked_reason,parked_by,parked_at FROM queue_items").all())
        .toEqual(version >= 17 ? Array.from({ length: 3 }, () => ({ parked_reason: null, parked_by: null, parked_at: null })) : []);
      expect(copy.prepare("SELECT metadata_json FROM attachments").all()).toEqual(version >= 14 ? [{ metadata_json: null }] : []);
      expect(copy.pragma("foreign_key_check")).toEqual([]);
      expect(copy.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(copy.pragma("legacy_alter_table", { simple: true })).toBe(0);
    } finally { copy.close(); }
  });

  it.each([false, true])("preserves queue cycles, huge rowids, nullable extra columns and custom objects, WAL=%s", async wal => {
    const db = fixture(18, wal);
    db.exec("ALTER TABLE queue_items ADD COLUMN extra_blob BLOB");
    addLegacyColumn(db, "queue_items", "rowid TEXT DEFAULT NULL");
    db.exec(`UPDATE queue_items SET rowid='shadowed';
      CREATE INDEX custom_queue_expression ON queue_items(length(content)) WHERE state='waiting';
      CREATE TRIGGER custom_queue_insert AFTER INSERT ON queue_items BEGIN INSERT INTO custom_effects(value) VALUES(NEW.id); END;
      CREATE VIEW custom_queue_view AS SELECT id,seq FROM queue_items;
      CREATE TRIGGER custom_unrelated_trigger AFTER INSERT ON custom_values BEGIN SELECT id FROM queue_items; END;
      CREATE TABLE custom_queue_ref(item_id TEXT REFERENCES queue_items(id));
      INSERT INTO custom_queue_ref VALUES('I-reserved');`);
    db.prepare("UPDATE queue_items SET extra_blob=? WHERE id='I-waiting'").run(Buffer.from([255, 0, 5]));
    const rows = originalRows(db), before = snapshot(db);
    const objects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE substr(name,1,7) != 'sqlite_' AND name NOT IN ('queue_items','attachments','bug_notes','bug_locations') ORDER BY type,name").all();
    if (wal) expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(snapshot(db)).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      for (const table of rows) expect(copy.prepare(table.sql).raw().safeIntegers().all()).toEqual(table.rows);
      const copied = copy.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
      for (const object of objects) expect(copied).toContainEqual(object);
      expect(copy.prepare("SELECT COUNT(*) AS count FROM custom_queue_view").get()).toEqual({ count: 3 });
      expect(copy.prepare("SELECT state FROM queue_claims ORDER BY rowid").pluck().all()).toEqual(["released", "done", "empty", "reserved"]);
      expect(copy.prepare("SELECT * FROM custom_effects").all()).toEqual([]);
      expect(copy.pragma("foreign_key_check")).toEqual([]);
    } finally { copy.close(); }
  });

  it.each([
    ["generated extra column", "ALTER TABLE queue_items ADD COLUMN derived TEXT GENERATED ALWAYS AS (length(content)) VIRTUAL", /generated columns/],
    ["constrained extra column", "ALTER TABLE queue_items ADD COLUMN restricted TEXT CHECK (restricted IS NULL)", /custom column declaration/i],
    ["new-column collision", "ALTER TABLE queue_items ADD COLUMN parked_reason TEXT", /parking columns already exist/],
  ])("refuses a %s and removes the failed destination", async (_name, sql, message) => {
    const db = fixture(18, true); db.exec(sql as string);
    await expectRejected(db, message as RegExp);
  });

  it("preserves original ANALYZE statistics and their rowids", async () => {
    const db = fixture(); db.exec("ANALYZE");
    const statistics = originalRows(db).filter(table => table.name.startsWith("sqlite_stat"));
    expect(statistics.length).toBeGreaterThan(0);
    const before = snapshot(db);
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(snapshot(db)).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      for (const table of statistics) expect(copy.prepare(table.sql).raw().safeIntegers().all()).toEqual(table.rows);
    } finally { copy.close(); }
  });

  it.each([
    ["additional CHECK", "    UNIQUE (queue_id, seq),", "    CHECK (length(content) > 0),\n    UNIQUE (queue_id, seq),"],
    ["changed collation", "    content TEXT NOT NULL,", "    content TEXT NOT NULL COLLATE NOCASE,"],
    ["changed foreign key", "queue_id TEXT NOT NULL REFERENCES queues(id)", "queue_id TEXT NOT NULL REFERENCES queues(id) ON DELETE CASCADE"],
  ])("refuses %s on the rebuilt table", async (_name, from, to) => {
    const db = fixture(18, false, ADDITIONS_16_TO_17.replace(from, to));
    await expectRejected(db, /unexpected table definition/i);
  });

  it.each(["operation_receipts", "idx_attachments_hash", "__ledger_queue_items_schema19"])("refuses the existing %s object without overwriting it", async name => {
    const db = fixture(18, true); db.exec(`CREATE TABLE "${name}"(value BLOB)`);
    db.prepare(`INSERT INTO "${name}" VALUES(?)`).run(Buffer.from([0, 255, 6]));
    await expectRejected(db, /already exists|already a table named/);
  });

  it("detects custom schema loss even when all original rows survive", async () => {
    const db = fixture(); db.exec("CREATE INDEX custom_values_index ON custom_values(raw_json)");
    const exec = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function(this: Db, sql) {
      const result = exec.call(this, sql);
      if (sql.includes("CREATE TABLE operation_receipts")) exec.call(this, "DROP INDEX custom_values_index");
      return result;
    });
    await expectRejected(db, /original schema object changed.*custom_values_index/);
  });

  it("rolls back and cleans up a failure after rebuilding the queue", async () => {
    const db = fixture(18, true);
    const exec = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function(this: Db, sql) {
      const result = exec.call(this, sql);
      if (sql.includes("CREATE TABLE operation_receipts")) throw new Error("synthetic failure after queue rebuild");
      return result;
    });
    await expectRejected(db, /synthetic failure after queue rebuild/);
  });

  it("rejects schema18 startup and retains independent schema18 validation", () => {
    const db = fixture(18, true), before = snapshot(db);
    expect(() => assertSchema18(db, sourcePath)).not.toThrow();
    expect(() => openDb(sourcePath, { initialize: false })).toThrow(/unsupported schema version 18/);
    expect(() => assertCurrentSchema(db, sourcePath)).toThrow(`requires ${SCHEMA_VERSION}`);
    expect(snapshot(db)).toEqual(before);
  });
});

function schema19WithBug() {
  const db = fixture(18, true);
  db.pragma("foreign_keys = OFF");
  db.transaction(() => {
    migrateQueueItemsToParking(db);
    db.exec(ADDITIONS_18_TO_19);
    backfillLegacyProjects(db);
    db.pragma("user_version = 19");
  }).immediate();
  db.pragma("foreign_keys = ON");
  expect(() => assertSchema19(db, sourcePath)).not.toThrow();
  db.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES('L',1,'Old report','path','invariant','failure','evidence','{}','fix','low','high','[]','owner',?)`).run(at);
  db.exec("INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,content_hash) VALUES('L',1,0,'old.ts',1,1,'keep snippet','old hash')");
  return db;
}

const insertFixtureEdit = "INSERT INTO edit_log(ledger_id,bug_seq,at,actor,field) VALUES('L',1,?,'owner','fixture')";

it("pages signed legacy event IDs after an upgrade and accepts the summary cursor", async () => {
  const db = schema19WithBug(), minimum = -9223372036854775808n;
  db.exec("DELETE FROM bug_events");
  const event = db.prepare(`INSERT INTO bug_events(id,ledger_id,bug_seq,bug_uid,event_type,at,actor_id)
    VALUES(?,'L',1,(SELECT uid FROM bugs WHERE ledger_id='L' AND seq=1),'filed',?,'owner')`);
  event.run(minimum, at); event.run(-5, at);
  const workEvent = db.prepare(`INSERT INTO work_events(id,ledger_id,subject_kind,subject_id,actor_id,event_type,created_at)
    VALUES(?,'L','item','I-removed','owner','created',?)`);
  for (const id of [minimum, -2n, 0n, 2n]) workEvent.run(id, at);
  const edit = db.prepare(`INSERT INTO edit_log(rowid,ledger_id,bug_seq,at,actor,field,old_value,new_value)
    VALUES(?,'L',1,?,'owner','verdict',?,?)`);
  edit.run(-2, at, "pending", "refuted"); edit.run(0, at, "refuted", "confirmed");
  writeFileSync(join(work, "old.ts"), "one line\n");
  const before = snapshot(db);
  await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(snapshot(db)).toEqual(before);
  const call = <T>(tool: string, args: object): T => {
    const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/mcp-call.mjs"), tool, JSON.stringify(args)], {
      env: { ...process.env, HOME: work, LEDGER_DB: destinationPath, LEDGER_REQUIRE_EXISTING_DB: "1" }, encoding: "utf8", timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as T;
  };
  const workIds: string[] = []; let cursor: string | null = null;
  do {
    const page: { events: { event_id: string }[]; next_cursor: string | null } = call("list_work_history", {
      ledger_id: "L", item_id: "I-removed", limit: 1, ...(cursor === null ? {} : { cursor }),
    });
    workIds.push(...page.events.map(event => event.event_id)); cursor = page.next_cursor;
  } while (cursor !== null);
  expect(workIds).toEqual([minimum.toString(), "-2", "0", "2"]);

  const selected = { ledger_ids: ["L"] };
  const summary = call<{ change_cursor: string }>("summarize_ledgers", selected);
  expect(call("list_bug_changes", { ...selected, cursor: summary.change_cursor }))
    .toMatchObject({ changes: [], triage_changes: [], has_more: false });
  const first = call<{ next_cursor: string; changes: { event_id: string }[]; triage_changes: { event_id: string }[] }>("list_bug_changes", { ...selected, limit: 1 });
  expect(first).toMatchObject({ changes: [{ event_id: minimum.toString() }], triage_changes: [{ event_id: "-2" }] });
  expect(call("list_bug_changes", { ...selected, cursor: first.next_cursor, limit: 1 }))
    .toMatchObject({ changes: [{ event_id: "-5" }], triage_changes: [{ event_id: "0" }], has_more: false });
  const legacyCursor = Buffer.from(JSON.stringify({ version: 1, scope: ["L"], after_id: minimum.toString() })).toString("base64url");
  expect(call("list_bug_changes", { ...selected, cursor: legacyCursor }))
    .toMatchObject({ changes: [{ event_id: "-5" }], triage_changes: [{ event_id: "-2" }, { event_id: "0" }] });

  const filed = call<{ bug_id: string }>("report_bug", { ledger_id: "L", title: "New event", location: { path: "old.ts", start_line: 1 },
    code_path: "fixture", invariant: "one", failure: "two", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "two", expected: "one" }, smallest_safe_fix: "Fix fixture.",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "owner", model: "synthetic/event/1" });
  expect(call("list_bug_changes", { ...selected, cursor: summary.change_cursor }))
    .toMatchObject({ changes: [{ bug_id: filed.bug_id, event_type: "filed" }] });
  const invalid = Buffer.from(JSON.stringify({ version: 1, scope: ["L"], after_id: "-9223372036854775809" })).toString("base64url");
  const rejected = spawnSync(process.execPath, [join(process.cwd(), "scripts/mcp-call.mjs"), "list_bug_changes", JSON.stringify({ ...selected, cursor: invalid })], {
    env: { ...process.env, HOME: work, LEDGER_DB: destinationPath, LEDGER_REQUIRE_EXISTING_DB: "1" }, encoding: "utf8", timeout: 10000,
  });
  expect(rejected.status).toBe(1); expect(JSON.parse(rejected.stdout)).toMatchObject({ code: "INVALID_CURSOR" });
}, 30000);

it("matches absolute and relative legacy locations across searches and duplicate tools", async () => {
  const db = schema19WithBug();
  mkdirSync(join(work, "src")); mkdirSync(join(work, "other"));
  writeFileSync(join(work, "src", "app.ts"), "one line\n");
  writeFileSync(join(work, "other", "app.ts"), "other file\n");
  db.prepare("UPDATE bug_locations SET path=? WHERE ledger_id='L' AND bug_seq=1").run(`${work}/src/../src/app.ts`);
  const ledger = db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'p',?,?,?)");
  ledger.run("L-relative", work, "relative", at); ledger.run("L-other", join(work, "other"), "other", at);
  const bug = db.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,
    severity,confidence,categories,reporter_actor,created_at) VALUES(?,1,?,'path','invariant','failure','evidence','{}','fix','low','high','[]','owner',?)`);
  bug.run("L-relative", "Relative path", at); bug.run("L-other", "Different file", at);
  const location = db.prepare(`INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,content_hash)
    VALUES(?,1,0,?,1,1,'line','hash')`);
  location.run("L-relative", "src/./app.ts"); location.run("L-other", "app.ts");
  const before = snapshot(db);
  await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(snapshot(db)).toEqual(before);
  const call = <T>(tool: string, args: object): T => {
    const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/mcp-call.mjs"), tool, JSON.stringify(args)], {
      env: { ...process.env, HOME: work, LEDGER_DB: destinationPath, LEDGER_REQUIRE_EXISTING_DB: "1" }, encoding: "utf8", timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as T;
  };
  const full = call<{ bugs: { locations: { absolute_path: string }[] }[] }>("get_bugs", {
    ledger_id: "L", bug_ids: ["B-001"], include_excerpts: false, check_files: false,
  });
  const path = full.bugs[0].locations[0].absolute_path;
  expect(path).toBe(join(work, "src", "app.ts"));
  for (const ledger_id of ["L", "L-relative"]) {
    expect(call("list_bugs", { ledger_id, file: path })).toMatchObject({ total: 1 });
  }
  for (const filter of [{ file: path }, { dir: join(work, "src") }]) {
    for (const view of ["summary", "compact"]) {
      const result = call<{ total: number; bugs: { ledger_id: string }[] }>("search_bugs", {
        ledger_ids: ["L", "L-relative", "L-other"], ...filter, view,
      });
      expect(result.total).toBe(2);
      expect(result.bugs.map(row => row.ledger_id).sort()).toEqual(["L", "L-relative"]);
    }
  }
  expect(call("find_cross_ledger_duplicates", { ledger_ids: ["L", "L-relative", "L-other"], mode: "location" }))
    .toMatchObject({ total: 1, pairs: [{ files: [path] }] });
  expect(call("find_similar_to_bug", { ledger_id: "L", bug_id: "B-001", ledger_ids: ["L-relative", "L-other"], mode: "location" }))
    .toMatchObject({ total: 1, matches: [{ ledger_id: "L-relative", why: { overlap_paths: [path] } }] });
  expect(call("find_similar_to_draft", { ledger_id: "L", mode: "location", locations: [{ path, start_line: 1 }] }))
    .toMatchObject({ total: 2 });
}, 30000);

it("rejects a newly consumed counter on an existing empty custom table", async () => {
  const db = schema19WithBug();
  const note = db.prepare("INSERT INTO bug_notes VALUES('L',1,?,'owner','original note')");
  note.run(at); note.run(at);
  db.exec("CREATE TABLE client_counter(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT)");
  injectAfterBackup(`CREATE TRIGGER consume_counter AFTER UPDATE ON bug_notes BEGIN
      INSERT INTO client_counter(label) VALUES('temporary');
      DELETE FROM client_counter WHERE id=last_insert_rowid();
    END;`);
  expect(db.prepare("SELECT * FROM sqlite_sequence WHERE name='client_counter'").all()).toEqual([]);
  db.exec("SAVEPOINT probe_counter");
  expect(db.prepare("INSERT INTO client_counter(label) VALUES('probe')").run().lastInsertRowid).toBe(1);
  db.exec("ROLLBACK TO probe_counter; RELEASE probe_counter");
  await expectRejected(db, /counter appeared for original table "client_counter"/);
  expect(db.prepare("SELECT * FROM sqlite_sequence WHERE name='client_counter'").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM client_counter").all()).toEqual([]);
});

it.each([
  ["ambiguous named column", `CREATE TABLE annotation_index(note_id TEXT); INSERT INTO annotation_index VALUES('archive-123');
    CREATE VIEW "audit ""notes""" AS SELECT note_id FROM annotation_index LEFT JOIN bug_notes ON 0`, /ambiguous column name: note_id/],
  ["union column count", `CREATE TABLE old_notes(ledger_id TEXT,bug_seq INTEGER,created_at TEXT,actor TEXT,text TEXT);
    CREATE VIEW "audit ""notes""" AS SELECT * FROM old_notes UNION ALL SELECT * FROM bug_notes`, /same number of result columns/],
] as const)("refuses an upgrade that breaks a previously readable view: %s", async (_name, sql, error) => {
  const db = schema19WithBug(); db.exec(sql);
  expect(() => db.prepare('SELECT * FROM "audit ""notes""" LIMIT 0')).not.toThrow();
  await expectRejected(db, new RegExp(`Preserved view.*incompatible.*${error.source}`));
});

it("keeps readable views and does not reject a view already broken on the source", async () => {
  const db = schema19WithBug();
  db.exec(`CREATE TABLE annotation_index(note_id TEXT); INSERT INTO annotation_index VALUES('archive-123');
    CREATE VIEW qualified_notes AS SELECT annotation_index.note_id FROM annotation_index LEFT JOIN bug_notes ON 0;
    CREATE VIEW old_broken AS SELECT value FROM missing_custom_table;`);
  expect(db.prepare("SELECT * FROM qualified_notes").all()).toEqual([{ note_id: "archive-123" }]);
  expect(() => db.prepare("SELECT * FROM old_broken LIMIT 0")).toThrow(/missing_custom_table/);
  const before = snapshot(db);
  await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(snapshot(db)).toEqual(before);
  const copy = openDb(destinationPath, { initialize: false });
  try {
    expect(copy.prepare("SELECT * FROM qualified_notes").all()).toEqual([{ note_id: "archive-123" }]);
    expect(() => copy.prepare("SELECT * FROM old_broken LIMIT 0")).toThrow(/missing_custom_table/);
  } finally { copy.close(); }
});

it("rejects a legacy bug note table without the rowid its readers and initializer require", async () => {
  const db = schema19WithBug();
  db.exec(`DROP TABLE bug_notes;
    CREATE TABLE bug_notes (
      ledger_id TEXT NOT NULL, bug_seq INTEGER NOT NULL, created_at TEXT NOT NULL, actor TEXT NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY (ledger_id,bug_seq,created_at), FOREIGN KEY (ledger_id,bug_seq) REFERENCES bugs(ledger_id,seq)
    ) WITHOUT ROWID;
    CREATE INDEX idx_notes_bug ON bug_notes(ledger_id,bug_seq);`);
  db.prepare("INSERT INTO bug_notes VALUES('L',1,?,'owner','original note')").run(at);
  await expectRejected(db, /invalid bug-note identity storage/);
});

it("rejects a backfill that leaves a blank note ID when an old trigger ignores the update", async () => {
  const db = schema19WithBug();
  db.prepare("INSERT INTO bug_notes VALUES('L',1,?,'owner','original note')").run(at);
  injectAfterBackup("CREATE TRIGGER preserve_note BEFORE UPDATE ON bug_notes BEGIN SELECT RAISE(IGNORE); END;");
  await expectRejected(db, /without a valid generated note ID/);
});

it("detects changes to malformed stored TEXT bytes that decode to the same JS string", async () => {
  const db = schema19WithBug();
  db.prepare("INSERT INTO bug_notes VALUES('L',1,?,'owner','original note')").run(at);
  db.exec(`CREATE TABLE raw_storage (value TEXT);
    INSERT INTO raw_storage VALUES (CAST(X'80' AS TEXT));`);
  injectAfterBackup("CREATE TRIGGER rewrite_raw_text AFTER UPDATE ON bug_notes BEGIN UPDATE raw_storage SET value=CAST(X'81' AS TEXT); END;");
  expect(db.prepare("SELECT CAST(X'80' AS TEXT)=CAST(X'81' AS TEXT)").pluck().get()).toBe(0);
  expect(db.prepare("SELECT CAST(X'80' AS TEXT)").pluck().get()).toBe(db.prepare("SELECT CAST(X'81' AS TEXT)").pluck().get());
  await expectRejected(db, /An original row changed in table "raw_storage"/);
  expect(db.prepare("SELECT hex(CAST(value AS BLOB)) FROM raw_storage").pluck().get()).toBe("80");
});

it.each([
  ["UPDATE", "UPDATE OF actor", "NEW", "UPDATE edit_log SET actor='reviewer'"],
  ["DELETE", "DELETE", "OLD", "DELETE FROM edit_log"],
])("rejects a preserved %s trigger that stops compiling after note columns change", async (operation, event, row, mutation) => {
  const db = schema19WithBug();
  db.prepare(insertFixtureEdit).run(at);
  db.exec(`CREATE TRIGGER custom_edit_note AFTER ${event} ON edit_log BEGIN
    INSERT INTO bug_notes VALUES(${row}.ledger_id,${row}.bug_seq,${row}.at,${row}.actor,'custom note');
  END`);
  db.exec(mutation);
  expect(db.prepare("SELECT text FROM bug_notes").pluck().all()).toEqual(["custom note"]);
  await expectRejected(db, new RegExp(`Preserved triggers on "edit_log".*for ${operation}:.*bug_notes has 6 columns but 5 values were supplied`));
});

it.each(["rowid", "_rowid_", "oid"])("rejects an incompatible trigger on the implicit %s update target", async alias => {
  const db = schema19WithBug();
  db.prepare(insertFixtureEdit).run(at);
  db.exec(`CREATE TRIGGER custom_edit_note AFTER UPDATE OF ${alias} ON edit_log BEGIN
    INSERT INTO bug_notes VALUES(NEW.ledger_id,NEW.bug_seq,NEW.at,NEW.actor,'rowid note');
  END`);
  db.exec(`UPDATE edit_log SET ${alias}=${alias}`);
  expect(db.prepare("SELECT text FROM bug_notes").pluck().all()).toEqual(["rowid note"]);
  await expectRejected(db, /Preserved triggers on "edit_log".*for UPDATE:.*bug_notes has 6 columns but 5 values were supplied/);
});

it("checks a working update target when a different old trigger already cannot compile", async () => {
  const db = schema19WithBug();
  db.prepare(insertFixtureEdit).run(at);
  db.exec(`CREATE TRIGGER custom_edit_note AFTER UPDATE OF actor ON edit_log BEGIN
    INSERT INTO bug_notes VALUES(NEW.ledger_id,NEW.bug_seq,NEW.at,NEW.actor,'custom note');
  END;
  CREATE TRIGGER bad_old_trigger AFTER UPDATE OF old_value ON edit_log BEGIN
    INSERT INTO missing_custom_table VALUES(NEW.actor);
  END`);
  expect(() => db.prepare("EXPLAIN UPDATE edit_log SET actor=actor,old_value=old_value")).toThrow(/missing_custom_table/);
  db.exec("UPDATE edit_log SET actor='reviewer'");
  expect(db.prepare("SELECT text FROM bug_notes").pluck().all()).toEqual(["custom note"]);
  await expectRejected(db, /Preserved triggers on "edit_log".*for UPDATE:.*bug_notes has 6 columns but 5 values were supplied.*updating "actor"/);
});

it("rejects a preserved INSERT trigger with an incompatible positional note insert", async () => {
  const db = schema19WithBug();
  db.exec(`CREATE TRIGGER custom_edit_note AFTER INSERT ON edit_log BEGIN
    INSERT INTO bug_notes VALUES(NEW.ledger_id,NEW.bug_seq,NEW.at,NEW.actor,'custom note');
  END`);
  db.prepare(insertFixtureEdit).run(at);
  expect(db.prepare("SELECT text FROM bug_notes").pluck().all()).toEqual(["custom note"]);
  await expectRejected(db, /Preserved triggers on "edit_log".*for INSERT:.*bug_notes has 6 columns but 5 values were supplied/);
});

it("preserves a compatible named-column trigger without firing it during verification", async () => {
  const db = schema19WithBug();
  db.exec(`CREATE TRIGGER custom_edit_note AFTER INSERT ON edit_log BEGIN
    INSERT INTO bug_notes(ledger_id,bug_seq,created_at,actor,text)
      VALUES(NEW.ledger_id,NEW.bug_seq,NEW.at,NEW.actor,'custom note');
  END`);
  db.prepare(insertFixtureEdit).run(at);
  const before = snapshot(db);
  await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(snapshot(db)).toEqual(before);
  const copy = openDb(destinationPath, { initialize: false });
  try {
    expect(copy.prepare("SELECT text FROM bug_notes").pluck().all()).toEqual(["custom note"]);
    copy.prepare(insertFixtureEdit).run(at);
    const notes = copy.prepare("SELECT note_id,text FROM bug_notes ORDER BY rowid").all();
    expect(notes).toEqual(Array.from({ length: 2 }, () => ({
      note_id: expect.stringMatching(/^N-[a-f0-9]{32}$/), text: "custom note",
    })));
  } finally { copy.close(); }
});

it("upgrades real schema-19 layout, preserving original notes, locations and append receipts", async () => {
  const db = schema19WithBug();
  const text = "old note\nwith evidence";
  const request = prepareWriteRequest({ ledger_id: "L", operation: "append_bug_note", actor_id: "owner", request_id: "old-note",
    payload: { bug_id: "B-001", text } });
  executeWriteWithReceipt(db, request, () => {
    db.prepare("INSERT INTO bug_notes(rowid,ledger_id,bug_seq,created_at,actor,text) VALUES(?,'L',1,?,'owner',?)")
      .run(9007199254740995n, at, text);
    db.prepare("INSERT INTO bug_notes(rowid,ledger_id,bug_seq,created_at,actor,text) VALUES(?,'L',1,?,'owner',?)").run(-5, at, text);
    return { bug_id: "B-001", noted: true };
  });
  const before = snapshot(db), rows = originalRows(db);
  const upgraded = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(upgraded).toMatchObject({ source_version: 19, schema_version: SCHEMA_VERSION, verified_tables: rows.length });
  expect(snapshot(db)).toEqual(before);
  const copy = openDb(destinationPath, { initialize: false });
  try {
    for (const table of rows) expect(copy.prepare(table.sql).raw().safeIntegers().all()).toEqual(table.rows);
    const notes = copy.prepare("SELECT note_id FROM bug_notes ORDER BY rowid").pluck().all();
    expect(notes).toHaveLength(2);
    expect(new Set(notes).size).toBe(2);
    expect(notes.every(id => typeof id === "string" && /^N-[a-f0-9]{32}$/.test(id))).toBe(true);
    expect(copy.prepare("SELECT excerpt,content_hash,metadata_only FROM bug_locations").get())
      .toEqual({ excerpt: "keep snippet", content_hash: "old hash", metadata_only: 0 });
    const replay = appendBugNote(copy, { ledger_id: "L", bug_id: "B-001", actor_id: "owner", request_id: "old-note", text });
    expect(replay).toEqual({ bug_id: "B-001", noted: true });
    expect(copy.prepare("SELECT note_id FROM bug_notes ORDER BY rowid").pluck().all()).toEqual(notes);
  } finally { copy.close(); }
});

describe("schema-19 storage contracts", () => {
  it("requires parked metadata, excludes active claims/completion and retains metadata on resume", () => {
    const db = openDb(destinationPath);
    try {
      db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES('L','p',?,'main',?)").run(work, at);
      db.prepare("INSERT INTO queues(id,ledger_id,name,mode,created_by,created_at) VALUES('Q','L','work','fifo','owner',?)").run(at);
      db.prepare(`INSERT INTO queue_items(id,queue_id,seq,content,enqueued_by,created_at,enqueue_request_id,enqueue_payload)
        VALUES('I','Q',1,'work','owner',?,'enqueue','raw original')`).run(at);
      expect(() => db.exec("UPDATE queue_items SET state='parked'")).toThrow(/CHECK constraint/);
      for (const [reason, actor, timestamp] of [[null, "owner", at], [" ", "owner", at], ["\t\n", "owner", at], ["reason", null, at], ["reason", " \r\t", at], ["reason", "owner", null], ["reason", "owner", " \n"]]) {
        expect(() => db.prepare("UPDATE queue_items SET state='parked',parked_reason=?,parked_by=?,parked_at=?").run(reason, actor, timestamp)).toThrow(/CHECK constraint/);
      }
      db.prepare("UPDATE queue_items SET state='parked',parked_reason='blocked externally',parked_by='owner',parked_at=?").run(at);
      expect(() => db.exec("UPDATE queue_items SET active_claim_id='claim'")).toThrow(/CHECK constraint/);
      expect(() => db.prepare("UPDATE queue_items SET completed_by='owner',completed_at=?").run(at)).toThrow(/CHECK constraint/);
      db.exec("UPDATE queue_items SET state='waiting'");
      expect(db.prepare("SELECT id,seq,enqueue_payload,parked_reason,parked_by,parked_at FROM queue_items").get()).toEqual({
        id: "I", seq: 1, enqueue_payload: "raw original", parked_reason: "blocked externally", parked_by: "owner", parked_at: at,
      });
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally { db.close(); }
  });

  it("persists receipt results exactly and scopes uniqueness to ledger/operation/request", () => {
    let db = openDb(destinationPath);
    try {
      const ledger = db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'p',?,?,?)");
      ledger.run("L", work, "main", at); ledger.run("L-other", work, "other", at);
      const insert = db.prepare("INSERT INTO operation_receipts(ledger_id,operation,request_id,actor_id,payload_hash,result_json,created_at) VALUES(?,?,?,?,?,?,?)");
      const raw = ' { "result" : [null,{"id":"I"}] } ';
      insert.run("L", "append_note", "request", "owner", "a".repeat(64), raw, at);
      expect(() => insert.run("L", "append_note", "request", "other", "b".repeat(64), "{}", at)).toThrow(/UNIQUE constraint/);
      insert.run("L", "add_link", "request", "owner", "a".repeat(64), "{}", at);
      insert.run("L-other", "append_note", "request", "owner", "a".repeat(64), "{}", at);
      expect(() => insert.run("missing", "append_note", "request", "owner", "a".repeat(64), "{}", at)).toThrow(/FOREIGN KEY/);
      expect(() => insert.run("L", "append_note", "short-hash", "owner", "a", "{}", at)).toThrow(/CHECK constraint/);
      db.close(); db = openDb(destinationPath, { initialize: false });
      expect(db.prepare("SELECT result_json FROM operation_receipts WHERE ledger_id='L' AND operation='append_note'").get()).toEqual({ result_json: raw });
      expect(db.prepare("SELECT COUNT(*) AS count FROM operation_receipts").get()).toEqual({ count: 3 });
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally { if (db.open) db.close(); }
  });

  it.each([
    ["hash index", "DROP INDEX idx_attachments_hash; CREATE INDEX idx_attachments_hash ON attachments(content_hash)"],
    ["queue index", "DROP INDEX idx_queue_items_ready; CREATE INDEX idx_queue_items_ready ON queue_items(state)"],
    ["metadata type", "ALTER TABLE attachments RENAME COLUMN metadata_json TO missing_metadata; ALTER TABLE attachments ADD COLUMN metadata_json INTEGER"],
    ["receipt identity", "DROP TABLE operation_receipts; CREATE TABLE operation_receipts(ledger_id TEXT,operation TEXT,request_id TEXT,actor_id TEXT,payload_hash TEXT,result_json TEXT,created_at TEXT)"],
  ])("rejects an altered %s without accepting the schema19 header", (_name, sql) => {
    const db = openDb(destinationPath);
    try {
      db.exec(sql);
      expect(() => assertCurrentSchema(db, destinationPath)).toThrow(/invalid schema-19 additions/);
    } finally { db.close(); }
  });

  it.each(["rowid", "RoWiD"])("refuses startup when mcp_feedback.%s shadows the feedback rowid", column => {
    const db = openDb(destinationPath);
    try {
      addLegacyColumn(db, "mcp_feedback", `"${column}" TEXT`);
      db.prepare(`INSERT INTO mcp_feedback
        (id,request_id,actor_id,model,kind,title,description,status,revision,server_version,server_schema,created_at,updated_at,payload_hash)
        VALUES('F-fixture','request','author','model','bug','title','description','new',1,'staged',?,?,?,?)`)
        .run(SCHEMA_VERSION, at, at, "a".repeat(64));
      expect(db.prepare("SELECT rowid AS exposed_rowid,_rowid_ AS physical_rowid FROM mcp_feedback").get())
        .toEqual({ exposed_rowid: null, physical_rowid: 1 });
      db.close();
      expect(() => openDb(destinationPath, { initialize: false })).toThrow(/invalid schema-19 additions/);
    } finally { if (db.open) db.close(); }
  });

  it("accepts an ordinary nullable extra feedback column on startup", () => {
    const db = openDb(destinationPath);
    db.exec("ALTER TABLE mcp_feedback ADD COLUMN extra_context TEXT");
    db.close();
    const reopened = openDb(destinationPath, { initialize: false });
    try {
      expect((reopened.prepare("PRAGMA table_xinfo(mcp_feedback)").all() as { name: string }[])
        .some(column => column.name === "extra_context")).toBe(true);
    } finally { reopened.close(); }
  });

  it.each([
    ["attachments", "metadata_json TEXT", "metadata_json TEXT CHECK(metadata_json IS NULL)"],
    ["queue_items", "typeof(parked_reason) = 'text'", "1"],
  ])("rejects altered column constraints on %s", (table, from, to) => {
    const db = openDb(destinationPath);
    try {
      const original = (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table) as { sql: string }).sql;
      const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table) as { sql: string }[];
      const altered = original.replace(from, to);
      expect(altered).not.toBe(original);
      db.exec(`DROP TABLE ${table}`); db.exec(altered);
      for (const index of indexes) db.exec(index.sql);
      expect(() => assertCurrentSchema(db, destinationPath)).toThrow(/invalid schema-19 additions/);
    } finally { db.close(); }
  });
});
