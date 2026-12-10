import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string;
let client: Client | undefined;
let tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
let ledgerId: string;
let listId: string;
let itemId: string;
let bugId: string;
type Result = Awaited<ReturnType<Client["callTool"]>>;
type EnumCase = { name: string; field: string; values: string[]; args: (value: string) => Record<string, unknown> };

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

function cases(): EnumCase[] {
  return [
    { name: "remaining_work", field: "kind", values: ["bug", "task"], args: () => ({ ledger_id: ledgerId }) },
    { name: "add_list_item", field: "kind", values: ["task", "list"], args: () => ({ list_id: listId, content: "enum fixture", actor_id: "fixture" }) },
    { name: "list_items", field: "status", values: ["pending", "done", "all"], args: () => ({ list_id: listId }) },
    { name: "search_bugs", field: "status", values: ["open", "closed", "all"], args: () => ({ ledger_ids: [ledgerId] }) },
    { name: "find_cross_ledger_duplicates", field: "mode", values: ["location", "title"], args: () => ({ ledger_ids: [ledgerId] }) },
    { name: "search_tasks", field: "status", values: ["pending", "done", "all"], args: () => ({ ledger_ids: [ledgerId] }) },
    { name: "tag_cloud", field: "kind", values: ["bug", "task", "all"], args: () => ({ ledger_ids: [ledgerId] }) },
    { name: "tag_cloud", field: "status", values: ["open", "closed", "all"], args: () => ({ ledger_ids: [ledgerId] }) },
    { name: "list_related_links", field: "kind", values: ["bug", "item"], args: value => ({ ledger_id: ledgerId, record_id: value === "bug" ? bugId : itemId }) },
  ];
}

