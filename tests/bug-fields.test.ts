import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, closeBug, closeLedger, createLedger, getBug } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { BUG_FIELD_ROOTS, listBugNotes, readBugField, type ReadBugFieldArgs } from "../src/bug-fields.js";

let work: string, project: string, db: Db, writer: Db | undefined, ledger: string, other: string, bugId: string;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const reproduction = { steps: ["Inspect the stored value."], observed: "Old value", expected: "Correct value" };

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-bug-fields-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  db = openDb(join(work, "ledger.db"));
  ledger = createLedger(db, { project_key: "bug-fields", repo_path: project, name: "source" }).ledger_id;
  other = createLedger(db, { project_key: "bug-fields", repo_path: project, name: "target" }).ledger_id;
  bugId = addBug(db, { ledger_id: ledger, title: "Stored field fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "Read the value.", invariant: "The value is correct.", failure: "The value is wrong.",
    evidence: "Stored evidence.", reproduction, smallest_safe_fix: "Correct the value.",
    severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["pipeline"], actor_id: "finder", model: "synthetic/bug-fields/1" }).bug_id;
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (writer?.open) writer.close(); writer = undefined;
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function read(field_path: string[], options: Partial<ReadBugFieldArgs> = {}) {
  return readBugField(db, { ledger_id: ledger, bug_id: bugId, field_path, ...options });
}
function set(column: string, value: string | null) {
  if (!BUG_FIELD_ROOTS.includes(column as typeof BUG_FIELD_ROOTS[number]) || column === "notes") throw new Error("Invalid test field");
  db.prepare(`UPDATE bugs SET ${column}=? WHERE ledger_id=?`).run(value, ledger);
}
function note(text: string, actor = "observer") { appendBugNote(db, { ledger_id: ledger, bug_id: bugId, actor_id: actor, text }); }

