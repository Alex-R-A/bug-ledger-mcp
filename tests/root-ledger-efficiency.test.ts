import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, ADDITIONS_19_TO_20,
  migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb, SCHEMA_VERSION, type Db,
} from "../src/db.js";
import { findLedgers, getListTree } from "../src/ops.js";

let directory: string, db: Db, writer: Db | undefined;
const ledger = "L-owner", at = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-root-scan-efficiency-")));
  db = openDb(join(directory, "fixture.db"));
  addLedger(ledger, "owner");
});
afterEach(() => {
  if (writer?.open) writer.close(); writer = undefined;
  if (db?.open) db.close();
  rmSync(directory, { recursive: true, force: true });
});

function addLedger(id: string, name = id, model = "fixture", status = "open", repo = directory, tags = "[]") {
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,creator_model,status,tags,created_at) VALUES(?,'efficiency',?,?,?,?,?,?)")
    .run(id, repo, name, model, status, tags, at);
}
function list(id: string, data: string | null = null, parent: string | null = null) {
  db.prepare("INSERT INTO lists(id,ledger_id,name,data_json,parent_item_id,created_by,created_at) VALUES(?,?,?,?,?,'fixture',?)")
    .run(id, ledger, id || "empty", data, parent, at);
}
function branch(id = "I-parent", child = "L-child", data = "null", content = "branch") {
  list("L-root"); list(child, null, id);
  db.prepare(`INSERT INTO list_items(id,list_id,kind,content,data_json,position,status,child_list_id,created_by,created_at)
    VALUES(?,'L-root','list',?,?,1000,NULL,?,'fixture',?)`).run(id, content, data, child, at);
}
function tasks(listId: string, count: number) {
  const insert = db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at)
    VALUES(?,?,'task','task',?,'pending','fixture',?)`);
  for (let index = 0; index < count; index++) insert.run(`I-${index}`, listId, (index + 1) * 1000, at);
}
function rootEntry(id: string, data: unknown = null, parent: string | null = null, parentList: string | null = null, depth = 0) {
  return { entry_kind: "list", depth, list: { list_id: id, name: id || "empty", data, assigned_to: null,
    parent_item_id: parent, created_by: "fixture", created_at: at, revision: 1, parent_list_id: parentList,
    counts: { total: 0, done: 0, remaining: 0 } } };
}

function trace(onList?: (row: Record<string, unknown>) => void, onLedger?: (row: Record<string, unknown>) => void) {
  const stats = { roots: 0, rootDataUnits: 0, parentPayloads: 0, ledgerPayloads: 0, active: 0 };
  const original = db.prepare;
  const account = (value: unknown) => {
    if (value === null || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (Object.hasOwn(row, "parent_item_id") && Object.hasOwn(row, "data_json")) {
      stats.roots++;
      if (typeof row.data_json === "string") stats.rootDataUnits += row.data_json.length;
      onList?.(row);
    }
    if (Object.hasOwn(row, "child_list_id") && row.id === "I-parent") stats.parentPayloads++;
    if (Object.hasOwn(row, "creator_model") && Object.hasOwn(row, "repo_path")) stats.ledgerPayloads++;
    if (Object.hasOwn(row, "id") && Object.hasOwn(row, "name") && Object.hasOwn(row, "created_at")
      && !Object.hasOwn(row, "parent_item_id") && !Object.hasOwn(row, "child_list_id")) onLedger?.(row);
  };
  db.prepare = ((sql: string) => {
    const statement = Reflect.apply(original, db, [sql]) as ReturnType<Db["prepare"]>;
    const get = statement.get, all = statement.all, iterate = statement.iterate;
    statement.get = ((...params: unknown[]) => {
      const row = Reflect.apply(get, statement, params); account(row); return row;
    }) as typeof statement.get;
    statement.all = ((...params: unknown[]) => {
      const rows = Reflect.apply(all, statement, params) as unknown[]; rows.forEach(account); return rows;
    }) as typeof statement.all;
    statement.iterate = ((...params: unknown[]) => {
      const rows = Reflect.apply(iterate, statement, params) as IterableIterator<unknown>;
      return (function* () {
        stats.active++;
        try { for (const row of rows) { account(row); yield row; } }
        finally { stats.active--; }
      })();
    }) as typeof statement.iterate;
    return statement;
  }) as Db["prepare"];
  return { stats, restore: () => { db.prepare = original; } };
}

describe("root-list hydration follows the returned traversal", () => {
  it("loads only the first returned and first omitted root with maximum valid data", () => {
    const data = JSON.stringify({ payload: "x".repeat(39986) }); expect(data.length).toBe(40000);
    db.transaction(() => { for (let i = 0; i < 501; i++) list(`L-${String(i).padStart(4, "0")}`, data); })();
    const tracked = trace(), result = getListTree(db, { ledger_id: ledger, max_chars: 1000 }); tracked.restore();
    const expected = rootEntry("L-0000", JSON.parse(data));
    expect(result).toEqual({ ledger_id: ledger, root_list_id: null, max_chars: 1000, entry_limit: 500,
      serialized_entry_chars: JSON.stringify(expected).length, returned: 1, truncated: true, truncated_reason: "max_chars",
      truncated_at: { entry_kind: "list", subject_id: "L-0001", list_id: "L-0001", depth: 0 }, entries: [expected] });
    expect(tracked.stats.roots).toBe(2); expect(tracked.stats.rootDataUnits).toBe(80000); expect(tracked.stats.active).toBe(0);
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE lists SET assigned_to='after read' WHERE id='L-0000'").run().changes).toBe(1);
  });

  it("closes the root iterator and transaction after a selected payload fails", () => {
    list("L-first", "broken"); list("L-second");
    const tracked = trace();
    expect(() => getListTree(db, { ledger_id: ledger })).toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "data" }));
    tracked.restore();
    expect(tracked.stats.roots).toBe(1); expect(tracked.stats.active).toBe(0); expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE lists SET data_json=NULL WHERE id='L-first'").run().changes).toBe(1);
  });

  it("retains the original snapshot while an independent writer updates an unread root", () => {
    list("L-first", '{"version":"original"}'); list("L-second", '{"version":"original"}');
    writer = openDb(join(directory, "fixture.db"));
    let changed = false;
    const tracked = trace(row => {
      if (!changed && row.id === "L-first") {
        changed = true; writer!.prepare("UPDATE lists SET data_json='{}' WHERE id='L-second'").run();
      }
    });
    const result = getListTree(db, { ledger_id: ledger }); tracked.restore();
    expect(changed).toBe(true);
    expect(result.entries).toEqual([rootEntry("L-first", { version: "original" }), rootEntry("L-second", { version: "original" })]);
    expect(writer.prepare("SELECT data_json FROM lists WHERE id='L-second'").get()).toEqual({ data_json: "{}" });
    expect(tracked.stats.active).toBe(0);
  });

  it("does not reload the parent payload while returning a normal nested tree", () => {
    branch("I-parent", "L-child", JSON.stringify({ payload: "x".repeat(39986) }), "y".repeat(40000));
    const tracked = trace(), result = getListTree(db, { ledger_id: ledger, max_chars: 200000 }); tracked.restore();
    expect(result.entries).toHaveLength(3);
    expect(result.entries[2]).toEqual(rootEntry("L-child", null, "I-parent", "L-root", 2));
    expect(tracked.stats.parentPayloads).toBe(1);
  });

  it("reads a selected nested root without loading its unreturned parent's data", () => {
    branch("I-parent", "L-child", "malformed legacy JSON", "y".repeat(40000));
    const tracked = trace(), result = getListTree(db, { ledger_id: ledger, root_list_id: "L-child" }); tracked.restore();
    expect(result.entries).toEqual([rootEntry("L-child", null, "I-parent", "L-root")]);
    expect(tracked.stats.parentPayloads).toBe(0);
  });

  it("preserves empty parent IDs and the stored parent address when it differs from traversal", () => {
    branch("", "");
    expect(getListTree(db, { ledger_id: ledger, root_list_id: "" }).entries).toEqual([rootEntry("", null, "", "L-root")]);
    list("L-actual-parent");
    db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at)
      VALUES('I-other','L-actual-parent','task','other',1000,'pending','fixture',?)`).run(at);
    db.prepare("UPDATE lists SET parent_item_id='I-other' WHERE id=''").run();
    const result = getListTree(db, { ledger_id: ledger });
    expect(result.entries.find(entry => entry.entry_kind === "list" && entry.list.list_id === ""))
      .toEqual(rootEntry("", null, "I-other", "L-actual-parent", 2));
  });

  it("retains missing-parent and missing-owning-list errors", () => {
    branch(); db.prepare("UPDATE lists SET parent_item_id='I-missing' WHERE id='L-child'").run();
    expect(() => getListTree(db, { ledger_id: ledger, root_list_id: "L-child" }))
      .toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND", field: "item_id" }));
    db.pragma("foreign_keys=OFF");
    try { db.prepare("UPDATE list_items SET list_id='L-missing' WHERE id='I-parent'").run(); }
    finally { db.pragma("foreign_keys=ON"); }
    db.prepare("UPDATE lists SET parent_item_id='I-parent' WHERE id='L-child'").run();
    expect(() => getListTree(db, { ledger_id: ledger, root_list_id: "L-child" }))
      .toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND", field: "item_id" }));
    expect(db.inTransaction).toBe(false);
  });
});

