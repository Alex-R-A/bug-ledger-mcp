import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { appendBugLocations } from "../src/bug-locations.js";
import { addBug, closeBug, closeLedger, createLedger, editBug, getBug, hotspots, type AddBugArgs } from "../src/ops.js";
import { duplicateEditArgs } from "./duplicate-test-helpers.js";

let db: Db, work: string, outer: string, inner: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-heat-"))); outer = join(work, "shop"); inner = join(outer, "gui");
  for (const dir of ["src/queues/deep", "src/queues-old", "gui/src"]) mkdirSync(join(outer, dir), { recursive: true });
  for (const file of ["src/a.ts", "src/queues/q.ts", "src/queues/deep/d.ts", "src/queues-old/o.ts", "gui/src/g.ts"]) {
    writeFileSync(join(outer, file), Array.from({ length: 9 }, (_, i) => `const value${i} = compute(${i});`).join("\n") + "\n");
  }
  db = openDb(join(work, "l.db"));
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const ledger = (name: string, repo_path = outer, project_key = "shop") => createLedger(db, { project_key, repo_path, name }).ledger_id as string;
let count = 0;
const bug = (ledger_id: string, path: string, changes: Partial<AddBugArgs> = {}) => addBug(db, {
  ledger_id, title: `bug ${count++}`, location: { path, start_line: 2, end_line: 3 }, code_path: "p", invariant: "i", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "s", severity: "low", confidence: "high", categories: ["logic_bug"],
  actor_id: "a", verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c", ...changes,
}).bug_id as string;
type Top = ({ file?: string; dir?: string } & Record<string, unknown>)[];

