import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

let work: string;
let project: string;
let server: ChildProcessWithoutNullStreams;
let nextId: number;
let buffer: string;
let pending: Map<number, (message: Record<string, any>) => void>;

function rpc(method: string, params: unknown, timeoutMs = 5000, paramsJson?: string): Promise<Record<string, any>> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    const message = paramsJson === undefined ? JSON.stringify({ jsonrpc: "2.0", id, method, params })
      : `${JSON.stringify({ jsonrpc: "2.0", id, method }).slice(0, -1)},"params":${paramsJson}}`;
    server.stdin.write(message + "\n");
  });
}

function expectStructuredSuccess(response: Record<string, any>): Record<string, any> {
  expect(response.result.isError).not.toBe(true);
  expect(response.result.structuredContent).toBeDefined();
  expect(response.result.content).toEqual([{ type: "text", text: JSON.stringify(response.result.structuredContent) }]);
  return response.result.structuredContent;
}

function expectTextError(response: Record<string, any>): string {
  expect(response.result.isError).toBe(true);
  expect(response.result.content).toHaveLength(1);
  expect(response.result.content[0]).toMatchObject({ type: "text" });
  expect(typeof response.result.content[0].text).toBe("string");
  expect(response.result.structuredContent).toBeUndefined();
  return response.result.content[0].text;
}

function expectStructuredError(response: Record<string, any>): Record<string, any> {
  return JSON.parse(expectTextError(response));
}

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "ledger-mcp-contract-"));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "line 1\n");
  server = spawn(process.execPath, [join(process.cwd(), "dist/index.js")], {
    env: { ...process.env, HOME: work, LEDGER_DB: join(work, "ledger.db") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  nextId = 1;
  buffer = "";
  pending = new Map();
  server.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Record<string, any>;
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message);
      }
    }
  });
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "contract-test", version: "1" },
  });
  server.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method: "notifications/initialized",
  }) + "\n");
});

afterEach(() => {
  server.kill();
  rmSync(work, { recursive: true, force: true });
});

