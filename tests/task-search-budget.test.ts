import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { searchTasks } from "../src/extended-ops.js";
import { appendTaskNote } from "../src/ops.js";

let directory: string, db: Db;
const ledgerId = "L-task-budget", listId = "list-root", createdAt = "2026-01-01T00:00:00.000Z", completedAt = "2026-01-02T00:00:00.000Z";
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-task-search-budget-"));
  db = openDb(join(directory, "fixture.db"));
  ledger(ledgerId);
  db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES(?,?,'tasks','finder',?)").run(listId, ledgerId, createdAt);
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(directory, { recursive: true, force: true }); });

function ledger(id: string) {
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'task-budget',?,?,?)").run(id, directory, id, createdAt);
}
function task(itemId: string, content = "Inspect task", options: { resolution?: unknown; data?: unknown } = {}) {
  const resolution = options.resolution === undefined ? { note: "retained" } : options.resolution;
  const data = options.data === undefined ? { marker: "private payload" } : options.data;
  const status = resolution === null ? "pending" as const : "done" as const;
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,data_json,position,status,resolution_json,assigned_to,created_by,created_at,completed_by,completed_at,tags)
    VALUES(?,?,'task',?,?,1000,?,?,NULL,'finder',?,?,?,'["pipeline"]')`)
    .run(itemId, listId, content, JSON.stringify(data), status, resolution === null ? null : JSON.stringify(resolution),
      createdAt, status === "done" ? "finisher" : null, status === "done" ? completedAt : null);
  return { item_id: itemId, list_id: listId, ledger_id: ledgerId, content, status, tags: ["pipeline"], assigned_to: null,
    created_by: "finder", created_at: createdAt, completed_by: status === "done" ? "finisher" : null,
    completed_at: status === "done" ? completedAt : null, resolution };
}
function stub(itemId: string) { return { item_id: itemId, list_id: listId, ledger_id: ledgerId, truncated: true }; }
function exactPage(tasks: unknown[], total = tasks.length, nextCursor: string | null = null) {
  const page = { total, returned: tasks.length, next_cursor: nextCursor, tasks, budget_scope: "result_data", max_bytes: 1 };
  while (bytes(page) !== page.max_bytes) page.max_bytes = bytes(page);
  return page;
}

describe("task search resolution projection and strict response budgets", () => {
  it("prioritizes a note link over counts without sacrificing a fitting identity", () => {
    task("oversize", "z".repeat(20000));
    const { note_id } = appendTaskNote(db, { ledger_id: ledgerId, item_id: "oversize", actor_id: "review", request_id: "one", text: "matched" });
    const identity = stub("oversize"), link = { ...identity, matching_note_id: note_id };
    const evidence = { ...link, note_count: 1, attachment_count: 1 };
    const search = (max_bytes: number) => searchTasks(db, { query: "matched", max_bytes });
    for (const entry of [identity, link, evidence]) {
      const expected = exactPage([entry]);
      expect(search(expected.max_bytes)).toEqual(expected);
    }
    expect(search(exactPage([evidence]).max_bytes - 1).tasks).toEqual([link]);
    expect(() => search(exactPage([identity]).max_bytes - 1)).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("does not fetch large payloads for tasks beyond the budgeted page", () => {
    for (let index = 0; index < 65; index++) task(`task-${String(index).padStart(3, "0")}`, "fixture", { data: { payload: "x".repeat(5000) } });
    const original = db.prepare; let hydrated: string[] = [], payloadBytes = 0;
    db.prepare = ((sql: string) => {
      const statement = Reflect.apply(original, db, [sql]) as ReturnType<Db["prepare"]>;
      if (sql.startsWith("SELECT i.id AS item_id") && sql.includes("FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id")) {
        const get = statement.get;
        statement.all = (() => { throw new Error("Budgeted task details must not be fetched in bulk"); }) as typeof statement.all;
        statement.get = ((...params: unknown[]) => {
          const row = Reflect.apply(get, statement, params) as { item_id: string; data_json?: string } | undefined;
          if (row) { hydrated.push(row.item_id); payloadBytes += Buffer.byteLength(row.data_json ?? "", "utf8"); }
          return row;
        }) as typeof statement.get;
      }
      return statement;
    }) as Db["prepare"];
    try {
      const page = searchTasks(db, { ledger_ids: [ledgerId], include_data: true, include_resolution: false, limit: 64, max_bytes: 1000 });
      expect(page.returned).toBeGreaterThan(0); expect(page.returned).toBeLessThan(64); expect(page.next_cursor).not.toBeNull();
      expect(page.tasks).toEqual(hydrated.map(stub)); expect(hydrated).toHaveLength(page.returned);
      expect(payloadBytes).toBe(page.returned * Buffer.byteLength(JSON.stringify({ payload: "x".repeat(5000) })));
      hydrated = []; payloadBytes = 0;
      const next = searchTasks(db, { ledger_ids: [ledgerId], include_data: true, include_resolution: false, limit: 2, max_bytes: 1000, cursor: page.next_cursor! });
      expect(next.returned).toBe(2); expect(hydrated).toHaveLength(2); expect(next.tasks).toEqual(hydrated.map(stub));
      hydrated = []; payloadBytes = 0;
      searchTasks(db, { ledger_ids: [ledgerId], include_data: false, include_resolution: false, limit: 64, max_bytes: 1000 });
      expect(payloadBytes).toBe(0);
    } finally { db.prepare = original; }
  });
  it("preserves the exact legacy result and cursor when the new options are omitted", () => {
    const first = task("first"), second = task("second", "Pending task", { resolution: null });
    const scope = JSON.stringify({ ledger_ids: [ledgerId], status: "all", query: null, tags: [], assigned_to: { omitted: true }, created_since: null, completed_since: null });
    const fingerprint = createHash("sha256").update(JSON.stringify([createdAt, "first"]) + "\n").update(JSON.stringify([createdAt, "second"]) + "\n").digest("hex");
    const cursor = Buffer.from(JSON.stringify({ version: 1, scope, after: [createdAt, "first"], fingerprint }), "utf8").toString("base64url");
    expect(searchTasks(db, { ledger_ids: [ledgerId], limit: 1 })).toEqual({ total: 2, returned: 1, next_cursor: cursor, tasks: [first] });
    expect(searchTasks(db, { ledger_ids: [ledgerId], limit: 1, include_resolution: true })).toEqual({ total: 2, returned: 1, next_cursor: cursor, tasks: [first] });
    expect(searchTasks(db, { ledger_ids: [ledgerId], cursor })).toEqual({ total: 2, returned: 1, next_cursor: null, tasks: [second] });
  });

  it("does not fetch or parse excluded resolution or data, while selected corruption remains contextual", () => {
    task("corrupt");
    db.prepare("UPDATE list_items SET resolution_json='{',data_json='{' WHERE id='corrupt'").run();
    const before = db.serialize(), prepare = vi.spyOn(db, "prepare");
    const result = searchTasks(db, { ledger_ids: [ledgerId], include_resolution: false, max_bytes: 2048 });
    expect(result.tasks[0]).not.toHaveProperty("resolution");
    expect(result.tasks[0]).not.toHaveProperty("data");
    expect(prepare.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(/\b(?:resolution_json|data_json)\b|SELECT\s+(?:\w+\.)?\*/i);
    expect(db.serialize()).toEqual(before);
    expect(() => searchTasks(db, { ledger_ids: [ledgerId] })).toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "resolution", extra: { ledger_id: ledgerId, list_id: listId, item_id: "corrupt" } }));
    expect(() => searchTasks(db, { ledger_ids: [ledgerId], include_resolution: false, include_data: true, max_bytes: 2048 }))
      .toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "data", extra: { ledger_id: ledgerId, list_id: listId, item_id: "corrupt" } }));
  });

  it("keeps data inclusion independent and content matching unchanged when resolution is omitted", () => {
    const full = task("first", "\u00c9TUDES content", { resolution: { note: "resolution-only needle" }, data: { note: "data-only needle" } });
    const { resolution: _, ...withoutResolution } = full;
    expect(searchTasks(db, { query: "\u00e9tudes", include_resolution: false, include_data: true })).toEqual({ total: 1, returned: 1, next_cursor: null,
      tasks: [{ ...withoutResolution, data: { note: "data-only needle" } }] });
    expect(searchTasks(db, { query: "only needle", include_resolution: false, include_data: true }).total).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_048_577, Number.MAX_SAFE_INTEGER + 1])("rejects invalid max_bytes %s", max_bytes => {
    expect(() => searchTasks(db, { max_bytes })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_BYTES", field: "max_bytes" }));
  });

  it("counts exact UTF-8 JSON bytes, including escaping, the envelope and its own budget metadata", () => {
    const full = task("unicode", "\u00e9\u6f22\u{1d11e}\"\\\n".repeat(150));
    const expected = exactPage([full]);
    expect(searchTasks(db, { max_bytes: expected.max_bytes })).toEqual(expected);
    const smaller = searchTasks(db, { max_bytes: expected.max_bytes - 1 });
    expect(smaller.tasks).toEqual([stub("unicode")]);
    expect(bytes(smaller)).toBeLessThanOrEqual(smaller.max_bytes);
    expect(() => searchTasks(db, { max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL", field: "max_bytes" }));
  });

  it.each(["content", "resolution", "data"] as const)("emits first and middle oversized %s as explicit stubs without losing or repeating tasks", field => {
    const oversized = "x".repeat(20_000);
    const add = (id: string, huge: boolean) => task(id, field === "content" && huge ? oversized : "Inspect task",
      { ...(field === "resolution" && huge ? { resolution: { note: oversized } } : {}), ...(field === "data" && huge ? { data: { note: oversized } } : {}) });
    add("01-first", true); add("02-small", false); add("03-middle", true); add("04-small", false);
    const before = db.serialize(), returned: { item_id: string; truncated?: true }[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 5; pages++) {
      const result: ReturnType<typeof searchTasks> = searchTasks(db, { ledger_ids: [ledgerId], include_data: field === "data", max_bytes: 1600, ...(cursor === null ? {} : { cursor }) });
      expect(result.returned).toBe(result.tasks.length);
      expect(result.returned).toBeGreaterThan(0);
      expect(bytes(result)).toBeLessThanOrEqual(1600);
      returned.push(...result.tasks);
      cursor = result.next_cursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(returned.map(row => row.item_id)).toEqual(["01-first", "02-small", "03-middle", "04-small"]);
    expect(returned.filter(row => row.truncated)).toEqual([stub("01-first"), stub("03-middle")]);
    expect(db.serialize()).toEqual(before);
  });

  it("returns a complete record on a fresh page instead of replacing it with a stub", () => {
    const first = task("01-first", "f".repeat(1000)), second = task("02-other", "s".repeat(1000)), third = task("03-third", "t".repeat(1000));
    const legacy = searchTasks(db, { ledger_ids: [ledgerId], limit: 1 });
    const expected = exactPage([first], 3, legacy.next_cursor);
    const page = searchTasks(db, { ledger_ids: [ledgerId], max_bytes: expected.max_bytes });
    expect(page).toEqual(expected);
    const next = searchTasks(db, { ledger_ids: [ledgerId], cursor: page.next_cursor!, max_bytes: expected.max_bytes });
    expect(next.tasks).toEqual([second]);
    expect(bytes(next)).toBeLessThanOrEqual(expected.max_bytes);
    const last = searchTasks(db, { ledger_ids: [ledgerId], cursor: next.next_cursor!, max_bytes: expected.max_bytes });
    expect(last.tasks).toEqual([third]);
    expect(last.next_cursor).toBeNull();
  });

  it("continues legacy cursors across changed output flags and budgets while keeping details live", () => {
    task("first"); task("second");
    const first = searchTasks(db, { ledger_ids: [ledgerId], limit: 1 });
    db.prepare("UPDATE list_items SET content='updated live task',data_json=? WHERE id='second'").run(JSON.stringify({ marker: "latest data" }));
    const next = searchTasks(db, { ledger_ids: [ledgerId], cursor: first.next_cursor!, limit: 2, include_resolution: false, include_data: true, max_bytes: 4096 });
    expect(next.tasks).toEqual([{ item_id: "second", list_id: listId, ledger_id: ledgerId, content: "updated live task", status: "done", tags: ["pipeline"],
      assigned_to: null, created_by: "finder", created_at: createdAt, completed_by: "finisher", completed_at: completedAt, data: { marker: "latest data" } }]);
    expect(next.next_cursor).toBeNull();
    expect(searchTasks(db, { ledger_ids: [ledgerId], cursor: first.next_cursor!, include_resolution: false }).tasks[0]).not.toHaveProperty("data");
    expect(() => searchTasks(db, { ledger_ids: [ledgerId], cursor: first.next_cursor!, status: "pending", max_bytes: 4096 }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    db.prepare("DELETE FROM list_items WHERE id='second'").run(); task("replacement");
    expect(() => searchTasks(db, { ledger_ids: [ledgerId], cursor: first.next_cursor!, include_resolution: false, max_bytes: 4096 }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("fits a complete terminal page even when an intermediate identity and cursor cannot fit", () => {
    const first = task("first"), second = task("second");
    const ledgers = [ledgerId, ...Array.from({ length: 10 }, (_, index) => `L-empty-${index}-${"x".repeat(80)}`)];
    for (const id of ledgers.slice(1)) ledger(id);
    const expected = exactPage([first, second]);
    const intermediate = searchTasks(db, { ledger_ids: ledgers, limit: 1 });
    expect(bytes({ ...expected, returned: 1, tasks: [stub("first")], next_cursor: intermediate.next_cursor })).toBeGreaterThan(expected.max_bytes);
    expect(searchTasks(db, { ledger_ids: ledgers, max_bytes: expected.max_bytes })).toEqual(expected);
    expect(() => searchTasks(db, { ledger_ids: ledgers, limit: 1, max_bytes: expected.max_bytes }))
      .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("does not truncate a terminal record that fits alone just to force a tiny terminal tail to fit", () => {
    const firstId = "a".repeat(250);
    task(firstId, "x".repeat(20_000));
    const second = task("second");
    const expectedStubs = exactPage([stub(firstId), stub("second")]);
    expect(bytes(exactPage([second], 2))).toBeLessThanOrEqual(expectedStubs.max_bytes);
    expect(() => searchTasks(db, { max_bytes: expectedStubs.max_bytes }))
      .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("can finish without a cursor even when the legacy continuation exceeds its encoding limit", () => {
    const first = task("first"), second = task("second");
    const ledgers = [ledgerId, ...Array.from({ length: 30 }, (_, index) => `L-empty-${index}-${"x".repeat(39_000)}`)];
    for (const id of ledgers.slice(1)) ledger(id);
    const expected = exactPage([first, second]);
    expect(() => searchTasks(db, { ledger_ids: ledgers, limit: 1 })).toThrowError(expect.objectContaining({ code: "CURSOR_TOO_LARGE" }));
    expect(searchTasks(db, { ledger_ids: ledgers, max_bytes: expected.max_bytes })).toEqual(expected);
    expect(() => searchTasks(db, { ledger_ids: ledgers, limit: 1, max_bytes: expected.max_bytes }))
      .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("budgets empty results and accepts the maximum supported budget", () => {
    const empty = exactPage([]);
    expect(searchTasks(db, { max_bytes: empty.max_bytes })).toEqual(empty);
    expect(() => searchTasks(db, { max_bytes: empty.max_bytes - 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    task("first");
    const result = searchTasks(db, { include_resolution: false, max_bytes: 1_048_576 });
    expect(result.tasks).toHaveLength(1);
    expect(bytes(result)).toBeLessThanOrEqual(result.max_bytes);
  });
});
