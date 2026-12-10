import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string;
let project: string;
let client: Client | undefined;
type Result = Awaited<ReturnType<Client["callTool"]>>;
type Ledger = { ledger_id: string };
type ReportedBug = { bug_id: string; revision: number };
type BugBatch = { bugs: Record<string, unknown>[]; omitted: string[] };

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-response-compatibility-")));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  client = new Client({ name: "response-compatibility-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      HOME: work, LEDGER_DB: join(work, "ledger.db"),
    },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  // Discovery enables the real SDK's cached success-output validators. Omitting
  // this would miss its rejection of structuredContent on handled errors.
  await client.listTools();
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; rmSync(work, { recursive: true, force: true }); }
});

function textPayload(result: Result): Record<string, unknown> {
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content)) throw new Error("Expected a content array.");
  const block = result.content[0];
  expect(block?.type).toBe("text");
  if (block?.type !== "text") throw new Error("Expected a text result.");
  return JSON.parse(block.text);
}

function success<T>(result: Result): T {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  expect(textPayload(result)).toEqual(result.structuredContent);
  return result.structuredContent as T;
}

function failure(result: Result): Record<string, unknown> {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return textPayload(result);
}

function ledgerArgs() {
  return { project_key: "response-compatibility", repo_path: project, name: "isolated compatibility audit" };
}

function reportArgs(ledgerId: string, title = "synthetic response finding", evidence = "first line\n\"quoted\" \\path\\file\nlast line") {
  return {
    ledger_id: ledgerId, title, location: { path: "app.ts", start_line: 1 },
    code_path: "read value\nthen compare \"expected\"", invariant: "value is expected to be zero",
    failure: "fixture returns one", reproduction: { steps: ["read the fixture", "compare value"], observed: "one", expected: "zero" },
    evidence, smallest_safe_fix: "replace the fixture value", severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: "compatibility-test", model: "synthetic/test-model/1",
  };
}

