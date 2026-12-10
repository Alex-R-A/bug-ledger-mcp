import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { correctBug, createLedgerIntent, reportBug, verifyBug } from "../src/workflow.js";

let directory: string, db: Db | undefined, sourcePath: string | undefined, originalBytes: Buffer | undefined;
const ledgerId = "L-legacy", bugId = "B-001", oldActor = " original verifier ";
const oldTime = "2020-01-02T13:04:05.123+05:30", changedAt = "2026-01-03T10:11:12.345Z";
const actor = "reviewer", reason = "New evidence requires a verdict correction.";
const rationale = "Original reasoning.", counter = "Original counter-evidence.";
type Attribution = { verifier_actor: string | null; verified_at: string | null };
type Mode = "pending" | "replace" | "same_verdict_reason";
const modes: Mode[] = ["pending", "replace", "same_verdict_reason"];
const cases = [
  { label: "actor only", verifier_actor: oldActor, verified_at: null },
  { label: "time only", verifier_actor: null, verified_at: oldTime },
  { label: "both known", verifier_actor: oldActor, verified_at: oldTime },
  { label: "empty strings", verifier_actor: "", verified_at: "" },
  { label: "whitespace strings", verifier_actor: " \t", verified_at: "\t " },
] satisfies Array<Attribution & { label: string }>;

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-verifier-history-")));
  sourcePath = undefined; originalBytes = undefined;
});
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  if (db?.open) db.close(); db = undefined;
  try { if (sourcePath && originalBytes) expect(readFileSync(sourcePath)).toEqual(originalBytes); }
  finally { rmSync(directory, { recursive: true, force: true }); }
});

async function upgradeLegacy(attribution: Attribution = cases[2], verdict: "pending" | "confirmed" = "confirmed") {
  sourcePath = join(directory, "original-v13.db");
  const destination = join(directory, "upgraded.db"), source = new Database(sourcePath);
  try {
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
      .run(ledgerId, "legacy", directory, "original", oldTime);
    source.prepare(`INSERT INTO bugs
      (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,
        categories,reporter_actor,created_at,verdict,verdict_rationale,counter_evidence,verifier_actor,verified_at,resolution)
      VALUES(?,1,'original title','path','invariant','failure','evidence',?,'fix','low','high','[]',
        'original finder',?,?,?,?,?,?,'open')`)
      .run(ledgerId, ' { "steps" : ["original"], "observed" : "bad", "expected" : "good" } ', oldTime,
        verdict, rationale, counter, attribution.verifier_actor, attribution.verified_at);
    source.prepare(`INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt)
      VALUES(?,1,0,'app.ts',1,1,'original evidence')`).run(ledgerId);
    expect(source.prepare("SELECT * FROM edit_log").all()).toEqual([]);
  } finally { source.close(); }
  originalBytes = readFileSync(sourcePath);
  const result = await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true });
  expect(result.source_version).toBe(13);
  db = openDb(destination, { initialize: false });
  expect(db.prepare("SELECT * FROM edit_log").all()).toEqual([]);
  return db;
}

function currentTime() { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(changedAt); }
function history(connection: Db) {
  return connection.prepare(`SELECT field,old_value,new_value,actor,forced,reason FROM edit_log
    WHERE field IN ('verifier_actor','verified_at') ORDER BY rowid`).all();
}
function attribution(connection: Db, owner = ledgerId) {
  return connection.prepare("SELECT verifier_actor,verified_at FROM bugs WHERE ledger_id=? AND seq=1").get(owner);
}
function correction(connection: Db, mode: Mode) {
  return correctBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor,
    override_reason: reason, changes: mode === "pending" ? { verdict: "pending" } : {
      verdict: mode === "replace" ? "refuted" : "confirmed", verdict_rationale: "Revised reasoning.", counter_evidence: counter,
    } });
}
function expectedHistory(before: Attribution, mode: Mode, forced = 1) {
  const next = { verifier_actor: mode === "pending" ? null : actor, verified_at: mode === "pending" ? null : changedAt };
  return (["verifier_actor", "verified_at"] as const).flatMap(field => before[field] !== null && before[field] !== next[field]
    ? [{ field, old_value: before[field], new_value: next[field], actor, forced, reason: forced ? reason : null }] : []);
}

