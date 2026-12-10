import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string;
let project: string;
let client: Client | undefined;
let writer: Database.Database | undefined;
let ledgerId: string;
let bugId: string;
type Result = Awaited<ReturnType<Client["callTool"]>>;
type BugBatch = { bugs: Record<string, unknown>[]; omitted: string[] };

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

function reportArgs() {
  return {
    ledger_id: ledgerId, title: "synthetic legacy-read fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "read fixture", invariant: "fixture returns zero", failure: "fixture returns one",
    reproduction: { steps: ["Read the fixture."], observed: "one", expected: "zero" },
    evidence: "Stored evidence remains unchanged.", smallest_safe_fix: "Change the fixture value.",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture", model: "synthetic/legacy-read/1",
  };
}

function errorPayload(result: Result): Record<string, unknown> {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text);
}

function storedBytes() {
  return {
    bug: writer!.prepare("SELECT reproduction,categories,original_severity,evidence,revision FROM bugs WHERE ledger_id=?").get(ledgerId),
    locations: writer!.prepare("SELECT path,start_line,end_line,content_hash,file_hash FROM bug_locations WHERE ledger_id=? ORDER BY idx").all(ledgerId),
  };
}

async function getOne() {
  const result = await call<BugBatch>("get_bugs", { ledger_id: ledgerId, bug_ids: [bugId], include_excerpts: false });
  expect(result.omitted).toEqual([]);
  expect(result.bugs).toHaveLength(1);
  return result.bugs[0];
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-bug-reads-")));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  const database = join(work, "ledger.db");
  client = new Client({ name: "legacy-read-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      HOME: work, LEDGER_DB: database,
    },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  // Cache real success validators so a legacy output mismatch cannot pass unnoticed.
  await client.listTools();
  ledgerId = (await call<{ ledger_id: string }>("create_ledger", {
    project_key: "legacy-read", repo_path: project, name: "temporary legacy values",
  })).ledger_id;
  bugId = (await call<{ bug_id: string }>("report_bug", reportArgs())).bug_id;
  writer = new Database(database, { fileMustExist: true });
});

afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    writer?.close(); writer = undefined;
    rmSync(work, { recursive: true, force: true });
  }
});

describe("legacy bug read values through the real SDK", () => {
  it.each([
    { value: "legacy reproduction narrative" },
    { value: ["legacy step", { nested: true }] },
    { value: null },
    { value: { legacy_shape: "kept", extra: [1, false] } },
    { value: 42 },
    { value: false },
  ])("returns valid stored reproduction JSON unchanged: %j", async ({ value }) => {
    const raw = ` \n${JSON.stringify(value)}\n `;
    writer!.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=?").run(raw, ledgerId);
    const before = storedBytes(), version = writer!.pragma("data_version", { simple: true });
    expect(await getOne()).toMatchObject({ bug_id: bugId, ledger_id: ledgerId, reproduction: value, revision: 1 });
    expect(storedBytes()).toEqual(before);
    expect(writer!.pragma("data_version", { simple: true })).toBe(version);
  });

  it("preserves unknown category labels and original severity in full and compact reads", async () => {
    writer!.prepare("UPDATE bugs SET categories=?,original_severity=? WHERE ledger_id=?")
      .run('["legacy_custom_category","logic_bug"]', "legacy_unclassified", ledgerId);
    const before = storedBytes(), version = writer!.pragma("data_version", { simple: true });
    const expected = { categories: ["legacy_custom_category", "logic_bug"], original_severity: "legacy_unclassified", revision: 1 };
    expect(await getOne()).toMatchObject(expected);
    const listed = await call<{ total: number; bugs: Record<string, unknown>[] }>("list_bugs", { ledger_id: ledgerId, actionable_only: false });
    expect(listed.total).toBe(1);
    expect(listed.bugs[0]).toMatchObject(expected);
    expect(storedBytes()).toEqual(before);
    expect(writer!.pragma("data_version", { simple: true })).toBe(version);
  });

  it.each([[0, 0], [-2, -1]])("reports stored integer locations without inventing positive bounds: %i, %i", async (start, end) => {
    writer!.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=?").run(start, end, ledgerId);
    const before = storedBytes();
    expect(await getOne()).toMatchObject({ locations: [{ start_line: start, end_line: end }] });
    const found = await call<{ total: number; bugs: Record<string, unknown>[] }>("search_bugs", {
      ledger_ids: [ledgerId], file: join(project, "app.ts"),
    });
    expect(found.total).toBe(1);
    expect(found.bugs[0]).toMatchObject({ locations: [{ start_line: start, end_line: end }] });
    expect(storedBytes()).toEqual(before);
  });

  it.each([
    ["reproduction", '{"PRIVATE_STORED_REPRODUCTION":', "INVALID_JSON"],
    ["categories", '{"PRIVATE_STORED_CATEGORIES":', "INVALID_JSON_ARRAY"],
    ["categories", '{"not":"an array"}', "INVALID_JSON_ARRAY"],
  ])("identifies invalid stored %s without normalizing or exposing its contents", async (field, raw, code) => {
    const column = field === "reproduction" ? "reproduction" : "categories";
    writer!.prepare(`UPDATE bugs SET ${column}=? WHERE ledger_id=?`).run(raw, ledgerId);
    const before = storedBytes(), version = writer!.pragma("data_version", { simple: true });
    const error = errorPayload(await client!.callTool({ name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids: [bugId] } }));
    expect(error).toMatchObject({ code, field, ledger_id: ledgerId, bug_id: bugId });
    expect(JSON.stringify(error)).not.toContain("PRIVATE_STORED");
    if (field === "categories") {
      expect(errorPayload(await client!.callTool({ name: "list_bugs", arguments: { ledger_id: ledgerId, actionable_only: false } })))
        .toMatchObject({ code, field, ledger_id: ledgerId, bug_id: bugId });
    }
    expect(storedBytes()).toEqual(before);
    expect(writer!.pragma("data_version", { simple: true })).toBe(version);
  });

  it("keeps current write validation strict despite broader stored-value reads", async () => {
    const before = storedBytes();
    for (const changes of [
      { reproduction: "legacy narrative" },
      { reproduction: { steps: ["step"], observed: "one", expected: "zero", extra: true } },
      { categories: ["legacy_custom_category"] },
      { severity: "legacy_unclassified" },
      { location: { path: "app.ts", start_line: 0 } },
      { location: { path: "app.ts", start_line: -1, end_line: -1 } },
    ]) {
      const rejected = await client!.callTool({ name: "report_bug", arguments: { ...reportArgs(), ...changes } });
      expect(rejected.isError, JSON.stringify(changes)).toBe(true);
    }
    expect(writer!.prepare("SELECT COUNT(*) AS count FROM bugs WHERE ledger_id=?").get(ledgerId)).toEqual({ count: 1 });
    expect(storedBytes()).toEqual(before);
    expect(await getOne()).toMatchObject({ reproduction: reportArgs().reproduction, revision: 1 });
  });
});
