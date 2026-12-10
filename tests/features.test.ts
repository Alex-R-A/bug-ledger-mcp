import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, type Db } from "../src/db.js";
import {
  ATTACHMENT_LIMIT_BYTES, addAttachment, addBug, addListItem, appendBugNote, bugChangeCursor,
  closeBug, closeLedger, createLedger, createList, editBug, getBug, listAttachments,
  listBugChanges, readAttachment, removeListItem, setBugWorkFields, type AddBugArgs,
  summarizeLedgers, searchBugs, findCrossLedgerDuplicates, remainingWork, findLedgers,
} from "../src/ops.js";

let db: Db;
let work: string;
let project: string;
let ledgerCounter: number;

function ledger(repo_path = project): string {
  return createLedger(db, { project_key: "fixture", repo_path, name: `audit-${++ledgerCounter}` }).ledger_id as string;
}

function bug(ledger_id: string, changes: Partial<AddBugArgs> = {}) {
  return addBug(db, {
    ledger_id, title: "boundary failure", location: { path: "src/app.ts", start_line: 2, end_line: 4 },
    code_path: "read then update", invariant: "value remains valid", failure: "invalid value accepted",
    evidence: "traced the real branch", reproduction: { steps: ["call boundary"], observed: "bad value", expected: "valid value" },
    smallest_safe_fix: "validate the boundary", severity: "high", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "fixture-model-1", verdict: "confirmed",
    verdict_rationale: "reproduced against the branch", counter_evidence: "checked the alternate branch", ...changes,
  });
}

