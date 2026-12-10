import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SCHEMA_VERSION } from "../src/db.js";

let work: string, project: string, client: Client | undefined, writer: Database.Database | undefined;
type Result = Awaited<ReturnType<Client["callTool"]>>;

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-ascii-prefix-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "sample.ts"), "export const value = 1;\n");
  const database = join(work, "ledger.db");
  client = new Client({ name: "ascii-prefix-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      HOME: work, LEDGER_DB: database,
    },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  await client.listTools();
  writer = new Database(database, { fileMustExist: true });
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; writer?.close(); writer = undefined; rmSync(work, { recursive: true, force: true }); }
});

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

function rejected(result: Result, message: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.stringify(result.content)).toContain(message);
}

function state() {
  return ["ledgers", "bugs", "bug_notes", "edit_log", "bug_events"].map(table =>
    writer!.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
}

describe("ASCII audit-prefix validation through the real SDK", () => {
  it.each([
    ["\u00df", "SS"], ["\u0131", "I"], ["\ufb01", "FI"],
  ])("rejects Unicode alias %j without changing the %s bug", async (unicode, ascii) => {
    const ledgerId = (await call<{ ledger_id: string }>("create_ledger", {
      project_key: "ascii-prefix", repo_path: project, name: "ASCII audit", bug_prefix: ascii,
    })).ledger_id;
    const bugId = (await call<{ bug_id: string }>("report_bug", {
      ledger_id: ledgerId, title: "synthetic prefix fixture", location: { path: "sample.ts", start_line: 1 },
      code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture",
      reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
      smallest_safe_fix: "Change the fixture.", severity: "low", confidence: "high", categories: ["logic_bug"],
      actor_id: "fixture", model: "synthetic/ascii-prefix/1",
    })).bug_id;
    expect(bugId).toBe(`B-${ascii}-001`);
    const before = state(), version = writer!.pragma("data_version", { simple: true });
    rejected(await client!.callTool({ name: "create_ledger", arguments: {
      project_key: "ascii-prefix", repo_path: project, name: "Must not create", bug_prefix: unicode,
    } }), "bug_prefix");
    const alias = `B-${unicode}-001`;
    rejected(await client!.callTool({ name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids: [alias] } }), "Invalid bug id");
    rejected(await client!.callTool({ name: "append_bug_note", arguments: {
      ledger_id: ledgerId, bug_id: alias, actor_id: "wrong-address", text: "Must not append.",
    } }), "Invalid bug id");
    expect(state()).toEqual(before);
    expect(writer!.pragma("data_version", { simple: true })).toBe(version);
    for (const id of [bugId, ` b-${ascii.toLowerCase()}-1 `]) {
      const read = await call<{ bugs: { bug_id: string; revision: number }[] }>("get_bugs", { ledger_id: ledgerId, bug_ids: [id] });
      expect(read.bugs).toEqual([expect.objectContaining({ bug_id: bugId, revision: 1 })]);
    }
    expect(state()).toEqual(before);
    expect(writer!.pragma("data_version", { simple: true })).toBe(version);
    expect(await call("append_bug_note", { ledger_id: ledgerId, bug_id: `b-${ascii.toLowerCase()}-1`, actor_id: "fixture", text: "Accepted ASCII note." }))
      .toMatchObject({ ledger_id: ledgerId, bug_id: bugId, noted: true, note_id: expect.stringMatching(/^N-[a-f0-9]{32}$/) });
    expect(writer!.prepare("SELECT text FROM bug_notes WHERE ledger_id=?").all(ledgerId)).toEqual([{ text: "Accepted ASCII note." }]);
    expect(writer!.prepare("SELECT revision FROM bugs WHERE ledger_id=?").get(ledgerId)).toEqual({ revision: 1 });
    expect(writer!.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });
});
