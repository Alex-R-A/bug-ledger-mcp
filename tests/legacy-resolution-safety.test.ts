import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { closeLedger, ledgerDetail, projectSummary, remainingWork, summarizeLedgers } from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

it("does not count or seal an upgraded bug with an unknown resolution", async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-resolution-safety-")));
  const sourcePath = join(work, "source.db"), destination = join(work, "copy.db");
  const source = new Database(sourcePath);
  const schema = readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8")
    .replace("resolution TEXT NOT NULL DEFAULT 'open' CHECK (resolution IN ('open','fixed','already_fixed','wont_fix'))",
      "resolution TEXT NOT NULL DEFAULT 'open'");
  source.exec(schema);
  const at = "2026-01-01T00:00:00.000Z";
  for (const [id, key] of [["L-bad", "bad"], ["L-good", "good"]]) {
    source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)").run(id, key, work, id, at);
  }
  const insert = source.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at,resolution)
    VALUES(?,1,'finding','path','invariant','failure','evidence','{}','fix','low','high','[]','fixture',?,?)`);
  insert.run("L-bad", at, "investigating");
  insert.run("L-good", at, "fixed");
  expect(source.pragma("foreign_key_check")).toEqual([]);
  source.close();
  expect(await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true })).toMatchObject({ source_version: 13 });
  const db = openDb(destination, { initialize: false });
  try {
    const invalid = expect.objectContaining({ code: "INVALID_STORED_DATA", field: "resolution",
      extra: expect.objectContaining({ ledger_id: "L-bad", bug_id: "B-001" }) });
    expect(() => ledgerDetail(db, { ledger_id: "L-bad" })).toThrowError(invalid);
    expect(() => remainingWork(db, { ledger_id: "L-bad" })).toThrowError(invalid);
    expect(() => projectSummary(db, { project_key: "bad" })).toThrowError(invalid);
    expect(() => summarizeLedgers(db, { ledger_ids: ["L-bad"] })).toThrowError(invalid);
    expect(() => closeLedger(db, { ledger_id: "L-bad" })).toThrowError(invalid);
    expect(db.prepare("SELECT status FROM ledgers WHERE id='L-bad'").get()).toEqual({ status: "open" });
    expect(remainingWork(db, { ledger_id: "L-bad", kind: "task" }).total).toBe(0);
    expect(summarizeLedgers(db, { ledger_ids: ["L-good"] }).counts).toMatchObject({ total: 1, closed: 1, fixed: 1 });
    expect(closeLedger(db, { ledger_id: "L-good" }).status).toBe("closed");
  } finally { db.close(); }
});
