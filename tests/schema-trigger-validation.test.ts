import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, SCHEMA_VERSION, assertCurrentSchema,
  assertSchema13, assertSchema14, assertSchema15, assertSchema16, assertSchema17, assertSchema18, assertSchema19, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb, type Db,
} from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string;
let sourcePath: string;
let destinationPath: string;
let connection: Db | undefined;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-trigger-schema-")));
  sourcePath = join(work, "source.db");
  destinationPath = join(work, "destination", "copy.db");
});
afterEach(() => {
  if (connection?.open) connection.close();
  connection = undefined;
  rmSync(work, { recursive: true, force: true });
});

type SchemaVersion = 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20;

function schema(version: SchemaVersion): Db {
  if (version === SCHEMA_VERSION) return openDb(sourcePath);
  const db = new Database(sourcePath);
  db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
  if (version >= 14) db.exec(ADDITIONS_13_TO_14);
  if (version >= 15) db.exec(ADDITIONS_14_TO_15);
  if (version >= 16) migrateDuplicateEdgesToUid(db);
  if (version >= 17) db.exec(ADDITIONS_16_TO_17);
  if (version >= 18) db.exec(ADDITIONS_17_TO_18);
  if (version === 19) {
    db.pragma("foreign_keys = OFF");
    migrateQueueItemsToParking(db);
    db.exec(ADDITIONS_18_TO_19);
    db.pragma("foreign_keys = ON");
  }
  db.pragma(`user_version = ${version}`);
  return db;
}

function validate(db: Db, version: SchemaVersion): void {
  if (version === 13) assertSchema13(db, sourcePath);
  else if (version === 14) assertSchema14(db, sourcePath);
  else if (version === 15) assertSchema15(db, sourcePath);
  else if (version === 16) assertSchema16(db, sourcePath);
  else if (version === 17) assertSchema17(db, sourcePath);
  else if (version === 18) assertSchema18(db, sourcePath);
  else if (version === 19) assertSchema19(db, sourcePath);
  else assertCurrentSchema(db, sourcePath);
}

function noOp(db: Db, name: string, table: string): void {
  db.exec(`DROP TRIGGER "${name}";
    CREATE TRIGGER "${name}" AFTER INSERT ON "${table}" BEGIN SELECT 1; END;`);
}

const owned = {
  13: ["bugs_safe_seq_insert", "bugs_safe_seq_update"],
  14: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event"],
  15: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event", "bugs_initialize_uid"],
  16: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event", "bugs_initialize_uid"],
  17: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event", "bugs_initialize_uid"],
  18: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event", "bugs_initialize_uid"],
  19: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event", "bugs_initialize_uid"],
  20: ["bugs_safe_seq_insert", "bugs_safe_seq_update", "bugs_filed_event", "bugs_resolution_event", "bugs_initialize_uid", "bug_notes_initialize_id"],
} as const;

function formattingVariant(sql: string, name: string): string {
  const fragments = sql.split(/('(?:''|[^'])*')/g);
  let formatted = fragments.map((fragment, index) => index % 2 === 0 ? fragment.toLowerCase() : fragment).join("");
  formatted = formatted.replace(new RegExp(`^create\\s+trigger\\s+${name}`), `create /* owned trigger formatting */ trigger "${name}"`);
  formatted = formatted.replace(/\bon\s+(bugs|edit_log)\b/, (_match, table: string) => `on [${table}]`);
  formatted = formatted.replace(/\bnew\.([a-z_][a-z0-9_]*)/g, (_match, column: string) => `new.\`${column}\``);
  return formatted.replace(/\bbegin\b/, "\n-- body formatting\nbegin");
}

