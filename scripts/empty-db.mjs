#!/usr/bin/env node
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const usage = `Usage: npm run db:empty -- --confirm-empty /absolute/path/to/ledger.db
Deletes Ledger records from this database. Stop writers and verify a backup first.`;
const rebuild = process.argv[2] === "--build";
const [confirmation, requestedPath, ...extra] = process.argv.slice(rebuild ? 3 : 2);
if (confirmation === "--help" || confirmation === "-h") {
  console.log(usage);
  process.exit(0);
}
if (confirmation !== "--confirm-empty" || !requestedPath || extra.length > 0) {
  console.error(usage);
  process.exit(2);
}
if (!isAbsolute(requestedPath) || !existsSync(requestedPath)) {
  console.error("db:empty requires an absolute path to an existing database.");
  process.exit(2);
}
if (rebuild) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./build.mjs", import.meta.url))], { stdio: ["ignore", 2, 2] });
  if (result.status !== 0) {
    console.error("db:empty: build failed. No reset attempted.");
    process.exit(1);
  }
}

const tables = [
  "mcp_feedback_history", "mcp_feedback", "project_notes", "project_links", "project_ledgers", "projects",
  "operation_receipts",
  // The active item-to-claim reference is deferred until both tables are empty.
  "queue_claims", "queue_items", "queues",
  "bug_references", "record_links", "ledger_notes", "bug_move_aliases", "attachments", "bug_events", "work_events",
  "list_items", "lists", "edit_log", "bug_notes", "bug_locations", "bugs", "scan_targets", "ledgers",
];
let db;
try {
  const { canonicalDbPath, openDb } = await import("../dist/db.js");
  const dbPath = canonicalDbPath(requestedPath);
  db = openDb(dbPath, { initialize: false });
  const counts = db.transaction(() => {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    for (const table of ["ledger_record_notes", "ledger_project_note_receipts", "ledger_scan_fingerprints"]) {
      if (exists.get(table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
        throw new Error(`Reset refused because ${table} contains data that would lose its owner. No rows were deleted.`);
      }
    }
    if (exists.get("ledger_queue_results")) tables.unshift("ledger_queue_results");
    const deletedLedgers = db.prepare("SELECT COUNT(*) AS count FROM ledgers").get().count;
    const deletedBugs = db.prepare("SELECT COUNT(*) AS count FROM bugs").get().count;
    for (const table of tables) db.prepare(`DELETE FROM ${table}`).run();
    for (const table of tables) {
      if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
        throw new Error(`Ledger reset left rows in ${table}. The reset was rolled back.`);
      }
    }
    return { deletedLedgers, deletedBugs };
  }).immediate();
  let checkpointError;
  try {
    const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)");
    if (checkpoint.busy !== 0) checkpointError = "The WAL checkpoint was busy.";
  } catch (error) {
    checkpointError = error instanceof Error ? error.message : String(error);
  }
  console.log(JSON.stringify({
    database: dbPath,
    deleted_ledgers: counts.deletedLedgers,
    deleted_bugs: counts.deletedBugs,
    status: "empty",
    checkpoint: checkpointError === undefined ? "complete" : "pending",
    ...(checkpointError === undefined ? {} : {
      checkpoint_error: checkpointError,
      checkpoint_recovery: "The reset committed. After readers release the database, run PRAGMA wal_checkpoint(TRUNCATE) on this database; do not repeat the reset.",
    }),
  }));
  if (checkpointError !== undefined) process.exitCode = 1;
} catch (error) {
  if (error instanceof AggregateError) throw error;
  console.error("db:empty: " + error.message);
  process.exitCode = 1;
} finally {
  db?.close();
}
