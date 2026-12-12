import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listBugNotes, readBugField, readBugFields, readBugNote } from "../src/bug-fields.js";
import { getCompactBugs } from "../src/compact-reads.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { openDb, type Db } from "../src/db.js";
import { searchAttachments } from "../src/discovery.js";
import { searchTasks } from "../src/extended-ops.js";
import { addAttachment, addBug, addListItem, appendBugNote, createLedger, createList, editBug } from "../src/ops.js";
import { getMcpFeedback, listMcpFeedback, reportMcpFeedback, triageMcpFeedback } from "../src/product-feedback.js";
import { LedgerError } from "../src/util.js";
import { reportBug } from "../src/workflow.js";
import { duplicateEditArgs } from "./duplicate-test-helpers.js";

let work: string, db: Db, ledger: string; const bugs: string[] = [];
const COUNT = 9, wide = "\u{1F600}é\"\\\n";
// Sizes differ so that some records fit a page only alone and some not at all.
const size = (index: number) => [1, 40, 3, 260, 9, 0, 900, 30, 2][index % 9];
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-paging-"))); writeFileSync(join(work, "a.ts"), Array.from({ length: 40 }, (_, index) => `l${index}`).join("\n"));
  db = openDb(join(work, "l.db")); ledger = createLedger(db, { project_key: "p", repo_path: work, name: "n" }).ledger_id; bugs.length = 0;
  for (let index = 0; index < COUNT; index++) bugs.push(addBug(db, { ledger_id: ledger, title: `t${index} ${wide.repeat(size(index) / 4)}`, location: { path: "a.ts", start_line: index + 1, end_line: index + 1 }, code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: wide.repeat(60), smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/p/1" }).bug_id);
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
type Page = { next_cursor: string | null; max_bytes: number };
/** Reads every page at many budgets: each record once, in order, no reply over its limit. */
function everyBudget<P extends Page>(read: (max_bytes: number, cursor?: string) => P, ids: (page: P) => string[], expected: string[], limits: { from: number; to: number; step: number }) {
  let worked = 0, pagesSeen = 0;
  for (let budget = limits.from; budget <= limits.to; budget += limits.step) {
    const seen: string[] = []; let cursor: string | undefined;
    try {
      do {
        const page = read(budget, cursor);
        if (bytes(page) > budget) throw new Error(`Page of ${bytes(page)} bytes exceeds ${budget}`);
        if (ids(page).length === 0) throw new Error(`Empty page at ${budget}`);
        seen.push(...ids(page)); cursor = page.next_cursor ?? undefined; pagesSeen++;
      } while (cursor !== undefined);
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      expect(error.code, `budget ${budget}`).toBe("BUDGET_TOO_SMALL"); continue;
    }
    if (seen.join() !== expected.join()) expect(seen, `budget ${budget}`).toEqual(expected); worked++;
  }
  expect(worked).toBeGreaterThan(20); expect(pagesSeen).toBeGreaterThan(worked);
}

describe("every budget returns each record exactly once", () => {
  it("for task search", () => {
    const { list_id } = createList(db, { ledger_id: ledger, name: "l", actor_id: "a" });
    for (let index = 0; index < COUNT; index++) addListItem(db, { list_id, content: `c${index}${wide.repeat(size(index))}`, data: { index }, actor_id: "a" });
    const order = searchTasks(db, {}).tasks.map(task => task.item_id); expect(order).toHaveLength(COUNT);
    for (const limit of [100, COUNT, 4]) everyBudget((max_bytes, cursor) => searchTasks(db, { max_bytes, cursor, limit, include_data: true }), page => page.tasks.map(task => task.item_id), order, { from: 150, to: 6200, step: 53 });
  });
  it("for compact bug search and compact bug reads", () => {
    const order = searchCompactBugs(db, { ledger_ids: [ledger], max_bytes: 1_000_000 }).bugs.map(bug => bug.bug_id); expect([...order].sort()).toEqual([...bugs].sort());
    for (const limit of [100, COUNT, 4]) everyBudget((max_bytes, cursor) => searchCompactBugs(db, { ledger_ids: [ledger], max_bytes, cursor, limit }), page => page.bugs.map(bug => bug.bug_id), order, { from: 200, to: 6200, step: 53 });
    const references = [...bugs.map(bug_id => ({ ledger_id: ledger, bug_id })), { ledger_id: ledger, bug_id: "B-999" }, { ledger_id: "L-none", bug_id: "B-001" }];
    everyBudget((max_bytes, cursor) => getCompactBugs(db, { references, max_bytes, cursor }), page => page.outcomes.map(outcome => String(outcome.input_index)), references.map((_, index) => String(index)), { from: 150, to: 6200, step: 41 });
  });
  it("for attachment search", () => {
    const order = Array.from({ length: COUNT }, (_, index) => addAttachment(db, { ledger_id: ledger, bug_id: bugs[index], name: `log ${wide.repeat(size(index))}`, content: `${index}`, actor_id: "a" }).attachment_id).sort();
    for (const limit of [100, COUNT, 4]) everyBudget((max_bytes, cursor) => searchAttachments(db, { ledger_ids: [ledger], query: "log", max_bytes, cursor, limit }), page => page.attachments.map(entry => entry.attachment_id), order, { from: 200, to: 6200, step: 53 });
  });
  it("for bug notes, with and without their text", () => {
    for (let index = 0; index < COUNT; index++) appendBugNote(db, { ledger_id: ledger, bug_id: bugs[0], text: `n${index}${wide.repeat(size(index))}`, actor_id: "a" });
    const order = listBugNotes(db, { ledger_id: ledger, bug_id: bugs[0], limit: 100, max_bytes: 1_000_000 }).notes.map(note => note.note_id); expect(order).toHaveLength(COUNT);
    for (const [limit, include_text] of [[100, true], [COUNT, true], [4, true], [100, false]] as const) everyBudget((max_bytes, cursor) => listBugNotes(db, { ledger_id: ledger, bug_id: bugs[0], include_text, max_bytes, cursor, limit, max_chars_per_note: 500 }), page => page.notes.map(note => note.note_id), order, { from: 200, to: 5200, step: 53 });
    const note_index = listBugNotes(db, { ledger_id: ledger, bug_id: bugs[0], limit: 2 }).notes.map(note => note.note_index); expect(note_index).toEqual([COUNT - 1, COUNT - 2]);
  });
  it("for feedback about Ledger", () => {
    for (let index = 0; index < COUNT; index++) reportMcpFeedback(db, { request_id: `r${index}`, actor_id: "a", model: "m", kind: "bug", title: `f${index}${wide.repeat(Math.min(size(index), 40))}`, description: "d" }, () => ({ version: "1", schema: 20 }));
    const order = listMcpFeedback(db, { limit: 100, max_bytes: 1_000_000 }).feedback.map(entry => entry.feedback_id); expect(order).toHaveLength(COUNT);
    for (const limit of [100, COUNT, 4]) everyBudget((max_bytes, cursor) => listMcpFeedback(db, { max_bytes, cursor, limit }), page => page.feedback.map(entry => entry.feedback_id), order, { from: 200, to: 4200, step: 43 });
  });
});

describe("reading long text in parts", () => {
  it("rebuilds the exact text at every part size and budget", () => {
    const { note_id } = appendBugNote(db, { ledger_id: ledger, bug_id: bugs[0], text: wide.repeat(40), actor_id: "a" }) as { note_id: string }, at = { ledger_id: ledger, bug_id: bugs[0] };
    const rebuild = (read: (offset: number, expected_hash?: string) => { value: string; next_offset: number | null; hash: string; length: number }) => {
      let text = "", offset = 0, hash: string | undefined;
      for (;;) { const part = read(offset, hash); if (part.value.length === 0 || /[\ud800-\udbff]$|^[\udc00-\udfff]/.test(part.value)) throw new Error("Empty or split part"); text += part.value; hash = part.hash; if (part.next_offset === null) { expect(text).toHaveLength(part.length); return text; } expect(part.next_offset).toBe(text.length); offset = part.next_offset; }
    };
    for (let max_chars = 2; max_chars < 60; max_chars++) {
      expect(rebuild((offset, expected_hash) => readBugField(db, { ...at, field_path: ["evidence"], offset, expected_hash, max_chars }))).toBe(wide.repeat(60));
      expect(rebuild((offset, expected_hash) => readBugNote(db, { note_id, offset, expected_hash, max_chars }))).toBe(wide.repeat(40));
    }
    for (let max_bytes = 480; max_bytes < 1500; max_bytes += 17) expect(rebuild((offset, expected_hash) => {
      const read = readBugFields(db, { ...at, selections: [{ field_path: ["evidence"], offset, expected_hash }], max_bytes }); expect(bytes(read)).toBeLessThanOrEqual(max_bytes); return read.outcomes[0] as never;
    })).toBe(wide.repeat(60));
  });
  it("shares one budget between fields, using it up without starving any", () => {
    const selections = [["evidence"], ["title"], ["evidence"], ["code_path"]].map(field_path => ({ field_path })); let last = 0;
    for (let max_bytes = 1200; max_bytes < 3200; max_bytes += 31) {
      const read = readBugFields(db, { ledger_id: ledger, bug_id: bugs[0], selections, max_bytes }), lengths = read.outcomes.map(outcome => (outcome as { value: string }).value.length), complete = read.outcomes.every(outcome => (outcome as { next_offset: unknown }).next_offset === null);
      expect(bytes(read)).toBeLessThanOrEqual(max_bytes); if (!complete) expect(max_bytes - bytes(read)).toBeLessThan(24); expect(Math.abs(lengths[0] - lengths[2])).toBeLessThan(12); expect(lengths[0]).toBeGreaterThanOrEqual(last - 12); last = lengths[0];
    }
    expect(last).toBe(wide.length * 60);
  });
  it("refuses unusable selections, limits and continuations", () => {
    const at = { ledger_id: ledger, bug_id: bugs[0] }, refuses = (run: () => unknown, code: string, field: string) => expect(run).toThrowError(expect.objectContaining({ code, field }));
    for (const selection of [null, [], "title"]) refuses(() => readBugFields(db, { ...at, selections: [selection as never] }), "INVALID_SELECTIONS", "selections");
    for (const limit of [0, 101, 1.5]) refuses(() => listBugNotes(db, { ...at, limit }), "INVALID_LIMIT", "limit"); refuses(() => listBugNotes(db, { ...at, include_text: "no" as never }), "INVALID_FILTER", "include_text");
    for (const index of ["-1", "01", "1.0", "one", "9007199254740993"]) refuses(() => readBugField(db, { ...at, field_path: ["notes", index, "text"] }), "INVALID_FIELD_PATH", "field_path");
    for (const expected_hash of ["abc", "g".repeat(64), "0".repeat(65), 5]) refuses(() => readBugField(db, { ...at, field_path: ["title"], expected_hash: expected_hash as never }), "INVALID_HASH", "expected_hash");
    for (const note_id of ["", "N-1", `N-${"0".repeat(33)}`, 4]) refuses(() => readBugNote(db, { note_id: note_id as never }), "INVALID_NOTE_ID", "note_id"); refuses(() => readBugNote(db, { note_id: `N-${"0".repeat(32)}` }), "NOTE_NOT_FOUND", "note_id");
    refuses(() => readBugField(db, { ...at, field_path: ["title"], offset: 3 }), "EXPECTED_HASH_REQUIRED", "expected_hash");
  });
});

describe("feedback about Ledger", () => {
  const send = (patch: object) => reportMcpFeedback(db, { request_id: "r", actor_id: "a", model: "m", kind: "bug", title: "t", description: "d", ...patch }, () => ({ version: "1", schema: 20 })).feedback_id;
  it("is filtered by kind, status, model, tool and text, one at a time", () => {
    const plain = send({ request_id: "1" }), feature = send({ request_id: "2", kind: "feature" }), other = send({ request_id: "3", model: "n" }), tool = send({ request_id: "4", tool_name: "list_bugs" }), words = send({ request_id: "5", description: "Has NEEDLE inside" });
    triageMcpFeedback(db, { feedback_id: plain, status: "accepted", reason: "r", expected_revision: 1, actor_id: "a", model: "m" });
    const ids = (filter: object) => listMcpFeedback(db, filter).feedback.map(entry => entry.feedback_id);
    expect(ids({})).toEqual([words, tool, other, feature, plain]); expect(ids({ kind: "FEATURE" })).toEqual([feature]); expect(ids({ status: "Accepted" })).toEqual([plain]); expect(ids({ model: "n" })).toEqual([other]); expect(ids({ tool_name: "list_bugs" })).toEqual([tool]); expect(ids({ query: "needle" })).toEqual([words]); expect(ids({ kind: "bug", status: "new", model: "m" })).toEqual([words, tool]);
  });
  it("accepts the largest allowed lists and returns optional parts only when they were given", () => {
    const refs = Array.from({ length: 17 }, () => ({ kind: "ledger", ledger_id: ledger })), steps = Array.from({ length: 33 }, () => "s");
    for (const [patch, field] of [[{ context: { record_refs: refs } }, "context.record_refs"], [{ context: { record_refs: "x" } }, "context.record_refs"], [{ reproduction_steps: steps }, "reproduction_steps"], [{ reproduction_steps: "x" }, "reproduction_steps"], [{ tool_name: "t".repeat(129) }, "tool_name"], [{ title: "t".repeat(257) }, "title"]] as const) expect(() => send(patch)).toThrowError(expect.objectContaining({ field }));
    const full = send({ context: { record_refs: refs.slice(1) }, reproduction_steps: steps.slice(1), observed: "x".repeat(200) }); expect(getMcpFeedback(db, { feedback_id: full })).toMatchObject({ reproduction_steps: steps.slice(1), context: { record_refs: refs.slice(1) }, expected: null });
    expect(getMcpFeedback(db, { feedback_id: send({ request_id: "bare" }) })).toMatchObject({ reproduction_steps: null, context: null, observed: null, tool_name: null });
  });
  it("reports damaged rows instead of returning them", () => {
    const feedback_id = send({ reproduction_steps: ["s"] }); triageMcpFeedback(db, { feedback_id, status: "accepted", reason: "r", expected_revision: 1, actor_id: "a", model: "m" }); db.pragma("ignore_check_constraints = ON");
    for (const [table, column, value, field] of [["mcp_feedback", "created_at", "soon", "created_at"], ["mcp_feedback", "updated_at", "2026-13-01T00:00:00Z", "updated_at"], ["mcp_feedback", "kind", "BUG", "kind"], ["mcp_feedback", "title", "other", "payload_hash"], ["mcp_feedback", "steps_json", "[\"changed\"]", "payload_hash"], ["mcp_feedback", "status", "declined", "history.new_status"], ["mcp_feedback_history", "at", "x", "history.at"], ["mcp_feedback_history", "new_status", "new", "history.new_status"], ["mcp_feedback_history", "old_status", "deferred", "history.old_status"]] as const) {
      const old = db.prepare(`SELECT ${column} FROM ${table}`).pluck().get(); db.prepare(`UPDATE ${table} SET ${column}=?`).run(value);
      expect(() => getMcpFeedback(db, { feedback_id }), column).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field })); db.prepare(`UPDATE ${table} SET ${column}=?`).run(old);
    }
    expect(getMcpFeedback(db, { feedback_id })).toMatchObject({ status: "accepted", history: { events: [{ new_status: "accepted" }] } });
  });
});

