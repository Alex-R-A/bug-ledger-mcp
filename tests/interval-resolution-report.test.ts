import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { bugChangeCursor, listBugChanges, searchBugs, summarizeLedgers } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";

let work: string, database: string, db: Db, writer: Db | undefined;
const filedAt = "2026-01-01T00:00:00.000Z";
const since = "2026-01-02T00:00:00.000Z";
const until = "2026-01-05T00:00:00.000Z";
type Resolution = "open" | "fixed" | "already_fixed" | "wont_fix";

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-interval-resolution-")));
  database = join(work, "ledger.db"); db = openDb(database);
  for (const id of ["a", "b", "outside", "empty"]) {
    db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES (?,'interval',?,?,?)")
      .run(id, work, id, filedAt);
  }
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(until);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers(); writer?.close(); writer = undefined;
  if (db?.open) db.close(); rmSync(work, { recursive: true, force: true });
});

function bug(ledgerId: string, seq: number, at = filedAt) {
  db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES (?,?,'fixture','fixture','fixture','fixture','fixture','{}','fixture','low','high','[]','fixture',?)`)
    .run(ledgerId, seq, at);
}
function transition(ledgerId: string, seq: number, at: string, resolution: Resolution, connection = db) {
  connection.transaction(() => {
    const before = connection.prepare("SELECT resolution FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq) as { resolution: string };
    connection.prepare("UPDATE bugs SET resolution=?,resolved_at=? WHERE ledger_id=? AND seq=?")
      .run(resolution, resolution === "open" ? null : at, ledgerId, seq);
    connection.prepare("INSERT INTO edit_log (ledger_id,bug_seq,at,actor,field,old_value,new_value) VALUES (?,?,?,'fixture','resolution',?,?)")
      .run(ledgerId, seq, at, before.resolution, resolution);
  })();
}
function report(ledger_ids = ["a"], bound = since) {
  const result = summarizeLedgers(db, { ledger_ids, since: bound });
  if (!result.interval) throw new Error("Expected interval report");
  return { ...result, interval: result.interval };
}
function move(ledgerId: string, seq: number, target: string) {
  const row = db.prepare("SELECT revision FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq) as { revision: number };
  return moveBug(db, { ledger_id: ledgerId, bug_id: `B-${String(seq).padStart(3, "0")}`,
    target_ledger_id: target, expected_revision: row.revision, actor_id: "mover" });
}

describe("interval closure outcomes and current closed cohort", () => {
  it.each([
    ["0000-01-01T00:00:00+01:00", "0000-01-01T00:00:00+01:00"],
    ["0000-01-01t00:00:00+0100", "0000-01-01T00:00:00+01:00"],
    ["0001-01-01T00:00:00+01:00", "0000-12-31T23:00:00.000Z"],
    ["9999-12-31T23:30:00-01:00", "9999-12-31T23:30:00-01:00"],
    ["9999-12-31t23:30:00-0100", "9999-12-31T23:30:00-01:00"],
  ])("returns a replayable interval start for %s", (input, expected) => {
    vi.setSystemTime(new Date("+010000-01-02T00:00:00.000Z"));
    const first = report(["a"], input);
    expect(first.interval.since).toBe(expected);
    expect(Date.parse(first.interval.since)).toBe(Date.parse(input));
    expect(report(["a"], first.interval.since).interval).toEqual(first.interval);
  });
  it("partitions actual events and disjoint current outcomes across reclosure, reopening, and administrative corrections", () => {
    for (const seq of [1, 2, 3, 4]) bug("a", seq);
    transition("a", 1, since, "fixed");
    transition("a", 1, "2026-01-03T00:00:00Z", "open");
    transition("a", 1, "2026-01-04T00:00:00Z", "wont_fix");
    transition("a", 2, since, "already_fixed");
    transition("a", 3, since, "fixed");
    transition("a", 3, "2026-01-04T00:00:00Z", "open");
    transition("a", 4, since, "fixed");
    transition("a", 4, "2026-01-04T00:00:00Z", "already_fixed");
    const before = db.prepare("SELECT total_changes() AS n").get();
    const result = report();
    expect(result.counts).toEqual({ total: 4, open: 1, actionable_open: 1, closed: 3, fixed: 0, already_fixed: 2, wont_fix: 1 });
    expect(result.interval).toEqual({
      since, until, filed: 0, closure_events: 5, reopening_events: 2,
      event_membership: "ledger_at_event", distinct_membership: "current_ledger",
      closure_events_by_resolution: { fixed: 3, already_fixed: 1, wont_fix: 1 },
      distinct_currently_closed: { total: 3, fixed: 0, already_fixed: 2, wont_fix: 1,
        counts_complete: true, missing_identity_events: 0, missing_identity_events_scope: "all_ledgers_all_time",
        missing_current_identity: 0, missing_closure_history: 0 },
    });
    expect(Object.values(result.interval.closure_events_by_resolution).reduce((sum, count) => sum + count, 0)).toBe(result.interval.closure_events);
    const current = result.interval.distinct_currently_closed;
    expect(current.fixed + current.already_fixed + current.wont_fix).toBe(current.total);
    expect(report(["a"], "2026-01-03T00:00:00Z").interval.distinct_currently_closed)
      .toMatchObject({ total: 1, fixed: 0, already_fixed: 0, wont_fix: 1 });
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
    expect(summarizeLedgers(db, { ledger_ids: ["a"] }).interval).toBeNull();
  });

  it("keeps event-time ledgers while stable UID membership follows repeated moves into and outside the selection", () => {
    bug("a", 1); bug("b", 1); bug("outside", 1);
    transition("a", 1, since, "fixed"); move("a", 1, "b");
    expect(report(["a", "b"]).interval).toMatchObject({ closure_events: 1, distinct_currently_closed: { total: 1, fixed: 1 } });
    expect(report(["a"]).interval).toMatchObject({ closure_events: 1, distinct_currently_closed: { total: 0 } });
    expect(report(["b"]).interval).toMatchObject({ closure_events: 0, distinct_currently_closed: { total: 1, fixed: 1 } });
    transition("b", 2, "2026-01-03T00:00:00Z", "open");
    transition("b", 2, "2026-01-04T00:00:00Z", "already_fixed");
    move("b", 2, "outside");
    expect(report(["a", "b"]).interval).toMatchObject({ closure_events: 2,
      closure_events_by_resolution: { fixed: 1, already_fixed: 1, wont_fix: 0 }, distinct_currently_closed: { total: 0 } });
    expect(report(["outside"]).interval).toMatchObject({ closure_events: 0, distinct_currently_closed: { total: 1, already_fixed: 1 } });
    expect(searchBugs(db, { ledger_ids: ["outside"], resolved_since: since }).total).toBe(1);
    const all = summarizeLedgers(db, { since }).interval;
    expect(all).toMatchObject({ closure_events: 2, distinct_currently_closed: { total: 1, already_fixed: 1 } });
  });

  it("reports separate incomplete-identity diagnostics without assigning legacy events by reused local numbers", () => {
    for (const seq of [1, 2, 3]) { bug("a", seq); transition("a", seq, since, "fixed"); }
    bug("outside", 1); transition("outside", 1, since, "wont_fix");
    db.prepare("UPDATE bug_events SET bug_uid=NULL WHERE ledger_id='a' AND bug_seq=2 AND event_type='resolved'").run();
    // Legacy NULL event identity cannot be repaired by a current row with the same local number.
    db.prepare("UPDATE bug_events SET bug_uid=NULL WHERE ledger_id='a' AND bug_seq=3").run();
    db.prepare("UPDATE bugs SET uid=NULL WHERE ledger_id='a' AND seq=3").run();
    // Simulate an orphan retained by a legacy import, outside the selected ledger.
    db.pragma("foreign_keys = OFF");
    db.prepare("UPDATE bug_events SET bug_uid='orphaned-stable-identity' WHERE ledger_id='outside' AND event_type='resolved'").run();
    db.pragma("foreign_keys = ON");
    expect(report().interval).toMatchObject({ closure_events: 3, closure_events_by_resolution: { fixed: 3, already_fixed: 0, wont_fix: 0 },
      distinct_currently_closed: { total: 1, fixed: 1, counts_complete: false, missing_identity_events: 3,
        missing_identity_events_scope: "all_ledgers_all_time", missing_current_identity: 1, missing_closure_history: 1 } });
    expect(report(["empty"]).interval.distinct_currently_closed).toEqual({ total: 0, fixed: 0, already_fixed: 0, wont_fix: 0,
      counts_complete: false, missing_identity_events: 3, missing_identity_events_scope: "all_ledgers_all_time",
      missing_current_identity: 0, missing_closure_history: 0 });
  });

  it("does not invent closure history from resolved_at or a closed-to-closed event", () => {
    bug("a", 1); db.prepare("UPDATE bugs SET resolution='fixed',resolved_at=? WHERE ledger_id='a'").run(since);
    transition("a", 1, "2026-01-03T00:00:00Z", "already_fixed");
    expect(report().interval).toMatchObject({ closure_events: 0, closure_events_by_resolution: { fixed: 0, already_fixed: 0, wont_fix: 0 },
      distinct_currently_closed: { total: 0, counts_complete: false, missing_current_identity: 0, missing_closure_history: 1 } });
  });

  it("uses epoch bounds, includes both endpoints, excludes future latest closures, and preserves the no-event shape", () => {
    for (const seq of [1, 2, 3, 4]) bug("a", seq);
    transition("a", 1, "2026-01-01T23:00:00-01:00", "fixed");
    transition("a", 2, "2026-01-05T01:00:00+01:00", "already_fixed");
    transition("a", 3, "2026-01-05T00:00:00.001Z", "wont_fix");
    transition("a", 4, "2026-01-01T23:59:59.999Z", "fixed");
    expect(report().interval).toMatchObject({ closure_events: 2, closure_events_by_resolution: { fixed: 1, already_fixed: 1, wont_fix: 0 },
      distinct_currently_closed: { total: 2, fixed: 1, already_fixed: 1, wont_fix: 0, counts_complete: true } });
    expect(report(["empty"]).interval).toMatchObject({ filed: 0, closure_events: 0, reopening_events: 0,
      closure_events_by_resolution: { fixed: 0, already_fixed: 0, wont_fix: 0 },
      distinct_currently_closed: { total: 0, fixed: 0, already_fixed: 0, wont_fix: 0, counts_complete: true } });
    expect(() => report(["a"], "2026-01-05T00:00:00.001Z")).toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP" }));
  });

  it("keeps legacy pre-epoch closure instants and latest-event ordering", () => {
    bug("a", 1, "1969-12-31T20:00:00Z");
    transition("a", 1, "1970-01-01T00:00:00.000Z", "fixed");
    transition("a", 1, "1970-01-01T00:00:01Z", "open");
    transition("a", 1, "1969-12-31T23:59:59.999Z", "wont_fix");
    vi.setSystemTime("1970-01-01T00:00:00Z");
    expect(report(["a"], "1969-12-31T23:59:59.999Z").interval)
      .toMatchObject({ closure_events: 2, reopening_events: 0, distinct_currently_closed: { total: 1, wont_fix: 1 } });
    expect(report(["a"], "1970-01-01T00:00:00Z").interval)
      .toMatchObject({ closure_events: 1, distinct_currently_closed: { total: 0 } });
    expect(searchBugs(db, { ledger_ids: ["a"], resolved_since: "1970-01-01T00:00:00Z" }).total).toBe(0);
  });

  it("pins counts, interval aggregates, and change cursor to one snapshot during an independent closure", () => {
    bug("a", 1); writer = openDb(database);
    const cursor = bugChangeCursor(db, ["a"]);
    const prepare = db.prepare.bind(db); let injected = false;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes("COALESCE(SUM(event_type='filed')")) {
        expect(db.inTransaction).toBe(true);
        if (!injected) { injected = true; transition("a", 1, since, "fixed", writer!); }
      }
      return statement;
    });
    const result = report();
    expect(injected).toBe(true); expect(result.change_cursor).toBe(cursor);
    expect(result.counts).toMatchObject({ open: 1, closed: 0 });
    expect(result.interval).toMatchObject({ closure_events: 0, distinct_currently_closed: { total: 0, counts_complete: true } });
    vi.restoreAllMocks();
    expect(report().interval).toMatchObject({ closure_events: 1, distinct_currently_closed: { total: 1, fixed: 1 } });
    expect(listBugChanges(db, { ledger_ids: ["a"], cursor: result.change_cursor }).changes.map(event => event.event_type)).toEqual(["resolved"]);
  });
});
