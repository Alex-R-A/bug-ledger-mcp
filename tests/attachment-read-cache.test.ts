import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, createLedger, readAttachment } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";

let db: Db, work: string, database: string, project: string, ledgerId: string;
let otherConnections: Db[];

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-attachment-cache-"));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "first line\nsecond line\n");
  database = join(work, "ledger.db");
  db = openDb(database);
  otherConnections = [];
  ledgerId = createLedger(db, { project_key: "cache", repo_path: project, name: "source" }).ledger_id;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const connection of otherConnections) if (connection.open) connection.close();
  if (db.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function attach(content: string) {
  return addAttachment(db, { ledger_id: ledgerId, name: "evidence", content, actor_id: "finder" });
}

function replaceBody(connection: Db, attachmentId: string, content: string) {
  connection.prepare("UPDATE attachments SET content=?,char_length=?,byte_length=?,content_hash=? WHERE id=?")
    .run(content, content.length, Buffer.byteLength(content, "utf8"), createHash("sha256").update(content, "utf8").digest("hex"), attachmentId);
}

function integrityError(attachmentId: string) {
  return expect.objectContaining({ code: "ATTACHMENT_INTEGRITY_ERROR", field: "attachment_id", retry: "manual_decision",
    extra: expect.objectContaining({ attachment_id: attachmentId }) });
}

function watchBodyReads(connection = db) {
  const spy = vi.spyOn(connection, "prepare");
  return () => spy.mock.calls.filter(([sql]) => /^SELECT typeof\(content\) AS content_type, .* FROM attachments WHERE id=\?$/i.test(sql)).length;
}

function connect(path = database) {
  const connection = openDb(path);
  otherConnections.push(connection);
  return connection;
}

function report(ledger_id: string) {
  return addBug(db, {
    ledger_id, title: "fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "valid", failure: "invalid", evidence: "read source",
    reproduction: { steps: ["inspect"], observed: "invalid", expected: "valid" },
    smallest_safe_fix: "validate", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/cache/1",
  }).bug_id;
}

describe("bounded attachment body reuse", () => {
  it.each([
    ["UTF-8", [0xff]], ["UTF-16le", [0x00, 0xd8]], ["UTF-16be", [0xd8, 0x00]],
  ] as const)("checks the actual stored bytes for %s without rejecting valid replacement characters", (encoding, invalidBytes) => {
    const path = join(work, `encoded-${encoding}.db`), raw = new Database(path);
    raw.pragma(`encoding = '${encoding}'`);
    raw.exec("CREATE TABLE initialize_encoding (x); DROP TABLE initialize_encoding"); raw.close();
    const reader = connect(path), writer = connect(path);
    expect(reader.pragma("encoding", { simple: true })).toBe(encoding);
    const ledger = createLedger(reader, { project_key: "encoded", repo_path: project, name: "encoded" }).ledger_id;
    const valid = addAttachment(reader, { ledger_id: ledger, name: "valid", content: "\ufeffA\ufffd\u{1f600}\0z", actor_id: "fixture" });
    expect(readAttachment(reader, { attachment_id: valid.attachment_id }).value).toBe("\ufeffA\ufffd\u{1f600}\0z");
    const metadata = addAttachment(reader, { ledger_id: ledger, name: "replacement", content: "\ufffd", actor_id: "fixture" });
    expect(readAttachment(reader, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }).value).toBe("\ufffd");
    const original = writer.prepare("SELECT hex(CAST(content AS BLOB)) AS hex FROM attachments WHERE id=?").get(metadata.attachment_id) as { hex: string };
    const bytes = Buffer.from(invalidBytes);
    writer.prepare("UPDATE attachments SET content=CAST(? AS TEXT) WHERE id=?").run(bytes, metadata.attachment_id);
    const damaged = writer.prepare("SELECT typeof(content) AS kind, hex(CAST(content AS BLOB)) AS hex FROM attachments WHERE id=?")
      .get(metadata.attachment_id) as { kind: string; hex: string };
    expect(damaged).toEqual({ kind: "text", hex: bytes.toString("hex").toUpperCase() });
    expect(damaged.hex).not.toBe(original.hex);
    expect(() => readAttachment(reader, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_INTEGRITY_ERROR", extra: expect.objectContaining({ invalid_encoding: encoding }) }));
    expect(() => readAttachment(reader, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(integrityError(metadata.attachment_id));
    expect(readAttachment(reader, { attachment_id: valid.attachment_id }).value).toBe("\ufeffA\ufffd\u{1f600}\0z");
  });

  it("decodes one body across chunks while preserving UTF-16 offsets, NULs and raw UTF-8 hashes", () => {
    const content = "a\u{1F600}\u00e9\0z".repeat(2000);
    const metadata = attach(content);
    const bodyReads = watchBodyReads();
    const hash = createHash("sha256").update(content, "utf8").digest("hex");
    const hashUpdates = vi.spyOn(Object.getPrototypeOf(createHash("sha256")), "update");
    let offset = 0, rebuilt = "";
    for (;;) {
      const chunk = readAttachment(db, { attachment_id: metadata.attachment_id, offset, max_chars: 5, expected_hash: metadata.hash.toUpperCase() });
      expect(chunk.hash).toBe(hash);
      expect(chunk.offset).toBe(offset);
      expect(chunk.value.length).toBeLessThanOrEqual(5);
      expect(/[\uD800-\uDFFF]/u.test(chunk.value)).toBe(false);
      rebuilt += chunk.value;
      if (chunk.next_offset === null) break;
      expect(chunk.next_offset).toBeGreaterThan(offset);
      offset = chunk.next_offset;
    }
    expect(rebuilt).toBe(content);
    expect(bodyReads()).toBe(1);
    expect(hashUpdates).toHaveBeenCalledTimes(1);
    expect(readAttachment(db, { attachment_id: metadata.attachment_id, offset: content.length })).toMatchObject({ value: "", next_offset: null });
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, offset: 2 })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, offset: content.length + 1 })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
  });

  it("rejects a wrong expected hash before loading content, including a cold read", () => {
    const metadata = attach("recorded content");
    const bodyReads = watchBodyReads();
    const hash = metadata.hash === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: hash })).toThrowError(expect.objectContaining({ code: "FIELD_CHANGED" }));
    expect(bodyReads()).toBe(0);
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("recorded content");
    expect(bodyReads()).toBe(1);
    expect(() => readAttachment(db, { attachment_id: "A-missing" })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_NOT_FOUND" }));
    expect(bodyReads()).toBe(1);
  });

  it("handles empty content and preserves argument errors", () => {
    const metadata = attach("");
    const bodyReads = watchBodyReads();
    expect(readAttachment(db, { attachment_id: metadata.attachment_id })).toMatchObject({ value: "", offset: 0, next_offset: null, char_length: 0 });
    expect(readAttachment(db, { attachment_id: metadata.attachment_id })).toMatchObject({ value: "", offset: 0, next_offset: null });
    expect(bodyReads()).toBe(1);
    for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, offset })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    }
    for (const max_chars of [1, 40001, 2.5]) {
      expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, max_chars })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_CHARS" }));
    }
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: "invalid" })).toThrowError(expect.objectContaining({ code: "INVALID_HASH" }));
  });

  it.each([false, true])("rejects same-connection corruption with the unchanged stored hash, warm=%s", warm => {
    const metadata = attach("before");
    const bodyReads = watchBodyReads();
    if (warm) expect(readAttachment(db, { attachment_id: metadata.attachment_id, max_chars: 2 }).value).toBe("be");
    db.prepare("UPDATE attachments SET content='after!' WHERE id=?").run(metadata.attachment_id);
    const continuation = { attachment_id: metadata.attachment_id, offset: warm ? 2 : 0, expected_hash: metadata.hash };
    expect(() => readAttachment(db, continuation)).toThrowError(integrityError(metadata.attachment_id));
    expect(() => readAttachment(db, continuation)).toThrowError(integrityError(metadata.attachment_id));
    expect(bodyReads()).toBe(warm ? 3 : 2);
    db.prepare("UPDATE attachments SET content='before' WHERE id=?").run(metadata.attachment_id);
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    expect(bodyReads()).toBe(warm ? 4 : 3);
    db.prepare("UPDATE attachments SET content='longer than metadata' WHERE id=?").run(metadata.attachment_id);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, offset: 7 }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_INTEGRITY_ERROR", extra: expect.objectContaining({
        attachment_id: metadata.attachment_id, recorded_hash: metadata.hash,
        computed_hash: createHash("sha256").update("longer than metadata", "utf8").digest("hex"),
        recorded_char_length: 6, computed_char_length: 20, recorded_byte_length: 6, computed_byte_length: 20,
      }) }));
  });

  it.each([false, true])("rejects other-connection corruption with the unchanged stored hash, warm=%s", warm => {
    const metadata = attach("before");
    const writer = connect();
    const bodyReads = watchBodyReads();
    if (warm) expect(readAttachment(db, { attachment_id: metadata.attachment_id, max_chars: 2 }).value).toBe("be");
    writer.prepare("UPDATE attachments SET content='after!' WHERE id=?").run(metadata.attachment_id);
    const continuation = { attachment_id: metadata.attachment_id, offset: warm ? 2 : 0, expected_hash: metadata.hash };
    expect(() => readAttachment(db, continuation)).toThrowError(integrityError(metadata.attachment_id));
    expect(() => readAttachment(db, continuation)).toThrowError(integrityError(metadata.attachment_id));
    expect(bodyReads()).toBe(warm ? 3 : 2);
  });

  it.each(["char_length", "byte_length"] as const)("rejects changed %s metadata with a matching content hash", field => {
    const content = "\u00e9\u{1F600}", metadata = attach(content);
    const bodyReads = watchBodyReads();
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe(content);
    db.prepare(`UPDATE attachments SET ${field}=? WHERE id=?`).run(metadata[field] + 1, metadata.attachment_id);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_INTEGRITY_ERROR", extra: expect.objectContaining({
        attachment_id: metadata.attachment_id, recorded_hash: metadata.hash, computed_hash: metadata.hash,
        recorded_char_length: metadata.char_length + (field === "char_length" ? 1 : 0), computed_char_length: content.length,
        recorded_byte_length: metadata.byte_length + (field === "byte_length" ? 1 : 0), computed_byte_length: Buffer.byteLength(content, "utf8"),
      }) }));
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id })).toThrowError(integrityError(metadata.attachment_id));
    expect(bodyReads()).toBe(3);
    db.prepare(`UPDATE attachments SET ${field}=? WHERE id=?`).run(metadata[field], metadata.attachment_id);
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe(content);
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe(content);
    expect(bodyReads()).toBe(4);
  });

  it("rejects non-text attachment content without exposing the body", () => {
    const metadata = attach("before");
    db.prepare("UPDATE attachments SET content=? WHERE id=?").run(Buffer.from("before"), metadata.attachment_id);
    const bodyReads = watchBodyReads();
    let failure: unknown;
    try { readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ code: "ATTACHMENT_INTEGRITY_ERROR", field: "attachment_id", retry: "manual_decision",
      extra: expect.objectContaining({ attachment_id: metadata.attachment_id, content_type: "blob", recorded_hash: metadata.hash }) });
    expect(String(failure)).not.toContain("before");
    expect(JSON.stringify(failure)).not.toContain("before");
    expect(bodyReads()).toBe(1);
  });

  it("keeps wrong expected hashes ahead of integrity checks on a corrupt cold body", () => {
    const metadata = attach("before");
    db.prepare("UPDATE attachments SET content='after!' WHERE id=?").run(metadata.attachment_id);
    const bodyReads = watchBodyReads(), wrongHash = "0".repeat(64);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: wrongHash }))
      .toThrowError(expect.objectContaining({ code: "FIELD_CHANGED" }));
    expect(bodyReads()).toBe(0);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(integrityError(metadata.attachment_id));
    expect(bodyReads()).toBe(1);
  });

  it("does not cache corrupt uncommitted content or end the caller transaction", () => {
    const metadata = attach("before");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    const bodyReads = watchBodyReads();
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE attachments SET content='after!' WHERE id=?").run(metadata.attachment_id);
      expect(() => readAttachment(db, { attachment_id: metadata.attachment_id })).toThrowError(integrityError(metadata.attachment_id));
      expect(db.inTransaction).toBe(true);
    } finally { db.exec("ROLLBACK"); }
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    expect(bodyReads()).toBe(2);
  });

  it("keeps only one body process-wide and separates database connections", () => {
    const first = attach("first");
    const second = attach("second");
    const reader = connect();
    const dbBodyReads = watchBodyReads();
    const otherBodyReads = watchBodyReads(reader);
    expect(readAttachment(db, { attachment_id: first.attachment_id }).value).toBe("first");
    expect(readAttachment(db, { attachment_id: first.attachment_id }).value).toBe("first");
    expect(dbBodyReads()).toBe(1);
    expect(readAttachment(reader, { attachment_id: first.attachment_id }).value).toBe("first");
    expect(otherBodyReads()).toBe(1);
    expect(readAttachment(db, { attachment_id: first.attachment_id }).value).toBe("first");
    expect(dbBodyReads()).toBe(2);
    expect(readAttachment(db, { attachment_id: second.attachment_id }).value).toBe("second");
    expect(readAttachment(db, { attachment_id: first.attachment_id }).value).toBe("first");
    expect(dbBodyReads()).toBe(4);
  });

  it("does not retain bodies above the 32 MiB conservative UTF-16 budget", () => {
    const metadata = attach("small");
    replaceBody(db, metadata.attachment_id, "x".repeat(16 * 1024 * 1024 + 1));
    const bodyReads = watchBodyReads();
    expect(readAttachment(db, { attachment_id: metadata.attachment_id, max_chars: 2 }).value).toBe("xx");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id, max_chars: 2 }).value).toBe("xx");
    expect(bodyReads()).toBe(2);
  });

  it("bypasses the cache inside caller transactions and never retains rolled-back content", () => {
    const metadata = attach("committed");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("committed");
    const bodyReads = watchBodyReads();
    db.exec("BEGIN");
    replaceBody(db, metadata.attachment_id, "temporary");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("temporary");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("temporary");
    db.exec("ROLLBACK");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("committed");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("committed");
    expect(bodyReads()).toBe(3);
  });

  it("keeps caller snapshots pinned and observes the next external commit after they end", () => {
    const metadata = attach("before");
    const writer = connect();
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    db.exec("BEGIN");
    db.prepare("SELECT content FROM attachments WHERE id=?").get(metadata.attachment_id);
    replaceBody(writer, metadata.attachment_id, "after!");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    db.exec("COMMIT");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("after!");
  });

  it("refreshes after a SQLite backup restores different content with the same stored hash", async () => {
    const metadata = attach("before");
    const restorePath = join(work, "restore.db");
    await db.backup(restorePath);
    const restore = connect(restorePath);
    restore.prepare("UPDATE attachments SET content='restored' WHERE id=?").run(metadata.attachment_id);
    const bodyReads = watchBodyReads();
    expect(readAttachment(db, { attachment_id: metadata.attachment_id }).value).toBe("before");
    await restore.backup(database);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(integrityError(metadata.attachment_id));
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(integrityError(metadata.attachment_id));
    expect(bodyReads()).toBe(3);
  });

  it("reads current owner metadata after a bug moves", () => {
    const bugId = report(ledgerId);
    const target = createLedger(db, { project_key: "cache", repo_path: project, name: "target" }).ledger_id;
    report(target);
    const metadata = addAttachment(db, { ledger_id: ledgerId, bug_id: bugId, name: "trace", content: "evidence", actor_id: "finder" });
    expect(readAttachment(db, { attachment_id: metadata.attachment_id })).toMatchObject({ ledger_id: ledgerId, subject_id: bugId });
    const moved = moveBug(db, { ledger_id: ledgerId, bug_id: bugId, target_ledger_id: target, expected_revision: 1, actor_id: "mover" });
    expect(moved.bug_id).not.toBe(bugId);
    expect(readAttachment(db, { attachment_id: metadata.attachment_id })).toMatchObject({ ledger_id: target, subject_id: moved.bug_id, value: "evidence" });
  });

  it("holds metadata and body reads in one snapshot during a concurrent external edit", () => {
    const metadata = attach("before");
    const writer = connect();
    const prepare = db.prepare.bind(db);
    const bodyReads = watchBodyReads();
    let updated = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!updated && sql === "SELECT total_changes()") {
        updated = true;
        writer.prepare("UPDATE attachments SET content='after!',name='changed' WHERE id=?").run(metadata.attachment_id);
      }
      return prepare(sql);
    });
    expect(readAttachment(db, { attachment_id: metadata.attachment_id })).toMatchObject({ name: "evidence", value: "before" });
    expect(updated).toBe(true);
    expect(() => readAttachment(db, { attachment_id: metadata.attachment_id, expected_hash: metadata.hash }))
      .toThrowError(integrityError(metadata.attachment_id));
    expect(bodyReads()).toBe(2);
    replaceBody(writer, metadata.attachment_id, "after!");
    expect(readAttachment(db, { attachment_id: metadata.attachment_id })).toMatchObject({ name: "changed", value: "after!" });
  });
});
