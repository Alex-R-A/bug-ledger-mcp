import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { copyUpgradeDb } from "../src/upgrade.js";

type TaskPage = {
  total: number;
  returned: number;
  next_cursor: string | null;
  tasks: { item_id: string; content: string }[];
};
let work: string, project: string, database: string;
let client: Client | undefined, writer: Database.Database | undefined;
const firstAt = "2026-01-01T00:00:00.000Z";
const secondAt = "2026-01-01T00:00:00.001Z";
const actor = "legacy-task-cursor-fixture";

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-audit-task-cursor-")));
  project = join(work, "project");
  database = join(work, "ledger.db");
  mkdirSync(project);
});
afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    writer?.close(); writer = undefined;
    rmSync(work, { recursive: true, force: true });
  }
});

async function connect() {
  client = new Client({ name: "audit-task-cursor", version: "1" });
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
}
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
async function error(args: Record<string, unknown>, name = "search_tasks") {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text) as { code: string; field?: string };
}
function rewrite(cursor: string, values: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({
    ...JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")), ...values,
  })).toString("base64url");
}
async function fixture(firstId?: string, lastId?: string, sameTime = false) {
  await connect();
  const { ledger_id } = await call<{ ledger_id: string }>("create_ledger", {
    project_key: "audit-task-cursor", repo_path: project, name: "fixture",
  });
  const { list_id } = await call<{ list_id: string }>("create_list", { ledger_id, name: "tasks", actor_id: actor });
  writer = new Database(database, { fileMustExist: true });
  async function task(id: string | undefined, at: string, content: string) {
    const { item_id } = await call<{ item_id: string }>("add_list_item", { list_id, content, actor_id: actor });
    const storedId = id ?? item_id;
    writer!.transaction(() => {
      writer!.prepare("UPDATE list_items SET id=?,created_at=? WHERE id=?").run(storedId, at, item_id);
      writer!.prepare("UPDATE work_events SET subject_id=? WHERE subject_kind='item' AND subject_id=?").run(storedId, item_id);
    })();
    return storedId;
  }
  const first = await task(firstId, firstAt, "first fixture task");
  const last = await task(lastId, sameTime ? firstAt : secondAt, "last fixture task");
  return { ledger_id, list_id, first, last };
}
function search(ledger_id: string, cursor?: string, extra: Record<string, unknown> = {}) {
  return call<TaskPage>("search_tasks", { ledger_ids: [ledger_id], limit: 1, ...(cursor === undefined ? {} : { cursor }), ...extra });
}

