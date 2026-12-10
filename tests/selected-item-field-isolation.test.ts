import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { getListItem, readListItemField } from "../src/ops.js";

let directory: string, database: string, db: Db, writer: Db | undefined;
const at = "2026-01-01T00:00:00.000Z", completedAt = "2026-01-02T00:00:00.000Z";
const programme = "A\uD834\uDD1EB\"\\\nC";
const data = { programme, rows: [{ value: 0 }], flag: false, absent: null, "": "empty key" };
const resolution = { result: "verified", checks: ["first", "second"] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-selected-item-field-")));
  database = join(directory, "fixture.db"); db = openDb(database);
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES('L-owner','field_isolation',?,'owner',?)").run(directory, at);
  db.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES('','L-owner','root','creator',?)").run(at);
  task("", "", "done");
});
afterEach(() => {
  vi.restoreAllMocks();
  if (writer?.open) writer.close(); writer = undefined;
  if (db?.open) db.close();
  rmSync(directory, { recursive: true, force: true });
});

function task(id: string, listId: string, status: "pending" | "done") {
  db.prepare(`INSERT INTO list_items
    (id,list_id,kind,content,data_json,position,status,resolution_json,assigned_to,created_by,created_at,completed_by,completed_at,tags)
    VALUES(?,?,'task','Inspect the stored programme',?,1000,?,?,?,'creator',?,?,?,?)`)
    .run(id, listId, JSON.stringify(data), status, status === "done" ? JSON.stringify(resolution) : null,
      "assignee", at, status === "done" ? "finisher" : null, status === "done" ? completedAt : null, '["pipeline","api"]');
}
function branch() {
  db.prepare("INSERT INTO lists(id,ledger_id,name,parent_item_id,created_by,created_at) VALUES('L-child','L-owner','child','I-branch','creator',?)").run(at);
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,status,child_list_id,created_by,created_at)
    VALUES('I-branch','','list','Nested work',2000,NULL,'L-child','creator',?)`).run(at);
  task("I-pending", "L-child", "pending"); task("I-done", "L-child", "done");
}
function read(field_path: string[], options: { item_id?: string; offset?: number; max_chars?: number; expected_hash?: string } = {}) {
  return readListItemField(db, { item_id: "", field_path, ...options });
}
function projectionSql(prepare: { mock: { calls: readonly (readonly unknown[])[] } }) {
  return prepare.mock.calls.flatMap(([sql]) => {
    const match = /^\s*SELECT\s+([\s\S]*?)\s+FROM\b/i.exec(String(sql));
    return match ? [match[1]] : [];
  }).join("\n");
}

describe("selective list-item fields", () => {
  it.each([
    ["item_id", ""], ["list_id", ""], ["kind", "task"], ["content", "Inspect the stored programme"],
    ["tags", ["pipeline", "api"]], ["data", data], ["status", "done"], ["resolution", resolution],
    ["assigned_to", "assignee"], ["created_by", "creator"], ["created_at", at], ["completed_by", "finisher"],
    ["completed_at", completedAt], ["child_list_id", null], ["done", true], ["child_counts", null],
  ])("preserves the existing %s root shape and typed hash", (root, expected) => {
    const original = db.serialize(), encoded = JSON.stringify(expected);
    const displayed = typeof expected === "string" ? expected : encoded;
    const type = expected === null ? "null" : Array.isArray(expected) ? "array" : typeof expected;
    expect(read([root as string])).toEqual({ item_id: "", ledger_id: "L-owner", value_type: type,
      value: displayed, length: displayed.length, hash: digest(expected), offset: 0, next_offset: null });
    expect(db.serialize()).toEqual(original);
  });

  it.each([
    ["resolution_json", "resolution", ["data", "programme"], programme],
    ["data_json", "data", ["content"], "Inspect the stored programme"],
    ["tags", "tags", ["content"], "Inspect the stored programme"],
  ] as const)("isolates a selected value from malformed %s without repairing stored evidence", (column, field, path, expected) => {
    db.prepare(`UPDATE list_items SET ${column}='{' WHERE id=''`).run();
    const original = db.serialize(), prepare = vi.spyOn(db, "prepare");
    expect(read([...path]).value).toBe(expected);
    const projections = projectionSql(prepare);
    expect(projections).not.toMatch(/(?:^|,)\s*(?:\w+\.)?\*/m);
    expect(projections).not.toMatch(new RegExp(`\\b${column}\\b`));
    expect(() => getListItem(db, { item_id: "" })).toThrowError(expect.objectContaining({ field }));
    expect(db.serialize()).toEqual(original);
  });

  it.each([
    ["data_json", "data", "INVALID_JSON"], ["resolution_json", "resolution", "INVALID_JSON"], ["tags", "tags", "INVALID_JSON_ARRAY"],
  ] as const)("retains contextual errors for malformed selected %s", (column, field, code) => {
    db.prepare(`UPDATE list_items SET ${column}='{' WHERE id=''`).run();
    expect(() => read([field])).toThrowError(expect.objectContaining({ code, field, extra: { list_id: "", item_id: "" } }));
  });

  it("does not hydrate unrelated JSON bodies or count a corrupt subtree for stored scalar reads", () => {
    branch();
    db.prepare("UPDATE list_items SET data_json='{',tags='{' WHERE id='I-branch'").run();
    db.prepare("INSERT INTO list_items(id,list_id,kind,content,position,status,child_list_id,created_by,created_at) VALUES('I-back','L-child','list','cycle',2000,NULL,'','creator',?)").run(at);
    const original = db.serialize(), prepare = vi.spyOn(db, "prepare");
    expect(read(["content"], { item_id: "I-branch" }).value).toBe("Nested work");
    expect(read(["done"], { item_id: "I-branch" })).toMatchObject({ value: "null", value_type: "null" });
    const sql = prepare.mock.calls.map(([statement]) => String(statement)).join("\n");
    expect(projectionSql(prepare)).not.toMatch(/\b(?:data_json|resolution_json|tags)\b|(?:^|,)\s*(?:\w+\.)?\*/m);
    expect(sql).not.toMatch(/WITH\s+RECURSIVE/i);
    expect(() => read(["child_counts"], { item_id: "I-branch" })).toThrowError(expect.objectContaining({ code: "LIST_CYCLE" }));
    expect(db.serialize()).toEqual(original);
  });

  it("derives requested subtree counts without parsing unrelated parent or child payloads", () => {
    branch(); db.prepare("UPDATE list_items SET data_json='{',tags='{' WHERE id='I-branch' OR list_id='L-child'").run();
    const original = db.serialize(), prepare = vi.spyOn(db, "prepare");
    expect(read(["child_counts"], { item_id: "I-branch" })).toMatchObject({
      value_type: "object", value: '{"total":2,"done":1,"remaining":1}', hash: digest({ total: 2, done: 1, remaining: 1 }),
    });
    expect(read(["child_counts", "remaining"], { item_id: "I-branch" })).toMatchObject({ value_type: "number", value: "1", hash: digest(1) });
    const sql = prepare.mock.calls.map(([statement]) => String(statement)).join("\n");
    expect(sql).toMatch(/WITH\s+RECURSIVE/i);
    expect(projectionSql(prepare)).not.toMatch(/\b(?:data_json|resolution_json|tags)\b|(?:^|,)\s*(?:\w+\.)?\*/m);
    expect(db.serialize()).toEqual(original);
  });

  it("uses only requested done dependencies and does not count a leaf subtree", () => {
    db.prepare("UPDATE list_items SET data_json='{',resolution_json='{',tags='{' WHERE id=''").run();
    const prepare = vi.spyOn(db, "prepare");
    expect(read(["done"])).toMatchObject({ value: "true", hash: digest(true) });
    expect(read(["child_counts"])).toMatchObject({ value: "null", hash: digest(null) });
    db.prepare("UPDATE list_items SET status='pending' WHERE id=''").run();
    expect(read(["done"])).toMatchObject({ value: "false", hash: digest(false) });
    expect(projectionSql(prepare)).not.toMatch(/\b(?:data_json|resolution_json|tags)\b|(?:^|,)\s*(?:\w+\.)?\*/m);
    expect(prepare.mock.calls.some(([sql]) => /WITH\s+RECURSIVE/i.test(String(sql)))).toBe(false);
  });

  it("retains literal JSON keys and canonical own-property array traversal", () => {
    const stored = '{"__proto__":{"value":"own key"},"\\ud800":"surrogate key","rows":[{"value":0}],"":false}';
    db.prepare("UPDATE list_items SET data_json=? WHERE id=''").run(stored);
    expect(read(["data", "__proto__", "value"]).value).toBe("own key");
    expect(read(["data", "\ud800"])).toMatchObject({ value: "surrogate key", hash: digest("surrogate key") });
    expect(read(["data", "rows", "0", "value"])).toMatchObject({ value: "0", value_type: "number", hash: digest(0) });
    expect(read(["data", ""])).toMatchObject({ value: "false", value_type: "boolean" });
    for (const path of [["constructor"], ["position"], ["ledger_id"], ["data", "toString"], ["data", "rows", "length"],
      ["data", "rows", "01"], ["data", "rows", "-1"], ["data", "rows", "0.0"]]) {
      expect(() => read(path)).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", field: "field_path" }));
    }
  });

  it("reassembles bounded text chunks and detects selected-value changes independently of unrelated writes", () => {
    const first = read(["data", "programme"], { max_chars: 2 });
    expect(first).toMatchObject({ value: "A", length: programme.length, next_offset: 1, hash: digest(programme) });
    const chunks = [first.value]; let offset = first.next_offset!;
    writer = openDb(database);
    writer.prepare("UPDATE list_items SET resolution_json='{' WHERE id=''").run();
    while (offset < programme.length) {
      const next = read(["data", "programme"], { offset, max_chars: 2, expected_hash: first.hash.toUpperCase() });
      expect(next.value.length).toBeGreaterThan(0); expect(next.value.length).toBeLessThanOrEqual(2);
      chunks.push(next.value);
      if (next.next_offset === null) break;
      expect(next.next_offset).toBeGreaterThan(offset); offset = next.next_offset;
    }
    expect(chunks.join("")).toBe(programme);
    expect(read(["data", "programme"], { offset: 3, max_chars: 2 }).value).toBe('B"');
    expect(read(["data", "programme"], { offset: programme.length, expected_hash: first.hash })).toMatchObject({ value: "", next_offset: null });
    expect(() => read(["data", "programme"], { offset: 2, expected_hash: first.hash })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    expect(() => read(["data", "programme"], { offset: programme.length + 1 })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    writer.prepare("UPDATE list_items SET data_json=? WHERE id=''").run('{"programme":"new value"}');
    expect(() => read(["data", "programme"], { offset: 1, expected_hash: first.hash }))
      .toThrowError(expect.objectContaining({ code: "FIELD_CHANGED", field: "expected_hash", extra: { current_hash: digest("new value") } }));
  });

  it("keeps null, empty strings and equivalent-looking typed values distinct", () => {
    db.prepare("UPDATE list_items SET data_json=? WHERE id=''").run('{"nothing":null,"text":"null","empty":"","number":1,"digit":"1"}');
    const absent = read(["data", "nothing"]), text = read(["data", "text"]);
    expect(absent.value).toBe(text.value); expect(absent.hash).not.toBe(text.hash);
    expect(absent.value_type).toBe("null"); expect(text.value_type).toBe("string");
    expect(read(["data", "empty"])).toMatchObject({ value: "", length: 0, next_offset: null, hash: digest("") });
    expect(read(["data", "number"]).hash).not.toBe(read(["data", "digit"]).hash);
    db.prepare("UPDATE list_items SET data_json=NULL,resolution_json=NULL WHERE id=''").run();
    expect(read(["data"])).toMatchObject({ value: "null", value_type: "null", hash: digest(null) });
    expect(() => read(["data", "child"])).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND" }));
  });

  it.each(["data", "child_counts"] as const)("retains one snapshot for %s and its owner during an independent writer's move", selected => {
    if (selected === "child_counts") branch();
    const options = selected === "child_counts" ? { item_id: "I-branch" } : {};
    const path = selected === "child_counts" ? [selected] : [selected, "programme"];
    const before = selected === "child_counts" ? { total: 2, done: 1, remaining: 1 } : programme;
    const after = selected === "child_counts" ? { total: 2, done: 2, remaining: 0 } : "after move";
    db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES('L-new','field_isolation',?,'new owner',?)").run(directory, at);
    writer = openDb(database);
    const originalPrepare = db.prepare.bind(db); let updated = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const statement = originalPrepare(sql);
      if (/^\s*SELECT\b/i.test(sql) && /\blist_items\b/.test(sql)) {
        const originalGet = statement.get;
        statement.get = ((...params: unknown[]) => {
          const value = Reflect.apply(originalGet, statement, params);
          if (!updated && value !== undefined) {
            updated = true;
            writer!.transaction(() => {
              writer!.prepare("UPDATE lists SET ledger_id='L-new'").run();
              if (selected === "child_counts") writer!.prepare("UPDATE list_items SET status='done' WHERE id='I-pending'").run();
              else writer!.prepare("UPDATE list_items SET data_json=? WHERE id=''").run('{"programme":"after move"}');
            }).immediate();
          }
          return value;
        }) as typeof statement.get;
      }
      return statement;
    });
    expect(read(path, options)).toMatchObject({ ledger_id: "L-owner", value: typeof before === "string" ? before : JSON.stringify(before), hash: digest(before) });
    expect(updated).toBe(true);
    expect(writer.prepare("SELECT ledger_id FROM lists WHERE id=''").get()).toEqual({ ledger_id: "L-new" });
    expect(read(path, options)).toMatchObject({ ledger_id: "L-new", value: typeof after === "string" ? after : JSON.stringify(after), hash: digest(after) });
  });

  it("retains missing-item errors and validates bounded-read arguments", () => {
    expect(() => read(["content"], { item_id: "missing" })).toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND", field: "item_id" }));
    for (const max_chars of [0, 1, -1, 2.5, 40001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => read(["content"], { max_chars })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_CHARS" }));
    }
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => read(["content"], { offset })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    }
    expect(() => read([])).toThrowError(expect.objectContaining({ code: "INVALID_FIELD_PATH" }));
    expect(() => read(["content"], { expected_hash: "invalid" })).toThrowError(expect.objectContaining({ code: "INVALID_HASH" }));
  });
});