describe("MCP input strictness", () => {
  it("rejects an exact data filter whose literal would be rounded by the JSON parser", async () => {
    const params = { name: "search_tasks", arguments: { data_filter: { path: ["weight"], equals: 1 } } };
    const encoded = JSON.stringify(params).replace('"equals":1', '"equals":1.0000000000000001');
    expect(expectTextError(await rpc("tools/call", params, 5000, encoded))).toContain("data_filter.equals");
    expect(expectStructuredSuccess(await rpc("tools/call", params))).toMatchObject({ total: 0 });
  });

  it("rejects unsafe integer literals on the wire before storing task data or queue receipts", async () => {
    const ledger = expectStructuredSuccess(await rpc("tools/call", { name: "create_ledger",
      arguments: { project_key: "exact-numbers", repo_path: project, name: "exact" } }));
    const list = expectStructuredSuccess(await rpc("tools/call", { name: "create_list",
      arguments: { ledger_id: ledger.ledger_id, name: "tasks", actor_id: "fixture" } }));
    const item = expectStructuredSuccess(await rpc("tools/call", { name: "add_list_item",
      arguments: { list_id: list.list_id, content: "task", actor_id: "fixture" } }));
    const queue = expectStructuredSuccess(await rpc("tools/call", { name: "create_queue",
      arguments: { ledger_id: ledger.ledger_id, name: "queue", mode: "fifo", actor_id: "fixture" } }));
    const inspection = new Database(join(work, "ledger.db"), { readonly: true });
    try {
      const state = () => (inspection.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
        .map(({ name }) => [name, inspection.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()]);
      const before = state(), marker = { external_id: "UNSAFE_NUMERIC_LITERAL" };
      for (const literal of ["9007199254740992", "9007199254740993", "-9007199254740993", "1e-400", "9007199254740990.5", "-0.0", "1.0000000000000001"]) {
        for (const params of [
          { name: "create_list", arguments: { ledger_id: ledger.ledger_id, name: "invalid", actor_id: "fixture", data: marker } },
          { name: "add_list_item", arguments: { list_id: list.list_id, content: "invalid", actor_id: "fixture", data: marker } },
          { name: "add_list_item", arguments: { list_id: list.list_id, kind: "list", content: "invalid", actor_id: "fixture", child_list_data: marker } },
          { name: "mark_list_items_done", arguments: { item_ids: [item.item_id], actor_id: "fixture", resolution: marker } },
          { name: "enqueue_queue_item", arguments: { queue_id: queue.queue.queue_id, request_id: "same-id", content: "queued", actor_id: "fixture", data: marker } },
        ]) {
          const encoded = JSON.stringify(params).replace('"UNSAFE_NUMERIC_LITERAL"', literal);
          expect(encoded).toContain(`"external_id":${literal}`);
          expect(expectTextError(await rpc("tools/call", params, 5000, encoded))).toContain("safe integers");
          expect(state()).toEqual(before);
        }
      }
      const safe = expectStructuredSuccess(await rpc("tools/call", { name: "add_list_item",
        arguments: { list_id: list.list_id, content: "safe", actor_id: "fixture", data: { external_id: Number.MAX_SAFE_INTEGER } } }));
      const read = expectStructuredSuccess(await rpc("tools/call", { name: "get_list_item", arguments: { item_id: safe.item_id } }));
      expect(read.item.data.external_id).toBe(Number.MAX_SAFE_INTEGER);
      const quoted = expectStructuredSuccess(await rpc("tools/call", { name: "enqueue_queue_item",
        arguments: { queue_id: queue.queue.queue_id, request_id: "same-id", content: "queued", actor_id: "fixture",
          data: { external_id: "9007199254740993" } } }));
      expect(quoted.item.data.external_id).toBe("9007199254740993");
      for (const [literal, expected] of [["0.10", 0.1], ["1.25e2", 125], ["1e-3", 0.001]] as const) {
        const params = { name: "add_list_item", arguments: { list_id: list.list_id, content: `safe ${literal}`, actor_id: "fixture", data: marker } };
        const encoded = JSON.stringify(params).replace('"UNSAFE_NUMERIC_LITERAL"', literal);
        const created = expectStructuredSuccess(await rpc("tools/call", params, 5000, encoded));
        const record = expectStructuredSuccess(await rpc("tools/call", { name: "get_list_item", arguments: { item_id: created.item_id } }));
        expect(record.item.data.external_id).toBe(expected);
      }
    } finally { inspection.close(); }
  });

  it("checks numeric evidence with deeply nested unrelated MCP metadata", async () => {
    const ledger = expectStructuredSuccess(await rpc("tools/call", { name: "create_ledger",
      arguments: { project_key: "deep-meta", repo_path: project, name: "deep" } }));
    const base = { name: "create_list", arguments: { ledger_id: ledger.ledger_id, name: "nested", actor_id: "fixture", data: { n: "REPLACE_NUMBER" } } };
    const deep = `[${"[".repeat(12500)}0${"]".repeat(12500)}]`;
    const raw = (value: string) => JSON.stringify(base).replace('"REPLACE_NUMBER"', value).replace(/}$/, `,"_meta":{"extension":${deep}}}`);
    expect(expectTextError(await rpc("tools/call", base, 10000, raw("1e-400")))).toContain("exact decimal value");
    const created = expectStructuredSuccess(await rpc("tools/call", base, 10000, raw("0.10")));
    expect(created.list_id).toBeTypeOf("string");
  });

  it("rejects overflowing JSON numbers on the wire before structured writes", async () => {
    const ledger = expectStructuredSuccess(await rpc("tools/call", { name: "create_ledger", arguments: { project_key: "finite", repo_path: project, name: "finite" } }));
    const list = expectStructuredSuccess(await rpc("tools/call", { name: "create_list", arguments: { ledger_id: ledger.ledger_id, name: "tasks", actor_id: "fixture" } }));
    const item = expectStructuredSuccess(await rpc("tools/call", { name: "add_list_item", arguments: { list_id: list.list_id, content: "task", actor_id: "fixture" } }));
    const inspection = new Database(join(work, "ledger.db"), { readonly: true });
    try {
      const state = () => (inspection.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
        .map(({ name }) => [name, inspection.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()]);
      const before = state();
      const marker = { measurement: "OVERFLOW_NUMERIC_LITERAL" };
      for (const literal of ["1e400", "-1e400"]) {
        for (const params of [
          { name: "create_list", arguments: { ledger_id: ledger.ledger_id, name: "invalid", actor_id: "fixture", data: marker } },
          { name: "add_list_item", arguments: { list_id: list.list_id, content: "invalid", actor_id: "fixture", data: marker } },
          { name: "add_list_item", arguments: { list_id: list.list_id, kind: "list", content: "invalid", actor_id: "fixture", child_list_data: marker } },
          { name: "mark_list_items_done", arguments: { item_ids: [item.item_id], actor_id: "fixture", resolution: marker } },
        ]) {
          // JSON.stringify(Infinity) would send null and miss the reported path.
          const encoded = JSON.stringify(params).replace('"OVERFLOW_NUMERIC_LITERAL"', literal);
          expect(encoded).toContain(`"measurement":${literal}`);
          expect(expectTextError(await rpc("tools/call", params, 5000, encoded))).toContain("finite numbers");
          expect(state()).toEqual(before);
        }
      }
    } finally { inspection.close(); }
  });

  it.each([
    ["summarize_ledgers", "since"],
    ["search_bugs", "created_since"],
    ["search_bugs", "resolved_since"],
    ["search_tasks", "created_since"],
    ["search_tasks", "completed_since"],
  ])("publishes and enforces the timestamp precision for %s.%s", async (name, field) => {
    const inventory = (await rpc("tools/list", {})).result.tools;
    const schema = inventory.find((tool: { name: string }) => tool.name === name).inputSchema.properties[field];
    expect(schema.description).toContain("millisecond");
    // Test the published patterns as well as the server. Runtime-only refinement
    // would leave generated clients advertising inputs the handler rejects.
    const patterns: string[] = [];
    const collect = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "pattern" && typeof child === "string") patterns.push(child);
        else if (typeof child === "object") collect(child);
      }
    };
    collect(schema);
    expect(patterns.length).toBeGreaterThan(0);
    for (const valid of ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00.1+01:00", "2026-01-01T00:00:00.123Z"]) {
      expect(patterns.every(pattern => new RegExp(pattern).test(valid))).toBe(true);
      expectStructuredSuccess(await rpc("tools/call", { name, arguments: { [field]: valid } }));
    }
    for (const invalid of ["2026-01-01T00:00:00.1234Z", "2026-01-01T00:00:00.123456Z", "2026-01-01T00:00Z"]) {
      expect(patterns.some(pattern => !new RegExp(pattern).test(invalid))).toBe(true);
      expect(expectTextError(await rpc("tools/call", { name, arguments: { [field]: invalid } }))).toContain(field);
    }
  });

  it("publishes a guide that matches the current workflow contract", async () => {
    const response = await rpc("tools/call", {
      name: "how_to_use_this_mcp",
      arguments: {},
    });
    expect(response.result.isError).not.toBe(true);
    expect(response.result.structuredContent.guide).toContain("LEDGER MCP");
    expect(response.result.structuredContent.guide).toContain("structuredContent");
    expect(response.result.structuredContent.guide).toContain("report_bug, append_bug_note, append_ledger_note and add_attachment accept optional request_id");
    expect(response.result.structuredContent.guide).toContain("exact historical result even after later changes or closure");
    expect(response.result.structuredContent.guide).toContain("Retry with the original ledger, IDs, request_id, actor and arguments");
    expect(response.result.structuredContent.guide).toContain("removed event's ledger_id and the item_id in list_attachments");
    expect(response.result.structuredContent.guide).toContain("REQUEST_ID_CONFLICT");
    expect(response.result.structuredContent.guide).toContain("Without a key, sending the call again repeats the write and stores a duplicate");
    expect(response.result.structuredContent.guide).toContain("check what is stored before you resend");
    expect(response.result.structuredContent.guide).toContain("expected_revision");
    expect(response.result.structuredContent.guide).toContain("next_cursor");
    expect(response.result.structuredContent.guide).toContain("snippet");
    expect(response.result.structuredContent.guide).toContain("BUG_NOT_FOUND");
    expect(response.result.structuredContent.guide).toContain("REVISION_CONFLICT");
    expect(response.result.structuredContent.guide).toContain("find_overlapping_bugs");
    expect(response.result.structuredContent.guide).toContain("correct_bug");
    expect(response.result.structuredContent.guide).toContain("get_list_tree");
    expect(response.result.structuredContent.guide).toContain("get_list_item");
    expect(response.result.structuredContent.guide).toContain("read_list_item_field");
    expect(response.result.structuredContent.guide).not.toMatch(/\badd_bug\b/);
    expect(response.result.structuredContent.guide).not.toMatch(/\bedit_bug\b/);
    expect(response.result.structuredContent.guide).not.toMatch(/\bclose_bug\b/);
  });

  it("requires the reporting model identity and returns the supplied identity unchanged", async () => {
    const tools = (await rpc("tools/list", {})).result.tools;
    const reportSchema = tools.find((tool: { name: string }) => tool.name === "report_bug").inputSchema;
    expect(reportSchema.required).toContain("model");
    expect(reportSchema.properties.model.description).toMatch(/provider.*model name.*version/i);
    expect(reportSchema.properties.model.description).toContain("self-reported");
    const createSchema = tools.find((tool: { name: string }) => tool.name === "create_ledger").inputSchema;
    expect(createSchema.required).not.toContain("model");
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "model attribution" },
    }));
    expect(created.creator_model).toBeNull();
    const missingModel = baseReport(created.ledger_id);
    delete missingModel.model;
    for (const arguments_ of [missingModel, { ...baseReport(created.ledger_id), model: "" }, { ...baseReport(created.ledger_id), model: " \t\n" }]) {
      expect(expectTextError(await rpc("tools/call", {
        name: "report_bug", arguments: arguments_,
      }))).toMatch(/model/i);
    }
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs", arguments: { ledger_id: created.ledger_id, actionable_only: false },
    })).total).toBe(0);
    const identity = "test-provider/test-model-1.0";
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: { ...baseReport(created.ledger_id), model: identity },
    }));
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    }));
    expect(fetched.bugs[0].reporter).toEqual({ actor_id: "finder", model: identity });
  });

  it("normalizes enum case variants at the boundary while advertising exact enums", async () => {
    const tools = await rpc("tools/list", {});
    const reportTool = tools.result.tools.find((t: { name: string }) => t.name === "report_bug");
    const advertised = JSON.stringify(reportTool.inputSchema);
    expect(advertised).toContain('"informational"'); // severity enum survives the lenient wrapper
    expect(advertised).toContain('"enum"');
    expect(reportTool.inputSchema.required).toEqual(expect.arrayContaining(["severity", "confidence"]));

    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id,
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "Medium",
        confidence: "Super High",
        categories: ["Logic Bug"],
        actor_id: "f",
        model: "test-model-1.0",
      },
    }));
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    }));
    expect(fetched.bugs[0]).toMatchObject({
      severity: "medium",
      confidence: "super_high",
      categories: ["logic_bug"],
    });
  });

  it("rejects oversized stored text at the advertised boundary before writing a bug", async () => {
    const tools = await rpc("tools/list", {});
    const reportTool = tools.result.tools.find((t: { name: string }) => t.name === "report_bug");
    const textLimit = reportTool.inputSchema.properties.evidence.maxLength as number;
    expect(textLimit).toBe(40_000);

    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "bounded input" },
    }));
    const response = await rpc("tools/call", {
      name: "report_bug",
      arguments: { ...baseReport(created.ledger_id), evidence: "x".repeat(textLimit + 1) },
    });
    const errorText = expectTextError(response);
    expect(errorText).toMatch(/40000|40,000|too (?:big|long)|exceed/i);

    const inspection = new Database(join(work, "ledger.db"), { readonly: true });
    try {
      expect((inspection.prepare("SELECT COUNT(*) AS count FROM bugs").get() as { count: number }).count).toBe(0);
    } finally {
      inspection.close();
    }
  });

  it("preserves noncanonical stored category labels in full and compact reads", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: baseReport(created.ledger_id),
    }));
    const corrupt = new Database(join(work, "ledger.db"));
    try {
      corrupt.prepare("UPDATE bugs SET categories = ? WHERE ledger_id = ? AND seq = 1")
        .run('["Logic Bug"]', created.ledger_id);
    } finally {
      corrupt.close();
    }

    const response = await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    });
    expect(expectStructuredSuccess(response).bugs[0]).toMatchObject({
      bug_id: reported.bug_id, categories: ["Logic Bug"], revision: 1,
    });
    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs", arguments: { ledger_id: created.ledger_id, actionable_only: false },
    }));
    expect(listed.bugs[0]).toMatchObject({ bug_id: reported.bug_id, categories: ["Logic Bug"], revision: 1 });
    const unchanged = new Database(join(work, "ledger.db"), { readonly: true });
    try {
      expect(unchanged.prepare("SELECT categories FROM bugs WHERE ledger_id=? AND seq=1").get(created.ledger_id))
        .toEqual({ categories: '["Logic Bug"]' });
    } finally { unchanged.close(); }
  });

  it("returns a structured INVALID_JSON_ARRAY contract when a stored tags array is malformed", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id,
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "finder",
        model: "test-model-1.0",
      },
    }));

    const corrupt = new Database(join(work, "ledger.db"));
    try {
      corrupt.prepare("UPDATE bugs SET tags = ' [\"logic_bug\", 7] ' WHERE ledger_id = ? AND seq = 1").run(created.ledger_id);
    } finally {
      corrupt.close();
    }

    const response = await rpc("tools/call", {
      name: "list_bugs",
      arguments: { ledger_id: created.ledger_id, actionable_only: false },
    });
    expect(expectStructuredError(response)).toMatchObject({
      code: "INVALID_JSON_ARRAY",
      field: "tags",
    });
  });

  it("returns a structured INVALID_JSON_ARRAY contract when stored categories are malformed", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id,
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "finder",
        model: "test-model-1.0",
      },
    }));

    const corrupt = new Database(join(work, "ledger.db"));
    try {
      corrupt.prepare("UPDATE bugs SET categories = '[\"logic_bug\", 7]' WHERE ledger_id = ? AND seq = 1").run(created.ledger_id);
    } finally {
      corrupt.close();
    }

    const response = await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    });

    expect(expectStructuredError(response)).toMatchObject({
      code: "INVALID_JSON_ARRAY",
      field: "categories",
    });
  });

  it("returns a structured INVALID_JSON_ARRAY contract when stored tags are not parseable JSON", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id,
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "finder",
        model: "test-model-1.0",
      },
    }));

    const corrupt = new Database(join(work, "ledger.db"));
    try {
      corrupt.prepare("UPDATE bugs SET tags = '[\"logic_bug\", ' WHERE ledger_id = ? AND seq = 1").run(created.ledger_id);
    } finally {
      corrupt.close();
    }

    const response = await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    });

    expect(expectStructuredError(response)).toMatchObject({
      code: "INVALID_JSON_ARRAY",
      field: "tags",
    });
  });

  it("returns a structured INVALID_JSON contract when stored reproduction is not parseable JSON", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id,
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "finder",
        model: "test-model-1.0",
      },
    }));

    const corrupt = new Database(join(work, "ledger.db"));
    try {
      corrupt.prepare("UPDATE bugs SET reproduction = '{' WHERE ledger_id = ? AND seq = 1").run(created.ledger_id);
    } finally {
      corrupt.close();
    }

    const response = await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    });

    expect(expectStructuredError(response)).toMatchObject({
      code: "INVALID_JSON",
      field: "reproduction",
    });
  });

  it("returns a structured INVALID_JSON_ARRAY contract when stored ledger tags are malformed", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));

    const db = new Database(join(work, "ledger.db"));
    try {
      db.prepare("UPDATE ledgers SET tags = '[\"needs-review\", 7]' WHERE id = ?").run(created.ledger_id);
    } finally {
      db.close();
    }

    const response = await rpc("tools/call", {
      name: "find_ledgers",
      arguments: { dir: work },
    });

    expect(expectStructuredError(response)).toMatchObject({
      code: "INVALID_JSON_ARRAY",
      field: "tags",
      ledger_id: created.ledger_id,
    });
  });

  it("returns a structured cursor error for a malformed find_ledgers cursor", async () => {
    const response = await rpc("tools/call", {
      name: "find_ledgers",
      arguments: { cursor: "not-a-cursor" },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid find_ledgers cursor. Use the next_cursor returned by the previous page.");
  });

  it("returns a structured cursor shape error when find_ledgers cursor JSON is invalid", async () => {
    const response = await rpc("tools/call", {
      name: "find_ledgers",
      arguments: {
        cursor: Buffer.from(JSON.stringify({}), "utf8").toString("base64url"),
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid find_ledgers cursor. Use the next_cursor returned by the previous page.");
  });

  it("returns a structured cursor error for a malformed list_bugs cursor", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const response = await rpc("tools/call", {
      name: "list_bugs",
      arguments: { ledger_id: created.ledger_id, cursor: "not-a-cursor" },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid list_bugs cursor. Use the next_cursor returned by the previous page.");
  });

  it("returns a structured cursor shape error when list_bugs cursor JSON is invalid", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const response = await rpc("tools/call", {
      name: "list_bugs",
      arguments: {
        ledger_id: created.ledger_id,
        cursor: Buffer.from(JSON.stringify({ version: 1, ledger_id: created.ledger_id }), "utf8").toString("base64url"),
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid list_bugs cursor. Use the next_cursor returned by the previous page.");
  });

  it("returns a structured list_bugs cursor shape error when cursor fields are the wrong type", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const response = await rpc("tools/call", {
      name: "list_bugs",
      arguments: {
        ledger_id: created.ledger_id,
        cursor: Buffer.from(JSON.stringify({
          version: 1,
          ledger_id: created.ledger_id,
          scope: "{}",
          before_seq: "1",
        }), "utf8").toString("base64url"),
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid list_bugs cursor. Use the next_cursor returned by the previous page.");
  });

  it("returns a structured cursor error for a malformed list_files cursor", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const response = await rpc("tools/call", {
      name: "list_files",
      arguments: { ledger_id: created.ledger_id, cursor: "not-a-cursor" },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid list_files cursor. Use the next_cursor returned by the previous page.");
  });

  it("returns a structured cursor shape error when list_files cursor JSON is invalid", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const response = await rpc("tools/call", {
      name: "list_files",
      arguments: {
        ledger_id: created.ledger_id,
        cursor: Buffer.from(JSON.stringify({ version: 1, ledger_id: created.ledger_id }), "utf8").toString("base64url"),
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "INVALID_CURSOR",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("Invalid list_files cursor. Use the next_cursor returned by the previous page.");
  });

  it("rejects list_files cursor reuse with a different filter set through MCP", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    writeFileSync(join(project, "secondary.ts"), "secondary\n");
    expectStructuredSuccess(await rpc("tools/call", {
      name: "add_files",
      arguments: {
        ledger_id: created.ledger_id,
        paths: ["app.ts", "secondary.ts"],
        actor_id: "finder",
      },
    }));
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_files",
      arguments: { ledger_id: created.ledger_id, status: "pending", limit: 1 },
    }));
    expect(first.next_cursor).not.toBeNull();
    const response = await rpc("tools/call", {
      name: "list_files",
      arguments: {
        ledger_id: created.ledger_id,
        status: "done",
        limit: 1,
        cursor: first.next_cursor as string,
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "CURSOR_MISMATCH",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("The list_files cursor does not match this ledger or filter set. Start a new page without a cursor.");
  });

  it("rejects list_files cursor reuse with a different assignee filter through MCP", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    writeFileSync(join(project, "secondary.ts"), "secondary\n");
    expectStructuredSuccess(await rpc("tools/call", {
      name: "add_files",
      arguments: {
        ledger_id: created.ledger_id,
        paths: ["app.ts", "secondary.ts"],
        actor_id: "finder",
      },
    }));
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_files",
      arguments: { ledger_id: created.ledger_id, status: "pending", limit: 1 },
    }));
    expect(first.next_cursor).not.toBeNull();
    const response = await rpc("tools/call", {
      name: "list_files",
      arguments: {
        ledger_id: created.ledger_id,
        status: "pending",
        assigned_to: "agent-1",
        limit: 1,
        cursor: first.next_cursor as string,
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "CURSOR_MISMATCH",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("The list_files cursor does not match this ledger or filter set. Start a new page without a cursor.");
  });

  it("rejects list_bugs cursor reuse with a different filter set through MCP", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(created.ledger_id),
        title: "first",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(created.ledger_id),
        title: "second",
      },
    }));
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs",
      arguments: { ledger_id: created.ledger_id, limit: 1, actionable_only: false },
    }));
    expect(first.next_cursor).not.toBeNull();
    const response = await rpc("tools/call", {
      name: "list_bugs",
      arguments: {
        ledger_id: created.ledger_id,
        severity: "low",
        limit: 1,
        cursor: first.next_cursor as string,
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "CURSOR_MISMATCH",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("The list_bugs cursor does not match this ledger or filter set. Start a new page without a cursor.");
  });

  it("rejects list_bugs cursor reuse across ledgers through MCP", async () => {
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "ledger-a" },
    }));
    const second = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "ledger-b" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(first.ledger_id),
        title: "in first",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(first.ledger_id),
        title: "in first 2",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(second.ledger_id),
        title: "in second",
      },
    }));
    const paged = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs",
      arguments: { ledger_id: first.ledger_id, limit: 1, actionable_only: false },
    }));
    expect(paged.next_cursor).not.toBeNull();

    const response = await rpc("tools/call", {
      name: "list_bugs",
      arguments: {
        ledger_id: second.ledger_id,
        cursor: paged.next_cursor as string,
        limit: 1,
        actionable_only: false,
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "CURSOR_MISMATCH",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("The list_bugs cursor does not match this ledger or filter set. Start a new page without a cursor.");
  });

  it("rejects find_ledgers cursor reuse with a different filter set through MCP", async () => {
    expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "cursor-a" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "cursor-b" },
    }));
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "find_ledgers",
      arguments: { status: "open", limit: 1 },
    }));
    expect(first.next_cursor).not.toBeNull();
    const response = await rpc("tools/call", {
      name: "find_ledgers",
      arguments: {
        status: "open",
        name_fragment: "cursor-a",
        limit: 1,
        cursor: first.next_cursor as string,
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "CURSOR_MISMATCH",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("The find_ledgers cursor does not match this filter set. Start a new page without a cursor.");
  });

  it("rejects list_files cursor reuse across ledgers through MCP", async () => {
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "files-ledger-a" },
    }));
    const second = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "files-ledger-b" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "add_files",
      arguments: { ledger_id: first.ledger_id, paths: ["app.ts"], actor_id: "f" },
    }));
    writeFileSync(join(project, "secondary.ts"), "secondary\n");
    expectStructuredSuccess(await rpc("tools/call", {
      name: "add_files",
      arguments: { ledger_id: first.ledger_id, paths: ["secondary.ts"], actor_id: "f" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "add_files",
      arguments: { ledger_id: second.ledger_id, paths: ["app.ts"], actor_id: "f" },
    }));
    const firstPage = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_files",
      arguments: { ledger_id: first.ledger_id, status: "pending", limit: 1 },
    }));
    expect(firstPage.next_cursor).not.toBeNull();
    const response = await rpc("tools/call", {
      name: "list_files",
      arguments: {
        ledger_id: second.ledger_id,
        cursor: firstPage.next_cursor as string,
      },
    });
    const structuredError = expectStructuredError(response);
    expect(structuredError).toMatchObject({
      code: "CURSOR_MISMATCH",
      field: "cursor",
      retry: "after_refresh",
    });
    expect(structuredError.error).toBe("The list_files cursor does not match this ledger or filter set. Start a new page without a cursor.");
  });

  it("rejects empty-normalized tags that a shared nonblank check would accept at any tag boundary", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: {
        project_key: "test_project",
        repo_path: project,
        name: "valid tags",
        tags: ["Security Sweep", "AUDIT", "audit"],
      },
    }));
    expect(created.tags).toEqual(["audit", "security_sweep"]);

    const reportArguments = {
      ledger_id: created.ledger_id,
      title: "bug",
      location: { path: "app.ts", start_line: 1 },
      code_path: "path",
      invariant: "invariant",
      failure: "failure",
      reproduction: { steps: ["step"], observed: "bad", expected: "good" },
      evidence: "evidence",
      smallest_safe_fix: "fix",
      severity: "medium",
      confidence: "high",
      categories: ["logic_bug"],
      actor_id: "finder",
      model: "test-model-1.0",
    };
    for (const [invalidIndex, invalidTag] of ["   ", "'", "\u2019"].entries()) {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["create_ledger", {
          project_key: "test_project",
          repo_path: project,
          name: `invalid tag ${invalidIndex}`,
          tags: [invalidTag],
        }],
        ["find_ledgers", { tags: [invalidTag] }],
        ["report_bug", { ...reportArguments, tags: [invalidTag] }],
        ["list_bugs", { ledger_id: created.ledger_id, tag: invalidTag }],
        ["correct_bug", {
          ledger_id: created.ledger_id,
          bug_id: "B-001",
          expected_revision: 1,
          actor_id: "admin",
          override_reason: "replace tags",
          changes: { tags: [invalidTag] },
        }],
      ];
      for (const [name, args] of calls) {
        const response = await rpc("tools/call", { name, arguments: args });
        expect(response.result.isError, `${name} accepted ${JSON.stringify(invalidTag)}`).toBe(true);
        expect(expectTextError(response)).toContain("Tag must contain at least one character after normalization.");
      }
    }
  });

  it("uses parseBugId at the boundary so a similar but different regex cannot pass", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "bug id forms" },
    }));
    for (const accepted of [" B-7 ", "b7", "7", "0007"]) {
      const response = await rpc("tools/call", {
        name: "get_bugs",
        arguments: { ledger_id: created.ledger_id, bug_ids: [accepted] },
      });
      expect(expectStructuredError(response), `${JSON.stringify(accepted)} stopped at the schema`).toMatchObject({
        code: "BUG_NOT_FOUND",
      });
    }
    for (const rejected of ["-7", "B-9007199254740993"]) {
      const response = await rpc("tools/call", {
        name: "get_bugs",
        arguments: { ledger_id: created.ledger_id, bug_ids: [rejected] },
      });
      expect(response.result.isError, `${JSON.stringify(rejected)} reached the operation`).toBe(true);
      expect(expectTextError(response)).toContain("Invalid bug id");
    }
  });

  it("advertises resolve_bug parameters and enforces the resolution variant rules", async () => {
    const tools = await rpc("tools/list", {});
    const resolveTool = tools.result.tools.find((t: { name: string }) => t.name === "resolve_bug");
    expect(Object.keys(resolveTool.inputSchema.properties)).toEqual(expect.arrayContaining([
      "ledger_id", "bug_id", "expected_revision", "actor_id",
      "resolution", "commit_hash", "resolution_reason",
    ]));
    expect(Object.keys(resolveTool.inputSchema.properties)).not.toContain("operation_id");
    expect(JSON.stringify(resolveTool.inputSchema.properties.resolution)).toContain("wont_fix");
    // Lenient enums must still advertise as required; optional variant fields must not.
    expect(resolveTool.inputSchema.required).toEqual(expect.arrayContaining(["resolution"]));
    expect(resolveTool.inputSchema.required).not.toEqual(expect.arrayContaining(["commit_hash"]));

    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    // Variant-rule violations fail at the schema layer, before any bug lookup.
    const base = {
      ledger_id: created.ledger_id, bug_id: "B-001",
      expected_revision: 1, actor_id: "f",
    };
    const badHash = await rpc("tools/call", {
      name: "resolve_bug",
      arguments: { ...base, resolution: "wont_fix", commit_hash: "abc", resolution_reason: "r" },
    });
    expect(expectTextError(badHash)).toMatch(/not accepted when resolution is wont_fix/i);
    const missingReason = await rpc("tools/call", {
      name: "resolve_bug",
      arguments: { ...base, resolution: "wont_fix" },
    });
    expect(expectTextError(missingReason)).toMatch(/wont_fix requires resolution_reason/i);
    const reasonOnFixed = await rpc("tools/call", {
      name: "resolve_bug",
      arguments: { ...base, resolution: "fixed", resolution_reason: "r" },
    });
    expect(expectTextError(reasonOnFixed)).toMatch(/not accepted when resolution is fixed/i);
  });

  it("maps the natural words moderate and info to enum values at the boundary", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id, title: "bug", location: { path: "app.ts", start_line: 1 },
        code_path: "path", invariant: "invariant", failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence", smallest_safe_fix: "fix",
        severity: "moderate", confidence: "moderate", categories: ["logic_bug"], actor_id: "f",
        model: "test-model-1.0",
      },
    }));
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    }));
    expect(fetched.bugs[0]).toMatchObject({ severity: "medium", confidence: "medium" });
  });

  it("accepts commit_hash on an already_fixed resolution and stores it", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id, title: "bug", location: { path: "app.ts", start_line: 1 },
        code_path: "path", invariant: "invariant", failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence", smallest_safe_fix: "fix",
        severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "f",
        model: "test-model-1.0",
      },
    }));
    const verified = expectStructuredSuccess(await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: created.ledger_id, bug_id: reported.bug_id, expected_revision: 1, actor_id: "v",
        verdict: "confirmed", rationale: "holds", counter_evidence: "checked",
      },
    }));
    const resolved = expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug",
      arguments: {
        ledger_id: created.ledger_id, bug_id: reported.bug_id, expected_revision: verified.revision,
        actor_id: "f", resolution: "already_fixed", commit_hash: "deadbeef", resolution_reason: "handled upstream",
      },
    }));
    expect(resolved.commit_hash).toBe("deadbeef");
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    }));
    expect(fetched.bugs[0]).toMatchObject({ resolution: "already_fixed", commit_hash: "deadbeef" });
  });

  it("find_similar_titles clusters similar titles through the MCP boundary", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const report = (title: string) => rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: created.ledger_id, title, location: { path: "app.ts", start_line: 1 },
        code_path: "p", invariant: "i", failure: "f",
        reproduction: { steps: ["s"], observed: "o", expected: "e" },
        evidence: "ev", smallest_safe_fix: "fix", severity: "low", confidence: "high",
        categories: ["logic_bug"], actor_id: "f",
        model: "test-model-1.0",
      },
    });
    const a = expectStructuredSuccess(await report("session expired returns 200 instead of 401")).bug_id;
    const b = expectStructuredSuccess(await report("session expired returns 200 not 401")).bug_id;
    const res = expectStructuredSuccess(await rpc("tools/call", {
      name: "find_similar_titles", arguments: { ledger_id: created.ledger_id },
    }));
    expect(res.total_pairs).toBe(1);
    expect(res.pairs[0].bugs.map((x: { bug_id: string }) => x.bug_id).sort()).toEqual([a, b].sort());
  });

  it("returns structured BUG_NOT_FOUND when correcting an unknown bug", async () => {
    const created = await rpc("tools/call", {
      name: "create_ledger",
      arguments: {
        project_key: "test_project",
        repo_path: project,
        name: "run",
      },
    });
    const ledgerId = created.result.structuredContent.ledger_id;
    const response = await rpc("tools/call", {
      name: "correct_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: "B-999",
        expected_revision: 1,
        actor_id: "orchestrator",
        override_reason: "correct title",
        changes: { title: "corrected" },
      },
    });
    expect(expectStructuredError(response)).toMatchObject({
      code: "BUG_NOT_FOUND",
      field: "bug_id",
      retry: "after_refresh",
      bug_id: "B-999",
      ledger_id: ledgerId,
      suggested_tools: ["list_bugs"],
      example: { tool: "list_bugs", arguments: { ledger_id: ledgerId, actionable_only: false } },
    });
  });

  it("clears nullable correction metadata through the public MCP boundary", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(created.ledger_id),
        false_positive_risk: "platform dependent",
        possible_duplicate_note: "compare another report",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: created.ledger_id,
        bug_id: reported.bug_id,
        expected_revision: 1,
        actor_id: "verifier",
        verdict: "confirmed",
        rationale: "reproduced",
        counter_evidence: "none",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug",
      arguments: {
        ledger_id: created.ledger_id,
        bug_id: reported.bug_id,
        expected_revision: 2,
        actor_id: "fixer",
        resolution: "already_fixed",
        commit_hash: "abc123",
        resolution_reason: "fixed upstream",
      },
    }));

    const corrected = expectStructuredSuccess(await rpc("tools/call", {
      name: "correct_bug",
      arguments: {
        ledger_id: created.ledger_id,
        bug_id: reported.bug_id,
        expected_revision: 3,
        actor_id: "orchestrator",
        override_reason: "the optional metadata was attached incorrectly",
        changes: {
          false_positive_risk: null,
          possible_duplicate_note: null,
          commit_hash: null,
          resolution_reason: null,
        },
      },
    }));
    expect(corrected).toMatchObject({
      revision: 4,
      changed: expect.arrayContaining([
        "false_positive_risk", "possible_duplicate_note", "commit_hash", "resolution_reason",
      ]),
    });

    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: {
        ledger_id: created.ledger_id,
        bug_ids: [reported.bug_id],
        include_history: true,
      },
    }));
    expect(fetched.bugs[0]).toMatchObject({
      revision: 4,
      resolution: "already_fixed",
      false_positive_risk: null,
      possible_duplicate_note: null,
      commit_hash: null,
      resolution_reason: null,
      resolver: { actor_id: "fixer" },
    });
  });

  it("returns a structured LEDGER_NOT_FOUND error for report_bug", async () => {
    const response = await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: "L-does-not-exist",
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "finder",
        model: "test-model-1.0",
      },
    });
    expect(expectStructuredError(response)).toMatchObject({
      code: "LEDGER_NOT_FOUND",
      field: "ledger_id",
      retry: "after_refresh",
      suggested_tools: ["create_ledger", "find_ledgers"],
    });
  });

  it("returns the same recoverable LEDGER_NOT_FOUND contract from shared read and write paths", async () => {
    for (const name of ["ledger_summary", "close_ledger"]) {
      const response = await rpc("tools/call", {
        name,
        arguments: { ledger_id: "L-does-not-exist" },
      });
      expect(expectStructuredError(response), name).toMatchObject({
        code: "LEDGER_NOT_FOUND",
        field: "ledger_id",
        retry: "after_refresh",
        suggested_tools: ["create_ledger", "find_ledgers"],
      });
    }
  });

  it("returns a structured retryable error when SQLite remains busy", async () => {
    const blocker = new Database(join(work, "ledger.db"));
    blocker.exec("BEGIN IMMEDIATE");
    let response: Record<string, any>;
    try {
      response = await rpc("tools/call", {
        name: "create_ledger",
        arguments: { project_key: "test_project", repo_path: project, name: "busy" },
      }, 12000);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
    expect(expectStructuredError(response)).toMatchObject({
      code: "SQLITE_BUSY",
      retry: "after_delay",
    });
  }, 12000);

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "returns an unexpected filesystem error as text without structured content",
    async () => {
      const created = expectStructuredSuccess(await rpc("tools/call", {
        name: "create_ledger",
        arguments: { project_key: "test_project", repo_path: project, name: "run" },
      }));
      const file = join(project, "app.ts");
      chmodSync(file, 0);
      let response: Record<string, any>;
      try {
        response = await rpc("tools/call", {
          name: "report_bug",
          arguments: baseReport(created.ledger_id),
        });
      } finally {
        chmodSync(file, 0o600);
      }
      expect(response.result.isError).toBe(true);
      expect(response.result.structuredContent).toBeUndefined();
      expect(response.result.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringMatching(/EACCES|permission denied/i) }),
      ]);
    },
  );

  it("resets completed files without an actor and clears completion state", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "add_files",
      arguments: { ledger_id: created.ledger_id, paths: ["app.ts"], actor_id: "finder" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "mark_files_done",
      arguments: {
        ledger_id: created.ledger_id,
        paths: ["app.ts"],
        actor_id: "finder",
        assigned_to: "worker",
      },
    }));
    const reset = expectStructuredSuccess(await rpc("tools/call", {
      name: "reset_files",
      arguments: { ledger_id: created.ledger_id, paths: ["app.ts"] },
    }));
    expect(reset.reset).toBe(1);

    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_files",
      arguments: { ledger_id: created.ledger_id, status: "all" },
    }));
    expect(listed.files).toEqual([{
      path: "app.ts",
      done: false,
      done_at: null,
      done_by: null,
      assigned_to: null,
    }]);
  });

  it("publishes intent tools with output schemas and rejects unknown fields", async () => {
    const tools = await rpc("tools/list", {});
    const names = tools.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("report_bug");
    expect(names).toContain("verify_bug");
    expect(names).toContain("correct_bug");
    expect(names).not.toContain("add_bug");
    expect(names).not.toContain("edit_bug");
    expect(names).not.toContain("close_bug");
    for (const tool of tools.result.tools) {
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.outputSchema.additionalProperties, tool.name).toBe(false);
    }
    const writeAnnotations = {
      create_ledger: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      close_ledger: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      reopen_ledger: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      report_bug: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      verify_bug: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      mark_duplicate: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      resolve_bug: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      reopen_bug: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      correct_bug: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      append_bug_note: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      add_files: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      mark_files_done: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      reset_files: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    };
    for (const [name, annotations] of Object.entries(writeAnnotations)) {
      const tool = tools.result.tools.find((candidate: { name: string }) => candidate.name === name);
      expect(tool.annotations, name).toEqual(annotations);
    }
    const resetSchema = tools.result.tools.find((tool: { name: string }) => tool.name === "reset_files").inputSchema;
    expect(resetSchema.properties).toHaveProperty("actor_id");
    expect(resetSchema.properties).toHaveProperty("request_id");
    expect(resetSchema.required).not.toContain("actor_id");
    const verifySchema = tools.result.tools.find((tool: { name: string }) => tool.name === "verify_bug").inputSchema;
    expect(verifySchema.additionalProperties).toBe(false);
    expect(verifySchema.properties.verdict.enum).toEqual(["confirmed", "partial", "refuted"]);
    expect(verifySchema.properties.rationale.description).toContain("verdict_rationale");
    const targetSchema = tools.result.tools.find((tool: { name: string }) => tool.name === "mark_duplicate").inputSchema;
    expect(targetSchema.properties.expected_target_revision.description).toMatch(/exact ledger_id and bug_id.*read that root/);

    const created = await rpc("tools/call", {
      name: "create_ledger",
      arguments: {
        project_key: "test_project",
        repo_path: project,
        name: "run",
      },
    });
    expect(created.result.structuredContent).toBeDefined();
    const ledgerId = created.result.structuredContent.ledger_id;
    const added = await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: ledgerId,
        title: "bug",
        location: { path: "app.ts", snippet: "line 1" },
        code_path: "call reaches line 1",
        invariant: "line must be correct",
        failure: "line is incorrect",
        reproduction: {
          steps: ["open the file"],
          observed: "line 1",
          expected: "another line",
        },
        evidence: "exact snippet",
        smallest_safe_fix: "change line 1",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "f",
        model: "test-model-1.0",
      },
    });
    expect(added.result.structuredContent).toMatchObject({ revision: 1, status: "pending" });
    const bugId = added.result.structuredContent.bug_id;
    const edited = await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: bugId,
        expected_revision: 1,
        actor_id: "v",
        verdict: "confirmed",
        rationale: "confirmed",
        counter_evidence: "none",
        evidnce: "misspelled",
      },
    });
    expect(edited.result.isError).toBe(true);
    expect(expectTextError(edited)).toMatch(/invalid|unrecognized/i);

    const ref = { ledger_id: ledgerId, bug_id: bugId, actor_id: "v" };
    const verdict = { verdict: "confirmed", counter_evidence: "checked the alternate path" };
    expect(expectTextError(await rpc("tools/call", {
      name: "verify_bug", arguments: { ...ref, expected_revision: 1, ...verdict, verdict_rationale: "reproduced" },
    }))).toContain("use rationale.");
    const verified = expectStructuredSuccess(await rpc("tools/call", {
      name: "verify_bug", arguments: { ...ref, expected_revision: 1, ...verdict, rationale: "reproduced" },
    }));
    const correction = { ...ref, expected_revision: verified.revision, override_reason: "clarify the reasoning" };
    expect(expectTextError(await rpc("tools/call", {
      name: "correct_bug", arguments: { ...correction, changes: { ...verdict, rationale: "reproduced twice" } },
    }))).toContain("use verdict_rationale.");
    const corrected = expectStructuredSuccess(await rpc("tools/call", {
      name: "correct_bug", arguments: { ...correction, changes: { ...verdict, verdict_rationale: "reproduced twice" } },
    }));
    expect(corrected.changed).toEqual(["verdict"]);
    const read = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids: [bugId] },
    }));
    expect(read.bugs[0]).toMatchObject({ verdict: "confirmed", verdict_rationale: "reproduced twice" });
  });

  it("returns stable structured errors for stale revisions", async () => {
    const created = await rpc("tools/call", {
      name: "create_ledger",
      arguments: {
        project_key: "test_project",
        repo_path: project, name: "run",
      },
    });
    const ledgerId = created.result.structuredContent.ledger_id;
    const reported = await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ledger_id: ledgerId,
        title: "bug",
        location: { path: "app.ts", start_line: 1 },
        code_path: "path",
        invariant: "invariant",
        failure: "failure",
        reproduction: { steps: ["step"], observed: "bad", expected: "good" },
        evidence: "evidence",
        smallest_safe_fix: "fix",
        severity: "low",
        confidence: "high",
        categories: ["logic_bug"],
        actor_id: "f",
        model: "test-model-1.0",
      },
    });
    const bugId = reported.result.structuredContent.bug_id;
    await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: bugId,
        expected_revision: 1,
        actor_id: "v1",
        verdict: "confirmed",
        rationale: "r",
        counter_evidence: "c",
      },
    });
    const stale = await rpc("tools/call", {
      name: "mark_duplicate",
      arguments: {
        ledger_id: ledgerId,
        bug_id: bugId,
        canonical_bug_ref: { ledger_id: ledgerId, bug_id: bugId },
        expected_target_revision: 2,
        expected_revision: 1,
        actor_id: "v2",
      },
    });
    expect(expectStructuredError(stale)).toMatchObject({
      code: "REVISION_CONFLICT",
      retry: "after_refresh",
      current_revision: 2,
    });
  });

  it("rejects empty corrections and get_bugs requests above the published caps", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: {
        project_key: "test_project",
        repo_path: project,
        name: "run",
      },
    }));
    const empty = await rpc("tools/call", {
      name: "correct_bug",
      arguments: {
        ledger_id: created.ledger_id,
        bug_id: "B-001",
        expected_revision: 1,
        actor_id: "orchestrator",
        override_reason: "empty patch",
        changes: {},
      },
    });
    expect(expectTextError(empty)).toMatch(/at least one correction field/i);

    for (const [count, includeHistory] of [[101, false], [101, true]] as const) {
      const response = await rpc("tools/call", {
        name: "get_bugs",
        arguments: {
          ledger_id: created.ledger_id,
          bug_ids: Array.from({ length: count }, (_, index) => `B-${index + 1}`),
          include_history: includeHistory,
        },
      });
      expect(expectTextError(response)).toMatch(/too_big|invalid|maximum|array/i);
    }
  });

  it("returns schema-valid structured results across the public workflow", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: {
        project_key: "test_project",
        repo_path: project,
        name: "contract workflow",
      },
    }));
    const ledgerId = created.ledger_id;
    const reportArgs = (title: string) => ({
      ledger_id: ledgerId,
      title,
      location: { path: "app.ts", start_line: 1 },
      code_path: "the request reaches app.ts line 1",
      invariant: "the line must preserve the expected result",
      failure: "the line returns the wrong result",
      reproduction: { steps: ["open app.ts"], observed: "line 1", expected: "correct line" },
      evidence: "captured line 1",
      smallest_safe_fix: "replace line 1",
      severity: "low",
      confidence: "high",
      categories: ["logic_bug"],
      actor_id: "finder",
      model: "test-model-1.0",
    });
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: reportArgs("first bug"),
    }));
    const second = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: reportArgs("duplicate bug"),
    }));

    for (const [name, args] of [
      ["find_ledgers", { dir: project, status: "open" }],
      ["ledger_summary", { ledger_id: ledgerId }],
      ["list_bugs", { ledger_id: ledgerId, actionable_only: false }],
      ["get_bugs", { ledger_id: ledgerId, bug_ids: [first.bug_id, second.bug_id] }],
      ["hotspots", { ledger_id: ledgerId, group_by: "file", actionable_only: false }],
    ] as const) {
      expectStructuredSuccess(await rpc("tools/call", { name, arguments: args }));
    }

    const verified = expectStructuredSuccess(await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: first.bug_id,
        expected_revision: 1,
        actor_id: "verifier",
        verdict: "confirmed",
        rationale: "reproduced",
        counter_evidence: "none",
      },
    }));
    expect(verified.revision).toBe(2);
    expectStructuredSuccess(await rpc("tools/call", {
      name: "append_bug_note",
      arguments: {
        ledger_id: ledgerId,
        bug_id: first.bug_id,
        actor_id: "reviewer",
        text: "additional context",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "mark_duplicate",
      arguments: {
        ledger_id: ledgerId,
        bug_id: second.bug_id,
        canonical_bug_ref: { ledger_id: created.ledger_id, bug_id: first.bug_id },
        expected_target_revision: 2,
        expected_revision: 1,
        actor_id: "verifier",
      },
    }));
    const resolved = expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: first.bug_id,
        expected_revision: 2,
        actor_id: "fixer",
        resolution: "fixed",
        commit_hash: "abc123",
      },
    }));
    expect(resolved.revision).toBe(3);
    const reopened = expectStructuredSuccess(await rpc("tools/call", {
      name: "reopen_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: first.bug_id,
        expected_revision: 3,
        actor_id: "verifier",
        reason: "the fix did not hold",
      },
    }));
    expect(reopened.revision).toBe(4);
    const corrected = expectStructuredSuccess(await rpc("tools/call", {
      name: "correct_bug",
      arguments: {
        ledger_id: ledgerId,
        bug_id: first.bug_id,
        expected_revision: 4,
        actor_id: "orchestrator",
        override_reason: "clarify final title",
        changes: { title: "corrected title" },
      },
    }));
    expect(corrected.revision).toBe(5);
    const finalized = expectStructuredSuccess(await rpc("tools/call", {
      name:"resolve_bug",arguments:{ledger_id:ledgerId,bug_id:first.bug_id,expected_revision:5,actor_id:"fixer",resolution:"fixed"},
    }));
    expect(finalized.revision).toBe(6);
    expectStructuredSuccess(await rpc("tools/call", {
      name: "close_ledger",
      arguments: {
        ledger_id: ledgerId,
      },
    }));
  });
});

