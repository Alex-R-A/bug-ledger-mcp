import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, type Db } from "../src/db.js";
import { executeWriteWithReceipt, lookupWriteReceipt, prepareWriteRequest, writeRequestFingerprint, type WriteOperation } from "../src/write-receipts.js";

let work: string, database: string, db: Db;
const ledger = "L-receipts", actor = "synthetic-writer";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-write-receipts-"));
  database = join(work, "synthetic.db"); db = openDb(database);
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
    .run(ledger, "synthetic", work, "receipt fixture", "2026-01-01T00:00:00.000Z");
});
afterEach(() => { if (db.open) db.close(); rmSync(work, { recursive: true, force: true }); });

function request(payload: unknown = { text: "original" }, options: { operation?: WriteOperation; request_id?: string; actor_id?: string; ledger_id?: string } = {}) {
  return prepareWriteRequest({ ledger_id: ledger, operation: "append_ledger_note", actor_id: actor,
    request_id: "attempt-1", payload, ...options })!;
}
function writeNote(text = "original") {
  const note_id = `note-${db.prepare("SELECT COUNT(*) AS n FROM ledger_notes").pluck().get()}`;
  db.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES(?,?,?,?,?)")
    .run(note_id, ledger, actor, text, "2026-01-01T00:00:00.000Z");
  return { note_id, ledger_id: ledger, actor_id: actor, text, created_at: "2026-01-01T00:00:00.000Z" };
}
function counts() {
  return { notes: db.prepare("SELECT COUNT(*) FROM ledger_notes").pluck().get(),
    receipts: db.prepare("SELECT COUNT(*) FROM operation_receipts").pluck().get() };
}
function validOutput(operation: WriteOperation): Record<string, unknown> {
  if (operation === "append_bug_note") return { bug_id: "B-FIXTURE-001", noted: true };
  if (operation === "append_ledger_note") return { note_id: "historical-note", ledger_id: ledger, actor_id: actor, text: "original", created_at: "2026-01-01T00:00:00.000Z" };
  if (operation === "add_attachment") return { attachment_id: "A-fixture", ledger_id: ledger, subject_kind: "bug", subject_id: "B-FIXTURE-001",
    name: "evidence", char_length: 4, byte_length: 4, hash: "a".repeat(64), created_at: "2026-01-01T00:00:00.000Z", created_by: actor,
    metadata: { role: "evidence", context: { ledger_id: ledger, kind: "ledger", record_id: ledger } } };
  return { bug_id: "B-FIXTURE-001", ledger_id: ledger, revision: 1, status: "pending", self_verified: false,
    locations: [{ path: "app.ts", start_line: 1, end_line: 2, primary: true, truncated: false }],
    existing_bugs_on_same_file: [{ bug_id: "B-002", title: "previous", verdict: "confirmed", resolution: "open" }], existing_bugs_on_same_file_total: 1 };
}