describe("hotspots as a heatmap", () => {
  it("ranks open severity before limiting results and separates it from historical severity", () => {
    const id = ledger("priority"), args = { ledger_id: id, group_by: "file" };
    const noisy = "src/a.ts", urgent = "src/queues/q.ts";
    const first = bug(id, noisy);
    bug(id, noisy, { verdict: "partial" });
    bug(id, noisy, { verdict: undefined, verdict_rationale: undefined, counter_evidence: undefined });
    bug(id, noisy, { severity: "critical", verdict: "refuted" });
    const repeat = bug(id, noisy, { severity: "critical" });
    editBug(db, { ledger_id: id, bug_id: repeat, actor_id: "a", ...duplicateEditArgs(db, id, repeat, first) });
    const fixed = bug(id, noisy, { severity: "critical" });
    closeBug(db, { ledger_id: id, bug_id: fixed, resolution: "already_fixed", actor_id: "a" });
    bug(id, urgent, { severity: "critical", additional_locations: [{ path: urgent, start_line: 5 }] });
    bug(id, "gui/src/g.ts", { severity: "high" });
    expect(hotspots(db, { ...args, top: 1 }).top).toMatchObject([{ file: noisy }]);
    for (const actionable_only of [true, false]) {
      const ranked = { ...args, rank_by: "severity", actionable_only, include_additional: true };
      expect(hotspots(db, { ...ranked, top: 1 }).top).toMatchObject([{ file: urgent, open_severity: { critical: 1 } }]);
      expect(hotspots(db, ranked).top).toMatchObject([
        { file: urgent, open: 1, open_verdicts: { confirmed: 1, partial: 0, pending: 0 } },
        { file: "gui/src/g.ts", open_severity: { high: 1 } },
        { file: noisy, open: 3, severity: { critical: 1 }, open_severity: { critical: 0, low: 3 },
          open_verdicts: { confirmed: 1, partial: 1, pending: 1 } },
      ]);
    }
  });

  it("pages across the 500-place limit without losing ties and rejects changed rankings", () => {
    const id = ledger("wide"), args = { ledger_id: id, group_by: "file" };
    for (let n = 0; n < 501; n++) {
      const path = `src/file-${n}.ts`;
      writeFileSync(join(outer, path), "first\nsecond\nthird\n");
      bug(id, path, { severity: n === 500 ? "critical" : "low" });
    }
    const first = hotspots(db, { ...args, top: 500 });
    expect(first).toMatchObject({ returned: 500, total_entries: 501, next_cursor: expect.any(String) });
    const cursor = first.next_cursor!;
    const last = hotspots(db, { ...args, cursor });
    expect(last).toMatchObject({ returned: 1, next_cursor: null, top: [{ file: "src/file-500.ts" }] });
    expect(new Set(([...first.top, ...last.top] as Top).map(e => e.file)).size).toBe(501);
    expect(hotspots(db, { ...args, rank_by: "severity" }).top[0]).toMatchObject({ file: "src/file-500.ts" });
    for (const change of [{ group_by: "dir" }, { include_additional: true }, { actionable_only: false }, { rank_by: "severity" }, { dir: "src" }]) {
      expect(() => hotspots(db, { ...args, ...change, cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
    expect(() => hotspots(db, { ...args, cursor: "bad" })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    bug(id, "src/file-500.ts");
    expect(() => hotspots(db, { ...args, cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("separates real bugs from false alarms and duplicates, and ranks by real bugs", () => {
    const id = ledger("one"), first = bug(id, "src/a.ts", { severity: "critical" });
    bug(id, "src/a.ts", { verdict: "refuted" }); bug(id, "src/a.ts", { verdict: "refuted" });
    const repeat = bug(id, "src/a.ts"); editBug(db, { ledger_id: id, bug_id: repeat, actor_id: "a", ...duplicateEditArgs(db, id, repeat, first) });
    bug(id, "src/queues/q.ts"); const fixed = bug(id, "src/queues/q.ts", { severity: "high" });
    closeBug(db, { ledger_id: id, bug_id: fixed, actor_id: "a", resolution: "already_fixed" });
    // Pin the filing times so a run that crosses midnight UTC gives one day.
    db.prepare("UPDATE bugs SET created_at=? WHERE ledger_id=?").run("2026-11-30T12:00:00.000Z", id);
    const all = hotspots(db, { ledger_id: id, group_by: "file", actionable_only: false }).top as Top;
    expect(all.map(entry => entry.file)).toEqual(["src/queues/q.ts", "src/a.ts"]);
    const today = "2026-11-30";
    expect(all[1]).toEqual({ file: "src/a.ts", bug_count: 4, open: 1, fixed: 0, wont_fix: 0, refuted: 2, duplicates: 1, ledgers: 1,
      severity: { critical: 1, high: 0, medium: 0, low: 0, informational: 0 }, filing_days: 1, first_filed: today, last_filed: today, distinct_fix_refs: 0 });
    expect(all[0]).toMatchObject({ bug_count: 2, open: 1, fixed: 1, severity: { high: 1, low: 1 } });
    expect(hotspots(db, { ledger_id: id, group_by: "file" }).top).toMatchObject([{ file: "src/a.ts", bug_count: 1 }, { file: "src/queues/q.ts", bug_count: 1, fixed: 1 }]);
  });

  it("combines a project's ledgers, rolls nested repositories into their parent, and limits to a directory", () => {
    const whole = ledger("whole"), gui = ledger("gui", inner), elsewhere = ledger("other", outer, "different");
    bug(whole, "src/queues/q.ts"); bug(whole, "src/queues/deep/d.ts"); bug(whole, "src/queues-old/o.ts"); bug(whole, "gui/src/g.ts"); bug(gui, "src/g.ts"); bug(elsewhere, "src/a.ts");
    const dirs = hotspots(db, { project_key: "Shop", group_by: "dir" });
    const at = (path: string) => (dirs.top as Top).find(entry => entry.dir === join(outer, path));
    expect(dirs.ledgers).toBe(2);
    expect((dirs.top as Top)[0]).toMatchObject({ dir: outer, bug_count: 5, ledgers: 2 });
    expect(at("gui")).toMatchObject({ bug_count: 2, ledgers: 2 });
    expect(at("src/queues")).toMatchObject({ bug_count: 2, ledgers: 1 });
    expect((dirs.top as Top).some(entry => !entry.dir!.startsWith(outer))).toBe(false);
    expect((hotspots(db, { project_key: "shop", group_by: "file" }).top as Top)[0]).toMatchObject({ file: join(inner, "src/g.ts"), bug_count: 2, ledgers: 2 });
    const scoped = hotspots(db, { ledger_id: whole, group_by: "file", dir: "src/queues", top: 1 });
    expect(scoped).toMatchObject({ total_entries: 2 }); expect(scoped.top).toHaveLength(1);
    expect((hotspots(db, { ledger_id: whole, group_by: "dir", dir: "src/queues" }).top as Top).map(entry => entry.dir)).toEqual(["src/queues", "src/queues/deep"]);
  });

  it("splits a tree into directories that do not overlap at one depth", () => {
    const id = ledger("depth"); for (const path of ["src/a.ts", "src/queues/q.ts", "src/queues/deep/d.ts", "src/queues-old/o.ts", "gui/src/g.ts"]) bug(id, path);
    const at = (args: object) => Object.fromEntries((hotspots(db, { ledger_id: id, group_by: "dir", ...args }).top as Top).map(entry => [entry.dir, entry.bug_count]));
    expect(at({ depth: 1 })).toEqual({ src: 4, gui: 1 });
    expect(at({ depth: 2 })).toEqual({ src: 1, "src/queues": 2, "src/queues-old": 1, "gui/src": 1 });
    expect(at({ depth: 1, dir: "src" })).toEqual({ src: 1, "src/queues": 2, "src/queues-old": 1 });
    expect(() => hotspots(db, { ledger_id: id, group_by: "file", depth: 1 })).toThrowError(expect.objectContaining({ field: "depth" }));
  });

  it("counts a bug once per place with additional locations, and rejects an unclear scope", () => {
    const id = ledger("many");
    bug(id, "src/queues/q.ts", { additional_locations: [{ path: "src/queues/q.ts", start_line: 5 }, { path: "src/queues/deep/d.ts", start_line: 1 }] });
    expect((hotspots(db, { ledger_id: id, group_by: "dir", include_additional: true }).top as Top).find(entry => entry.dir === "src/queues")).toMatchObject({ bug_count: 1 });
    expect(hotspots(db, { ledger_id: id, group_by: "file", include_additional: true }).top).toHaveLength(2);
    for (const args of [{}, { ledger_id: id, project_key: "shop" }]) expect(() => hotspots(db, { group_by: "file", ...args })).toThrowError(expect.objectContaining({ code: "HOTSPOT_SCOPE_REQUIRED" }));
    expect(() => hotspots(db, { project_key: "shop", group_by: "file", dir: "src" })).toThrowError(expect.objectContaining({ code: "INVALID_PATH" }));
    expect(() => hotspots(db, { project_key: "none", group_by: "file" })).toThrowError(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
  });
});

describe("hotspots by filing day", () => {
  // Fixture-only: rewrite filing times in this test's temporary database.
  const filedOn = (title: string, at: string) => db.prepare("UPDATE bugs SET created_at=? WHERE title=?").run(at, title);
  const titled = (ledger_id: string, path: string, at: string, changes: Partial<AddBugArgs> = {}) => {
    const title = `filed ${count++}`;
    const id = bug(ledger_id, path, { title, ...changes });
    filedOn(title, at);
    return id;
  };

  it("counts one scan's burst as one day and ranks recurring places first", () => {
    const id = ledger("days"), args = { ledger_id: id, group_by: "file", actionable_only: false };
    for (let n = 0; n < 4; n++) titled(id, "src/a.ts", `2026-12-02T0${n}:00:00.000Z`);
    for (const day of ["2026-09-01", "2026-10-15", "2026-12-20"]) titled(id, "src/queues/q.ts", `${day}T12:00:00.000Z`);
    expect((hotspots(db, args).top as Top)[0]).toMatchObject({ file: "src/a.ts", bug_count: 4, filing_days: 1, first_filed: "2026-12-02", last_filed: "2026-12-02" });
    expect(hotspots(db, { ...args, rank_by: "filing_days" })).toMatchObject({ rank_by: "filing_days", top: [
      { file: "src/queues/q.ts", bug_count: 3, filing_days: 3, first_filed: "2026-09-01", last_filed: "2026-12-20" },
      { file: "src/a.ts", filing_days: 1 },
    ] });
  });

  it("keeps refuted and duplicate reports out of filing days even when they are counted", () => {
    const id = ledger("noise"), args = { ledger_id: id, group_by: "file", actionable_only: false };
    const first = titled(id, "src/a.ts", "2026-11-01T00:00:00.000Z");
    titled(id, "src/a.ts", "2026-11-02T00:00:00.000Z", { verdict: "refuted" });
    const repeat = titled(id, "src/a.ts", "2026-11-03T00:00:00.000Z");
    editBug(db, { ledger_id: id, bug_id: repeat, actor_id: "a", ...duplicateEditArgs(db, id, repeat, first) });
    expect((hotspots(db, args).top as Top)[0]).toMatchObject({ bug_count: 3, refuted: 1, duplicates: 1, filing_days: 1, first_filed: "2026-11-01" });
  });

  it("filters every counter by verdict, echoes the filter and binds it to the cursor", () => {
    const id = ledger("verdicts"), args = { ledger_id: id, group_by: "file", actionable_only: false };
    titled(id, "src/a.ts", "2026-11-01T00:00:00.000Z");
    titled(id, "src/a.ts", "2026-11-02T00:00:00.000Z", { verdict: "partial" });
    titled(id, "src/a.ts", "2026-11-03T00:00:00.000Z", { verdict: "refuted" });
    titled(id, "src/queues/q.ts", "2026-11-04T00:00:00.000Z", { verdict: "partial" });
    const confirmed = hotspots(db, { ...args, verdict: ["confirmed"] });
    expect(confirmed).toMatchObject({ verdict: ["confirmed"], total_entries: 1, top: [{ file: "src/a.ts", bug_count: 1, refuted: 0, filing_days: 1 }] });
    expect(hotspots(db, { ...args, verdict: ["partial", "confirmed", "partial"] })).toMatchObject({ verdict: ["confirmed", "partial"], total_entries: 2 });
    expect(hotspots(db, args)).not.toHaveProperty("verdict");
    expect(() => hotspots(db, { ...args, verdict: [] })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => hotspots(db, { ...args, verdict: ["certain"] })).toThrowError(expect.objectContaining({ code: "INVALID_ENUM" }));
    expect(() => hotspots(db, { ledger_id: id, group_by: "file", verdict: ["refuted"] })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER", field: "verdict" }));
    expect(hotspots(db, { ...args, verdict: ["refuted"] })).toMatchObject({ total_entries: 1, top: [{ file: "src/a.ts", bug_count: 1, refuted: 1, filing_days: 0 }] });
    const page = hotspots(db, { ...args, verdict: ["confirmed", "partial"], top: 1 });
    expect(page.next_cursor).toEqual(expect.any(String));
    expect(() => hotspots(db, { ...args, verdict: ["confirmed"], cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(hotspots(db, { ...args, verdict: ["partial", "confirmed"], cursor: page.next_cursor! }).top).toMatchObject([{ file: "src/queues/q.ts" }]);
  });

  it("leaves the day unknown for an unreadable filing time instead of failing", () => {
    const id = ledger("legacy"), args = { ledger_id: id, group_by: "file", actionable_only: false };
    titled(id, "src/a.ts", "not a time");
    expect((hotspots(db, args).top as Top)[0]).toMatchObject({ file: "src/a.ts", bug_count: 1, filing_days: 0 });
    expect((hotspots(db, args).top as Top)[0]).not.toHaveProperty("first_filed");
  });
});

describe("moved code", () => {
  const file = () => join(outer, "src/a.ts");
  const body = ["function total(items) {", "  let sum = 0;", "  for (const item of items) sum += item.price;", "  return sum;", "}", "", "export { total };"];
  const read = (id: string, bug_id: string, options = {}) => (getBug(db, { ledger_id: id, bug_id, ...options }).locations as Record<string, unknown>[])[0];
  const write = (lines: string[], eol = "\n") => writeFileSync(file(), lines.join(eol) + eol);

  it("reports the new lines when the same text stands in exactly one other place", () => {
    write(body); const id = ledger("moved"), filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 2, end_line: 4 } });
    expect(read(id, filed)).toMatchObject({ drift: "unchanged" }); expect(read(id, filed)).not.toHaveProperty("moved_to");
    write(["// new", "// header", ...body]);
    for (const options of [{}, { include_excerpts: false }]) expect(read(id, filed, options)).toMatchObject({ drift: "drifted", start_line: 2, moved_to: { start_line: 4, end_line: 6 } });
    expect(read(id, filed, { check_files: false })).not.toHaveProperty("moved_to");
  });

  it("does not call edited, deleted or trivial code moved", () => {
    write(body); const id = ledger("edited"), filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 2, end_line: 4 } }), brace = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 5 } });
    write(["// new", ...body.map(line => line.replace("item.price", "item.cost"))]);
    for (const reported of [filed, brace]) { const found = read(id, reported); expect(found.drift).toBe("drifted"); expect(found).not.toHaveProperty("moved_to"); expect(found).not.toHaveProperty("possible_start_lines"); }
  });

  it("lists every place instead of choosing when the text appears several times", () => {
    write(body); const id = ledger("copies"), filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 3 } });
    write(["// new", ...body, ...body]);
    const found = read(id, filed); expect(found.possible_start_lines).toEqual([4, 11]); expect(found).not.toHaveProperty("moved_to");
  });

  it("finds long ranges past the excerpt limit, very long lines and CRLF files", () => {
    const long = Array.from({ length: 80 }, (_, i) => `const step${i} = run(${i});`), wide = `const blob = "${"x".repeat(5000)}";`;
    for (const [lines, start, end, eol] of [[long, 5, 75, "\n"], [["first line here", wide, "last line here"], 2, 2, "\n"], [body, 2, 4, "\r\n"]] as const) {
      write([...lines], eol); const id = ledger(`l${count++}`), filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: start, end_line: end } });
      write(["// inserted", ...lines], eol);
      expect(read(id, filed)).toMatchObject({ drift: "drifted", moved_to: { start_line: start + 1, end_line: end + 1 } });
    }
    const id = ledger("tail"); write(long); const filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 5, end_line: 75 } });
    write(["// inserted", ...long.map((line, i) => i === 72 ? "const changed = true;" : line)]);
    expect(read(id, filed)).not.toHaveProperty("moved_to");
  });
});