describe("retrying a report that named an earlier duplicate", () => {
  it("returns the same hints, and reports them if they are damaged", () => {
    editBug(db, { ledger_id: ledger, bug_id: bugs[1], actor_id: "a", ...duplicateEditArgs(db, ledger, bugs[1], bugs[0]) });
    const args = { ledger_id: ledger, title: "new", location: { path: "a.ts", start_line: 2, end_line: 2 }, code_path: "c", invariant: "i", failure: "f", reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low" as const, confidence: "high" as const, categories: ["logic_bug" as const], actor_id: "finder", model: "synthetic/p/1", request_id: "again" };
    const first = reportBug(db, args), hints = first.existing_bugs_on_same_file; expect(hints).toEqual(expect.arrayContaining([expect.objectContaining({ bug_id: bugs[1], actionable: false, canonical_bug_ref: { ledger_id: ledger, bug_id: bugs[0] } })])); expect(reportBug(db, args)).toEqual(first);
    const row = db.prepare("SELECT rowid,result_json FROM operation_receipts WHERE operation='report_bug_hint_status'").get() as { rowid: number; result_json: string }, save = db.prepare("UPDATE operation_receipts SET result_json=? WHERE rowid=?"), statuses = JSON.parse(row.result_json) as object[];
    for (const damaged of [{}, [], statuses.slice(1), statuses.map(() => null), statuses.map(status => ({ ...status, bug_id: "B-777" }))]) { save.run(JSON.stringify(damaged), row.rowid); expect(() => reportBug(db, args)).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: expect.stringContaining("existing_bugs_on_same_file") as string })); }
    save.run(row.result_json, row.rowid); expect(reportBug(db, args)).toEqual(first);
  });
});
