import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, ADDITIONS_19_TO_20, APPLICATION_ID, SCHEMA_VERSION, SQLITE_SIDECAR_SUFFIXES, assertCurrentSchema, assertSchema13, assertSchema14, assertSchema15, assertSchema16, assertSchema17, assertSchema18, assertSchema19, assertUpgradeBackfillsSafe, backfillLegacyProjects, canonicalDbPath, connectSqlite, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, unshadowedRowid, type Db } from "./db.js";
import { BUG_NOTE_ID_PATTERN } from "./identity.js";
import { acquireDatabaseGuard, type DatabaseGuard } from "./db-guard.js";

function entryExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function quoteIdentifier(value: string): string { return `"${value.replaceAll('"', '""')}"`; }

function comparableColumn(name: string): string {
  const column = quoteIdentifier(name);
  // Keep TEXT distinct from BLOB and compare its bytes without Unicode decoding.
  return `CASE WHEN typeof(${column})='text' THEN hex(CAST(${column} AS BLOB)) ELSE ${column} END`;
}

const ROWID_ALIASES = ["rowid", "_rowid_", "oid"];

function copiedColumnName(table: string, column: string): string {
  return table === "bugs" && column === "duplicate_of" ? "legacy_duplicate_of_seq" : column;
}

function prepareTriggerOperation(db: Db, table: string, operation: "INSERT" | "UPDATE" | "DELETE", column?: string): void {
  const target = quoteIdentifier(table);
  if (operation === "INSERT") {
    db.prepare(`EXPLAIN INSERT INTO ${target} DEFAULT VALUES`);
  } else if (operation === "DELETE") {
    db.prepare(`EXPLAIN DELETE FROM ${target}`);
  } else {
    const columns = column === undefined
      ? db.prepare(`PRAGMA table_info(${target})`).all() as { name: string }[]
      : [{ name: column }];
    const assignments = columns.map(({ name }) => {
      const column = quoteIdentifier(name);
      return `${column}=${column}`;
    });
    db.prepare(`EXPLAIN UPDATE ${target} SET ${assignments.join(", ")}`);
  }
}

