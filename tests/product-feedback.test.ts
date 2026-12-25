import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import { appendMcpFeedbackNote, getMcpFeedback, listMcpFeedback, MCP_FEEDBACK_MAX_BYTES, reportMcpFeedback, triageMcpFeedback,
  type FeedbackServerContext, type McpFeedbackStatus, type ReportMcpFeedbackArgs } from "../src/product-feedback.js";

let directory: string, database: string, db: Db;
const provenance: FeedbackServerContext = { version: "synthetic-1", schema: SCHEMA_VERSION, commit: "synthetic-commit", built_at: "2026-01-01T00:00:00.000Z" };
const args: ReportMcpFeedbackArgs = { actor_id: "synthetic-customer", model: "declared-model", request_id: "report-1", kind: "bug",
  title: "Manual product report", description: "The caller observed unexpected product behavior.", tool_name: "list_bugs",
  observed: "A caller observation", expected: "The expected result", reproduction_steps: ["Open synthetic fixture", "Call the tool"],
  context: { record_refs: [{ kind: "ledger", ledger_id: "L-self-reported" }, { kind: "bug", ledger_id: "L-self-reported", bug_id: "B-001" },
    { kind: "item", ledger_id: "L-other", item_id: "item-self-reported" }] } };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-product-feedback-"));
  database = join(directory, "synthetic.db"); db = openDb(database);
});
afterEach(() => { vi.restoreAllMocks(); if (db.open) db.close(); rmSync(directory, { recursive: true, force: true }); });

function report(overrides: Partial<ReportMcpFeedbackArgs> = {}) { return reportMcpFeedback(db, { ...args, ...overrides }, () => provenance); }
function triage(feedbackId: string, status: McpFeedbackStatus, revision: number, reason = "Manual decision") {
  return triageMcpFeedback(db, { feedback_id: feedbackId, status, expected_revision: revision, reason, actor_id: "synthetic-triager", model: "declared-triager" });
}
function counts() {
  return { reports: db.prepare("SELECT COUNT(*) FROM mcp_feedback").pluck().get(), history: db.prepare("SELECT COUNT(*) FROM mcp_feedback_history").pluck().get() };
}
function byteLength(value: unknown) { return Buffer.byteLength(JSON.stringify(value), "utf8"); }

