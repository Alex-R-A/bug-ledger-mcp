import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { openDb, type Db } from "../src/db.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { searchTasks } from "../src/extended-ops.js";
import { addBug, addListItem, addScanTargets, appendBugNote, createLedger, createList, searchBugs, type AddBugArgs } from "../src/ops.js";
import { unknownParameterMessage } from "../src/parameter-hints.js";

let db: Db, work: string, repo: string, dbPath: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-terms-")); repo = join(work, "repo"); mkdirSync(join(repo, "src", "deep"), { recursive: true });
  writeFileSync(join(repo, "a.ts"), "1\n2\n"); dbPath = join(work, "l.db"); db = openDb(dbPath);
});
afterEach(() => { if (db.open) db.close(); rmSync(work, { recursive: true, force: true }); });

const ledger = (name: string, project_key = "p") => createLedger(db, { project_key, repo_path: repo, name }).ledger_id as string;
const bug = (ledger_id: string, title: string, changes: Partial<AddBugArgs> = {}) => addBug(db, {
  ledger_id, title, location: { path: "a.ts", start_line: 1 }, code_path: "path", invariant: "rule", failure: "breaks", evidence: "seen",
  reproduction: { steps: ["run"], observed: "bad", expected: "good" }, smallest_safe_fix: "fix", severity: "low", confidence: "high",
  categories: ["logic_bug"], actor_id: "a", ...changes,
}).bug_id as string;

