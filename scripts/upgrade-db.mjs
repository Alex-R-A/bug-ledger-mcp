#!/usr/bin/env node
import { copyUpgradeDb } from "../dist/upgrade.js";
import { SCHEMA_VERSION } from "../dist/db.js";

const [confirmation, source, destination, ...extra] = process.argv.slice(2);
if (confirmation !== "--confirm-writers-paused" || !source || !destination || extra.length > 0) {
  throw new Error(`Usage: node scripts/upgrade-db.mjs --confirm-writers-paused /absolute/current-ledger.db /absolute/new-v${SCHEMA_VERSION}.db. Activate only a copy whose command completed successfully; a schema header alone is not verification.`);
}

const result = await copyUpgradeDb({ source, destination, writers_paused: true });
process.stdout.write(`${JSON.stringify(result)}\n`);
