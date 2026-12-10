import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { closeBug } from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { correctBug, createLedgerIntent, reopenBug, reportBug, resolveBug } from "../src/workflow.js";

let directory: string, db: Db | undefined;
const ledgerId = "L-legacy", bugId = "B-001", oldActor = " original resolver ";
const oldTime = "2020-01-02T13:04:05.123+05:30", changedAt = "2026-01-03T10:11:12.345Z";
const actor = "reviewer", reason = "New evidence requires a disposition change.";
const attributionFields = "('resolver_actor','resolved_at')";

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-resolver-history-")));
});
afterEach(() => {
  vi.useRealTimers();
  if (db?.open) db.close();
  db = undefined;
  rmSync(directory, { recursive: true, force: true });
});

async function upgradeLegacy(options: {
  resolution?: "fixed" | "open";
  resolver_actor?: string | null;
  resolved_at?: string | null;
} = {}) {
  const sourcePath = join(directory, "original-v13.db"), destination = join(directory, "upgraded.db");
  const source = new Database(sourcePath);
  try {
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
      .run(ledgerId, "legacy", directory, "original", "2020-01-01T00:00:00.000Z");
    source.prepare(`INSERT INTO bugs
      (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,
        severity,confidence,categories,reporter_actor,created_at,verdict,resolution,commit_hash,resolver_actor,resolved_at)
      VALUES (?,1,'original title','path','invariant','failure','evidence',?,'fix','low','high','[]',
        'original finder','2020-01-01T00:00:00.000Z','confirmed',?,?,?,?)`)
      .run(ledgerId, ' { "steps" : ["original"], "observed" : "bad", "expected" : "good" } ',
        options.resolution ?? "fixed", options.resolution === "open" ? null : "original-hash",
        options.resolver_actor === undefined ? oldActor : options.resolver_actor,
        options.resolved_at === undefined ? oldTime : options.resolved_at);
    source.prepare(`INSERT INTO bug_locations
      (ledger_id,bug_seq,idx,path,start_line,end_line,excerpt) VALUES(?,1,0,'app.ts',1,1,'original evidence')`).run(ledgerId);
    expect(source.prepare("SELECT * FROM edit_log").all()).toEqual([]);
  } finally { source.close(); }
  const originalBytes = readFileSync(sourcePath);
  const upgraded = await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true });
  expect(upgraded.source_version).toBe(13);
  db = openDb(destination, { initialize: false });
  expect(db.prepare("SELECT * FROM edit_log").all()).toEqual([]);
  expect(db.prepare("SELECT event_type FROM bug_events").all()).toEqual([{ event_type: "filed" }]);
  return { connection: db, sourcePath, originalBytes };
}

function attributionHistory(connection: Db) {
  return connection.prepare(`SELECT field,old_value,new_value,actor,forced,reason FROM edit_log
    WHERE field IN ${attributionFields} ORDER BY rowid`).all();
}
function attribution(connection: Db, owner = ledgerId) {
  return connection.prepare("SELECT resolver_actor,resolved_at FROM bugs WHERE ledger_id=? AND seq=1").get(owner);
}
function currentTime() {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(changedAt);
}
function correction(connection: Db, resolution: "open" | "wont_fix" | "already_fixed") {
  return correctBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor,
    override_reason: reason, changes: { resolution, ...(resolution === "wont_fix" ? { resolution_reason: "Intended behavior." } : {}) } });
}