// Shared minimal report payload for the boundary tests below; each test creates
// its own ledger, so payloads never collide across tests.
function baseReport(ledgerId: string): Record<string, unknown> {
  return {
    ledger_id: ledgerId,
    title: "bug",
    location: { path: "app.ts", start_line: 1 },
    code_path: "path",
    invariant: "invariant",
    failure: "failure",
    reproduction: { steps: ["step"], observed: "bad", expected: "good" },
    evidence: "evidence",
    smallest_safe_fix: "fix",
    severity: "low",
    confidence: "high",
    categories: ["logic_bug"],
    actor_id: "finder",
    model: "test-model-1.0",
  };
}

describe("boundary diagnostics and view toggles", () => {
  it("explains every partial review group without writes and permits a pending retry", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const tools = (await rpc("tools/list", {})).result.tools;
    const properties = tools.find((tool: { name: string }) => tool.name === "report_bug").inputSchema.properties;
    expect(properties.verdict.description).toContain("omit all three");
    expect(properties.verdict_rationale.description).toContain("Accepted only with both verdict and counter_evidence");
    expect(properties.counter_evidence.description).toContain("Accepted only with both verdict and verdict_rationale");
    const group = ["verdict", "verdict_rationale", "counter_evidence"] as const;
    const values = ["confirmed", "private review rationale", "private counter evidence"];
    const inspection = new Database(join(work, "ledger.db"), { readonly: true });
    try {
      const state = () => (inspection.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
        .map(({ name }) => [name, inspection.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all()]);
      const before = state();
      for (let mask = 1; mask < 7; mask++) {
        const supplied = group.filter((_, index) => mask & (1 << index));
        const missing = group.filter((_, index) => !(mask & (1 << index)));
        const review = Object.fromEntries(group.flatMap((field, index) => mask & (1 << index) ? [[field, values[index]]] : []));
        const text = expectTextError(await rpc("tools/call", {
          name: "report_bug", arguments: { ...baseReport(created.ledger_id), ...review },
        }));
        expect(text).toContain(`Supplied: ${supplied.join(", ")}. Missing: ${missing.join(", ")}.`);
        for (const field of missing) expect(text).toMatch(new RegExp(` at ${field}(\\n|$)`));
        expect(text).not.toContain(values[1]);
        expect(text).not.toContain(values[2]);
        expect(state()).toEqual(before);
      }
    } finally { inspection.close(); }
    const pending = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: baseReport(created.ledger_id),
    }));
    expect(pending.status).toBe("pending");
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: created.ledger_id, bug_ids: [pending.bug_id], check_files: false },
    }));
    expect(fetched.bugs[0]).toMatchObject({ verdict: "pending", verdict_rationale: null, counter_evidence: null, verifier: null });
  });

  it("diagnoses a blank verify_bug prose field with received lengths and a truncation hint", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: baseReport(created.ledger_id),
    }));
    const blank = await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: created.ledger_id, bug_id: reported.bug_id, expected_revision: 1,
        actor_id: "verifier", verdict: "confirmed",
        rationale: "solid reasoning", counter_evidence: "",
      },
    });
    const text = JSON.stringify(blank);
    expect(text).toMatch(/counter_evidence arrived blank/);
    expect(text).toMatch(/rationale=15 chars/);
    expect(text).toMatch(/counter_evidence=0 chars/);
    expect(text).toMatch(/trailing multiline argument/);
    // A whitespace-only field is blank too, not a way past the diagnostic.
    const spaces = await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: created.ledger_id, bug_id: reported.bug_id, expected_revision: 1,
        actor_id: "verifier", verdict: "confirmed",
        rationale: "   ", counter_evidence: "checked",
      },
    });
    expect(JSON.stringify(spaces)).toMatch(/rationale arrived blank/);
  });

  it("requires the report_bug initial-verdict group together and lands it when complete", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const partial = await rpc("tools/call", {
      name: "report_bug",
      arguments: { ...baseReport(created.ledger_id), verdict: "confirmed", verdict_rationale: "why" },
    });
    expect(JSON.stringify(partial)).toMatch(/provided together/);
    const full = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(created.ledger_id),
        verdict: "confirmed", verdict_rationale: "why it holds", counter_evidence: "what was checked",
      },
    }));
    expect(full.status).toBe("confirmed");
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: created.ledger_id, bug_ids: [full.bug_id] },
    }));
    expect(fetched.bugs[0]).toMatchObject({
      verdict: "confirmed",
      verdict_rationale: "why it holds",
      self_verified: true,
    });
    expect(fetched.bugs[0].verifier.actor_id).toBe("finder");
  });

  it("omits excerpts and notes from get_bugs when toggled off", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: baseReport(created.ledger_id),
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "append_bug_note",
      arguments: { ledger_id: created.ledger_id, bug_id: reported.bug_id, actor_id: "finder", text: "a note" },
    }));
    const trimmed = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: {
        ledger_id: created.ledger_id, bug_ids: [reported.bug_id],
        include_excerpts: false, include_notes: false,
      },
    }));
    expect(trimmed.bugs[0].locations[0]).not.toHaveProperty("excerpt");
    expect(trimmed.bugs[0].locations[0].drift).toBeDefined();
    expect(trimmed.bugs[0]).not.toHaveProperty("notes");
    const full = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [reported.bug_id] },
    }));
    expect(full.bugs[0].locations[0].excerpt).toBeDefined();
    expect(full.bugs[0].notes).toHaveLength(1);
  });
});