function compareOriginalSchema(source: Db, destination: Db, version: number): void {
  type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };
  const query = "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE substr(name,1,7) != 'sqlite_' ORDER BY type,name";
  const originals = source.prepare(query).all() as SchemaObject[];
  const copied = new Map((destination.prepare(query).all() as SchemaObject[]).map(object => [`${object.type}:${object.name}`, object]));
  // Reproduce only the intended ALTER statements on original table DDL. This
  // keeps extra columns and custom constraints in the preservation comparison.
  const changes: Record<string, string[]> = Object.create(null);
  if (version <= 18) changes.attachments = ["ADD COLUMN metadata_json TEXT"];
  if (version <= 13) changes.bugs = ["ADD COLUMN assigned_to TEXT", "ADD COLUMN work_state TEXT", "ADD COLUMN blocking_reason TEXT"];
  if (version <= 14) {
    changes.ledgers = ["ADD COLUMN bug_prefix TEXT"];
    (changes.bugs ??= []).push("ADD COLUMN uid TEXT", "ADD COLUMN public_id TEXT");
    changes.bug_events = ["ADD COLUMN bug_uid TEXT REFERENCES bugs(uid) DEFERRABLE INITIALLY DEFERRED"];
    changes.bug_locations = ["ADD COLUMN file_hash TEXT"];
    changes.list_items = ["ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'"];
  }
  if (version <= 15) (changes.bugs ??= []).push("RENAME COLUMN duplicate_of TO legacy_duplicate_of_seq", "ADD COLUMN duplicate_of_uid TEXT DEFAULT NULL REFERENCES bugs(uid)");
  for (const [, table, change] of ADDITIONS_19_TO_20.matchAll(/ALTER TABLE (\w+) (ADD COLUMN [^;]+);/g)) {
    (changes[table] ??= []).push(change);
  }
  for (const original of originals) {
    const after = copied.get(`${original.type}:${original.name}`);
    if (!after || original.type !== after.type || original.name !== after.name || original.tbl_name !== after.tbl_name) {
      throw new Error(`An original schema object changed: ${original.type}:${original.name}.`);
    }
    // These owned definitions are verified against their explicit current DDL
    // by assertCurrentSchema. Queue extras are additionally checked below.
    if (original.type === "trigger" && version <= 14 && ["bugs_filed_event", "bugs_resolution_event"].includes(original.name)) continue;
    if (original.type === "table" && original.name === "queue_items" && version <= 18) {
      const beforeColumns = source.prepare("PRAGMA table_xinfo(queue_items)").all();
      const afterColumns = (destination.prepare("PRAGMA table_xinfo(queue_items)").all() as { name: string }[])
        .filter(column => !["parked_reason", "parked_by", "parked_at"].includes(column.name))
        .map((column, cid) => ({ ...column, cid }));
      if (!isDeepStrictEqual(beforeColumns, afterColumns)) throw new Error("Original queue_items column definitions changed.");
      continue;
    }
    let expected = original.sql;
    if (original.type === "table" && expected !== null && changes[original.name]) {
      const reference = connectSqlite(":memory:");
      try {
        reference.exec(expected);
        for (const change of changes[original.name]) reference.exec(`ALTER TABLE ${quoteIdentifier(original.name)} ${change}`);
        expected = (reference.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(original.name) as { sql: string }).sql;
      } finally { reference.close(); }
    }
    if (expected !== after.sql) throw new Error(`An original schema object changed: ${original.type}:${original.name}.`);
  }
  // A preserved view can become ambiguous or otherwise invalid after columns
  // are added. Prepare only views that were readable on the source; do not run
  // them or claim that compiling proves identical results.
  for (const view of originals.filter(object => object.type === "view")) {
    const query = `SELECT * FROM ${quoteIdentifier(view.name)} LIMIT 0`;
    try { source.prepare(query); }
    catch (error) {
      if (!(error instanceof Database.SqliteError) || error.code !== "SQLITE_ERROR") throw error;
      continue;
    }
    try { destination.prepare(query); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Preserved view ${quoteIdentifier(view.name)} is incompatible with the upgraded database: ${detail}`, { cause: error });
    }
  }
  // An unchanged trigger definition can stop compiling after an ALTER TABLE.
  // Compare against the source, since a view may allow only one DML operation.
  const triggerTables = new Set(originals.filter(object => object.type === "trigger").map(trigger => trigger.tbl_name));
  for (const table of triggerTables) {
    const checkOperation = (operation: "INSERT" | "UPDATE" | "DELETE", column?: string) => {
      try {
        prepareTriggerOperation(source, table, operation, column);
      } catch (error) {
        if (!(error instanceof Database.SqliteError) || error.code !== "SQLITE_ERROR") throw error;
        return;
      }
      try {
        prepareTriggerOperation(destination, table, operation, column === undefined ? undefined : copiedColumnName(table, column));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const updateTarget = column === undefined ? "" : ` (updating ${quoteIdentifier(column)})`;
        throw new Error(`Preserved triggers on "${table}" are incompatible with the upgraded database for ${operation}: ${detail}${updateTarget}`, { cause: error });
      }
    };
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) checkOperation(operation);

    // An unrelated broken UPDATE OF trigger can make the combined source
    // statement fail. Compare each originally writable target independently.
    const target = quoteIdentifier(table);
    let columns: { name: string; hidden: number }[];
    try {
      columns = source.prepare(`PRAGMA table_xinfo(${target})`).all() as typeof columns;
    } catch (error) {
      if (!(error instanceof Database.SqliteError) || error.code !== "SQLITE_ERROR") throw error;
      continue;
    }
    const layout = source.prepare(`PRAGMA main.table_list(${target})`).get() as { type: string; wr: number } | undefined;
    const updateTargets = columns.filter(column => column.hidden === 0).map(column => column.name);
    if (layout?.type === "table" && layout.wr === 0) {
      const declared = new Set(columns.map(column => column.name.toLowerCase()));
      updateTargets.push(...ROWID_ALIASES.filter(alias => !declared.has(alias)));
    }
    for (const column of updateTargets) checkOperation("UPDATE", column);
  }
}

function compareOriginalRows(source: Db, destination: Db): { tables: number; rows: number } {
  const tables = source.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .all() as { name: string }[];
  const tableLayouts = new Map((source.pragma("main.table_list") as { name: string; wr: number }[])
    .map(table => [table.name, table.wr]));
  let rows = 0;
  for (const table of tables) {
    const columns = source.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table.name)})`).all() as { name: string; pk: number }[];
    const withoutRowid = tableLayouts.get(table.name) === 1;
    const rowidName = ROWID_ALIASES.find(name => !columns.some(column => column.name.toLowerCase() === name));
    if (!withoutRowid && !rowidName) throw new Error(`Cannot verify rowids in original table "${table.name}": every rowid alias is shadowed.`);
    const rowid = withoutRowid ? "" : `${rowidName}, `;
    const order = withoutRowid
      ? columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => quoteIdentifier(column.name)).join(", ")
      : rowidName!;
    // Verify existing counters, including deleted highs. A new Ledger table
    // may acquire a counter, but an existing table must not acquire its first.
    const sequenceNames = table.name === "sqlite_sequence"
      ? (source.prepare("SELECT name FROM sqlite_sequence").all() as { name: string }[]).map(row => row.name)
      : [];
    if (table.name === "sqlite_sequence") {
      const existingCounters = new Set(sequenceNames);
      const originalTables = new Set(tables.map(({ name }) => name));
      for (const { name } of destination.prepare("SELECT name FROM sqlite_sequence").iterate() as Iterable<{ name: string }>) {
        if (originalTables.has(name) && !existingCounters.has(name)) {
          throw new Error(`A counter appeared for original table ${quoteIdentifier(name)} during upgrade.`);
        }
      }
    }
    const where = table.name !== "sqlite_sequence" ? "" : sequenceNames.length === 0
      ? " WHERE 0" : ` WHERE name IN (${sequenceNames.map(() => "?").join(",")})`;
    const originalColumns = columns.map(column => comparableColumn(column.name)).join(", ");
    const destinationColumns = columns.map(column => comparableColumn(copiedColumnName(table.name, column.name))).join(", ");
    const from = `FROM ${quoteIdentifier(table.name)}${where} ORDER BY ${order}`;
    const before = source.prepare(`SELECT ${rowid}${originalColumns} ${from}`).raw().safeIntegers().iterate(...sequenceNames);
    const after = destination.prepare(`SELECT ${rowid}${destinationColumns} ${from}`).raw().safeIntegers().iterate(...sequenceNames);
    try {
      for (;;) {
        const left = before.next();
        const right = after.next();
        if (left.done || right.done) {
          if (left.done !== right.done) throw new Error(`Row count changed in original table "${table.name}".`);
          break;
        }
        if (!isDeepStrictEqual(left.value, right.value)) throw new Error(`An original row changed in table "${table.name}".`);
        rows++;
      }
    } finally {
      before.return?.();
      after.return?.();
    }
  }
  return { tables: tables.length, rows };
}