describe("caller-intent fingerprint", () => {
  it("ignores object key order and explicit undefined optional fields, preserving array order", () => {
    const original = { z: [1, { b: true, a: "x" }], a: null };
    expect(writeRequestFingerprint(original)).toBe(writeRequestFingerprint({ a: null, optional: undefined, z: [1, { a: "x", b: true }] }));
    expect(writeRequestFingerprint(original)).not.toBe(writeRequestFingerprint({ z: [{ a: "x", b: true }, 1], a: null }));
    expect(writeRequestFingerprint({ nested: { value: "x" } })).not.toBe(writeRequestFingerprint({ nested: { value: " x" } }));
    expect(writeRequestFingerprint({ text: "\uD800" })).not.toBe(writeRequestFingerprint({ text: "\uDC00" }));
    expect(writeRequestFingerprint({ value: Number.MIN_VALUE })).toHaveLength(64);
    expect(writeRequestFingerprint({ value: Number.MAX_VALUE })).toHaveLength(64);
  });

  it.each([Number.NaN, Infinity, -Infinity])("rejects nested nonfinite values: %s", value => {
    expect(() => writeRequestFingerprint({ nested: [value] })).toThrowError(expect.objectContaining({ code: "INVALID_JSON_NUMBER", field: "request_payload" }));
  });

  it("matches JSON.stringify numeric semantics for signed zero and finite opaque numbers", () => {
    expect(writeRequestFingerprint({ nested: [-0] })).toBe(writeRequestFingerprint({ nested: [0] }));
    expect(writeRequestFingerprint({ number: Number.MAX_SAFE_INTEGER + 1 })).toHaveLength(64);
    const prepared = request({ nested: [-0] });
    const first = executeWriteWithReceipt(db, prepared, () => writeNote());
    expect(lookupWriteReceipt(db, request({ nested: [0] }))).toEqual(first);
    expect(counts()).toEqual({ notes: 1, receipts: 1 });
  });

  it("rejects source values JSON would silently transform without invoking their hooks", () => {
    let hookCalls = 0;
    const getter = Object.defineProperty({}, "value", { enumerable: true, get() { hookCalls++; return 1; } });
    const toJSON = { toJSON() { hookCalls++; return "hidden"; } };
    const proxy = new Proxy({}, { ownKeys() { hookCalls++; return []; } });
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    const hidden = Object.defineProperty({}, "hidden", { value: 1 });
    const withSymbol = { [Symbol("hidden")]: 1 };
    const sparse = [1]; sparse.length = 2;
    for (const value of [1n, undefined, () => 1, Symbol("x"), [undefined], sparse, new Date(), getter, toJSON, proxy, cycle, hidden, withSymbol]) {
      expect(() => writeRequestFingerprint(value)).toThrowError(expect.objectContaining({ code: "FIELD_NOT_SERIALIZABLE" }));
    }
    expect(hookCalls).toBe(0);
    const repeated = { a: 1 };
    expect(writeRequestFingerprint([repeated, repeated])).toBe(writeRequestFingerprint([{ a: 1 }, { a: 1 }]));
  });

  it.each(["", " ", "x".repeat(129), "\uD800", 1, null])("rejects malformed request IDs before a database is needed: %j", request_id => {
    expect(() => prepareWriteRequest({ ledger_id: ledger, operation: "append_ledger_note", actor_id: actor,
      request_id: request_id as string, payload: {} })).toThrowError(expect.objectContaining({ field: "request_id" }));
  });
});