describe("tree entry limits exclude omitted payloads", () => {
  it.each(["broken", '{"value":1e400}'])("does not parse omitted root data %s", data => {
    db.transaction(() => {
      for (let index = 0; index < 501; index++) list(`L-${String(index).padStart(3, "0")}`, index === 500 ? data : null);
    })();
    const result = getListTree(db, { ledger_id: ledger, max_chars: Number.MAX_SAFE_INTEGER });
    expect(result).toMatchObject({ returned: 500, truncated: true, truncated_reason: "entry_limit",
      truncated_at: { entry_kind: "list", subject_id: "L-500", list_id: "L-500", depth: 0 } });
    expect(result.entries.at(-1)).toMatchObject({ entry_kind: "list", list: { list_id: "L-499" } });
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE lists SET data_json=NULL WHERE id='L-500'").run().changes).toBe(1);
  });

  it.each(["broken", '{"value":1e400}'])("does not parse omitted item data %s", data => {
    list("L-root"); db.transaction(() => tasks("L-root", 500))();
    db.prepare("UPDATE list_items SET data_json=? WHERE id='I-499'").run(data);
    const result = getListTree(db, { ledger_id: ledger, root_list_id: "L-root", max_chars: Number.MAX_SAFE_INTEGER });
    expect(result).toMatchObject({ returned: 500, truncated: true, truncated_reason: "entry_limit",
      truncated_at: { entry_kind: "item", subject_id: "I-499", list_id: "L-root", depth: 1 } });
    expect(result.entries[0]).toMatchObject({ list: { counts: { total: 500, done: 0, remaining: 500 } } });
    expect(result.entries.at(-1)).toMatchObject({ entry_kind: "item", item: { item_id: "I-498" } });
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE list_items SET data_json=NULL WHERE id='I-499'").run().changes).toBe(1);
  });

  it.each(["broken", '{"value":1e400}'])("does not parse omitted child-list data %s", data => {
    list("L-root");
    db.transaction(() => {
      tasks("L-root", 498); list("L-child", data, "I-link");
      db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,child_list_id,created_by,created_at)
        VALUES('I-link','L-root','list','child',499000,'L-child','fixture',?)`).run(at);
    })();
    const result = getListTree(db, { ledger_id: ledger, max_chars: Number.MAX_SAFE_INTEGER });
    expect(result).toMatchObject({ returned: 500, truncated: true, truncated_reason: "entry_limit",
      truncated_at: { entry_kind: "list", subject_id: "L-child", list_id: "L-child", depth: 2 } });
    expect(result.entries.at(-1)).toMatchObject({ entry_kind: "item", item: { item_id: "I-link", child_list_id: "L-child" } });
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE lists SET data_json=NULL WHERE id='L-child'").run().changes).toBe(1);
  });

  it("still validates the 500th entry and returns exactly 500 healthy entries without truncation", () => {
    list("L-root"); db.transaction(() => tasks("L-root", 499))();
    db.prepare("UPDATE list_items SET data_json=? WHERE id='I-498'").run('{"value":1e400}');
    expect(() => getListTree(db, { ledger_id: ledger, root_list_id: "L-root", max_chars: Number.MAX_SAFE_INTEGER }))
      .toThrowError(expect.objectContaining({ code: "UNREPRESENTABLE_JSON_NUMBER", field: "data" }));
    expect(db.inTransaction).toBe(false);
    db.prepare("UPDATE list_items SET data_json=NULL WHERE id='I-498'").run();
    const result = getListTree(db, { ledger_id: ledger, root_list_id: "L-root", max_chars: Number.MAX_SAFE_INTEGER });
    expect(result).toMatchObject({ returned: 500, truncated: false, truncated_reason: null, truncated_at: null });
    expect(result.entries.at(-1)).toMatchObject({ entry_kind: "item", item: { item_id: "I-498" } });
  });

  it("keeps the soft-budget first-entry exception and candidate validation", () => {
    list("L-first"); list("L-second", '{"value":1e400}');
    expect(() => getListTree(db, { ledger_id: ledger, max_chars: 1 }))
      .toThrowError(expect.objectContaining({ code: "UNREPRESENTABLE_JSON_NUMBER", field: "data" }));
    expect(db.inTransaction).toBe(false);
    db.prepare("UPDATE lists SET data_json=NULL WHERE id='L-second'").run();
    const result = getListTree(db, { ledger_id: ledger, max_chars: 1 });
    expect(result).toMatchObject({ returned: 1, truncated: true, truncated_reason: "max_chars",
      truncated_at: { entry_kind: "list", subject_id: "L-second", list_id: "L-second", depth: 0 } });
    expect(result.serialized_entry_chars).toBeGreaterThan(1);
  });

  it.each([undefined, "L-root"])("retains whole-scope cycle preflight for root %s", rootListId => {
    list("L-root");
    db.transaction(() => {
      tasks("L-root", 499);
      db.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,child_list_id,created_by,created_at)
        VALUES('I-cycle','L-root','list','cycle',500000,'L-root','fixture',?)`).run(at);
    })();
    expect(() => getListTree(db, { ledger_id: ledger, root_list_id: rootListId, max_chars: Number.MAX_SAFE_INTEGER }))
      .toThrowError(expect.objectContaining({ code: "LIST_CYCLE" }));
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("UPDATE list_items SET content='after read' WHERE id='I-cycle'").run().changes).toBe(1);
  });
});