function backfillBugEvents(db: Db): number {
  // Source tables have no shared sequence. Seed filings before their edits,
  // then preserve log insertion order even when the recorded clock regresses.
  const bugRowid = unshadowedRowid(db, "bugs"), editRowid = unshadowedRowid(db, "edit_log");
  if (!bugRowid || !editRowid) throw new Error("Cannot backfill bug history without accessible physical rowids in bugs and edit_log.");
  const result = db.prepare(`
    INSERT INTO bug_events (ledger_id, bug_seq, event_type, at, actor_id, old_resolution, new_resolution)
    SELECT ledger_id, bug_seq, event_type, at, actor_id, old_resolution, new_resolution FROM (
      SELECT ledger_id, seq AS bug_seq, 'filed' AS event_type, created_at AS at,
        reporter_actor AS actor_id, NULL AS old_resolution, NULL AS new_resolution,
        0 AS source_kind, ${bugRowid} AS source_rowid
      FROM bugs
      UNION ALL
      SELECT ledger_id, bug_seq, CASE WHEN new_value='open' THEN 'reopened' ELSE 'resolved' END,
        at, actor, old_value, new_value, 1, ${editRowid}
      FROM edit_log
      WHERE field='resolution'
        AND old_value IN ('open','fixed','already_fixed','wont_fix')
        AND new_value IN ('open','fixed','already_fixed','wont_fix')
        AND old_value != new_value
    ) ORDER BY source_kind, source_rowid, ledger_id, bug_seq
  `).run();
  return result.changes;
}

