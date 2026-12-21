#!/usr/bin/env node
const usage = `Usage: node scripts/upgrade-db.mjs --confirm-writers-paused /absolute/current.db /absolute/new.db
In a fresh checkout, run npm ci and npm run build. Stop all writers.
Make and verify a backup with a compatible Ledger release or SQLite's
.backup to a new file. Copying just the .db can miss committed writes.
Keep the original and backup. Choose a separate new destination for the
upgrade. Use it only after the command reports success. Save copy_sha256
for switch-database --copy-sha256 and keep the new copy closed until then.
If interrupted, keep the private .ledger-upgrade-* directory, files and
sidecars. Never activate ledger.partial. Check that the original is
still current before retrying with a new destination.`;
const [confirmation, source, destination, ...extra] = process.argv.slice(2);
if (confirmation === "--help" || confirmation === "-h") {
  console.log(usage);
  process.exit(0);
}
if (confirmation !== "--confirm-writers-paused" || !source || !destination || extra.length > 0) {
  console.error(usage);
  process.exit(2);
}

try {
  const { copyUpgradeDb } = await import("../dist/upgrade.js");
  const result = await copyUpgradeDb({ source, destination, writers_paused: true });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  if (error instanceof AggregateError) throw error;
  console.error("upgrade-db: " + (error.code === "ERR_MODULE_NOT_FOUND" ? "Run npm ci and npm run build in the source checkout." : error.message));
  process.exitCode = 1;
}