describe("manual global product reports", () => {
  it("stores declared observations and qualified references without creating ordinary bugs or work", () => {
    const saved = report();
    expect(saved).toMatchObject({ feedback_id: expect.stringMatching(/^F-/), kind: "bug", status: "new", revision: 1, server_context: provenance });
    expect(saved).not.toHaveProperty("description"); expect(byteLength(saved)).toBeLessThan(600);
    const detail = getMcpFeedback(db, { feedback_id: saved.feedback_id });
    expect(detail).toMatchObject({ ...args, feedback_id: saved.feedback_id, status: "new", revision: 1, server_context: provenance,
      history: { events: [], next_cursor: null, through_revision: 1 } });
    for (const table of ["ledgers", "bugs", "work_events", "operation_receipts"]) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
    }
    expect(counts()).toEqual({ reports: 1, history: 0 });
  });

  it("replays the exact original acknowledgement across restart, triage, changed server context, and object key order", () => {
    const first = report(); triage(first.feedback_id, "accepted", 1);
    db.close(); db = openDb(database, { initialize: false });
    const reordered = { ...args, context: { record_refs: args.context!.record_refs!.map(ref => Object.fromEntries(Object.entries(ref).reverse())) } } as ReportMcpFeedbackArgs;
    const unavailableContext = vi.fn((): FeedbackServerContext => { throw new Error("Current context must not be loaded during replay"); });
    expect(reportMcpFeedback(db, reordered, unavailableContext)).toEqual(first);
    expect(unavailableContext).not.toHaveBeenCalled();
    expect(reportMcpFeedback(db, args, () => ({ version: "synthetic-2", schema: SCHEMA_VERSION + 1 }))).toEqual(first);
    expect(getMcpFeedback(db, { feedback_id: first.feedback_id })).toMatchObject({ status: "accepted", revision: 2, server_context: provenance });
    expect(counts()).toEqual({ reports: 1, history: 1 });
  });

  it("does not read current triage metadata or report bodies while replaying a saved request", () => {
    const first = report();
    db.prepare("UPDATE mcp_feedback SET updated_at='corrupt-current-state',context_json='not JSON'").run();
    expect(reportMcpFeedback(db, args, () => { throw new Error("Current context unavailable"); })).toEqual(first);
    expect(() => getMcpFeedback(db, { feedback_id: first.feedback_id })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA" }));
  });

  it("rejects changed intent under one actor/request and scopes other actors independently", () => {
    const first = report();
    for (const change of [{ description: "changed" }, { model: "other-model" }, { title: "changed title" }, { reproduction_steps: [...args.reproduction_steps!].reverse() }]) {
      expect(() => report(change)).toThrowError(expect.objectContaining({ code: "REQUEST_ID_CONFLICT", field: "request_id" }));
    }
    expect(report({ actor_id: "another-customer" }).feedback_id).not.toBe(first.feedback_id);
    expect(counts()).toEqual({ reports: 2, history: 0 });
  });

  it.each(["", " \t", "  exact legacy item  ", "x".repeat(256)])("preserves opaque item reference %j through report reads and retries", item_id => {
    const context = { record_refs: [{ kind: "item" as const, ledger_id: "L-declared", item_id }] };
    const saved = report({ context });
    expect(getMcpFeedback(db, { feedback_id: saved.feedback_id }).context).toEqual(context);
    expect(report({ context })).toEqual(saved);
    expect(() => report({ context: { record_refs: [{ ...context.record_refs[0], item_id: `${item_id}x` }] } }))
      .toThrowError(expect.objectContaining({ code: item_id.length === 256 ? "INVALID_TEXT" : "REQUEST_ID_CONFLICT" }));
    expect(counts()).toEqual({ reports: 1, history: 0 });
  });

  it.each([undefined, null, 1, "x".repeat(257), "\uD800"])("keeps feedback item identity required and bounded for %j", item_id => {
    const context = { record_refs: [{ kind: "item", ledger_id: "L-declared", item_id }] };
    expect(() => report({ context } as Partial<ReportMcpFeedbackArgs>)).toThrowError(expect.objectContaining({ code: "INVALID_TEXT" }));
    expect(counts()).toEqual({ reports: 0, history: 0 });
  });

  it.each(["", " \t"])("keeps feedback ledger and bug identities nonblank for %j", value => {
    for (const ref of [
      { kind: "ledger", ledger_id: value },
      { kind: "bug", ledger_id: "L-declared", bug_id: value },
      { kind: "item", ledger_id: value, item_id: "" },
    ]) expect(() => report({ context: { record_refs: [ref] } } as Partial<ReportMcpFeedbackArgs>))
      .toThrowError(expect.objectContaining({ code: "INVALID_TEXT" }));
    expect(counts()).toEqual({ reports: 0, history: 0 });
  });

  it("bounds the complete normalized report by UTF-8 bytes, including context and reproduction steps", () => {
    const base = { request_id: "bounded", actor_id: "actor", model: "model", kind: "feature" as const, title: "bounded", description: "" };
    const available = MCP_FEEDBACK_MAX_BYTES - byteLength(base);
    const exact = { ...base, description: "x".repeat(available) };
    expect(byteLength(exact)).toBe(MCP_FEEDBACK_MAX_BYTES);
    expect(reportMcpFeedback(db, exact, () => provenance)).toHaveProperty("feedback_id");
    for (const description of ["x".repeat(available + 1), "\u00e9".repeat(Math.ceil(available / 2) + 1)]) {
      expect(() => reportMcpFeedback(db, { ...base, request_id: "overflow", description }, () => provenance))
        .toThrowError(expect.objectContaining({ code: "FEEDBACK_TOO_LARGE" }));
    }
    expect(counts()).toEqual({ reports: 1, history: 0 });
  });

  it.each([
    ["request_id", undefined], ["request_id", "x".repeat(129)], ["actor_id", " "], ["model", undefined], ["model", ""],
    ["title", "\uD800"], ["kind", "confirmed"], ["description", null], ["tool_name", ""], ["reproduction_steps", [""]],
    ["context", { record_refs: [{ kind: "bug", bug_id: "B-001" }] }], ["context", { private_capture: "not allowed" }],
  ])("rejects invalid report field %s %#", (field, value) => {
    expect(() => report({ [field]: value } as Partial<ReportMcpFeedbackArgs>)).toThrow();
    expect(counts()).toEqual({ reports: 0, history: 0 });
  });

  it("rejects server context overrides, non-JSON inputs and accessors without invoking them", () => {
    expect(() => report({ server_context: provenance } as unknown as Partial<ReportMcpFeedbackArgs>)).toThrowError(expect.objectContaining({ code: "INVALID_FIELD" }));
    const getter = vi.fn(() => "untrusted");
    const hostile = { ...args }; Object.defineProperty(hostile, "model", { enumerable: true, get: getter });
    expect(() => reportMcpFeedback(db, hostile, () => provenance)).toThrowError(expect.objectContaining({ code: "FIELD_NOT_SERIALIZABLE" }));
    expect(getter).not.toHaveBeenCalled();
    expect(() => report({ context: { record_refs: [Infinity] } as unknown as ReportMcpFeedbackArgs["context"] })).toThrow();
    expect(counts()).toEqual({ reports: 0, history: 0 });
  });

  it("does not save a report if automatic server provenance is invalid", () => {
    for (const captured of [{ ...provenance, schema: NaN }, { ...provenance, built_at: "2026-02-30T00:00:00.000Z" }]) {
      expect(() => reportMcpFeedback(db, args, () => captured)).toThrow();
      expect(counts()).toEqual({ reports: 0, history: 0 });
    }
  });
});