describe("bounded stored bug fields", () => {
  it("returns typed hashes and raw strings while preserving stored rows", () => {
    const before = db.serialize();
    const result = read(["smallest_safe_fix"], { max_chars: 7 });
    expect(result).toEqual({ ledger_id: ledger, bug_id: bugId, value_type: "string", value: "Correct",
      length: 18, hash: hash("Correct the value."), offset: 0, next_offset: 7 });
    expect(read(["smallest_safe_fix"], { offset: result.next_offset!, max_chars: 40, expected_hash: result.hash.toUpperCase() }))
      .toMatchObject({ value: " the value.", offset: 7, next_offset: null, hash: result.hash });
    expect(db.serialize()).toEqual(before);
  });

  it.each([
    ["blocking_reason", null, "null"],
    ["reproduction", reproduction, "object"],
    ["tags", ["pipeline"], "array"],
    ["categories", ["logic_bug"], "array"],
  ] as const)("returns the complete selected %s value with its JSON hash", (field, value, type) => {
    expect(read([field])).toMatchObject({ value_type: type, value: JSON.stringify(value), hash: hash(value),
      length: JSON.stringify(value).length, offset: 0, next_offset: null });
  });

  it("does not confuse string displays with equivalent-looking typed JSON values", () => {
    set("evidence", "null");
    const text = read(["evidence"]), absent = read(["blocking_reason"]);
    expect(text.value).toBe(absent.value); expect(text.value_type).toBe("string"); expect(absent.value_type).toBe("null");
    expect(text.hash).not.toBe(absent.hash);
    set("reproduction", '{"number":1,"text":"1","flag":false,"nothing":null}');
    expect(read(["reproduction", "number"])).toMatchObject({ value: "1", value_type: "number", hash: hash(1) });
    expect(read(["reproduction", "text"])).toMatchObject({ value: "1", value_type: "string", hash: hash("1") });
    expect(read(["reproduction", "flag"])).toMatchObject({ value: "false", value_type: "boolean", hash: hash(false) });
    expect(read(["reproduction", "nothing"])).toMatchObject({ value: "null", value_type: "null", hash: hash(null) });
  });

  it("uses literal own keys and canonical array indices without inherited traversal", () => {
    set("reproduction", '{"steps":["first","second"],"":{"value":"empty key"},"__proto__":{"value":"own key"}}');
    expect(read(["reproduction", "steps", "1"]).value).toBe("second");
    expect(read(["reproduction", "", "value"]).value).toBe("empty key");
    expect(read(["reproduction", "__proto__", "value"]).value).toBe("own key");
    for (const field_path of [["reproduction", "constructor"], ["reproduction", "toString"], ["reproduction", "steps", "length"],
      ["reproduction", "steps", "01"], ["reproduction", "steps", "-1"], ["reproduction", "steps", "0.0"]]) {
      expect(() => read(field_path)).toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND" }));
    }
  });

  it("reads one narrow column even when unrelated JSON or notes are malformed or large", () => {
    set("reproduction", "{"); set("tags", "["); set("categories", "{");
    set("evidence", "Unrequested evidence".repeat(50_000)); note("Unrequested note".repeat(1000));
    const prepare = vi.spyOn(db, "prepare");
    expect(read(["smallest_safe_fix"]).value).toBe("Correct the value.");
    const sql = prepare.mock.calls.map(([statement]) => statement).join("\n");
    expect(sql).toContain("smallest_safe_fix AS selected_value");
    expect(sql).not.toMatch(/\b(?:reproduction|categories|tags|evidence|bug_notes|bug_locations|attachments|edit_log)\b/);
    expect(() => read(["reproduction"])).toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "reproduction", extra: { ledger_id: ledger, bug_id: bugId } }));
  });

  it("keeps string chunks and offsets on surrogate boundaries", () => {
    const value = "A\u{10400}BC"; set("smallest_safe_fix", value);
    const first = read(["smallest_safe_fix"], { max_chars: 2 });
    expect(first).toMatchObject({ value: "A", length: 5, next_offset: 1, hash: hash(value) });
    const middle = read(["smallest_safe_fix"], { offset: 1, max_chars: 2, expected_hash: first.hash });
    expect(middle).toMatchObject({ value: "\u{10400}", next_offset: 3, hash: first.hash });
    const end = read(["smallest_safe_fix"], { offset: 3, max_chars: 2, expected_hash: first.hash });
    expect(first.value + middle.value + end.value).toBe(value); expect(end.next_offset).toBeNull();
    expect(() => read(["smallest_safe_fix"], { offset: 2, expected_hash: first.hash }))
      .toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    expect(read(["smallest_safe_fix"], { offset: 5, expected_hash: first.hash })).toMatchObject({ value: "", next_offset: null, offset: 5 });
    expect(() => read(["smallest_safe_fix"], { offset: 6, expected_hash: first.hash }))
      .toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
  });

  it("requires a continuity hash and detects field changes without relying on the bug revision", () => {
    const first = read(["smallest_safe_fix"], { max_chars: 2 });
    for (const offset of [1, first.length]) expect(() => read(["smallest_safe_fix"], { offset }))
      .toThrowError(expect.objectContaining({ code: "EXPECTED_HASH_REQUIRED", field: "expected_hash" }));
    writer = openDb(join(work, "ledger.db"));
    writer.prepare("UPDATE bugs SET smallest_safe_fix='Changed value' WHERE ledger_id=?").run(ledger);
    expect(() => read(["smallest_safe_fix"], { offset: 2, expected_hash: first.hash }))
      .toThrowError(expect.objectContaining({ code: "FIELD_CHANGED", field: "expected_hash" }));
  });

  it("preserves escaped lone-surrogate values in opaque JSON hashing", () => {
    set("reproduction", '{"stored":"\\ud800"}');
    expect(read(["reproduction", "stored"])).toMatchObject({ value_type: "string", value: "\ud800", length: 1, hash: hash("\ud800") });
  });

  it("reports an unrepresentable selected JSON number or excessive serialization depth", () => {
    set("reproduction", '{"value":1e999}');
    expect(() => read(["reproduction", "value"])).toThrowError(expect.objectContaining({
      code: "UNREPRESENTABLE_JSON_NUMBER", field: "reproduction", extra: { ledger_id: ledger, bug_id: "B-001" },
    }));
    set("reproduction", `${"[".repeat(12_000)}0${"]".repeat(12_000)}`);
    expect(() => read(["reproduction"])).toThrowError(expect.objectContaining({ code: "FIELD_NOT_SERIALIZABLE" }));
  });
});