describe("ledger discovery retains semantics without off-page payloads", () => {
  it("pages mixed timezone spellings by instant, using the ID to break ties", () => {
    addLedger("L-older", "mixed older", "fixture");
    addLedger("L-newer-a", "mixed newer", "fixture");
    addLedger("L-newer-b", "mixed tied", "fixture");
    const setTime = db.prepare("UPDATE ledgers SET created_at=? WHERE id=?");
    setTime.run("2026-01-01T10:00:00+02:00", "L-older");
    setTime.run("2026-01-01T09:00:00Z", "L-newer-a");
    setTime.run("2026-01-01T10:00:00+0100", "L-newer-b");
    const args = { limit: 1, name_fragment: "mixed" };
    const first = findLedgers(db, args);
    const next = findLedgers(db, { ...args, cursor: first.next_cursor! });
    const last = findLedgers(db, { ...args, cursor: next.next_cursor! });
    expect([first, next, last].flatMap(page => page.ledgers.map(ledger => ledger.ledger_id))).toEqual(["L-newer-b", "L-newer-a", "L-older"]);
    expect(last).toMatchObject({ total: 3, next_cursor: null });
    expect(last.ledgers[0].created_at).toBe("2026-01-01T10:00:00+02:00");
  });

  it("keeps exact totals and native cursor bytes while hydrating a bounded page", () => {
    const model = "m".repeat(40000);
    db.transaction(() => { for (let i = 0; i < 40; i++) addLedger(`L-${String(i).padStart(4, "0")}`, `audit-${i}`, model); })();
    const tracked = trace(), first = findLedgers(db, { limit: 2 }); tracked.restore();
    expect(first).toMatchObject({ total: 41, returned: 2 });
    expect(first.ledgers.map(row => row.ledger_id)).toEqual([ledger, "L-0039"]);
    expect(tracked.stats.ledgerPayloads).toBeLessThanOrEqual(3);
    const scope = JSON.stringify({ project_key: null, status: null, dir: null, name_fragment: null, tags: [], order: "instant" });
    expect(first.next_cursor).toBe(Buffer.from(JSON.stringify({ version: 1, scope, before_created_at: at, before_id: "L-0039" })).toString("base64url"));
    const secondTrace = trace(), second = findLedgers(db, { limit: 2, cursor: first.next_cursor! }); secondTrace.restore();
    expect(second).toMatchObject({ total: 41, returned: 2 });
    expect(second.ledgers.map(row => row.ledger_id)).toEqual(["L-0038", "L-0037"]);
    expect(secondTrace.stats.ledgerPayloads).toBeLessThanOrEqual(3);
  });

  it("keeps Unicode name, directory, status and normalized tag filters together", () => {
    const repo = join(directory, "repo"), other = join(directory, "other"); mkdirSync(repo); mkdirSync(other);
    addLedger("L-match", "CAF\u00c9 match", "m".repeat(40000), "open", repo, '["needs_review"]');
    addLedger("L-closed", "CAF\u00c9 match closed", "model", "closed", repo, '["needs_review"]');
    addLedger("L-other", "CAF\u00c9 match other", "model", "open", other, '["needs_review"]');
    addLedger("L-missing-tag", "CAF\u00c9 match missing", "model", "open", repo);
    const result = findLedgers(db, { project_key: "efficiency", dir: repo, status: "open", tags: ["Needs Review"], name_fragment: "caf\u00e9 match", limit: 1 });
    expect(result).toMatchObject({ total: 1, returned: 1, next_cursor: null,
      ledgers: [{ ledger_id: "L-match", name: "CAF\u00c9 match", tags: ["needs_review"] }] });
    expect(result.ledgers[0].creator_model).toBe("m".repeat(40000));
    db.prepare("UPDATE ledgers SET tags='invalid' WHERE id='L-match'").run();
    expect(() => findLedgers(db, { status: "open", tags: ["needs_review"], name_fragment: "absent" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY", field: "tags", extra: { ledger_id: "L-match" } }));
  });

  it("keeps one snapshot when page hydration follows the metadata scan", () => {
    addLedger("L-z", "original"); addLedger("L-a", "other");
    writer = openDb(join(directory, "fixture.db"));
    let changed = false;
    const tracked = trace(undefined, row => {
      if (!changed && row.id === "L-z") {
        changed = true; writer!.prepare("UPDATE ledgers SET name='changed' WHERE id='L-z'").run();
      }
    });
    try {
      const first = findLedgers(db, { name_fragment: "original", limit: 1 });
      expect(first).toMatchObject({ total: 1, ledgers: [{ ledger_id: "L-z", name: "original" }] });
    } finally { tracked.restore(); }
    expect(changed).toBe(true);
    expect(writer.prepare("SELECT name FROM ledgers WHERE id='L-z'").get()).toEqual({ name: "changed" });
  });

  it("uses native database order for UTF-16 ledger keys", () => {
    db.close();
    const path = join(directory, "utf16.db"), raw = new Database(path);
    try {
      raw.pragma("encoding='UTF-16le'");
      raw.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      raw.exec(ADDITIONS_13_TO_14); raw.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(raw);
      raw.exec(ADDITIONS_16_TO_17); raw.exec(ADDITIONS_17_TO_18);
      raw.pragma("foreign_keys=OFF");
      migrateQueueItemsToParking(raw); raw.exec(ADDITIONS_18_TO_19); raw.exec(ADDITIONS_19_TO_20);
      raw.pragma("foreign_keys=ON"); raw.pragma(`user_version=${SCHEMA_VERSION}`);
    } finally { raw.close(); }
    db = openDb(path, { initialize: false });
    for (const id of ["L-\uE000", "L-\u{10000}", "L-a"]) addLedger(id, id);
    const expected = (db.prepare("SELECT id FROM ledgers ORDER BY created_at DESC,id DESC").all() as { id: string }[]).map(row => row.id);
    const found: string[] = []; let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = findLedgers(db, { limit: 1, cursor }); found.push(result.ledgers[0].ledger_id);
      if (page < 2) { expect(result.next_cursor).not.toBeNull(); cursor = result.next_cursor!; }
      else expect(result.next_cursor).toBeNull();
    }
    expect(found).toEqual(expected);
  });
});