describe("bounded metadata discovery", () => {
  it("rejects a fresh report at the largest rowid but retains exact retries", () => {
    const first = report(), second = report({ request_id: "second" });
    db.prepare("UPDATE mcp_feedback SET rowid=9223372036854775807 WHERE id=?").run(second.feedback_id);
    const page = listMcpFeedback(db, { limit: 1 });
    expect(page.feedback).toMatchObject([{ feedback_id: second.feedback_id }]);
    expect(page.next_cursor).not.toBeNull();
    expect(() => report({ request_id: "fresh-at-limit" })).toThrowError(expect.objectContaining({ code: "FEEDBACK_SEQUENCE_EXHAUSTED" }));
    expect(report({ request_id: "second" })).toEqual(second);
    expect(listMcpFeedback(db, { limit: 1, cursor: page.next_cursor! }).feedback).toMatchObject([{ feedback_id: first.feedback_id }]);
    expect(counts()).toEqual({ reports: 2, history: 0 });
  });

  it("returns a fitting prefix before a malformed older feedback record", () => {
    const older = report({ request_id: "older", title: "a".repeat(230) });
    const newer = report({ request_id: "newer", title: "b".repeat(230) });
    expect(listMcpFeedback(db, { limit: 100, max_bytes: 1000 }).feedback).toMatchObject([{ feedback_id: newer.feedback_id }]);
    db.prepare("UPDATE mcp_feedback SET title=? WHERE id=?").run("a".repeat(257), older.feedback_id);
    const page = listMcpFeedback(db, { limit: 100, max_bytes: 1000 });
    expect(page.feedback).toMatchObject([{ feedback_id: newer.feedback_id }]);
    expect(page.next_cursor).not.toBeNull();
    expect(() => listMcpFeedback(db, { cursor: page.next_cursor!, max_bytes: 1000 }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "title",
        extra: expect.objectContaining({ feedback_id: older.feedback_id }) }));
  });
  it("accepts existing numeric cursors with their original fingerprint", () => {
    const older = report(), newer = report({ request_id: "old-cursor-newer" });
    const first = listMcpFeedback(db, { limit: 1 });
    expect(first.feedback[0].feedback_id).toBe(newer.feedback_id);
    const cursor = JSON.parse(Buffer.from(first.next_cursor!, "base64url").toString("utf8"));
    const hash = createHash("sha256");
    const rows = db.prepare(`SELECT rowid AS position,id,actor_id,model,kind,title,tool_name,status,revision,
      server_version,server_schema,server_commit,server_built_at,created_at,updated_at FROM mcp_feedback
      WHERE rowid<=? ORDER BY rowid DESC`).all(Number(cursor.ceiling));
    for (const row of rows) hash.update(JSON.stringify(row)).update("\n");
    expect(cursor.fingerprint).toBe(hash.digest("hex"));
    const oldCursor = Buffer.from(JSON.stringify({ ...cursor, after: Number(cursor.after), ceiling: Number(cursor.ceiling) })).toString("base64url");
    expect(listMcpFeedback(db, { limit: 1, cursor: oldCursor })).toMatchObject({ feedback: [{ feedback_id: older.feedback_id }], next_cursor: null });
  });

  it("pages signed rowids exactly and rejects out-of-range or malformed cursors", () => {
    const reports = Array.from({ length: 4 }, (_, index) => report({ request_id: `signed-${index}` }));
    const ids = [-9223372036854775808n, -2n, 0n, 2n];
    for (const [index, entry] of reports.entries()) db.prepare("UPDATE mcp_feedback SET rowid=? WHERE id=?").run(ids[index], entry.feedback_id);
    const seen: string[] = []; let cursor: string | null = null, firstCursor = "";
    do {
      const page: ReturnType<typeof listMcpFeedback> = listMcpFeedback(db, { limit: 1, ...(cursor === null ? {} : { cursor }) });
      seen.push(...page.feedback.map(entry => entry.feedback_id)); cursor = page.next_cursor;
      if (!firstCursor && cursor) firstCursor = cursor;
    } while (cursor);
    expect(seen).toEqual(reports.reverse().map(entry => entry.feedback_id));
    const decoded = JSON.parse(Buffer.from(firstCursor, "base64url").toString("utf8"));
    for (const after of ["-0", "-01", "9223372036854775808", "-9223372036854775809", 9007199254740992, "1", "-9223372036854775808"]) {
      const bad = Buffer.from(JSON.stringify({ ...decoded, after })).toString("base64url");
      expect(() => listMcpFeedback(db, { cursor: bad })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    }
  });

  it("resumes only after a nonterminal ticket in the filtered snapshot", () => {
    const first = report();
    const other = report({ request_id: "elsewhere", kind: "feature" });
    report({ request_id: "latest" });
    const page = listMcpFeedback(db, { kind: "bug", limit: 1 });
    const decoded = JSON.parse(Buffer.from(page.next_cursor!, "base64url").toString("utf8"));
    const after = db.prepare("SELECT CAST(rowid AS TEXT) FROM mcp_feedback WHERE id=?").pluck().get(other.feedback_id);
    const cursor = Buffer.from(JSON.stringify({ ...decoded, after })).toString("base64url");
    expect(() => listMcpFeedback(db, { kind: "bug", cursor }))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
    expect(listMcpFeedback(db, { kind: "bug", cursor: page.next_cursor! }).feedback.map(row => row.feedback_id)).toEqual([first.feedback_id]);
  });

  it("does not hydrate prose or JSON bodies for default metadata or query filtering", () => {
    const saved = report({ description: "DISTINCTIVE-BODY-NEEDLE" });
    db.prepare("UPDATE mcp_feedback SET context_json='not JSON',steps_json='also invalid'").run();
    const prepare = vi.spyOn(db, "prepare");
    expect(listMcpFeedback(db).feedback).toMatchObject([{ feedback_id: saved.feedback_id, title: args.title, model: args.model }]);
    const selects = prepare.mock.calls.map(call => call[0]).filter(sql => /^SELECT/i.test(sql));
    for (const sql of selects) {
      expect(sql).not.toMatch(/\b(description|observed|expected|steps_json|context_json|reason)\b/);
    }
    expect(listMcpFeedback(db, { query: "body-needle", kind: "bug", status: "new", model: args.model, tool_name: "list_bugs" }).feedback)
      .toMatchObject([{ feedback_id: saved.feedback_id }]);
    expect(listMcpFeedback(db, { query: "no match" }).feedback).toEqual([]);
    expect(() => getMcpFeedback(db, { feedback_id: saved.feedback_id })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA" }));
  });

  it("keeps keyset paging stable under appended reports and permits a different page size", () => {
    const original = Array.from({ length: 5 }, (_, index) => report({ request_id: `page-${index}`, kind: index === 1 ? "feature" : "bug" }));
    const page1 = listMcpFeedback(db, { limit: 2 });
    expect(page1.feedback.map(row => row.feedback_id)).toEqual(original.slice(3).reverse().map(row => row.feedback_id));
    const later = report({ request_id: "later" });
    const page2 = listMcpFeedback(db, { limit: 1, cursor: page1.next_cursor! });
    const page3 = listMcpFeedback(db, { limit: 100, cursor: page2.next_cursor! });
    const seen = [...page1.feedback, ...page2.feedback, ...page3.feedback].map(row => row.feedback_id);
    expect(seen).toEqual(original.reverse().map(row => row.feedback_id));
    expect(seen).not.toContain(later.feedback_id); expect(page3.next_cursor).toBeNull();
    expect(() => listMcpFeedback(db, { cursor: page1.next_cursor!, kind: "feature" }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  });

  it("rejects changed matching membership and selected metadata instead of silently skipping it", () => {
    const first = report(), second = report({ request_id: "second" }), third = report({ request_id: "third" });
    const page = listMcpFeedback(db, { status: "new", limit: 1 });
    triage(first.feedback_id, "accepted", 1);
    expect(() => listMcpFeedback(db, { status: "new", limit: 1, cursor: page.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const beforeEntry = listMcpFeedback(db, { status: "new", limit: 1 });
    triage(first.feedback_id, "new", 2);
    expect(() => listMcpFeedback(db, { status: "new", cursor: beforeEntry.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const unfiltered = listMcpFeedback(db, { limit: 1 });
    triage(second.feedback_id, "needs_info", 1);
    expect(() => listMcpFeedback(db, { cursor: unfiltered.next_cursor!, limit: 1 }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(third.feedback_id).toBe(page.feedback[0].feedback_id);
    const alreadyReturned = listMcpFeedback(db, { limit: 1 });
    triage(third.feedback_id, "accepted", 1);
    expect(() => listMcpFeedback(db, { cursor: alreadyReturned.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("enforces exact result-data byte limits and exposes stubs when one metadata record cannot fit", () => {
    const saved = Array.from({ length: 4 }, (_, index) => report({ request_id: `budget-${index}`, title: "t".repeat(256), model: "m".repeat(128) }));
    let cursor: string | undefined, seen: string[] = [], stubbed = false;
    do {
      const page = listMcpFeedback(db, { max_bytes: 650, cursor });
      expect(byteLength(page)).toBeLessThanOrEqual(650); expect(page.feedback.length).toBeGreaterThan(0);
      stubbed ||= page.feedback.some(row => "truncated" in row);
      seen = seen.concat(page.feedback.map(row => row.feedback_id)); cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(stubbed).toBe(true); expect(seen).toEqual(saved.reverse().map(row => row.feedback_id));
    expect(() => listMcpFeedback(db, { max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("packs a complete tail when a continuation would consume the budget", () => {
    const old = report({ title: "x".repeat(256) });
    const recent = report({ request_id: "recent", title: "y".repeat(256) });
    const page = listMcpFeedback(db, { max_bytes: 300, limit: 2 });
    expect(page).toMatchObject({ feedback: [recent, old].map(row => ({ feedback_id: row.feedback_id, truncated: true })), next_cursor: null });
    expect(byteLength(page)).toBeLessThanOrEqual(300);
    expect(() => listMcpFeedback(db, { max_bytes: 300, limit: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it.each([{ limit: null }, { limit: 0 }, { limit: 101 }, { max_bytes: 0 }, { max_bytes: 1_048_577 }, { cursor: "%%%" }, { model: " " }])
    ("rejects invalid list bounds or cursor %#", value => { expect(() => listMcpFeedback(db, value as never)).toThrow(); });
});

describe("manual triage and retained history", () => {
  it("preserves original reports, requires CAS and treats same-status triage as a true no-op", () => {
    const saved = report(), original = db.prepare("SELECT * FROM mcp_feedback").get() as Record<string, unknown>;
    expect(triage(saved.feedback_id, "new", 1)).toMatchObject({ changed: false, revision: 1, updated_at: original.updated_at });
    expect(counts()).toEqual({ reports: 1, history: 0 });
    expect(triage(saved.feedback_id, "accepted", 1, "Reviewed the caller observation")).toMatchObject({ changed: true, status: "accepted", revision: 2 });
    expect(() => triage(saved.feedback_id, "resolved", 1)).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT", extra: expect.objectContaining({ current_revision: 2 }) }));
    const after = db.prepare("SELECT * FROM mcp_feedback").get() as Record<string, unknown>;
    for (const [field, value] of Object.entries(original)) if (!["status", "revision", "updated_at"].includes(field)) expect(after[field]).toEqual(value);
    const detail = getMcpFeedback(db, { feedback_id: saved.feedback_id });
    expect(detail.history.events).toEqual([expect.objectContaining({ actor_id: "synthetic-triager", model: "declared-triager", old_status: "new",
      new_status: "accepted", reason: "Reviewed the caller observation", revision_after: 2 })]);
    expect(detail.description).toBe(args.description); expect(report()).toEqual(saved);
  });

  it("rolls back the status and revision when history insertion fails", () => {
    const saved = report();
    db.exec("CREATE TRIGGER feedback_history_failure BEFORE INSERT ON mcp_feedback_history BEGIN SELECT RAISE(ABORT,'controlled history fault'); END");
    expect(() => triage(saved.feedback_id, "accepted", 1)).toThrow("controlled history fault");
    expect(db.inTransaction).toBe(false); expect(counts()).toEqual({ reports: 1, history: 0 });
    expect(getMcpFeedback(db, { feedback_id: saved.feedback_id })).toMatchObject({ status: "new", revision: 1 });
    db.exec("DROP TRIGGER feedback_history_failure");
    expect(triage(saved.feedback_id, "accepted", 1)).toMatchObject({ revision: 2 });
  });

  it("pages immutable history to a declared revision while later triage remains discoverable", () => {
    const saved = report();
    for (const [index, status] of (["accepted", "deferred", "needs_info", "resolved"] as const).entries()) triage(saved.feedback_id, status, index + 1);
    const first = getMcpFeedback(db, { feedback_id: saved.feedback_id, history_limit: 2 });
    expect(first.history.events.map(row => row.revision_after)).toEqual([2, 3]); expect(first.history.through_revision).toBe(5);
    const decoded = JSON.parse(Buffer.from(first.history.next_cursor!, "base64url").toString("utf8"));
    for (const after of [1, first.history.through_revision]) {
      const history_cursor = Buffer.from(JSON.stringify({ ...decoded, after })).toString("base64url");
      expect(() => getMcpFeedback(db, { feedback_id: saved.feedback_id, history_cursor }))
        .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "history_cursor" }));
    }
    triage(saved.feedback_id, "declined", 5);
    const second = getMcpFeedback(db, { feedback_id: saved.feedback_id, history_limit: 2, history_cursor: first.history.next_cursor! });
    expect(second.history.events.map(row => row.revision_after)).toEqual([4, 5]); expect(second.history.next_cursor).toBeNull();
    expect(second.history.through_revision).toBe(5); expect(second.revision).toBe(6);
    expect(getMcpFeedback(db, { feedback_id: saved.feedback_id }).history.events.map(row => row.revision_after)).toEqual([2, 3, 4, 5, 6]);
  });

  it("rejects broken status chains across pages and before any further triage", () => {
    const saved = report();
    triage(saved.feedback_id, "accepted", 1);
    triage(saved.feedback_id, "resolved", 2);
    const first = getMcpFeedback(db, { feedback_id: saved.feedback_id, history_limit: 1 });
    expect(first.history.next_cursor).not.toBeNull();
    db.prepare("UPDATE mcp_feedback_history SET old_status='declined' WHERE feedback_id=? AND revision_after=3").run(saved.feedback_id);
    const before = db.prepare("SELECT * FROM mcp_feedback WHERE id=?").get(saved.feedback_id);
    const history = db.prepare("SELECT * FROM mcp_feedback_history WHERE feedback_id=? ORDER BY revision_after").all(saved.feedback_id);
    expect(() => getMcpFeedback(db, { feedback_id: saved.feedback_id, history_limit: 1, history_cursor: first.history.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "history.old_status" }));
    expect(() => triage(saved.feedback_id, "deferred", 3))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "history.old_status" }));
    expect(db.prepare("SELECT * FROM mcp_feedback WHERE id=?").get(saved.feedback_id)).toEqual(before);
    expect(db.prepare("SELECT * FROM mcp_feedback_history WHERE feedback_id=? ORDER BY revision_after").all(saved.feedback_id)).toEqual(history);
    db.prepare("DELETE FROM mcp_feedback_history WHERE feedback_id=? AND revision_after=3").run(saved.feedback_id);
    expect(() => triage(saved.feedback_id, "deferred", 3))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "history.revision_after" }));
    expect(db.prepare("SELECT * FROM mcp_feedback WHERE id=?").get(saved.feedback_id)).toEqual(before);
  });

  it("reports missing history as corrupt data instead of claiming history is complete", () => {
    const saved = report(); triage(saved.feedback_id, "accepted", 1); triage(saved.feedback_id, "deferred", 2);
    db.prepare("DELETE FROM mcp_feedback_history WHERE revision_after=2").run();
    expect(() => getMcpFeedback(db, { feedback_id: saved.feedback_id })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "history.revision_after" }));
  });

  it("reads a ticket by a unique start of its id, at least the first block, and never writes by one", () => {
    const saved = report();
    const block = saved.feedback_id.slice(0, 10);   // "F-" and 8 hex digits
    const read = getMcpFeedback(db, { feedback_id: block });
    expect(read.feedback_id).toBe(saved.feedback_id);
    expect(getMcpFeedback(db, { feedback_id: block.toUpperCase() }).feedback_id).toBe(saved.feedback_id);
    expect(getMcpFeedback(db, { feedback_id: `f-${block.slice(2)}` }).feedback_id).toBe(saved.feedback_id);
    expect(getMcpFeedback(db, { feedback_id: saved.feedback_id.slice(0, 20) }).feedback_id).toBe(saved.feedback_id);
    // Shorter than the first block, or not from the start: not accepted, even when unique.
    for (const partial of [saved.feedback_id.slice(0, 9), saved.feedback_id.slice(2, 14)]) {
      expect(() => getMcpFeedback(db, { feedback_id: partial })).toThrowError(expect.objectContaining({ code: "FEEDBACK_NOT_FOUND" }));
    }
    // Writes still need the complete id.
    expect(() => triage(block, "accepted", 1)).toThrowError(expect.objectContaining({ code: "FEEDBACK_NOT_FOUND" }));
    expect(() => appendMcpFeedbackNote(db, { feedback_id: block, actor_id: "a", model: "m", text: "t", request_id: "r-prefix" }))
      .toThrowError(expect.objectContaining({ code: "FEEDBACK_NOT_FOUND" }));
    // A history cursor taken with the short form continues with it.
    triage(saved.feedback_id, "accepted", 1); triage(saved.feedback_id, "resolved", 2);
    const first = getMcpFeedback(db, { feedback_id: block, history_limit: 1 });
    expect(getMcpFeedback(db, { feedback_id: block, history_limit: 1, history_cursor: first.history.next_cursor! }).history.events
      .map(row => row.revision_after)).toEqual([3]);
  });

  it("lists the matches and opens none when a start of an id fits several tickets", () => {
    const one = report({ request_id: "prefix-one" }), two = report({ request_id: "prefix-two" });
    db.prepare("UPDATE mcp_feedback SET id=? WHERE id=?").run("F-aaaaaaaa-1111-4111-8111-111111111111", one.feedback_id);
    db.prepare("UPDATE mcp_feedback SET id=? WHERE id=?").run("F-aaaaaaaa-2222-4222-8222-222222222222", two.feedback_id);
    expect(() => getMcpFeedback(db, { feedback_id: "F-aaaaaaaa" })).toThrowError(expect.objectContaining({
      code: "FEEDBACK_ID_AMBIGUOUS",
      extra: expect.objectContaining({ matching_feedback_ids: ["F-aaaaaaaa-1111-4111-8111-111111111111", "F-aaaaaaaa-2222-4222-8222-222222222222"] }) }));
    expect(getMcpFeedback(db, { feedback_id: "F-aaaaaaaa-2" }).feedback_id).toBe("F-aaaaaaaa-2222-4222-8222-222222222222");
  });

  it("rejects unknown feedback, unsafe revisions and unbounded or blank triage reasons", () => {
    const saved = report();
    expect(() => getMcpFeedback(db, { feedback_id: "F-unknown" })).toThrowError(expect.objectContaining({ code: "FEEDBACK_NOT_FOUND" }));
    expect(() => triage("F-unknown", "accepted", 1)).toThrowError(expect.objectContaining({ code: "FEEDBACK_NOT_FOUND" }));
    for (const reason of [" ", "x".repeat(2049), "\uD800"]) expect(() => triage(saved.feedback_id, "accepted", 1, reason)).toThrow();
    expect(() => triage(saved.feedback_id, "accepted", Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => getMcpFeedback(db, { feedback_id: saved.feedback_id, history_limit: null as never })).toThrow();
    db.prepare("UPDATE mcp_feedback SET revision=?").run(Number.MAX_SAFE_INTEGER);
    expect(() => triage(saved.feedback_id, "accepted", Number.MAX_SAFE_INTEGER)).toThrowError(expect.objectContaining({ code: "REVISION_EXHAUSTED" }));
    expect(counts()).toEqual({ reports: 1, history: 0 });
  });
});

async function concurrentCalls(operation: "report" | "triage", payload: unknown): Promise<Record<string, unknown>[]> {
  const children: ChildProcess[] = [], closed: Promise<void>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const program = `
    const data = JSON.parse(process.env.LEDGER_FEEDBACK_FIXTURE);
    const { openDb } = await import(data.dbModule);
    const { reportMcpFeedback, triageMcpFeedback } = await import(data.feedbackModule);
    const db = openDb(data.database,{initialize:false});
    try {
      process.send({type:"ready"});
      await new Promise(resolve=>process.once("message",resolve));
      try {
        const result = data.operation === "report" ? reportMcpFeedback(db,data.payload,()=>data.provenance) : triageMcpFeedback(db,data.payload);
        process.send({type:"outcome",result});
      } catch(error) { process.send({type:"outcome",result:{code:error.code}}); }
    } finally { db.close(); process.disconnect(); }
  `;
  try {
    return await new Promise((resolve, reject) => {
      const ready = new Set<number>(), outcomes = new Map<number, Record<string, unknown>>(); let exited = 0;
      timer = setTimeout(() => reject(new Error("Feedback fixture processes timed out")), 10000);
      for (let index = 0; index < 2; index++) {
        const data = { database, operation, payload, provenance: { ...provenance, version: `race-version-${index}` },
          dbModule: pathToFileURL(join(process.cwd(), "dist/db.js")).href, feedbackModule: pathToFileURL(join(process.cwd(), "dist/product-feedback.js")).href };
        const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
          env: { ...process.env, LEDGER_FEEDBACK_FIXTURE: JSON.stringify(data) }, stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        children.push(child); closed.push(new Promise(resolveClosed => child.once("close", resolveClosed)));
        let diagnostic = ""; child.stderr!.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
        child.on("message", (message: { type: string; result: Record<string, unknown> }) => {
          if (message.type === "ready") { ready.add(index); if (ready.size === 2) children.forEach(writer => writer.send("start")); }
          else if (message.type === "outcome") outcomes.set(index, message.result);
        });
        child.once("error", reject);
        child.once("close", code => {
          if (code !== 0 || !outcomes.has(index)) { reject(new Error(`Feedback process ${index} exited ${code}: ${diagnostic}`)); return; }
          if (++exited === 2) resolve([outcomes.get(0)!, outcomes.get(1)!]);
        });
      }
    });
  } finally {
    clearTimeout(timer);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(closed);
  }
}

it("deduplicates simultaneous same-key reports while preserving the winner's provenance", async () => {
  const outcomes = await concurrentCalls("report", args);
  expect(outcomes[0]).toEqual(outcomes[1]); expect(outcomes[0]).toHaveProperty("feedback_id");
  expect(counts()).toEqual({ reports: 1, history: 0 });
  expect(reportMcpFeedback(db, args, () => { throw new Error("No recapture on replay"); })).toEqual(outcomes[0]);
}, 15000);

it("allows exactly one simultaneous CAS triage and keeps one history event", async () => {
  const saved = report();
  const outcomes = await concurrentCalls("triage", { feedback_id: saved.feedback_id, expected_revision: 1,
    status: "accepted", reason: "Manual race fixture", actor_id: "race-triager", model: "race-model" });
  expect(outcomes.filter(row => row.changed === true)).toHaveLength(1);
  expect(outcomes.filter(row => row.code === "REVISION_CONFLICT")).toHaveLength(1);
  expect(counts()).toEqual({ reports: 1, history: 1 });
  expect(getMcpFeedback(db, { feedback_id: saved.feedback_id })).toMatchObject({ revision: 2, status: "accepted",
    history: { events: [expect.objectContaining({ revision_after: 2 })], next_cursor: null } });
}, 15000);
