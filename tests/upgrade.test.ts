import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ADDITIONS_13_TO_14, APPLICATION_ID, SCHEMA_VERSION, assertSafeDefaultSelection, openDb, type Db } from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { addLegacyColumn } from "./support/legacy-columns.js";
import { getBug, listBugChanges, searchBugs } from "../src/ops.js";

let work: string;
let sourcePath: string;
let destinationPath: string;
let legacy: Db | undefined;

const createdAt = "2026-01-01T00:00:00.000Z";
const closedAt = "2026-01-02T00:00:00.000Z";
const reopenedAt = "2026-01-03T00:00:00.000Z";
const metadataAt = "2026-01-04T00:00:00.000Z";
const originalData = ' { "programme" : "recipe", "optional" : null, "empty" : "" } ';

function makeLegacy(wal = false): Db {
  const db = new Database(sourcePath);
  legacy = db;
  db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
  if (wal) {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
  }
  db.prepare(`INSERT INTO ledgers
    (id, project_key, repo_path, name, tags, status, tree_commit, tree_dirty, creator_model, created_at)
    VALUES ('L-legacy','legacy',?,'original','["api"]','open','original-commit',1,NULL,?)`).run(work, createdAt);
  const insertBug = db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,
      confidence,categories,reporter_actor,reporter_model,created_at,resolution,duplicate_of,revision,resolved_at)
    VALUES ('L-legacy',?,?,'path','invariant','failure',?,?,'fix','high','high','["logic_bug"]','finder',?,?,?, ?,7,?)`);
  insertBug.run(1, "first", "original\nwith quotes and \u00e9", ' { "steps" : ["one"], "observed" : "two", "expected" : "three" } ', null, createdAt, "open", null, null);
  insertBug.run(2, "second", "second evidence", '{"steps":["one"],"observed":"two","expected":"three"}', "known-model-1", createdAt, "fixed", 1, metadataAt);
  db.prepare(`INSERT INTO bug_locations
    (ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,truncated,content_hash)
    VALUES ('L-legacy',1,0,'app.ts',1,2,'old excerpt',1,?)`).run("a".repeat(64));
  const note = db.prepare("INSERT INTO bug_notes VALUES ('L-legacy',1,?,'reviewer','duplicate note')");
  note.run(closedAt); note.run(closedAt);
  const edit = db.prepare("INSERT INTO edit_log VALUES ('L-legacy',?,?,?,'resolution',?,?,0,NULL)");
  edit.run(1, closedAt, "closer", "open", "fixed");
  edit.run(2, closedAt, "closer", "open", "fixed");
  edit.run(1, reopenedAt, "reopener", "fixed", "open");
  edit.run(2, metadataAt, "corrector", "fixed", "fixed");
  db.prepare("INSERT INTO edit_log VALUES ('L-legacy',2,?,'metadata-editor','commit_hash',NULL,'later-hash',0,NULL)").run(metadataAt);
  db.prepare("INSERT INTO scan_targets VALUES ('L-legacy','app.ts',?,'finder',NULL,NULL,'worker')").run(createdAt);
  db.prepare("INSERT INTO lists VALUES ('L-root','L-legacy','root',?,'lead','creator',NULL,?,4)").run(originalData, createdAt);
  db.prepare("INSERT INTO lists VALUES ('L-child','L-legacy','nested',NULL,NULL,'creator','I-link',?,2)").run(createdAt);
  db.prepare(`INSERT INTO list_items VALUES
    ('I-link','L-root','list','nested',?,0,NULL,NULL,NULL,'creator',?,NULL,NULL,'L-child')`).run(originalData, createdAt);
  db.prepare(`INSERT INTO list_items VALUES
    ('I-task','L-child','task','task',?,0,'done',?,'worker','creator',?,'worker',?,NULL)`).run(originalData, '{"result": "kept"}', createdAt, closedAt);
  db.prepare(`INSERT INTO work_events
    (id,ledger_id,list_id,subject_kind,subject_id,actor_id,event_type,new_value_json,created_at)
    VALUES (4,'L-legacy','L-child','item','I-task','creator','created',?,?)`).run(originalData, createdAt);
  db.exec(`INSERT INTO work_events (id,ledger_id,subject_kind,subject_id,actor_id,event_type,created_at)
    VALUES (12,'L-legacy','item','I-task','creator','removed','${metadataAt}');
    DELETE FROM work_events WHERE id=12;
    CREATE TABLE user_extra (id INTEGER PRIMARY KEY, value BLOB);
    CREATE TABLE user_without_rowid (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;`);
  db.prepare("INSERT INTO user_extra VALUES (?,?)").run(9007199254740993n, Buffer.from([0, 255, 0, 16]));
  db.prepare("INSERT INTO user_without_rowid VALUES ('kept',?)").run(Buffer.from([1, 0, 254]));
  chmodSync(sourcePath, 0o640);
  return db;
}

function makeSchema14(wal = false): Db {
  const db = makeLegacy(wal);
  db.exec(ADDITIONS_13_TO_14);
  db.pragma("user_version = 14");
  db.prepare("UPDATE bugs SET assigned_to='owner',work_state='blocked',blocking_reason='original blocker' WHERE seq=1").run();
  db.prepare(`INSERT INTO bug_events
    (id,ledger_id,bug_seq,event_type,at,actor_id,old_resolution,new_resolution)
    VALUES (3,'L-legacy',1,'filed',?,'finder',NULL,'open')`).run(createdAt);
  db.prepare(`INSERT INTO bug_events
    (id,ledger_id,bug_seq,event_type,at,actor_id,old_resolution,new_resolution)
    VALUES (50,'L-legacy',2,'resolved',?,'closer','open','fixed')`).run(closedAt);
  db.prepare("DELETE FROM bug_events WHERE id=50").run();
  db.prepare(`INSERT INTO attachments
    (id,ledger_id,subject_kind,subject_id,name,content,char_length,byte_length,content_hash,created_at,created_by)
    VALUES ('A-original','L-legacy','bug','B-001','evidence','original attachment',19,19,?,?,'finder')`)
    .run("b".repeat(64), createdAt);
  return db;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-upgrade-"));
  sourcePath = join(work, "source-v13.db");
  destinationPath = join(work, "new-v15.db");
});

afterEach(() => {
  legacy?.close();
  legacy = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
});

describe("schema-13 copy upgrade", () => {
  it("returns legacy edit history in instant order through both full MCP readers", async () => {
    const source = makeLegacy();
    const insert = source.prepare(`INSERT INTO edit_log(ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason)
      VALUES('L-legacy',1,?,?,'resolution',?,?,0,NULL)`);
    insert.run("invalid-z", "invalid-z", "open", "fixed");
    insert.run("2026-10-26T01:30:00+02:00", "close-offset", "open", "fixed");
    insert.run("2026-10-25T20:15:00-04:00", "reopen-offset", "fixed", "open");
    insert.run("2026-10-26T00:15:00Z", "same-instant-first", "open", "fixed");
    insert.run("2026-10-25T19:15:00-05:00", "same-instant-second", "fixed", "open");
    insert.run("invalid-a", "invalid-a", "open", "fixed");
    const before = source.serialize();
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(source.serialize()).toEqual(before);
    const call = (tool: string, args: object) => {
      const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/mcp-call.mjs"), tool, JSON.stringify(args)], {
        env: { ...process.env, HOME: work, LEDGER_DB: destinationPath, LEDGER_REQUIRE_EXISTING_DB: "1" }, encoding: "utf8", timeout: 10000,
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as { bugs: { history: { actor: string; at: string }[] }[] };
    };
    const options = { include_history: true, include_notes: false, include_excerpts: false, check_files: false };
    for (const [tool, args] of [
      ["get_bugs", { ...options, ledger_id: "L-legacy", bug_ids: ["B-001"] }],
      ["get_bugs_across_ledgers", { ...options, references: [{ ledger_id: "L-legacy", bug_id: "B-001" }] }],
    ] as const) {
      const history = call(tool, args).bugs[0].history;
      expect(history.filter(row => ["invalid-a", "invalid-z", "close-offset", "reopen-offset", "same-instant-first", "same-instant-second"].includes(row.actor)))
        .toEqual([
          expect.objectContaining({ actor: "invalid-a", at: "invalid-a" }),
          expect.objectContaining({ actor: "invalid-z", at: "invalid-z" }),
          expect.objectContaining({ actor: "close-offset", at: "2026-10-26T01:30:00+02:00" }),
          expect.objectContaining({ actor: "reopen-offset", at: "2026-10-25T20:15:00-04:00" }),
          expect.objectContaining({ actor: "same-instant-first", at: "2026-10-26T00:15:00Z" }),
          expect.objectContaining({ actor: "same-instant-second", at: "2026-10-25T19:15:00-05:00" }),
        ]);
    }
  });

  it.each([["rowid"], ["rowid", "_rowid_"]])("uses physical aliases when backfilling history with shadowed columns %j", async (...columns) => {
    const source = makeLegacy();
    for (const column of columns) {
      addLegacyColumn(source, "bugs", `"${column}" INTEGER`);
      addLegacyColumn(source, "edit_log", `"${column}" INTEGER`);
    }
    const physical = columns.includes("_rowid_") ? "oid" : "_rowid_";
    source.prepare(`INSERT INTO edit_log(ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason)
      VALUES('L-legacy',1,?,'tie-first','title','a','b',0,NULL),('L-legacy',1,?,'tie-second','title','b','c',0,NULL)`)
      .run(metadataAt, metadataAt);
    for (const column of columns) {
      source.exec(`UPDATE bugs SET "${column}"=-${physical}; UPDATE edit_log SET "${column}"=-${physical}`);
    }
    const before = source.serialize();
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(source.serialize()).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.prepare("SELECT bug_seq,event_type FROM bug_events ORDER BY id").all()).toEqual([
        { bug_seq: 1, event_type: "filed" }, { bug_seq: 2, event_type: "filed" },
        { bug_seq: 1, event_type: "resolved" }, { bug_seq: 2, event_type: "resolved" },
        { bug_seq: 1, event_type: "reopened" },
      ]);
      const { history } = getBug(copy, { ledger_id: "L-legacy", bug_id: "B-001", include_history: true,
        include_excerpts: false, check_files: false }) as { history: { actor: string }[] };
      expect(history.filter(row => row.actor.startsWith("tie-")).map(row => row.actor)).toEqual(["tie-first", "tie-second"]);
      const call = <T>(tool: string, args: object): T => {
        const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/mcp-call.mjs"), tool, JSON.stringify(args)], {
          env: { ...process.env, HOME: work, LEDGER_DB: destinationPath, LEDGER_REQUIRE_EXISTING_DB: "1" }, encoding: "utf8", timeout: 10000,
        });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout) as T;
      };
      const scope = { ledger_ids: ["L-legacy"] };
      const beforeChange = call<{ change_cursor: string }>("summarize_ledgers", scope);
      call("verify_bug", { ledger_id: "L-legacy", bug_id: "B-001", expected_revision: 7, actor_id: "reviewer",
        verdict: "refuted", rationale: "Fixture refutes the finding.", counter_evidence: "The fixture was checked." });
      expect(call("list_bug_changes", { ...scope, cursor: beforeChange.change_cursor })).toMatchObject({
        triage_changes: [{ event_type: "refuted", ledger_id: "L-legacy", current_bug_id: "B-001" }],
      });
    } finally { copy.close(); }
  });

  it("rejects an upgrade when every edit-log physical rowid alias is shadowed", async () => {
    const source = makeLegacy();
    for (const name of ["rowid", "_rowid_", "oid"]) addLegacyColumn(source, "edit_log", `"${name}" TEXT`);
    const before = source.serialize();
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(/edit_log has no accessible physical rowid/);
    expect(source.serialize()).toEqual(before);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("preserves original values, identities, duplicate notes, counters, blobs, and WAL-only records", async () => {
    const source = makeLegacy(true);
    source.prepare("INSERT INTO bug_notes VALUES ('L-legacy',2,?,'late-reader','WAL-only note')").run(metadataAt);
    expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);
    const sourceBytes = source.serialize();
    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(result).toMatchObject({ source_version: 13, schema_version: SCHEMA_VERSION, verified_tables: 12, backfilled_events: 5 });
    expect(result.verified_rows).toBeGreaterThan(15);
    expect(source.serialize()).toEqual(sourceBytes);
    expect(source.pragma("user_version", { simple: true })).toBe(13);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    expect(statSync(destinationPath).mode & 0o777).toBe(0o600);
    const upgraded = openDb(destinationPath, { initialize: false });
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(upgraded.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
      expect(upgraded.prepare("SELECT seq,reporter_model,legacy_duplicate_of_seq AS duplicate_of,revision,evidence,resolved_at FROM bugs ORDER BY seq").all()).toEqual([
        { seq: 1, reporter_model: null, duplicate_of: null, revision: 7, evidence: "original\nwith quotes and \u00e9", resolved_at: null },
        { seq: 2, reporter_model: "known-model-1", duplicate_of: 1, revision: 7, evidence: "second evidence", resolved_at: metadataAt },
      ]);
      expect(upgraded.prepare("SELECT rowid,text FROM bug_notes ORDER BY rowid").all()).toEqual([
        { rowid: 1, text: "duplicate note" }, { rowid: 2, text: "duplicate note" }, { rowid: 3, text: "WAL-only note" },
      ]);
      expect(upgraded.prepare("SELECT data_json FROM list_items WHERE id='I-task'").get()).toEqual({ data_json: originalData });
      expect(upgraded.prepare("SELECT parent_item_id FROM lists WHERE id='L-child'").get()).toEqual({ parent_item_id: "I-link" });
      expect(upgraded.prepare("SELECT id,new_value_json FROM work_events").get()).toEqual({ id: 4, new_value_json: originalData });
      expect(upgraded.prepare("SELECT seq FROM sqlite_sequence WHERE name='work_events'").get()).toEqual({ seq: 12 });
      expect(upgraded.prepare("SELECT * FROM user_extra").safeIntegers().get()).toEqual({ id: 9007199254740993n, value: Buffer.from([0, 255, 0, 16]) });
      expect(upgraded.prepare("SELECT * FROM user_without_rowid").get()).toEqual({ key: "kept", value: Buffer.from([1, 0, 254]) });
      expect(upgraded.prepare("SELECT assigned_to,work_state,blocking_reason FROM bugs WHERE seq=1").get()).toEqual({ assigned_to: null, work_state: null, blocking_reason: null });
      const events = upgraded.prepare("SELECT id,event_type,at,actor_id,old_resolution,new_resolution FROM bug_events ORDER BY id").all();
      expect(events).toEqual([
        { id: 1, event_type: "filed", at: createdAt, actor_id: "finder", old_resolution: null, new_resolution: null },
        { id: 2, event_type: "filed", at: createdAt, actor_id: "finder", old_resolution: null, new_resolution: null },
        { id: 3, event_type: "resolved", at: closedAt, actor_id: "closer", old_resolution: "open", new_resolution: "fixed" },
        { id: 4, event_type: "resolved", at: closedAt, actor_id: "closer", old_resolution: "open", new_resolution: "fixed" },
        { id: 5, event_type: "reopened", at: reopenedAt, actor_id: "reopener", old_resolution: "fixed", new_resolution: "open" },
      ]);
      expect(upgraded.pragma("foreign_key_check")).toEqual([]);
    } finally { upgraded.close(); }
  });

  it("preserves lifecycle insertion order when historical timestamps move backwards", async () => {
    const source = makeLegacy();
    source.exec("DELETE FROM edit_log");
    const edit = source.prepare("INSERT INTO edit_log VALUES ('L-legacy',1,?,'actor','resolution',?,?,0,NULL)");
    edit.run(metadataAt, "open", "fixed");
    edit.run(closedAt, "fixed", "open");
    edit.run(reopenedAt, "open", "fixed");
    source.prepare("UPDATE bugs SET resolution='fixed', resolved_at=? WHERE seq=1").run(reopenedAt);

    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    const upgraded = openDb(destinationPath, { initialize: false });
    try {
      expect(searchBugs(upgraded, { ledger_ids: ["L-legacy"], query: "first", resolved_since: metadataAt }).total).toBe(0);
      expect(searchBugs(upgraded, { ledger_ids: ["L-legacy"], query: "first", resolved_since: reopenedAt }).total).toBe(1);
      expect(upgraded.prepare("SELECT event_type,at FROM bug_events WHERE bug_seq=1 ORDER BY id").all()).toEqual([
        { event_type: "filed", at: createdAt },
        { event_type: "resolved", at: metadataAt },
        { event_type: "reopened", at: closedAt },
        { event_type: "resolved", at: reopenedAt },
      ]);
    } finally { upgraded.close(); }
  });

  it("records future filing and resolution events atomically while ignoring metadata-only edits", async () => {
    makeLegacy();
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    const upgraded = openDb(destinationPath, { initialize: false });
    try {
      upgraded.exec(`INSERT INTO bugs
        (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
        VALUES ('L-legacy',3,'new','path','invariant','failure','evidence','{}','fix','high','high','[]','new-finder','${metadataAt}')`);
      const filed = upgraded.prepare("SELECT * FROM bug_events ORDER BY id DESC LIMIT 1").get() as Record<string, unknown>;
      expect(filed).toMatchObject({ event_type: "filed", bug_seq: 3, actor_id: "new-finder", new_resolution: "open", bug_uid: "bug:L-legacy:3" });
      expect(upgraded.prepare("SELECT uid FROM bugs WHERE seq=3").get()).toEqual({ uid: "bug:L-legacy:3" });
      const count = (upgraded.prepare("SELECT COUNT(*) AS count FROM bug_events").get() as { count: number }).count;
      expect(() => upgraded.transaction(() => {
        upgraded.prepare("INSERT INTO edit_log VALUES ('L-legacy',3,?,'closer','resolution','open','fixed',0,NULL)").run(metadataAt);
        throw new Error("abort mutation");
      }).immediate()).toThrow("abort mutation");
      expect(upgraded.prepare("SELECT COUNT(*) AS count FROM bug_events").get()).toEqual({ count });
      upgraded.prepare("INSERT INTO edit_log VALUES ('L-legacy',3,?,'closer','resolution','open','fixed',0,NULL)").run(metadataAt);
      upgraded.prepare("INSERT INTO edit_log VALUES ('L-legacy',3,?,'editor','commit_hash',NULL,'hash',0,NULL)").run(metadataAt);
      expect(upgraded.prepare("SELECT COUNT(*) AS count FROM bug_events").get()).toEqual({ count: count + 1 });
      expect(upgraded.prepare("SELECT * FROM bug_events ORDER BY id DESC LIMIT 1").get()).toMatchObject({ event_type: "resolved", actor_id: "closer", old_resolution: "open", new_resolution: "fixed" });
    } finally { upgraded.close(); }
  });

  it("never exposes a committed but unverified copy at the requested path after a hard stop", () => {
    makeLegacy().close();
    legacy = undefined;
    const before = readFileSync(sourcePath);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import Database from "better-sqlite3";
      import { copyUpgradeDb } from "./dist/upgrade.js";
      const pragma = Database.prototype.pragma;
      Database.prototype.pragma = function (query, options) {
        if (query === "integrity_check" && !this.inTransaction) process.kill(process.pid, "SIGKILL");
        return pragma.call(this, query, options);
      };
      await copyUpgradeDb({ source: process.argv[1], destination: process.argv[2], writers_paused: true });
    `, sourcePath, destinationPath], { encoding: "utf8", timeout: 10000 });
    expect(result.signal, result.stderr).toBe("SIGKILL");
    expect(existsSync(destinationPath)).toBe(false);
    const dir = readdirSync(work).find(name => name.startsWith(".ledger-upgrade-"));
    const partial = join(work, dir!, "ledger.partial");
    expect(statSync(join(work, dir!)).mode & 0o077).toBe(0);
    const copy = new Database(partial, { readonly: true });
    try { expect(copy.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION); }
    finally { copy.close(); }
    expect(() => openDb(partial)).toThrow("private upgrade file");
    expect(readFileSync(sourcePath)).toEqual(before);
  });

  it.each(["", "-wal"])("keeps a competing destination%s created during verification", async suffix => {
    makeLegacy();
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function(this: Db, sql, options) {
      if (sql === "integrity_check") writeFileSync(destinationPath + suffix, "retain", { flag: "wx" });
      return pragma.call(this, sql, options);
    });
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(/EEXIST|sidecars/);
    expect(readFileSync(destinationPath + suffix, "utf8")).toBe("retain");
    if (suffix) expect(existsSync(destinationPath)).toBe(false);
  });

  it("refuses an existing destination, orphan sidecar, same path, and symlink without changing them", async () => {
    makeLegacy();
    writeFileSync(destinationPath, "valuable existing target");
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("already exists");
    expect(readFileSync(destinationPath, "utf8")).toBe("valuable existing target");
    const fresh = join(work, "other.db");
    writeFileSync(`${fresh}-wal`, "valuable sidecar");
    await expect(copyUpgradeDb({ source: sourcePath, destination: fresh, writers_paused: true }))
      .rejects.toThrow(/already exists.*-wal.*sidecars.*Do not activate.*new destination/);
    expect(readFileSync(`${fresh}-wal`, "utf8")).toBe("valuable sidecar");
    expect(existsSync(fresh)).toBe(false);
    await expect(copyUpgradeDb({ source: sourcePath, destination: sourcePath, writers_paused: true })).rejects.toThrow("must differ");
    const alias = join(work, "alias.db");
    symlinkSync(sourcePath, alias);
    await expect(copyUpgradeDb({ source: sourcePath, destination: alias, writers_paused: true })).rejects.toThrow("must differ");
  });

  it.each([" ", "\t", "\n", "\u00a0"])("rejects a whitespace-suffixed destination %j without overwriting its trimmed sibling", async suffix => {
    const source = makeLegacy();
    const sourceBytes = source.serialize();
    const valuable = new Database(destinationPath);
    valuable.exec("CREATE TABLE important (evidence TEXT); INSERT INTO important VALUES ('keep this evidence');");
    valuable.close();
    const before = readFileSync(destinationPath);
    const selected = `${destinationPath}${suffix}`;

    await expect(copyUpgradeDb({ source: sourcePath, destination: selected, writers_paused: true })).rejects.toThrow("whitespace");
    expect(readFileSync(destinationPath)).toEqual(before);
    expect(source.serialize()).toEqual(sourceBytes);
    expect(existsSync(selected)).toBe(false);
  });

  it.each(["-wal", "-shm", "-journal"])("rejects the source's %s path as a destination before creating a copy", async suffix => {
    const source = makeLegacy();
    source.close(); legacy = undefined;
    const before = readFileSync(sourcePath);
    const selected = `${sourcePath}${suffix}`;

    await expect(copyUpgradeDb({ source: sourcePath, destination: selected, writers_paused: true })).rejects.toThrow("SQLite sidecar");
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(existsSync(selected)).toBe(false);
  });

  it.each(["-wal", "-shm", "-journal", "-WAL", "-SHM", "-JOURNAL"])("rejects another database's reserved %s filename as a destination", async suffix => {
    makeLegacy();
    const otherPath = join(work, "other.db");
    const other = openDb(otherPath);
    other.close();
    const before = readFileSync(otherPath);
    const selected = `${otherPath}${suffix}`;
    expect(existsSync(selected)).toBe(false);

    await expect(copyUpgradeDb({ source: sourcePath, destination: selected, writers_paused: true })).rejects.toThrow("SQLite sidecar");
    expect(readFileSync(otherPath)).toEqual(before);
    expect(existsSync(selected)).toBe(false);
  });

  it.each([12, SCHEMA_VERSION, SCHEMA_VERSION + 1])("rejects source version %s without creating a target or changing source bytes", async version => {
    const source = makeLegacy();
    source.pragma(`user_version = ${version}`);
    source.close(); legacy = undefined;
    const before = readFileSync(sourcePath);
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow(`schema version ${version}`);
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("rejects foreign identity and missing required schema objects", async () => {
    const source = makeLegacy();
    source.pragma("application_id = 1");
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("application_id");
    source.pragma(`application_id = ${APPLICATION_ID}`);
    source.exec("DROP INDEX idx_notes_bug");
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("missing required schema objects");
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("removes only its own failed copy when schema additions fail", async () => {
    const source = makeLegacy();
    source.exec("CREATE TABLE attachments (existing TEXT)");
    const before = source.serialize();
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow(/already exists/);
    expect(source.serialize()).toEqual(before);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("detects changed values even when row counts match and leaves the original untouched", async () => {
    const source = makeLegacy();
    const before = source.serialize();
    const realBackup = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      const result = await realBackup.call(this, path, options);
      const copy = new Database(path, { fileMustExist: true });
      try { copy.prepare("UPDATE bugs SET title='corrupted copy' WHERE seq=1").run(); }
      finally { copy.close(); }
      return result;
    });
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("original row changed");
    expect(source.serialize()).toEqual(before);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("requires writer acknowledgement and absolute explicit paths", async () => {
    makeLegacy();
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: false })).rejects.toThrow("every Ledger writer");
    await expect(copyUpgradeDb({ source: "relative.db", destination: destinationPath, writers_paused: true })).rejects.toThrow("absolute");
    await expect(copyUpgradeDb({ source: sourcePath, destination: "relative.db", writers_paused: true })).rejects.toThrow("absolute");
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("requires explicit selection when a legacy default exists without opening any database", () => {
    const legacyDefault = join(work, "ledger-v13.db");
    writeFileSync(legacyDefault, "preserved data");
    expect(() => assertSafeDefaultSelection(legacyDefault, false)).toThrow("LEDGER_DB explicitly");
    expect(assertSafeDefaultSelection(legacyDefault, true)).toEqual({ initialize: false });
    expect(assertSafeDefaultSelection(join(work, "absent.db"), false)).toEqual({ initialize: true });
    expect(readFileSync(legacyDefault, "utf8")).toBe("preserved data");
  });

  it.each(["missing", "empty"])("refuses an explicit %s target at server startup when a legacy default exists", kind => {
    const source = makeLegacy();
    source.close(); legacy = undefined;
    const home = join(work, "home");
    const ledgerDirectory = join(home, ".ledger");
    mkdirSync(ledgerDirectory, { recursive: true });
    const legacyDefault = join(ledgerDirectory, "ledger-v13.db");
    const before = readFileSync(sourcePath);
    writeFileSync(legacyDefault, before);
    if (kind === "empty") writeFileSync(destinationPath, "");

    const result = spawnSync(process.execPath, [join(process.cwd(), "dist/index.js")], {
      env: { ...process.env, HOME: home, LEDGER_DB: destinationPath }, input: "", encoding: "utf8", timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain(kind === "missing" ? "does not exist" : "empty");
    expect(readFileSync(legacyDefault)).toEqual(before);
    if (kind === "empty") expect(readFileSync(destinationPath)).toHaveLength(0);
    else expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(`${destinationPath}-wal`)).toBe(false);
    expect(existsSync(`${destinationPath}-shm`)).toBe(false);
  });

  it("opens an existing upgraded target at server startup when the legacy default remains", async () => {
    const source = makeLegacy();
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    source.close(); legacy = undefined;
    const home = join(work, "home");
    const ledgerDirectory = join(home, ".ledger");
    mkdirSync(ledgerDirectory, { recursive: true });
    const legacyDefault = join(ledgerDirectory, "ledger-v13.db");
    const before = readFileSync(sourcePath);
    writeFileSync(legacyDefault, before);

    const result = spawnSync(process.execPath, [join(process.cwd(), "dist/index.js")], {
      env: { ...process.env, HOME: home, LEDGER_DB: destinationPath }, input: "", encoding: "utf8", timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(legacyDefault)).toEqual(before);
    const check = new Database(destinationPath, { readonly: true, fileMustExist: true });
    try { expect(check.prepare("SELECT COUNT(*) AS n FROM ledgers").get()).toEqual({ n: 1 }); }
    finally { check.close(); }
  });

  it("exposes an explicit copy-only command and refuses calls without the pause acknowledgement", () => {
    const source = makeLegacy();
    source.close(); legacy = undefined;
    const script = join(process.cwd(), "scripts", "upgrade-db.mjs");
    const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--confirm-writers-paused");
    expect(help.stdout).toContain(".backup to a new file");
    expect(help.stdout).toContain("separate new destination");
    expect(help.stdout).toContain("interrupted");
    expect(help.stderr).toBe("");
    const refused = spawnSync(process.execPath, [script, sourcePath, destinationPath], { encoding: "utf8" });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("--confirm-writers-paused");
    expect(refused.stderr).not.toMatch(/\n\s+at /);
    expect(existsSync(destinationPath)).toBe(false);
    const result = spawnSync(process.execPath, [script, "--confirm-writers-paused", sourcePath, destinationPath], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ source: realpathSync(sourcePath), destination: realpathSync(destinationPath), source_version: 13, schema_version: SCHEMA_VERSION });
    const kept = readFileSync(destinationPath);
    const retry = spawnSync(process.execPath, [script, "--confirm-writers-paused", sourcePath, destinationPath], { encoding: "utf8" });
    expect(retry.status).toBe(1);
    expect(retry.stdout).toBe("");
    expect(retry.stderr).toMatch(/already exists.*sidecars.*Do not activate.*new destination/);
    expect(readFileSync(destinationPath).equals(kept)).toBe(true);
  });
});

describe("schema-14 copy upgrade", () => {
  it.each([999n, 9007199254740993n, 9223372036854775807n])("retains unknown historical event ownership and exact sequence %s", async sequence => {
    const source = makeSchema14();
    source.prepare(`INSERT INTO bug_events
      (id,ledger_id,bug_seq,event_type,at,actor_id,old_resolution,new_resolution)
      VALUES (7,'L-legacy',?,'filed',?,'historical-actor',NULL,NULL)`).run(sequence, createdAt);
    const before = source.serialize();
    await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(source.serialize()).toEqual(before);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.prepare("SELECT id,ledger_id,bug_seq,bug_uid FROM bug_events WHERE id=7").safeIntegers(true).get())
        .toEqual({ id: 7n, ledger_id: "L-legacy", bug_seq: sequence, bug_uid: null });
      const beforeRead = copy.serialize();
      expect(listBugChanges(copy, { ledger_ids: ["L-legacy"] }).changes.find(row => row.event_id === "7"))
        .toMatchObject({ bug_id: `B-${String(sequence).padStart(3, "0")}`, current_ledger_id: null, current_bug_id: null });
      expect(copy.serialize()).toEqual(beforeRead);
      expect(copy.pragma("foreign_key_check")).toEqual([]);
    } finally { copy.close(); }
  });

  it("preserves existing events, deleted sequence highs, assignments, attachments and WAL content", async () => {
    const source = makeSchema14(true);
    source.prepare("INSERT INTO bug_notes VALUES ('L-legacy',2,?,'late-reader','schema-14 WAL note')").run(metadataAt);
    const before = source.serialize();
    const attachmentColumns = (source.prepare("PRAGMA table_xinfo(attachments)").all() as { name: string }[])
      .map(({ name }) => `"${name.replaceAll('"', '""')}"`).join(",");
    const attachmentRows = `SELECT rowid,${attachmentColumns} FROM attachments ORDER BY rowid`;
    const attachments = source.prepare(attachmentRows).all();
    const events = source.prepare("SELECT rowid,* FROM bug_events ORDER BY rowid").all();
    const counters = source.prepare("SELECT rowid,name,seq FROM sqlite_sequence ORDER BY rowid").all();
    const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
    expect(result).toMatchObject({ source_version: 14, schema_version: SCHEMA_VERSION, backfilled_events: 0, verified_tables: 14 });
    expect(source.serialize()).toEqual(before);
    expect(source.pragma("user_version", { simple: true })).toBe(14);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    const copy = openDb(destinationPath, { initialize: false });
    try {
      expect(copy.prepare(attachmentRows).all()).toEqual(attachments);
      expect(copy.prepare("SELECT metadata_json FROM attachments").all()).toEqual([{ metadata_json: null }]);
      expect(copy.prepare("SELECT rowid,id,ledger_id,bug_seq,event_type,at,actor_id,old_resolution,new_resolution FROM bug_events ORDER BY rowid").all()).toEqual(events);
      expect(copy.prepare("SELECT rowid,name,seq FROM sqlite_sequence ORDER BY rowid").all()).toEqual(counters);
      expect(copy.prepare("SELECT seq FROM sqlite_sequence WHERE name='bug_events'").get()).toEqual({ seq: 50 });
      expect(copy.prepare("SELECT assigned_to,work_state,blocking_reason FROM bugs WHERE seq=1").get()).toEqual({ assigned_to: "owner", work_state: "blocked", blocking_reason: "original blocker" });
      expect(copy.prepare("SELECT text FROM bug_notes WHERE actor='late-reader'").get()).toEqual({ text: "schema-14 WAL note" });
      expect(copy.prepare("SELECT seq,uid,public_id FROM bugs ORDER BY seq").all()).toEqual([
        { seq: 1, uid: "bug:L-legacy:1", public_id: null },
        { seq: 2, uid: "bug:L-legacy:2", public_id: null },
      ]);
      expect(copy.prepare("SELECT file_hash,content_hash FROM bug_locations").get()).toEqual({ file_hash: null, content_hash: "a".repeat(64) });
      expect(copy.prepare("SELECT bug_prefix FROM ledgers").get()).toEqual({ bug_prefix: null });
      expect(copy.prepare("SELECT id,tags,data_json FROM list_items ORDER BY id").all()).toEqual([
        { id: "I-link", tags: "[]", data_json: originalData },
        { id: "I-task", tags: "[]", data_json: originalData },
      ]);
      expect(copy.prepare("SELECT bug_uid FROM bug_events WHERE id=3").get()).toEqual({ bug_uid: "bug:L-legacy:1" });
      expect(copy.pragma("foreign_key_check")).toEqual([]);
    } finally { copy.close(); }
  });

  it("detects corruption of the schema-14 event counter instead of ignoring it", async () => {
    const source = makeSchema14();
    const before = source.serialize();
    const backup = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      const result = await backup.call(this, path, options);
      const copy = new Database(path, { fileMustExist: true });
      try { copy.prepare("UPDATE sqlite_sequence SET seq=1 WHERE name='bug_events'").run(); }
      finally { copy.close(); }
      return result;
    });
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("original row changed");
    expect(source.serialize()).toEqual(before);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("rejects a source that changes during backup and keeps the newly written source data", async () => {
    const source = makeSchema14(true);
    const backup = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function(this: Db, path: string, options?: Database.BackupOptions) {
      const result = await backup.call(this, path, options);
      source.prepare("INSERT INTO bug_notes VALUES ('L-legacy',1,?,'other-writer','preserve concurrent write')").run(metadataAt);
      return result;
    });
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("source changed");
    expect(source.prepare("SELECT text FROM bug_notes WHERE actor='other-writer'").get()).toEqual({ text: "preserve concurrent write" });
    expect(source.pragma("user_version", { simple: true })).toBe(14);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("rejects a claimed schema-14 source without its required objects", async () => {
    const source = makeLegacy();
    source.pragma("user_version = 14");
    const before = source.serialize();
    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true })).rejects.toThrow("missing required schema objects");
    expect(source.serialize()).toEqual(before);
    expect(existsSync(destinationPath)).toBe(false);
  });

  it("does not open or upgrade a schema-14 file in place", () => {
    makeSchema14().close(); legacy = undefined;
    const before = readFileSync(sourcePath);
    expect(() => openDb(sourcePath)).toThrow("unsupported schema version 14");
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    expect(existsSync(`${sourcePath}-wal`)).toBe(false);
    expect(existsSync(`${sourcePath}-shm`)).toBe(false);
  });

  it.each(["missing", "empty"])("requires an existing initialized explicit %s target when only the schema-14 default exists", kind => {
    const home = join(work, "home");
    const directory = join(home, ".ledger");
    mkdirSync(directory, { recursive: true });
    const oldDefault = join(directory, "ledger-v14.db");
    writeFileSync(oldDefault, "valuable old data");
    vi.stubEnv("HOME", home);
    expect(() => assertSafeDefaultSelection(undefined, false)).toThrow("LEDGER_DB explicitly");
    const options = assertSafeDefaultSelection(undefined, true);
    expect(options).toEqual({ initialize: false });
    if (kind === "empty") writeFileSync(destinationPath, "");
    expect(() => openDb(destinationPath, options)).toThrow(kind === "empty" ? "empty" : "does not exist");
    expect(readFileSync(oldDefault, "utf8")).toBe("valuable old data");
    if (kind === "empty") expect(readFileSync(destinationPath)).toHaveLength(0);
    else expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(`${destinationPath}-wal`)).toBe(false);
    expect(existsSync(`${destinationPath}-shm`)).toBe(false);
    expect(existsSync(join(directory, `ledger-v${SCHEMA_VERSION}.db`))).toBe(false);
  });
});