function expectValidationError(result: Result) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content)) throw new Error("Expected text content");
  expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Input validation error") });
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-enum-leniency-")));
  const project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  client = new Client({ name: "enum-leniency-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      HOME: work, LEDGER_DB: join(work, "ledger.db"),
    },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  tools = (await client.listTools()).tools;
  ledgerId = (await call<{ ledger_id: string }>("create_ledger", { project_key: "enum-test", repo_path: project, name: "enum fixture" })).ledger_id;
  listId = (await call<{ list_id: string }>("create_list", { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" })).list_id;
  itemId = (await call<{ item_id: string }>("add_list_item", { list_id: listId, content: "fixture task", tags: ["pipeline"], actor_id: "fixture" })).item_id;
  bugId = (await call<{ bug_id: string }>("report_bug", {
    ledger_id: ledgerId, title: "fixture finding", location: { path: "app.ts", start_line: 1 },
    code_path: "read fixture", invariant: "fixture value is zero", failure: "fixture value is one",
    reproduction: { steps: ["read fixture"], observed: "one", expected: "zero" }, evidence: "exported value is one",
    smallest_safe_fix: "replace value", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "fixture", model: "synthetic/enum-test/1", tags: ["pipeline"],
  })).bug_id;
  await call("add_related_link", {
    left: { ledger_id: ledgerId, kind: "bug", record_id: bugId },
    right: { ledger_id: ledgerId, kind: "item", record_id: itemId }, actor_id: "fixture",
  });
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; rmSync(work, { recursive: true, force: true }); }
});

describe("consistent enum normalization through the real SDK", () => {
  it("advertises canonical values and preserves optional inputs and strict output enums", () => {
    for (const entry of cases()) {
      const tool = tools.find(tool => tool.name === entry.name)!;
      const schema = tool.inputSchema as { properties: Record<string, unknown>; required?: string[] };
      expect(schema.properties[entry.field], `${entry.name}.${entry.field}`).toMatchObject({ type: "string", enum: entry.values });
      expect(schema.required?.includes(entry.field) ?? false).toBe(entry.name === "list_related_links");
    }
    expect(tools.find(tool => tool.name === "tag_cloud")!.outputSchema).toMatchObject({
      properties: { kind: { enum: ["bug", "task", "all"] }, status: { enum: ["open", "closed", "all"] } },
    });
    for (const name of ["remaining_work", "search_bugs", "list_related_links"]) {
      expect(tools.find(tool => tool.name === name)!.description).toContain("CURSOR_STALE");
    }
  });

  it("matches canonical read results for every enum value with surrounding spaces and uppercase letters", async () => {
    for (const entry of cases().filter(entry => entry.name !== "add_list_item")) {
      for (const value of entry.values) {
        const args = entry.args(value);
        const canonical = await call(entry.name, { ...args, [entry.field]: value });
        const normalized = await call(entry.name, { ...args, [entry.field]: `  ${value.toUpperCase()}  ` });
        expect(normalized, `${entry.name}.${entry.field}=${value}`).toEqual(canonical);
      }
    }
    const pair = { left: { ledger_id: ledgerId, kind: "bug", record_id: bugId }, right: { ledger_id: ledgerId, kind: "item", record_id: itemId }, actor_id: "fixture" };
    const canonical = await call("add_related_link", pair);
    expect(await call("add_related_link", { ...pair, left: { ...pair.left, kind: " BuG " }, right: { ...pair.right, kind: " ItEm " } })).toEqual(canonical);
  });

  it("normalizes item creation and retains the documented defaults when optional enums are omitted", async () => {
    for (const value of ["task", "list"]) {
      for (const kind of [value, `  ${value.toUpperCase()}  `]) {
        const added = await call<{ item_id: string; child_list_id: string | null }>("add_list_item", { list_id: listId, content: "enum fixture", actor_id: "fixture", kind });
        expect(added.child_list_id === null).toBe(value === "task");
        const current = await call<{ item: { kind: string } }>("get_list_item", { item_id: added.item_id });
        expect(current.item.kind).toBe(value);
      }
    }
    for (const [name, args, field, value] of [
      ["list_items", { list_id: listId }, "status", "all"],
      ["search_bugs", { ledger_ids: [ledgerId] }, "status", "all"],
      ["find_cross_ledger_duplicates", { ledger_ids: [ledgerId] }, "mode", "location"],
      ["search_tasks", { ledger_ids: [ledgerId] }, "status", "all"],
      ["tag_cloud", { ledger_ids: [ledgerId] }, "kind", "all"],
      ["tag_cloud", { ledger_ids: [ledgerId] }, "status", "all"],
    ] as const) {
      expect(await call(name, args)).toEqual(await call(name, { ...args, [field]: value }));
    }
    const work = await call<{ filters: { kind: string | null }; records: { kind: string }[] }>("remaining_work", { ledger_id: ledgerId });
    expect(work.filters.kind).toBeNull();
    expect(new Set(work.records.map(record => record.kind))).toEqual(new Set(["bug", "task"]));
  });

  it("rejects unknown labels, empty values, nulls, and numbers before mutation", async () => {
    for (const entry of cases()) {
      for (const value of ["not_a_valid_enum", "", null, 0]) {
        expectValidationError(await client!.callTool({ name: entry.name, arguments: { ...entry.args(entry.values[0]), [entry.field]: value } }));
      }
    }
    const items = await call<{ total: number }>("list_items", { list_id: listId });
    expect(items.total).toBe(1);
  });

  it("rejects malformed raw text through the SDK while preserving opaque JSON strings", async () => {
    const snapshot = async () => ({
      ledgers: await call("find_ledgers"), tree: await call("get_list_tree", { ledger_id: ledgerId }),
      bug: await call("get_bugs", { ledger_id: ledgerId, bug_ids: [bugId], check_files: false, include_history: true }),
      history: await call("list_work_history", { ledger_id: ledgerId }),
      notes: await call("list_ledger_notes", { ledger_id: ledgerId }), attachments: await call("list_attachments", { ledger_id: ledgerId }),
    });
    const before = await snapshot();
    const report = { ledger_id: ledgerId, title: "finding", location: { path: "app.ts", start_line: 1 },
      code_path: "read", invariant: "zero", failure: "one", evidence: "one", smallest_safe_fix: "zero",
      reproduction: { steps: ["read"], observed: "one", expected: "zero" }, severity: "low", confidence: "high",
      categories: ["logic_bug"], actor_id: "finder", model: "fixture/model" };
    for (const invalid of ["\uD800", "\uDC00"]) {
      const cases: { name: string; arguments: Record<string, unknown> }[] = [
        { name: "create_ledger", arguments: { project_key: "fixture", repo_path: join(work, "project"), name: invalid } },
        { name: "create_list", arguments: { ledger_id: ledgerId, name: invalid, actor_id: "fixture" } },
        { name: "add_list_item", arguments: { list_id: listId, content: invalid, actor_id: "fixture" } },
        { name: "verify_bug", arguments: { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: invalid, verdict: "confirmed", rationale: "checked", counter_evidence: "none" } },
        { name: "append_bug_note", arguments: { ledger_id: ledgerId, bug_id: bugId, actor_id: "fixture", text: invalid } },
        { name: "append_ledger_note", arguments: { ledger_id: ledgerId, actor_id: "fixture", text: invalid } },
        { name: "set_bug_work", arguments: { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: "fixture", assigned_to: invalid } },
        { name: "add_attachment", arguments: { ledger_id: ledgerId, name: invalid, content: "proof", actor_id: "fixture" } },
      ];
      for (const field of ["title", "evidence", "actor_id", "model"]) cases.push({ name: "report_bug", arguments: { ...report, [field]: invalid } });
      for (const input of cases) expectValidationError(await client!.callTool(input));
      expect(await snapshot()).toEqual(before);
    }
    const paired = "text \uD801\uDC00", data = { high: "\uD800", low: "\uDC00", paired };
    const added = await call<{ item_id: string }>("add_list_item", { list_id: listId, content: paired, actor_id: paired, data });
    await call("mark_list_items_done", { item_ids: [added.item_id], actor_id: paired, resolution: data });
    const current = await call<{ item: unknown }>("get_list_item", { item_id: added.item_id });
    expect(current.item).toMatchObject({ content: paired, created_by: paired, data, resolution: data });
  });
});
