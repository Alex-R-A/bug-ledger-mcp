import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, migrateDuplicateEdgesToUid, openDb } from "../src/db.js";
import { ledgerDetail, listBugs } from "../src/ops.js";
import { getCompactBugs } from "../src/compact-reads.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

it("compares verifier names literally after upgrading a NOCASE verifier column", async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-verifier-collation-")));
  const sourcePath = join(work, "source.db"), destination = join(work, "copy.db");
  const source = new Database(sourcePath);
  const schema = readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8")
    .replace("verifier_actor TEXT,", "verifier_actor TEXT COLLATE NOCASE,");
  source.exec(schema);
  const at = "2026-01-01T00:00:00.000Z";
  source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES('L','test',?,'test',?)").run(work, at);
  const insert = source.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at,verdict,verifier_actor)
    VALUES('L',?,'finding','path','invariant','failure','evidence','{}','fix','low','high','[]','AuditBot',?,'confirmed',?)`);
  for (const [seq, verifier] of [[1, "auditbot"], [2, "AuditBot"], [3, "Other"]] as const) insert.run(seq, at, verifier);
  source.exec(ADDITIONS_13_TO_14); source.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(source);
  source.exec(ADDITIONS_16_TO_17); source.pragma("user_version=17");
  expect(source.pragma("integrity_check", { simple: true })).toBe("ok");
  source.close();
  expect(await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true })).toMatchObject({ source_version: 17 });
  const db = openDb(destination, { initialize: false });
  try {
    expect(listBugs(db, { ledger_id: "L", self_verified: true }).bugs.map(b => b.bug_id)).toEqual(["B-002"]);
    expect(listBugs(db, { ledger_id: "L", self_verified: false }).bugs.map(b => b.bug_id)).toEqual(["B-003", "B-001"]);
    const result = searchCompactBugs(db, { ledger_ids: ["L"], fields: ["self_verified"] });
    expect(result.bugs.map(b => [b.kind, b.bug_id, b.kind === "record" ? b.self_verified : null]))
      .toEqual([["record", "B-001", false], ["record", "B-002", true], ["record", "B-003", false]]);
    expect(getCompactBugs(db, { references: [1, 2, 3].map(n => ({ ledger_id: "L", bug_id: `B-00${n}` })), fields: ["self_verified"] }).outcomes
      .map(b => b.kind === "record" && b.self_verified)).toEqual([false, true, false]);
    expect(ledgerDetail(db, { ledger_id: "L" }).self_verified_count).toBe(1);
  } finally { db.close(); }
});