describe("legacy task cursors through the real SDK", () => {
  it.each(["I-task", "leaf", "", " \t", "key' OR 1=1 --", "\u00e9tude"])(
    "continues past the exact stored task ID %j without rewriting it", async id => {
      const f = await fixture(id);
      const before = writer!.prepare("SELECT * FROM list_items ORDER BY position").all();
      const first = await search(f.ledger_id);
      expect(first).toMatchObject({ total: 2, returned: 1, tasks: [{ item_id: id }] });
      expect(first.next_cursor).not.toBeNull();
      const second = await search(f.ledger_id, first.next_cursor!);
      expect(second).toMatchObject({ total: 2, returned: 1, next_cursor: null, tasks: [{ item_id: f.last }] });
      expect(writer!.prepare("SELECT * FROM list_items ORDER BY position").all()).toEqual(before);
    },
  );

  it("continues current generated IDs", async () => {
    const f = await fixture();
    expect(f.first).toMatch(/^I-[0-9a-f]{16}$/);
    const first = await search(f.ledger_id);
    expect((await search(f.ledger_id, first.next_cursor!)).tasks.map(row => row.item_id)).toEqual([f.last]);
  });

  it("uses SQLite's order for legacy Unicode IDs tied at the same timestamp", async () => {
    const f = await fixture("\uE000", "\u{10000}", true);
    // UTF-8 BINARY places U+E000 before U+10000; UTF-16 string comparison reverses them.
    const first = await search(f.ledger_id);
    expect(first.tasks.map(row => row.item_id)).toEqual([f.first]);
    const second = await search(f.ledger_id, first.next_cursor!);
    expect(second).toMatchObject({ returned: 1, next_cursor: null, tasks: [{ item_id: f.last }] });
  });

  it("keeps details live while rejecting changed scope and membership", async () => {
    const f = await fixture("I-task");
    const first = await search(f.ledger_id);
    writer!.prepare("UPDATE list_items SET content='updated fixture task' WHERE id=?").run(f.last);
    expect((await search(f.ledger_id, first.next_cursor!)).tasks[0].content).toBe("updated fixture task");
    expect(await error({ ledger_ids: [f.ledger_id], limit: 1, cursor: first.next_cursor, status: "pending" }))
      .toMatchObject({ code: "CURSOR_MISMATCH", field: "cursor" });
    await call("remove_list_item", { item_id: f.first, actor_id: actor });
    expect(await error({ ledger_ids: [f.ledger_id], limit: 1, cursor: first.next_cursor }))
      .toMatchObject({ code: "CURSOR_STALE", field: "cursor" });
  });

  it("rejects malformed or nonexistent anchors and invalid fingerprints", async () => {
    const f = await fixture("I-task");
    const first = await search(f.ledger_id);
    for (const after of [
      [], [firstAt], [firstAt, f.first, "extra"], [null, f.first], [firstAt, 7],
      ["2026-02-30T00:00:00Z", f.first], ["", f.first],
      [firstAt, "missing-id"], [firstAt, "I-0000000000000000"],
    ]) {
      expect(await error({ ledger_ids: [f.ledger_id], cursor: rewrite(first.next_cursor!, { after }) }))
        .toMatchObject({ code: "INVALID_CURSOR", field: "cursor" });
    }
    for (const fingerprint of [undefined, null, "", "bad", 7]) {
      expect(await error({ ledger_ids: [f.ledger_id], cursor: rewrite(first.next_cursor!, { fingerprint }) }))
        .toMatchObject({ code: "INVALID_CURSOR", field: "cursor" });
    }
  });

  it("retains the ledger-note cursor ID rule", async () => {
    const f = await fixture("I-task");
    for (const text of ["first note", "second note"]) await call("append_ledger_note", { ledger_id: f.ledger_id, text, actor_id: actor });
    const first = await call<{ next_cursor: string | null; notes: { note_id: string }[] }>("list_ledger_notes", { ledger_id: f.ledger_id, limit: 1 });
    expect(first.notes[0].note_id).toMatch(/^N-[0-9a-f]{16}$/);
    expect(first.next_cursor).not.toBeNull();
    expect(await error({ ledger_id: f.ledger_id, cursor: rewrite(first.next_cursor!, { after: [firstAt, "I-task"] }) }, "list_ledger_notes"))
      .toMatchObject({ code: "INVALID_CURSOR", field: "cursor" });
    expect((await call<{ notes: unknown[] }>("list_ledger_notes", { ledger_id: f.ledger_id, cursor: first.next_cursor })).notes).toHaveLength(1);
  });

  it("continues IDs preserved by a real schema-13 copy upgrade", async () => {
    const sourcePath = join(work, "source-v13.db");
    const source = new Database(sourcePath);
    try {
      source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      source.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,created_at) VALUES ('L-legacy','legacy',?,'legacy',?)").run(project, firstAt);
      source.prepare("INSERT INTO lists (id,ledger_id,name,created_by,created_at) VALUES ('L-root','L-legacy','tasks',?,?)").run(actor, firstAt);
      const insert = source.prepare("INSERT INTO list_items (id,list_id,kind,content,position,status,created_by,created_at) VALUES (?,'L-root','task',?,?,'pending',?,?)");
      insert.run("I-task", "first legacy task", 1000, actor, firstAt);
      insert.run("leaf", "last legacy task", 2000, actor, secondAt);
    } finally { source.close(); }
    const before = readFileSync(sourcePath);
    await copyUpgradeDb({ source: sourcePath, destination: database, writers_paused: true });
    expect(readFileSync(sourcePath)).toEqual(before);
    await connect();
    const first = await search("L-legacy");
    expect(first.tasks.map(row => row.item_id)).toEqual(["I-task"]);
    const second = await search("L-legacy", first.next_cursor!);
    expect(second).toMatchObject({ total: 2, returned: 1, next_cursor: null, tasks: [{ item_id: "leaf" }] });
    expect(readFileSync(sourcePath)).toEqual(before);
  });
});