describe("server identity and prose diagnostics", () => {
  it("reports the database path it opened in server_info", async () => {
    const info = expectStructuredSuccess(await rpc("tools/call", { name: "server_info", arguments: {} }));
    expect(info.db_path).toBe(join(realpathSync(work), "ledger.db"));
  });

  it("diagnoses blank report_bug prose fields with received lengths", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const blank = await rpc("tools/call", {
      name: "report_bug",
      arguments: { ...baseReport(created.ledger_id), evidence: "" },
    });
    const text = JSON.stringify(blank);
    expect(text).toMatch(/evidence arrived blank/);
    expect(text).toMatch(/evidence=0 chars/);
    expect(text).toMatch(/smallest_safe_fix=3 chars/);
    expect(text).toMatch(/trailing multiline argument/);
  });

  it("echoes the effective actionable_only in list_bugs responses", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: baseReport(created.ledger_id),
    }));
    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs", arguments: { ledger_id: created.ledger_id },
    }));
    expect(listed.actionable_only).toBe(true);
    expect(listed.total).toBe(1);
  });
});

describe("explicit get_bugs and list_bugs output schemas", () => {
  // Every expectStructuredSuccess below also proves the strict output schema accepts
  // the shape: a mismatch makes the SDK return an Output validation isError.
  it("validates the full record through pending, verified, resolved, notes, and history", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug",
      arguments: {
        ...baseReport(created.ledger_id),
        false_positive_risk: "platform dependent",
        possible_duplicate_note: "compare later",
      },
    }));
    const id = reported.bug_id;

    // Pending: verifier/resolver null, original_severity absent, nullable metadata present.
    const pending = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [id], include_history: true },
    }));
    expect(pending.bugs[0]).toMatchObject({
      verdict: "pending", verifier: null, resolver: null, duplicate_of: null,
      false_positive_risk: "platform dependent", possible_duplicate_note: "compare later",
    });
    expect(pending.bugs[0]).not.toHaveProperty("original_severity");
    expect(pending.bugs[0].reporter).toMatchObject({ actor_id: "finder" });
    expect(Array.isArray(pending.bugs[0].history)).toBe(true);

    expectStructuredSuccess(await rpc("tools/call", {
      name: "append_bug_note",
      arguments: { ledger_id: created.ledger_id, bug_id: id, actor_id: "n", text: "a note" },
    }));
    const verified = expectStructuredSuccess(await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: created.ledger_id, bug_id: id, expected_revision: 1, actor_id: "verifier",
        verdict: "confirmed", rationale: "reproduced", counter_evidence: "none", severity: "critical",
      },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug",
      arguments: {
        ledger_id: created.ledger_id, bug_id: id, expected_revision: verified.revision,
        actor_id: "fixer", resolution: "fixed", commit_hash: "abc123",
      },
    }));

    const full = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: { ledger_id: created.ledger_id, bug_ids: [id], include_history: true, include_notes: true },
    }));
    const record = full.bugs[0];
    expect(record).toMatchObject({
      verdict: "confirmed", resolution: "fixed", commit_hash: "abc123",
      original_severity: "low", severity: "critical",
    });
    expect(record.verifier).toMatchObject({ actor_id: "verifier" });
    expect(record.resolver).toMatchObject({ actor_id: "fixer" });
    expect(typeof record.verifier.at).toBe("string");
    expect(typeof record.resolver.at).toBe("string");
    expect(record.notes).toHaveLength(1);
    expect(record.history.length).toBeGreaterThan(0);
    expect(record.locations[0]).toHaveProperty("excerpt");

    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs",
      arguments: { ledger_id: created.ledger_id, actionable_only: false },
    }));
    expect(listed.bugs[0]).toMatchObject({
      severity: "critical",
      original_severity: "low",
    });
  });

  it("validates records with excerpts, notes, and history omitted", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const reported = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: baseReport(created.ledger_id),
    }));
    const trimmed = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs",
      arguments: {
        ledger_id: created.ledger_id, bug_ids: [reported.bug_id],
        include_excerpts: false, include_notes: false, include_history: false,
      },
    }));
    const record = trimmed.bugs[0];
    expect(record.locations[0]).not.toHaveProperty("excerpt");
    expect(record.locations[0].drift).toBeDefined();
    expect(record).not.toHaveProperty("notes");
    expect(record).not.toHaveProperty("history");
  });

  it("validates duplicate records and summaries carrying canonical_bug_ref", async () => {
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "run" },
    }));
    const canonical = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: baseReport(created.ledger_id),
    }));
    const duplicate = expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: { ...baseReport(created.ledger_id), title: "dup" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "mark_duplicate",
      arguments: {
        ledger_id: created.ledger_id, bug_id: duplicate.bug_id, canonical_bug_ref: { ledger_id: created.ledger_id, bug_id: canonical.bug_id },
        expected_target_revision: 1,
        expected_revision: 1, actor_id: "verifier",
      },
    }));
    const record = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: created.ledger_id, bug_ids: [duplicate.bug_id] },
    }));
    expect(record.bugs[0].duplicate_of).toEqual({ ledger_id: created.ledger_id, bug_id: canonical.bug_id });

    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bugs", arguments: { ledger_id: created.ledger_id, actionable_only: false },
    }));
    const dupSummary = listed.bugs.find((b: { bug_id: string }) => b.bug_id === duplicate.bug_id);
    const canonicalSummary = listed.bugs.find((b: { bug_id: string }) => b.bug_id === canonical.bug_id);
    expect(dupSummary.canonical_bug_ref).toEqual({ ledger_id: created.ledger_id, bug_id: canonical.bug_id });
    expect(canonicalSummary).not.toHaveProperty("canonical_bug_ref");
  });

  it("advertises strict output schemas with the returned fields and no passthrough", async () => {
    const tools = await rpc("tools/list", {});
    const record = tools.result.tools.find((t: { name: string }) => t.name === "get_bugs")
      .outputSchema.properties.bugs.items;
    expect(record.additionalProperties).toBe(false);
    expect(Object.keys(record.properties)).toEqual(expect.arrayContaining([
      "reporter", "verifier", "resolver", "notes", "history",
      "false_positive_risk", "possible_duplicate_note", "original_severity", "duplicate_of",
      "assigned_to", "work_state", "blocking_reason",
    ]));
    const summary = tools.result.tools.find((t: { name: string }) => t.name === "list_bugs")
      .outputSchema.properties.bugs.items;
    expect(summary.additionalProperties).toBe(false);
    expect(Object.keys(summary.properties)).toEqual(expect.arrayContaining([
      "file", "canonical_bug_ref", "original_severity",
    ]));
    for (const field of ["assigned_to", "work_state", "blocking_reason"]) {
      expect(record.required).toContain(field);
      expect(summary.properties).not.toHaveProperty(field);
    }
  });

  it("advertises and executes the complete work-list MCP contract", async () => {
    const tools = await rpc("tools/list", {});
    const names = tools.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      "create_list", "add_list_item", "move_list_item", "remove_list_item", "remove_list",
      "list_items", "list_lists", "get_list_tree", "assign_list_items", "assign_lists", "mark_list_items_done",
      "reopen_list_items", "list_work_history", "project_summary", "remaining_work",
    ]));
    for (const name of ["create_list","add_list_item","move_list_item","remove_list_item","remove_list","list_items","list_lists","get_list_tree","assign_list_items","assign_lists","mark_list_items_done","reopen_list_items","list_work_history","project_summary","remaining_work"]) {
      const tool = tools.result.tools.find((candidate: { name: string }) => candidate.name === name);
      expect(tool.description.length).toBeGreaterThan(60);
    }
    const created = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "lists" },
    }));
    const root = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_list", arguments: { ledger_id: created.ledger_id, name: "review", actor_id: "orchestrator", data:{phase:"audit",blob:"x".repeat(1000)} },
    }));
    const task = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_list_item", arguments: {
        list_id: root.list_id, content: "inspect", actor_id: "finder", data: { file: "app.ts" },
      },
    }));
    const nested = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_list_item", arguments: { list_id: root.list_id, kind: "list", content: "subreview", actor_id: "finder", child_list_data:{scope:"auth"} },
    }));
    expect(nested.child_list_id).toMatch(/^L-/);
    expectStructuredSuccess(await rpc("tools/call", {
      name: "assign_list_items", arguments: { item_ids: [task.item_id], assigned_to: "agent-b", actor_id: "orchestrator" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name:"assign_lists",arguments:{list_ids:[nested.child_list_id],assigned_to:"lead",actor_id:"orchestrator"},
    }));
    expect(expectStructuredSuccess(await rpc("tools/call",{name:"project_summary",arguments:{project_key:"test project"}})))
      .toMatchObject({project_key:"test_project",task_counts:{total:1,done:0,remaining:1},remaining_total:1});
    expect(expectStructuredSuccess(await rpc("tools/call",{name:"remaining_work",arguments:{project_key:"test_project",assigned_to:"agent-b"}})))
      .toMatchObject({total:1,records:[{kind:"task",record_id:task.item_id,assigned_to:"agent-b"}]});
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "list_lists", arguments: { ledger_id: created.ledger_id },
    })).lists.map((list: { list_id: string }) => list.list_id)).toEqual(expect.arrayContaining([root.list_id, nested.child_list_id]));
    const moveSource = expectStructuredSuccess(await rpc("tools/call", {name:"get_list_item",arguments:{item_id:task.item_id}}));
    const moveTarget = expectStructuredSuccess(await rpc("tools/call", {name:"list_items",arguments:{list_id:nested.child_list_id}}));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "move_list_item", arguments: { item_id: task.item_id, source_list_id:moveSource.item.list_id,
        expected_source_revision:moveSource.list_revision,target_list_id:nested.child_list_id,
        expected_target_revision:moveTarget.list.revision,actor_id: "orchestrator" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "mark_list_items_done", arguments: { item_ids: [task.item_id], actor_id: "verifier", resolution: { result: "clean" } },
    }));
    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_items", arguments: { list_id: nested.child_list_id, status: "done", limit:1 },
    }));
    expect(listed.items[0]).toMatchObject({ item_id: task.item_id, done: true, data: { file: "app.ts" }, resolution: { result: "clean" } });
    expect(listed.list).toMatchObject({list_id:nested.child_list_id,data:{scope:"auth"},assigned_to:"lead"});
    const completedList=expectStructuredSuccess(await rpc("tools/call",{name:"list_items",arguments:{list_id:nested.child_list_id,limit:1}}));
    expect(completedList).toMatchObject({counts:{total:1,done:1,remaining:0}});
    const tree=expectStructuredSuccess(await rpc("tools/call",{
      name:"get_list_tree",arguments:{ledger_id:created.ledger_id,max_chars:10_000},
    }));
    expect(tree).toMatchObject({ledger_id:created.ledger_id,root_list_id:null,truncated:false,returned:4});
    expect(tree.entries.map((entry:{entry_kind:string;depth:number})=>[entry.entry_kind,entry.depth])).toEqual([
      ["list",0],["item",1],["list",2],["item",3],
    ]);
    expect(tree.entries[0]).toMatchObject({entry_kind:"list",list:{list_id:root.list_id,parent_list_id:null,data:{phase:"audit"}}});
    expect(tree.entries[2]).toMatchObject({entry_kind:"list",list:{list_id:nested.child_list_id,parent_list_id:root.list_id,counts:{total:1,done:1,remaining:0}}});
    const boundedTree=expectStructuredSuccess(await rpc("tools/call",{
      name:"get_list_tree",arguments:{ledger_id:created.ledger_id,max_chars:1000},
    }));
    expect(boundedTree).toMatchObject({returned:1,truncated:true,truncated_reason:"max_chars"});
    expect(boundedTree.truncated_at).toMatchObject({entry_kind:"item",subject_id:nested.item_id,list_id:root.list_id,depth:1});
    const anchorConflict=expectStructuredError(await rpc("tools/call",{
      name:"move_list_item",arguments:{item_id:task.item_id,source_list_id:nested.child_list_id,target_list_id:root.list_id,
        expected_source_revision:completedList.list.revision,expected_target_revision:1,
        before_item_id:nested.item_id,after_item_id:nested.item_id,actor_id:"orchestrator"},
    }));
    expect(anchorConflict).toMatchObject({code:"LIST_ANCHOR_CONFLICT",retry:"never"});
    const nonEmpty=expectStructuredError(await rpc("tools/call",{
      name:"remove_list",arguments:{list_id:nested.child_list_id,actor_id:"cleaner"},
    }));
    expect(nonEmpty).toMatchObject({code:"LIST_NOT_EMPTY",field:"list_id",retry:"never"});
    expectStructuredSuccess(await rpc("tools/call", {
      name: "reopen_list_items", arguments: { item_ids: [task.item_id], actor_id: "verifier" },
    }));
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "list_items", arguments: { list_id: root.list_id, status: "pending" },
    })).items.map((item: { item_id: string }) => item.item_id)).not.toContain(task.item_id);
    const history=expectStructuredSuccess(await rpc("tools/call",{name:"list_work_history",arguments:{ledger_id:created.ledger_id,item_id:task.item_id,limit:20}}));
    expect(history.events.map((event:{event_type:string})=>event.event_type)).toEqual(expect.arrayContaining(["created","assigned","moved","completed","reopened"]));
    expectTextError(await rpc("tools/call",{name:"add_list_item",arguments:{list_id:root.list_id,content:"too large",actor_id:"finder",data:{text:"x".repeat(40001)}}}));
    expectStructuredSuccess(await rpc("tools/call",{name:"remove_list_item",arguments:{item_id:task.item_id,actor_id:"cleaner"}}));
    expectStructuredSuccess(await rpc("tools/call",{name:"remove_list",arguments:{list_id:nested.child_list_id,actor_id:"cleaner"}}));
    expectStructuredSuccess(await rpc("tools/call",{name:"remove_list",arguments:{list_id:root.list_id,actor_id:"cleaner"}}));
    const removedHistory=expectStructuredSuccess(await rpc("tools/call",{name:"list_work_history",arguments:{ledger_id:created.ledger_id,item_id:task.item_id}}));
    expect(removedHistory.events.at(-1)).toMatchObject({event_type:"removed",actor_id:"cleaner",old_value:{content:"inspect"}});
  });
});