export function assertUpgradeSource(source: Db, sourcePath: string): number {
  const sourceVersion = source.pragma("user_version", { simple: true }) as number;
  if (sourceVersion === 13) assertSchema13(source, sourcePath);
  else if (sourceVersion === 14) assertSchema14(source, sourcePath);
  else if (sourceVersion === 15) assertSchema15(source, sourcePath);
  else if (sourceVersion === 16) assertSchema16(source, sourcePath);
  else if (sourceVersion === 17) assertSchema17(source, sourcePath);
  else if (sourceVersion === 18) assertSchema18(source, sourcePath);
  else if (sourceVersion === 19) assertSchema19(source, sourcePath);
  else throw new Error(`The upgrade source has unsupported schema version ${sourceVersion}; only identified Ledger schemas 13 through 19 can be upgraded to ${SCHEMA_VERSION}.`);
  return sourceVersion;
}

function fileDigest(fd: number): string {
  const hash = createHash("sha256"), bytes = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    const size = readSync(fd, bytes);
    if (!size) return hash.digest("hex");
    hash.update(bytes.subarray(0, size));
  }
}

// The callback must be synchronous. Keep both writer reservations and file
// identity guards until the settings have either been verified or rolled back.
export function withVerifiedSwitch(args: {
  source: string; destination: string; copy_sha256?: string; apply: boolean;
}, update: (checkPaths: () => void) => number): number {
  const from = canonicalDbPath(args.source), to = canonicalDbPath(args.destination);
  if (from === to) throw new Error("Choose a separate verified copy.");
  const guarded = (path: string, use: (db: Db, guard: DatabaseGuard) => number) => {
    const guard = acquireDatabaseGuard(path, args.apply);
    let db: Db | undefined;
    try {
      guard.assertPath();
      db = connectSqlite(path, { fileMustExist: true, readonly: !args.apply });
      guard.assertPath();
      db.exec(args.apply ? "BEGIN IMMEDIATE" : "BEGIN");
      return use(db, guard);
    } finally {
      try { db?.close(); } finally { guard.release(); }
    }
  };
  // Closing any descriptor for an open SQLite file can release process-wide
  // locks. Keep this descriptor until both SQLite connections have closed.
  const fd = args.copy_sha256 ? openSync(to, "r") : undefined;
  try {
    return guarded(from, (source, sourceGuard) => guarded(to, (destination, destinationGuard) => {
      const version = source.pragma("user_version", { simple: true });
      assertCurrentSchema(destination, to);
      if (version === SCHEMA_VERSION) {
        assertCurrentSchema(source, from);
        const schema = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name";
        if (!isDeepStrictEqual(source.prepare(schema).all(), destination.prepare(schema).all())) {
          throw new Error("Schema objects differ. Use a fresh identical database copy.");
        }
      } else {
        assertUpgradeSource(source, from);
        if (fd === undefined) throw new Error("Pass --copy-sha256 with copy_sha256 from the successful copy upgrade.");
        compareOriginalSchema(source, destination, version as number);
      }
      if (fd !== undefined) {
        const opened = fstatSync(fd, { bigint: true }), current = statSync(to, { bigint: true });
        if (opened.dev !== current.dev || opened.ino !== current.ino ||
            SQLITE_SIDECAR_SUFFIXES.some(suffix => entryExists(to + suffix)) || fileDigest(fd) !== args.copy_sha256) {
          throw new Error("The upgraded copy changed or has SQLite sidecars. Preserve both databases and inspect them before retrying.");
        }
      }
      compareOriginalRows(source, destination);
      for (const db of [source, destination]) {
        if (db.pragma("integrity_check", { simple: true }) !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
          throw new Error("Database integrity or foreign key check failed.");
        }
      }
      const checkPaths = () => { sourceGuard.assertPath(); destinationGuard.assertPath(); };
      checkPaths();
      return update(checkPaths);
    }));
  } finally { if (fd !== undefined) closeSync(fd); }
}