describe("durable atomic write receipts", () => {
  it("rejects new keys whose pre-NUL prefix cannot satisfy SQLite while retaining valid and historical retries", () => {
    for (const key of ["\0retry", "   \0retry"]) {
      const prepared = request(undefined, { request_id: key });
      expect(() => executeWriteWithReceipt(db, prepared, () => writeNote()))
        .toThrowError(expect.objectContaining({ code: "INVALID_TEXT", field: "request_id" }));
      expect(counts()).toEqual({ notes: 0, receipts: 0 });
    }
    for (const key of ["retry\0later", "\t\0later"]) {
      const prepared = request(undefined, { request_id: key });
      const saved = executeWriteWithReceipt(db, prepared, () => writeNote());
      expect(executeWriteWithReceipt(db, prepared, () => { throw new Error("unexpected duplicate write"); })).toEqual(saved);
    }
    const ordinary = request(undefined, { request_id: "ordinary" });
    const saved = executeWriteWithReceipt(db, ordinary, () => writeNote());
    db.pragma("ignore_check_constraints = ON");
    try { db.prepare("UPDATE operation_receipts SET request_id=? WHERE request_id='ordinary'").run("\0legacy"); }
    finally { db.pragma("ignore_check_constraints = OFF"); }
    const historical = request(undefined, { request_id: "\0legacy" });
    expect(lookupWriteReceipt(db, historical)).toEqual(saved);
    expect(executeWriteWithReceipt(db, historical, () => { throw new Error("unexpected duplicate write"); })).toEqual(saved);
    expect(counts()).toEqual({ notes: 3, receipts: 3 });
  });

  it("keeps absent keys additive and leaves the return object unchanged", () => {
    const absent = prepareWriteRequest({ ledger_id: ledger, operation: "append_ledger_note", actor_id: actor, payload: {} });
    expect(absent).toBeUndefined(); expect(lookupWriteReceipt(db, absent)).toBeUndefined();
    const result = executeWriteWithReceipt(db, absent, () => writeNote());
    expect(result).toEqual({ note_id: "note-0", ledger_id: ledger, actor_id: actor, text: "original", created_at: "2026-01-01T00:00:00.000Z" });
    executeWriteWithReceipt(db, absent, () => writeNote()); expect(counts()).toEqual({ notes: 2, receipts: 0 });
  });

  it("replays the historical result after restart, closure and simulated subject move", () => {
    const prepared = request();
    const first = executeWriteWithReceipt(db, prepared, () => writeNote());
    db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(ledger);
    db.prepare("UPDATE ledger_notes SET text='subject moved to another address' WHERE id=?").run(first.note_id);
    db.close(); db = openDb(database, { initialize: false });
    expect(lookupWriteReceipt(db, prepared)).toEqual(first);
    const replay = executeWriteWithReceipt(db, prepared, () => { throw new Error("Mutable subject guard must not run"); });
    expect(replay).toEqual(first); expect(counts()).toEqual({ notes: 1, receipts: 1 });
  });

  it("rechecks after an unlocked early miss and returns another connection's saved result", () => {
    const prepared = request(); expect(lookupWriteReceipt(db, prepared)).toBeUndefined();
    expect(db.inTransaction).toBe(false);
    const other = openDb(database, { initialize: false });
    try {
      const saved = executeWriteWithReceipt(other, prepared, () => {
        expect(other.inTransaction).toBe(true);
        other.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES('other',?,?,?,?)")
          .run(ledger, actor, "original", "2026-01-01T00:00:00.000Z");
        return { note_id: "other", ledger_id: ledger, actor_id: actor, text: "original", created_at: "2026-01-01T00:00:00.000Z" };
      });
      expect(executeWriteWithReceipt(db, prepared, () => { throw new Error("Unexpected second mutation"); })).toEqual(saved);
      expect(counts()).toEqual({ notes: 1, receipts: 1 });
    } finally { other.close(); }
  });

  it("rejects changed payload or actor before mutating", () => {
    executeWriteWithReceipt(db, request(), () => writeNote());
    for (const prepared of [request({ text: "changed" }), request(undefined, { actor_id: "other" })]) {
      expect(() => executeWriteWithReceipt(db, prepared, () => writeNote("changed"))).toThrowError(expect.objectContaining({ code: "REQUEST_ID_CONFLICT", field: "request_id" }));
    }
    expect(counts()).toEqual({ notes: 1, receipts: 1 });
  });

  it("scopes the same key to ledger and operation independently of actor", () => {
    const secondLedger = "L-other";
    db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
      .run(secondLedger, "synthetic", work, "other", "2026-01-01T00:00:00.000Z");
    for (const prepared of [request(), request(undefined, { operation: "append_bug_note" }), request(undefined, { ledger_id: secondLedger })]) {
      executeWriteWithReceipt(db, prepared, () => prepared.operation === "append_bug_note" ? { bug_id: "B-001", noted: true }
        : { note_id: "scope-note", ledger_id: prepared.ledger_id, actor_id: actor, text: "original", created_at: "2026-01-01T00:00:00.000Z" });
    }
    expect(counts()).toEqual({ notes: 0, receipts: 3 });
  });

  it("rolls back both mutation and failed receipt insertion, then accepts a fresh retry", () => {
    db.exec("CREATE TRIGGER receipt_failure BEFORE INSERT ON operation_receipts BEGIN SELECT RAISE(ABORT, 'controlled receipt failure'); END");
    expect(() => executeWriteWithReceipt(db, request(), () => writeNote())).toThrow("controlled receipt failure");
    expect(db.inTransaction).toBe(false); expect(counts()).toEqual({ notes: 0, receipts: 0 });
    db.exec("DROP TRIGGER receipt_failure");
    expect(executeWriteWithReceipt(db, request(), () => writeNote())).toMatchObject({ note_id: "note-0" });
    expect(counts()).toEqual({ notes: 1, receipts: 1 });
  });

  it("does not retain a receipt after mutation or result serialization fails", () => {
    expect(() => executeWriteWithReceipt(db, request(), () => { writeNote(); throw new Error("controlled mutation failure"); })).toThrow("controlled mutation failure");
    expect(counts()).toEqual({ notes: 0, receipts: 0 });
    for (const result of [{ value: Infinity }, { value: 1n }, { toJSON: () => "transformed" }, Promise.resolve({ saved: true })]) {
      expect(() => executeWriteWithReceipt(db, request(), () => { writeNote(); return result; })).toThrowError(expect.objectContaining({ field: "result_json" }));
      expect(counts()).toEqual({ notes: 0, receipts: 0 });
    }
  });

  it.each([
    ['{"secret":"DO_NOT_ECHO"', "INVALID_JSON"],
    ['{"count":9007199254740993}', "UNREPRESENTABLE_JSON_NUMBER"],
    ['{"count":-0}', "UNREPRESENTABLE_JSON_NUMBER"],
    ["[]", "INVALID_STORED_DATA"], ["null", "INVALID_STORED_DATA"],
  ])("fails contextually on corrupt stored result %s", (json, code) => {
    executeWriteWithReceipt(db, request(), () => writeNote());
    db.prepare("UPDATE operation_receipts SET result_json=?").run(json);
    try { lookupWriteReceipt(db, request()); throw new Error("Expected receipt validation failure"); }
    catch (error) {
      expect(error).toMatchObject({ code, field: "result_json", extra: { ledger_id: ledger, operation: "append_ledger_note", request_id: "attempt-1" } });
      expect((error as Error).message).not.toContain("DO_NOT_ECHO");
    }
    expect(counts()).toEqual({ notes: 1, receipts: 1 });
  });

  it.each([
    ["created_at", "not-a-date"], ["actor_id", "x".repeat(40001)], ["payload_hash", "z".repeat(64)],
  ])("rejects corrupt stored metadata in %s", (column, value) => {
    executeWriteWithReceipt(db, request(), () => writeNote());
    db.prepare(`UPDATE operation_receipts SET ${column}=?`).run(value);
    expect(() => lookupWriteReceipt(db, request())).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: column }));
  });

  it.each(["report_bug", "append_bug_note", "append_ledger_note", "add_attachment"] as const)("retains the complete %s result and extension fields without current-subject lookups", operation => {
    const prepared = request({}, { operation });
    const output = { ...validOutput(operation), future_field: { retained: [true, null] } };
    expect(executeWriteWithReceipt(db, prepared, () => output)).toBe(output);
    expect(lookupWriteReceipt(db, prepared)).toEqual(output);
    expect(counts()).toEqual({ notes: 0, receipts: 1 });
  });

  it.each([
    ["append_bug_note", "bug_id", 7], ["append_bug_note", "bug_id", "\uD800"], ["append_bug_note", "noted", false],
    ["append_bug_note", "ledger_id", "L-wrong"], ["append_bug_note", "ledger_id", null],
    ["append_bug_note", "note_id", "N-not-a-note-id"], ["append_bug_note", "note_id", null],
    ["append_ledger_note", "actor_id", "different-actor"], ["append_ledger_note", "text", "\uD800"], ["append_ledger_note", "created_at", "invalid"],
    ["report_bug", "revision", Number.MAX_SAFE_INTEGER + 1], ["report_bug", "self_verified", true], ["report_bug", "existing_bugs_on_same_file_total", 0],
    ["report_bug", "locations", [{ path: "app.ts", start_line: 0, end_line: 1, primary: true, truncated: false }]],
    ["report_bug", "locations", [{ path: "app.ts", start_line: 1, end_line: 0, primary: true, truncated: false }]],
    ["report_bug", "locations", [{ path: "app.ts", start_line: 1, end_line: 1, primary: false, truncated: false }]],
    ["report_bug", "locations", [{ path: "app.ts", start_line: 1, end_line: 1, primary: true, truncated: "false" }]],
    ["add_attachment", "char_length", Number.MAX_SAFE_INTEGER + 1], ["add_attachment", "char_length", 5],
    ["add_attachment", "byte_length", 16 * 1024 * 1024 + 1], ["add_attachment", "created_by", "different-actor"],
    ["add_attachment", "hash", "invalid"], ["add_attachment", "metadata", { role: "x".repeat(129) }],
  ] as const)("rejects invalid historical %s field %s", (operation, field, invalid) => {
    const prepared = request({}, { operation });
    const output = validOutput(operation);
    executeWriteWithReceipt(db, prepared, () => output);
    db.prepare("UPDATE operation_receipts SET result_json=?").run(JSON.stringify({ ...output, [field]: invalid }));
    expect(() => lookupWriteReceipt(db, prepared)).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA" }));
    expect(() => executeWriteWithReceipt(db, prepared, () => { throw new Error("Corrupt receipt must not run mutation"); }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA" }));
    expect(counts()).toEqual({ notes: 0, receipts: 1 });
  });

  it("rejects a shape-invalid first result and rolls back its write", () => {
    expect(() => executeWriteWithReceipt(db, request({}, { operation: "append_bug_note" }), () => {
      writeNote(); return { bug_id: "\uD800", noted: true };
    })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "result_json.bug_id" }));
    expect(counts()).toEqual({ notes: 0, receipts: 0 });
  });

  it("preserves an unbounded legacy same-file hint title when filing and replaying a keyed report", () => {
    const prepared = request({}, { operation: "report_bug" });
    const title = "legacy".repeat(7000);
    const output = { ...validOutput("report_bug"), existing_bugs_on_same_file: [{ bug_id: "B-002", title, verdict: "confirmed", resolution: "open" }] };
    expect(executeWriteWithReceipt(db, prepared, () => { writeNote("report mutation fixture"); return output; })).toBe(output);
    expect(lookupWriteReceipt(db, prepared)).toEqual(output);
    expect(counts()).toEqual({ notes: 1, receipts: 1 });
  });

  it.each(["", " ", "legacy-item-".repeat(4000)])("retains historical item attachment address %#", subject_id => {
    const prepared = request({}, { operation: "add_attachment" });
    const output = { ...validOutput("add_attachment"), subject_kind: "item", subject_id };
    executeWriteWithReceipt(db, prepared, () => output);
    expect(lookupWriteReceipt(db, prepared)).toEqual(output);
  });
});

