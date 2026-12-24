import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, closeBug, createLedger, editBug, findDuplicateCandidates, getBug, hotspots, searchBugs, type AddBugArgs } from "../src/ops.js";
import { setBugWork } from "../src/workflow.js";
import { duplicateEditArgs } from "./duplicate-test-helpers.js";

// Every answer below is compared with one worked out from this plain list, not
// with a value copied from Ledger's own output.
interface Known {
  ledger: string; id: string; title: string; note?: string; severity: string; confidence: string; category: string; tags: string[]; paths: string[];
  verdict: string; resolution: string; duplicate: boolean; assigned: string | null; state: string | null; blocked: boolean; reporter: string;
}
const pick = <T,>(values: readonly T[], index: number) => values[index % values.length];
const SEVERITIES = ["critical", "high", "medium", "low", "informational"] as const, FILES = ["src/a.ts", "src/ui/b.ts", "src/ui/deep/c.ts", "src/ui-old/d.ts", "top.ts"] as const;
let work: string, db: Db, nested: string; const known: Known[] = [], ledgers: Record<string, { id: string; root: string; project: string }> = {};

beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-answers-"))); nested = join(work, "src");
  for (const file of FILES) { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n")); }
  db = openDb(join(work, "l.db"));
  for (const [name, root, project] of [["one", work, "shop"], ["two", nested, "shop"], ["three", work, "other"]] as const) ledgers[name] = { id: createLedger(db, { project_key: project, repo_path: root, name }).ledger_id, root, project };
  for (let index = 0; index < 72; index++) {
    const { id: ledger_id, root } = ledgers[pick(["one", "one", "two", "three"], index)], files = FILES.filter(file => root === work || file.startsWith("src/")).map(file => root === work ? file : file.slice(4));
    const first = pick(files, index + Math.floor(index / 4)), second = index % 5 === 0 ? pick(files, index + Math.floor(index / 4) + 2) : undefined, line = 1 + index % 70;
    const entry: Known = { ledger: ledger_id, id: "", title: `${pick(["Alpha", "beta", "ALPHABET", "gamma"], index)} failure ${index}`, severity: pick(SEVERITIES, index * 3), confidence: pick(["super_high", "high", "low"], index), category: pick(["security", "logic_bug", "performance"], index * 2),
      tags: [...new Set([pick(["ui", "api"], index), pick(["slow", "ui", "crash"], index)])], paths: [first, ...(second ? [second] : [])].map(path => join(root, path)), verdict: pick(["pending", "confirmed", "refuted", "partial", "confirmed"], index), resolution: "open", duplicate: false,
      assigned: pick([null, "ann", "bob"], index), state: pick([null, "testing"], index), blocked: index % 7 === 0, reporter: pick(["r1", "r2"], Math.floor(index / 3)) };
    entry.id = addBug(db, { ledger_id, title: entry.title, location: { path: first, start_line: line, end_line: line }, ...(second ? { additional_locations: [{ path: second, start_line: line, end_line: line }] } : {}), code_path: "c", invariant: "i", failure: "f", reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x",
      severity: entry.severity, confidence: entry.confidence, categories: [entry.category], tags: entry.tags, actor_id: entry.reporter, model: "synthetic/s/1", ...(entry.verdict === "pending" ? {} : { verdict: entry.verdict, verdict_rationale: "r", counter_evidence: "c" }) } as AddBugArgs).bug_id;
    if (entry.assigned || entry.state || entry.blocked) setBugWork(db, { ledger_id, bug_id: entry.id, expected_revision: 1, actor_id: "m", ...(entry.assigned ? { assigned_to: entry.assigned } : {}), ...(entry.state ? { work_state: entry.state } : {}), ...(entry.blocked ? { blocking_reason: "waits" } : {}) });
    if (index % 11 === 3) { entry.note = "hidden Alpha note"; appendBugNote(db, { ledger_id, bug_id: entry.id, text: entry.note, actor_id: "m" }); }
    const earlier = known.find(other => other.ledger === ledger_id && !other.duplicate);
    if (index % 13 === 12 && earlier) { editBug(db, { ledger_id, bug_id: entry.id, actor_id: "m", ...duplicateEditArgs(db, ledger_id, entry.id, earlier.id) }); entry.duplicate = true; }
    else if (entry.verdict !== "refuted" && index % 6 === 1) { closeBug(db, { ledger_id, bug_id: entry.id, actor_id: "m", resolution: "already_fixed" }); entry.resolution = "already_fixed"; }
    else if (entry.verdict !== "refuted" && index % 6 === 3) { closeBug(db, { ledger_id, bug_id: entry.id, actor_id: "m", resolution: "wont_fix", resolution_reason: "r" }); entry.resolution = "wont_fix"; }
    known.push(entry);
  }
});
afterAll(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const actionable = (bug: Known) => bug.resolution === "open" && bug.verdict !== "refuted" && !bug.duplicate;
const has = (bug: Known, term: string) => [bug.title, bug.note ?? ""].some(text => text.toLowerCase().includes(term.toLowerCase()));
const filters = (): [Record<string, unknown>, (bug: Known) => boolean][] => [
  [{ ledger_ids: [ledgers.one.id, ledgers.three.id] }, bug => bug.ledger !== ledgers.two.id], [{ project_key: "Shop" }, bug => bug.ledger !== ledgers.three.id],
  [{ query: " ALPHA " }, bug => has(bug, "alpha")], [{ queries: ["beta", " Note"] }, bug => has(bug, "beta") || has(bug, "note")], [{ query: "alpha", whole_word: true }, bug => [bug.title, bug.note ?? ""].some(text => /\balpha\b/i.test(text))],
  [{ status: "open" }, bug => bug.resolution === "open"], [{ status: "closed" }, bug => bug.resolution !== "open"], [{ tags: ["UI"] }, bug => bug.tags.includes("ui")], [{ tags: ["ui", "slow"] }, bug => bug.tags.includes("ui") && bug.tags.includes("slow")],
  [{ severity: "HIGH" }, bug => bug.severity === "high"], [{ confidence: "super high" }, bug => bug.confidence === "super_high"], [{ category: "security" }, bug => bug.category === "security"], [{ verdict: "confirmed" }, bug => bug.verdict === "confirmed"],
  [{ assigned_to: null }, bug => bug.assigned === null], [{ assigned_to: " ann " }, bug => bug.assigned === "ann"], [{ work_state: " testing " }, bug => bug.state === "testing"], [{ has_blocker: true }, bug => bug.blocked], [{ has_blocker: false }, bug => !bug.blocked],
  [{ actionable_only: true }, actionable], [{ reporter_actor: "r2" }, bug => bug.reporter === "r2"], [{ file: join(work, "src/ui/b.ts") }, bug => bug.paths.includes(join(work, "src/ui/b.ts"))], [{ file: pathToFileURL(join(work, "top.ts")).href }, bug => bug.paths.includes(join(work, "top.ts"))],
  [{ dir: join(work, "src/ui") }, bug => bug.paths.some(path => path.startsWith(join(work, "src/ui") + "/"))], [{ dir: "/" }, () => true], [{ created_since: "2100-01-01T00:00:00Z" }, () => false], [{ created_since: "2020-01-01T00:00:00Z" }, () => true], [{ resolved_since: "2020-01-01T00:00:00Z" }, bug => bug.resolution !== "open"], [{ changed_since: "2100-01-01T00:00:00Z" }, () => false],
];
const key = (bug: { ledger_id: string; bug_id: string }) => `${bug.ledger_id}/${bug.bug_id}`, knownKey = (bug: Known) => `${bug.ledger}/${bug.id}`;
const found = (args: object) => searchBugs(db, { limit: 500, ...args }).bugs.map(key).sort(), expected = (...tests: ((bug: Known) => boolean)[]) => known.filter(bug => tests.every(test => test(bug))).map(knownKey).sort();

describe("bug search", () => {
  it("returns exactly the bugs that match each filter", () => {
    for (const [args, test] of filters()) expect(found(args), JSON.stringify(args)).toEqual(expected(test));
    expect(expected(filters()[2][1]).length).toBeGreaterThan(expected(filters()[4][1]).length);
  });
  it("returns exactly the bugs that match every pair of filters", () => {
    const all = filters(); let compared = 0;
    for (const [index, [left, leftTest]] of all.entries()) for (const [right, rightTest] of all.slice(index + 1)) {
      if (Object.keys(left).some(name => name in right) || ("query" in left && "queries" in right) || ("queries" in left && "query" in right) || ("resolved_since" in right && left.status === "open")) continue;
      const actual = found({ ...left, ...right }), wanted = expected(leftTest, rightTest); if (actual.join() !== wanted.join()) expect(actual, JSON.stringify({ ...left, ...right })).toEqual(wanted); compared++;
    }
    expect(compared).toBeGreaterThan(300);
  });
  it("finds one bug by its ID in each selected ledger", () => {
    const id = known[0].id; expect(found({ bug_id: id })).toEqual(known.filter(bug => bug.id === id).map(knownKey).sort()); expect(found({ bug_id: id, ledger_ids: [known[0].ledger] })).toEqual([knownKey(known[0])]); expect(found({ bug_id: "B-999" })).toEqual([]);
  });
  it("keeps a page's filters: its cursor works only with the same ones", () => {
    const wide = { limit: 1 }, cursor = searchBugs(db, wide).next_cursor!;
    for (const [args] of filters()) {
      expect(() => searchBugs(db, { ...wide, ...args, cursor }), JSON.stringify(args)).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
      const seen: string[] = []; let next: string | undefined; do { const page = searchBugs(db, { limit: 7, ...args, cursor: next }); seen.push(...page.bugs.map(key)); next = page.next_cursor ?? undefined; } while (next); expect(seen.sort(), JSON.stringify(args)).toEqual(found(args));
    }
  });
  it("shows whether the reporter judged their own report, the canonical bug, and the primary place", () => {
    for (const bug of searchBugs(db, { limit: 500 }).bugs) {
      const entry = known.find(other => knownKey(other) === key(bug))!; expect(bug).toMatchObject({ actionable: actionable(entry), self_verified: entry.verdict !== "pending", resolution: entry.resolution, verdict: entry.verdict }); expect("canonical_bug_ref" in bug).toBe(entry.duplicate);
      expect((bug as unknown as { locations: { primary: boolean }[] }).locations.map(location => location.primary)).toEqual(entry.paths.map((_, index) => index === 0));
    }
  });
});

describe("the heatmap", () => {
  const score = (bug: Known, actionableOnly: boolean) => ({ bug_count: !actionableOnly || actionable(bug) ? 1 : 0, open: 0, fixed: 0, wont_fix: 0, refuted: 0, duplicates: 0, ...(bug.verdict === "refuted" ? { refuted: 1 } : bug.duplicate ? { duplicates: 1 } : bug.resolution === "open" ? { open: 1 } : bug.resolution === "wont_fix" ? { wont_fix: 1 } : { fixed: 1 }) });
  const ancestors = (path: string, root: string) => { const list: string[] = []; for (let dir = dirname(path); ; dir = dirname(dir)) { list.unshift(dir); if (dir === root) return list; } };
  const answer = (bugs: Known[], options: { actionableOnly: boolean; additional: boolean; places: (path: string) => string[] }) => {
    const totals = new Map<string, Record<string, number> & { severity?: never }>(), severities = new Map<string, Record<string, number>>(), sources = new Map<string, Set<string>>();
    // Filing days come from each report's stored filing time, so a run that crosses midnight UTC still agrees.
    const filedAt = new Map(bugs.map(bug => [knownKey(bug), String((getBug(db, { ledger_id: bug.ledger, bug_id: bug.id }) as { created_at: string }).created_at).slice(0, 10)]));
    const filed = new Map<string, Set<string>>(), fixes = new Map<string, Set<string>>();
    // Fix references come from each report's stored commit_hash, case-folded.
    const fixOf = new Map(bugs.map(bug => [knownKey(bug), (getBug(db, { ledger_id: bug.ledger, bug_id: bug.id }) as { commit_hash?: string | null }).commit_hash?.trim().toLowerCase() || undefined]));
    for (const bug of bugs) for (const place of new Set((options.additional ? bug.paths : bug.paths.slice(0, 1)).flatMap(options.places))) {
      const total = totals.get(place) ?? {}; for (const [name, value] of Object.entries(score(bug, options.actionableOnly))) total[name] = (total[name] ?? 0) + value; totals.set(place, total as never); sources.set(place, (sources.get(place) ?? new Set()).add(bug.ledger));
      const severity = severities.get(place) ?? Object.fromEntries(SEVERITIES.map(name => [name, 0])); if (bug.verdict !== "refuted" && !bug.duplicate) severity[bug.severity]++; severities.set(place, severity);
      if ((!options.actionableOnly || actionable(bug)) && bug.verdict !== "refuted" && !bug.duplicate) {
        filed.set(place, (filed.get(place) ?? new Set()).add(filedAt.get(knownKey(bug))!));
        const fix = fixOf.get(knownKey(bug)); if (fix) fixes.set(place, (fixes.get(place) ?? new Set()).add(fix));
      }
    }
    return new Map([...totals].filter(([, total]) => total.bug_count > 0).map(([place, total]) => [place, { ...total, severity: severities.get(place), ledgers: sources.get(place)!.size,
      ...(filed.has(place) ? (days => ({ filing_days: days.length, first_filed: days[0], last_filed: days[days.length - 1] }))([...filed.get(place)!].sort()) : { filing_days: 0 }), distinct_fix_refs: fixes.get(place)?.size ?? 0 }]));
  };
  it("gives the counts worked out by hand for every grouping, scope and depth", () => {
    const shop = known.filter(bug => bug.ledger !== ledgers.three.id), under = (dir: string) => (path: string) => path.startsWith(`${dir}/`);
    for (const actionableOnly of [true, false]) for (const additional of [true, false]) {
      const common = { project_key: "shop", actionable_only: actionableOnly, include_additional: additional, top: 500 };
      const check = (args: object, places: (path: string) => string[]) => {
        const result = hotspots(db, { ...common, ...args } as Parameters<typeof hotspots>[1]), wanted = answer(shop, { actionableOnly, additional, places }), top = result.top as Record<string, unknown>[];
        expect(new Map(top.map(({ file, dir, ...rest }) => [file ?? dir, rest])), JSON.stringify({ ...common, ...args })).toEqual(wanted); expect(result.total_entries).toBe(wanted.size); expect(result.ledgers).toBe(2);
        const rank = top.map(entry => { const value = entry as Record<string, number>; return [actionableOnly ? value.open : value.open + value.fixed + value.wont_fix, value.bug_count]; }); expect(rank).toEqual([...rank].sort((a, b) => b[0] - a[0] || b[1] - a[1]));
      };
      check({ group_by: "file" }, path => [path]); check({ group_by: "dir" }, path => ancestors(path, work)); check({ group_by: "dir", depth: 1 }, path => { const all = ancestors(path, work); return [all[Math.min(1, all.length - 1)]]; }); check({ group_by: "dir", depth: 2 }, path => { const all = ancestors(path, work); return [all[Math.min(2, all.length - 1)]]; });
      const ui = join(work, "src/ui"); check({ group_by: "file", dir: ui }, path => under(ui)(path) ? [path] : []); check({ group_by: "dir", dir: ui }, path => under(ui)(path) ? ancestors(path, ui) : []);
    }
  });
  it("uses paths relative to the repository for one ledger", () => {
    const result = hotspots(db, { ledger_id: ledgers.two.id, group_by: "dir", actionable_only: false, top: 1 }); expect(result.top).toMatchObject([{ dir: "." }]); expect(result.total_entries).toBeGreaterThan(1);
    expect((hotspots(db, { ledger_id: ledgers.two.id, group_by: "file", dir: "ui", actionable_only: false }).top as unknown as { file: string }[]).map(entry => entry.file).sort()).toEqual([...new Set(known.filter(bug => bug.ledger === ledgers.two.id).map(bug => relative(nested, bug.paths[0])).filter(path => path.startsWith("ui/")))].sort());
    for (const depth of [0, 1.5, -1]) expect(() => hotspots(db, { ledger_id: ledgers.two.id, group_by: "dir", depth })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER", field: "depth" })); expect(() => hotspots(db, { project_key: "shop", group_by: "dir", dir: "src" })).toThrowError(expect.objectContaining({ code: "INVALID_PATH" }));
  });
});

describe("overlapping reports", () => {
  it("are grouped when they share a line, directly or through another report, and listed largest group first", () => {
    const ledger_id = createLedger(db, { project_key: "dup", repo_path: work, name: "dup" }).ledger_id;
    const at = (path: string, start_line: number, end_line: number, title: string) => addBug(db, { ledger_id, title, location: { path, start_line, end_line }, code_path: "c", invariant: "i", failure: "f", reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "a", model: "synthetic/s/1" }).bug_id;
    const pair = [at("src/a.ts", 1, 5, "cart total wrong"), at("src/a.ts", 5, 6, "cart total wrong")], chain = [at("src/ui/b.ts", 30, 40, "one"), at("src/ui/b.ts", 10, 20, "two"), at("src/ui/b.ts", 20, 30, "three")]; at("src/a.ts", 7, 9, "alone"); at("src/ui/b.ts", 41, 50, "alone too");
    const scan = findDuplicateCandidates(db, { ledger_id }), groups = scan.clusters.map(cluster => [cluster.file, cluster.bugs.map(bug => bug.bug_id).sort()]); expect(groups).toHaveLength(2); expect(new Map(groups as [string, string[]][])).toEqual(new Map([["src/a.ts", pair.sort()], ["src/ui/b.ts", chain.sort()]]));
  });
});

describe("where changed code went", () => {
  // Small repeatable generator, so a failure can be run again.
  const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  it("agrees with a direct search of the file after many random edits", () => {
    const ledger_id = createLedger(db, { project_key: "moves", repo_path: work, name: "moves" }).ledger_id, path = join(work, "moving.ts"), outcomes = { unchanged: 0, moved: 0, several: 0, gone: 0, trivial: 0 };
    for (let round = 0; round < 120; round++) {
      const next = random(round + 1), between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
      const line = () => next() < 0.25 ? "}" : `const item${between(0, 5)} = load(${between(0, 2)});`, before = Array.from({ length: between(5, 20) }, line), start = between(1, before.length), end = Math.min(before.length, start + between(0, 3));
      writeFileSync(path, before.join("\n") + "\n");
      const bug_id = addBug(db, { ledger_id, title: `r${round}`, location: { path: "moving.ts", start_line: start, end_line: end }, code_path: "c", invariant: "i", failure: "f", reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "a", model: "synthetic/s/1" }).bug_id;
      const block = before.slice(start - 1, end), after = [...before]; for (let edit = between(1, 4); edit > 0; edit--) { const at = between(0, after.length), kind = between(0, 3); if (kind < 2) after.splice(at, 0, line()); else if (kind === 2) after.splice(at, 1); else after.splice(at, 0, ...block); }
      writeFileSync(path, after.join("\n") + (round % 3 ? "\n" : ""));
      const same = (index: number) => block.every((text, offset) => after[index + offset] === text), places = after.map((_, index) => index).filter(same).map(index => index + 1).slice(0, 10), trivial = (block.join("").match(/\w/g) ?? []).length < 12;
      const location = (getBug(db, { ledger_id, bug_id }).locations as Record<string, unknown>[])[0], label = JSON.stringify({ round, block, after, start, end });
      if (same(start - 1)) { expect(location.drift, label).toBe("unchanged"); outcomes.unchanged++; }
      else expect(location.drift, label).toBe("drifted");
      const wanted = same(start - 1) || trivial ? [] : places;
      expect(location.moved_to, label).toEqual(wanted.length === 1 ? { start_line: wanted[0], end_line: wanted[0] + end - start } : undefined); expect(location.possible_start_lines, label).toEqual(wanted.length > 1 ? wanted : undefined);
      if (!same(start - 1)) outcomes[trivial ? "trivial" : wanted.length === 1 ? "moved" : wanted.length ? "several" : "gone"]++;
    }
    expect(Math.min(...Object.values(outcomes)), JSON.stringify(outcomes)).toBeGreaterThan(3);
  });
});
