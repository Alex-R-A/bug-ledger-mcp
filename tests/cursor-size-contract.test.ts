import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug } from "../src/ops.js";
import { encodeBoundedCursor, MAX_CURSOR_CHARS } from "../src/cursors.js";
import { decodeCompactCursor, encodeCompactCursor } from "../src/compact-reads.js";

describe("bounded cursor encoding", () => {
  it("retains the frozen version-1 bytes", () => {
    expect(encodeBoundedCursor({ version: 1, scope: "native", after: ["1", "I-001"] }))
      .toBe("eyJ2ZXJzaW9uIjoxLCJzY29wZSI6Im5hdGl2ZSIsImFmdGVyIjpbIjEiLCJJLTAwMSJdfQ");
  });

  it("accepts exactly the encoded limit and rejects the next larger state", () => {
    const overhead = JSON.stringify({ scope: "" }).length;
    const length = MAX_CURSOR_CHARS * 3 / 4 - overhead;
    expect(encodeBoundedCursor({ scope: "x".repeat(length) }).length).toBe(MAX_CURSOR_CHARS);
    expect(() => encodeBoundedCursor({ scope: "x".repeat(length + 1) }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_TOO_LARGE", field: "cursor", retry: "manual_decision",
        extra: { max_cursor_chars: MAX_CURSOR_CHARS } }));
  });

  it("counts UTF-8 and JSON escapes in the encoded token, not source string length", () => {
    const state = { scope: "\u00e9\0\uD834\uDD1E".repeat(50) };
    const expected = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
    expect(encodeBoundedCursor(state, expected.length)).toBe(expected);
    expect(() => encodeBoundedCursor(state, expected.length - 1)).toThrowError(expect.objectContaining({ code: "CURSOR_TOO_LARGE" }));
  });

  it("retains the compact decoder's smaller limit", () => {
    const scope = "a".repeat(64), fingerprint = "b".repeat(64);
    const cursor = encodeCompactCursor("search_bugs_compact", scope, 12, fingerprint);
    expect(cursor.length).toBeLessThanOrEqual(512);
    expect(decodeCompactCursor(cursor, "search_bugs_compact", scope, 100, fingerprint)).toBe(12);
    expect(() => encodeCompactCursor("x".repeat(500), scope, 12, fingerprint))
      .toThrowError(expect.objectContaining({ code: "CURSOR_TOO_LARGE", extra: { max_cursor_chars: 512 } }));
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_CURSOR_CHARS + 1])("rejects the invalid internal limit %j", maximum => {
    expect(() => encodeBoundedCursor({}, maximum)).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR_LIMIT" }));
  });

  it.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 1n, undefined])("rejects unserializable continuation state %s", position => {
    const state = position === undefined ? undefined : { after: [position, "I-first"] };
    expect(() => encodeBoundedCursor(state)).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR_STATE", field: "cursor", retry: "manual_decision" }));
  });
});

let directory: string, database: string, db: Db, client: Client | undefined;
const at = "2026-10-28T00:00:00.000Z", ledger = "L-cursor-size", list = "L-cursor-items";
type Page = { total: number; returned: number; next_cursor: string | null; tasks: { item_id: string }[] };

