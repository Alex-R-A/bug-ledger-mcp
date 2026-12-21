import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { appendBugLocations } from "../src/bug-locations.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { getCompactBugs } from "../src/compact-reads.js";
import { moveBug } from "../src/extended-ops.js";
import { addAttachment, addBug, appendBugNote, closeBug, closeLedger, createLedger, ledgerDetail, listBugs, projectSummary, remainingWork, searchBugs, summarizeLedgers, type AddBugArgs } from "../src/ops.js";
import { correctBug, reopenBug, resolveBug, setBugWork, verifyBug } from "../src/workflow.js";

let db: Db, work: string, id: string;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const clock = (minute: number) => vi.setSystemTime(at(minute));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); clock(0);
  work = mkdtempSync(join(tmpdir(), "ledger-since-")); mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "1\n2\n3\n");
  db = openDb(join(work, "l.db")); id = ledger("one");
});
afterEach(() => { vi.useRealTimers(); db.close(); rmSync(work, { recursive: true, force: true }); });
const ledger = (name: string) => createLedger(db, { project_key: "p", repo_path: join(work, "repo"), name }).ledger_id as string;
const bug = (title: string, changes: Partial<AddBugArgs> = {}) => addBug(db, {
  ledger_id: id, title, location: { path: "a.ts", start_line: 1 }, code_path: "p", invariant: "i", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "s", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "a", ...changes,
}).bug_id as string;
const ref = (bug_id: string) => ({ ledger_id: id, bug_id, actor_id: "b" });
const since = (minute: number, extra = {}) => Object.fromEntries(searchBugs(db, { changed_since: at(minute).toISOString(), ...extra }).bugs.map(found => [found.title, (found as { changes?: string[] }).changes]));

