#!/usr/bin/env node
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { canonicalDbPath, openDb } from "../dist/db.js";

const [confirmation, requestedPath, ...extra] = process.argv.slice(2);
if (confirmation !== "--confirm-empty" || !requestedPath || extra.length > 0) {
  throw new Error("Usage: db:empty -- --confirm-empty /absolute/path/to/ledger.db");
}
if (!isAbsolute(requestedPath)) throw new Error("db:empty requires an absolute database path.");
if (!existsSync(requestedPath)) throw new Error(`Database does not exist at "${requestedPath}".`);

const dbPath = canonicalDbPath(requestedPath);
const db = openDb(dbPath, { initialize: false });

const tables = [
  "mcp_feedback_history", "mcp_feedback", "project_notes", "project_links", "project_ledgers", "projects",
  "operation_receipts",
  // The active item-to-claim reference is deferred until both tables are empty.
  "queue_claims", "queue_items", "queues",
  "bug_references", "record_links", "ledger_notes", "bug_move_aliases", "attachments", "bug_events", "work_events",
  "list_items", "lists", "edit_log", "bug_notes", "bug_locations", "bugs", "scan_targets", "ledgers",
];
try {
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
} finally {
  db.close();
}