function item(ledger_id: string): string {
  const list_id = createList(db, { ledger_id, name: "work", actor_id: "creator" }).list_id as string;
  return addListItem(db, { list_id, content: "inspect evidence", actor_id: "creator" }).item_id as string;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-features-"));
  project = join(work, "project");
  for (const dir of ["deep", "api", "api-old"]) mkdirSync(join(project, "src", dir), { recursive: true });
  for (const file of ["app.ts", "api.ts", "api-old.ts", "deep/child.ts", "api/route.ts", "api-old/route.ts"]) {
    writeFileSync(join(project, "src", file), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
  }
  ledgerCounter = 0;
  db = openDb(join(work, "features.db"));
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("evidence attachments", () => {
  it("stores one 70 KiB recipe on one item and reads bounded chunks without putting content in metadata", () => {
    const ledger_id = ledger();
    const item_id = item(ledger_id);
    const recipe = "r".repeat(70 * 1024);
    const hash = createHash("sha256").update(recipe, "utf8").digest("hex");
    const metadata = addAttachment(db, { ledger_id, item_id, name: "recipe.txt", content: recipe, actor_id: "finder" });
    expect(metadata).toMatchObject({ ledger_id, subject_kind: "item", subject_id: item_id, char_length: recipe.length, byte_length: recipe.length, hash });
    expect(metadata).not.toHaveProperty("content");
    const listed = listAttachments(db, { ledger_id, item_id });
    expect(listed).toMatchObject({ total: 1, returned: 1, next_cursor: null });
    expect(listed.attachments[0]).not.toHaveProperty("content");
    expect(db.prepare("SELECT COUNT(*) AS count FROM list_items").get()).toEqual({ count: 1 });
    let offset = 0;
    let reconstructed = "";
    for (;;) {
      const chunk = readAttachment(db, { attachment_id: metadata.attachment_id, offset, max_chars: 6000, expected_hash: hash });
      expect(chunk.value.length).toBeLessThanOrEqual(6000);
      expect(chunk).toMatchObject({ offset, hash, char_length: recipe.length });
      reconstructed += chunk.value;
      if (chunk.next_offset === null) break;
      expect(chunk.next_offset).toBeGreaterThan(offset);
      offset = chunk.next_offset;
    }
    expect(reconstructed).toBe(recipe);
    expect(() => createList(db, { ledger_id, name: "oversized metadata", data: { programme: recipe }, actor_id: "finder" })).toThrowError(expect.objectContaining({ field: "data" }));
  });

  it("validates ledger, bug, and item owners and preserves evidence after item removal", () => {
    const ledger_id = ledger();
    const otherLedger = ledger();
    const reported = bug(ledger_id);
    const item_id = item(ledger_id);
    const otherItem = item(otherLedger);
    const ledgerAttachment = addAttachment(db, { ledger_id, name: "purpose", content: "audit context", actor_id: "writer" });
    const bugAttachment = addAttachment(db, { ledger_id, bug_id: reported.bug_id as string, name: "trace", content: "bug trace", actor_id: "writer" });
    const itemAttachment = addAttachment(db, { ledger_id, item_id, name: "recipe", content: "retained evidence", actor_id: "writer" });
    expect(ledgerAttachment).toMatchObject({ subject_kind: "ledger", subject_id: ledger_id });
    expect(bugAttachment).toMatchObject({ subject_kind: "bug", subject_id: reported.bug_id });
    expect(() => addAttachment(db, { ledger_id, item_id: otherItem, name: "wrong", content: "wrong", actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_OWNER_MISMATCH" }));
    expect(() => addAttachment(db, { ledger_id, bug_id: "B-999", name: "missing", content: "wrong", actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND" }));
    expect(() => addAttachment(db, { ledger_id, item_id, bug_id: reported.bug_id as string, name: "conflict", content: "wrong", actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_OWNER_CONFLICT" }));
    removeListItem(db, { item_id, actor_id: "owner" });
    expect(listAttachments(db, { ledger_id, item_id }).attachments.map(row => row.attachment_id)).toEqual([itemAttachment.attachment_id]);
    expect(readAttachment(db, { attachment_id: itemAttachment.attachment_id }).value).toBe("retained evidence");
    expect(() => addAttachment(db, { ledger_id, item_id, name: "gone", content: "no", actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND" }));
  });

  it("paginates owner metadata and rejects a cursor used with another owner", () => {
    const ledger_id = ledger();
    const item_id = item(ledger_id);
    const attachments = Array.from({ length: 3 }, (_, i) => addAttachment(db, { ledger_id, item_id, name: `part-${i}`, content: String(i), actor_id: "writer" }));
    const first = listAttachments(db, { ledger_id, item_id, limit: 1 });
    expect(first.returned).toBe(1);
    expect(first.next_cursor).toBeTruthy();
    const second = listAttachments(db, { ledger_id, item_id, limit: 2, cursor: first.next_cursor as string });
    expect(second.next_cursor).toBeNull();
    expect([...first.attachments, ...second.attachments].map(row => row.attachment_id)).toEqual(attachments.map(row => row.attachment_id).sort());
    expect(() => listAttachments(db, { ledger_id, cursor: first.next_cursor as string })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => listAttachments(db, { ledger_id, item_id, limit: 0 })).toThrowError(expect.objectContaining({ field: "limit" }));
    expect(() => listAttachments(db, { ledger_id, item_id, limit: 501 })).toThrowError(expect.objectContaining({ field: "limit" }));
  });

  it("accepts the exact byte cap and rejects ASCII or multibyte data above it", () => {
    const ledger_id = ledger();
    const content = "x".repeat(ATTACHMENT_LIMIT_BYTES);
    const attached = addAttachment(db, { ledger_id, name: "maximum", content, actor_id: "writer" });
    expect(attached.byte_length).toBe(16 * 1024 * 1024);
    expect(readAttachment(db, { attachment_id: attached.attachment_id, max_chars: 2 }).value).toBe("xx");
    expect(() => addAttachment(db, { ledger_id, name: "too large", content: content + "x", actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_TOO_LARGE" }));
    const multibyte = "\u00e9".repeat(ATTACHMENT_LIMIT_BYTES / 2 + 1);
    expect(multibyte.length).toBeLessThan(ATTACHMENT_LIMIT_BYTES);
    expect(() => addAttachment(db, { ledger_id, name: "too many bytes", content: multibyte, actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_TOO_LARGE" }));
    expect(listAttachments(db, { ledger_id }).total).toBe(1);
  });

  it("handles empty text and paired surrogates while rejecting malformed text and invalid continuation", () => {
    const ledger_id = ledger();
    const empty = addAttachment(db, { ledger_id, name: "empty", content: "", actor_id: "writer" });
    expect(empty).toMatchObject({ char_length: 0, byte_length: 0, hash: createHash("sha256").update("").digest("hex") });
    expect(readAttachment(db, { attachment_id: empty.attachment_id })).toMatchObject({ value: "", offset: 0, next_offset: null });
    const pair = "\uD801\uDC00";
    const content = `a${pair}b`;
    const attached = addAttachment(db, { ledger_id, name: "unicode", content, actor_id: "writer" });
    expect(readAttachment(db, { attachment_id: attached.attachment_id, max_chars: 2, expected_hash: attached.hash.toUpperCase() })).toMatchObject({ value: "a", next_offset: 1 });
    expect(readAttachment(db, { attachment_id: attached.attachment_id, offset: 1, max_chars: 2 })).toMatchObject({ value: pair, next_offset: 3 });
    expect(readAttachment(db, { attachment_id: attached.attachment_id, offset: content.length })).toMatchObject({ value: "", next_offset: null });
    expect(() => readAttachment(db, { attachment_id: attached.attachment_id, offset: 2 })).toThrowError(expect.objectContaining({ code: "INVALID_OFFSET" }));
    expect(() => readAttachment(db, { attachment_id: attached.attachment_id, offset: content.length + 1 })).toThrowError(expect.objectContaining({ field: "offset" }));
    expect(() => readAttachment(db, { attachment_id: attached.attachment_id, max_chars: 1 })).toThrowError(expect.objectContaining({ field: "max_chars" }));
    const differentHash = (attached.hash[0] === "0" ? "1" : "0") + attached.hash.slice(1);
    expect(() => readAttachment(db, { attachment_id: attached.attachment_id, expected_hash: differentHash })).toThrowError(expect.objectContaining({ code: "FIELD_CHANGED" }));
    for (const malformed of ["\uD800", "\uDC00", "a\uD800b"]) {
      expect(() => addAttachment(db, { ledger_id, name: "malformed", content: malformed, actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "INVALID_ATTACHMENT_CONTENT" }));
    }
    closeLedger(db, { ledger_id });
    expect(() => addAttachment(db, { ledger_id, name: "closed", content: "no", actor_id: "writer" })).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(readAttachment(db, { attachment_id: attached.attachment_id }).value).toBe(content);
  });
});

describe("bug coordination fields", () => {
  it("audits advisory work separately from verdict/resolution and treats repeated values as a no-op", () => {
    const ledger_id = ledger();
    const reported = bug(ledger_id);
    const bug_id = reported.bug_id as string;
    const cursor = bugChangeCursor(db);
    expect(setBugWorkFields(db, { ledger_id, bug_id, actor_id: "lead", assigned_to: " worker ", work_state: " investigating ", blocking_reason: " needs fixture " })).toEqual({ changed: ["assigned_to", "work_state", "blocking_reason"] });
    expect(getBug(db, { ledger_id, bug_id })).toMatchObject({ assigned_to: "worker", work_state: "investigating", blocking_reason: "needs fixture", verdict: "confirmed", resolution: "open" });
    expect(remainingWork(db, { ledger_id, assigned_to: "worker" }).records).toMatchObject([
      { kind: "bug", record_id: bug_id, assigned_to: "worker" },
    ]);
    const history = db.prepare("SELECT actor,field,old_value,new_value FROM edit_log ORDER BY rowid").all();
    expect(history).toEqual([
      { actor: "lead", field: "assigned_to", old_value: null, new_value: "worker" },
      { actor: "lead", field: "work_state", old_value: null, new_value: "investigating" },
      { actor: "lead", field: "blocking_reason", old_value: null, new_value: "needs fixture" },
    ]);
    expect(setBugWorkFields(db, { ledger_id, bug_id, actor_id: "lead", assigned_to: "worker", work_state: "investigating", blocking_reason: "needs fixture" })).toEqual({ changed: [] });
    expect(db.prepare("SELECT actor,field,old_value,new_value FROM edit_log ORDER BY rowid").all()).toEqual(history);
    expect(listBugChanges(db, { cursor }).changes).toEqual([]);
    setBugWorkFields(db, { ledger_id, bug_id, actor_id: "lead", assigned_to: null, work_state: null, blocking_reason: null });
    expect(getBug(db, { ledger_id, bug_id })).toMatchObject({ assigned_to: null, work_state: null, blocking_reason: null, verdict: "confirmed", resolution: "open" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM edit_log").get()).toEqual({ count: 6 });
  });

  it("rejects empty or blank changes and closed-ledger mutations", () => {
    const ledger_id = ledger();
    const bug_id = bug(ledger_id).bug_id as string;
    expect(() => setBugWorkFields(db, { ledger_id, bug_id, actor_id: "lead" })).toThrowError(expect.objectContaining({ code: "EMPTY_CHANGE_SET" }));
    for (const field of ["assigned_to", "work_state", "blocking_reason"] as const) {
      expect(() => setBugWorkFields(db, { ledger_id, bug_id, actor_id: "lead", [field]: "  " })).toThrowError(expect.objectContaining({ code: "INVALID_WORK_FIELD", field }));
    }
    closeBug(db, { ledger_id, bug_id, actor_id: "closer", resolution: "fixed" });
    closeLedger(db, { ledger_id });
    expect(() => setBugWorkFields(db, { ledger_id, bug_id, actor_id: "lead", assigned_to: "worker" })).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
  });
});

describe("durable bug changes", () => {
  it("polls selected ledgers from a snapshot cursor and emits real transitions once", () => {
    const selected = ledger();
    const unrelated = ledger();
    const cursor = bugChangeCursor(db, [selected]);
    const bug_id = bug(selected).bug_id as string;
    bug(unrelated);
    closeBug(db, { ledger_id: selected, bug_id, actor_id: "closer", resolution: "fixed" });
    closeBug(db, { ledger_id: selected, bug_id, actor_id: "closer", resolution: "fixed" });
    closeBug(db, { ledger_id: selected, bug_id, actor_id: "editor", resolution: "fixed", commit_hash: "later-metadata" });
    editBug(db, { ledger_id: selected, bug_id, actor_id: "reopener", resolution: "open", force: true, reason: "failure reproduced" });
    editBug(db, { ledger_id: selected, bug_id, actor_id: "reopener", resolution: "open", force: true, reason: "repeat request" });
    closeBug(db, { ledger_id: selected, bug_id, actor_id: "closer", resolution: "fixed" });
    const changes: { event_id: string; event_type: string; ledger_id: string; actor_id: string }[] = [];
    let next = cursor;
    for (;;) {
      const page = listBugChanges(db, { ledger_ids: [selected], cursor: next, limit: 1 });
      expect(page.returned).toBeLessThanOrEqual(1);
      changes.push(...page.changes);
      next = page.next_cursor;
      if (!page.has_more) break;
      expect(changes.length).toBeLessThan(5);
    }
    expect(changes.map(change => change.event_type)).toEqual(["filed", "resolved", "reopened", "resolved"]);
    expect(new Set(changes.map(change => change.event_id)).size).toBe(4);
    expect(changes.every(change => change.ledger_id === selected)).toBe(true);
    expect(changes[2].actor_id).toBe("reopener");
    expect(listBugChanges(db, { ledger_ids: [selected], cursor: next })).toMatchObject({ returned: 0, has_more: false, changes: [], next_cursor: next });
    expect(() => listBugChanges(db, { ledger_ids: [unrelated], cursor: next })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => listBugChanges(db, { ledger_ids: [], cursor })).toThrowError(expect.objectContaining({ code: "INVALID_LEDGER_SELECTION" }));
    expect(() => bugChangeCursor(db, [])).toThrowError(expect.objectContaining({ code: "INVALID_LEDGER_SELECTION" }));
  });

  it("round-trips event IDs above the JavaScript safe-integer range without truncation", () => {
    const ledger_id = ledger();
    bug(ledger_id);
    const cursor = bugChangeCursor(db, [ledger_id]);
    db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='bug_events'").run(9007199254740992n);
    const reported = bug(ledger_id);
    const page = listBugChanges(db, { ledger_ids: [ledger_id], cursor });
    expect(page.changes).toHaveLength(1);
    expect(page.changes[0]).toMatchObject({ event_id: "9007199254740993", bug_id: reported.bug_id });
    expect(() => JSON.stringify(page)).not.toThrow();
    expect(listBugChanges(db, { ledger_ids: [ledger_id], cursor: page.next_cursor })).toMatchObject({ returned: 0, changes: [], next_cursor: page.next_cursor });
  });
});

describe("selected-ledger reporting and search", () => {
  it("separates actionable open work from unresolved refuted and duplicate reports without writing data", () => {
    const first = ledger();
    const second = ledger();
    const excluded = ledger();
    const empty = ledger();
    const canonical = bug(first).bug_id as string;
    bug(first, { verdict: undefined, verdict_rationale: undefined, counter_evidence: undefined });
    bug(first, { verdict: "partial" });
    bug(first, { verdict: "refuted" });
    for (const verdict of ["confirmed", "refuted"] as const) {
      const duplicate = bug(first, { verdict }).bug_id as string;
      editBug(db, { ledger_id: first, bug_id: duplicate, actor_id: "finder", ...duplicateEditArgs(db, first, duplicate, canonical) });
    }
    for (const resolution of ["fixed", "already_fixed", "wont_fix"] as const) {
      closeBug(db, {
        ledger_id: first, bug_id: bug(first).bug_id as string, actor_id: "closer", resolution,
        resolution_reason: resolution === "wont_fix" ? "Accepted fixture behavior" : undefined,
      });
    }
    bug(second);
    bug(excluded);
    bug(excluded, { verdict: "refuted" });
    const changesBefore = db.prepare("SELECT total_changes() AS count").get();

    expect(summarizeLedgers(db, { ledger_ids: [first, second] }).counts).toEqual({
      total: 10, open: 7, actionable_open: 4, closed: 3, fixed: 1, already_fixed: 1, wont_fix: 1,
    });
    expect(summarizeLedgers(db, { ledger_ids: [first] }).counts).toMatchObject({ total: 9, open: 6, actionable_open: 3, closed: 3 });
    expect(summarizeLedgers(db, {}).counts).toMatchObject({ total: 12, open: 9, actionable_open: 5, closed: 3 });
    expect(summarizeLedgers(db, { ledger_ids: [empty] }).counts).toEqual({
      total: 0, open: 0, actionable_open: 0, closed: 0, fixed: 0, already_fixed: 0, wont_fix: 0,
    });
    expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(changesBefore);
  });

  it("reports current counts and recorded interval transitions at UTC boundaries", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-02-01T00:00:00.000Z");
    const selected = ledger();
    const unrelated = ledger();
    const first = bug(selected).bug_id as string;
    const other = bug(unrelated).bug_id as string;
    vi.setSystemTime("2026-02-02T00:00:00.000Z");
    closeBug(db, { ledger_id: selected, bug_id: first, actor_id: "closer", resolution: "fixed" });
    closeBug(db, { ledger_id: unrelated, bug_id: other, actor_id: "closer", resolution: "fixed" });
    vi.setSystemTime("2026-02-03T00:00:00.000Z");
    closeBug(db, { ledger_id: selected, bug_id: first, actor_id: "editor", resolution: "fixed", commit_hash: "later metadata" });
    const reopened = bug(selected).bug_id as string;
    closeBug(db, { ledger_id: selected, bug_id: reopened, actor_id: "closer", resolution: "fixed" });
    editBug(db, { ledger_id: selected, bug_id: reopened, actor_id: "reader", resolution: "open", force: true, reason: "reproduced" });
    vi.setSystemTime("2026-02-04T00:00:00.000Z");
    const report = summarizeLedgers(db, { ledger_ids: [selected], since: "2026-02-01T19:00:00-05:00" });
    expect(report).toMatchObject({
      as_of: "2026-02-04T00:00:00.000Z", ledger_count: 1,
      counts: { total: 2, open: 1, closed: 1, fixed: 1, already_fixed: 0, wont_fix: 0 },
      interval: { since: "2026-02-02T00:00:00.000Z", until: "2026-02-04T00:00:00.000Z", filed: 1, closure_events: 2, reopening_events: 1 },
    });
    expect(summarizeLedgers(db, {}).counts).toMatchObject({ total: 3, open: 1, closed: 2, fixed: 2 });
    expect(summarizeLedgers(db, {}).interval).toBeNull();
    expect(searchBugs(db, { ledger_ids: [selected], status: "closed" }).bugs.map(row => row.bug_id)).toEqual([first]);
    expect(searchBugs(db, { ledger_ids: [selected], resolved_since: "2026-02-02T12:00:00Z" }).returned).toBe(0);
    expect(searchBugs(db, { ledger_ids: [selected], resolved_since: "2026-02-02T00:00:00Z" }).bugs.map(row => row.bug_id)).toEqual([first]);
    expect(searchBugs(db, { ledger_ids: [selected], created_since: "2026-02-02T19:00:00-05:00" }).bugs.map(row => row.bug_id)).toEqual([reopened]);
    expect(() => searchBugs(db, { status: "open", resolved_since: "2026-02-01T00:00:00Z" })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => summarizeLedgers(db, { since: "2026-02-30T00:00:00Z" })).toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP" }));
    expect(() => summarizeLedgers(db, { since: "2026-02-05T00:00:00Z" })).toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP" }));
    bug(selected);
    expect(listBugChanges(db, { ledger_ids: [selected], cursor: report.change_cursor }).changes.map(row => row.event_type)).toEqual(["filed"]);
  });

  it("distinguishes identical bug numbers and matches physical files, recursive directories, and additional locations", () => {
    const firstLedger = ledger();
    const secondLedger = ledger();
    const first = bug(firstLedger);
    const second = bug(secondLedger);
    expect(first.bug_id).toBe("B-001");
    expect(second.bug_id).toBe("B-001");
    const additional = bug(firstLedger, { location: { path: "src/api-old/route.ts", start_line: 1 }, additional_locations: [{ path: "src/deep/child.ts", start_line: 3 }] });
    const api = bug(secondLedger, { location: { path: "src/api/route.ts", start_line: 1 } });
    const otherProject = join(work, "unrelated");
    mkdirSync(join(otherProject, "src"), { recursive: true });
    writeFileSync(join(otherProject, "src", "app.ts"), "line 1\nline 2\nline 3\nline 4\n");
    const unrelated = ledger(otherProject);
    bug(unrelated);
    const app = realpathSync(join(project, "src", "app.ts"));
    const result = searchBugs(db, { file: app });
    expect(result.total).toBe(2);
    expect(result.bugs.map(row => row.ledger_id).sort()).toEqual([firstLedger, secondLedger].sort());
    expect(result.bugs.every(row => row.bug_id === "B-001")).toBe(true);
    expect(searchBugs(db, { file: pathToFileURL(app).href }).total).toBe(2);
    expect(searchBugs(db, { dir: join(project, "src", "deep") }).bugs.map(row => row.bug_id)).toEqual([additional.bug_id]);
    expect(searchBugs(db, { dir: join(project, "src", "api") }).bugs.map(row => [row.ledger_id, row.bug_id])).toEqual([[secondLedger, api.bug_id]]);
    rmSync(app);
    expect(searchBugs(db, { file: app }).total).toBe(2);
    expect(() => searchBugs(db, { file: "src/app.ts" })).toThrowError(expect.objectContaining({ code: "INVALID_PATH" }));
  });

  it("searches Unicode notes on resolved bugs and includes currently open refuted and duplicate reports", () => {
    const ledger_id = ledger();
    const noted = bug(ledger_id, { title: "ordinary report" }).bug_id as string;
    appendBugNote(db, { ledger_id, bug_id: noted, actor_id: "reviewer", text: "Only the note mentions \u00dcBERFLUSS" });
    closeBug(db, { ledger_id, bug_id: noted, actor_id: "closer", resolution: "fixed" });
    const refuted = bug(ledger_id, { title: "refuted report", verdict: "refuted" }).bug_id as string;
    const duplicate = bug(ledger_id, { title: "duplicate report" }).bug_id as string;
    db.prepare("UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=3").run(`bug:${ledger_id}:1`, ledger_id);
    const matching = searchBugs(db, { ledger_ids: [ledger_id], query: "\u00fcberfluss", status: "all" });
    expect(matching.bugs).toHaveLength(1);
    expect(matching.bugs[0]).toMatchObject({ bug_id: noted, resolution: "fixed", reporter_model: "fixture-model-1" });
    expect(searchBugs(db, { ledger_ids: [ledger_id], query: "\u00fcberfluss", status: "open" }).returned).toBe(0);
    expect(searchBugs(db, { ledger_ids: [ledger_id], status: "open" }).bugs.map(row => row.bug_id)).toEqual([refuted, duplicate]);
  });

  it.each([
    ["steps", 'say "needle"'],
    ["observed", "first line\nsecond line"],
    ["expected", "C:\\temp\\record"],
  ])("searches decoded reproduction %s text literally", (field, text) => {
    const ledger_id = ledger();
    const reproduction = { steps: ["run the check"], observed: "bad output", expected: "good output" };
    if (field === "steps") reproduction.steps = [text];
    else if (field === "observed") reproduction.observed = text;
    else reproduction.expected = text;
    const bug_id = bug(ledger_id, { reproduction }).bug_id as string;
    expect(searchBugs(db, { query: text }).bugs.map(row => row.bug_id)).toEqual([bug_id]);
  });

  it("searches reproduction prose without matching JSON property names", () => {
    bug(ledger());
    for (const query of ["steps", "observed", "expected"]) {
      expect(searchBugs(db, { query }).total).toBe(0);
    }
  });

  it("preserves search of malformed legacy reproduction text", () => {
    const ledger_id = ledger();
    const bug_id = bug(ledger_id).bug_id as string;
    const text = 'legacy raw "recorded"';
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=? AND seq=1").run(text, ledger_id);
    expect(searchBugs(db, { query: text }).bugs.map(row => row.bug_id)).toEqual([bug_id]);
  });

  it("searches decoded legacy JSON string reproduction values", () => {
    const ledger_id = ledger();
    const bug_id = bug(ledger_id).bug_id as string;
    const text = 'legacy quoted "recorded"';
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=? AND seq=1").run(JSON.stringify(text), ledger_id);
    expect(searchBugs(db, { query: text }).bugs.map(row => row.bug_id)).toEqual([bug_id]);
  });

  it.each(["bug", "ledger"])("matches large tag sets without exceeding SQL expression depth in %s search", kind => {
    const tags = Array.from({ length: 1200 }, (_, index) => `tag_${index}`);
    const ledger_id = createLedger(db, { project_key: "fixture", repo_path: project, name: "all tags", tags }).ledger_id as string;
    createLedger(db, { project_key: "fixture", repo_path: project, name: "partial tags", tags: tags.slice(0, -1) });
    bug(ledger_id, { tags });
    bug(ledger_id, { tags: tags.slice(0, -1) });

    const search = (requested: string[]) => kind === "bug"
      ? searchBugs(db, { tags: requested }) : findLedgers(db, { tags: requested });
    expect(search(tags).total).toBe(1);
    expect(search([...tags, "absent"]).total).toBe(0);
  });

  it("combines exact tags and coordination filters and preserves selected-ledger pagination scope", () => {
    const ledger_id = ledger();
    const other = ledger();
    const tagged = bug(ledger_id, { tags: ["API", "pipeline"] }).bug_id as string;
    const old = bug(ledger_id, { tags: ["api-old"] }).bug_id as string;
    const unassigned = bug(ledger_id).bug_id as string;
    bug(other, { tags: ["API"] });
    setBugWorkFields(db, { ledger_id, bug_id: tagged, actor_id: "lead", assigned_to: "worker", work_state: "investigating", blocking_reason: "needs logs" });
    setBugWorkFields(db, { ledger_id, bug_id: old, actor_id: "lead", assigned_to: "worker", work_state: "waiting" });
    expect(searchBugs(db, { ledger_ids: [ledger_id], tags: ["api"] }).bugs.map(row => row.bug_id)).toEqual([tagged]);
    expect(searchBugs(db, { ledger_ids: [ledger_id], tags: ["pipeline", "API"], assigned_to: "worker", work_state: " investigating ", has_blocker: true }).bugs.map(row => row.bug_id)).toEqual([tagged]);
    expect(searchBugs(db, { ledger_ids: [ledger_id], query: "needs logs" }).bugs.map(row => row.bug_id)).toEqual([tagged]);
    expect(searchBugs(db, { ledger_ids: [ledger_id], tags: ["api-old"] }).bugs.map(row => row.bug_id)).toEqual([old]);
    expect(searchBugs(db, { ledger_ids: [ledger_id], assigned_to: null }).bugs.map(row => row.bug_id)).toEqual([unassigned]);
    expect(searchBugs(db, { ledger_ids: [ledger_id], has_blocker: false }).bugs.map(row => row.bug_id)).toEqual([old, unassigned]);
    const first = searchBugs(db, { ledger_ids: [ledger_id, other], limit: 1 });
    expect(first.next_cursor).toBeTruthy();
    const identities = first.bugs.map(row => `${row.ledger_id}/${row.bug_id}`);
    let cursor = first.next_cursor;
    while (cursor) {
      const page = searchBugs(db, { ledger_ids: [other, ledger_id], limit: 1, cursor });
      identities.push(...page.bugs.map(row => `${row.ledger_id}/${row.bug_id}`));
      cursor = page.next_cursor;
      expect(identities.length).toBeLessThanOrEqual(4);
    }
    expect(identities).toHaveLength(4);
    expect(new Set(identities).size).toBe(4);
    expect(() => searchBugs(db, { ledger_ids: [ledger_id, other], status: "closed", cursor: first.next_cursor as string })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => searchBugs(db, { ledger_ids: [] })).toThrowError(expect.objectContaining({ code: "INVALID_LEDGER_SELECTION" }));
  });
});

describe("cross-ledger duplicate candidates", () => {
  it("deduplicates overlapping location pairs and excludes unrelated repositories with the same relative filename", () => {
    const leftLedger = ledger();
    const rightLedger = ledger();
    bug(leftLedger, { location: { path: "src/app.ts", start_line: 2, end_line: 4 }, additional_locations: [{ path: "src/app.ts", start_line: 6, end_line: 8 }] });
    const right = bug(rightLedger, { location: { path: "src/app.ts", start_line: 3, end_line: 6 }, additional_locations: [{ path: "src/app.ts", start_line: 7, end_line: 9 }] });
    bug(rightLedger, { location: { path: "src/app.ts", start_line: 11, end_line: 13 } });
    const otherProject = join(work, "other-repo");
    mkdirSync(join(otherProject, "src"), { recursive: true });
    writeFileSync(join(otherProject, "src", "app.ts"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
    const unrelated = ledger(otherProject);
    bug(unrelated);
    const candidates = findCrossLedgerDuplicates(db, { mode: "location" });
    expect(candidates).toMatchObject({ total: 1, returned: 1, truncated: false });
    expect([candidates.pairs[0].left.ledger_id, candidates.pairs[0].right.ledger_id].sort()).toEqual([leftLedger, rightLedger].sort());
    expect(candidates.pairs[0].left.bug_id).toBe("B-001");
    expect(candidates.pairs[0].right.bug_id).toBe("B-001");
    expect(candidates.pairs[0].files).toEqual([realpathSync(join(project, "src", "app.ts"))]);
    expect(findCrossLedgerDuplicates(db, { ledger_ids: [leftLedger, unrelated], mode: "location" }).total).toBe(0);
    closeBug(db, { ledger_id: rightLedger, bug_id: right.bug_id as string, actor_id: "closer", resolution: "fixed" });
    expect(findCrossLedgerDuplicates(db, { ledger_ids: [leftLedger, rightLedger], include_resolved: false }).total).toBe(0);
    expect(findCrossLedgerDuplicates(db, { ledger_ids: [leftLedger, rightLedger], include_resolved: true }).total).toBe(1);
  });

  it("ranks cross-ledger titles at the exact threshold while retaining ledger identities and status filters", () => {
    const leftLedger = ledger();
    const rightLedger = ledger();
    const left = bug(leftLedger, { title: "alpha beta gamma" });
    bug(leftLedger, { title: "alpha beta gamma" });
    const right = bug(rightLedger, { title: "alpha beta gamma delta" });
    const candidates = findCrossLedgerDuplicates(db, { ledger_ids: [leftLedger, rightLedger], mode: "title", min_similarity: 0.75, limit: 1 });
    expect(candidates).toMatchObject({ total: 2, returned: 1, truncated: true });
    const pair = candidates.pairs[0];
    expect(pair.similarity).toBe(0.75);
    expect([pair.left, pair.right]).toContainEqual(expect.objectContaining({ ledger_id: leftLedger, bug_id: left.bug_id }));
    expect([pair.left, pair.right]).toContainEqual(expect.objectContaining({ ledger_id: rightLedger, bug_id: right.bug_id }));
    expect(findCrossLedgerDuplicates(db, { ledger_ids: [leftLedger, rightLedger], mode: "title", min_similarity: 0.8 }).total).toBe(0);
    closeBug(db, { ledger_id: rightLedger, bug_id: right.bug_id as string, actor_id: "closer", resolution: "fixed" });
    expect(findCrossLedgerDuplicates(db, { ledger_ids: [leftLedger, rightLedger], mode: "title", min_similarity: 0.75, include_resolved: false }).total).toBe(0);
    expect(() => findCrossLedgerDuplicates(db, { mode: "title", min_similarity: 1.01 })).toThrowError(expect.objectContaining({ field: "min_similarity" }));
  });
});
