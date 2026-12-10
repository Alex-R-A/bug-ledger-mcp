import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, SCHEMA_VERSION,
  migrateDuplicateEdgesToUid, openDb, type Db,
} from "../src/db.js";
import {
  assignListItems, getListItem, listItems, listWorkHistory, moveListItem, readListItemField,
  removeList, removeListItem, reopenListItems, setListItemsDone,
} from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { readBugField } from "../src/bug-fields.js";
import { LedgerError } from "../src/util.js";

let directory: string, db: Db | undefined;
const ledger = "L-numeric", root = "L-root", actor = "reviewer";
const at = "2020-01-01T00:00:00.000Z", completedAt = "2020-01-02T00:00:00.000Z";
const unsafePosition = 9007199254740993n;

beforeEach(() => { directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-numeric-history-"))); });
afterEach(() => {
  if (db?.open) db.close();
  db = undefined;
  rmSync(directory, { recursive: true, force: true });
});

function container(connection: Db, id = root, data: string | null = null) {
  connection.prepare("INSERT INTO lists(id,ledger_id,name,data_json,created_by,created_at) VALUES(?,?,?,?,?,?)")
    .run(id, ledger, id, data, "original creator", at);
}
function item(connection: Db, id: string, options: {
  data?: string | null; resolution?: string | null; position?: number | bigint;
  status?: "pending" | "done"; list_id?: string;
} = {}) {
  const done = options.status === "done";
  connection.prepare(`INSERT INTO list_items
    (id,list_id,kind,content,data_json,position,status,resolution_json,created_by,created_at,completed_by,completed_at)
    VALUES(?,?,'task','Preserved instructions',?,?,?,?,?,?,?,?)`)
    .run(id, options.list_id ?? root, options.data ?? null, options.position ?? 1000, options.status ?? "pending",
      options.resolution ?? null, "original creator", at, done ? "original worker" : null, done ? completedAt : null);
}
function seed(connection: Db) {
  connection.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
    .run(ledger, "numeric_history", directory, "preserved audit", at);
  container(connection);
}
function fresh(setup: (connection: Db) => void = () => {}) {
  db = openDb(join(directory, "current.db")); seed(db); setup(db); return db;
}
async function copied(version: 13 | 17, setup: (connection: Db) => void) {
  const sourcePath = join(directory, `source-v${version}.db`), destination = join(directory, "upgraded.db");
  const source = new Database(sourcePath);
  try {
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    if (version === 17) {
      source.exec(ADDITIONS_13_TO_14); source.exec(ADDITIONS_14_TO_15);
      migrateDuplicateEdgesToUid(source); source.exec(ADDITIONS_16_TO_17);
      source.pragma("user_version=17");
    }
    seed(source); setup(source);
    expect(source.prepare("SELECT * FROM work_events").all()).toEqual([]);
  } finally { source.close(); }
  const bytes = readFileSync(sourcePath);
  const result = await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true });
  expect(result).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION });
  expect(readFileSync(sourcePath)).toEqual(bytes);
  db = openDb(destination, { initialize: false });
  expect(db.prepare("SELECT * FROM work_events").all()).toEqual([]);
  return { connection: db, sourcePath, bytes };
}
function state(connection: Db) {
  return ["ledgers", "bugs", "lists", "list_items", "work_events", "bug_events", "sqlite_sequence"].map(table => ({ table,
    rows: connection.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).raw().safeIntegers(true).all(),
  }));
}
function rejected(connection: Db, operation: () => unknown, field: string, identity: Record<string, unknown>,
  code = "UNREPRESENTABLE_JSON_NUMBER") {
  const before = state(connection); let failure: unknown;
  try { operation(); } catch (error) { failure = error; }
  expect(state(connection)).toEqual(before);
  expect(failure).toBeInstanceOf(LedgerError);
  expect(failure).toMatchObject({ code, field, retry: "manual_decision", extra: expect.objectContaining(identity) });
  expect(connection.inTransaction).toBe(false);
}