describe("direct work-item reads", () => {
  async function createFieldItem(data: unknown, assignedTo?: string): Promise<{ ledger_id: string; item_id: string }> {
    const ledger = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger",
      arguments: { project_key: "test_project", repo_path: project, name: "direct reads" },
    }));
    const list = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_list",
      arguments: { ledger_id: ledger.ledger_id, name: "work", actor_id: "finder" },
    }));
    const item = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_list_item",
      arguments: { list_id: list.list_id, content: "inspect", data, actor_id: "finder", assigned_to: assignedTo },
    }));
    return { ledger_id: ledger.ledger_id, item_id: item.item_id };
  }

  it("fetches a known item without parent discovery and advertises read-only tools", async () => {
    const programme = "p".repeat(5000);
    const fixture = await createFieldItem({ programme });
    const fetched = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_list_item", arguments: { item_id: fixture.item_id },
    }));
    expect(fetched).toMatchObject({
      ledger_id: fixture.ledger_id,
      item: {
        item_id: fixture.item_id, kind: "task", content: "inspect", data: { programme },
        status: "pending", done: false, child_list_id: null, child_counts: null,
      },
    });
    const field = expectStructuredSuccess(await rpc("tools/call", {
      name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: ["data", "programme"] },
    }));
    expect(field).toMatchObject({
      item_id: fixture.item_id, ledger_id: fixture.ledger_id, value_type: "string",
      value: programme.slice(0, 4000), length: 5000, offset: 0, next_offset: 4000,
      hash: createHash("sha256").update(JSON.stringify(programme)).digest("hex"),
    });
    const tools = (await rpc("tools/list", {})).result.tools;
    for (const name of ["get_list_item", "read_list_item_field"]) {
      const tool = tools.find((candidate: { name: string }) => candidate.name === name);
      expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
      expect(tool.inputSchema.required).toEqual(name === "get_list_item" ? ["item_id"] : ["item_id", "field_path"]);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.outputSchema.additionalProperties).toBe(false);
    }
    const itemSchema = tools.find((candidate: { name: string }) => candidate.name === "get_list_item").outputSchema.properties.item;
    expect(itemSchema.required).not.toContain("data");
    expect(expectStructuredError(await rpc("tools/call", {
      name: "get_list_item", arguments: { item_id: "I-missing" },
    }))).toMatchObject({ code: "ITEM_NOT_FOUND", field: "item_id" });
  });

  it("reassembles bounded nested text chunks without splitting surrogate pairs", async () => {
    const programme = "A\uD834\uDD1EB\"\\\nC";
    const fixture = await createFieldItem({ programme });
    const hash = createHash("sha256").update(JSON.stringify(programme)).digest("hex");
    const chunks: string[] = [];
    let offset = 0;
    for (;;) {
      const chunk = expectStructuredSuccess(await rpc("tools/call", {
        name: "read_list_item_field",
        arguments: { item_id: fixture.item_id, field_path: ["data", "programme"], offset, max_chars: 2, expected_hash: hash.toUpperCase() },
      }));
      expect(chunk).toMatchObject({ value_type: "string", length: programme.length, hash, offset });
      expect(chunk.value.length).toBeLessThanOrEqual(2);
      expect(chunk.value.length).toBeGreaterThan(0);
      chunks.push(chunk.value);
      expect(chunks.length).toBeLessThanOrEqual(programme.length);
      if (chunk.next_offset === null) break;
      expect(chunk.next_offset).toBe(offset + chunk.value.length);
      offset = chunk.next_offset;
    }
    expect(chunks).toEqual(["A", "\uD834\uDD1E", "B\"", "\\\n", "C"]);
    expect(chunks.join("")).toBe(programme);
    const eof = expectStructuredSuccess(await rpc("tools/call", {
      name: "read_list_item_field",
      arguments: { item_id: fixture.item_id, field_path: ["data", "programme"], offset: programme.length, max_chars: 2, expected_hash: hash },
    }));
    expect(eof).toMatchObject({ value: "", offset: programme.length, length: programme.length, next_offset: null, hash });
    expect(expectStructuredError(await rpc("tools/call", {
      name: "read_list_item_field",
      arguments: { item_id: fixture.item_id, field_path: ["data", "programme"], offset: 2, max_chars: 2 },
    }))).toMatchObject({ code: "INVALID_OFFSET", field: "offset" });
    expectTextError(await rpc("tools/call", {
      name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: ["data"], max_chars: 1 },
    }));
  });

  it("distinguishes null and missing fields and reads JSON values and empty keys", async () => {
    const fixture = await createFieldItem({ absentValue: null, "": false, rows: [{ count: 0 }], object: { count: 1 } });
    for (const [fieldPath, value, valueType] of [
      [["data", "absentValue"], null, "null"],
      [["data", ""], false, "boolean"],
      [["data", "rows", "0", "count"], 0, "number"],
      [["data", "rows"], [{ count: 0 }], "array"],
      [["data", "object"], { count: 1 }, "object"],
    ] as const) {
      const field = expectStructuredSuccess(await rpc("tools/call", {
        name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: fieldPath },
      }));
      const text = JSON.stringify(value);
      expect(field).toMatchObject({
        value_type: valueType, value: text, length: text.length, offset: 0, next_offset: null,
        hash: createHash("sha256").update(text).digest("hex"),
      });
    }
    for (const fieldPath of [["data", "missing"], ["data", "toString"], ["data", "absentValue", "child"]]) {
      expect(expectStructuredError(await rpc("tools/call", {
        name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: fieldPath },
      }))).toMatchObject({ code: "FIELD_NOT_FOUND", field: "field_path" });
    }
    expectTextError(await rpc("tools/call", {
      name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: [] },
    }));
  });

  it("rejects a stale continuation hash after the selected field changes", async () => {
    const fixture = await createFieldItem({ programme: "unchanged" }, "agent-before");
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: ["assigned_to"], max_chars: 2 },
    }));
    expect(first).toMatchObject({ value: "ag", next_offset: 2 });
    expectStructuredSuccess(await rpc("tools/call", {
      name: "assign_list_items", arguments: { item_ids: [fixture.item_id], assigned_to: "agent-after", actor_id: "coordinator" },
    }));
    expect(expectStructuredError(await rpc("tools/call", {
      name: "read_list_item_field",
      arguments: { item_id: fixture.item_id, field_path: ["assigned_to"], offset: first.next_offset, max_chars: 2, expected_hash: first.hash },
    }))).toMatchObject({ code: "FIELD_CHANGED", field: "expected_hash", retry: "after_refresh" });
    const current = expectStructuredSuccess(await rpc("tools/call", {
      name: "read_list_item_field", arguments: { item_id: fixture.item_id, field_path: ["assigned_to"] },
    }));
    expect(current).toMatchObject({
      value: "agent-after", next_offset: null,
      hash: createHash("sha256").update(JSON.stringify("agent-after")).digest("hex"),
    });
    expect(current.hash).not.toBe(first.hash);
  });

  it("omits only data across direct and hierarchical reads while preserving defaults and history", async () => {
    const ledger = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: project, name: "omitted payloads" },
    }));
    const list = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_list", arguments: { ledger_id: ledger.ledger_id, name: "root", actor_id: "finder", data: { root: "kept" } },
    }));
    const nested = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_list_item",
      arguments: { list_id: list.list_id, kind: "list", content: "nested", actor_id: "finder", data: { item: "kept" }, child_list_data: { child: "kept" } },
    }));
    const leaf = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_list_item",
      arguments: { list_id: nested.child_list_id, content: "inspect leaf", actor_id: "finder", data: { programme: "kept" } },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "mark_list_items_done", arguments: { item_ids: [leaf.item_id], actor_id: "verifier", resolution: { result: "kept" } },
    }));
    const historyBefore = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_work_history", arguments: { ledger_id: ledger.ledger_id, item_id: leaf.item_id },
    }));
    const direct = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_list_item", arguments: { item_id: leaf.item_id, include_data: false },
    }));
    expect(direct.item).not.toHaveProperty("data");
    expect(direct.item).toMatchObject({ content: "inspect leaf", resolution: { result: "kept" }, done: true });
    const directNested = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_list_item", arguments: { item_id: nested.item_id, include_data: false },
    }));
    expect(directNested.item).not.toHaveProperty("data");
    expect(directNested.item).toMatchObject({ kind: "list", done: null, child_counts: { total: 1, done: 1, remaining: 0 } });
    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_items", arguments: { list_id: nested.child_list_id, include_data: false },
    }));
    expect(listed.list).not.toHaveProperty("data");
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).not.toHaveProperty("data");
    expect(listed.items[0].resolution).toEqual({ result: "kept" });
    const lists = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_lists", arguments: { ledger_id: ledger.ledger_id, include_data: false },
    }));
    expect(lists.lists).toHaveLength(2);
    for (const record of lists.lists) expect(record).not.toHaveProperty("data");
    const tree = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_list_tree", arguments: { ledger_id: ledger.ledger_id, include_data: false },
    }));
    expect(tree.entries).toHaveLength(4);
    for (const entry of tree.entries) expect(entry.entry_kind === "list" ? entry.list : entry.item).not.toHaveProperty("data");
    const fullDirect = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_list_item", arguments: { item_id: leaf.item_id },
    }));
    expect(fullDirect.item.data).toEqual({ programme: "kept" });
    const fullList = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_items", arguments: { list_id: nested.child_list_id },
    }));
    expect(fullList.list.data).toEqual({ child: "kept" });
    expect(fullList.items[0].data).toEqual({ programme: "kept" });
    const fullLists = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_lists", arguments: { ledger_id: ledger.ledger_id },
    }));
    expect(fullLists.lists).toHaveLength(2);
    expect(fullLists.lists.map((record: { data: unknown }) => record.data)).toEqual(expect.arrayContaining([
      { root: "kept" }, { child: "kept" },
    ]));
    const fullTree = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_list_tree", arguments: { ledger_id: ledger.ledger_id },
    }));
    expect(fullTree.entries.map((entry: { entry_kind: string; list?: { data: unknown }; item?: { data: unknown } }) =>
      entry.entry_kind === "list" ? entry.list?.data : entry.item?.data)).toEqual([
      { root: "kept" }, { item: "kept" }, { child: "kept" }, { programme: "kept" },
    ]);
    const historyAfter = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_work_history", arguments: { ledger_id: ledger.ledger_id, item_id: leaf.item_id },
    }));
    expect(historyAfter).toEqual(historyBefore);
    expect(historyAfter.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event_type: "created", new_value: expect.objectContaining({ data: { programme: "kept" } }) }),
      expect.objectContaining({ event_type: "completed", old_value: expect.objectContaining({ data: { programme: "kept" } }), new_value: expect.objectContaining({ data: { programme: "kept" } }) }),
    ]));
  });
});