it("serializes simultaneous same-key writes from two independent processes", async () => {
  const children: ChildProcess[] = [], closed: Promise<void>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const program = `
    const data = JSON.parse(process.env.LEDGER_RECEIPT_FIXTURE);
    const { openDb } = await import(data.dbModule);
    const { prepareWriteRequest, lookupWriteReceipt, executeWriteWithReceipt } = await import(data.receiptModule);
    const db = openDb(data.database, { initialize: false });
    try {
      const request = prepareWriteRequest(data.request);
      if (lookupWriteReceipt(db, request) !== undefined) throw new Error("Expected unlocked receipt miss");
      if (db.inTransaction) throw new Error("Early lookup holds a transaction");
      process.send({ type: "ready" });
      await new Promise(resolve => process.once("message", resolve));
      const result = executeWriteWithReceipt(db, request, () => {
        db.prepare("INSERT INTO ledger_notes(id,ledger_id,actor_id,text,created_at) VALUES(?,?,?,?,?)")
          .run(data.noteId, data.request.ledger_id, data.request.actor_id, "original", "2026-01-01T00:00:00.000Z");
        return { note_id: data.noteId, ledger_id: data.request.ledger_id, actor_id: data.request.actor_id, text: "original", created_at: "2026-01-01T00:00:00.000Z" };
      });
      process.send({ type: "outcome", result });
    } finally { db.close(); process.disconnect(); }
  `;
  try {
    const results = await new Promise<object[]>((resolve, reject) => {
      const ready = new Set<number>(), outcomes = new Map<number, object>(); let exited = 0;
      timer = setTimeout(() => reject(new Error("Receipt processes did not finish before fixture timeout")), 10000);
      for (let index = 0; index < 2; index++) {
        const data = { database, noteId: `racing-note-${index}`,
          dbModule: pathToFileURL(join(process.cwd(), "dist/db.js")).href,
          receiptModule: pathToFileURL(join(process.cwd(), "dist/write-receipts.js")).href,
          request: { ledger_id: ledger, operation: "append_ledger_note", actor_id: actor, request_id: "race", payload: { text: "original" } } };
        const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
          env: { ...process.env, LEDGER_RECEIPT_FIXTURE: JSON.stringify(data) }, stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        children.push(child); closed.push(new Promise(resolveClosed => child.once("close", resolveClosed)));
        let diagnostic = ""; child.stderr!.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
        child.on("message", (message: { type: string; result: object }) => {
          if (message.type === "ready") { ready.add(index); if (ready.size === 2) children.forEach(writer => writer.send("start")); }
          else if (message.type === "outcome") outcomes.set(index, message.result);
        });
        child.once("error", reject);
        child.once("close", code => {
          if (code !== 0 || !outcomes.has(index)) { reject(new Error(`Receipt process ${index} exited ${code}: ${diagnostic}`)); return; }
          exited++; if (exited === 2) resolve([outcomes.get(0)!, outcomes.get(1)!]);
        });
      }
    });
    expect(results[0]).toEqual(results[1]);
    expect(counts()).toEqual({ notes: 1, receipts: 1 });
    expect(db.prepare("SELECT id FROM ledger_notes").get()).toEqual({ id: (results[0] as { note_id: string }).note_id });
    expect(lookupWriteReceipt(db, request({ text: "original" }, { request_id: "race" }))).toEqual(results[0]);
  } finally {
    clearTimeout(timer);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(closed);
  }
}, 15000);