// Work in a private directory on the destination filesystem. Only a closed,
// verified database can become visible at the requested path.
export async function copyUpgradeDb(args: { source: string; destination: string; writers_paused: boolean }) {
  if (args.writers_paused !== true) throw new Error("Confirm that every Ledger writer is paused before upgrading a copy.");
  const sourcePath = canonicalDbPath(args.source);
  const finalPath = canonicalDbPath(args.destination);
  let destinationPath = finalPath;
  let staging: string | undefined;
  let published = false;
  if (sourcePath === destinationPath) throw new Error("The upgrade destination must differ from the source.");
  const sourceIdentity = statSync(sourcePath);
  if (!sourceIdentity.isFile()) throw new Error("The upgrade source must be an existing database file.");
  if (sourceIdentity.nlink !== 1) throw new Error("The upgrade source has multiple hard links. Stop all writers and inspect the source and its sidecars before proceeding; different names can use different WALs.");
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
    if (entryExists(`${destinationPath}${suffix}`)) {
      throw new Error(`Upgrade destination already exists: "${destinationPath}${suffix}". Keep the file and its SQLite sidecars. Do not activate an interrupted or unverified copy. If the original is still current, retry with a new destination.`);
    }
  }

  let source: Db | undefined;
  let destination: Db | undefined;
  let sourceVersion: number;
  let createdIdentity: ReturnType<typeof statSync> | undefined;
  let createdDestination = false;
  let descriptor: number | undefined;
  let sourceGuard: DatabaseGuard | undefined;
  let destinationGuard: DatabaseGuard | undefined;
  let terminalError: unknown;
  let caught = false;
  let result: { source: string; destination: string; source_version: number; schema_version: number;
    verified_tables: number; verified_rows: number; backfilled_events: number; copy_sha256: string } | undefined;
  const secondaryErrors: unknown[] = [];
  const assertDestinationIdentity = (actual = lstatSync(destinationPath), links = 1): void => {
    if (!createdIdentity || !actual.isFile() || actual.nlink !== links || actual.dev !== createdIdentity.dev || actual.ino !== createdIdentity.ino) {
      throw new Error("The upgrade destination's creation identity cannot be verified; it may have been replaced. Do not activate it.");
    }
  };
  const finishFile = (operation: () => void): void => {
    let failed = false;
    let failure: unknown;
    try { operation(); }
    catch (error) { failed = true; failure = error; }
    finally {
      try { closeSync(descriptor!); descriptor = undefined; }
      catch (error) {
        if (failed) secondaryErrors.push(error);
        else { failed = true; failure = error; }
      }
    }
    if (failed) throw failure;
  };
  try {
    sourceGuard = acquireDatabaseGuard(sourcePath);
    sourceGuard.assertPath();
    source = connectSqlite(sourcePath, { readonly: true, fileMustExist: true });
    sourceGuard.assertPath();
    const dataVersion = source.pragma("data_version", { simple: true });
    source.exec("BEGIN");
    sourceVersion = assertUpgradeSource(source, sourcePath);
    if (!unshadowedRowid(source, "edit_log")) throw new Error("Cannot upgrade: edit_log has no accessible physical rowid for bug history.");
    assertUpgradeBackfillsSafe(source, sourceVersion);
    mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
    staging = mkdtempSync(join(dirname(finalPath), ".ledger-upgrade-"));
    destinationPath = join(staging, "ledger.partial");
    descriptor = openSync(destinationPath, "wx", 0o600);
    createdDestination = true;
    finishFile(() => { createdIdentity = fstatSync(descriptor!); });
    assertDestinationIdentity();
    destinationGuard = acquireDatabaseGuard(destinationPath);
    destinationGuard.assertPath();
    await source.backup(destinationPath, { progress: () => 1024 });
    assertDestinationIdentity();

    destination = connectSqlite(destinationPath, { fileMustExist: true });
    assertDestinationIdentity();
    destination.pragma("journal_mode = DELETE");
    // Rebuilding queue_items temporarily removes the parent of queue_claims.
    // This connection-only setting must change before the transaction begins.
    destination.pragma("foreign_keys = OFF");
    let eventCount = 0;
    destination.transaction(() => {
      if (sourceVersion === 13) {
        destination!.exec(ADDITIONS_13_TO_14);
        eventCount = backfillBugEvents(destination!);
      }
      if (sourceVersion <= 14) destination!.exec(ADDITIONS_14_TO_15);
      if (sourceVersion <= 15) migrateDuplicateEdgesToUid(destination!);
      if (sourceVersion <= 16) destination!.exec(ADDITIONS_16_TO_17);
      if (sourceVersion <= 17) destination!.exec(ADDITIONS_17_TO_18);
      if (sourceVersion <= 18) {
        migrateQueueItemsToParking(destination!);
        destination!.exec(ADDITIONS_18_TO_19);
        backfillLegacyProjects(destination!);
      }
      destination!.exec(ADDITIONS_19_TO_20);
      for (const noteId of destination!.prepare("SELECT note_id FROM bug_notes").pluck().iterate()) {
        if (typeof noteId !== "string" || !BUG_NOTE_ID_PATTERN.test(noteId)) {
          throw new Error("The upgraded database contains a bug note without a valid generated note ID.");
        }
      }
      destination!.pragma(`user_version = ${SCHEMA_VERSION}`);
    }).immediate();
    destination.pragma("foreign_keys = ON");
    if (destination.pragma("application_id", { simple: true }) !== APPLICATION_ID) throw new Error("The upgraded database has the wrong application identity.");
    assertCurrentSchema(destination, destinationPath);
    const integrity = destination.pragma("integrity_check") as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") throw new Error("The upgraded database failed integrity_check.");
    if ((destination.pragma("foreign_key_check") as unknown[]).length !== 0) throw new Error("The upgraded database contains foreign-key violations.");
    compareOriginalSchema(source, destination, sourceVersion);
    const verified = compareOriginalRows(source, destination);
    assertDestinationIdentity();
    source.exec("ROLLBACK");
    if (source.pragma("data_version", { simple: true }) !== dataVersion) throw new Error("The source changed during the upgrade. Pause every writer and retry with a new destination.");
    const finalSourceIdentity = statSync(sourcePath);
    if (finalSourceIdentity.dev !== sourceIdentity.dev || finalSourceIdentity.ino !== sourceIdentity.ino || finalSourceIdentity.mode !== sourceIdentity.mode || finalSourceIdentity.nlink !== 1) {
      throw new Error("The source file or its permissions changed during the upgrade.");
    }
    destination.close();
    destination = undefined;
    source.close();
    source = undefined;
    let copyHash = "";
    descriptor = openSync(destinationPath, "r");
    finishFile(() => {
      assertDestinationIdentity(fstatSync(descriptor!));
      assertDestinationIdentity();
      fsyncSync(descriptor!);
      copyHash = fileDigest(descriptor!);
    });
    destinationGuard.release();
    destinationGuard = undefined;
    if (SQLITE_SIDECAR_SUFFIXES.some(suffix => entryExists(destinationPath + suffix) || entryExists(finalPath + suffix))) {
      throw new Error("SQLite sidecars appeared during the upgrade. Keep the files and inspect both paths.");
    }
    // link provides exclusive creation, unlike rename. An interruption before
    // unlink leaves two names and the normal database guard rejects both.
    assertDestinationIdentity();
    linkSync(destinationPath, finalPath);
    published = true;
    assertDestinationIdentity(lstatSync(finalPath), 2);
    assertDestinationIdentity(lstatSync(destinationPath), 2);
    if (SQLITE_SIDECAR_SUFFIXES.some(suffix => entryExists(finalPath + suffix))) {
      throw new Error("SQLite sidecars appeared during publication.");
    }
    unlinkSync(destinationPath);
    createdDestination = false;
    destinationPath = finalPath;
    rmdirSync(staging);
    staging = undefined;
    // Sync the directory entry as well as the file. This relies on the host
    // filesystem honoring fsync; it is not a cross-platform crash guarantee.
    descriptor = openSync(dirname(destinationPath), "r");
    finishFile(() => { fsyncSync(descriptor!); });
    // Filename checks detect retained replacements; they cannot make SQLite's
    // native filename opens atomic against concurrent filesystem changes.
    assertDestinationIdentity();
    result = {
      source: sourcePath, destination: destinationPath, source_version: sourceVersion, schema_version: SCHEMA_VERSION,
      verified_tables: verified.tables, verified_rows: verified.rows, backfilled_events: eventCount, copy_sha256: copyHash,
    };
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); descriptor = undefined; }
      catch (cleanupError) { secondaryErrors.push(cleanupError); }
    }
    for (const connection of [destination, source]) {
      try { connection?.close(); }
      catch (cleanupError) { secondaryErrors.push(cleanupError); }
    }
    let retained = published;
    // The guard can remove its marker only while the closed destination still
    // exists at the guarded identity. Release it before deleting a failed copy.
    if (destinationGuard && !destination?.open) {
      try { destinationGuard.release(); destinationGuard = undefined; }
      catch (cleanupError) { retained = true; secondaryErrors.push(cleanupError); }
    }
    if (destination?.open) retained = true;
    if (createdDestination && !retained) {
      try {
        // No creation identity was captured for SQLite-managed sidecars. If
        // closing SQLite left any behind, retain the copy for manual review.
        if (SQLITE_SIDECAR_SUFFIXES.some(suffix => entryExists(`${destinationPath}${suffix}`))) {
          throw new Error("Unverified SQLite sidecars remain beside the destination.");
        }
        assertDestinationIdentity();
        unlinkSync(destinationPath);
      } catch (cleanupError) {
        const code = (cleanupError as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          retained = true;
          secondaryErrors.push(cleanupError);
        }
      }
    }
    if (staging && !retained) {
      try { rmdirSync(staging); }
      catch (cleanupError) { retained = true; secondaryErrors.push(cleanupError); }
    }
    caught = true;
    terminalError = retained || secondaryErrors.length > 0
      ? new AggregateError([error, ...secondaryErrors], retained
        ? `Upgrade failed; destination retained or could not be verified for cleanup: "${finalPath}". Inspect "${staging ?? finalPath}". Do not activate it.`
        : `Upgrade failed; additional resource cleanup errors occurred for "${destinationPath}".`)
      : error;
  }
  const failures: unknown[] = [];
  for (const [guard, connection] of [[destinationGuard, destination], [sourceGuard, source]] as const) {
    if (!guard) continue;
    if (connection?.open) { failures.push(new Error("A database connection remains open; its identity guard is retained until process exit.")); continue; }
    try { guard.release(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(caught ? [terminalError, ...failures] : failures,
    `Database upgrade identity-guard cleanup failed for "${finalPath}". A file may be retained at "${destinationPath}". Do not activate it without review.`);
  if (caught) throw terminalError;
  return result!;
}