describe("legacy JSON cannot be erased through a lossy work snapshot", () => {
  it.each([13, 17] as const)("preserves copied schema-%s data when removal would replace an overflow with null", async version => {
    const raw = ' { "programme" : "original", "n" : 1e400 } ';
    const { connection, sourcePath, bytes } = await copied(version, source => item(source, "I-bad", { data: raw }));
    rejected(connection, () => removeListItem(connection, { item_id: "I-bad", actor_id: actor }), "data",
      { list_id: root, item_id: "I-bad" });
    expect(connection.prepare("SELECT data_json FROM list_items WHERE id='I-bad'").get()).toEqual({ data_json: raw });
    expect(readFileSync(sourcePath)).toEqual(bytes);
  });

  it.each([13, 17] as const)("preserves copied schema-%s resolution and completion attribution on rejected reopen", async version => {
    const raw = ' { "result" : [1, { "value" : 1e400 }] } ';
    const { connection, sourcePath, bytes } = await copied(version, source => item(source, "I-bad", { status: "done", resolution: raw }));
    rejected(connection, () => reopenListItems(connection, { item_ids: ["I-bad"], actor_id: actor }), "resolution",
      { list_id: root, item_id: "I-bad" });
    expect(connection.prepare("SELECT resolution_json,status,completed_by,completed_at FROM list_items WHERE id='I-bad'").get())
      .toEqual({ resolution_json: raw, status: "done", completed_by: "original worker", completed_at: completedAt });
    expect(readFileSync(sourcePath)).toEqual(bytes);
  });

  it.each(["1e400", "1e-400", "9007199254740993", "1.0000000000000000000001", "-0"])(
    "rejects selected legacy numeric value %s rather than returning a changed typed hash", number => {
      const raw = `{"programme":"intact","n":${number}}`;
      const connection = fresh(current => item(current, "I-bad", { data: raw }));
      rejected(connection, () => readListItemField(connection, { item_id: "I-bad", field_path: ["data", "n"] }), "data",
        { list_id: root, item_id: "I-bad" });
      expect(connection.prepare("SELECT data_json FROM list_items WHERE id='I-bad'").get()).toEqual({ data_json: raw });
    },
  );

  it("rejects unsafe numbers in a selected array root and preserves the exact stored value", () => {
    const raw = '["original", {"values":[1,1e400]}]';
    const connection = fresh(current => item(current, "I-bad", { data: raw }));
    rejected(connection, () => readListItemField(connection, { item_id: "I-bad", field_path: ["data"] }), "data",
      { list_id: root, item_id: "I-bad" });
  });

  it("keeps unrelated intact selected fields readable without changing the unsafe JSON", () => {
    const connection = fresh(current => item(current, "I-bad", {
      data: '{"programme":"intact"}', resolution: '{"n":1e400}', status: "done",
    }));
    const before = state(connection);
    expect(readListItemField(connection, { item_id: "I-bad", field_path: ["data", "programme"] }))
      .toMatchObject({ value: "intact", value_type: "string", next_offset: null });
    expect(readListItemField(connection, { item_id: "I-bad", field_path: ["content"] }))
      .toMatchObject({ value: "Preserved instructions", value_type: "string" });
    expect(state(connection)).toEqual(before);
  });

  it("does not erase unsafe empty-list data", () => {
    const connection = fresh(); connection.prepare("UPDATE lists SET data_json=? WHERE id=?").run('{"n":1e400}', root);
    rejected(connection, () => removeList(connection, { list_id: root, actor_id: actor }), "data",
      { ledger_id: ledger, list_id: root });
  });

  it("rolls back a structural removal when its child-list snapshot is unrepresentable", () => {
    const connection = fresh(current => {
      container(current, "L-child", '{"n":1e400}');
      current.prepare("UPDATE lists SET parent_item_id='I-parent' WHERE id='L-child'").run();
      current.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,created_by,created_at,child_list_id)
        VALUES('I-parent',?,'list','branch',1000,'creator',?,'L-child')`).run(root, at);
    });
    rejected(connection, () => removeListItem(connection, { item_id: "I-parent", actor_id: actor }), "data",
      { ledger_id: ledger, list_id: "L-child" });
  });

  it("rolls back earlier reopened items and inserted history when a later resolution is unsafe", () => {
    const connection = fresh(current => {
      item(current, "I-good", { status: "done", resolution: '{"n":1.5}' });
      item(current, "I-bad", { status: "done", resolution: '{"n":1e400}', position: 2000 });
    });
    rejected(connection, () => reopenListItems(connection, { item_ids: ["I-good", "I-bad"], actor_id: actor }), "resolution",
      { list_id: root, item_id: "I-bad" });
  });

  it.each(["complete", "assign"] as const)("rolls back an entire %s batch if a later before-snapshot is unsafe", action => {
    const connection = fresh(current => {
      item(current, "I-good", { data: '{"n":1.5}' });
      item(current, "I-bad", { data: '{"n":1e400}', position: 2000 });
    });
    rejected(connection, () => action === "complete"
      ? setListItemsDone(connection, { item_ids: ["I-good", "I-bad"], actor_id: actor, resolution: { checked: true } })
      : assignListItems(connection, { item_ids: ["I-good", "I-bad"], actor_id: actor, assigned_to: "worker" }),
    "data", { list_id: root, item_id: "I-bad" });
  });

  it("retains ordinary finite values and equivalent decimal/scientific spellings in a successful removal snapshot", () => {
    const raw = '{"fraction":1.5,"large":1e20,"equivalent":1.50,"exponent":10.000e-1,"hundred":1e+2,"empty":null}';
    const connection = fresh(current => item(current, "I-good", { data: raw }));
    expect(removeListItem(connection, { item_id: "I-good", actor_id: actor })).toEqual({ removed: true });
    const history = listWorkHistory(connection, { ledger_id: ledger, item_id: "I-good" });
    expect(history.events).toHaveLength(1);
    expect(history.events[0]).toMatchObject({ event_type: "removed", old_value: { item_id: "I-good",
      data: { fraction: 1.5, large: 1e20, equivalent: 1.5, exponent: 1, hundred: 100, empty: null }, resolution: null } });
  });
});

function selectedReader(kind: "item" | "bug", raw: string) {
  const connection = fresh(current => {
    if (kind === "item") item(current, "I-selected", { data: raw });
    else current.prepare(`INSERT INTO bugs
      (ledger_id,seq,uid,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,
        severity,confidence,categories,reporter_actor,created_at)
      VALUES(?,1,'numeric-report','Numeric report','path','invariant','failure','evidence',?,'fix','low','high','[]','finder',?)`)
      .run(ledger, raw, at);
  });
  const field = kind === "item" ? "data" : "reproduction";
  const identity = kind === "item" ? { list_id: root, item_id: "I-selected" } : { ledger_id: ledger, bug_id: "B-001" };
  const responseIdentity = kind === "item" ? { ledger_id: ledger, item_id: "I-selected" } : { ledger_id: ledger, bug_id: "B-001" };
  const read = (path: string[], options: { offset?: number; max_chars?: number; expected_hash?: string } = {}) => kind === "item"
    ? readListItemField(connection, { item_id: "I-selected", field_path: [field, ...path], ...options })
    : readBugField(connection, { ledger_id: ledger, bug_id: "B-001", field_path: [field, ...path], ...options });
  const update = (value: string) => kind === "item"
    ? connection.prepare("UPDATE list_items SET data_json=? WHERE id='I-selected'").run(value)
    : connection.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=? AND seq=1").run(value, ledger);
  return { connection, field, identity, responseIdentity, read, update };
}
const typedHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

describe("selected numeric validation follows the requested subtree", () => {
  it.each(["item", "bug"] as const)("reads intact %s siblings without leaking or validating unrelated unsafe numbers", kind => {
    const raw = '{"programme":"intact","safe":{"count":7,"text":"kept"},"unsafe":{"overflow":1e400,"underflow":1e-400,"integer":9007199254740993,"zero":-0}}';
    const { connection, field, identity, responseIdentity, read, update } = selectedReader(kind, raw);
    const before = state(connection), hash = typedHash("intact");
    expect(read(["programme"], { max_chars: 3 })).toEqual({ ...responseIdentity,
      value_type: "string", value: "int", length: 6, hash, offset: 0, next_offset: 3 });
    expect(state(connection)).toEqual(before);
    update(raw.replace("1e400", "2e400"));
    const afterUnrelatedUpdate = state(connection);
    expect(read(["programme"], { max_chars: 3, offset: 3, expected_hash: hash })).toEqual({ ...responseIdentity,
      value_type: "string", value: "act", length: 6, hash, offset: 3, next_offset: null });
    const safe = { count: 7, text: "kept" }, encoded = JSON.stringify(safe);
    expect(read(["safe"])).toEqual({ ...responseIdentity, value_type: "object", value: encoded,
      length: encoded.length, hash: typedHash(safe), offset: 0, next_offset: null });
    for (const path of [["unsafe", "overflow"], ["unsafe", "underflow"], ["unsafe", "integer"], ["unsafe", "zero"], ["unsafe"], []]) {
      rejected(connection, () => read(path), field, identity);
    }
    for (const path of [["missing"], ["safe", "missing"], ["unsafe", "overflow", "source"], ["unsafe", "overflow", "value"], ["unsafe", "overflow", "toJSON"]]) {
      expect(() => read(path)).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", field: "field_path" }));
    }
    if (kind === "item") {
      rejected(connection, () => getListItem(connection, { item_id: "I-selected" }), field, identity);
      rejected(connection, () => removeListItem(connection, { item_id: "I-selected", actor_id: actor }), field, identity);
    }
    expect(state(connection)).toEqual(afterUnrelatedUpdate);
  });

  it.each(["item", "bug"] as const)("reads an intact %s array member but refuses its unsafe sibling or containing array", kind => {
    const raw = '{"rows":[{"programme":"array intact"},1e400]}';
    const { connection, field, identity, responseIdentity, read } = selectedReader(kind, raw);
    const before = state(connection), text = "array intact";
    expect(read(["rows", "0", "programme"])).toEqual({ ...responseIdentity, value_type: "string", value: text,
      length: text.length, hash: typedHash(text), offset: 0, next_offset: null });
    rejected(connection, () => read(["rows", "1"]), field, identity);
    rejected(connection, () => read(["rows"]), field, identity);
    expect(() => read(["rows", "length"])).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", field: "field_path" }));
    expect(() => read(["rows", "1", "source"])).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", field: "field_path" }));
    expect(() => read(["rows", "1", "toJSON"])).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", field: "field_path" }));
    expect(state(connection)).toEqual(before);
  });
});

describe("unsafe legacy ordering values remain intact", () => {
  it.each([unsafePosition, -unsafePosition])("rejects removal of copied exact SQLite position %s without rounding its evidence", async position => {
    const { connection, sourcePath, bytes } = await copied(17, source => item(source, "I-bad", { position }));
    const before = state(connection);
    expect(getListItem(connection, { item_id: "I-bad" }).item).toMatchObject({ item_id: "I-bad", content: "Preserved instructions" });
    expect(connection.prepare("SELECT position FROM list_items WHERE id='I-bad'").safeIntegers(true).get()).toEqual({ position });
    expect(state(connection)).toEqual(before);
    rejected(connection, () => removeListItem(connection, { item_id: "I-bad", actor_id: actor }), "position",
      { ledger_id: ledger, list_id: root, item_id: "I-bad" }, "UNREPRESENTABLE_HISTORY_POSITION");
    expect(readFileSync(sourcePath)).toEqual(bytes);
  });

  it("keeps exact large-position pagination usable while refusing a destructive snapshot", () => {
    const connection = fresh(current => {
      item(current, "I-first", { position: unsafePosition });
      item(current, "I-second", { position: unsafePosition + 1n });
    });
    const before = state(connection), first = listItems(connection, { list_id: root, limit: 1 });
    expect(first.items.map(row => row.item_id)).toEqual(["I-first"]); expect(first.next_cursor).not.toBeNull();
    expect(listItems(connection, { list_id: root, limit: 1, cursor: first.next_cursor! }))
      .toMatchObject({ items: [{ item_id: "I-second" }], next_cursor: null });
    expect(state(connection)).toEqual(before);
  });

  it("rolls back source and target renumbering when the moved item's before-position cannot be retained", () => {
    const connection = fresh(current => {
      container(current, "L-target");
      item(current, "I-source-neighbor", { position: 50 });
      item(current, "I-bad", { position: unsafePosition });
      item(current, "I-target-first", { list_id: "L-target", position: 11 });
      item(current, "I-target-last", { list_id: "L-target", position: 33 });
    });
    rejected(connection, () => moveListItem(connection, {
      item_id: "I-bad", actor_id: actor, source_list_id: root, target_list_id: "L-target",
      expected_source_revision: 1, expected_target_revision: 1, before_item_id: "I-target-last",
    }), "position", { ledger_id: ledger, list_id: "L-target", item_id: "I-bad" }, "UNREPRESENTABLE_HISTORY_POSITION");
    expect(connection.prepare("SELECT position FROM list_items WHERE id='I-bad'").safeIntegers(true).get())
      .toEqual({ position: unsafePosition });
  });

  it.each([1000, 1.5])("keeps the ordinary stored position %s unchanged in public removal history", position => {
    const connection = fresh(current => item(current, "I-good", { position }));
    expect(removeListItem(connection, { item_id: "I-good", actor_id: actor })).toEqual({ removed: true });
    const history = listWorkHistory(connection, { ledger_id: ledger, item_id: "I-good" });
    expect(history.events).toHaveLength(1);
    expect(history.events[0]).toMatchObject({ event_type: "removed", old_value: { item_id: "I-good", position } });
  });
});

describe("list deletion preserves exact legacy revisions", () => {
  const unsafeRevision = 9007199254740993n;
  function child(connection: Db, revision: number | bigint) {
    container(connection, "L-child");
    connection.prepare("UPDATE lists SET revision=?,parent_item_id='I-parent' WHERE id='L-child'").run(revision);
    connection.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,created_by,created_at,child_list_id)
      VALUES('I-parent',?,'list','branch',1000,'creator',?,'L-child')`).run(root, at);
    item(connection, "I-neighbor", { position: 50 });
  }

  it("rejects deleting a copied schema-13 root rather than retaining a rounded revision", async () => {
    const { connection, sourcePath, bytes } = await copied(13, source => {
      source.prepare("UPDATE lists SET revision=? WHERE id=?").run(unsafeRevision, root);
    });
    rejected(connection, () => removeList(connection, { list_id: root, actor_id: actor }), "revision",
      { ledger_id: ledger, list_id: root }, "UNREPRESENTABLE_HISTORY_REVISION");
    expect(connection.prepare("SELECT revision FROM lists WHERE id=?").safeIntegers(true).get(root))
      .toEqual({ revision: unsafeRevision });
    expect(readFileSync(sourcePath)).toEqual(bytes);
  });

  it("rolls back a copied schema-17 child removal and its preceding item event when the child revision is unsafe", async () => {
    const { connection, sourcePath, bytes } = await copied(17, source => child(source, unsafeRevision));
    rejected(connection, () => removeListItem(connection, { item_id: "I-parent", actor_id: actor }), "revision",
      { ledger_id: ledger, list_id: "L-child" }, "UNREPRESENTABLE_HISTORY_REVISION");
    expect(connection.prepare("SELECT revision FROM lists WHERE id='L-child'").safeIntegers(true).get())
      .toEqual({ revision: unsafeRevision });
    expect(connection.prepare("SELECT revision FROM lists WHERE id=?").get(root)).toEqual({ revision: 1 });
    expect(readFileSync(sourcePath)).toEqual(bytes);
  });

  it.each([1, Number.MAX_SAFE_INTEGER])("keeps safe root revision %s exact in successful deletion history", revision => {
    const connection = fresh(current => current.prepare("UPDATE lists SET revision=? WHERE id=?").run(revision, root));
    expect(removeList(connection, { list_id: root, actor_id: actor })).toEqual({ removed: true });
    expect(connection.prepare("SELECT id FROM lists WHERE id=?").get(root)).toBeUndefined();
    expect(listWorkHistory(connection, { ledger_id: ledger, list_id: root }).events)
      .toEqual([expect.objectContaining({ event_type: "removed", subject_kind: "list", old_value: expect.objectContaining({ list_id: root, revision }) })]);
  });

  it.each([1, Number.MAX_SAFE_INTEGER])("keeps safe child revision %s exact while removing the child link", revision => {
    const connection = fresh(current => child(current, revision));
    expect(removeListItem(connection, { item_id: "I-parent", actor_id: actor })).toEqual({ removed: true });
    expect(connection.prepare("SELECT id FROM lists WHERE id='L-child'").get()).toBeUndefined();
    expect(connection.prepare("SELECT id FROM list_items WHERE id='I-parent'").get()).toBeUndefined();
    expect(connection.prepare("SELECT position FROM list_items WHERE id='I-neighbor'").get()).toEqual({ position: 1000 });
    expect(connection.prepare("SELECT revision FROM lists WHERE id=?").get(root)).toEqual({ revision: 2 });
    const history = listWorkHistory(connection, { ledger_id: ledger });
    expect(history.events).toHaveLength(2);
    expect(history.events[1]).toMatchObject({ event_type: "removed", subject_kind: "list", old_value: { list_id: "L-child", revision } });
  });
});
