import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, closeBug, closeLedger, createLedger } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { readBugField, readBugFields, type BugFieldOutcome, type BugFieldSelection, type ReadBugFieldsArgs } from "../src/bug-fields.js";

let work: string, project: string, db: Db, writer: Db | undefined, ledger: string, other: string, bugId: string;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const reproduction = { steps: ["Inspect the stored value."], observed: "Old value", expected: "Correct value" };

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-bug-fields-batch-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  db = openDb(join(work, "ledger.db"));
  ledger = createLedger(db, { project_key: "batch-fields", repo_path: project, name: "source" }).ledger_id;
  other = createLedger(db, { project_key: "batch-fields", repo_path: project, name: "other" }).ledger_id;
  bugId = addBug(db, { ledger_id: ledger, title: "Stored batch fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "Read the value.", invariant: "The value is correct.", failure: "The value is wrong.",
    evidence: "Stored evidence.", reproduction, smallest_safe_fix: "Correct the value.",
    severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["pipeline"], actor_id: "finder", model: "synthetic/batch-fields/1" }).bug_id;
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (writer?.open) writer.close(); writer = undefined;
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function read(selections: BugFieldSelection[], options: Partial<ReadBugFieldsArgs> = {}) {
  return readBugFields(db, { ledger_id: ledger, bug_id: bugId, selections, ...options });
}
function field(value: ReturnType<typeof read>["outcomes"][number]): BugFieldOutcome {
  expect(value.kind).toBe("field");
  if (value.kind !== "field") throw new Error("Expected a field outcome");
  return value;
}
function note(text: string) { appendBugNote(db, { ledger_id: ledger, bug_id: bugId, actor_id: "observer", text }); }
function exactBudget(result: ReturnType<typeof read>): number {
  result.max_bytes = 0;
  while (result.max_bytes !== bytes(result)) result.max_bytes = bytes(result);
  return result.max_bytes;
}