describe("several search terms in one call", () => {
  it("returns exactly what one search per term returns, with each term's matches and totals", () => {
    const one = ledger("one"), two = ledger("two");
    bug(one, "Token expires", { reproduction: { steps: ["open cart"], observed: "bad", expected: "good" } });
    const noted = bug(one, "Slow page"); appendBugNote(db, { ledger_id: one, bug_id: noted, text: "Related to TOKEN refresh", actor_id: "a" });
    bug(two, "Cart total"); bug(two, "Unrelated");
    const queries = ["token", "cart", "zebra", "cart total"];
    for (const search of [searchBugs, searchCompactBugs]) {
      const together = search(db, { queries });
      const expected = new Map<string, string[]>();
      for (const query of queries) for (const found of search(db, { query }).bugs) {
        const key = `${found.ledger_id}/${found.bug_id}`; expected.set(key, [...expected.get(key) ?? [], query]);
      }
      expect(new Map(together.bugs.map(found => [`${found.ledger_id}/${found.bug_id}`, (found as { matched_queries?: string[] }).matched_queries]))).toEqual(expected);
      expect(together.total).toBe(3);
      expect(together.query_totals).toEqual(queries.map(query => ({ query, total: search(db, { query }).total })));
      expect(search(db, { query: "token" })).not.toHaveProperty("query_totals");
    }
  });

  it("keeps totals complete on every page and binds the cursor to the terms", () => {
    const id = ledger("pages"); for (let i = 0; i < 5; i++) bug(id, `alpha ${i}`); bug(id, "beta");
    for (const search of [searchBugs, searchCompactBugs]) {
      const first = search(db, { queries: ["alpha", "beta"], limit: 4 });
      const rest = search(db, { queries: ["alpha", "beta"], limit: 4, cursor: first.next_cursor! });
      expect([first.returned, rest.returned]).toEqual([4, 2]);
      expect(rest.query_totals).toEqual([{ query: "alpha", total: 5 }, { query: "beta", total: 1 }]);
      expect(() => search(db, { queries: ["alpha"], limit: 4, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
  });

  it("applies whole_word to each term and rejects unusable term lists", () => {
    const id = ledger("words"); bug(id, "concurrency"); bug(id, "currency");
    expect(searchBugs(db, { queries: ["currency"], whole_word: true }).total).toBe(1);
    for (const args of [{ queries: [] }, { queries: [" "] }, { queries: ["a"], query: "a" }, { queries: Array.from({ length: 51 }, (_, i) => `t${i}`) }]) {
      expect(() => searchBugs(db, args)).toThrowError(expect.objectContaining({ code: "INVALID_FILTER", field: "queries" }));
    }
  });

  it("filters by project, category and confidence, and projects the last two", () => {
    const here = ledger("here", "shop"), there = ledger("there", "other");
    bug(here, "one", { categories: ["security", "database"], confidence: "low" }); bug(here, "two"); bug(there, "three", { categories: ["security"] });
    const titles = (args: Parameters<typeof searchBugs>[1]) => searchBugs(db, args).bugs.map(found => found.title).sort();
    expect(titles({ project_key: "Shop" })).toEqual(["one", "two"]);
    expect(titles({ project_key: "shop", ledger_ids: [there] })).toEqual([]);
    expect(titles({ category: "Security" })).toEqual(["one", "three"]);
    expect(titles({ category: "security", confidence: "low" })).toEqual(["one"]);
    expect(searchCompactBugs(db, { confidence: "low", fields: ["categories", "confidence"] }).bugs).toMatchObject([{ categories: ["database", "security"], confidence: "low" }]);
    expect(() => searchBugs(db, { project_key: "missing" })).toThrowError(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
    expect(() => searchBugs(db, { category: "styling" })).toThrowError(expect.objectContaining({ field: "category" }));
  });
});

describe("add_files from Git", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  it("adds tracked files only, can be limited to a literal directory, and reports deleted ones", () => {
    for (const path of ["src/b.ts", "src/deep/c.ts", "src/deep/d [x].ts"]) writeFileSync(join(repo, path), "x");
    git("init", "-q"); git("add", "-A"); writeFileSync(join(repo, "untracked.ts"), "x"); unlinkSync(join(repo, "src", "b.ts"));
    const id = ledger("files"), add = (args: object) => addScanTargets(db, { ledger_id: id, actor_id: "a", ...args });
    expect(add({ all_tracked: true, dir: "src/deep" })).toEqual({ added: 2, duplicates: 0, remaining: 2, rejected: [], rejected_total: 0 });
    expect(add({ all_tracked: true })).toEqual({ added: 1, duplicates: 2, remaining: 3, rejected: [{ path: "src/b.ts", reason: "LOCATION_FILE_MISSING" }], rejected_total: 1 });
    expect(() => add({ all_tracked: true, dir: "src/*" })).toThrowError(expect.objectContaining({ code: "NO_TRACKED_FILES" }));
    expect(() => add({ all_tracked: true, dir: ".." })).toThrowError(expect.objectContaining({ code: "LOCATION_OUTSIDE_PROJECT" }));
    for (const args of [{}, { paths: ["a.ts"], all_tracked: true }, { paths: ["a.ts"], dir: "src" }]) {
      expect(() => add(args)).toThrowError(expect.objectContaining({ code: "INVALID_FILE_SELECTION" }));
    }
  });
  it("explains that a plain folder has no Git file list", () => {
    const id = ledger("plain");
    expect(() => addScanTargets(db, { ledger_id: id, actor_id: "a", all_tracked: true })).toThrowError(expect.objectContaining({ code: "TRACKED_FILES_UNAVAILABLE" }));
  });
});

describe("task search index", () => {
  it("restores optional lookup indexes on reopen without losing null-status tasks", () => {
    const id = ledger("lookups"), { list_id } = createList(db, { ledger_id: id, name: "l", actor_id: "a" });
    const { item_id } = addListItem(db, { list_id, content: "pending", actor_id: "a" });
    db.prepare("UPDATE list_items SET status=NULL WHERE id=?").run(item_id);
    const probes = {
      idx_list_items_scoped: "SELECT id,created_at,status FROM list_items WHERE list_id='x' AND kind='task' AND status IS NOT 'done' ORDER BY created_at,id",
      idx_queue_items_reference: "SELECT id FROM queue_items WHERE reference_kind='item' AND reference_id='x'",
      idx_bugs_duplicate_target: "SELECT uid FROM bugs WHERE duplicate_of_uid='x' ORDER BY uid",
    };
    for (const name of Object.keys(probes)) db.exec("DROP INDEX " + name);
    const pending = searchTasks(db, { list_id, status: "pending" });
    expect(pending.tasks).toMatchObject([{ item_id, status: "pending" }]);
    db.close(); db = openDb(dbPath, { initialize: false });
    expect(searchTasks(db, { list_id, status: "pending" })).toEqual(pending);
    for (const [name, sql] of Object.entries(probes)) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[];
      expect(plan.map(row => row.detail).join()).toContain(name);
    }
  });

  it("is added to an existing database on open and lets a search avoid the task rows", () => {
    const id = ledger("tasks"), { list_id } = createList(db, { ledger_id: id, name: "l", actor_id: "a" });
    addListItem(db, { list_id, content: "Find me", data: { big: "x".repeat(20000) }, actor_id: "a" });
    db.exec("DROP INDEX idx_list_items_search"); const before = searchTasks(db, { query: "find" }); db.close();
    db = openDb(dbPath);
    expect(searchTasks(db, { query: "find" })).toEqual(before);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT i.id,i.created_at,i.list_id,l.ledger_id,i.content FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.kind='task' ORDER BY i.created_at,i.id").all() as { detail: string }[];
    expect(plan.map(step => step.detail).join()).toContain("COVERING INDEX idx_list_items_search");
  });
  it("does not stop a server from opening a database another writer has locked", () => {
    db.exec("DROP INDEX idx_list_items_search");
    const writer = new Database(dbPath); writer.exec("BEGIN IMMEDIATE");
    try { const second = openDb(dbPath, { initialize: false }); expect(second.prepare("SELECT COUNT(*) FROM list_items").pluck().get()).toBe(0); second.close(); }
    finally { writer.exec("ROLLBACK"); writer.close(); }
  }, 20_000);
});

describe("unknown parameter messages", () => {
  const shape = z.strictObject({ ledger_ids: z.array(z.string()), bug_ids: z.array(z.string()).optional(), invariant: z.string(), references: z.array(z.string()),
    metadata: z.strictObject({ role: z.string() }).optional(), items: z.array(z.strictObject({ label: z.string() })).optional() }).shape;
  it.each([["ledger_id", "use ledger_ids."], ["bug_id", "use bug_ids."], ["expected_invariant", "use invariant."], ["refs", "use references."],
    ["role", "belongs inside metadata."], ["label", "belongs inside items."], ["zebra", "is not accepted."]])("explains %s", (key, hint) => {
    const message = unknownParameterMessage([key], shape)!;
    expect(message).toContain(hint); expect(message).toContain("Accepted here: ledger_ids, bug_ids");
  });
});