describe("preservation of existing resolver attribution", () => {
  it.each(["reopen_bug", "correct_bug"])("retains the sole legacy resolver record when %s reopens it", async operation => {
    const { connection, sourcePath, originalBytes } = await upgradeLegacy();
    const originalEvents = connection.prepare("SELECT * FROM bug_events ORDER BY id").all();
    currentTime();
    const result = operation === "reopen_bug"
      ? reopenBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor, reason })
      : correction(connection, "open");
    expect(result.revision).toBe(2);
    if ("changed" in result) expect(result.changed).toEqual(["resolution", "commit_hash"]);
    expect(attribution(connection)).toEqual({ resolver_actor: null, resolved_at: null });
    expect(attributionHistory(connection)).toEqual([
      { field: "resolver_actor", old_value: oldActor, new_value: null, actor, forced: 1, reason },
      { field: "resolved_at", old_value: oldTime, new_value: null, actor, forced: 1, reason },
    ]);
    expect(connection.prepare("SELECT * FROM bug_events ORDER BY id LIMIT 1").all()).toEqual(originalEvents);
    expect(connection.prepare("SELECT event_type FROM bug_events ORDER BY id").all())
      .toEqual([{ event_type: "filed" }, { event_type: "reopened" }]);
    expect(connection.prepare("SELECT reproduction FROM bugs").get()).toEqual({
      reproduction: ' { "steps" : ["original"], "observed" : "bad", "expected" : "good" } ',
    });
    expect(readFileSync(sourcePath)).toEqual(originalBytes);
  });

  it.each(["correct_bug", "closeBug"])("retains old attribution when %s changes an existing closed disposition", async operation => {
    const { connection } = await upgradeLegacy(); currentTime();
    const originalEvents = connection.prepare("SELECT * FROM bug_events ORDER BY id").all();
    if (operation === "correct_bug") {
      expect(correction(connection, "wont_fix")).toMatchObject({ revision: 2,
        changed: ["resolution", "commit_hash", "resolution_reason"] });
    } else {
      closeBug(connection, { ledger_id: ledgerId, bug_id: bugId, actor_id: actor,
        resolution: "already_fixed", force: true, reason });
    }
    expect(attribution(connection)).toEqual({ resolver_actor: actor, resolved_at: changedAt });
    expect(attributionHistory(connection)).toEqual([
      { field: "resolver_actor", old_value: oldActor, new_value: actor, actor, forced: 1, reason },
      { field: "resolved_at", old_value: oldTime, new_value: changedAt, actor, forced: 1, reason },
    ]);
    const events = connection.prepare("SELECT * FROM bug_events ORDER BY id").all();
    expect(events).toHaveLength(2);
    expect(events.slice(0, 1)).toEqual(originalEvents);
    expect(events[1]).toMatchObject({ event_type: "resolved", actor_id: actor, at: changedAt,
      old_resolution: "fixed", new_resolution: operation === "correct_bug" ? "wont_fix" : "already_fixed" });
  });

  it("does not replace attribution for same-disposition metadata corrections", async () => {
    const { connection } = await upgradeLegacy(); currentTime();
    expect(correctBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor,
      override_reason: reason, changes: { commit_hash: "corrected-hash" } })).toMatchObject({ revision: 2, changed: ["commit_hash"] });
    expect(attribution(connection)).toEqual({ resolver_actor: oldActor, resolved_at: oldTime });
    expect(attributionHistory(connection)).toEqual([]);
  });

  it.each([
    { resolver_actor: null, resolved_at: null, expected: [] },
    { resolver_actor: oldActor, resolved_at: null, expected: [{ field: "resolver_actor", old_value: oldActor, new_value: null, actor, forced: 1, reason }] },
    { resolver_actor: null, resolved_at: oldTime, expected: [{ field: "resolved_at", old_value: oldTime, new_value: null, actor, forced: 1, reason }] },
  ])("does not invent unknown attribution from $resolver_actor / $resolved_at", async options => {
    const { connection } = await upgradeLegacy(options);
    correction(connection, "open");
    expect(attributionHistory(connection)).toEqual(options.expected);
  });

  it("preserves a residual-only open legacy row during no-op reopen and correction", async () => {
    const { connection } = await upgradeLegacy({ resolution: "open" });
    const before = connection.serialize();
    expect(reopenBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor, reason }))
      .toMatchObject({ revision: 1, resolution: "open" });
    expect(connection.serialize()).toEqual(before);
    expect(correction(connection, "open")).toMatchObject({ revision: 1, changed: [] });
    expect(connection.serialize()).toEqual(before);
  });

  it.each(["reopen_bug", "correct_bug", "closeBug"])("rolls back all changes when the %s attribution audit fails", async operation => {
    const { connection } = await upgradeLegacy(); currentTime();
    connection.exec(`CREATE TRIGGER reject_attribution BEFORE INSERT ON edit_log
      WHEN NEW.field='resolved_at' BEGIN SELECT RAISE(ABORT,'injected attribution failure'); END`);
    const before = connection.serialize();
    expect(() => {
      if (operation === "reopen_bug") reopenBug(connection, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actor, reason });
      else if (operation === "correct_bug") correction(connection, "open");
      else closeBug(connection, { ledger_id: ledgerId, bug_id: bugId, actor_id: actor, resolution: "already_fixed", force: true, reason });
    }).toThrow("injected attribution failure");
    expect(connection.serialize()).toEqual(before);
  });

  it("adds no redundant first-closure history and retains native attribution through a metadata supplement", () => {
    db = openDb(join(directory, "native.db")); writeFileSync(join(directory, "app.ts"), "original source\n");
    const owner = createLedgerIntent(db, { project_key: "native", repo_path: directory, name: "native" }).ledger_id;
    const bug = reportBug(db, { ledger_id: owner, title: "Native report", location: { path: "app.ts", start_line: 1 },
      code_path: "path", invariant: "original source", failure: "wrong source", evidence: "evidence",
      reproduction: { steps: ["Inspect source."], observed: "wrong", expected: "right" }, smallest_safe_fix: "Restore source.",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/resolver-history/1",
      verdict: "confirmed", verdict_rationale: "Verified.", counter_evidence: "Checked alternatives." });
    currentTime();
    expect(resolveBug(db, { ledger_id: owner, bug_id: bug.bug_id, expected_revision: 1, actor_id: "original resolver", resolution: "fixed" }))
      .toMatchObject({ revision: 2, resolution: "fixed" });
    expect(attributionHistory(db)).toEqual([]);
    expect(resolveBug(db, { ledger_id: owner, bug_id: bug.bug_id, expected_revision: 2, actor_id: "metadata editor",
      resolution: "fixed", commit_hash: "supplemented-hash" })).toMatchObject({ revision: 3 });
    expect(attribution(db, owner)).toEqual({ resolver_actor: "original resolver", resolved_at: changedAt });
    expect(attributionHistory(db)).toEqual([]);
    expect(reopenBug(db, { ledger_id: owner, bug_id: bug.bug_id, expected_revision: 3, actor_id: actor, reason })).toMatchObject({ revision: 4 });
    expect(attributionHistory(db)).toEqual([
      { field: "resolver_actor", old_value: "original resolver", new_value: null, actor, forced: 1, reason },
      { field: "resolved_at", old_value: changedAt, new_value: null, actor, forced: 1, reason },
    ]);
  });
});