describe("cross-ledger reporting and evidence", () => {
  async function createReportingLedger(name: string, repoPath = project) {
    return expectStructuredSuccess(await rpc("tools/call", {
      name: "create_ledger", arguments: { project_key: "test_project", repo_path: repoPath, name },
    }));
  }

  async function fileBug(ledgerId: string, changes: Record<string, unknown> = {}) {
    return expectStructuredSuccess(await rpc("tools/call", {
      name: "report_bug", arguments: { ...baseReport(ledgerId), ...changes },
    }));
  }

  async function confirmBug(ledgerId: string, bugId: string, revision = 1) {
    return expectStructuredSuccess(await rpc("tools/call", {
      name: "verify_bug",
      arguments: {
        ledger_id: ledgerId, bug_id: bugId, expected_revision: revision, actor_id: "verifier",
        verdict: "confirmed", rationale: "reproduced", counter_evidence: "checked alternatives",
      },
    }));
  }

  it("advertises the selected-ledger, evidence, and advisory coordination tools", async () => {
    const tools = (await rpc("tools/list", {})).result.tools;
    const readonly = ["list_attachments", "read_attachment", "list_bug_changes", "summarize_ledgers", "search_bugs", "find_cross_ledger_duplicates"];
    for (const name of readonly) {
      const tool = tools.find((candidate: { name: string }) => candidate.name === name);
      expect(tool.annotations, name).toEqual({ readOnlyHint: true, openWorldHint: false });
      expect(tool.inputSchema.additionalProperties, name).toBe(false);
      expect(tool.outputSchema.additionalProperties, name).toBe(false);
    }
    const summary = tools.find((tool: { name: string }) => tool.name === "summarize_ledgers");
    expect(summary.description).toContain("actionable_open");
    expect(summary.outputSchema.properties.counts.required).toContain("actionable_open");
    expect(summary.outputSchema.properties.counts.properties.actionable_open.description).toContain("neither refuted nor duplicates");
    expect(tools.find((tool: { name: string }) => tool.name === "add_attachment").annotations)
      .toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tools.find((tool: { name: string }) => tool.name === "set_bug_work").annotations)
      .toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    for (const name of [
      "update_project", "unlink_project_ledger", "unlink_child_project", "append_bug_locations", "assign_files",
      "take_queue_item", "finish_queue_item", "release_queue_item", "park_queue_item", "resume_queue_item",
      "move_list_item", "mark_list_items_done", "reopen_list_items", "assign_list_items", "assign_lists",
      "move_bug", "move_item_across_ledgers", "remove_bug_reference", "set_item_tags", "edit_task", "triage_mcp_feedback",
    ]) {
      expect(tools.find((tool: { name: string }) => tool.name === name).annotations, name)
        .toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    }
    expectTextError(await rpc("tools/call", { name: "summarize_ledgers", arguments: { ledger_ids: [] } }));
    expectTextError(await rpc("tools/call", { name: "summarize_ledgers", arguments: { since: "2026-01-01T00:00:00" } }));
  });

  it("stores a roughly 70 KB attachment and reconstructs bounded raw-text chunks", async () => {
    const ledger = await createReportingLedger("large evidence");
    const bug = await fileBug(ledger.ledger_id);
    const content = "x".repeat(39_999) + "\uD834\uDD1E" + "y".repeat(30_000);
    const hash = createHash("sha256").update(content, "utf8").digest("hex");
    const attachment = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_attachment",
      arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, name: "recipe.txt", content, actor_id: "finder" },
    }));
    expect(attachment).toMatchObject({
      ledger_id: ledger.ledger_id, subject_kind: "bug", subject_id: bug.bug_id, name: "recipe.txt",
      char_length: content.length, byte_length: Buffer.byteLength(content, "utf8"), hash, created_by: "finder",
    });
    expect(attachment).not.toHaveProperty("content");
    expect(attachment.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_attachments", arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id },
    }));
    expect(listed).toMatchObject({ total: 1, returned: 1, next_cursor: null });
    expect(listed.attachments).toEqual([attachment]);
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "list_attachments", arguments: { ledger_id: ledger.ledger_id },
    })).total).toBe(0);
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "read_attachment", arguments: { attachment_id: attachment.attachment_id, max_chars: 40_000, expected_hash: hash.toUpperCase() },
    }));
    expect(first).toMatchObject({ hash, offset: 0, next_offset: 39_999, char_length: content.length });
    expect(first.value).toBe("x".repeat(39_999));
    const second = expectStructuredSuccess(await rpc("tools/call", {
      name: "read_attachment",
      arguments: { attachment_id: attachment.attachment_id, offset: first.next_offset, max_chars: 40_000, expected_hash: hash },
    }));
    expect(second).toMatchObject({ hash, offset: 39_999, next_offset: null });
    expect(second.value.length).toBeLessThanOrEqual(40_000);
    expect(first.value + second.value).toBe(content);
    expect(expectStructuredError(await rpc("tools/call", {
      name: "read_attachment", arguments: { attachment_id: attachment.attachment_id, offset: 40_000 },
    }))).toMatchObject({ code: "INVALID_OFFSET", field: "offset" });
    expect(expectStructuredError(await rpc("tools/call", {
      name: "read_attachment", arguments: { attachment_id: attachment.attachment_id, expected_hash: "0".repeat(64) },
    }))).toMatchObject({ code: "FIELD_CHANGED", field: "expected_hash" });
  });

  it("keeps item evidence discoverable after the item is removed", async () => {
    const ledger = await createReportingLedger("retained evidence");
    const list = expectStructuredSuccess(await rpc("tools/call", {
      name: "create_list", arguments: { ledger_id: ledger.ledger_id, name: "work", actor_id: "finder" },
    }));
    const item = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_list_item", arguments: { list_id: list.list_id, content: "inspect", actor_id: "finder" },
    }));
    const attachment = expectStructuredSuccess(await rpc("tools/call", {
      name: "add_attachment",
      arguments: { ledger_id: ledger.ledger_id, item_id: item.item_id, name: "observations", content: "retained", actor_id: "finder" },
    }));
    expectStructuredSuccess(await rpc("tools/call", {
      name: "remove_list_item", arguments: { item_id: item.item_id, actor_id: "finder" },
    }));
    expect(expectStructuredError(await rpc("tools/call", {
      name: "get_list_item", arguments: { item_id: item.item_id },
    }))).toMatchObject({ code: "ITEM_NOT_FOUND" });
    const listed = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_attachments", arguments: { ledger_id: ledger.ledger_id, item_id: item.item_id },
    }));
    expect(listed.attachments).toEqual([attachment]);
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "read_attachment", arguments: { attachment_id: attachment.attachment_id },
    })).value).toBe("retained");
  });

  it("sets, preserves, and clears bug work fields with revision checks", async () => {
    const ledger = await createReportingLedger("coordination");
    const bug = await fileBug(ledger.ledger_id);
    const args = {
      ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: 1, actor_id: "coordinator",
      assigned_to: "fixer", work_state: "blocked", blocking_reason: "waiting for review",
    };
    const changed = expectStructuredSuccess(await rpc("tools/call", { name: "set_bug_work", arguments: args }));
    expect(changed).toMatchObject({ bug_id: bug.bug_id, revision: 2 });
    expect(changed.changed).toEqual(["assigned_to", "work_state", "blocking_reason"]);
    const record = expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: ledger.ledger_id, bug_ids: [bug.bug_id] },
    })).bugs[0];
    expect(record).toMatchObject({
      assigned_to: "fixer", work_state: "blocked", blocking_reason: "waiting for review", verdict: "pending", resolution: "open",
    });
    const noop = expectStructuredSuccess(await rpc("tools/call", {
      name: "set_bug_work", arguments: { ...args, expected_revision: changed.revision },
    }));
    expect(noop).toEqual({ bug_id: bug.bug_id, revision: 2, changed: [] });
    const found = expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], assigned_to: "fixer", work_state: "blocked", has_blocker: true },
    }));
    expect(found.bugs).toHaveLength(1);
    expect(found.bugs[0]).toMatchObject({ ledger_id: ledger.ledger_id, bug_id: bug.bug_id, assigned_to: "fixer" });
    const cleared = expectStructuredSuccess(await rpc("tools/call", {
      name: "set_bug_work",
      arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: 2, actor_id: "coordinator", assigned_to: null, work_state: null, blocking_reason: null },
    }));
    expect(cleared).toMatchObject({ revision: 3, changed: ["assigned_to", "work_state", "blocking_reason"] });
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "get_bugs", arguments: { ledger_id: ledger.ledger_id, bug_ids: [bug.bug_id] },
    })).bugs[0]).toMatchObject({ assigned_to: null, work_state: null, blocking_reason: null });
    expect(expectStructuredError(await rpc("tools/call", {
      name: "set_bug_work", arguments: { ...args, expected_revision: 2 },
    }))).toMatchObject({ code: "REVISION_CONFLICT", field: "expected_revision" });
  });

  it("monitors selected bug transitions and excludes metadata-only closure updates", async () => {
    const ledger = await createReportingLedger("monitored");
    const other = await createReportingLedger("other");
    const before = expectStructuredSuccess(await rpc("tools/call", {
      name: "summarize_ledgers", arguments: { ledger_ids: [ledger.ledger_id] },
    }));
    expect(before).toMatchObject({ ledger_count: 1, counts: { total: 0, open: 0, actionable_open: 0, closed: 0 }, interval: null });
    const bug = await fileBug(ledger.ledger_id);
    await fileBug(other.ledger_id);
    const verified = await confirmBug(ledger.ledger_id, bug.bug_id);
    const resolved = expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug",
      arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: verified.revision, actor_id: "fixer", resolution: "fixed" },
    }));
    const since = "2000-01-01T00:00:00Z";
    const closed = expectStructuredSuccess(await rpc("tools/call", {
      name: "summarize_ledgers", arguments: { ledger_ids: [ledger.ledger_id], since },
    }));
    expect(closed).toMatchObject({
      ledger_count: 1, counts: { total: 1, open: 0, actionable_open: 0, closed: 1, fixed: 1 },
      interval: { filed: 1, closure_events: 1, reopening_events: 0 },
    });
    const metadata = expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug",
      arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: resolved.revision, actor_id: "fixer", resolution: "fixed", commit_hash: "metadata-only" },
    }));
    const unchanged = expectStructuredSuccess(await rpc("tools/call", {
      name: "summarize_ledgers", arguments: { ledger_ids: [ledger.ledger_id], since },
    }));
    expect(unchanged.interval.closure_events).toBe(closed.interval.closure_events);
    expectStructuredSuccess(await rpc("tools/call", {
      name: "reopen_bug",
      arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: metadata.revision, actor_id: "fixer", reason: "failure remains" },
    }));
    const first = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bug_changes", arguments: { ledger_ids: [ledger.ledger_id], cursor: before.change_cursor, limit: 2 },
    }));
    expect(first).toMatchObject({ returned: 2, has_more: true });
    expect(first.changes.map((event: { event_type: string }) => event.event_type)).toEqual(["filed", "resolved"]);
    const second = expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bug_changes", arguments: { ledger_ids: [ledger.ledger_id], cursor: first.next_cursor, limit: 2 },
    }));
    expect(second).toMatchObject({ returned: 1, has_more: false });
    expect(second.changes[0]).toMatchObject({ ledger_id: ledger.ledger_id, bug_id: bug.bug_id, event_type: "reopened", old_resolution: "fixed", new_resolution: "open" });
    const events = [...first.changes, ...second.changes];
    expect(events.every((event: { ledger_id: string }) => event.ledger_id === ledger.ledger_id)).toBe(true);
    expect(events.map((event: { event_id: string }) => event.event_id)).toEqual(
      events.map((event: { event_id: string }) => event.event_id).sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1),
    );
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "list_bug_changes", arguments: { ledger_ids: [ledger.ledger_id], cursor: second.next_cursor },
    }))).toMatchObject({ changes: [], returned: 0, has_more: false, next_cursor: expect.any(String) });
    const reopened = expectStructuredSuccess(await rpc("tools/call", {
      name: "summarize_ledgers", arguments: { ledger_ids: [ledger.ledger_id], since },
    }));
    expect(reopened).toMatchObject({ counts: { total: 1, open: 1, actionable_open: 1, closed: 0 }, interval: { filed: 1, closure_events: 1, reopening_events: 1 } });
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], resolved_since: since },
    })).total).toBe(0);
  });

  it("searches selected ledgers, notes, and directory boundaries with full file paths", async () => {
    mkdirSync(join(project, "src"));
    mkdirSync(join(project, "src2"));
    writeFileSync(join(project, "src", "related.ts"), "related line\n");
    writeFileSync(join(project, "src2", "other.ts"), "other line\n");
    const ledger = await createReportingLedger("selected search");
    const other = await createReportingLedger("unselected search");
    const bug = await fileBug(ledger.ledger_id, { tags: ["API"], additional_locations: [{ path: "src/related.ts", start_line: 1 }] });
    const outside = await fileBug(ledger.ledger_id, { tags: ["API"], location: { path: "src2/other.ts", start_line: 1 } });
    const unselected = await fileBug(other.ledger_id, { tags: ["API"], location: { path: "src/related.ts", start_line: 1 } });
    for (const [ledgerId, bugId] of [[ledger.ledger_id, bug.bug_id], [ledger.ledger_id, outside.bug_id], [other.ledger_id, unselected.bug_id]]) {
      expectStructuredSuccess(await rpc("tools/call", {
        name: "append_bug_note", arguments: { ledger_id: ledgerId, bug_id: bugId, actor_id: "reviewer", text: "latent recipe failure" },
      }));
    }
    const directory = join(ledger.repo_path, "src");
    const found = expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], query: "latent recipe", tags: ["api"], dir: pathToFileURL(directory).href },
    }));
    expect(found).toMatchObject({ total: 1, returned: 1, next_cursor: null });
    expect(found.bugs[0]).toMatchObject({ ledger_id: ledger.ledger_id, bug_id: bug.bug_id, reporter_model: "test-model-1.0", tags: ["api"] });
    expect(found.bugs[0].locations).toContainEqual({
      path: "src/related.ts", absolute_path: join(directory, "related.ts"), start_line: 1, end_line: 1, primary: false,
    });
    const exactFile = expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], file: join(directory, "related.ts") },
    }));
    expect(exactFile.bugs.map((record: { bug_id: string }) => record.bug_id)).toEqual([bug.bug_id]);
    const verified = await confirmBug(ledger.ledger_id, bug.bug_id);
    const resolved = expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug", arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: verified.revision, actor_id: "fixer", resolution: "fixed" },
    }));
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], status: "closed", query: "latent recipe", dir: directory },
    })).bugs.map((record: { bug_id: string }) => record.bug_id)).toEqual([bug.bug_id]);
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], status: "open", dir: directory },
    })).total).toBe(0);
    expectStructuredSuccess(await rpc("tools/call", {
      name: "reopen_bug", arguments: { ledger_id: ledger.ledger_id, bug_id: bug.bug_id, expected_revision: resolved.revision, actor_id: "fixer", reason: "more evidence" },
    }));
    expect(expectStructuredSuccess(await rpc("tools/call", {
      name: "search_bugs", arguments: { ledger_ids: [ledger.ledger_id], status: "closed", dir: directory },
    })).total).toBe(0);
  });

  it("keeps cross-ledger duplicate identities distinct and includes resolved bugs by default", async () => {
    const firstLedger = await createReportingLedger("first duplicate scan");
    const secondLedger = await createReportingLedger("second duplicate scan");
    const otherProject = join(work, "other-project");
    mkdirSync(otherProject);
    writeFileSync(join(otherProject, "app.ts"), "unrelated repository\n");
    const unrelatedLedger = await createReportingLedger("unrelated repository", otherProject);
    const first = await fileBug(firstLedger.ledger_id, { title: "duplicate failure" });
    const extra = await fileBug(firstLedger.ledger_id, { title: "independent unrelated condition" });
    const second = await fileBug(secondLedger.ledger_id, { title: "duplicate failure" });
    await fileBug(unrelatedLedger.ledger_id, { title: "other repository condition" });
    expect(first.bug_id).not.toBe(second.bug_id);
    const verified = await confirmBug(firstLedger.ledger_id, first.bug_id);
    expectStructuredSuccess(await rpc("tools/call", {
      name: "resolve_bug", arguments: { ledger_id: firstLedger.ledger_id, bug_id: first.bug_id, expected_revision: verified.revision, actor_id: "fixer", resolution: "fixed" },
    }));
    const ledgerIds = [firstLedger.ledger_id, secondLedger.ledger_id, unrelatedLedger.ledger_id];
    const byLocation = expectStructuredSuccess(await rpc("tools/call", {
      name: "find_cross_ledger_duplicates", arguments: { ledger_ids: ledgerIds, limit: 1 },
    }));
    expect(byLocation).toMatchObject({ total: 2, returned: 1, truncated: true });
    expect(byLocation.pairs[0].left.ledger_id).not.toBe(byLocation.pairs[0].right.ledger_id);
    expect(byLocation.pairs[0].files).toContain(join(firstLedger.repo_path, "app.ts"));
    const byTitle = expectStructuredSuccess(await rpc("tools/call", {
      name: "find_cross_ledger_duplicates", arguments: { ledger_ids: ledgerIds, mode: "title", min_similarity: 1 },
    }));
    expect(byTitle).toMatchObject({ total: 1, returned: 1, truncated: false });
    expect([byTitle.pairs[0].left, byTitle.pairs[0].right]).toEqual(expect.arrayContaining([
      expect.objectContaining({ ledger_id: firstLedger.ledger_id, bug_id: first.bug_id, resolution: "fixed" }),
      expect.objectContaining({ ledger_id: secondLedger.ledger_id, bug_id: second.bug_id, resolution: "open" }),
    ]));
    const openOnly = expectStructuredSuccess(await rpc("tools/call", {
      name: "find_cross_ledger_duplicates", arguments: { ledger_ids: ledgerIds, include_resolved: false },
    }));
    expect(openOnly).toMatchObject({ total: 1, returned: 1 });
    expect([openOnly.pairs[0].left, openOnly.pairs[0].right]).toEqual(expect.arrayContaining([
      expect.objectContaining({ ledger_id: firstLedger.ledger_id, bug_id: extra.bug_id }),
      expect.objectContaining({ ledger_id: secondLedger.ledger_id, bug_id: second.bug_id }),
    ]));
  });
});