describe("bounded selections of one stored bug", () => {
  it("returns ordered typed selections, duplicate positions, a nullable blocker and selected-note metadata without writes", () => {
    note("Selected observation.");
    const before = db.serialize();
    const selections = [{ field_path: ["smallest_safe_fix"] }, { field_path: ["reproduction", "steps", "0"] },
      { field_path: ["blocking_reason"] }, { field_path: ["notes", "0", "text"] }, { field_path: ["smallest_safe_fix"] }];
    const result = read(selections, { bug_id: " b1 " });
    expect(result).toMatchObject({ ledger_id: ledger, bug_id: bugId, revision: 1, budget_scope: "result_data", max_bytes: 16_384 });
    expect(result.outcomes.map(outcome => outcome.input_index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.outcomes.map(outcome => outcome.field_path)).toEqual(selections.map(selection => selection.field_path));
    expect(result.outcomes[0]).toMatchObject({ kind: "field", value: "Correct the value.", hash: digest("Correct the value."), next_offset: null });
    expect(result.outcomes[1]).toMatchObject({ value: reproduction.steps[0], value_type: "string" });
    expect(result.outcomes[2]).toMatchObject({ value: "null", value_type: "null", length: 4, hash: digest(null) });
    expect(result.outcomes[3]).toMatchObject({ value: "Selected observation.", note_count: 1, note_index: 0 });
    expect(result.outcomes[4]).toEqual({ ...result.outcomes[0], input_index: 4 });
    expect(db.serialize()).toEqual(before);
  });

  it("matches the existing single-field display, type, hash and chunk semantics", () => {
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=?").run('{"n":1,"text":"1","flag":false,"nothing":null,"surrogate":"\\ud800"}', ledger);
    note("A\u{10400}BC");
    const paths = [["reproduction"], ["reproduction", "n"], ["reproduction", "text"], ["reproduction", "flag"],
      ["reproduction", "nothing"], ["reproduction", "surrogate"], ["notes", "0"], ["notes", "0", "text"]];
    const result = read(paths.map(field_path => ({ field_path })), { max_chars_per_field: 2 });
    for (const [index, field_path] of paths.entries()) {
      const { ledger_id: _ledger, bug_id: _bug, ...single } = readBugField(db, { ledger_id: ledger, bug_id: bugId, field_path, max_chars: 2 });
      const { kind: _kind, input_index: _index, field_path: _path, ...batch } = field(result.outcomes[index]);
      expect(batch).toEqual(single);
    }
  });

  it("reserves all mandatory outcomes before distributing bytes to large values", () => {
    db.prepare("UPDATE bugs SET evidence=? WHERE ledger_id=?").run("X".repeat(100_000), ledger);
    const selections = [{ field_path: ["evidence"] }, { field_path: ["smallest_safe_fix"] }, { field_path: ["blocking_reason"] }];
    const result = read(selections, { max_chars_per_field: 40_000, max_bytes: 1100 });
    expect(bytes(result)).toBeLessThanOrEqual(1100);
    expect(result.outcomes).toHaveLength(3);
    expect(field(result.outcomes[0]).next_offset).not.toBeNull();
    expect(field(result.outcomes[1]).value).toBe("Correct the value.");
    expect(field(result.outcomes[2]).value).toBe("null");
    const tiny = read(selections, { max_bytes: 900 });
    for (const outcome of tiny.outcomes) {
      const value = field(outcome);
      expect(value.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(value.next_offset).toBe(value.offset + value.value.length < value.length ? value.offset + value.value.length : null);
    }
    expect(() => read(selections, { max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("counts escaping, non-ASCII paths, values, envelope and completion metadata in the UTF-8 cap", () => {
    const text = '"\\\n\t\u0001\u00e9\u4e2d\u{10400}'.repeat(24);
    const key = 'escaped"\\\u00e9';
    db.prepare("UPDATE bugs SET reproduction=?,evidence=? WHERE ledger_id=?").run(JSON.stringify({ [key]: text }), text, ledger);
    const selections = [{ field_path: ["reproduction", key] }, { field_path: ["evidence"] }, { field_path: ["blocking_reason"] }];
    const full = read(selections);
    const minimum = { ...full, max_bytes: 1000, outcomes: full.outcomes.map(outcome => ({ ...field(outcome), value: "", next_offset: 0 })) };
    const start = bytes(minimum);
    for (let budget = start; budget < start + 60; budget++) {
      const result = read(selections, { max_bytes: budget });
      expect(bytes(result)).toBeLessThanOrEqual(budget);
      expect(result.outcomes).toHaveLength(3);
      for (const outcome of result.outcomes) {
        const value = field(outcome), original = value.input_index === 2 ? "null" : text;
        expect(value.value).toBe(original.slice(value.offset, value.offset + value.value.length));
        expect(value.next_offset).toBe(value.value.length === original.length ? null : value.value.length);
        expect(/^[\uDC00-\uDFFF]/.test(value.value)).toBe(false);
        expect(/[\uD800-\uDBFF]$/.test(value.value)).toBe(false);
      }
    }
  });

  it("retains every empty field marker at the exact metadata boundary and supports continuation", () => {
    db.prepare("UPDATE bugs SET evidence=? WHERE ledger_id=?").run("A\u{10400}BC", ledger);
    const selections = [{ field_path: ["evidence"] }, { field_path: ["smallest_safe_fix"] }];
    const full = read(selections);
    const minimum = { ...full, max_bytes: 1000, outcomes: full.outcomes.map(outcome => ({ ...field(outcome), value: "", next_offset: 0 })) };
    const budget = exactBudget(minimum);
    const result = read(selections, { max_bytes: budget });
    expect(bytes(result)).toBe(budget);
    for (const outcome of result.outcomes) expect(field(outcome)).toMatchObject({ value: "", offset: 0, next_offset: 0 });
    const continuations = result.outcomes.map(outcome => {
      const value = field(outcome);
      return { field_path: value.field_path, offset: value.next_offset!, expected_hash: value.hash };
    });
    expect(read(continuations, { max_bytes: budget }).outcomes).toEqual(result.outcomes);
    const larger = read(continuations, { max_bytes: budget + 100 });
    for (const outcome of larger.outcomes) expect(field(outcome).next_offset).toBeNull();
    expect(field(larger.outcomes[0]).value).toBe("A\u{10400}BC");
    expect(field(larger.outcomes[1]).value).toBe("Correct the value.");
    const fewer = read([continuations[0]], { max_bytes: budget });
    expect(field(fewer.outcomes[0])).toMatchObject({ value: "A\u{10400}BC", next_offset: null });
    const first = field(read([{ field_path: ["evidence"] }], { max_chars_per_field: 2 }).outcomes[0]);
    expect(first.value).toBe("A"); expect(first.next_offset).toBe(1);
    const second = field(read([{ field_path: ["evidence"], offset: first.next_offset!, expected_hash: first.hash }], { max_chars_per_field: 2 }).outcomes[0]);
    expect(second).toMatchObject({ value: "\u{10400}", offset: 1, next_offset: 3 });
    expect(() => read(selections, { max_bytes: budget - 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("uses the single-field reader when one legacy path exhausts the maximum batch budget", () => {
    const value = "ZZZZ", cap = 1_048_576;
    const prefix = Array<string>(4).fill("\u0001".repeat(40_000));
    const partial = "\u0001".repeat(14_000), base = read([{ field_path: ["evidence"] }]);
    const marker = (last: string) => ({ ...base, max_bytes: cap, outcomes: [{
      kind: "field", input_index: 0, field_path: ["reproduction", ...prefix, last], value_type: "string",
      hash: digest(value), value: "", length: value.length, offset: 0, next_offset: 0,
    }] });
    const delta = cap - bytes(marker(partial));
    expect(delta).toBeGreaterThanOrEqual(0);
    const last = partial + "\u0001".repeat(Math.floor(delta / 6)) + "x".repeat(delta % 6);
    const field_path = ["reproduction", ...prefix, last];
    const store = (path: string[]) => {
      const json = path.slice(1).reduceRight<unknown>((nested, key) => ({ [key]: nested }), value);
      db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=?").run(JSON.stringify(json), ledger);
    };
    store(field_path);
    const result = read([{ field_path }], { max_bytes: cap });
    expect(bytes(result)).toBe(cap);
    expect(field(result.outcomes[0])).toMatchObject({ value: "", offset: 0, next_offset: 0 });
    expect(() => read([{ field_path }], { max_bytes: cap + 1 })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_BYTES" }));
    const single = readBugField(db, { ledger_id: ledger, bug_id: bugId, field_path });
    expect(single).toMatchObject({ value, hash: digest(value), next_offset: null });
    const tooLarge = [...field_path.slice(0, -1), `${last}x`];
    store(tooLarge);
    expect(() => read([{ field_path: tooLarge }], { max_bytes: cap })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    expect(readBugField(db, { ledger_id: ledger, bug_id: bugId, field_path: tooLarge })).toMatchObject({ value, hash: single.hash, next_offset: null });
  });

  it("fits a completed short tail when its empty continuation marker would be larger", () => {
    const stored = `${"x".repeat(100_000)}Z`;
    db.prepare("UPDATE bugs SET evidence=? WHERE ledger_id=?").run(stored, ledger);
    const selections = [{ field_path: ["evidence"], offset: 100_000, expected_hash: digest(stored) }];
    const full = read(selections), budget = exactBudget(full);
    const result = read(selections, { max_bytes: budget });
    expect(field(result.outcomes[0])).toMatchObject({ value: "Z", offset: 100_000, next_offset: null });
    expect(bytes(result)).toBe(budget);
    expect(() => read(selections, { max_bytes: budget - 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("reuses selected JSON, repeated values and selected note rows without hydrating unrelated fields", () => {
    const stored = JSON.stringify({ selected: "value", sibling: "Large ignored sibling".repeat(10000) });
    db.prepare("UPDATE bugs SET reproduction=?,tags='[',categories='{',evidence=? WHERE ledger_id=?").run(stored, "Unrequested".repeat(10000), ledger);
    note("Selected body"); note("Unrequested body".repeat(1000));
    db.prepare("UPDATE bug_notes SET actor=? WHERE rowid=(SELECT MIN(rowid) FROM bug_notes)").run(Buffer.from([255, 0]));
    const prepare = vi.spyOn(db, "prepare"), parse = vi.spyOn(JSON, "parse");
    const result = read([{ field_path: ["reproduction", "selected"] }, { field_path: ["reproduction", "selected"] },
      { field_path: ["notes", "0", "text"] }, { field_path: ["notes", "0", "text"] }]);
    expect(field(result.outcomes[0]).value).toBe("value"); expect(field(result.outcomes[2]).value).toBe("Selected body");
    expect(parse.mock.calls.filter(([value]) => value === stored)).toHaveLength(1);
    const sql = prepare.mock.calls.map(([statement]) => statement);
    expect(sql.filter(statement => /SELECT .* FROM bug_notes WHERE rowid=\(/.test(statement))).toHaveLength(1);
    expect(sql.filter(statement => statement.includes("COUNT(*) AS count FROM bug_notes"))).toHaveLength(1);
    expect(sql.join("\n")).not.toMatch(/\b(?:tags|categories|evidence|bug_locations|attachments|edit_log)\b/);
    expect(sql.join("\n")).not.toMatch(/SELECT\s+(?:\*|created_at, actor, text)\s+FROM bug_notes/);
  });

  it("returns local missing, invalid-offset and stale-hash outcomes without losing other selections", () => {
    note("A\u{10400}BC");
    const selections = [{ field_path: ["smallest_safe_fix"], expected_hash: "0".repeat(64) },
      { field_path: ["reproduction", "missing"] }, { field_path: ["notes", "0", "text"], offset: 2, expected_hash: digest("A\u{10400}BC") },
      { field_path: ["notes", "5", "text"] }, { field_path: ["smallest_safe_fix"] }];
    const before = db.serialize(), result = read(selections);
    expect(result.outcomes.map(outcome => outcome.input_index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.outcomes[0]).toMatchObject({ kind: "field_error", code: "FIELD_CHANGED", current_hash: digest("Correct the value.") });
    expect(result.outcomes[1]).toMatchObject({ kind: "field_error", code: "FIELD_NOT_FOUND" });
    expect(result.outcomes[2]).toMatchObject({ kind: "field_error", code: "INVALID_OFFSET", length: 5 });
    expect(result.outcomes[3]).toMatchObject({ kind: "field_error", code: "FIELD_NOT_FOUND", note_count: 1, note_index: 5 });
    expect(field(result.outcomes[4]).value).toBe("Correct the value.");
    expect(bytes(result)).toBeLessThanOrEqual(result.max_bytes); expect(db.serialize()).toEqual(before);
  });

  it("uses note hashes when appended notes or ordinal shifts leave the bug revision unchanged", () => {
    note("Original selected note.");
    db.prepare("UPDATE bug_notes SET created_at='2026-01-02T00:00:00.000Z'").run();
    const first = read([{ field_path: ["notes", "0", "text"] }], { max_chars_per_field: 4 });
    const selected = field(first.outcomes[0]);
    note("Later appended note.");
    const continued = read([{ field_path: ["notes", "0", "text"], offset: 4, expected_hash: selected.hash }]);
    expect(continued.revision).toBe(first.revision);
    expect(field(continued.outcomes[0])).toMatchObject({ value: "inal selected note.", note_count: 2 });
    db.prepare("INSERT INTO bug_notes (ledger_id,bug_seq,created_at,actor,text) VALUES (?,1,'1900-01-01','earlier','Different note')").run(ledger);
    const shifted = read([{ field_path: ["notes", "0", "text"], offset: 4, expected_hash: selected.hash }, { field_path: ["title"] }]);
    expect(shifted.revision).toBe(first.revision);
    expect(shifted.outcomes[0]).toMatchObject({ kind: "field_error", code: "FIELD_CHANGED" });
    expect(field(shifted.outcomes[1]).value).toBe("Stored batch fixture");
  });

  it("keeps revision, selected roots, note count and note values in one deferred snapshot", () => {
    note("Original note."); writer = openDb(join(work, "ledger.db"));
    const prepare = db.prepare.bind(db); let changed = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!changed && sql.includes("COUNT(*) AS count FROM bug_notes")) {
        changed = true; expect(db.inTransaction).toBe(true);
        writer!.transaction(() => {
          writer!.prepare("UPDATE bugs SET smallest_safe_fix='Concurrent fix',revision=revision+1 WHERE ledger_id=?").run(ledger);
          writer!.prepare("INSERT INTO bug_notes (ledger_id,bug_seq,created_at,actor,text) VALUES (?,1,'1900-01-01','earlier','Concurrent note')").run(ledger);
        })();
      }
      return prepare(sql);
    });
    const selections = [{ field_path: ["smallest_safe_fix"] }, { field_path: ["notes", "0", "text"] }];
    const snapshot = read(selections);
    expect(changed).toBe(true); expect(snapshot.revision).toBe(1);
    expect(field(snapshot.outcomes[0]).value).toBe("Correct the value.");
    expect(field(snapshot.outcomes[1])).toMatchObject({ value: "Original note.", note_count: 1 });
    const later = read(selections);
    expect(later.revision).toBe(2); expect(field(later.outcomes[0]).value).toBe("Concurrent fix");
    expect(field(later.outcomes[1])).toMatchObject({ value: "Concurrent note", note_count: 2 });
  });

  it("reads absent source files and closed ledgers without filesystem calls or database changes", () => {
    note("Preserved note."); closeBug(db, { ledger_id: ledger, bug_id: bugId, resolution: "already_fixed", actor_id: "resolver" });
    closeLedger(db, { ledger_id: ledger }); rmSync(project, { recursive: true });
    const before = db.serialize();
    const spies = [vi.spyOn(fs, "readSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "realpathSync"), vi.spyOn(fs, "openSync"), vi.spyOn(fs, "accessSync"), vi.spyOn(fs.realpathSync, "native"), vi.spyOn(fs, "readFileSync")];
    syncBuiltinESMExports();
    const result = read([{ field_path: ["smallest_safe_fix"] }, { field_path: ["reproduction", "steps", "0"] }, { field_path: ["notes", "0", "text"] }]);
    expect(field(result.outcomes[0]).value).toBe("Correct the value.");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(db.serialize()).toEqual(before);
  });

  it("isolates ledger-local IDs and rejects moved addresses without redirecting", () => {
    const otherBug = addBug(db, { ledger_id: other, title: "Other ledger", location: { path: "app.ts", start_line: 1 },
      code_path: "Other", invariant: "Other", failure: "Other", evidence: "Other", reproduction,
      smallest_safe_fix: "Other fix", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/batch-fields/1" }).bug_id;
    expect(field(read([{ field_path: ["title"] }], { ledger_id: other, bug_id: otherBug }).outcomes[0]).value).toBe("Other ledger");
    expect(field(read([{ field_path: ["title"] }]).outcomes[0]).value).toBe("Stored batch fixture");
    const moved = moveBug(db, { ledger_id: ledger, bug_id: bugId, target_ledger_id: other, expected_revision: 1, actor_id: "mover" });
    expect(() => read([{ field_path: ["title"] }])).toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
    expect(field(read([{ field_path: ["title"] }], { ledger_id: other, bug_id: moved.bug_id }).outcomes[0]).value).toBe("Stored batch fixture");
    expect(() => read([{ field_path: ["title"] }], { ledger_id: "L-missing" })).toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND" }));
    expect(() => read([{ field_path: ["title"] }], { bug_id: "B-999" })).toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND" }));
  });

  it("reports selected storage corruption as a whole-call failure", () => {
    db.prepare("UPDATE bugs SET reproduction='{' WHERE ledger_id=?").run(ledger);
    expect(() => read([{ field_path: ["title"] }, { field_path: ["reproduction"] }])).toThrowError(expect.objectContaining({ code: "INVALID_JSON" }));
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=?").run('{"selected":"safe","unsafe":1e999}', ledger);
    expect(field(read([{ field_path: ["reproduction", "selected"] }]).outcomes[0]).value).toBe("safe");
    expect(() => read([{ field_path: ["reproduction", "unsafe"] }])).toThrowError(expect.objectContaining({ code: "UNREPRESENTABLE_JSON_NUMBER" }));
  });

  it("rejects malformed or oversized requests before SQL while leaving the single-field path depth unchanged", () => {
    const sparseSelections: BugFieldSelection[] = [], sparsePath = ["reproduction"];
    sparseSelections.length = 1; sparsePath.length = 2;
    const prepare = vi.spyOn(db, "prepare");
    const invalid: Partial<ReadBugFieldsArgs>[] = [{ ledger_id: "" }, { bug_id: "B-0" }, { selections: [] }, { selections: sparseSelections },
      { selections: Array.from({ length: 33 }, () => ({ field_path: ["title"] })) }, { selections: [{ field_path: sparsePath }] },
      { selections: [{ field_path: ["reproduction", ...Array<string>(16).fill("x")] }] }, { selections: [{ field_path: ["notes"] }] },
      { selections: [{ field_path: ["title"], offset: 1 }] }, { selections: [{ field_path: ["title"], offset: -1 }] },
      { selections: [{ field_path: ["title"], expected_hash: "invalid" }] }, { selections: [{ field_path: ["uid"] }] },
      { max_chars_per_field: 1 }, { max_chars_per_field: 40001 }, { max_bytes: 0 }, { max_bytes: 1048577 }, { max_bytes: NaN }];
    for (const options of invalid) expect(() => read([{ field_path: ["title"] }], options)).toThrow();
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockRestore();
    const nested = Array<string>(17).fill("x");
    let value: unknown = "deep"; for (const key of [...nested].reverse()) value = { [key]: value };
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=?").run(JSON.stringify(value), ledger);
    expect(readBugField(db, { ledger_id: ledger, bug_id: bugId, field_path: ["reproduction", ...nested] }).value).toBe("deep");
    expect(read(Array.from({ length: 32 }, () => ({ field_path: ["title"] }))).outcomes).toHaveLength(32);
  });
});
