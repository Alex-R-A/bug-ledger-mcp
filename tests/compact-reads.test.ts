import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, closeBug, closeLedger, createLedger, editBug } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { COMPACT_MAX_BYTES, compactBugReader, compactScope, decodeCompactCursor, encodeCompactCursor, getCompactBugs, makeCompactPageSizer, type CompactBugsArgs, type CompactBugPage } from "../src/compact-reads.js";
import { duplicateEditArgs } from "./duplicate-test-helpers.js";

let work: string, database: string, db: Db, writer: Db | undefined;
let a: string, b: string, prefixed: string;
const ref = (ledger_id: string, bug_id = "B-001") => ({ ledger_id, bug_id });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
function bug(ledger_id: string, title: string) {
  return addBug(db, { ledger_id, title, location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "Synthetic evidence.",
    reproduction: { steps: ["Read."], observed: "one", expected: "zero" }, smallest_safe_fix: "Change.",
    severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["Pipeline"], actor_id: "finder" }).bug_id;
}
function cursorValue(cursor: string) { return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>; }
function changedCursor(cursor: string, changes: Record<string, unknown>) { return Buffer.from(JSON.stringify({ ...cursorValue(cursor), ...changes })).toString("base64url"); }
function pageBound(page: CompactBugPage, maximum: number) { expect(bytes(page)).toBeLessThanOrEqual(maximum); expect(page.max_bytes).toBe(maximum); expect(page.budget_scope).toBe("result_data"); }
function renameLedger(oldId: string, newId: string) {
  db.transaction(() => {
    db.pragma("defer_foreign_keys=ON");
    db.prepare("UPDATE ledgers SET id=? WHERE id=?").run(newId, oldId); db.prepare("UPDATE bugs SET ledger_id=? WHERE ledger_id=?").run(newId, oldId);
    db.prepare("UPDATE bug_locations SET ledger_id=? WHERE ledger_id=?").run(newId, oldId);
    db.prepare("UPDATE bug_events SET ledger_id=? WHERE ledger_id=?").run(newId, oldId);
    db.prepare("UPDATE project_ledgers SET ledger_id=? WHERE ledger_id=?").run(newId, oldId);
  })();
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-compact-read-"))); writeFileSync(join(work, "app.ts"), "synthetic first\nsynthetic second\n");
  database = join(work, "ledger.db"); db = openDb(database);
  a = createLedger(db, { project_key: "compact", repo_path: work, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "compact", repo_path: work, name: "B" }).ledger_id;
  prefixed = createLedger(db, { project_key: "compact", repo_path: work, name: "prefixed", bug_prefix: "AUDIT" }).ledger_id;
  bug(a, "A finding"); bug(b, "B finding"); bug(prefixed, "Prefixed finding");
});
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); writer?.close(); writer = undefined; db.close(); rmSync(work, { recursive: true, force: true }); });