function task(id: string, content: string) {
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at,tags)
    VALUES(?,?,'task',?,1000,'pending','fixture',?,'[]')`).run(id, list, content, at);
}
function rows() {
  return ["ledgers", "lists", "list_items", "work_events"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
async function connect() {
  client = new Client({ name: "cursor-size-contract", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: directory, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
}
async function search(args: Record<string, unknown>): Promise<Page> {
  const result = await client!.callTool({ name: "search_tasks", arguments: { ledger_ids: [ledger], ...args } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as Page;
}
async function failure(args: Record<string, unknown>, code: string) {
  const result = await client!.callTool({ name: "search_tasks", arguments: { ledger_ids: [ledger], ...args } });
  expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  expect(JSON.stringify(result.content)).toContain(code);
  return result;
}

describe("compiled MCP cursor bounds", () => {
  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-cursor-size-")));
    database = join(directory, "fixture.db"); mkdirSync(join(directory, "project")); db = openDb(database);
    db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'cursor_size',?,'fixture',?)")
      .run(ledger, join(directory, "project"), at);
    db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES(?,?,'items','fixture',?)").run(list, ledger, at);
  });
  afterEach(async () => {
    try { await client?.close(); }
    finally {
      client = undefined;
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("publishes separate cursor bounds without widening ordinary text", async () => {
    await connect();
    const tools = (await client!.listTools()).tools;
    const expectedBounds: Record<string, number> = {
      "list_bug_notes.cursor": 512,
      "find_ledgers.cursor": MAX_CURSOR_CHARS,
      "list_bugs.cursor": MAX_CURSOR_CHARS,
      "get_compact_bugs.cursor": 512,
      "hotspots.cursor": 512,
      "list_files.cursor": MAX_CURSOR_CHARS,
      "list_queues.cursor": MAX_CURSOR_CHARS,
      "find_queue_items.cursor": MAX_CURSOR_CHARS,
      "list_queue_items.cursor": MAX_CURSOR_CHARS,
      "list_items.cursor": MAX_CURSOR_CHARS,
      "list_lists.cursor": MAX_CURSOR_CHARS,
      "list_work_history.cursor": MAX_CURSOR_CHARS,
      "list_attachments.cursor": MAX_CURSOR_CHARS,
      "list_bug_changes.cursor": MAX_CURSOR_CHARS,
      "search_bugs.cursor": MAX_CURSOR_CHARS,
      "find_cross_ledger_duplicates.cursor": MAX_CURSOR_CHARS,
      "search_prior_work.cursor": 512,
      "search_attachments.cursor": 512,
      "list_bug_references.cursor": MAX_CURSOR_CHARS,
      "list_related_links.cursor": MAX_CURSOR_CHARS,
      "list_ledger_notes.cursor": MAX_CURSOR_CHARS,
      "search_tasks.cursor": MAX_CURSOR_CHARS,
      "remaining_work.cursor": MAX_CURSOR_CHARS,
      "find_projects.cursor": MAX_CURSOR_CHARS,
      "list_project_notes.cursor": MAX_CURSOR_CHARS,
      "list_project_ledgers.cursor": MAX_CURSOR_CHARS,
      "list_mcp_feedback.cursor": 2048,
      "get_mcp_feedback.history_cursor": 2048,
    };
    const found: string[] = [];
    for (const tool of tools) {
      const schema = tool.inputSchema as { properties?: Record<string, { maxLength?: number }> };
      for (const field of ["cursor", "history_cursor"]) {
        if (!schema.properties?.[field]) continue;
        const key = `${tool.name}.${field}`;
        found.push(key);
        expect(schema.properties[field].maxLength, key).toBe(expectedBounds[key]);
      }
    }
    expect(found.sort()).toEqual(Object.keys(expectedBounds).sort());
    const taskSchema = tools.find(tool => tool.name === "search_tasks")!.inputSchema as { properties: Record<string, { maxLength?: number }> };
    expect(taskSchema.properties.query.maxLength).toBe(40000);
  });

  it("pages a severity heatmap through MCP under an exact byte limit", async () => {
    const report = (path: string, severity: string) => addBug(db, {
      ledger_id: ledger, title: path, location: { path, start_line: 1 }, code_path: "p", invariant: "i",
      failure: "f", evidence: "e", reproduction: { steps: ["s"], observed: "o", expected: "x" },
      smallest_safe_fix: "fix", severity, confidence: "high", categories: ["logic_bug"], actor_id: "tester",
    });
    for (const name of ["a.ts", "b.ts"]) writeFileSync(join(directory, "project", name), "line\n");
    report("a.ts", "low"); report("b.ts", "high");
    await connect(); await client!.listTools();
    const page = (args: Record<string, unknown>) => client!.callTool({ name: "hotspots",
      arguments: { ledger_id: ledger, group_by: "file", rank_by: " SEVERITY ", ...args } });
    const one = (await page({ top: 1, max_bytes: 999 })).structuredContent as { next_cursor: string };
    expect(one).toMatchObject({ rank_by: "severity", returned: 1, total_entries: 2, next_cursor: expect.any(String),
      budget_scope: "result_data", top: [{ file: "b.ts", open_verdicts: { pending: 1 } }] });
    expect(one.next_cursor.length).toBeLessThanOrEqual(512);
    const max_bytes = Buffer.byteLength(JSON.stringify(one));
    const limited = (await page({ max_bytes })).structuredContent as { next_cursor: string };
    expect(Buffer.byteLength(JSON.stringify(limited))).toBe(max_bytes);
    expect(limited.next_cursor).toBe(one.next_cursor);
    expect(JSON.stringify((await page({ max_bytes: max_bytes - 1 })).content)).toContain("BUDGET_TOO_SMALL");
    expect((await page({ cursor: limited.next_cursor })).structuredContent).toMatchObject({
      returned: 1, next_cursor: null, top: [{ file: "a.ts" }],
    });
    for (const args of [{ rank_by: "unknown" }, { top: 501 }, { cursor: "x".repeat(513) }]) expect((await page(args)).isError).toBe(true);
    report("a.ts", "low");
    expect(JSON.stringify((await page({ cursor: limited.next_cursor })).content)).toContain("CURSOR_STALE");
  });

  it("continues a long accepted query, then retains mismatch and stale guards", async () => {
    const query = "q".repeat(30000);
    task("I-first", query); task("I-second", query);
    const before = rows(); await connect();
    const first = await search({ query, limit: 1 });
    expect(first).toMatchObject({ total: 2, returned: 1, tasks: [{ item_id: "I-first" }] });
    expect(first.next_cursor!.length).toBeGreaterThan(40000); expect(first.next_cursor!.length).toBeLessThanOrEqual(MAX_CURSOR_CHARS);
    expect(await search({ query, limit: 1, cursor: first.next_cursor }))
      .toMatchObject({ total: 2, returned: 1, tasks: [{ item_id: "I-second" }], next_cursor: null });
    await failure({ query: query.slice(1), cursor: first.next_cursor }, "CURSOR_MISMATCH");
    expect(rows()).toEqual(before);
    task("I-third", query);
    await failure({ query, cursor: first.next_cursor }, "CURSOR_STALE");
  });

  it("continues a preserved Unicode and escaped ordering key", async () => {
    const id = "\0".repeat(15000) + "\u00e9".repeat(15000);
    task(id, "todo"); task("I-last", "todo");
    const before = rows(); await connect();
    const first = await search({ limit: 1 });
    expect(first.tasks[0].item_id).toBe(id); expect(first.next_cursor!.length).toBeGreaterThan(40000);
    expect(await search({ limit: 1, cursor: first.next_cursor }))
      .toMatchObject({ total: 2, returned: 1, tasks: [{ item_id: "I-last" }], next_cursor: null });
    expect(rows()).toEqual(before);
  });

  it("preserves short version-1 task cursors", async () => {
    task("I-first", "todo"); task("I-second", "todo"); await connect();
    const first = await search({ limit: 1 });
    const decoded = JSON.parse(Buffer.from(first.next_cursor!, "base64url").toString("utf8"));
    expect(decoded).toMatchObject({ version: 1, after: [at, "I-first"] });
    const old = Buffer.from(JSON.stringify({ version: 1, scope: decoded.scope, after: [at, "I-first"], fingerprint: decoded.fingerprint })).toString("base64url");
    expect(old).toBe(first.next_cursor);
    expect(await search({ limit: 1, cursor: old })).toMatchObject({ tasks: [{ item_id: "I-second" }], next_cursor: null });
  });

  it("fails oversized continuation state before issuing a cursor and keeps rows unchanged", async () => {
    task("I-first", "todo"); task("I-second", "todo");
    db.prepare("UPDATE list_items SET created_at=?").run("legacy:" + "x".repeat(800000));
    const before = rows(); await connect();
    const result = await failure({ limit: 1 }, "CURSOR_TOO_LARGE");
    expect(JSON.stringify(result.content)).not.toContain("next_cursor");
    expect(rows()).toEqual(before);
  }, 20000);

  it("does not issue a lossy cursor for a preserved nonfinite position", async () => {
    task("I-first", "todo"); task("I-second", "todo");
    db.prepare("UPDATE list_items SET position=?").run(Number.POSITIVE_INFINITY);
    const before = rows(); await connect();
    const result = await client!.callTool({ name: "list_items", arguments: { list_id: list, limit: 1 } });
    expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
    expect(Array.isArray(result.content)).toBe(true);
    const text = (result.content as { type: string; text?: string }[]).find(block => block.type === "text");
    expect(typeof text?.text).toBe("string");
    const error = JSON.parse(text?.text ?? "{}");
    expect(error).toMatchObject({ field: "cursor", code: expect.stringMatching(/^INVALID_(CURSOR_STATE|JSON_NUMBER)$/) });
    expect(rows()).toEqual(before);
  });

  it("rejects an input token beyond the dedicated bound", async () => {
    task("I-first", "todo"); const before = rows(); await connect();
    await failure({ cursor: "x".repeat(MAX_CURSOR_CHARS + 1) }, "cursor");
    expect(rows()).toEqual(before);
  });
});
