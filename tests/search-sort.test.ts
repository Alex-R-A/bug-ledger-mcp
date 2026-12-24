import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger, searchBugs, type BugSearchArgs } from "../src/ops.js";
import { searchCompactBugs } from "../src/compact-search.js";

let work: string, db: Db, ledgers: string[];
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-search-sort-")));
  db = openDb(join(work, "l.db"));
  ledgers = ["one", "two"].map(name => {
    mkdirSync(join(work, name)); writeFileSync(join(work, name, "a.ts"), "one\n");
    return createLedger(db, { project_key: "p", repo_path: join(work, name), name }).ledger_id;
  }).sort();
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function file(ledger: number, title: string, created_at: string, failure = "f"): string {
  const { bug_id } = addBug(db, { ledger_id: ledgers[ledger], actor_id: "a", title, code_path: "c", invariant: "i", failure,
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high",
    categories: ["logic_bug"], location: { path: "a.ts", start_line: 1 } });
  db.prepare("UPDATE bugs SET created_at=? WHERE ledger_id=? AND title=?").run(created_at, ledgers[ledger], title);
  return bug_id;
}
type Found = { bugs: { ledger_id: string; bug_id: string }[]; next_cursor: string | null; total: number; title_matches?: number };
const readers: [string, (args: BugSearchArgs) => Found][] = [
  ["summary", args => searchBugs(db, args)], ["compact", args => searchCompactBugs(db, { ...args, fields: ["title"] })],
];
const titles = (found: Found) => found.bugs.map(bug => (bug as unknown as { title: string }).title);
function walk(read: (args: BugSearchArgs) => Found, args: BugSearchArgs): string[] {
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = read({ ...args, limit: 1, ...(cursor === undefined ? {} : { cursor }) });
    seen.push(...titles(page)); cursor = page.next_cursor ?? undefined;
    expect(seen.length).toBeLessThan(20);
  } while (cursor !== undefined);
  return seen;
}
function seed(): void {
  // The +02:00 time reads as the latest text but is an earlier instant than "newest".
  file(0, "old token", "2026-01-01T00:00:00.000Z"); file(0, "middle", "2026-02-02T01:00:00.000+02:00", "a token here");
  file(1, "newest", "2026-02-02T00:30:00.000Z", "a token here"); file(1, "oldest", "2025-12-01T00:00:00.000Z", "a token here");
  file(1, "later token", "2026-01-05T00:00:00.000Z"); file(1, "unrelated", "2026-03-01T00:00:00.000Z");
}

it.each(readers)("%s: sorts every page and drops nothing", (_name, read) => {
  seed();
  const plain = read({ query: "token" });
  expect(titles(plain)).toEqual(["old token", "middle", "newest", "oldest", "later token"]);
  expect(plain).toMatchObject({ total: 5, title_matches: 2 });
  const expected = { newest: ["newest", "middle", "later token", "old token", "oldest"], title_first: ["later token", "old token", "newest", "middle", "oldest"] };
  for (const sort of ["newest", "title_first"] as const) {
    expect(read({ query: "token", sort })).toMatchObject({ total: 5, title_matches: 2 });
    expect(titles(read({ query: "token", sort }))).toEqual(expected[sort]);
    expect(walk(read, { query: "token", sort })).toEqual(expected[sort]);
  }
  expect(walk(read, { sort: "newest" })).toEqual(["unrelated", ...expected.newest]);
  expect(read({ sort: "newest" })).not.toHaveProperty("title_matches");
});

it.each(readers)("%s: equal times still give one fixed order", (_name, read) => {
  const at = "2026-01-01T00:00:00.000Z";
  for (const [ledger, title] of [[0, "a1"], [0, "a2"], [1, "b1"], [1, "b2"]] as const) file(ledger, title, at);
  expect(walk(read, { sort: "newest" })).toEqual(["a2", "a1", "b2", "b1"]);
});

it.each(readers)("%s: any searched term in the title counts, and whole_word applies to it", (_name, read) => {
  file(0, "tokens expire", "2026-01-01T00:00:00.000Z", "a token and a lock"); file(0, "lock held", "2026-01-02T00:00:00.000Z"); file(0, "other", "2026-01-03T00:00:00.000Z", "a lock and a token");
  expect(read({ queries: ["token", "lock"], sort: "title_first" })).toMatchObject({ total: 3, title_matches: 2,
    query_totals: [{ query: "token", total: 2 }, { query: "lock", total: 3 }] });
  expect(titles(read({ queries: ["token", "lock"], sort: "title_first" }))).toEqual(["lock held", "tokens expire", "other"]);
  expect(titles(read({ query: "token", whole_word: true, sort: "title_first" }))).toEqual(["other", "tokens expire"]);
  expect(read({ query: "token", whole_word: true })).toMatchObject({ total: 2, title_matches: 0 });
});

it.each(readers)("%s: a cursor keeps its sort, and a new match makes it stale", (_name, read) => {
  seed();
  const { next_cursor } = read({ query: "token", sort: "newest", limit: 2 }), cursor = next_cursor!;
  for (const sort of [undefined, "title_first"] as const) expect(() => read({ query: "token", sort, limit: 2, cursor })).toThrow(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  expect(titles(read({ query: "token", sort: "newest", limit: 2, cursor }))).toEqual(["later token", "old token"]);
  file(0, "another token", "2026-05-01T00:00:00.000Z");
  expect(() => read({ query: "token", sort: "newest", limit: 2, cursor })).toThrow(expect.objectContaining({ code: "CURSOR_STALE" }));
});

it.each(readers)("%s: refuses title_first without a search term, and unknown sorts", (_name, read) => {
  expect(() => read({ sort: "title_first" })).toThrow("sort=title_first requires query or queries");
  expect(() => read({ sort: "oldest" as "newest" })).toThrow("sort must be newest or title_first");
});
