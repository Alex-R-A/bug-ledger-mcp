#!/usr/bin/env node
const usage = `Usage: node scripts/upgrade-db.mjs --confirm-writers-paused /absolute/current.db /absolute/new.db
Run npm run build first. Stop all writers. Choose a new destination and keep
the original. Use the copy only after the command reports success.
If interrupted, keep the files and sidecars. Check that the original is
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
