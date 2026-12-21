import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { openDb, SCHEMA_VERSION } from "../src/db.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string;
let client: Client | undefined;
beforeEach(() => { work = mkdtempSync(join(tmpdir(), "ledger-mcp-diagnostics-")); });
afterEach(async () => {
  await client?.close();
  client = undefined;
  rmSync(work, { recursive: true, force: true });
});

function environment(): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    HOME: work, LEDGER_DB: join(work, "ledger.db"),
  };
}

async function connect(nodeOptions: string[] = []): Promise<Client> {
  client = new Client({ name: "diagnostics-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [...nodeOptions, resolve("dist/index.js")], env: environment(), stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  return client;
}

function records(): Record<string, unknown>[] {
  const directory = join(work, ".ledger", "logs");
  return readdirSync(directory).filter((file) => file.endsWith(".jsonl"))
    .flatMap((file) => readFileSync(join(directory, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
}

describe("server diagnostics in an isolated home", () => {
  it("marks truncated actor IDs without labeling an exact-limit actor as truncated", async () => {
    const c = await connect();
    const created = await c.callTool({ name: "create_ledger", arguments: {
      project_key: "diagnostics", repo_path: work, name: "actor truncation",
    } });
    const ledgerId = (created.structuredContent as { ledger_id: string }).ledger_id;
    const prefix = "a".repeat(256);
    for (const actor_id of [prefix, `${prefix}X`, `${prefix}Y`]) {
      const result = await c.callTool({ name: "report_bug", arguments: {
        ledger_id: ledgerId, actor_id, model: "test/model/1", title: "fixture", location: { path: "missing.js", start_line: 1 },
        code_path: "fixture", invariant: "fixture", failure: "fixture", evidence: "PRIVATE_EVIDENCE",
        reproduction: { steps: ["fixture"], observed: "fixture", expected: "fixture" }, smallest_safe_fix: "fixture",
        severity: "low", confidence: "high", categories: ["logic_bug"],
      } });
      expect(result.isError).toBe(true);
    }
    const incidents = records().filter(record => record.tool === "report_bug");
    expect(incidents).toHaveLength(3);
    expect(incidents[0]).toMatchObject({ actor_id: prefix, error: { code: "LOCATION_FILE_MISSING" } });
    expect(incidents[0]).not.toHaveProperty("truncated");
    for (const incident of incidents.slice(1)) {
      expect(incident).toMatchObject({ actor_id: `${prefix}[truncated]`, truncated: true, error: { code: "LOCATION_FILE_MISSING" } });
      expect(JSON.stringify(incident)).not.toContain("PRIVATE_EVIDENCE");
    }
  });
  it("retains a rejected location through the real SDK and leaves the report unfiled", async () => {
    const c = await connect();
    await c.listTools();
    const created = await c.callTool({ name: "create_ledger", arguments: {
      project_key: "diagnostics", repo_path: work, name: "reproduction",
    } });
    const ledgerId = (created.structuredContent as { ledger_id: string }).ledger_id;
    writeFileSync(join(work, "sample.js"), "first\nsecond\n");
    const report = {
      ledger_id: ledgerId, title: "private report title", actor_id: "test", model: "test/model/1",
      location: { path: "sample.js", start_line: 1, end_line: 3 },
      code_path: "private code path", invariant: "private invariant", failure: "private failure",
      reproduction: { steps: ["private reproduction"], observed: "private observed", expected: "private expected" },
      evidence: "DO_NOT_LOG_EVIDENCE", smallest_safe_fix: "private fix",
      severity: "low", confidence: "high", categories: ["logic_bug"],
    };
    const rejected = await c.callTool({ name: "report_bug", arguments: report });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toBeUndefined();
    expect(rejected.content).toHaveLength(1);
    if (!Array.isArray(rejected.content)) throw new Error("Expected text content");
    const text = rejected.content[0];
    expect(text.type).toBe("text");
    if (text.type !== "text") throw new Error("Expected a JSON text error");
    expect(JSON.parse(text.text)).toMatchObject({
      code: "LOCATION_RANGE_INVALID", field: "location", current_line_count: 2, retry: "after_refresh",
    });
    expect(records().find((record) => record.tool === "report_bug")).toMatchObject({
      event: "tool_error", ledger_id: ledgerId, actor_id: "test",
      error: { code: "LOCATION_RANGE_INVALID", field: "location", current_line_count: 2, retry: "after_refresh" },
    });
    const serialized = JSON.stringify(records());
    expect(serialized).not.toContain("DO_NOT_LOG_EVIDENCE");
    expect(serialized).not.toContain("private report title");
    const bugs = await c.callTool({ name: "list_bugs", arguments: { ledger_id: ledgerId } });
    expect(bugs.structuredContent).toMatchObject({ total: 0 });
    await c.callTool({ name: "report_bug", arguments: { ...report, location: { path: "sample.js", start_line: 1, end_line: 2 } } });
    const saved = await c.callTool({ name: "list_bugs", arguments: { ledger_id: ledgerId } });
    expect(saved.structuredContent).toMatchObject({ total: 1 });
    expect(records().filter((record) => record.tool === "report_bug")).toHaveLength(1);
  });

  it("retains the actual bad work-event identity in errors and logs without exposing raw JSON", async () => {
    const c = await connect();
    await c.listTools();
    const create = await c.callTool({ name: "create_ledger", arguments: {
      project_key: "diagnostics", repo_path: work, name: "bad event identity",
    } });
    const ledgerId = (create.structuredContent as { ledger_id: string }).ledger_id;
    const list = await c.callTool({ name: "create_list", arguments: { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" } });
    const listId = (list.structuredContent as { list_id: string }).list_id;
    const item = await c.callTool({ name: "add_list_item", arguments: { list_id: listId, content: "fixture item", actor_id: "fixture" } });
    const itemId = (item.structuredContent as { item_id: string }).item_id;
    const fixture = new Database(join(work, "ledger.db"), { fileMustExist: true });
    try {
      const event = fixture.prepare("SELECT id,old_value_json,new_value_json FROM work_events WHERE subject_kind='item' AND subject_id=? ORDER BY id DESC LIMIT 1")
        .get(itemId) as { id: number; old_value_json: string | null; new_value_json: string | null };
      const broken = '{"PRIVATE_EVENT_JSON":';
      for (const field of ["old_value", "new_value"] as const) {
        fixture.prepare("UPDATE work_events SET old_value_json=?,new_value_json=? WHERE id=?")
          .run(field === "old_value" ? broken : event.old_value_json, field === "new_value" ? broken : event.new_value_json, event.id);
        const before = fixture.prepare("SELECT * FROM work_events WHERE id=?").get(event.id);
        const version = fixture.pragma("data_version", { simple: true });
        const result = await c.callTool({ name: "list_work_history", arguments: { ledger_id: ledgerId } });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(result.content).toHaveLength(1);
        if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          code: "INVALID_JSON", field, ledger_id: ledgerId, list_id: listId, item_id: itemId, event_id: String(event.id),
        });
        expect(result.content[0].text).not.toContain("PRIVATE_EVENT_JSON");
        const logged = records().filter(record => record.tool === "list_work_history").at(-1);
        expect(logged).toMatchObject({
          event: "tool_error", ledger_id: ledgerId,
          error: { code: "INVALID_JSON", field, ledger_id: ledgerId, list_id: listId, item_id: itemId, event_id: String(event.id) },
        });
        expect(JSON.stringify(records())).not.toContain("PRIVATE_EVENT_JSON");
        expect(fixture.prepare("SELECT * FROM work_events WHERE id=?").get(event.id)).toEqual(before);
        expect(fixture.pragma("data_version", { simple: true })).toBe(version);
      }
    } finally { fixture.close(); }
  });

  it("logs SDK input validation that runs before the callback", async () => {
    const c = await connect();
    const result = await c.callTool({ name: "ledger_summary", arguments: {} });
    expect(result.isError).toBe(true);
    expect(records()).toEqual(expect.arrayContaining([expect.objectContaining({
      event: "tool_error", tool: "ledger_summary", client_name: "diagnostics-test", client_version: "1",
      elapsed_ms: expect.any(Number),
      error: { message: expect.stringMatching(/Input validation error[\s\S]*expected string, received undefined at ledger_id/),
        code: "MCP_INPUT_VALIDATION", validation_stage: "input",
        validation_issues: [{ path: ["ledger_id"], code: "sdk_validation" }] },
    })]));
  });

  it("identifies invalid attachment budgets without recording content or unknown argument values", async () => {
    const c = await connect();
    const result = await c.callTool({ name: "read_attachment", arguments: {
      attachment_id: "A-fixture", max_chars: 1, evidence: "DO_NOT_LOG_PRIVATE_ATTACHMENT_CONTENT",
    } });
    expect(result.isError).toBe(true);
    const logged = records();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ event: "tool_error", tool: "read_attachment", attachment_id: "A-fixture",
      client_name: "diagnostics-test", error: { code: "MCP_INPUT_VALIDATION", validation_stage: "input",
        message: expect.stringMatching(/Too small: expected number to be >=\d+ at max_chars/) } });
    expect(JSON.stringify(logged)).not.toContain("DO_NOT_LOG_PRIVATE_ATTACHMENT_CONTENT");
    expect((logged[0].elapsed_ms as number)).toBeGreaterThanOrEqual(0);
  });

  it("retains an unexpected handler's stack in one attributed log without changing the public error", async () => {
    const preload = join(work, "inject-lookup-failure.mjs");
    writeFileSync(preload, `import Database from ${JSON.stringify(pathToFileURL(resolve("node_modules/better-sqlite3/lib/index.js")).href)};
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function injectedLedgerLookupFailure(sql, ...args) {
  if (sql === "SELECT * FROM ledgers WHERE id = ?") throw new Error("injected lookup failure");
  return prepare.call(this, sql, ...args);
};\n`);
    const c = await connect(["--import", pathToFileURL(preload).href]);
    const result = await c.callTool({ name: "ledger_summary", arguments: { ledger_id: "L-fixture" } });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "injected lookup failure" }] });
    expect(JSON.stringify(result)).not.toContain("injectedLedgerLookupFailure");
    const logged = records();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ event: "tool_error", tool: "ledger_summary", ledger_id: "L-fixture",
      client_name: "diagnostics-test", client_version: "1", elapsed_ms: expect.any(Number),
      error: { name: "Error", message: "injected lookup failure", stack: expect.stringContaining("injectedLedgerLookupFailure") } });
    const fixture = new Database(join(work, "ledger.db"), { readonly: true });
    try { expect(fixture.prepare("SELECT COUNT(*) AS count FROM ledgers").get()).toEqual({ count: 0 }); }
    finally { fixture.close(); }
  });

  it.skipIf(process.getuid?.() === 0)("explains a refused write without directing a blind retry", async () => {
    const path = environment().LEDGER_DB;
    openDb(path).close();
    chmodSync(path, 0o400);
    const c = await connect();
    const result = await c.callTool({ name: "create_ledger", arguments: { project_key: "test", repo_path: work, name: "test" } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("-shm") }]);
    expect(records()).toContainEqual(expect.objectContaining({
      tool: "create_ledger", error: expect.objectContaining({ code: "SQLITE_READONLY", retry: "manual_decision" }),
    }));
  });

  it.skipIf(process.getuid?.() === 0)("explains a read-only database that cannot switch to WAL at startup", () => {
    const env = environment();
    const db = openDb(env.LEDGER_DB);
    db.pragma("journal_mode = DELETE");
    db.close();
    chmodSync(env.LEDGER_DB, 0o400);
    const before = readFileSync(env.LEDGER_DB);
    const result = spawnSync(process.execPath, [resolve("dist/index.js")], { env, encoding: "utf8", timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(/^Error: .*SQLITE_READONLY.*-wal.*-shm.*$/);
    expect(records()).toEqual([expect.objectContaining({
      event: "startup_refused", error: expect.objectContaining({ code: "SQLITE_READONLY" }),
    })]);
    expect(readFileSync(env.LEDGER_DB)).toEqual(before);
  });

  it("names the missing required database and recovery steps without creating another file", () => {
    const env = { ...environment(), LEDGER_REQUIRE_EXISTING_DB: "1" };
    const result = spawnSync(process.execPath, [resolve("dist/index.js")], { env, encoding: "utf8", timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(/^Error: Ledger database does not exist at .*ledger\.db.*doctor.*backups.*$/);
    expect(records()).toEqual([expect.objectContaining({
      event: "startup_refused", stage: "startup", error: expect.objectContaining({ code: "LEDGER_DATABASE_MISSING" }),
    })]);
    expect(readdirSync(work)).not.toContain("ledger.db");
  });

  it("puts actionable schema advice first on stderr and keeps a single diagnostic", () => {
    const env = environment();
    const db = openDb(env.LEDGER_DB);
    db.pragma("user_version = " + (SCHEMA_VERSION + 1));
    db.close();
    const before = readFileSync(env.LEDGER_DB);
    const result = spawnSync(process.execPath, [resolve("dist/index.js")], { env, encoding: "utf8", timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(/^Error: .*unsupported schema version .*newer schema\.$/);
    expect(records()).toEqual([expect.objectContaining({
      stage: "startup", error: expect.objectContaining({ code: "LEDGER_SCHEMA_MISMATCH" }),
    })]);
    expect(readFileSync(env.LEDGER_DB)).toEqual(before);
  });

  it("records a startup refusal without creating a database", () => {
    const result = spawnSync(process.execPath, [resolve("dist/index.js")], {
      env: { ...environment(), LEDGER_DB: "relative.db" }, encoding: "utf8", timeout: 10000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(records()).toEqual(expect.arrayContaining([expect.objectContaining({
      event: "uncaught_exception", stage: "startup", requested_db_path: "relative.db",
      error: expect.objectContaining({ message: expect.stringContaining("absolute") }),
    })]));
    expect(readdirSync(work)).not.toContain("ledger.db");
  });

  it("preserves a successful mutation when the log destination is unusable", async () => {
    mkdirSync(join(work, ".ledger"));
    writeFileSync(join(work, ".ledger", "logs"), "preserve this file");
    const c = await connect();
    const failed = await c.callTool({ name: "ledger_summary", arguments: {} });
    expect(failed.isError).toBe(true);
    const result = await c.callTool({ name: "create_ledger", arguments: {
      project_key: "diagnostics", repo_path: work, name: "logging failure",
    } });
    expect(result.isError).not.toBe(true);
    const found = await c.callTool({ name: "find_ledgers", arguments: {} });
    expect(found.structuredContent).toMatchObject({ total: 1 });
    expect(readFileSync(join(work, ".ledger", "logs"), "utf8")).toBe("preserve this file");
  });
});