describe("one-note bug fields", () => {
  it("orders legacy note offsets by instant and keeps positional and stable-ID reads aligned", () => {
    const insert = db.prepare("INSERT INTO bug_notes (ledger_id,bug_seq,created_at,actor,text) VALUES (?,1,?,'fixture',?)");
    insert.run(ledger, "2026-01-01T09:00:00Z", "later");
    insert.run(ledger, "2026-01-01T10:00:00+02:00", "earlier");
    insert.run(ledger, "2026-01-01T080000Z", "unknown time");
    insert.run(ledger, "2026-01-01T08:00:00.000Z", "same instant");
    const reference = { ledger_id: ledger, bug_id: bugId };
    expect(getBug(db, { ...reference, check_files: false })).toMatchObject({ notes: [
      { text: "unknown time" }, { text: "earlier", created_at: "2026-01-01T10:00:00+02:00" }, { text: "same instant" }, { text: "later" },
    ] });
    const first = listBugNotes(db, { ...reference, limit: 1 });
    expect(first.notes).toMatchObject([{ note_index: 3, chunk: { value: "later" } }]);
    const rest = listBugNotes(db, { ...reference, cursor: first.next_cursor! });
    expect(rest.notes.map(note => note.chunk?.value)).toEqual(["same instant", "earlier", "unknown time"]);
    for (const note of [...first.notes, ...rest.notes]) expect(read(["notes", String(note.note_index), "text"]).value).toBe(note.chunk?.value);
  });

  it("orders notes by stored time and rowid and hydrates only the selected note column", () => {
    const insert = db.prepare("INSERT INTO bug_notes (ledger_id,bug_seq,created_at,actor,text) VALUES (?,1,?,?,?)");
    insert.run(ledger, "2026-01-02T00:00:00.000Z", "second", "later note");
    insert.run(ledger, "2026-01-01T00:00:00.000Z", "first", "earlier note");
    insert.run(ledger, "2026-01-01T00:00:00.000Z", "tie", "same-time note");
    const prepare = vi.spyOn(db, "prepare");
    const result = read(["notes", "1", "text"], { max_chars: 4 });
    expect(result).toMatchObject({ value: "same", hash: hash("same-time note"), note_count: 3, note_index: 1, next_offset: 4 });
    const sql = prepare.mock.calls.map(([statement]) => statement).join("\n");
    expect(sql).toMatch(/SELECT text AS selected_value FROM bug_notes WHERE rowid=\(\s*SELECT rowid FROM bug_notes/);
    expect(sql).not.toMatch(/SELECT\s+(?:\*|created_at, actor, text)\s+FROM bug_notes/);
    expect(read(["notes", "0", "actor"]).value).toBe("first");
    expect(read(["notes", "2", "created_at"]).value).toBe("2026-01-02T00:00:00.000Z");
    const full = { created_at: "2026-01-01T00:00:00.000Z", actor: "first", text: "earlier note" };
    expect(read(["notes", "0"])).toMatchObject({ value_type: "object", value: JSON.stringify(full), hash: hash(full), note_count: 3 });
  });

  it("does not pull unselected note fields or bodies into a text read", () => {
    note("selected body"); note("Large unrelated body".repeat(1000));
    db.prepare("UPDATE bug_notes SET actor=? WHERE rowid=(SELECT MIN(rowid) FROM bug_notes)").run(Buffer.from([255, 0]));
    expect(read(["notes", "0", "text"]).value).toBe("selected body");
    expect(() => read(["notes", "0"])).toThrowError(expect.objectContaining({ code: "INVALID_STORED_FIELD", field: "notes.actor" }));
  });

  it("detects ordinal shifts caused by note insertion without a bug revision change", () => {
    note("Initial note with enough text for continuation.");
    db.prepare("UPDATE bug_notes SET created_at='2026-01-02T00:00:00.000Z'").run();
    const first = read(["notes", "0", "text"], { max_chars: 4 });
    const revision = db.prepare("SELECT revision FROM bugs WHERE ledger_id=?").get(ledger);
    writer = openDb(join(work, "ledger.db"));
    writer.prepare("INSERT INTO bug_notes (ledger_id,bug_seq,created_at,actor,text) VALUES (?,1,'2026-01-01T00:00:00.000Z','earlier','Different earlier note')").run(ledger);
    expect(db.prepare("SELECT revision FROM bugs WHERE ledger_id=?").get(ledger)).toEqual(revision);
    expect(() => read(["notes", "0", "text"], { offset: 4, expected_hash: first.hash }))
      .toThrowError(expect.objectContaining({ code: "FIELD_CHANGED" }));
    expect(read(["notes", "1", "text"], { offset: 4, expected_hash: first.hash })).toMatchObject({ value: "ial note with enough text for continuation.", note_count: 2 });
  });

  it("allows continuation when an appended later note leaves the selected value unchanged", () => {
    note("Original selected note.");
    db.prepare("UPDATE bug_notes SET created_at='2026-01-01T00:00:00.000Z'").run();
    const first = read(["notes", "0", "text"], { max_chars: 4 }); note("New later note.");
    expect(read(["notes", "0", "text"], { offset: 4, expected_hash: first.hash }))
      .toMatchObject({ value: "inal selected note.", hash: first.hash, note_count: 2, note_index: 0 });
  });

  it("rejects aggregate notes and invalid or missing ordinals with explicit context", () => {
    for (const index of [undefined, "-1", "01", "1.5", "9007199254740992"]) {
      expect(() => read(index === undefined ? ["notes"] : ["notes", index]))
        .toThrowError(expect.objectContaining({ code: "INVALID_FIELD_PATH" }));
    }
    expect(() => read(["notes", "0", "text"]))
      .toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", extra: { ledger_id: ledger, bug_id: bugId, note_count: 0, note_index: 0 } }));
    note("one");
    expect(() => read(["notes", "0", "__proto__"]))
      .toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND" }));
    expect(() => read(["notes", "1", "text"]))
      .toThrowError(expect.objectContaining({ code: "FIELD_NOT_FOUND", extra: expect.objectContaining({ note_count: 1 }) }));
  });
});

describe("field-reader identity, snapshots and validation", () => {
  it("returns canonical IDs, reports missing owners and rejects moved addresses", () => {
    expect(read(["title"], { bug_id: " b1 " })).toMatchObject({ bug_id: "B-001" });
    expect(() => read(["notes", "0"], { bug_id: "B-999" })).toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND" }));
    expect(() => read(["title"], { ledger_id: "L-missing" })).toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND" }));
    const moved = moveBug(db, { ledger_id: ledger, bug_id: bugId, target_ledger_id: other, expected_revision: 1, actor_id: "mover" });
    expect(() => read(["title"])).toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
    expect(readBugField(db, { ledger_id: other, bug_id: moved.bug_id, field_path: ["title"] }).value).toBe("Stored field fixture");
  });

  it("reads a closed ledger without changing stored evidence or history", () => {
    note("Preserved observation."); closeBug(db, { ledger_id: ledger, bug_id: bugId, resolution: "already_fixed", actor_id: "resolver" });
    closeLedger(db, { ledger_id: ledger });
    const before = db.serialize();
    expect(read(["smallest_safe_fix"]).value).toBe("Correct the value.");
    expect(read(["notes", "0", "text"]).value).toBe("Preserved observation.");
    expect(db.serialize()).toEqual(before);
  });

  it("keeps lookup, selected note and count in the same deferred snapshot", () => {
    note("Original snapshot note."); writer = openDb(join(work, "ledger.db"));
    const prepare = db.prepare.bind(db); let changed = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!changed && sql.includes("COUNT(*) AS count FROM bug_notes")) {
        changed = true; expect(db.inTransaction).toBe(true);
        writer!.prepare("INSERT INTO bug_notes (ledger_id,bug_seq,created_at,actor,text) VALUES (?,1,'1900-01-01T00:00:00.000Z','earlier','Concurrent note')").run(ledger);
      }
      return prepare(sql);
    });
    expect(read(["notes", "0", "text"])).toMatchObject({ value: "Original snapshot note.", note_count: 1 });
    expect(changed).toBe(true);
    expect(read(["notes", "0", "text"])).toMatchObject({ value: "Concurrent note", note_count: 2 });
  });

  it("performs no current-file access, with a normal full read as a positive control", () => {
    const spies = [vi.spyOn(fs, "readSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "realpathSync"), vi.spyOn(fs, "openSync"), vi.spyOn(fs, "accessSync"), vi.spyOn(fs.realpathSync, "native"), vi.spyOn(fs, "readFileSync")];
    syncBuiltinESMExports();
    expect(read(["smallest_safe_fix"]).value).toBe("Correct the value.");
    expect(read(["reproduction", "steps", "0"]).value).toBe(reproduction.steps[0]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    getBug(db, { ledger_id: ledger, bug_id: bugId });
    expect(spies[0]).toHaveBeenCalled();
    expect(spies[1]).toHaveBeenCalled();
    expect(spies[2]).toHaveBeenCalled();
  });

  it("rejects malformed direct inputs without performing SQL", () => {
    const prepare = vi.spyOn(db, "prepare");
    const sparse = ["reproduction"]; sparse.length = 2;
    const invalid: Partial<ReadBugFieldArgs>[] = [
      { ledger_id: "" }, { bug_id: "" }, { bug_id: "B-0" }, { field_path: [] }, { field_path: sparse }, { field_path: [1 as unknown as string] },
      { field_path: ["uid"] }, { field_path: ["title FROM bugs; --"] }, { offset: -1 }, { offset: 1.5 }, { offset: NaN },
      { offset: Infinity }, { max_chars: 1 }, { max_chars: 40001 }, { max_chars: null as unknown as number },
      { expected_hash: "not-a-hash" }, { expected_hash: null as unknown as string }, { offset: 1 },
    ];
    for (const options of invalid) expect(() => read(["title"], options)).toThrow();
    expect(prepare).not.toHaveBeenCalled();
  });
});
