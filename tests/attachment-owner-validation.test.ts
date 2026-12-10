import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createLedger } from "../src/ops.js";

let work: string;
let project: string;
let client: Client | undefined;
let writer: Database.Database | undefined;
type Result = Awaited<ReturnType<Client["callTool"]>>;
type Ledger = { ledger_id: string; bug_prefix?: string | null };
type Bug = { bug_id: string; revision: number };
type Attachment = { attachment_id: string; ledger_id: string; subject_id: string; subject_kind: string };
type Listing = { total: number; returned: number; next_cursor: string | null; attachments: Attachment[] };

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

function failure(result: Result): Record<string, unknown> {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text);
}

function legacyLedger(name: string): Ledger {
  return createLedger(writer!, { project_key: "attachment-owners", repo_path: project, name });
}

async function report(ledger_id: string): Promise<Bug> {
  return call("report_bug", {
    ledger_id, title: "synthetic attachment owner", location: { path: "app.ts", start_line: 1 },
    code_path: "read fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Change fixture.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "fixture", model: "synthetic/attachment-owner/1",
  });
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-attachment-owner-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  const database = join(work, "ledger.db");
  client = new Client({ name: "attachment-owner-tests", version: "1" });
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
  writer.pragma("foreign_keys = ON");
});

afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined; writer?.close(); writer = undefined;
    rmSync(work, { recursive: true, force: true });
  }
});

describe("attachment bug-owner validation through the real SDK", () => {
  it("rejects a nonexistent legacy bug consistently for listing and creation", async () => {
    const ledger = legacyLedger("legacy owner");
    const owner = { ledger_id: ledger.ledger_id, bug_id: "B-999" };
    const version = writer!.pragma("data_version", { simple: true });
    expect(failure(await client!.callTool({ name: "list_attachments", arguments: owner })))
      .toMatchObject({ code: "BUG_NOT_FOUND", field: "bug_id" });
    expect(failure(await client!.callTool({ name: "add_attachment", arguments: { ...owner, name: "proof", content: "fixture", actor_id: "fixture" } })))
      .toMatchObject({ code: "BUG_NOT_FOUND", field: "bug_id" });
    expect(writer!.prepare("SELECT COUNT(*) AS count FROM attachments").get()).toEqual({ count: 0 });
    expect(writer!.pragma("data_version", { simple: true })).toBe(version);
  });

  it("retains empty results for an existing prefixed owner and rejects missing or shortened owners", async () => {
    const ledger = await call<Ledger>("create_ledger", { project_key: "attachment-owners", repo_path: project, name: "prefixed owner", bug_prefix: "OWNER-CHECK" });
    const bug = await report(ledger.ledger_id);
    expect(bug.bug_id).toBe("B-OWNER-CHECK-001");
    expect(await call<Listing>("list_attachments", { ledger_id: ledger.ledger_id, bug_id: bug.bug_id }))
      .toMatchObject({ total: 0, returned: 0, next_cursor: null, attachments: [] });
    for (const bug_id of ["B-999", "B-OWNER-CHECK-999"]) {
      expect(failure(await client!.callTool({ name: "list_attachments", arguments: { ledger_id: ledger.ledger_id, bug_id } })))
        .toMatchObject({ code: "BUG_NOT_FOUND", field: "bug_id" });
    }
    expect(failure(await client!.callTool({ name: "list_attachments", arguments: { ledger_id: ledger.ledger_id, bug_id: "B-001" } })))
      .toMatchObject({ code: "INVALID_BUG_ID", field: "bug_id" });
  });

  it("preserves moved-address recovery and attachment ownership after legacy renumbering", async () => {
    const source = legacyLedger("source"), target = legacyLedger("target");
    const bug = await report(source.ledger_id); await report(target.ledger_id);
    const attachment = await call<Attachment>("add_attachment", {
      ledger_id: source.ledger_id, bug_id: bug.bug_id, name: "proof", content: "retained evidence", actor_id: "fixture",
    });
    const moved = await call<Bug>("move_bug", {
      ledger_id: source.ledger_id, bug_id: bug.bug_id, target_ledger_id: target.ledger_id,
      expected_revision: bug.revision, actor_id: "fixture",
    });
    expect(moved.bug_id).toBe("B-002");
    expect(failure(await client!.callTool({ name: "list_attachments", arguments: { ledger_id: source.ledger_id, bug_id: bug.bug_id } })))
      .toMatchObject({ code: "BUG_MOVED", current_ledger_id: target.ledger_id, current_bug_id: moved.bug_id });
    const listing = await call<Listing>("list_attachments", { ledger_id: target.ledger_id, bug_id: moved.bug_id });
    expect(listing.total).toBe(1);
    expect(listing.attachments[0]).toMatchObject({ attachment_id: attachment.attachment_id, ledger_id: target.ledger_id, subject_id: moved.bug_id });
    expect(await call("read_attachment", { attachment_id: attachment.attachment_id })).toMatchObject({ value: "retained evidence" });
  });

  it("keeps evidence discoverable after an item is removed", async () => {
    const ledger = legacyLedger("removed item owner");
    const list = await call<{ list_id: string }>("create_list", { ledger_id: ledger.ledger_id, name: "tasks", actor_id: "fixture" });
    const item = await call<{ item_id: string }>("add_list_item", { list_id: list.list_id, content: "temporary task", actor_id: "fixture" });
    const attachment = await call<Attachment>("add_attachment", { ledger_id: ledger.ledger_id, item_id: item.item_id, name: "proof", content: "retained after removal", actor_id: "fixture" });
    await call("remove_list_item", { item_id: item.item_id, actor_id: "fixture" });
    const listed = await call<Listing>("list_attachments", { ledger_id: ledger.ledger_id, item_id: item.item_id });
    expect(listed.total).toBe(1);
    expect(listed.attachments[0]).toMatchObject({ attachment_id: attachment.attachment_id, subject_kind: "item", subject_id: item.item_id });
    expect(await call("read_attachment", { attachment_id: attachment.attachment_id })).toMatchObject({ value: "retained after removal" });
  });
});
