import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger, getBug, ledgerDetail, listBugs } from "../src/ops.js";
import { correctBug } from "../src/workflow.js";

const rawCategories = ' [ "Security", "Logic-Bug", "security" ]\n';
let work: string, repo: string, database: string, ledger: string, db: Db;
let ids: { canonical: string; legacy: string; memory: string; unknown: string }, client: Client | undefined;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-category-")));
  repo = join(work, "project"); mkdirSync(repo); writeFileSync(join(repo, "app.ts"), "export const value = 1;\n");
  database = join(work, "fixture.db"); db = openDb(database);
  ledger = createLedger(db, { project_key: "legacy_category", repo_path: repo, name: "fixture", bug_prefix: "CATEGORY" }).ledger_id;
  const bug = (title: string, category: string, severity = "low") => addBug(db, {
    ledger_id: ledger, title, location: { path: "app.ts", start_line: 1 }, code_path: "Read the value.",
    invariant: "The value stays correct.", failure: "The value changes.", evidence: "Synthetic evidence.",
    reproduction: { steps: ["Read the value."], observed: "Wrong value.", expected: "Correct value." },
    smallest_safe_fix: "Preserve the value.", severity, confidence: "high", categories: [category], tags: ["campaign"],
    actor_id: "finder", model: "synthetic/legacy-category/1",
  }).bug_id;
  ids = { canonical: bug("canonical fixture", "logic_bug"), legacy: bug("legacy fixture", "logic_bug", "high"),
    memory: bug("memory fixture", "memory"), unknown: bug("unknown fixture", "other") };
  store(rawCategories); db.prepare("UPDATE bugs SET categories=? WHERE public_id=?").run('["old-custom-category"]', ids.unknown);
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});
function store(value: string) { db.prepare("UPDATE bugs SET categories=? WHERE public_id=?").run(value, ids.legacy); }
function state() {
  return (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[]).map(({ name }) => ({ name,
    rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).raw().safeIntegers(true).all() }));
}
function equivalent() {
  return { ledger_id: ledger, bug_id: ids.legacy, expected_revision: 1, actor_id: "reviewer",
    override_reason: "Equivalent category spellings must preserve original evidence.", changes: { categories: ["logic_bug", "security"] } };
}
async function connect() {
  client = new Client({ name: "legacy-category-filter", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport);
}
type Page = { total: number; returned: number; bugs: { bug_id: string; categories: string[] }[] };
async function call<T>(name: string, args: Record<string, unknown>) {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true); expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

describe("legacy category filter identity", () => {
  it("source finds the exact legacy fixture without rewriting equivalent categories", () => {
    const before = state();
    const result = listBugs(db, { ledger_id: ledger, category: "logic_bug" });
    expect(result.total).toBe(2); expect(result.bugs.map(row => row.bug_id)).toEqual([ids.legacy, ids.canonical]);
    expect(result.bugs[0].categories).toEqual(["Security", "Logic-Bug", "security"]);
    expect(correctBug(db, equivalent())).toMatchObject({ changed: [], revision: 1 });
    expect(listBugs(db, { ledger_id: ledger, category: "Logic-Bug" }).bugs.map(row => row.bug_id)).toEqual([ids.legacy, ids.canonical]);
    expect(state()).toEqual(before);
  });

  it.each(["logic_bug", "Logic-Bug", "Logic Bug", " LOGIC BUG "])("normalizes requested category %j with the existing cursor scope", category => {
    const before = state(), first = listBugs(db, { ledger_id: ledger, category, limit: 1 });
    expect(first).toMatchObject({ total: 2, returned: 1, bugs: [{ bug_id: ids.legacy }] });
    expect(first.next_cursor).not.toBeNull();
    expect(listBugs(db, { ledger_id: ledger, category: "logic_bug", limit: 1, cursor: first.next_cursor! }))
      .toMatchObject({ total: 2, returned: 1, next_cursor: null, bugs: [{ bug_id: ids.canonical }] });
    expect(() => listBugs(db, { ledger_id: ledger, category: "memory", cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(state()).toEqual(before);
  });

  it.each(["Logic-Bug", " LOGIC BUG ", "logic_bug"])("matches stored spelling %j while preserving its bytes", label => {
    store(JSON.stringify([label])); const before = state();
    expect(listBugs(db, { ledger_id: ledger, category: "logic_bug" }).bugs.map(row => row.bug_id)).toEqual([ids.legacy, ids.canonical]);
    expect(state()).toEqual(before);
  });

  it("combines category matching with other filters and preserves unknown legacy labels", () => {
    const before = state();
    expect(listBugs(db, { ledger_id: ledger, category: "logic_bug", severity: "high", tag: "Campaign",
      title_fragment: "LEGACY", file: "app.ts", resolution: "open" }))
      .toMatchObject({ total: 1, returned: 1, bugs: [{ bug_id: ids.legacy, categories: ["Security", "Logic-Bug", "security"] }] });
    expect(listBugs(db, { ledger_id: ledger }).bugs.find(row => row.bug_id === ids.unknown)?.categories).toEqual(["old-custom-category"]);
    expect(() => listBugs(db, { ledger_id: ledger, category: "old-custom-category" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_ENUM", field: "category" }));
    expect(state()).toEqual(before);
  });

  it.each(["not JSON", "null", "{}", "12"])("retains malformed category preflight errors for %j", value => {
    store(value); const before = state();
    expect(() => listBugs(db, { ledger_id: ledger, category: "logic_bug" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY", field: "categories",
        extra: expect.objectContaining({ ledger_id: ledger, bug_id: ids.legacy }) }));
    expect(listBugs(db, { ledger_id: ledger, category: "logic_bug", severity: "low" }).bugs.map(row => row.bug_id)).toEqual([ids.canonical]);
    expect(state()).toEqual(before);
  });

  it.each(['[7]', '[null]', '[{}]'])("ignores nonstring category members for unmatched rows %j", value => {
    store(value); const before = state();
    expect(listBugs(db, { ledger_id: ledger, category: "logic_bug" })).toMatchObject({ total: 1, bugs: [{ bug_id: ids.canonical }] });
    expect(state()).toEqual(before);
  });

  it("still rejects a returned category array containing a nonstring member", () => {
    store('["Logic-Bug",7]'); const before = state();
    expect(() => listBugs(db, { ledger_id: ledger, category: "logic_bug" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY", field: "categories",
        extra: expect.objectContaining({ ledger_id: ledger, bug_id: ids.legacy, index: 1 }) }));
    expect(state()).toEqual(before);
  });

  it("SDK finds the exact legacy fixture for lenient inputs and retains no-op correction bytes", async () => {
    await connect(); const before = state();
    for (const category of ["logic_bug", "Logic-Bug", "Logic Bug", " LOGIC BUG "]) {
      const result = await call<Page>("list_bugs", { ledger_id: ledger, category });
      expect(result.total).toBe(2); expect(result.bugs.map(row => row.bug_id)).toEqual([ids.legacy, ids.canonical]);
      expect(result.bugs[0].categories).toEqual(["Security", "Logic-Bug", "security"]);
    }
    expect(await call("correct_bug", equivalent())).toMatchObject({ changed: [], revision: 1 });
    expect((await call<Page>("list_bugs", { ledger_id: ledger, category: "logic_bug" })).total).toBe(2);
    expect((await call<Page>("list_bugs", { ledger_id: ledger })).bugs.find(row => row.bug_id === ids.unknown)?.categories)
      .toEqual(["old-custom-category"]);
    const invalid = await client!.callTool({ name: "list_bugs", arguments: { ledger_id: ledger, category: "old-custom-category" } });
    expect(invalid.isError).toBe(true); expect(JSON.stringify(invalid.content)).toContain("category");
    expect(state()).toEqual(before);
  });
});

describe("legacy category summary identity", () => {
  it("counts recognized aliases once per bug consistently with category filtering", () => {
    const before = state();
    expect(getBug(db, { ledger_id: ledger, bug_id: ids.legacy, check_files: false }).categories)
      .toEqual(["Security", "Logic-Bug", "security"]);
    expect(listBugs(db, { ledger_id: ledger, category: "logic_bug" }).total).toBe(2);
    expect(correctBug(db, equivalent())).toMatchObject({ changed: [], revision: 1 });
    expect(ledgerDetail(db, { ledger_id: ledger }).category_counts)
      .toEqual({ logic_bug: 2, security: 1, memory: 1, "old-custom-category": 1 });
    expect(state()).toEqual(before);
  });

  it("deduplicates normalized known and exact unknown labels per bug without rewriting raw arrays", () => {
    const legacy = ["Logic-Bug", "logic_bug", " LOGIC BUG ", "logic_bug", "Security", "security",
      "Legacy Custom", "Legacy Custom", "legacy custom", "__proto__", "__proto__", "constructor"];
    const unknown = ["Legacy Custom", "Legacy Custom", "legacy custom", " Legacy Custom ",
      "__proto__", "__proto__", "constructor", "constructor"];
    store(JSON.stringify(legacy));
    db.prepare("UPDATE bugs SET categories=? WHERE public_id=?").run(JSON.stringify(unknown), ids.unknown);
    const before = state();
    expect(getBug(db, { ledger_id: ledger, bug_id: ids.legacy, check_files: false }).categories).toEqual(legacy);
    expect(getBug(db, { ledger_id: ledger, bug_id: ids.unknown, check_files: false }).categories).toEqual(unknown);
    const counts = ledgerDetail(db, { ledger_id: ledger }).category_counts;
    expect(counts).toEqual(Object.fromEntries([
      ["logic_bug", 2], ["security", 1], ["memory", 1], ["Legacy Custom", 2], ["legacy custom", 2],
      [" Legacy Custom ", 1], ["__proto__", 2], ["constructor", 2],
    ]));
    expect(Object.hasOwn(counts, "__proto__")).toBe(true);
    expect(state()).toEqual(before);
  });

  it("preserves case and whitespace distinctions between unknown legacy labels", () => {
    const unknown = ["Legacy Custom", "legacy custom", " Legacy Custom "];
    db.prepare("UPDATE bugs SET categories=? WHERE public_id=?").run(JSON.stringify(unknown), ids.unknown);
    const before = state(), counts = ledgerDetail(db, { ledger_id: ledger }).category_counts;
    expect(counts["Legacy Custom"]).toBe(1); expect(counts["legacy custom"]).toBe(1); expect(counts[" Legacy Custom "]).toBe(1);
    expect(Object.hasOwn(counts, "legacy_custom")).toBe(false);
    expect(getBug(db, { ledger_id: ledger, bug_id: ids.unknown, check_files: false }).categories).toEqual(unknown);
    expect(state()).toEqual(before);
  });

  it("treats prototype-like category names as ordinary count keys", () => {
    store('["__proto__","constructor"]'); const before = state();
    const counts = ledgerDetail(db, { ledger_id: ledger }).category_counts;
    expect(Object.hasOwn(counts, "__proto__")).toBe(true); expect(counts["__proto__"]).toBe(1);
    expect(Object.hasOwn(counts, "constructor")).toBe(true); expect(counts.constructor).toBe(1);
    const serialized = JSON.parse(JSON.stringify(counts));
    expect(Object.hasOwn(serialized, "__proto__")).toBe(true); expect(serialized["__proto__"]).toBe(1);
    expect(state()).toEqual(before);
  });

  it.each(["not JSON", "null", "{}", "[7]", '["logic_bug",null]'])("keeps structured summary errors for %j", value => {
    store(value); const before = state();
    expect(() => ledgerDetail(db, { ledger_id: ledger }))
      .toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY", field: "categories",
        extra: expect.objectContaining({ ledger_id: ledger, bug_id: ids.legacy }) }));
    expect(state()).toEqual(before);
  });

  it("SDK summary agrees with normalized filtering and preserves full-read raw labels", async () => {
    await connect(); const before = state();
    const full = await call<{ bugs: { categories: string[] }[] }>("get_bugs", { ledger_id: ledger, bug_ids: [ids.legacy], check_files: false });
    expect(full.bugs[0].categories).toEqual(["Security", "Logic-Bug", "security"]);
    expect((await call<Page>("list_bugs", { ledger_id: ledger, category: "Logic Bug" })).total).toBe(2);
    const summary = await call<{ category_counts: Record<string, number> }>("ledger_summary", { ledger_id: ledger });
    expect(summary.category_counts).toEqual({ logic_bug: 2, security: 1, memory: 1, "old-custom-category": 1 });
    expect(state()).toEqual(before);
    store('["logic_bug",7]'); const damaged = state();
    const error = await client!.callTool({ name: "ledger_summary", arguments: { ledger_id: ledger } });
    expect(error.isError).toBe(true); expect(error.structuredContent).toBeUndefined();
    if (!Array.isArray(error.content) || error.content[0]?.type !== "text") throw new Error("Expected structured summary error");
    expect(JSON.parse(error.content[0].text)).toMatchObject({ code: "INVALID_JSON_ARRAY", field: "categories", ledger_id: ledger, bug_id: ids.legacy, index: 1 });
    expect(state()).toEqual(damaged);
  });

  it("SDK preserves prototype-like category keys as count data", async () => {
    store('["__proto__","constructor"]'); await connect(); const before = state();
    const summary = await call<{ category_counts: Record<string, number> }>("ledger_summary", { ledger_id: ledger });
    expect(Object.hasOwn(summary.category_counts, "__proto__")).toBe(true); expect(summary.category_counts["__proto__"]).toBe(1);
    expect(Object.hasOwn(summary.category_counts, "constructor")).toBe(true); expect(summary.category_counts.constructor).toBe(1);
    expect(state()).toEqual(before);
  });
});
