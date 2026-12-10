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
import { copyUpgradeDb } from "../src/upgrade.js";
import { appendLedgerNote, listLedgerNotes, listRelatedLinks, searchTasks } from "../src/extended-ops.js";
import { listItems } from "../src/ops.js";

let work: string, db: Db | undefined;
const at = "2026-01-01T00:00:00.000Z";
const owner = { ledger_id: "main", kind: "item" as const, record_id: "owner" };

beforeEach(() => { work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-remaining-cursors-"))); });
afterEach(() => {
  if (db?.open) db.close();
  db = undefined;
  rmSync(work, { recursive: true, force: true });
});

function item(connection: Db, id: string, listId: string, position: number | bigint, status = "pending") {
  connection.prepare(`INSERT INTO list_items(id,list_id,kind,content,position,status,created_by,created_at)
    VALUES(?,?,'task',?,?,?,'fixture',?)`).run(id, listId, `payload:${id}`, position, status, at);
}
function note(connection: Db, id: string, createdAt = at, ledgerId = "main") {
  connection.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES(?,?,'fixture',?,?)")
    .run(id, ledgerId, `note:${id}`, createdAt);
}
function link(connection: Db, id: string, left = "owner", right = "peer-a", ledgerId = "main") {
  connection.prepare(`INSERT INTO record_links
    (id,left_kind,left_id,left_ledger_id,right_kind,right_id,right_ledger_id,actor_id,created_at)
    VALUES(?,'item',?,?,'item',?,?,'fixture',?)`).run(id, left, ledgerId, right, ledgerId, at);
}
async function fixture(seed: (connection: Db) => void, encoding: "UTF-8" | "UTF-16le" = "UTF-8") {
  const sourcePath = join(work, "source-v17.db"), destinationPath = join(work, "copy-v18.db");
  const source = new Database(sourcePath);
  try {
    source.pragma(`encoding='${encoding}'`);
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.exec(ADDITIONS_13_TO_14); source.exec(ADDITIONS_14_TO_15);
    migrateDuplicateEdgesToUid(source); source.exec(ADDITIONS_16_TO_17);
    source.pragma("user_version=17");
    for (const id of ["main", "other"]) {
      source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'legacy_cursor',?,?,?)")
        .run(id, work, id, at);
    }
    for (const [id, ledgerId] of [["main-list", "main"], ["other-list", "other"], ["positions", "main"]]) {
      source.prepare("INSERT INTO lists(id,ledger_id,name,created_by,created_at) VALUES(?,?,?,'fixture',?)")
        .run(id, ledgerId, id, at);
    }
    for (const [index, id] of ["owner", "peer-a", "peer-b", "peer-c"].entries()) item(source, id, "main-list", index + 1);
    item(source, "foreign-a", "other-list", 1); item(source, "foreign-b", "other-list", 2);
    seed(source);
  } finally { source.close(); }
  const result = await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
  expect(result).toMatchObject({ source_version: 17, schema_version: SCHEMA_VERSION });
  db = openDb(destinationPath, { initialize: false });
  return db;
}
function stored(connection: Db) {
  return ["ledgers", "lists", "list_items", "ledger_notes", "record_links", "work_events"].map(table => ({ table,
    rows: connection.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).raw().safeIntegers(true).all(),
  }));
}
function rewrite(cursor: string, after: unknown, extra: Record<string, unknown> = {}) {
  const previous = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return Buffer.from(JSON.stringify({ ...previous, after, ...extra })).toString("base64url");
}