describe("compact metadata projection", () => {
  it("preserves every input position and repeated aliases across qualified ledgers", () => {
    const result = getCompactBugs(db, { references: [ref(b), ref(a, "001"), ref(b, " b1 "), ref(prefixed, " b-audit-1 "), ref(a)] });
    expect(result.outcomes.map(row => [row.input_index, row.kind, "ledger_id" in row ? row.ledger_id : null, "bug_id" in row ? row.bug_id : null]))
      .toEqual([[0, "record", b, "B-001"], [1, "record", a, "B-001"], [2, "record", b, "B-001"], [3, "record", prefixed, "B-AUDIT-001"], [4, "record", a, "B-001"]]);
    expect(result.next_cursor).toBeNull(); pageBound(result, 16_384);
    expect(result.outcomes[0]).toEqual({ kind: "record", input_index: 0, ledger_id: b, bug_id: "B-001", revision: 1,
      title: "B finding", severity: "low", verdict: "pending", resolution: "open", duplicate_of: null,
      assigned_to: null, work_state: null, blocking_reason: null, commit_hash: null, locations: ["app.ts"] });
  });
  it("replaces the default projection while always retaining identity and revision", () => {
    expect(getCompactBugs(db, { references: [ref(a)], fields: [] }).outcomes).toEqual([{ kind: "record", input_index: 0, ledger_id: a, bug_id: "B-001", revision: 1 }]);
    expect(getCompactBugs(db, { references: [ref(a)], fields: ["tags", "locations"] }).outcomes).toEqual([{ kind: "record", input_index: 0,
      ledger_id: a, bug_id: "B-001", revision: 1, tags: ["pipeline"], locations: ["app.ts"] }]);
  });
  it("returns the qualified terminal duplicate root from closed ledgers", () => {
    const second = bug(a, "Second"), third = bug(a, "Third");
    editBug(db, { ledger_id: a, bug_id: second, actor_id: "reviewer", ...duplicateEditArgs(db, a, second, "B-001") });
    editBug(db, { ledger_id: a, bug_id: third, actor_id: "reviewer", ...duplicateEditArgs(db, a, third, second) });
    closeBug(db, { ledger_id: a, bug_id: "B-001", actor_id: "resolver", resolution: "already_fixed" }); closeLedger(db, { ledger_id: a });
    expect(getCompactBugs(db, { references: [ref(a, third)], fields: ["duplicate_of"] }).outcomes).toEqual([
      { kind: "record", input_index: 0, ledger_id: a, bug_id: third, revision: 2, duplicate_of: ref(a) },
    ]);
  });
  it("uses only selected narrow columns and performs no filesystem reads", () => {
    const prepare = vi.spyOn(db, "prepare");
    const fileSpies = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "realpathSync"), vi.spyOn(fs, "openSync"), vi.spyOn(fs, "accessSync"), vi.spyOn(fs.realpathSync, "native")]; syncBuiltinESMExports();
    expect(getCompactBugs(db, { references: [ref(a), ref(prefixed)], fields: ["title", "locations"] }).outcomes).toHaveLength(2);
    for (const spy of fileSpies) expect(spy).not.toHaveBeenCalled();
    const sql = prepare.mock.calls.map(([statement]) => statement).join("\n");
    expect(sql.match(/SELECT seq, public_id, revision, title FROM bugs/g)).toHaveLength(1);
    expect(sql.match(/SELECT path FROM bug_locations/g)).toHaveLength(1);
    expect(sql.match(/SELECT id FROM ledgers WHERE id=/g)).toHaveLength(1);
    expect(sql).not.toMatch(/SELECT\s+\*|\b(?:reproduction|evidence|excerpt|content|file_hash|content_hash|bug_notes|edit_log|attachments|categories|tags|blocking_reason)\b/i);
  });
});