describe("Ledger-owned trigger definitions", () => {
  it.each([
    { version: 13 as const, trigger: "bugs_safe_seq_insert", table: "bugs" },
    { version: 14 as const, trigger: "bugs_resolution_event", table: "edit_log" },
    { version: 15 as const, trigger: "bugs_resolution_event", table: "edit_log" },
  ])("rejects a same-named no-op trigger in schema $version before copy-upgrade creates a destination", async ({ version, trigger, table }) => {
    const db = schema(version); connection = db;
    db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES ('L-kept','kept',?,'kept','2026-01-01T00:00:00.000Z')").run(work);
    noOp(db, trigger, table);
    expect(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(trigger))
      .toMatchObject({ type: "trigger", name: trigger, sql: expect.stringContaining("SELECT 1") });
    const rows = db.prepare("SELECT * FROM ledgers").all();
    expect(() => validate(db, version)).toThrow(`unexpected definition for required trigger ${trigger}`);
    expect(db.prepare("SELECT * FROM ledgers").all()).toEqual(rows);
    db.close(); connection = undefined;
    chmodSync(sourcePath, 0o640);
    const before = readFileSync(sourcePath);

    await expect(copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true }))
      .rejects.toThrow(`unexpected definition for required trigger ${trigger}`);
    expect(existsSync(dirname(destinationPath))).toBe(false);
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
    const unchanged = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try { expect(unchanged.prepare("SELECT * FROM ledgers").all()).toEqual(rows); }
    finally { unchanged.close(); }
  });

  it("rejects a same-named no-op trigger before current-schema startup changes the file", () => {
    const db = schema(SCHEMA_VERSION); connection = db;
    db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES ('L-kept','kept',?,'kept','2026-01-01T00:00:00.000Z')").run(work);
    noOp(db, "bugs_resolution_event", "edit_log");
    expect(db.prepare("SELECT type,name FROM sqlite_schema WHERE type='trigger' AND name='bugs_resolution_event'").get())
      .toEqual({ type: "trigger", name: "bugs_resolution_event" });
    db.close(); connection = undefined;
    chmodSync(sourcePath, 0o640);
    const before = readFileSync(sourcePath);

    expect(() => openDb(sourcePath, { initialize: false }))
      .toThrow("unexpected definition for required trigger bugs_resolution_event");
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(statSync(sourcePath).mode & 0o777).toBe(0o640);
  });

  it.each([13, 14, 15, 16, 17, 18, 19, SCHEMA_VERSION] as const)("accepts formatting and identifier quoting changes plus unrelated schema objects in schema %s", version => {
    const db = schema(version); connection = db;
    for (const name of owned[version]) {
      const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name) as { sql: string };
      db.exec(`DROP TRIGGER "${name}"; ${formattingVariant(row.sql, name)};`);
    }
    db.exec(`ALTER TABLE ledgers ADD COLUMN user_extra TEXT;
      CREATE TABLE user_trigger_data (value TEXT);
      CREATE TRIGGER user_extra_trigger AFTER INSERT ON user_trigger_data BEGIN SELECT NEW.value; END;`);

    expect(() => validate(db, version)).not.toThrow();
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name='user_extra_trigger'").get())
      .toEqual({ name: "user_extra_trigger" });
    expect(db.prepare("PRAGMA table_info(ledgers)").all()).toContainEqual(expect.objectContaining({ name: "user_extra" }));
    if (version === SCHEMA_VERSION) {
      db.close(); connection = undefined;
      const reopened = openDb(sourcePath, { initialize: false });
      try { expect(() => assertCurrentSchema(reopened, sourcePath)).not.toThrow(); }
      finally { reopened.close(); }
    }
  });

  it("does not normalize changed string-literal contents", () => {
    const db = schema(13); connection = db;
    const name = "bugs_safe_seq_insert";
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name) as { sql: string };
    const changed = row.sql.replace("'bug seq is outside the JavaScript safe-integer range'", "'bug seq is outside the javascript safe-integer range'");
    expect(changed).not.toBe(row.sql);
    db.exec(`DROP TRIGGER "${name}"; ${changed};`);
    expect(() => assertSchema13(db, sourcePath)).toThrow(`unexpected definition for required trigger ${name}`);
  });
});