describe("preservation of overwritten verifier attribution", () => {
  for (const mode of modes) {
    it.each(cases)(`retains exact $label attribution during ${mode}`, async before => {
      const connection = await upgradeLegacy(before), originalEvents = connection.prepare("SELECT * FROM bug_events ORDER BY id").all();
      currentTime();
      expect(correction(connection, mode)).toMatchObject({ revision: 2, changed: ["verdict"] });
      expect(attribution(connection)).toEqual({ verifier_actor: mode === "pending" ? null : actor, verified_at: mode === "pending" ? null : changedAt });
      expect(history(connection)).toEqual(expectedHistory(before, mode));
      expect(connection.prepare("SELECT verdict,verdict_rationale,counter_evidence FROM bugs").get())
        .toEqual({ verdict: mode === "pending" ? "pending" : mode === "replace" ? "refuted" : "confirmed",
          verdict_rationale: mode === "pending" ? null : "Revised reasoning.", counter_evidence: mode === "pending" ? null : counter });
      expect(connection.prepare("SELECT * FROM bug_events ORDER BY id").all()).toEqual(originalEvents);
      expect(connection.inTransaction).toBe(false);
    });
  }

  it.each([
    { verifier_actor: actor, verified_at: oldTime },
    { verifier_actor: oldActor, verified_at: changedAt },
    { verifier_actor: null, verified_at: null },
  ])("logs only changed known components from $verifier_actor / $verified_at", async before => {
    const connection = await upgradeLegacy(before); currentTime();
    correction(connection, "replace");
    expect(history(connection)).toEqual(expectedHistory(before, "replace"));
  });

  it.each(cases.slice(0, 3))("preserves stray pending $label attribution during an ordinary first verdict", async before => {
    const connection = await upgradeLegacy(before, "pending"); currentTime();
    expect(verifyBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor,
      verdict: "confirmed", rationale: "New finding verified.", counter_evidence: counter })).toMatchObject({ revision: 2, verdict: "confirmed" });
    expect(history(connection)).toEqual(expectedHistory(before, "replace", 0));
    expect(attribution(connection)).toEqual({ verifier_actor: actor, verified_at: changedAt });
  });

  it.each(["pending", "confirmed"] as const)("keeps an unchanged %s request a true no-op", async verdict => {
    const connection = await upgradeLegacy(cases[2], verdict); currentTime();
    const before = connection.serialize();
    const result = correctBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor,
      override_reason: reason, changes: verdict === "pending" ? { verdict } : { verdict, verdict_rationale: rationale, counter_evidence: counter } });
    expect(result).toMatchObject({ revision: 1, changed: [] });
    expect(connection.serialize()).toEqual(before);
    expect(history(connection)).toEqual([]);
  });

  it("records one captured replacement timestamp even when logging happens later", async () => {
    const connection = await upgradeLegacy(); currentTime();
    const prepare = connection.prepare.bind(connection);
    vi.spyOn(connection, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (sql.startsWith("UPDATE bugs SET verdict=?, verdict_rationale=?")) {
        const run = statement.run;
        statement.run = ((...params: unknown[]) => {
          const result = Reflect.apply(run, statement, params);
          vi.setSystemTime("2026-01-03T10:11:59.999Z");
          return result;
        }) as typeof statement.run;
      }
      return statement;
    });
    correction(connection, "replace");
    expect(attribution(connection)).toEqual({ verifier_actor: actor, verified_at: changedAt });
    expect(history(connection)).toEqual(expectedHistory(cases[2], "replace"));
  });

  it.each(modes)("rolls back verdict, attribution and history on later category validation during %s", async mode => {
    const connection = await upgradeLegacy(); currentTime();
    const before = connection.serialize(), categories: string[] = [];
    categories.length = 1;
    expect(() => correctBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor,
      override_reason: reason, changes: { categories, ...(mode === "pending" ? { verdict: "pending" } : {
        verdict: mode === "replace" ? "refuted" : "confirmed", verdict_rationale: "Revised reasoning.", counter_evidence: counter,
      }) } })).toThrowError(expect.objectContaining({ code: "INVALID_CATEGORY", field: "categories" }));
    expect(connection.serialize()).toEqual(before);
    expect(connection.inTransaction).toBe(false);
  });

  it.each(modes)("rolls back all changes when the %s attribution history insert fails", async mode => {
    const connection = await upgradeLegacy(); currentTime();
    connection.exec(`CREATE TRIGGER reject_verifier_history BEFORE INSERT ON edit_log
      WHEN NEW.field='verified_at' BEGIN SELECT RAISE(ABORT,'injected verifier history failure'); END`);
    const before = connection.serialize();
    expect(() => correction(connection, mode)).toThrow("injected verifier history failure");
    expect(connection.serialize()).toEqual(before);
    expect(connection.inTransaction).toBe(false);
  });

  it.each([false, true])("adds no redundant attribution history for a native initial verdict, born verified=%s", bornVerified => {
    db = openDb(join(directory, "native.db")); writeFileSync(join(directory, "app.ts"), "original source\n");
    const owner = createLedgerIntent(db, { project_key: "native", repo_path: directory, name: "native" }).ledger_id;
    currentTime();
    const bug = reportBug(db, { ledger_id: owner, title: "Native report", location: { path: "app.ts", start_line: 1 },
      code_path: "path", invariant: "source", failure: "wrong source", evidence: "evidence",
      reproduction: { steps: ["Inspect source."], observed: "wrong", expected: "right" }, smallest_safe_fix: "Restore source.",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/verifier-history/1",
      ...(bornVerified ? { verdict: "confirmed" as const, verdict_rationale: rationale, counter_evidence: counter } : {}) });
    expect(db.prepare("SELECT * FROM edit_log").all()).toEqual([]);
    if (!bornVerified) expect(verifyBug(db, { ledger_id: owner, bug_id: bug.bug_id, expected_revision: 1, actor_id: "first verifier",
      verdict: "confirmed", rationale, counter_evidence: counter })).toMatchObject({ revision: 2 });
    expect(history(db)).toEqual([]);
    expect(attribution(db, owner)).toEqual({ verifier_actor: bornVerified ? "finder" : "first verifier", verified_at: changedAt });
    expect(correctBug(db, { ledger_id: owner, bug_id: bug.bug_id, expected_revision: bornVerified ? 1 : 2,
      actor_id: actor, override_reason: reason, changes: { verdict: "pending" } })).toMatchObject({ revision: bornVerified ? 2 : 3, changed: ["verdict"] });
    expect(history(db)).toEqual(expectedHistory({ verifier_actor: bornVerified ? "finder" : "first verifier", verified_at: changedAt }, "pending"));
  });
});