describe("search_bugs changed_since", () => {
  it.each(["bug_notes", "attachments"])("validates %s timestamps inside the current scope in both views", table => {
    const outside = createLedger(db, { project_key: "outside", repo_path: join(work, "repo"), name: "other" }).ledger_id;
    const other = { ...ref(bug("other", { ledger_id: outside })), ledger_id: outside };
    const clean = bug("selected");
    if (table === "bug_notes") appendBugNote(db, { ...other, text: "evidence" });
    else addAttachment(db, { ...other, name: "trace", content: "body" });
    db.prepare("UPDATE " + table + " SET created_at='2020' WHERE ledger_id=?").run(outside);
    const changed_since = at(0).toISOString();
    for (const read of [searchBugs, searchCompactBugs]) {
      for (const scope of [{ ledger_ids: [id] }, { project_key: "p" }, { ledger_ids: [id, outside], project_key: "p" }]) {
        expect(read(db, { changed_since, ...scope }).bugs).toMatchObject([{ bug_id: clean }]);
      }
      expect(() => read(db, { changed_since, ledger_ids: [outside] }))
        .toThrowError(expect.objectContaining({ code: "INVALID_STORED_TIMESTAMP", field: "created_at" }));
      expect(read(db, { ledger_ids: [outside] }).total).toBe(1);
    }
    db.prepare("UPDATE " + table + " SET created_at='2026-01-01T01:10:00+01:00' WHERE ledger_id=?").run(outside);
    expect(since(10, { ledger_ids: [outside] })).toEqual({ other: [table === "bug_notes" ? "note_added" : "attachment_added"] });
  });

  it("refuses false completion on a stored cycle but follows an external root", () => {
    bug("first"); bug("second");
    const external = ledger("external");
    bug("external", { ledger_id: external });
    const link = db.prepare("UPDATE bugs SET duplicate_of_uid=(SELECT uid FROM bugs WHERE ledger_id=? AND seq=?) WHERE ledger_id=? AND seq=?");
    link.run(id, 2, id, 1); link.run(id, 1, id, 2);
    const owner = { ledger_id: id };
    expect(db.pragma("foreign_key_check")).toEqual([]);
    for (const read of [
      () => listBugs(db, owner), () => ledgerDetail(db, owner), () => remainingWork(db, owner),
      () => summarizeLedgers(db, { ledger_ids: [id] }), () => projectSummary(db, { project_key: "p" }),
      () => searchBugs(db, { ledger_ids: [id], actionable_only: true }), () => closeLedger(db, owner),
    ]) expect(read).toThrowError(expect.objectContaining({ code: "DUPLICATE_GRAPH_INVALID" }));
    expect(db.prepare("SELECT status FROM ledgers WHERE id=?").pluck().get(id)).toBe("open");
    expect(listBugs(db, { ledger_id: external }).total).toBe(1);
    link.run(external, 1, id, 2);
    expect(closeLedger(db, owner).status).toBe("closed");
  });

  it("distinguishes past fixes, corrections and live references at tied timestamps in both search views", () => {
    const verified = { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" };
    const old = bug("regression", verified), wrong = bug("typo", verified), current = bug("still current", verified);
    const commit_hash = "Earlier", filters = { commit_hash, include_commit_history: true };
    const fix = { resolution: "fixed" as const, commit_hash, verify_commit: false, expected_revision: 1 };
    for (const key of [old, wrong, current]) resolveBug(db, { ...ref(key), ...fix });
    reopenBug(db, { ...ref(old), expected_revision: 2, reason: "regression" });
    correctBug(db, { ...ref(wrong), expected_revision: 2, override_reason: "typo", changes: { commit_hash: "other" } });
    expect(searchBugs(db, { ...filters, status: "open" }).bugs).toMatchObject([{ bug_id: old, commit_matches: ["previous"] }]);
    resolveBug(db, { ...ref(old), ...fix, expected_revision: 3, commit_hash: "replacement" });
    for (const search of [searchBugs, searchCompactBugs]) {
      expect(search(db, { commit_hash }).bugs).toMatchObject([{ bug_id: current }]);
      expect(search(db, { ...filters, commit_hash: "earlier" }).total).toBe(0);
      const first = search(db, { ...filters, limit: 1 });
      expect(first).toMatchObject({ total: 3, bugs: [{ bug_id: old, commit_matches: ["previous"] }] });
      expect(search(db, { ...filters, cursor: first.next_cursor! }).bugs).toMatchObject([
        { bug_id: wrong, commit_matches: ["corrected"] }, { bug_id: current, commit_matches: ["current"] },
      ]);
      expect(() => search(db, { commit_hash, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
      expect(() => search(db, { include_commit_history: true })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    }
    const dest = ledger("moved");
    const moved = moveBug(db, { ...ref(old), target_ledger_id: dest, expected_revision: 4 });
    expect(searchBugs(db, { ...filters, ledger_ids: [dest] }).bugs).toMatchObject([{ bug_id: moved.bug_id, commit_matches: ["previous"] }]);
  });

  it("compares evidence to the last actual close, separates ties and follows moves", () => {
    const verified = { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" };
    const before = bug("before", verified), after = bug("after", verified), tied = bug("ambiguous", verified);
    const close = (key: string, expected_revision = 1) => resolveBug(db, { ...ref(key), resolution: "fixed", expected_revision });
    appendBugNote(db, { ...ref(before), text: "before" });
    clock(1);
    for (const key of [before, after, tied]) close(key);
    appendBugNote(db, { ...ref(tied), text: "same millisecond" });
    addAttachment(db, { ...ref(tied), name: "same", content: "same" });
    clock(2);
    appendBugNote(db, { ...ref(after), text: "review" });
    addAttachment(db, { ...ref(after), name: "trace", content: "body" });
    addAttachment(db, { ledger_id: id, name: "unrelated", content: "test", actor_id: "a" });
    db.prepare("UPDATE attachments SET subject_id='b2',created_at='2025-12-31T19:02:00-05:00' WHERE name='trace'").run();
    clock(3);
    appendBugNote(db, { ...ref(after), text: "second review" });
    clock(4);
    correctBug(db, { ...ref(after), expected_revision: 2, override_reason: "disposition", changes: { resolution: "already_fixed" } });
    const filter = { evidence_after_resolution: true, project_key: "p", ledger_ids: [id] };
    for (const search of [searchBugs, searchCompactBugs]) {
      const first = search(db, { ...filter, limit: 1 });
      expect(first).toMatchObject({ total: 2, bugs: [{ bug_id: after, post_resolution_evidence: {
        closed_at: at(1).toISOString(), notes: 2, attachments: 1, tied_notes: 0, tied_attachments: 0,
        latest_note_at: at(3).toISOString(), latest_attachment_at: at(2).toISOString() } }] });
      expect(search(db, { ...filter, cursor: first.next_cursor! }).bugs).toMatchObject([{ bug_id: tied,
        post_resolution_evidence: { notes: 0, attachments: 0, latest_note_at: null, latest_attachment_at: null, tied_notes: 1, tied_attachments: 1 } }]);
      expect(() => search(db, { ...filter, evidence_after_resolution: false, cursor: first.next_cursor! }))
        .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
      expect(() => search(db, { ...filter, status: "open" })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    }
    clock(5);
    reopenBug(db, { ...ref(tied), expected_revision: 2, reason: "repeat" });
    expect(searchBugs(db, filter).total).toBe(1);
    close(tied, 3);
    expect(searchBugs(db, filter).total).toBe(1);
    const dest = ledger("another");
    moveBug(db, { ...ref(after), target_ledger_id: dest, expected_revision: 3 });
    expect(searchBugs(db, filter).total).toBe(0);
    expect(searchCompactBugs(db, { ...filter, ledger_ids: [dest], fields: [], changed_since: at(2).toISOString() }).bugs)
      .toMatchObject([{ ledger_id: dest, changes: expect.arrayContaining(["moved"]), post_resolution_evidence: { notes: 2, attachments: 1 } }]);
  });

  it("distinguishes one closure from a later supplement even at the same millisecond", () => {
    const verified = { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" };
    const initial = bug("initial", verified), later = bug("later", verified), reason = bug("reason", verified);
    const mention = bug("mention");
    const commit_hash = "ABC123";
    clock(10);
    const fix = { resolution: "fixed" as const, expected_revision: 1, verify_commit: false };
    resolveBug(db, { ...ref(initial), ...fix, commit_hash });
    const first = resolveBug(db, { ...ref(later), ...fix });
    resolveBug(db, { ...ref(later), ...fix, expected_revision: first.revision, commit_hash });
    resolveBug(db, { ...ref(reason), resolution: "already_fixed", expected_revision: 1 });
    resolveBug(db, { ...ref(reason), resolution: "already_fixed", expected_revision: 2, resolution_reason: "previous patch" });
    appendBugNote(db, { ...ref(mention), text: commit_hash });
    expect(since(5)).toEqual({ initial: ["resolved"], later: ["resolved", "resolution_edited"],
      reason: ["resolved", "resolution_edited"], mention: ["note_added"] });
    expect(since(5, { commit_hash })).toEqual({ initial: ["resolved"], later: ["resolved", "resolution_edited"] });
    for (const search of [searchBugs, searchCompactBugs]) {
      const page = search(db, { commit_hash, limit: 1 });
      expect(page).toMatchObject({ total: 2, bugs: [{ bug_id: initial }] });
      expect(search(db, { commit_hash, cursor: page.next_cursor! }).bugs).toMatchObject([{ bug_id: later }]);
      expect(() => search(db, { cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
      expect(search(db, { commit_hash: "abc123" }).total).toBe(0);
      expect(search(db, { commit_hash: "ABC" }).total).toBe(0);
      expect(search(db, { commit_hash, status: "open" }).total).toBe(0);
      expect(search(db, { query: commit_hash }).bugs).toMatchObject([{ bug_id: mention }]);
    }
    clock(20);
    expect(resolveBug(db, { ...ref(later), ...fix, expected_revision: 3, commit_hash }).revision).toBe(3);
    expect(since(15)).toEqual({});
  });

  it("counts attachments by current sequence for a moved public ID after other records in a batch", () => {
    const other = ledger("target");
    id = createLedger(db, { project_key: "p", repo_path: join(work, "repo"), name: "source", bug_prefix: "SOURCE" }).ledger_id;
    const existing = bug("existing", { ledger_id: other }), moving = bug("moving");
    expect(moving).toBe("B-SOURCE-001");
    addAttachment(db, { ...ref(moving), name: "proof", content: "body" });
    appendBugNote(db, { ...ref(moving), text: "note" });
    const moved = moveBug(db, { ...ref(moving), target_ledger_id: other, expected_revision: 1 });
    expect(moved.bug_id).toBe(moving);
    const references = [existing, moving].map(bug_id => ({ ledger_id: other, bug_id }));
    expect(getCompactBugs(db, { references, fields: ["evidence_counts"] }).outcomes).toMatchObject([
      { evidence_counts: { attachments: 0, notes: 0 } }, { evidence_counts: { attachments: 1, notes: 1 } },
    ]);
  });

  it("includes bug attachments at the cutoff and follows the owner across moves", () => {
    const attached = bug("attached"), other = ledger("other");
    clock(10);
    addAttachment(db, { ...ref(attached), name: "trace", content: "body" });
    addAttachment(db, { ledger_id: id, actor_id: "b", name: "ledger trace", content: "body" });
    expect(since(10)).toEqual({ attached: ["attachment_added"] });
    expect(since(11)).toEqual({});
    db.prepare("UPDATE attachments SET subject_id='b1' WHERE subject_kind='bug'").run();
    clock(20);
    const moved = moveBug(db, { ...ref(attached), target_ledger_id: other, expected_revision: 1 });
    expect(since(10, { ledger_ids: [id] })).toEqual({});
    const result = searchCompactBugs(db, { ledger_ids: [other], changed_since: at(10).toISOString(), fields: ["evidence_counts"] });
    expect(result.bugs).toMatchObject([{ bug_id: moved.bug_id, changes: ["attachment_added", "moved"],
      last_changed_at: at(20).toISOString(), evidence_counts: { notes: 0, attachments: 1 } }]);
  });

  it("keeps commit corrections distinct from the original closure and reopening clears", () => {
    const verified = { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" };
    const corrected = bug("corrected", verified), reopened = bug("reopened", verified);
    clock(10);
    for (const key of [corrected, reopened]) closeBug(db, { ...ref(key), resolution: "fixed", commit_hash: "initial" });
    const revision = (title: string) => db.prepare("SELECT revision FROM bugs WHERE title=?").pluck().get(title) as number;
    clock(20);
    correctBug(db, { ...ref(corrected), expected_revision: revision("corrected"), override_reason: "follow-up", changes: { commit_hash: "next" } });
    reopenBug(db, { ...ref(reopened), expected_revision: revision("reopened"), reason: "regression" });
    expect(since(5)).toEqual({ corrected: ["resolved", "resolution_edited"], reopened: ["resolved", "reopened"] });
    expect(since(15)).toEqual({ corrected: ["resolution_edited"], reopened: ["reopened"] });
    expect(searchCompactBugs(db, { changed_since: at(5).toISOString(), bug_id: corrected }).bugs)
      .toMatchObject([{ changes: ["resolved", "resolution_edited"], last_changed_at: at(20).toISOString() }]);
  });

  it("names each kind of change and leaves untouched bugs out", () => {
    const judged = bug("judged"), noted = bug("noted"), worked = bug("worked"), closed = bug("closed", { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    const cycled = bug("cycled", { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" }), placed = bug("placed"), moved = bug("moved"); bug("untouched");
    clock(10);
    verifyBug(db, { ...ref(judged), expected_revision: 1, verdict: "confirmed", rationale: "r", counter_evidence: "c" }); appendBugNote(db, { ...ref(noted), text: "n" });
    setBugWork(db, { ...ref(worked), expected_revision: 1, assigned_to: "x" }); closeBug(db, { ...ref(closed), resolution: "fixed", commit_hash: "abc" });
    closeBug(db, { ...ref(cycled), resolution: "fixed" });
    const closedRevision = db.prepare("SELECT revision FROM bugs WHERE title='cycled'").pluck().get() as number;
    reopenBug(db, { ...ref(cycled), expected_revision: closedRevision, reason: "r" });
    appendBugLocations(db, { ...ref(placed), locations: [{ path: "a.ts", start_line: 2 }], expected_revision: 1 });
    moveBug(db, { ...ref(moved), target_ledger_id: ledger("two"), expected_revision: 1 }); bug("new");
    expect(since(5)).toEqual({ judged: ["verdict_set"], noted: ["note_added"], worked: ["work_updated"], closed: ["resolved"], cycled: ["resolved", "reopened"],
      placed: ["location_updated"], moved: ["moved"], new: ["filed"] });
    expect(since(0)).toMatchObject({ untouched: ["filed"], judged: ["filed", "verdict_set"], moved: ["filed", "moved"] });
    expect(since(11)).toEqual({});
  });

  it("is inclusive, reports the latest time, and combines with other filters, terms and paging", () => {
    const first = bug("alpha"), second = bug("beta"); clock(10); appendBugNote(db, { ...ref(first), text: "gamma" }); clock(20); appendBugNote(db, { ...ref(first), text: "late" });
    appendBugNote(db, { ...ref(second), text: "gamma" });
    expect(since(20)).toEqual({ alpha: ["note_added"], beta: ["note_added"] });
    for (const search of [searchBugs, searchCompactBugs]) {
      const found = search(db, { changed_since: at(5).toISOString(), queries: ["gamma", "alpha"] });
      expect(found.bugs[0]).toMatchObject({ last_changed_at: at(20).toISOString(), changes: ["note_added"], matched_queries: ["gamma", "alpha"] });
      const page = search(db, { changed_since: at(5).toISOString(), limit: 1 }); expect(page).toMatchObject({ total: 2, returned: 1 });
      expect(search(db, { changed_since: at(5).toISOString(), limit: 1, cursor: page.next_cursor! })).toMatchObject({ total: 2, returned: 1, next_cursor: null });
      expect(() => search(db, { changed_since: at(6).toISOString(), limit: 1, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
    expect(since(5, { file: join(work, "repo", "none.ts") })).toEqual({});
    expect(searchBugs(db, { query: "alpha" }).bugs[0]).not.toHaveProperty("changes");
  });
});