describe("ledger-note cursor keys preserved by copy upgrade", () => {
  it.each([["", ""], [" \t", "2020-02-30T00:00:00Z"], ["legacy-note", "unparsed date"]])(
    "continues after stored note ID %j and date %j", async (id, createdAt) => {
      const connection = await fixture(source => {
        note(source, id, createdAt); note(source, "zz-next", createdAt);
      });
      const before = stored(connection), first = listLedgerNotes(connection, { ledger_id: "main", limit: 1 });
      expect(first).toMatchObject({ total: 2, notes: [{ note_id: id, created_at: createdAt }] });
      expect(first.next_cursor).not.toBeNull();
      expect(listLedgerNotes(connection, { ledger_id: "main", limit: 1, cursor: first.next_cursor! }))
        .toMatchObject({ total: 2, returned: 1, next_cursor: null, notes: [{ note_id: "zz-next", created_at: createdAt }] });
      expect(stored(connection)).toEqual(before);
    },
  );

  it("accepts native issued cursors and rejects absent, foreign, malformed or mismatched tuples", async () => {
    const connection = await fixture(source => {
      note(source, "foreign", at, "other");
    });
    appendLedgerNote(connection, { ledger_id: "main", actor_id: "fixture", text: "first" });
    appendLedgerNote(connection, { ledger_id: "main", actor_id: "fixture", text: "second" });
    const first = listLedgerNotes(connection, { ledger_id: "main", limit: 1 }), cursor = first.next_cursor!;
    const before = stored(connection), anchor = first.notes[0];
    expect(listLedgerNotes(connection, { ledger_id: "main", cursor, limit: 1 }).returned).toBe(1);
    for (const after of [[], [at], [at, anchor.note_id, "extra"], [at, 0], [at, "absent"], [at, "foreign"], ["wrong date", anchor.note_id]]) {
      expect(() => listLedgerNotes(connection, { ledger_id: "main", cursor: rewrite(cursor, after) }))
        .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
    }
    expect(() => listLedgerNotes(connection, { ledger_id: "other", cursor }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(stored(connection)).toEqual(before);
    note(connection, "added");
    expect(() => listLedgerNotes(connection, { ledger_id: "main", cursor: rewrite(cursor, [at, "absent"]) }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(() => searchTasks(connection, { created_since: "2020-02-30T00:00:00Z" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP", field: "created_since" }));
  });

  it("keeps the first-record soft-budget exception with a non-native cursor anchor", async () => {
    const connection = await fixture(source => { note(source, "", ""); note(source, "second", ""); });
    const first = listLedgerNotes(connection, { ledger_id: "main", max_chars: 1 });
    expect(first.returned).toBe(1); expect(first.serialized_chars).toBeGreaterThan(1);
    expect(listLedgerNotes(connection, { ledger_id: "main", max_chars: 1, cursor: first.next_cursor! }))
      .toMatchObject({ returned: 1, next_cursor: null, notes: [{ note_id: "second" }] });
  });
});

describe("related-link cursor keys preserved by copy upgrade", () => {
  it.each(["", " \t", "legacy-link"])("continues after exact stored link ID %j", async id => {
    const connection = await fixture(source => { link(source, id); link(source, "zz-next", "owner", "peer-b"); });
    const before = stored(connection), first = listRelatedLinks(connection, { ...owner, limit: 1 });
    expect(first).toMatchObject({ total: 2, links: [{ link_id: id }] }); expect(first.next_cursor).not.toBeNull();
    expect(listRelatedLinks(connection, { ...owner, limit: 1, cursor: first.next_cursor! }))
      .toMatchObject({ total: 2, returned: 1, next_cursor: null, links: [{ link_id: "zz-next" }] });
    expect(stored(connection)).toEqual(before);
  });

  it.each(["UTF-8", "UTF-16le"] as const)("uses %s native text order across every link page", async encoding => {
    const connection = await fixture(source => {
      link(source, "\ue000"); link(source, "\ud800\udc00", "owner", "peer-b"); link(source, "z", "owner", "peer-c");
    }, encoding);
    const before = stored(connection), expected = (connection.prepare("SELECT id FROM record_links ORDER BY id").all() as { id: string }[]).map(row => row.id);
    const found: string[] = []; let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < expected.length; pageIndex++) {
      const page = listRelatedLinks(connection, { ...owner, limit: 1, cursor });
      found.push(...page.links.map(row => row.link_id)); cursor = page.next_cursor ?? undefined;
      if (pageIndex === expected.length - 1) expect(page.next_cursor).toBeNull(); else expect(page.next_cursor).not.toBeNull();
    }
    expect(found).toEqual(expected); expect(stored(connection)).toEqual(before);
  });

  it("validates anchor membership without weakening mismatch or stale-cursor errors", async () => {
    const connection = await fixture(source => {
      link(source, "R-0000000000000001"); link(source, "R-0000000000000002", "owner", "peer-b");
      link(source, "R-0000000000000003", "foreign-a", "foreign-b", "other");
    });
    const before = stored(connection), first = listRelatedLinks(connection, { ...owner, limit: 1 }), cursor = first.next_cursor!;
    const nativeFingerprint = createHash("sha256").update("R-0000000000000001\nR-0000000000000002\n").digest("hex");
    const oldCursor = Buffer.from(JSON.stringify({ version: 1, scope: JSON.stringify({ kind: "item", id: "owner" }),
      after: ["R-0000000000000001"], fingerprint: nativeFingerprint })).toString("base64url");
    expect(cursor).toBe(oldCursor);
    expect(listRelatedLinks(connection, { ...owner, cursor: oldCursor }).returned).toBe(1);
    for (const after of [[], ["R-0000000000000001", "extra"], [null], ["absent"], ["R-0000000000000003"]]) {
      expect(() => listRelatedLinks(connection, { ...owner, cursor: rewrite(cursor, after) }))
        .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
    }
    expect(() => listRelatedLinks(connection, { ...owner, record_id: "peer-a", cursor }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(stored(connection)).toEqual(before);
    link(connection, "added", "owner", "peer-c");
    expect(() => listRelatedLinks(connection, { ...owner, cursor: rewrite(cursor, ["absent"]) }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("detects replacement membership even when newline-delimited legacy IDs collide", async () => {
    const original = ["a", "b", "b\nc"], replacement = ["a\nb", "b", "c"];
    const rawHash = (ids: string[]) => {
      const hash = createHash("sha256");
      for (const id of ids) hash.update(id).update("\n");
      return hash.digest("hex");
    };
    expect(rawHash(original)).toBe(rawHash(replacement));
    const connection = await fixture(source => {
      link(source, original[0]); link(source, original[1], "owner", "peer-b"); link(source, original[2], "owner", "peer-c");
    });
    const page = listRelatedLinks(connection, { ...owner, limit: 2 });
    expect(page).toMatchObject({ total: 3, links: [{ link_id: "a" }, { link_id: "b" }] });
    expect(page.next_cursor).not.toBeNull();
    connection.transaction(() => {
      connection.prepare("DELETE FROM record_links WHERE id IN (?,?)").run(original[0], original[2]);
      link(connection, replacement[0]); link(connection, replacement[2], "owner", "peer-c");
    }).immediate();
    const before = stored(connection);
    expect(() => listRelatedLinks(connection, { ...owner, cursor: page.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(listRelatedLinks(connection, owner).links.map(row => row.link_id)).toEqual(replacement);
    expect(stored(connection)).toEqual(before);
  });
});

describe("exact SQLite list-item ordering positions", () => {
  it.each(["fractional", "unsafe integer"] as const)("pages %s positions and empty IDs without rewriting them", async kind => {
    const positions = kind === "fractional" ? [1.5, 2.5, 2.5] : [9007199254740992n, 9007199254740993n, 9007199254740993n];
    const connection = await fixture(source => {
      item(source, "first", "positions", positions[0]); item(source, "", "positions", positions[1]);
      item(source, "last", "positions", positions[2]);
    });
    expect(connection.prepare("SELECT position FROM list_items WHERE list_id='positions' ORDER BY position,id")
      .pluck().safeIntegers(true).all()).toEqual(positions);
    const before = stored(connection), expected = (connection.prepare("SELECT id FROM list_items WHERE list_id='positions' ORDER BY position,id").all() as { id: string }[]).map(row => row.id);
    const found: string[] = []; let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < expected.length; pageIndex++) {
      const page = listItems(connection, { list_id: "positions", limit: 1, cursor });
      expect(page.total).toBe(3); expect(page.returned).toBe(1); found.push(...page.items.map(row => row.item_id));
      cursor = page.next_cursor ?? undefined;
      if (pageIndex === expected.length - 1) expect(page.next_cursor).toBeNull(); else expect(page.next_cursor).not.toBeNull();
    }
    expect(found).toEqual(expected); expect(stored(connection)).toEqual(before);
  });

  it("accepts the existing native cursor shape and verifies all scoped anchor components", async () => {
    const connection = await fixture(source => {
      item(source, "first", "positions", 1000); item(source, "last", "positions", 2000);
      item(source, "done", "positions", 3000, "done");
    });
    const first = listItems(connection, { list_id: "positions", status: "pending", limit: 1 }), cursor = first.next_cursor!;
    const old = Buffer.from(JSON.stringify({ version: 1, scope: JSON.stringify({ list_id: "positions", status: "pending" }), revision: 1,
      after: JSON.stringify([1000, "first"]) })).toString("base64url");
    expect(listItems(connection, { list_id: "positions", status: "pending", cursor: old }))
      .toMatchObject({ returned: 1, next_cursor: null, items: [{ item_id: "last" }] });
    connection.prepare("UPDATE list_items SET status=NULL WHERE id='last'").run();
    expect(() => listItems(connection, { list_id: "positions", status: "pending", cursor: old }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH", field: "cursor" }));
    connection.prepare("UPDATE list_items SET status='pending' WHERE id='last'").run();
    const before = stored(connection);
    for (const after of [[1000, "absent"], [1, "foreign-a"], [3000, "done"], [999, "first"], [1000], ["1000", "first"]]) {
      expect(() => listItems(connection, { list_id: "positions", status: "pending", cursor: rewrite(cursor, JSON.stringify(after)) }))
        .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
    }
    expect(() => listItems(connection, { list_id: "positions", cursor }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(stored(connection)).toEqual(before);
    connection.prepare("UPDATE lists SET revision=revision+1 WHERE id='positions'").run();
    expect(() => listItems(connection, { list_id: "positions", status: "pending", cursor: rewrite(cursor, JSON.stringify([1000, "absent"])) }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });
});
