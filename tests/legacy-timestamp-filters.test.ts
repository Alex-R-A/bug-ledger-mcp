import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { queryTimestamp, searchBugs, summarizeLedgers } from "../src/ops.js";
import { searchTasks } from "../src/extended-ops.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { storedTimestampMillis, timestampMillis } from "../src/timestamps.js";

let work: string, db: Db;
const early = "2020-01-01T00:00:00Z";
const late = "2020-01-01T00:00:00-01:00";
const bound = "2020-01-01T00:00:00.500Z";
const epoch = 1577836800000;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-timestamps-")));
  db = openDb(join(work, "ledger.db"));
  const insert = db.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES (?,?,?,?,?)");
  for (const [id, at] of [["early", early], ["late", late], ["other", early]]) {
    insert.run(id, "timestamp-review", work, id, at);
    db.prepare("INSERT INTO lists (id,ledger_id,name,created_by,created_at) VALUES (?,?,?,?,?)").run(`list-${id}`, id, "work", "fixture", at);
  }
});
afterEach(() => {
  vi.useRealTimers();
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function bug(ledgerId: string, at: string, seq = 1, severity = "low") {
  db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES (?,?,'fixture','fixture','fixture','fixture','fixture',?,'fixture',?,'high','[]','fixture',?)`)
    .run(ledgerId, seq, '{"steps":["fixture"],"observed":"fixture","expected":"fixture"}', severity, at);
}
function task(ledgerId: string, id: string, createdAt: string, completedAt: string | null = null, done = false) {
  db.prepare(`INSERT INTO list_items
    (id,list_id,kind,content,position,status,created_by,created_at,completed_by,completed_at)
    VALUES (?,?,'task','fixture',1000,?,'fixture',?,?,?)`)
    .run(id, `list-${ledgerId}`, done ? "done" : "pending", createdAt, done ? "fixture" : null, completedAt);
}
function transition(ledgerId: string, seq: number, at: string, resolution: "open" | "fixed") {
  const before = db.prepare("SELECT resolution FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq) as { resolution: string };
  db.prepare("UPDATE bugs SET resolution=?,resolved_at=? WHERE ledger_id=? AND seq=?")
    .run(resolution, resolution === "open" ? null : at, ledgerId, seq);
  db.prepare("INSERT INTO edit_log (ledger_id,bug_seq,at,actor,field,old_value,new_value) VALUES (?,?,?,'fixture','resolution',?,?)")
    .run(ledgerId, seq, at, before.resolution, resolution);
}
function originalRows() {
  return ["ledgers", "bugs", "bug_events", "edit_log", "lists", "list_items"].map(table => ({ table,
    rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).raw().all(),
  }));
}

describe("strict timestamp instants", () => {
  it.each([
    ["1970-01-01T00:00:00.000Z", 0], ["1969-12-31T23:59:59.999Z", -1],
    [early, epoch], ["2020-01-01T00:00:00.0Z", epoch], ["2020-01-01T00:00:00.00Z", epoch],
    ["2020-01-01T00:00:00.000Z", epoch], ["2020-01-01T00:00:00.1Z", epoch + 100],
    ["2020-01-01T00:00:00.01Z", epoch + 10], ["2020-01-01T00:00:00.001Z", epoch + 1],
    ["2020-01-01T00:00:00.999Z", epoch + 999], [late, epoch + 3600000],
    ["2020-01-01T00:00:00-0100", epoch + 3600000], ["2020-01-01T00:00:00+01:00", epoch - 3600000],
    ["2020-01-01T00:00:00+0100", epoch - 3600000], ["2020-01-01t00:00:00z", epoch],
  ])("parses %s as its exact millisecond instant", (value, expected) => {
    expect(timestampMillis(value)).toBe(expected);
    expect(storedTimestampMillis(value, "created_at")).toBe(expected);
    expect(Date.parse(queryTimestamp(value as string, "since"))).toBe(expected);
  });

  it.each([
    ["2000-02-29T00:00:00Z", "2000-02-29T00:00:00.000Z"],
    ["0000-02-29T00:00:00Z", "0000-02-29T00:00:00.000Z"],
    ["0099-12-31T23:59:59.999Z", "0099-12-31T23:59:59.999Z"],
    ["0100-01-01T00:00:00.000Z", "0100-01-01T00:00:00.000Z"],
    ["0000-01-01T00:00:00+01:00", "-000001-12-31T23:00:00.000Z"],
    ["9999-12-31T23:30:00-01:00", "+010000-01-01T00:30:00.000Z"],
  ])("handles calendar boundaries for %s", (value, expected) => {
    expect(new Date(timestampMillis(value)!).toISOString()).toBe(expected);
  });

  it.each([
    "2020-02-30T00:00:00Z", "1900-02-29T00:00:00Z", "2020-02-30T00:00:00.000Z", "1900-02-29T00:00:00.000Z",
    "2020-01-01T24:00:00.000Z", "2020-00-01T00:00:00Z", "2020-13-01T00:00:00Z",
    "2020-01-00T00:00:00Z", "2020-04-31T00:00:00Z", "2020-01-01T24:00:00Z", "2020-01-01T00:60:00Z",
    "2020-01-01T00:00:60Z", "2020-01-01T00:00:00+24:00", "2020-01-01T00:00:00+00:60",
    "2020-01-01T00:00:00.0001Z", "2020-01-01T00:00:00", "2020-01-01", "", " ", null, undefined, 0,
  ])("does not silently roll over or coerce %j", value => {
    expect(timestampMillis(value)).toBeUndefined();
    if (value !== null) expect(() => storedTimestampMillis(value, "created_at", { ledger_id: "fixture" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_TIMESTAMP", field: "created_at", retry: "manual_decision", extra: { ledger_id: "fixture" } }));
  });

  it("keeps a missing completion time unknown", () => {
    expect(storedTimestampMillis(null, "completed_at")).toBeNull();
  });
});

describe("legacy timestamp filters preserve stored records", () => {
  it("selects bugs by actual filing instants in summary and compact views", () => {
    bug("early", early); bug("late", late); bug("late", bound, 2);
    const before = originalRows();
    const result = searchBugs(db, { ledger_ids: ["early", "late"], created_since: bound });
    expect(result.bugs.map(row => [row.ledger_id, row.bug_id])).toEqual([["late", "B-001"], ["late", "B-002"]]);
    expect(result.bugs.map(row => row.created_at)).toEqual([late, bound]);
    expect(searchCompactBugs(db, { ledger_ids: ["early", "late"], created_since: bound, fields: [] }).bugs
      .map(row => [row.ledger_id, row.bug_id])).toEqual([["late", "B-001"], ["late", "B-002"]]);
    expect(searchBugs(db, { ledger_ids: ["early"], created_since: bound }).total).toBe(0);
    expect(originalRows()).toEqual(before);
  });

  it("uses the latest actual closure and excludes a later reopened bug", () => {
    bug("early", early); bug("late", early);
    transition("early", 1, early, "fixed"); transition("late", 1, late, "fixed");
    expect(searchBugs(db, { ledger_ids: ["early", "late"], resolved_since: bound }).bugs.map(row => row.ledger_id)).toEqual(["late"]);
    transition("late", 1, "2020-01-01T02:00:00Z", "open");
    expect(searchBugs(db, { ledger_ids: ["late"], resolved_since: bound }).total).toBe(0);
    transition("early", 1, "2020-01-01T02:00:00+01:00", "open");
    transition("early", 1, "2020-01-01T02:30:00+01:00", "fixed");
    const before = originalRows();
    expect(searchBugs(db, { ledger_ids: ["early"], resolved_since: "2020-01-01T01:30:00.000Z" }).total).toBe(1);
    expect(searchBugs(db, { ledger_ids: ["early"], resolved_since: "2020-01-01T01:30:00.001Z" }).total).toBe(0);
    expect(originalRows()).toEqual(before);
  });

  it("filters task creation and completion instants without inventing missing completion dates", () => {
    task("early", "I-early", early, early, true); task("late", "I-late", late, late, true);
    task("late", "I-unknown", early, null, true); task("late", "I-bound", bound, bound, true);
    task("late", "I-pending", late);
    const before = originalRows();
    expect(new Set(searchTasks(db, { ledger_ids: ["early", "late"], created_since: bound }).tasks.map(row => row.item_id)))
      .toEqual(new Set(["I-late", "I-pending", "I-bound"]));
    expect(new Set(searchTasks(db, { ledger_ids: ["early", "late"], completed_since: bound }).tasks.map(row => row.item_id)))
      .toEqual(new Set(["I-late", "I-bound"]));
    expect(searchTasks(db, { ledger_ids: ["early"], completed_since: bound }).total).toBe(0);
    expect(originalRows()).toEqual(before);
  });

  it("counts selected-ledger event instants with an inclusive report-time bound", () => {
    bug("early", early); bug("late", late); bug("other", late);
    const before = originalRows();
    expect(summarizeLedgers(db, { ledger_ids: ["early"], since: bound }).interval?.filed).toBe(0);
    expect(summarizeLedgers(db, { ledger_ids: ["late"], since: bound }).interval?.filed).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2020-01-01T01:00:00.000Z");
    expect(summarizeLedgers(db, { ledger_ids: ["late"], since: bound }).interval?.filed).toBe(1);
    vi.setSystemTime("2020-01-01T00:59:59.999Z");
    expect(summarizeLedgers(db, { ledger_ids: ["late"], since: bound }).interval?.filed).toBe(0);
    expect(originalRows()).toEqual(before);
  });

  it("does not inspect malformed timestamps in other ledgers or absent date filters", () => {
    bug("early", early); bug("late", late); bug("other", "private invalid timestamp");
    task("other", "I-invalid", "private invalid timestamp");
    expect(searchBugs(db, { ledger_ids: ["early"], created_since: bound }).total).toBe(0);
    expect(searchTasks(db, { ledger_ids: ["early"], created_since: bound }).total).toBe(0);
    expect(summarizeLedgers(db, { ledger_ids: ["late"], since: bound }).interval?.filed).toBe(1);
    expect(searchBugs(db, { ledger_ids: ["other"] }).total).toBe(1);
    expect(searchTasks(db, { ledger_ids: ["other"] }).total).toBe(1);
  });

  it("reports malformed selected timestamps as stored-data errors without leaking their values", () => {
    bug("early", "private invalid timestamp"); task("early", "I-invalid", "private invalid timestamp", "private invalid timestamp", true);
    for (const read of [
      () => searchBugs(db, { ledger_ids: ["early"], created_since: bound }),
      () => searchTasks(db, { ledger_ids: ["early"], created_since: bound }),
      () => searchTasks(db, { ledger_ids: ["early"], completed_since: bound }),
      () => summarizeLedgers(db, { ledger_ids: ["early"], since: bound }),
    ]) {
      expect(read).toThrowError(expect.objectContaining({ code: "INVALID_STORED_TIMESTAMP" }));
      try { read(); } catch (error) { expect(String(error)).not.toContain("private invalid timestamp"); }
    }
  });
});
