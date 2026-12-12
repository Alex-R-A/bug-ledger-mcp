import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger, findDuplicateCandidates, findSimilarBugs, getBug, getBugsBatch, hotspots, searchBugs } from "../src/ops.js";

let work: string, repo: string, database: string, ledger: string, bugId: string, db: Db;
let client: Client | undefined;
const actor = "legacy-line-fixture";

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-lines-")));
  repo = join(work, "project"); mkdirSync(repo);
  writeFileSync(join(repo, "fixture.ts"), "first line\nsecond line\nthird line\nfourth line\n");
  database = join(work, "fixture.db"); db = openDb(database);
  ledger = createLedger(db, { project_key: "legacy_lines", repo_path: repo, name: "fixture" }).ledger_id;
  bugId = addBug(db, report()).bug_id; addBug(db, report());
});
afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    if (db?.open) db.close();
    rmSync(work, { recursive: true, force: true });
  }
});
function report() {
  return { ledger_id: ledger, title: "Shared legacy line fixture report", location: { path: "fixture.ts", start_line: 1, end_line: 2 },
    code_path: "Read the first value.", invariant: "The value must remain correct.", failure: "The value changes.",
    reproduction: { steps: ["Read the value."], observed: "Changed value.", expected: "Original value." },
    evidence: "Synthetic evidence.", smallest_safe_fix: "Preserve the value.", severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: actor, model: "synthetic/legacy-lines/1" };
}
function anchor(start: number | bigint, end: number | bigint) {
  db.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=1").run(start, end, ledger);
}
function stored() {
  return ["bugs", "bug_locations", "bug_events", "edit_log"].map(table => ({ table,
    rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).raw().safeIntegers(true).all() }));
}
const readers = [
  ["getBug", () => getBug(db, { ledger_id: ledger, bug_id: bugId, check_files: false })],
  ["getBugsBatch", () => getBugsBatch(db, { ledger_id: ledger, bug_ids: [bugId], check_files: false })],
  ["searchBugs", () => searchBugs(db, { ledger_ids: [ledger] })],
  ["findSimilarBugs", () => findSimilarBugs(db, { ledger_id: ledger, min_title_similarity: 1 })],
] as const;
async function connect() {
  client = new Client({ name: "legacy-line-anchors", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
}
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true); expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

describe("stored legacy line anchors in source readers", () => {
  it("source preserves fractional and nonpositive coordinates without treating them as valid line ranges", () => {
    anchor(1.5, 2.5); const before = stored();
    expect(getBug(db, { ledger_id: ledger, bug_id: bugId }))
      .toMatchObject({ locations: [{ start_line: 1.5, end_line: 2.5, drift: "unavailable" }] });
    expect(searchBugs(db, { ledger_ids: [ledger] }).bugs[0].locations[0]).toMatchObject({ start_line: 1.5, end_line: 2.5 });
    expect(findSimilarBugs(db, { ledger_id: ledger, min_title_similarity: 1 }).pairs[0].bugs[0])
      .toMatchObject({ start_line: 1.5, end_line: 2.5 });
    expect(findDuplicateCandidates(db, { ledger_id: ledger }).total_clusters).toBe(0);
    expect(stored()).toEqual(before);
    anchor(-1.5, 0); const nonpositive = stored();
    expect(getBug(db, { ledger_id: ledger, bug_id: bugId }))
      .toMatchObject({ locations: [{ start_line: -1.5, end_line: 0, drift: "unavailable" }] });
    expect(stored()).toEqual(nonpositive);
  });

  describe.each(readers)("%s", (_name, read) => {
    it.each([["start_line", 9007199254740993n], ["end_line", 9007199254740993n],
      ["start_line", -9007199254740993n], ["end_line", Infinity]] as const)(
      "source rejects unsafe stored %s=%s before returning rounded or nonfinite data", (field, value) => {
        anchor(field === "start_line" ? value : 1, field === "end_line" ? value : 2); const before = stored();
        expect(read).toThrowError(expect.objectContaining({ code: "INVALID_STORED_LOCATION", field, retry: "manual_decision",
          extra: expect.objectContaining({ ledger_id: ledger, bug_id: bugId, path: "fixture.ts", location_idx: 0 }) }));
        expect(stored()).toEqual(before);
      },
    );
  });

  it("source keeps missing primary locations nullable and count-only analytics independent", () => {
    db.prepare("DELETE FROM bug_locations WHERE ledger_id=? AND bug_seq=1").run(ledger);
    expect(findSimilarBugs(db, { ledger_id: ledger, min_title_similarity: 1 }).pairs[0].bugs[0])
      .toMatchObject({ file: null, start_line: null, end_line: null });
    db.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=2").run(Infinity, Infinity, ledger);
    const before = stored();
    expect(hotspots(db, { ledger_id: ledger, group_by: "file" })).toMatchObject({ top: [{ file: "fixture.ts", bug_count: 1 }] });
    expect(stored()).toEqual(before);
  });
});

describe("stored legacy line anchors through the compiled MCP SDK", () => {
  it("SDK preserves fractional reads, search and title analytics without weakening current writes", async () => {
    anchor(1.5, 2.5); await connect(); const before = stored();
    const read = await call<{ bugs: { locations: { start_line: number; end_line: number; drift: string }[] }[] }>("get_bugs", {
      ledger_id: ledger, bug_ids: [bugId], include_excerpts: false, check_files: false });
    expect(read.bugs[0].locations[0]).toMatchObject({ start_line: 1.5, end_line: 2.5, drift: "unavailable" });
    const qualified = await call<{ bugs: { locations: { start_line: number; end_line: number }[] }[] }>("get_bugs_across_ledgers", {
      references: [{ ledger_id: ledger, bug_id: bugId }], check_files: false });
    expect(qualified.bugs[0].locations[0]).toMatchObject({ start_line: 1.5, end_line: 2.5 });
    const found = await call<{ bugs: { locations: { start_line: number; end_line: number }[] }[] }>("search_bugs", { ledger_ids: [ledger] });
    expect(found.bugs[0].locations[0]).toMatchObject({ start_line: 1.5, end_line: 2.5 });
    const similar = await call<{ pairs: { bugs: { start_line: number | null; end_line: number | null }[] }[] }>("find_similar_titles", {
      ledger_id: ledger, min_title_similarity: 1 });
    expect(similar.pairs[0].bugs[0]).toMatchObject({ start_line: 1.5, end_line: 2.5 });
    expect(await call("find_overlapping_bugs", { ledger_id: ledger })).toMatchObject({ total_clusters: 0 });
    expect(stored()).toEqual(before);
    for (const [name, args] of [
      ["report_bug", { ...report(), location: { path: "fixture.ts", start_line: 1.5, end_line: 2.5 } }],
      ["append_bug_locations", { ledger_id: ledger, bug_id: bugId, expected_revision: 1, actor_id: actor,
        locations: [{ path: "fixture.ts", start_line: 1.5, end_line: 2.5 }] }],
    ] as const) {
      const rejected = await client!.callTool({ name, arguments: args });
      expect(rejected.isError).toBe(true); expect(JSON.stringify(rejected.content)).toContain("start_line");
      expect(stored()).toEqual(before);
    }
  });

  it.each([9007199254740993n, Infinity])("SDK returns contextual stored-data errors for %s", async value => {
    anchor(value, 2); await connect(); const before = stored();
    for (const [name, args] of [
      ["get_bugs", { ledger_id: ledger, bug_ids: [bugId], check_files: false }],
      ["search_bugs", { ledger_ids: [ledger] }],
      ["find_similar_titles", { ledger_id: ledger, min_title_similarity: 1 }],
    ] as const) {
      const result = await client!.callTool({ name, arguments: args });
      expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
      if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected a structured JSON error");
      expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "INVALID_STORED_LOCATION", field: "start_line", retry: "manual_decision",
        ledger_id: ledger, bug_id: bugId, path: "fixture.ts", location_idx: 0 });
      expect(stored()).toEqual(before);
    }
  });
});