describe("response compatibility through the real SDK", () => {
  it("recovers a repeated audit with an explicit prefix and distinguishes another audit's prefix collision", async () => {
    const args = { ...ledgerArgs(), bug_prefix: "RECOVERY-AUDIT" };
    const created = success<Ledger>(await client!.callTool({ name: "create_ledger", arguments: args }));
    for (const attempt of [args, { ...args, bug_prefix: "ANOTHER-AUDIT" }]) {
      const issue = failure(await client!.callTool({ name: "create_ledger", arguments: attempt }));
      expect(issue).toMatchObject({ code: "LEDGER_NAME_TAKEN", existing_ledger_id: created.ledger_id });
      expect(success(await client!.callTool({ name: "ledger_summary", arguments: { ledger_id: issue.existing_ledger_id } })))
        .toMatchObject({ ledger_id: created.ledger_id, name: args.name });
    }
    expect(failure(await client!.callTool({ name: "create_ledger", arguments: { ...args, name: "different audit" } })))
      .toMatchObject({ code: "LEDGER_PREFIX_TAKEN", field: "bug_prefix" });
    expect(success(await client!.callTool({ name: "find_ledgers", arguments: { project_key: args.project_key } })))
      .toMatchObject({ total: 1, ledgers: [{ ledger_id: created.ledger_id }] });
  });
  it("gives text-only and structured readers identical successes without changing saved evidence or revisions", async () => {
    const guide = success<{ guide: string }>(await client!.callTool({ name: "how_to_use_this_mcp", arguments: {} }));
    expect(guide.guide).toContain("LEDGER MCP 0.2");
    const ledger = success<Ledger>(await client!.callTool({ name: "create_ledger", arguments: ledgerArgs() }));
    const args = reportArgs(ledger.ledger_id);
    const reported = success<ReportedBug>(await client!.callTool({ name: "report_bug", arguments: args }));
    expect(reported.revision).toBe(1);
    const read = success<BugBatch>(await client!.callTool({
      name: "get_bugs", arguments: { ledger_id: ledger.ledger_id, bug_ids: [reported.bug_id], include_history: true },
    }));
    expect(read.bugs).toHaveLength(1);
    expect(read.omitted).toEqual([]);
    expect(read.bugs[0]).toMatchObject({
      bug_id: reported.bug_id, revision: 1, evidence: args.evidence, code_path: args.code_path,
      invariant: args.invariant, failure: args.failure, reproduction: args.reproduction,
      smallest_safe_fix: args.smallest_safe_fix,
    });
    const listed = success<{ total: number }>(await client!.callTool({
      name: "list_bugs", arguments: { ledger_id: ledger.ledger_id, actionable_only: false },
    }));
    expect(listed.total).toBe(1);
  });

  it("keeps domain errors readable after discovery without schema exceptions or duplicate mutation retries", async () => {
    const ledger = success<Ledger>(await client!.callTool({ name: "create_ledger", arguments: ledgerArgs() }));
    expect(failure(await client!.callTool({ name: "create_ledger", arguments: ledgerArgs() }))).toMatchObject({
      code: "LEDGER_NAME_TAKEN", field: "name", retry: "never", suggested_tools: ["find_ledgers"],
    });
    expect(failure(await client!.callTool({
      name: "ledger_summary", arguments: { ledger_id: "L-does-not-exist" },
    }))).toMatchObject({ code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh" });
    const reported = success<ReportedBug>(await client!.callTool({ name: "report_bug", arguments: reportArgs(ledger.ledger_id) }));
    const verification = {
      ledger_id: ledger.ledger_id, bug_id: reported.bug_id, expected_revision: 1, actor_id: "reviewer",
      verdict: "confirmed", rationale: "fixture was inspected", counter_evidence: "checked intended behavior",
    };
    const verified = success<{ revision: number }>(await client!.callTool({ name: "verify_bug", arguments: verification }));
    expect(verified.revision).toBe(2);
    expect(failure(await client!.callTool({ name: "verify_bug", arguments: verification }))).toMatchObject({
      code: "REVISION_CONFLICT", retry: "after_refresh", current_revision: 2,
    });
    const listed = success<{ total: number }>(await client!.callTool({
      name: "list_bugs", arguments: { ledger_id: ledger.ledger_id, actionable_only: false },
    }));
    expect(listed.total).toBe(1);
    const read = success<BugBatch>(await client!.callTool({
      name: "get_bugs", arguments: { ledger_id: ledger.ledger_id, bug_ids: [reported.bug_id] },
    }));
    expect(read.bugs[0]).toMatchObject({ revision: 2, verdict: "confirmed" });

    for (const request of [
      { name: "ledger_summary", arguments: {} },
      { name: "no_such_tool", arguments: {} },
    ]) {
      const result = await client!.callTool(request);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content).toHaveLength(1);
      if (!Array.isArray(result.content)) throw new Error("Expected a content array.");
      expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/validation|not found/i) });
    }
  });

  it("keeps max_chars as a record budget while exposing both response channels", async () => {
    const ledger = success<Ledger>(await client!.callTool({ name: "create_ledger", arguments: ledgerArgs() }));
    const ids: string[] = [];
    for (const title of ["first", "second"]) {
      ids.push(success<ReportedBug>(await client!.callTool({
        name: "report_bug", arguments: reportArgs(ledger.ledger_id, title, "e".repeat(2000)),
      })).bug_id);
    }
    const result = await client!.callTool({
      name: "get_bugs", arguments: { ledger_id: ledger.ledger_id, bug_ids: ids, max_chars: 1000 },
    });
    const records = success<BugBatch>(result);
    expect(records.bugs).toHaveLength(1);
    expect(records.bugs[0]).toMatchObject({ bug_id: ids[0], revision: 1 });
    expect(JSON.stringify(records.bugs[0]).length).toBeGreaterThan(1000);
    expect(records.omitted).toEqual([ids[1]]);
    expect(JSON.stringify(result).length).toBeGreaterThan(JSON.stringify(records).length);
    const remainder = success<BugBatch>(await client!.callTool({
      name: "get_bugs", arguments: { ledger_id: ledger.ledger_id, bug_ids: records.omitted },
    }));
    expect(remainder.bugs).toHaveLength(1);
    expect(remainder.bugs[0]).toMatchObject({ bug_id: ids[1], revision: 1 });
    expect(remainder.omitted).toEqual([]);
  });
});
