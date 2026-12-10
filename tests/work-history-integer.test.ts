import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import { createLedger, createList } from "../src/ops.js";

let work: string, db: Db, ledgerId: string, client: Client | undefined;
type Result = Awaited<ReturnType<Client["callTool"]>>;
type History = { returned: number; next_cursor: string | null; events: { event_id: string; list_id: string }[] };

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-history-integer-")));
  const project = join(work, "project"); mkdirSync(project);
  const path = join(work, "ledger.db"); db = openDb(path);
  ledgerId = createLedger(db, { project_key: "history-integer", repo_path: project, name: "boundary fixture" }).ledger_id;
  client = new Client({ name: "history-integer-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: path },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  // Discover the real output validator before reading boundary values.
  await client.listTools();
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function cursor(after: unknown, ledger_id = ledgerId): string {
  return Buffer.from(JSON.stringify({ version: 1, scope: JSON.stringify({ ledger_id, list_id: null, item_id: null }), after })).toString("base64url");
}

function createEvents(first: bigint, count: number): string[] {
  // Advancing the disposable AUTOINCREMENT sequence exercises ordinary writers.
  db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('work_events',?)").run(first - 1n);
  return Array.from({ length: count }, (_, index) => createList(db, {
    ledger_id: ledgerId, name: `event ${index}`, actor_id: "fixture",
  }).list_id);
}

function rows() {
  return db.prepare("SELECT * FROM work_events ORDER BY id").safeIntegers(true).all();
}

async function page(args: Record<string, unknown> = {}): Promise<History> {
  const result = await client!.callTool({ name: "list_work_history", arguments: { ledger_id: ledgerId, ...args } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as History;
}

function error(result: Result): Record<string, unknown> {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text);
}

describe("64-bit work-history IDs through the real SDK", () => {
  it.each([
    { first: 1n, count: 3 },
    { first: 9007199254740991n, count: 3 },
    { first: 9223372036854775806n, count: 2 },
  ])("returns distinct decimal strings and pages exactly from $first", async ({ first, count }) => {
    const lists = createEvents(first, count), before = rows(), version = db.pragma("data_version", { simple: true });
    const ids: string[] = [];
    let continuation: string | undefined;
    for (let index = 0; index < count; index++) {
      const current = await page({ limit: 1, ...(continuation === undefined ? {} : { cursor: continuation }) });
      const expected = (first + BigInt(index)).toString();
      expect(current.returned).toBe(1);
      expect(current.events).toEqual([expect.objectContaining({ event_id: expected, list_id: lists[index] })]);
      ids.push(current.events[0].event_id);
      if (index === count - 1) expect(current.next_cursor).toBeNull();
      else {
        expect(current.next_cursor).toBeTypeOf("string");
        expect(JSON.parse(Buffer.from(current.next_cursor!, "base64url").toString("utf8"))).toMatchObject({ after: expected });
      }
      continuation = current.next_cursor ?? undefined;
    }
    expect(new Set(ids).size).toBe(count);
    const last = (first + BigInt(count - 1)).toString();
    expect(await page({ cursor: cursor(last), limit: 1 })).toMatchObject({ returned: 0, events: [], next_cursor: null });
    expect(rows()).toEqual(before);
    expect(db.pragma("data_version", { simple: true })).toBe(version);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });

  it("accepts an existing safe decimal cursor without rounding the next event", async () => {
    createEvents(9007199254740991n, 3);
    const current = await page({ cursor: cursor("9007199254740991"), limit: 1 });
    expect(current.events[0].event_id).toBe("9007199254740992");
    const next = await page({ cursor: current.next_cursor!, limit: 1 });
    expect(next.events[0].event_id).toBe("9007199254740993");
    expect(next.next_cursor).toBeNull();
  });

  it("rejects noncanonical and out-of-int64 continuation IDs without writes", async () => {
    createEvents(1n, 2);
    const before = rows(), version = db.pragma("data_version", { simple: true });
    for (const after of ["", "-0", "+1", "01", "-01", "1.0", "1e3", " 1", "not-number", "9223372036854775808", "-9223372036854775809", "9".repeat(200), 1, null]) {
      expect(error(await client!.callTool({ name: "list_work_history", arguments: { ledger_id: ledgerId, cursor: cursor(after) } })))
        .toMatchObject({ code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
    }
    expect(rows()).toEqual(before);
    expect(db.pragma("data_version", { simple: true })).toBe(version);
  });

  it("keeps a high history cursor bound to its ledger filters", async () => {
    createEvents(9007199254740992n, 2);
    const other = createLedger(db, { project_key: "history-integer", repo_path: join(work, "project"), name: "other fixture" }).ledger_id;
    const current = await page({ limit: 1 });
    expect(error(await client!.callTool({ name: "list_work_history", arguments: { ledger_id: other, cursor: current.next_cursor } })))
      .toMatchObject({ code: "CURSOR_MISMATCH", field: "cursor" });
  });

  it("retains exact high event identity in JSON errors and logs without exposing stored content", async () => {
    const eventId = 9007199254740993n;
    const [listId] = createEvents(eventId, 1);
    db.prepare("UPDATE work_events SET new_value_json=? WHERE id=?").run('{"PRIVATE_HIGH_EVENT_JSON":', eventId);
    const before = rows(), version = db.pragma("data_version", { simple: true });
    const result = await client!.callTool({ name: "list_work_history", arguments: { ledger_id: ledgerId } });
    expect(error(result)).toMatchObject({ code: "INVALID_JSON", field: "new_value", event_id: "9007199254740993", ledger_id: ledgerId, list_id: listId });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_HIGH_EVENT_JSON");
    const directory = join(work, ".ledger", "logs");
    const records = readdirSync(directory).filter(file => file.endsWith(".jsonl"))
      .flatMap(file => readFileSync(join(directory, file), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    expect(records.find(record => record.tool === "list_work_history")).toMatchObject({
      event: "tool_error", error: { code: "INVALID_JSON", field: "new_value", event_id: "9007199254740993", ledger_id: ledgerId, list_id: listId },
    });
    expect(JSON.stringify(records)).not.toContain("PRIVATE_HIGH_EVENT_JSON");
    expect(rows()).toEqual(before);
    expect(db.pragma("data_version", { simple: true })).toBe(version);
  });
});