describe("ordered lookup outcomes", () => {
  it("requires room for a missing-ledger code instead of returning a record stub", () => {
    for (let max_bytes = 115; max_bytes < 144; max_bytes++) {
      expect(() => getCompactBugs(db, { references: [ref("L-missing")], fields: [], max_bytes }))
        .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    }
    const result = getCompactBugs(db, { references: [ref("L-missing")], fields: [], max_bytes: 144 });
    expect(result.outcomes).toEqual([{ kind: "lookup_error", input_index: 0, code: "LEDGER_NOT_FOUND" }]);
    expect(bytes(result)).toBe(144);
  });
  it.each([false, true])("preserves errors in a mixed terminal page, missing first: %s", missingFirst => {
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("x".repeat(20_000), a);
    const references = missingFirst ? [ref("L-missing"), ref(a)] : [ref(a), ref("L-missing")];
    const outcomes = missingFirst
      ? [{ kind: "lookup_error", input_index: 0, code: "LEDGER_NOT_FOUND" }, { kind: "truncated", input_index: 1 }]
      : [{ kind: "truncated", input_index: 0 }, { kind: "lookup_error", input_index: 1, code: "LEDGER_NOT_FOUND" }];
    const expected = { outcomes, next_cursor: null, budget_scope: "result_data", max_bytes: 999 };
    const max_bytes = bytes(expected); expected.max_bytes = max_bytes;
    expect(getCompactBugs(db, { references, fields: ["title"], max_bytes })).toEqual(expected);
    expect(() => getCompactBugs(db, { references, fields: ["title"], max_bytes: max_bytes - 1 }))
      .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });
  it("does not replace an error code when an ordinary continuation cannot fit it", () => {
    const references = Array.from({ length: 20 }, () => ref("L-missing"));
    const fields: [] = [], scope = compactScope({ references, fields });
    const page = { outcomes: [{ kind: "lookup_error", input_index: 0, code: "LEDGER_NOT_FOUND" }],
      next_cursor: encodeCompactCursor("get_compact_bugs", scope, 1), budget_scope: "result_data", max_bytes: 999 };
    const max_bytes = bytes(page) - 1;
    expect(() => getCompactBugs(db, { references, fields, max_bytes })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    const result = getCompactBugs(db, { references, fields, max_bytes: max_bytes + 1 });
    expect(result.outcomes).toEqual([{ kind: "lookup_error", input_index: 0, code: "LEDGER_NOT_FOUND" }]);
    expect(result.next_cursor).not.toBeNull();
    pageBound(result, max_bytes + 1);
  });
  it("retains error codes across ordinary pages containing oversized records", () => {
    db.prepare("UPDATE bugs SET title=?").run("x".repeat(20_000));
    const references = [ref(a), ref("L-missing"), ref(b)], outcomes: CompactBugPage["outcomes"] = [];
    let cursor: string | undefined;
    do {
      const result = getCompactBugs(db, { references, fields: ["title"], max_bytes: 500, cursor });
      pageBound(result, 500); outcomes.push(...result.outcomes); cursor = result.next_cursor ?? undefined;
    } while (cursor);
    expect(outcomes).toEqual([
      { kind: "truncated", input_index: 0, ledger_id: a, bug_id: "B-001", revision: 1 },
      { kind: "lookup_error", input_index: 1, code: "LEDGER_NOT_FOUND" },
      { kind: "truncated", input_index: 2, ledger_id: b, bug_id: "B-001", revision: 1 },
    ]);
  });
  it("retains missing, moved, wrong-ledger and contextual prefix errors per input", () => {
    moveBug(db, { ledger_id: prefixed, bug_id: "B-AUDIT-001", target_ledger_id: a, expected_revision: 1, actor_id: "mover" });
    const result = getCompactBugs(db, { references: [ref("L-missing"), ref(a, "B-999"), ref(prefixed, "B-AUDIT-001"), ref(b, "B-AUDIT-001"), ref(a, "B-002"), ref("L-missing")] });
    expect(result.outcomes).toEqual([
      { kind: "lookup_error", input_index: 0, code: "LEDGER_NOT_FOUND" }, { kind: "lookup_error", input_index: 1, code: "BUG_NOT_FOUND" },
      { kind: "lookup_error", input_index: 2, code: "BUG_MOVED", current_ledger_id: a, current_bug_id: "B-AUDIT-001" },
      { kind: "lookup_error", input_index: 3, code: "BUG_WRONG_LEDGER", current_ledger_id: a, current_bug_id: "B-AUDIT-001" },
      { kind: "lookup_error", input_index: 4, code: "INVALID_BUG_ID" }, { kind: "lookup_error", input_index: 5, code: "LEDGER_NOT_FOUND" },
    ]);
  });
  it("omits oversized current locators explicitly instead of echoing large addresses", () => {
    const hugeId = `L-${"x".repeat(10_000)}`; renameLedger(b, hugeId);
    moveBug(db, { ledger_id: prefixed, bug_id: "B-AUDIT-001", target_ledger_id: hugeId, expected_revision: 1, actor_id: "mover" });
    const result = getCompactBugs(db, { references: [ref(prefixed, "B-AUDIT-001")], max_bytes: 200 });
    expect(result.outcomes).toEqual([{ kind: "lookup_error", input_index: 0, code: "BUG_MOVED", current_locator_omitted: true }]); pageBound(result, 200);
  });
});

describe("compact page size accounting", () => {
  it("matches full serialization as the envelope and immutable array items change", () => {
    const size = makeCompactPageSizer("items");
    const first = { text: "\u00e9\u6f22\"\\\n", nested: [null, true, "\ud83d\ude00"] };
    const second = { truncated: true, text: "replacement" };
    const page: { items: object[]; returned: number; truncated: boolean; next_cursor: string | null; max_bytes: number } =
      { items: [first], returned: 9, truncated: false, next_cursor: "cursor", max_bytes: 99 };
    expect(size(page)).toBe(bytes(page));
    page.items.push(second); page.returned = 10; page.truncated = true; page.max_bytes = 100;
    expect(size(page)).toBe(bytes(page));
    page.items[0] = { text: "\u00e9\n", nested: [] }; page.next_cursor = null;
    expect(size(page)).toBe(bytes(page));
    page.items.length = 0; page.returned = 0;
    expect(size(page)).toBe(bytes(page));
  });
  it("serializes a retained item once while accounting for replacement objects", () => {
    let serialized = 0;
    const item = { toJSON() { serialized++; return { title: "\u00e9" }; } };
    const size = makeCompactPageSizer("items"), page = { items: [item], next_cursor: "x" };
    size(page); size(page); expect(serialized).toBe(1);
    page.items[0] = { toJSON() { serialized++; return { title: "other" }; } };
    size(page); expect(serialized).toBe(2);
  });
});

describe("whole JSON UTF-8 byte budget and continuation", () => {
  it("uses exact encoded bytes for Unicode, escaped text and the full envelope", () => {
    const title = "\u00e9\u6f22\"\\\n".repeat(25); db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run(title, a);
    const expected = { outcomes: [{ kind: "record", input_index: 0, ledger_id: a, bug_id: "B-001", revision: 1, title }], next_cursor: null, budget_scope: "result_data", max_bytes: 999 };
    const exact = bytes(expected); expected.max_bytes = exact;
    const result = getCompactBugs(db, { references: [ref(a)], fields: ["title"], max_bytes: exact });
    expect(result).toEqual(expected); expect(bytes(result)).toBe(exact);
    const smaller = getCompactBugs(db, { references: [ref(a)], fields: ["title"], max_bytes: exact - 1 });
    expect(smaller.outcomes).toEqual([{ kind: "truncated", input_index: 0, ledger_id: a, bug_id: "B-001", revision: 1 }]); pageBound(smaller, exact - 1);
  });
  it("stops before a record that fits a fresh page and permits a larger continuation budget", () => {
    db.prepare("UPDATE bugs SET title=?").run("x".repeat(150)); const references = [ref(a), ref(b), ref(a)];
    const first = getCompactBugs(db, { references, fields: ["title"], max_bytes: 650 });
    expect(first.outcomes).toHaveLength(1); expect(first.outcomes[0]).toMatchObject({ kind: "record", input_index: 0 });
    expect(cursorValue(first.next_cursor!).next).toBe(1); pageBound(first, 650);
    const second = getCompactBugs(db, { references, fields: ["title"], max_bytes: 900, cursor: first.next_cursor! });
    expect(second.outcomes.map(row => [row.kind, row.input_index])).toEqual([["record", 1], ["record", 2]]); expect(second.next_cursor).toBeNull(); pageBound(second, 900);
  });
  it("returns explicit stubs for oversized metadata and identities while advancing", () => {
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("x".repeat(20_000), a);
    const result = getCompactBugs(db, { references: [ref(a), ref(b)], fields: ["title"], max_bytes: 500 });
    expect(result.outcomes[0]).toEqual({ kind: "truncated", input_index: 0, ledger_id: a, bug_id: "B-001", revision: 1 }); pageBound(result, 500);
    const hugeId = `L-${"x".repeat(10_000)}`; renameLedger(b, hugeId);
    const huge = getCompactBugs(db, { references: [ref(hugeId)], fields: [], max_bytes: 150 });
    expect(huge.outcomes).toEqual([{ kind: "truncated", input_index: 0 }]); expect(huge.next_cursor).toBeNull(); pageBound(huge, 150);
  });
  it("keeps bounded outcomes across boundary budgets without omitted tail arrays", () => {
    const references = [ref(a), ref("L-missing"), ref(a, "B-999"), ref(b), ref(a)]; db.prepare("UPDATE bugs SET title=?").run("\u6f22\"\\".repeat(100));
    for (const max_bytes of [125, 200, 350, 400, 500, 700, 1000, 1300, 2000]) {
      const indexes: number[] = []; let cursor: string | undefined;
      for (let pageNumber = 0; pageNumber < references.length; pageNumber++) {
        let result: CompactBugPage;
        try { result = getCompactBugs(db, { references, fields: ["title"], max_bytes, cursor }); }
        catch (error) { expect(error).toMatchObject({ code: "BUDGET_TOO_SMALL" }); expect(indexes).toEqual([]); break; }
        pageBound(result, max_bytes); expect(result).not.toHaveProperty("omitted"); expect(result).not.toHaveProperty("errors");
        expect(result.outcomes.length).toBeGreaterThan(0); indexes.push(...result.outcomes.map(row => row.input_index));
        if (!result.next_cursor) { expect(indexes).toEqual([0, 1, 2, 3, 4]); break; }
        expect(cursorValue(result.next_cursor).next).toBe(indexes.length); cursor = result.next_cursor;
      }
    }
  });
  it("does not inspect lookup errors from the unvisited tail", () => {
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("x".repeat(150), a); const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = originalPrepare(sql);
      if (sql.includes("FROM ledgers")) {
        const original = statement.get;
        statement.get = ((...params: unknown[]) => { if (params[0] === "L-tail") throw new Error("Tail was read."); return Reflect.apply(original, statement, params); }) as typeof statement.get;
      }
      return statement;
    });
    const result = getCompactBugs(db, { references: [ref(a), ref(a), ref("L-tail")], fields: ["title"], max_bytes: 650 });
    expect(result.outcomes.map(row => row.input_index)).toEqual([0]); expect(cursorValue(result.next_cursor!).next).toBe(1);
  });
});

