import { duplicateRevision } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { isBugReference, normalizeBugPrefix, resolveBugSeq } from "../src/identity.js";
import {
  addAttachment, findDuplicateCandidates, findSimilarBugs, getBug, getBugsBatch,
  listAttachments, listBugChanges, listBugs, readAttachment, remainingWork, searchBugs,
} from "../src/ops.js";
import {
  appendNoteIntent, correctBug, createLedgerIntent, getBugs, markDuplicate,
  reopenBug, reportBug, resolveBug, setBugWork, verifyBug,
} from "../src/workflow.js";
import { moveBug } from "../src/extended-ops.js";

let work: string;
let project: string;
let db: Db;
let ledgerCounter: number;

beforeEach(() => {
  ledgerCounter = 0;
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-identity-")));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "sample.ts"), "export function identity(value) {\n  return value + 1;\n}\n");
  db = openDb(join(work, "ledger.db"));
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function ledger(prefix?: string): string {
  return createLedgerIntent(db, {
    project_key: "identity", repo_path: project, name: `run-${++ledgerCounter}`, bug_prefix: prefix,
  }).ledger_id;
}

function report(ledgerId: string, title = "identity fixture increments its input") {
  return reportBug(db, {
    ledger_id: ledgerId, title, location: { path: "sample.ts", start_line: 2 },
    actor_id: "identity-finder", model: "test/model/1",
    code_path: "identity(4) returns value + 1", invariant: "identity returns its input",
    failure: "identity(4) returns 5", evidence: "The fixture adds one at its return statement.",
    reproduction: { steps: ["Call identity(4)."], observed: "5", expected: "4" },
    smallest_safe_fix: "Return value unchanged.", severity: "low", confidence: "high", categories: ["logic_bug"],
    tags: ["identity", "API"],
  });
}

function confirm(ledgerId: string, bugId: string, revision = 1) {
  return verifyBug(db, {
    ledger_id: ledgerId, bug_id: bugId, expected_revision: revision, actor_id: "identity-reviewer",
    verdict: "confirmed", rationale: "The temporary fixture demonstrably increments its input.",
    counter_evidence: "This is a deliberately incorrect fixture, not an application finding.",
  });
}

function storedState() {
  return Object.fromEntries(["ledgers", "bugs", "bug_notes", "edit_log", "bug_events", "bug_move_aliases"]
    .map(table => [table, db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all()]));
}

type BugView = {
  bug_id: string; ledger_id: string; revision: number; title: string; duplicate_of: { ledger_id: string; bug_id: string } | null;
  notes: { actor: string; text: string; created_at: string }[];
  locations: { path: string; absolute_path: string; reported_file_sha256: string | null; current_file_sha256: string | null;
    file_changed: boolean | null; drift: string }[];
};
function view(ledgerId: string, bugId: string): BugView {
  return getBug(db, { ledger_id: ledgerId, bug_id: bugId, include_history: true }) as unknown as BugView;
}

describe("audit prefixes and legacy identity", () => {
  it("normalizes an audit prefix, reserves it globally, and leaves legacy ledgers unchanged", () => {
    const legacy = ledger(), owner = ledger(" review-oct25 ");
    expect(normalizeBugPrefix(" review-oct25 ")).toBe("REVIEW-OCT25");
    expect(report(legacy).bug_id).toBe("B-001");
    const found = report(owner);
    expect(found.bug_id).toBe("B-REVIEW-OCT25-001");
    expect(resolveBugSeq(db, owner, "b-review-oct25-1")).toBe(1);
    const before = storedState();
    expect(() => ledger("REVIEW-OCT25")).toThrowError(expect.objectContaining({ code: "LEDGER_PREFIX_TAKEN" }));
    expect(storedState()).toEqual(before);
    expect((db.prepare("SELECT bug_prefix FROM ledgers WHERE id=?").get(legacy) as { bug_prefix: string | null }).bug_prefix).toBeNull();
  });

  it.each(["", "123", "A--B", "A-", "A B", "A".repeat(33)])("rejects invalid prefix %j without creating a ledger", prefix => {
    const before = storedState();
    expect(() => ledger(prefix)).toThrowError(expect.objectContaining({ code: "INVALID_BUG_PREFIX" }));
    expect(storedState()).toEqual(before);
  });

  it.each([
    ["\u00df", "SS"], ["\u0131", "I"], ["\ufb01", "FI"],
  ])("rejects Unicode prefix %j before it can alias %s", (unicode, ascii) => {
    const owner = ledger(ascii), found = report(owner), alias = `B-${unicode}-001`;
    const before = storedState();
    expect(() => normalizeBugPrefix(unicode)).toThrowError(expect.objectContaining({ code: "INVALID_BUG_PREFIX" }));
    expect(() => ledger(unicode)).toThrowError(expect.objectContaining({ code: "INVALID_BUG_PREFIX" }));
    expect(isBugReference(alias)).toBe(false);
    expect(() => resolveBugSeq(db, owner, alias)).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID", field: "bug_id" }));
    expect(() => appendNoteIntent(db, { ledger_id: owner, bug_id: alias, actor_id: "fixture", text: "Must not append." }))
      .toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID", field: "bug_id" }));
    expect(storedState()).toEqual(before);
    expect(resolveBugSeq(db, owner, ` b-${ascii.toLowerCase()}-1 `)).toBe(1);
    expect(view(owner, found.bug_id).bug_id).toBe(`B-${ascii}-001`);
  });

  it("keeps ASCII prefix length and separator boundaries unchanged", () => {
    for (const prefix of ["a", "a".repeat(32), "review-oct25", "a-0-b9"]) {
      expect(normalizeBugPrefix(` ${prefix} `)).toBe(prefix.toUpperCase());
      expect(isBugReference(`b-${prefix}-001`)).toBe(true);
    }
    for (const prefix of ["a".repeat(33), "-a", "a-", "a--b", "a_b", "a/b", "a\u00df", "a-\ufb01"]) {
      expect(() => normalizeBugPrefix(prefix)).toThrowError(expect.objectContaining({ code: "INVALID_BUG_PREFIX" }));
      expect(isBugReference(`B-${prefix}-001`)).toBe(false);
    }
  });

  it("validates complete identifiers without treating a malformed prefix as a local number", () => {
    for (const value of ["B-001", "1", "b-review-oct25-1", "B-REVIEW-9007199254740991"]) expect(isBugReference(value)).toBe(true);
    for (const value of ["B-0", "B-REVIEW-0", "B-1REVIEW-001", "B-A--B-001", "B-REVIEW-9007199254740992"]) expect(isBugReference(value)).toBe(false);
  });

  it("returns the public prefix through listings, bounded reads and duplicate hints", () => {
    const owner = ledger("AUDIT-MIXED"), first = report(owner), second = report(owner);
    const expected = ["B-AUDIT-MIXED-001", "B-AUDIT-MIXED-002"];
    expect([first.bug_id, second.bug_id]).toEqual(expected);
    expect(second.existing_bugs_on_same_file).toEqual([expect.objectContaining({ bug_id: expected[0] })]);
    expect(view(owner, first.bug_id).bug_id).toBe(expected[0]);
    expect(listBugs(db, { ledger_id: owner }).bugs.map(entry => entry.bug_id).sort()).toEqual(expected);
    expect(remainingWork(db, { ledger_id: owner, kind: "bug" }).records.map(entry => entry.record_id).sort()).toEqual(expected);
    const bounded = getBugsBatch(db, { ledger_id: owner, bug_ids: expected, max_chars: 1 });
    expect(bounded.bugs.map(entry => entry.bug_id)).toEqual([expected[0]]);
    expect(bounded.omitted).toEqual([expected[1]]);
    expect(getBugs(db, { ledger_id: owner, bug_ids: expected }).bugs.map(entry => entry.bug_id)).toEqual(expected);
    expect(findSimilarBugs(db, { ledger_id: owner, min_title_similarity: 1 }).pairs[0].bugs.map(entry => entry.bug_id)).toEqual(expected);
    expect(findDuplicateCandidates(db, { ledger_id: owner }).clusters[0].bugs.map(entry => entry.bug_id)).toEqual(expected);
  });
});

describe("revision-controlled prefix mutations", () => {
  it("retains the complete ID through verification, notes, work, closure, reopen and correction", () => {
    const owner = ledger("AUDIT-LIFECYCLE"), found = report(owner), id = "B-AUDIT-LIFECYCLE-001";
    expect(confirm(owner, found.bug_id)).toMatchObject({ bug_id: id, revision: 2 });
    expect(appendNoteIntent(db, { ledger_id: owner, bug_id: id, actor_id: "identity-reviewer", text: "Additional evidence." }))
      .toMatchObject({ ledger_id: owner, bug_id: id, noted: true, note_id: expect.stringMatching(/^N-[a-f0-9]{32}$/) });
    expect(view(owner, id).revision).toBe(2);
    expect(setBugWork(db, { ledger_id: owner, bug_id: id, expected_revision: 2, actor_id: "coordinator", assigned_to: "fixer", work_state: "blocked", blocking_reason: "fixture dependency" }))
      .toMatchObject({ bug_id: id, revision: 3 });
    expect(resolveBug(db, { ledger_id: owner, bug_id: id, expected_revision: 3, actor_id: "fixer", resolution: "wont_fix", resolution_reason: "Synthetic fixture." }))
      .toMatchObject({ bug_id: id, revision: 4 });
    expect(reopenBug(db, { ledger_id: owner, bug_id: id, expected_revision: 4, actor_id: "reviewer", reason: "Exercise the reopened state." }))
      .toMatchObject({ bug_id: id, revision: 5 });
    expect(correctBug(db, { ledger_id: owner, bug_id: id, expected_revision: 5, actor_id: "reviewer", override_reason: "Correct synthetic wording.", changes: { title: "Corrected synthetic title" } }))
      .toMatchObject({ bug_id: id, revision: 6 });
    expect(view(owner, id)).toMatchObject({ bug_id: id, title: "Corrected synthetic title", notes: [{ actor: "identity-reviewer", text: "Additional evidence." }] });
  });

  it("does not mutate the local sequence when given another prefix, another ledger, or a shortened new ID", () => {
    const owner = ledger("AUDIT-ONE"), other = ledger("AUDIT-TWO"), ownBug = report(owner), otherBug = report(other);
    const before = storedState();
    for (const [id, code] of [[otherBug.bug_id, "BUG_WRONG_LEDGER"], ["B-ABSENT-001", "BUG_NOT_FOUND"], ["B-001", "INVALID_BUG_ID"], ["1", "INVALID_BUG_ID"]]) {
      expect(() => appendNoteIntent(db, { ledger_id: owner, bug_id: id, actor_id: "wrong-address", text: "Must not append." }))
        .toThrowError(expect.objectContaining({ code }));
      expect(() => setBugWork(db, { ledger_id: owner, bug_id: id, expected_revision: 1, actor_id: "wrong-address", assigned_to: "must-not-land" }))
        .toThrowError(expect.objectContaining({ code }));
      expect(() => correctBug(db, { ledger_id: owner, bug_id: id, expected_revision: 1, actor_id: "wrong-address", override_reason: "Must be rejected.", changes: { title: "Must not change." } }))
        .toThrowError(expect.objectContaining({ code }));
    }
    expect(storedState()).toEqual(before);
    expect(view(owner, ownBug.bug_id).revision).toBe(1);
  });

  it("projects canonical duplicate IDs using the public prefix", () => {
    const owner = ledger("AUDIT-DUPLICATES"), canonical = report(owner), duplicate = report(owner);
    const result = markDuplicate(db, { ledger_id: owner, bug_id: duplicate.bug_id, canonical_bug_ref: { ledger_id: owner, bug_id: canonical.bug_id }, expected_target_revision: duplicateRevision(db, owner, canonical.bug_id), expected_revision: 1, actor_id: "reviewer" });
    expect(result).toMatchObject({ bug_id: duplicate.bug_id, canonical_bug_ref: { ledger_id: owner, bug_id: canonical.bug_id }, revision: 2 });
    expect(view(owner, duplicate.bug_id).duplicate_of).toEqual({ ledger_id: owner, bug_id: canonical.bug_id });
    expect(listBugs(db, { ledger_id: owner, actionable_only: false }).bugs.find(entry => entry.bug_id === duplicate.bug_id))
      .toHaveProperty("canonical_bug_ref", { ledger_id: owner, bug_id: canonical.bug_id });
  });
});

describe("stable records after moves", () => {
  it("exposes public attachment owners while retaining local storage keys and rejects stale-address writes", () => {
    const source = ledger("AUDIT-SOURCE"), target = ledger("AUDIT-TARGET"), found = report(source);
    report(target);
    const attached = addAttachment(db, { ledger_id: source, bug_id: found.bug_id, actor_id: "finder", name: "proof", content: "retained attachment" });
    expect(attached.subject_id).toBe(found.bug_id);
    expect(db.prepare("SELECT subject_id FROM attachments WHERE id=?").get(attached.attachment_id)).toEqual({ subject_id: "B-001" });
    const moved = moveBug(db, { ledger_id: source, bug_id: found.bug_id, target_ledger_id: target, expected_revision: 1, actor_id: "mover" });
    expect(moved.bug_id).toBe(found.bug_id);
    expect(db.prepare("SELECT subject_id,ledger_id FROM attachments WHERE id=?").get(attached.attachment_id)).toEqual({ subject_id: "B-002", ledger_id: target });
    expect(listAttachments(db, { ledger_id: target, bug_id: found.bug_id }).attachments[0]).toMatchObject({ attachment_id: attached.attachment_id, subject_id: found.bug_id });
    expect(readAttachment(db, { attachment_id: attached.attachment_id })).toMatchObject({ subject_id: found.bug_id, ledger_id: target, value: "retained attachment" });
    const before = storedState();
    expect(() => appendNoteIntent(db, { ledger_id: source, bug_id: found.bug_id, actor_id: "stale", text: "Must not follow the move silently." }))
      .toThrowError(expect.objectContaining({ code: "BUG_MOVED", extra: expect.objectContaining({ current_ledger_id: target, current_bug_id: found.bug_id }) }));
    expect(storedState()).toEqual(before);
    expect(report(source).bug_id).toBe("B-AUDIT-SOURCE-002");
  });

  it("keeps lifecycle provenance and current locators correct after two legacy moves", () => {
    const source = ledger(), middle = ledger(), target = ledger(), found = report(source);
    report(middle);
    const verified = confirm(source, found.bug_id);
    const closed = resolveBug(db, { ledger_id: source, bug_id: found.bug_id, expected_revision: verified.revision, actor_id: "reviewer", resolution: "wont_fix", resolution_reason: "Synthetic lifecycle fixture." });
    const first = moveBug(db, { ledger_id: source, bug_id: found.bug_id, target_ledger_id: middle, expected_revision: closed.revision, actor_id: "mover" });
    expect(first.bug_id).toBe("B-002");
    const second = moveBug(db, { ledger_id: middle, bug_id: first.bug_id, target_ledger_id: target, expected_revision: first.revision, actor_id: "mover" });
    expect(second.bug_id).toBe("B-001");
    const historical = listBugChanges(db, { ledger_ids: [source] });
    expect(historical.changes).toHaveLength(2);
    expect(historical.changes.every(event => event.ledger_id === source && event.bug_id === "B-001"
      && event.current_ledger_id === target && event.current_bug_id === "B-001")).toBe(true);
    expect(searchBugs(db, { ledger_ids: [target], resolved_since: "2000-01-01T00:00:00Z" }).bugs.map(entry => entry.bug_id)).toEqual([second.bug_id]);
    const before = storedState();
    for (const [oldLedger, oldId] of [[source, found.bug_id], [middle, first.bug_id]]) {
      expect(() => correctBug(db, { ledger_id: oldLedger, bug_id: oldId, expected_revision: second.revision, actor_id: "stale", override_reason: "Must be rejected.", changes: { title: "Incorrect target" } }))
        .toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
    }
    expect(storedState()).toEqual(before);
    reopenBug(db, { ledger_id: target, bug_id: second.bug_id, expected_revision: second.revision, actor_id: "reviewer", reason: "Verify current-state search." });
    expect(searchBugs(db, { ledger_ids: [target], resolved_since: "2000-01-01T00:00:00Z" }).total).toBe(0);
  });
});

describe("whole-file checksums in bug reads", () => {
  it("detects a change outside the captured range without changing the report-time checksum", () => {
    const owner = ledger("AUDIT-HASH"), found = report(owner), path = join(project, "sample.ts");
    const before = createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(view(owner, found.bug_id).locations[0]).toMatchObject({ reported_file_sha256: before, current_file_sha256: before, file_changed: false, drift: "unchanged", absolute_path: path });
    writeFileSync(path, "export function identity(value) {\n  return value + 1;\n}\n// unrelated trailing change\n");
    const after = createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(after).not.toBe(before);
    expect(view(owner, found.bug_id).locations[0]).toMatchObject({ reported_file_sha256: before, current_file_sha256: after, file_changed: true, drift: "unchanged" });
  });

  it("keeps an unknown historical checksum null and reports missing current files honestly", () => {
    const owner = ledger(), found = report(owner), path = join(project, "sample.ts");
    db.prepare("UPDATE bug_locations SET file_hash=NULL WHERE ledger_id=?").run(owner);
    expect(view(owner, found.bug_id).locations[0]).toMatchObject({ reported_file_sha256: null, file_changed: null, drift: "unchanged" });
    expect(db.prepare("SELECT file_hash FROM bug_locations WHERE ledger_id=?").get(owner)).toEqual({ file_hash: null });
    rmSync(path);
    expect(view(owner, found.bug_id).locations[0]).toMatchObject({ reported_file_sha256: null, current_file_sha256: null, file_changed: null, drift: "file_missing" });
  });
});