describe("pointing a bug at its current location", () => {
  const lines = ["function total(items) {", "  let sum = 0;", "  for (const item of items) sum += item.price;", "  return sum;", "}"];
  const locations = (id: string, bug_id: string) => getBug(db, { ledger_id: id, bug_id }).locations as Record<string, unknown>[];

  it("follows moved code while the filed text stays in the history", () => {
    const file = join(outer, "src/a.ts"); writeFileSync(file, lines.join("\n")); const id = ledger("follow");
    const filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 3 }, additional_locations: [{ path: "src/queues/q.ts", start_line: 1 }] });
    writeFileSync(file, ["// one", "// two", ...lines].join("\n"));
    const target = locations(id, filed)[0].moved_to as { start_line: number; end_line: number };
    const change = { ledger_id: id, bug_id: filed, locations: [{ path: "src/a.ts", ...target }], expected_revision: 1, actor_id: "mover", replace_primary: true };
    expect(appendBugLocations(db, change)).toMatchObject({ revision: 2, added_count: 0, total_locations: 2, previous_primary: { start_line: 3 }, locations: [{ idx: 0, start_line: 5 }] });
    expect(locations(id, filed)).toMatchObject([{ primary: true, start_line: 5, drift: "unchanged" }, { path: "src/queues/q.ts" }]);
    const history = getBug(db, { ledger_id: id, bug_id: filed, include_history: true }).history as { field: string; actor: string; old_value: string }[];
    const entry = history.find(value => value.field === "primary_location")!;
    expect(entry.actor).toBe("mover"); expect(JSON.parse(entry.old_value)).toMatchObject({ start_line: 3, excerpt: lines[2] });
    expect(appendBugLocations(db, { ...change, expected_revision: 2 })).toMatchObject({ revision: 2, locations: [], duplicate_count: 1 });
    expect(() => appendBugLocations(db, change)).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
  });

  it("recaptures edited code at the same lines, and promotes a recorded location without listing it twice", () => {
    const file = join(outer, "src/a.ts"); writeFileSync(file, lines.join("\n")); const id = ledger("promote");
    const filed = bug(id, "src/a.ts", { location: { path: "src/a.ts", start_line: 3 }, additional_locations: [{ path: "src/queues/q.ts", start_line: 1 }, { path: "src/queues/q.ts", start_line: 4 }] });
    writeFileSync(file, lines.join("\n").replace("item.price", "item.cost"));
    const call = (revision: number, location: object) => appendBugLocations(db, { ledger_id: id, bug_id: filed, locations: [location as { path: string; start_line: number }], expected_revision: revision, actor_id: "a", replace_primary: true });
    expect(call(1, { path: "src/a.ts", start_line: 3 }).revision).toBe(2); expect(locations(id, filed)[0].drift).toBe("unchanged");
    expect(call(2, { path: "src/queues/q.ts", start_line: 4 }).total_locations).toBe(2);
    expect(locations(id, filed).map(location => [location.path, location.start_line])).toEqual([["src/queues/q.ts", 4], ["src/queues/q.ts", 1]]);
    expect(appendBugLocations(db, { ledger_id: id, bug_id: filed, locations: [{ path: "src/a.ts", start_line: 1 }], expected_revision: 3, actor_id: "a" })).toMatchObject({ added_count: 1, total_locations: 3 });
  });

  it("changes nothing for an invalid target, several targets or a closed ledger", () => {
    const id = ledger("refuse"), filed = bug(id, "src/a.ts", { verdict: "refuted" }), before = locations(id, filed);
    const call = (list: object[]) => appendBugLocations(db, { ledger_id: id, bug_id: filed, locations: list as never, expected_revision: 1, actor_id: "a", replace_primary: true });
    expect(() => call([{ path: "src/none.ts", start_line: 1 }])).toThrowError(expect.objectContaining({ code: "LOCATION_FILE_MISSING" }));
    expect(() => call([{ path: "src/a.ts", start_line: 1 }, { path: "src/a.ts", start_line: 2 }])).toThrowError(expect.objectContaining({ code: "INVALID_LOCATIONS" }));
    closeLedger(db, { ledger_id: id });
    expect(() => call([{ path: "src/a.ts", start_line: 1 }])).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(locations(id, filed)).toEqual(before);
  });

  it("discloses what its default filters hide, echoes its scope, and returns only the requested columns", () => {
    const id = ledger("disclose");
    const fixed = bug(id, "src/a.ts", { additional_locations: [{ path: "src/queues/q.ts", start_line: 2 }] });
    closeBug(db, { ledger_id: id, bug_id: fixed, actor_id: "a", resolution: "already_fixed" });
    bug(id, "src/queues/deep/d.ts", { additional_locations: [{ path: "src/queues-old/o.ts", start_line: 2 }] });
    const base = { ledger_id: id, group_by: "file" };
    // Default: open reports at their primary location. a.ts (fixed) and o.ts (secondary) are hidden.
    const plain = hotspots(db, base);
    expect(plain).toMatchObject({ actionable_only: true, include_additional: false, total_entries: 1,
      total_entries_all_outcomes: 2, total_entries_with_additional: 2 });
    expect((plain.top as Top).map(entry => entry.file)).toEqual(["src/queues/deep/d.ts"]);
    // Each hidden total equals what the matching flag really returns.
    expect(hotspots(db, { ...base, actionable_only: false }).total_entries).toBe(2);
    expect(hotspots(db, { ...base, include_additional: true }).total_entries).toBe(2);
    const everything = hotspots(db, { ...base, actionable_only: false, include_additional: true });
    expect(everything).toMatchObject({ include_additional: true, total_entries: 4 });
    expect(everything).not.toHaveProperty("total_entries_all_outcomes");
    expect(everything).not.toHaveProperty("total_entries_with_additional");
    // The verdict filter applies to the hidden totals too.
    expect(hotspots(db, { ...base, actionable_only: false, verdict: ["pending"] })).toMatchObject({ total_entries: 0, total_entries_with_additional: 0 });
    // dir and depth are echoed; fields keeps only the named columns plus the place.
    expect(hotspots(db, { ledger_id: id, group_by: "dir", dir: "src", depth: 1 })).toMatchObject({ dir: "src", depth: 1 });
    const slim = hotspots(db, { ...base, actionable_only: false, fields: ["filing_days", "bug_count"] });
    expect(slim.fields).toEqual(["bug_count", "filing_days"]);
    for (const row of slim.top as Top) expect(Object.keys(row).sort()).toEqual(["bug_count", "file", "filing_days"]);
    expect(() => hotspots(db, { ...base, fields: ["path"] })).toThrowError(expect.objectContaining({ field: "fields" }));
  });

  it("counts distinct fixes, so several reports closed by one commit count once", () => {
    const id = ledger("fixes");
    const [one, two, three] = [bug(id, "src/a.ts"), bug(id, "src/a.ts"), bug(id, "src/a.ts")];
    const refuted = bug(id, "src/a.ts", { verdict: "refuted" });
    for (const done of [one, two, three]) closeBug(db, { ledger_id: id, bug_id: done, actor_id: "a", resolution: "already_fixed" });
    // Pin fix references directly: one and two share a commit (in different case), three has its own, the refuted one is ignored.
    const update = db.prepare("UPDATE bugs SET commit_hash=? WHERE ledger_id=? AND seq=?");
    const pin = (hash: string, bugId: string) => expect(update.run(hash, id, Number(bugId.replace(/^\D+/, ""))).changes).toBe(1);
    pin("ABC123", one); pin("abc123", two); pin("def456", three); pin("fff999", refuted);
    const row = (hotspots(db, { ledger_id: id, group_by: "file", actionable_only: false }).top as Top)[0];
    expect(row).toMatchObject({ file: "src/a.ts", bug_count: 4, fixed: 3, distinct_fix_refs: 2 });
    expect((hotspots(db, { ledger_id: id, group_by: "file", actionable_only: false, fields: ["distinct_fix_refs"] }).top as Top)[0])
      .toEqual({ file: "src/a.ts", distinct_fix_refs: 2 });
  });
});