describe("validation, cursors and selected storage faults", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("rejects unsafe max_bytes=%s before reads", max_bytes => {
    const prepare = vi.spyOn(db, "prepare"); expect(() => getCompactBugs(db, { references: [ref(a)], max_bytes })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_BYTES" })); expect(prepare).not.toHaveBeenCalled();
  });
  it("rejects a tiny budget and clamps a valid oversized budget", () => {
    expect(() => getCompactBugs(db, { references: [ref(a)], max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    pageBound(getCompactBugs(db, { references: [ref(a)], max_bytes: Number.MAX_SAFE_INTEGER }), COMPACT_MAX_BYTES);
  });
  it("returns a complete terminal page when the cursor envelope cannot fit", () => {
    const result = getCompactBugs(db, { references: [ref("L-missing-one"), ref("L-missing-two")], fields: [], max_bytes: 260 });
    expect(result.outcomes).toEqual([{ kind: "lookup_error", input_index: 0, code: "LEDGER_NOT_FOUND" }, { kind: "lookup_error", input_index: 1, code: "LEDGER_NOT_FOUND" }]);
    expect(result.next_cursor).toBeNull(); pageBound(result, 260);
  });
  it.each([[], Array.from({ length: 101 }, () => ({ ledger_id: "L", bug_id: "B-001" })), [null], [{ ledger_id: " ", bug_id: "B-001" }], [{ ledger_id: "x".repeat(40_001), bug_id: "B-001" }]].map(references => ({ references })))("validates all reference shapes before reads", ({ references }) => {
    const prepare = vi.spyOn(db, "prepare"); expect(() => getCompactBugs(db, { references } as unknown as CompactBugsArgs)).toThrowError(expect.objectContaining({ code: "INVALID_REFERENCES" })); expect(prepare).not.toHaveBeenCalled();
  });
  it.each(["B-0", "B-A--B-001", "B-REVIEW-9007199254740992", "bad"])("rejects malformed syntax %s in an otherwise unvisited tail", bug_id => {
    const prepare = vi.spyOn(db, "prepare"); expect(() => getCompactBugs(db, { references: [ref(a), ref("L-missing", bug_id)], max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID" })); expect(prepare).not.toHaveBeenCalled();
  });
  it("accepts 100 repeated inputs without deduplication and rejects body projections", () => {
    expect(getCompactBugs(db, { references: Array.from({ length: 100 }, () => ref(a)), fields: [], max_bytes: 100_000 }).outcomes).toHaveLength(100);
    for (const fields of [["evidence"], ["notes"], ["history"], ["excerpt"], ["file_hash"], null]) expect(() => getCompactBugs(db, { references: [ref(a)], fields } as unknown as CompactBugsArgs))
      .toThrowError(expect.objectContaining({ code: "INVALID_FIELDS" }));
  });
  it("rejects sparse arrays before database access", () => {
    const prepare = vi.spyOn(db, "prepare"), references: CompactBugsArgs["references"] = [], fields: NonNullable<CompactBugsArgs["fields"]> = [];
    references.length = 1; fields.length = 1;
    expect(() => getCompactBugs(db, { references })).toThrowError(expect.objectContaining({ code: "INVALID_REFERENCES" }));
    expect(() => getCompactBugs(db, { references: [ref(a)], fields })).toThrowError(expect.objectContaining({ code: "INVALID_FIELDS" }));
    expect(prepare).not.toHaveBeenCalled();
  });
  it("binds cursors to normalized ordered references, projection and tool, excluding the budget", () => {
    db.prepare("UPDATE bugs SET title=?").run("x".repeat(150));
    const references = [ref(a), ref(b), ref(a)], first = getCompactBugs(db, { references, fields: ["title"], max_bytes: 650 }), cursor = first.next_cursor!;
    expect(getCompactBugs(db, { references: [ref(a, " b1 "), ref(b, "001"), ref(a)], fields: ["title"], cursor, max_bytes: 1200 }).outcomes.map(row => row.input_index)).toEqual([1, 2]);
    for (const args of [{ references: [ref(b), ref(a), ref(a)], fields: ["title"] }, { references, fields: [] }]) expect(() => getCompactBugs(db, { ...args, cursor } as CompactBugsArgs)).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => getCompactBugs(db, { references, fields: ["title"], cursor: changedCursor(cursor, { tool: "search_bugs" }) })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    for (const badCursor of ["!", "a".repeat(513), changedCursor(cursor, { version: 2 }), changedCursor(cursor, { next: -1 }), changedCursor(cursor, { next: 4 }), changedCursor(cursor, { next: 1.5 }), changedCursor(cursor, { next: Number.MAX_SAFE_INTEGER + 1 })]) expect(() => getCompactBugs(db, { references, fields: ["title"], cursor: badCursor }))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
  });
  it("ignores unselected JSON corruption and fails the whole call for selected tags", () => {
    db.prepare("UPDATE bugs SET reproduction='bad',categories='bad',tags='bad' WHERE ledger_id=?").run(a);
    expect(getCompactBugs(db, { references: [ref(a)] }).outcomes[0]).toMatchObject({ kind: "record", title: "A finding" });
    expect(() => getCompactBugs(db, { references: [ref(b), ref(a)], fields: ["tags"] })).toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY" }));
  });
  it("validates identity revision and selected scalar types", () => {
    db.prepare("UPDATE bugs SET title=CAST(x'00' AS BLOB) WHERE ledger_id=?").run(a);
    expect(getCompactBugs(db, { references: [ref(a)], fields: [] }).outcomes[0]).toMatchObject({ kind: "record" });
    expect(() => getCompactBugs(db, { references: [ref(a)], fields: ["title"] })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "title" }));
    db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=?").run(a);
    expect(() => getCompactBugs(db, { references: [ref(a)], fields: [] })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "revision" }));
  });
  it.each(["b-audit-1", "B-001", "B-AUDIT-0001", " B-AUDIT-001 "])("rejects stored noncanonical public_id %s", public_id => {
    db.prepare("UPDATE bugs SET public_id=? WHERE ledger_id=?").run(public_id, a);
    expect(() => compactBugReader(db, [])(a, 1)).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "public_id" }));
  });
  it("permits a canonical public suffix different from the current local sequence", () => {
    db.prepare("UPDATE bugs SET public_id='B-AUDIT-099' WHERE ledger_id=?").run(a);
    expect(getCompactBugs(db, { references: [ref(a, "B-AUDIT-099")], fields: [] }).outcomes).toEqual([{ kind: "record", input_index: 0, ledger_id: a, bug_id: "B-AUDIT-099", revision: 1 }]);
  });
  it("distinguishes malformed fingerprints from stale membership on shared cursors", () => {
    const scope = compactScope(["scope"]), first = compactScope(["first"]), second = compactScope(["second"]);
    const cursor = encodeCompactCursor("test", scope, 1, first);
    expect(decodeCompactCursor(cursor, "test", scope, 2, first)).toBe(1);
    for (const next of [0, 2]) {
      const boundary = encodeCompactCursor("test", scope, next, first);
      expect(() => decodeCompactCursor(boundary, "test", scope, 2, first))
        .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
      expect(() => decodeCompactCursor(boundary, "test", scope, 2, second))
        .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    }
    expect(() => decodeCompactCursor(cursor, "test", scope, 2, second)).toThrowError(expect.objectContaining({ code: "CURSOR_STALE", retry: "after_refresh" }));
    expect(() => decodeCompactCursor(cursor, "test", scope, 0, second)).toThrowError(expect.objectContaining({ code: "CURSOR_STALE", retry: "after_refresh" }));
    expect(() => decodeCompactCursor(encodeCompactCursor("test", scope, 1), "test", scope, 2, first)).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    expect(() => decodeCompactCursor(cursor, "different", scope, 2, second)).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  });
  it.each(["not-json", "{}", "[1]"])("rejects selected malformed tags %s even when the record would truncate", tags => {
    db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=?").run(tags, a);
    expect(() => getCompactBugs(db, { references: [ref(a)], fields: ["tags"], max_bytes: 150 })).toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY" }));
  });
  it("rejects selected duplicate corruption while ignoring it when unselected", () => {
    db.prepare("UPDATE bugs SET duplicate_of_uid=uid WHERE ledger_id=?").run(a);
    expect(getCompactBugs(db, { references: [ref(a)], fields: [] }).outcomes[0]).toMatchObject({ kind: "record" });
    expect(() => getCompactBugs(db, { references: [ref(a)], fields: ["duplicate_of"] })).toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
  });
  it("propagates native storage errors rather than returning partial outcomes", () => {
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(sql => { if (sql.includes("SELECT path FROM bug_locations")) throw new Database.SqliteError("injected", "SQLITE_IOERR"); return prepare(sql); });
    expect(() => getCompactBugs(db, { references: [ref("L-missing"), ref(a)] })).toThrowError(expect.objectContaining({ code: "SQLITE_IOERR" }));
  });
});

describe("one database snapshot per compact page", () => {
  it("holds one metadata view across concurrent synthetic writes", () => {
    writer = openDb(database); const prepare = db.prepare.bind(db), transaction = vi.spyOn(db, "transaction"); let changed = false;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      expect(db.inTransaction).toBe(true); const statement = prepare(sql);
      if (sql.startsWith("SELECT seq, public_id, revision")) {
        const original = statement.get;
        statement.get = ((...params: unknown[]) => {
          const row = Reflect.apply(original, statement, params);
          if (!changed && params[0] === a) { changed = true; editBug(writer!, { ledger_id: b, bug_id: "B-001", actor_id: "concurrent-writer", title: "B changed" }); }
          return row;
        }) as typeof statement.get;
      }
      return statement;
    });
    const result = getCompactBugs(db, { references: [ref(a), ref(b)], fields: ["title"] });
    expect(changed).toBe(true); expect(transaction).toHaveBeenCalledTimes(1); expect(result.outcomes[1]).toMatchObject({ title: "B finding", revision: 1 });
    vi.restoreAllMocks(); expect(getCompactBugs(db, { references: [ref(b)], fields: ["title"] }).outcomes[0]).toMatchObject({ title: "B changed", revision: 1 });
  });
});
