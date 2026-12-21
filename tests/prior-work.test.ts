import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, addListItem, appendBugNote, appendTaskNote, closeBug, closeLedger, createLedger, createList,
  getListItem, readAttachment, readListItemField, removeListItem, reopenListItems, setListItemsDone } from "../src/ops.js";
import { addRelatedLink, editTask, moveBug, moveTask, type RecordEndpoint } from "../src/extended-ops.js";
import { addBugReference } from "../src/bug-references.js";
import { readBugNote } from "../src/bug-fields.js";
import { markDuplicate } from "../src/workflow.js";
import { searchPriorWork, type PriorWorkArgs } from "../src/prior-work.js";
import { compileQuestions } from "../src/prior-evidence.js";

let root: string, database: string, db: Db, writer: Db, a: string, b: string, active: string, archive: string;
const actor_id = "fixture";
const ref = (ledger_id: string, bug_id: string) => ({ ledger_id, bug_id });
const bug = (ledger_id: string, record_id: string): RecordEndpoint => ({ ledger_id, kind: "bug", record_id });
const item = (record_id: string): RecordEndpoint => ({ ledger_id: a, kind: "item", record_id });
function finding(ledger_id: string, title: string) {
  return addBug(db, { ledger_id, title, location: { path: "lib.ts", start_line: 1 }, code_path: "function",
    invariant: "consistent", failure: "incorrect", reproduction: { steps: ["reproduce"], expected: "valid", observed: "incorrect" },
    evidence: "trace", smallest_safe_fix: "change", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id, model: "fixture", verdict: "confirmed", verdict_rationale: "tested", counter_evidence: "exception" }).bug_id;
}
function task(content: string, data?: unknown, list_id = active) {
  return addListItem(db, { list_id, content, data, actor_id }).item_id;
}
function done(id: string, resolution: unknown) { setListItemsDone(db, { item_ids: [id], resolution, actor_id }); }
function run(args: PriorWorkArgs) { return searchPriorWork(db, { ledger_ids: [a], ...args }); }
function full(page: ReturnType<typeof run>, index = 0) {
  const hit = page.results[index];
  if (!hit || !("excerpts" in hit)) throw new Error("Expected full result");
  return hit;
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ledger-prior-")));
  database = join(root, "test.db"); db = openDb(database); writer = openDb(database);
  writeFileSync(join(root, "lib.ts"), "export const test = 1;\n");
  a = createLedger(db, { name: "active", project_key: "one", repo_path: root }).ledger_id;
  b = createLedger(db, { name: "archive", project_key: "two", repo_path: root }).ledger_id;
  active = createList(db, { ledger_id: a, name: "work", actor_id }).list_id;
  archive = createList(db, { ledger_id: b, name: "work", actor_id }).list_id;
});
afterEach(() => { writer.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

describe("planning across audits", () => {
  it("separates a link from a text hit even with the same local bug number, and keeps a deferral beside the proposal", () => {
    const source = finding(a, "Submit timed out"), other = finding(b, "Unrelated policy");
    const n = appendBugNote(db, { ...ref(a, source), text: "Retry only with the original receipt.", actor_id });
    closeBug(db, { ...ref(a, source), resolution: "fixed", actor_id });
    closeBug(db, { ...ref(b, other), resolution: "fixed", actor_id });
    const seed = finding(a, "Save retry study");
    const proposal = task("Save, then retry.");
    done(proposal, { decision: "Defer until a receipt can be verified." });
    const study = task("Transport study", undefined, archive);
    done(study, "Replay in the lab. Never replay automatically.");
    const data = task("Receipt handling", { preserve: "Retry must reuse the original request ID." });
    closeLedger(db, { ledger_id: b });
    addBugReference(db, { source: ref(a, seed), target: ref(b, other), actor_id });
    const questions = [{ alternatives: ["save", "submit"] }, { alternatives: ["retry", "replay"] }];
    const args = { seed: bug(a, seed), questions };
    const before = db.serialize();
    expect(source).toEqual(other);
    expect(searchPriorWork(db, args)).toMatchObject({ total: 2, ledger_ids: [a], seed_links: [
      { relation: "outgoing", target: { ledger_id: b, state: "outside_scope" } }] });
    const both = { ...args, ledger_ids: [a, b] };
    const page = run(both);
    expect(page).toMatchObject({ total: 4, closed_ledger_ids: [b], text_hits: 3, additional: 1,
      questions: [{ total: 2 }, { total: 3 }], terms: [{ term: "save", total: 1 }, { term: "submit", total: 1 },
        { term: "retry", total: 2 }, { term: "replay", total: 1 }] });
    expect(page.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ record_id: proposal, resolution: expect.objectContaining({ excerpt: expect.stringContaining("Defer") }) }),
      expect.objectContaining({ record_id: study, resolution: expect.objectContaining({ excerpt: expect.stringContaining("Never replay") }) }),
      expect.objectContaining({ ledger_id: a, record_id: source, status: "fixed", actionable: false, proximity: "scattered",
        excerpts: expect.arrayContaining([expect.objectContaining({ note_id: n.note_id })]) }),
      expect.objectContaining({ ledger_id: b, record_id: other, reasons: ["seed_link"] }),
    ]));
    // Without a seed, the matching starting ticket returns and the link-only destination drops out.
    const draft = run({ ledger_ids: [a, b], questions, draft: "lost acknowledgement" });
    expect(draft).toMatchObject({ total: 4, text_hits: 4, additional: 0 });
    expect(draft.results.map(h => h.record_id)).toContain(seed);
    expect(draft.results.some(h => h.ledger_id === b && h.record_id === other)).toBe(false);
    const wider = run({ ...both, data_mode: "values" });
    expect(wider).toMatchObject({ total: 5, data_only: 1, data_hits: 1, questions: [{ total: 2 }, { total: 4 }] });
    expect(wider.results.find(h => h.record_id === data)).toMatchObject({ excerpts: [{ field_path: ["data", "preserve"] }] });
    expect(db.serialize()).toEqual(before);
    reopenListItems(db, { item_ids: [proposal], actor_id });
    expect(run(both).results.find(h => h.record_id === proposal)).toMatchObject({ status: "pending", resolution: null });
  });

  it("exposes a correcting note, unseen alternatives and both kinds of newly matched data", () => {
    const proposal = task("Close editor and commit hold"); done(proposal, "Deferred");
    const study = task("Refresh study", { preserve: "Do not commit on dismiss" });
    done(study, { comparison: "Reservation stayed after dismiss" });
    const id = finding(a, "Editor loses hold");
    const old = appendBugNote(db, { ...ref(a, id), actor_id, text: "Close saves" });
    const latest = appendBugNote(db, { ...ref(a, id), actor_id, text: "Only explicit Save commits" });
    closeBug(db, { ...ref(a, id), actor_id, resolution: "fixed" });
    const noise = finding(a, "Hold colors");
    appendBugNote(db, { ...ref(a, noise), actor_id, text: "Form labels" });
    task("Release on leaving the pane");
    const dataOnly = task("Modal defaults", { current_evidence: ["Dismiss cleared the reservation"] });
    const questions = [["hold", "reservation"], ["editor", "form"], ["close", "dismiss"]].map(alternatives => ({ alternatives }));
    const first = run({ questions, limit: 2, max_bytes: 4096 });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(4096);
    expect(first.results.map(h => h.record_id)).toEqual([proposal, id]);
    expect(first).toMatchObject({ total: 4, returned: 2, together: 3, scattered: 1,
      terms: [{ total: 3 }, { total: 1, visible: 0 }, { total: 2 }, { total: 1 }, { total: 2 }, { total: 1, visible: 0 }] });
    const report = full(first, 1);
    expect(report).toMatchObject({ notes: { total: 2, omitted: 0, match_id: old.note_id, latest_id: latest.note_id, newer_than_match: 1 } });
    expect(report.excerpts.map(e => e.note_id).filter(Boolean)).toEqual([old.note_id, latest.note_id]);
    const note = report.excerpts.find(e => e.note_id === latest.note_id)!;
    expect(readBugNote(db, { note_id: latest.note_id, expected_hash: note.expected_hash }).value).toBe("Only explicit Save commits");
    const second = run({ questions, cursor: first.next_cursor!, max_bytes: 8192 });
    expect(second.results.map(h => h.record_id)).toEqual([study, noise]);
    expect(second.next_cursor).toBeNull();
    const wider = run({ questions, data_mode: "values", limit: 2 });
    expect(wider).toMatchObject({ total: 5, data_hits: 2, data_only: 1, questions: [{ total: 5 }, { total: 3 }, { total: 4 }] });
    expect(new Set(wider.results.map(h => h.record_id))).toEqual(new Set([study, dataOnly]));
    expect(wider.results.find(h => h.record_id === dataOnly)).toMatchObject({ excerpts: [{ field_path: ["data","current_evidence","0"] }] });
    expect(run({ questions: ["pane"] }).total).toBe(1);
  });

  it("distinguishes current links, textual references, removed targets, attachments and bare bug IDs", () => {
    const id = finding(a, "Primary"), outside = finding(b, "Secret outside prose");
    const attachment = addAttachment(db, { ledger_id: a, name: "proof", content: "PRIVATE_BODY", actor_id });
    const old = task("prior choice"), removed = task("obsolete");
    const from = task("See " + old + " and " + attachment.attachment_id + " or B-001");
    const incoming = task("Earlier " + from);
    addRelatedLink(db, { left: item(from), right: item(removed), actor_id });
    addRelatedLink(db, { left: item(from), right: bug(b, outside), actor_id });
    removeListItem(db, { item_id: removed, actor_id });
    const page = searchPriorWork(db, { seed: item(from) });
    expect(page.seed_links?.map(l => l.target.state).sort()).toEqual(["outside_scope", "unavailable"]);
    expect(page.seed_citations).toEqual(expect.arrayContaining([expect.objectContaining({ id, ambiguous: true }),
      expect.objectContaining({ id: attachment.attachment_id, name: "proof" })]));
    expect(new Set(page.results.map(h => h.record_id))).toEqual(new Set([old, incoming]));
    expect(JSON.stringify(page)).not.toContain("Secret outside prose");
    expect(run({ questions: ["PRIVATE_BODY"], data_mode: "values" }).total).toBe(0);
    expect(run({ draft: a + "/" + id }).results.some(h => h.record_id === id)).toBe(true);
    const study = task("Check validate-seed.mjs:21.");
    task("Skip not-validate-seed.mjs and validate-seed.mjs.bak");
    expect(run({ paths: ["validate-seed.mjs"] }).results.map(h => h.record_id)).toEqual([study]);
    rmSync(join(root, "lib.ts"));
    expect(run({ paths: [join(root, "lib.ts")] }).results.map(h => h.record_id)).toEqual([id]);
  });

  it("keeps a duplicate's own evidence and detects a moved public address", () => {
    const id = finding(a, "Unique observation"), other = finding(b, "Canonical");
    markDuplicate(db, { ...ref(a, id), canonical_bug_ref: ref(b, other), expected_revision: 1, expected_target_revision: 1, actor_id });
    expect(full(run({ questions: ["observation"] }))).toMatchObject({ actionable: false, duplicate_of: { ledger_id: b, record_id: other, state: "outside_scope" } });
    const moved = finding(a, "Transfer");
    moveBug(db, { ...ref(a, moved), target_ledger_id: b, actor_id, expected_revision: 1 });
    expect(() => run({ seed: bug(a, moved) })).toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
  });
});

describe("evidence, coverage and continuations", () => {
  it("rejects a stale continuation and reports the current owner after a task leaves its original audit", () => {
    const source = task("receipt verification"), destination = task("unrelated", undefined, archive);
    task("receipt");
    const args = { questions: ["receipt", "verification"], ledger_ids: [a, b], limit: 1 };
    const page = run(args);
    expect(page.results[0]).toMatchObject({ record_id: source, ledger_id: a, list_id: active });
    moveTask(writer, { item_id: source, source_list_id: active, target_list_id: archive, actor_id,
      expected_source_revision: getListItem(writer, { item_id: source }).list_revision,
      expected_target_revision: getListItem(writer, { item_id: destination }).list_revision });
    expect(() => run({ ...args, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(() => run({ seed: item(source) })).toThrowError(expect.objectContaining({ code: "ITEM_WRONG_LEDGER" }));
    expect(run(args).results[0]).toMatchObject({ record_id: source, ledger_id: b, list_id: archive });
    expect(run({ questions: ["verification"] }).total).toBe(0);
  });

  it("distinguishes excluded malformed data from an incomplete search of requested fields", () => {
    const id = task("generic");
    db.prepare("UPDATE list_items SET data_json=? WHERE id=?").run("{invalid", id);
    expect(run({ questions: ["hidden"] })).toMatchObject({ total: 0, excluded: expect.arrayContaining(["task_data_values"]) });
    expect(() => run({ questions: ["hidden"], data_mode: "values" })).toThrowError(expect.objectContaining({ code: "INVALID_JSON", field: "data" }));
  });

  it("checks the keys actually shown and leaves unrelated unsearched payloads alone", () => {
    const first = task("release gate", { preserve: "thing" });
    const second = task("release");
    const opts = { questions: ["release","gate"], limit: 1 };
    const page = run(opts);
    expect(page).toMatchObject({ data_hint: expect.stringContaining("data_mode=values"),
      results: [{ record_id: first, data_keys: { keys: ["preserve"] } }] });
    const edit = (id: string, data: unknown) => editTask(writer, { item_id: id, list_id: active, actor_id, data,
      expected_list_revision: getListItem(writer, { item_id: id }).list_revision });
    edit(second, { before: "later" });
    expect(run({ ...opts, cursor: page.next_cursor! }).results[0].record_id).toBe(second);
    edit(first, { requirements: "different" });
    expect(() => run({ ...opts, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("separates references from incoming citations, handles archive scope and limits the traversal to one step", () => {
    const base = finding(a, "source"), other = finding(b, "target"), third = finding(a, "two steps");
    addBugReference(db, { source: ref(a, base), target: ref(b, other), actor_id });
    addBugReference(db, { source: ref(a, third), target: ref(a, base), actor_id });
    const p = run({ seed: bug(b, other) });
    expect(p.seed_links).toMatchObject([{ relation: "incoming", target: { ledger_id: a, record_id: base } }]);
    expect(p.results.map(h => h.record_id)).toEqual([base]);
    const id = task("Review " + b + "/" + other), ambiguous = task("Review " + other);
    const r = run({ ledger_ids: [a,b], references: [bug(b, other)] });
    expect(r.results.map(h => h.record_id)).toEqual([other, id]);
    expect(r.results.map(h => h.record_id)).not.toContain(ambiguous);
    const combined = run({ questions: ["two steps"], seed: bug(b, other) });
    expect(combined.results.map(h => h.record_id)).toEqual([base, id, third]);
    expect(combined.results.map(h => "reasons" in h && h.reasons)).toEqual([["seed_link"], ["mentions_input"], ["text"]]);
    expect(() => run({ references: [bug(b, other)] })).toThrowError(expect.objectContaining({ field: "references" }));
  });

  it("returns a long resolution's actual decision, preserving labels and a direct reader", () => {
    const id = task("waiting queue");
    done(id, { comparison: "other ".repeat(80), decision: "Provisional", evidence: "A-0000000000000001" });
    const record = full(run({ questions: ["waiting queue"] }));
    expect(record).toMatchObject({ incomplete: true, resolution: { excerpt: "Provisional", truncated: true,
      keys: ["comparison","decision","evidence"], field_path: ["resolution","decision"] },
      citations: [{ id: "A-0000000000000001", field_path: ["resolution","evidence"] }] });
    if (!("resolution" in record) || !record.resolution) throw Error("missing decision");
    expect(readListItemField(db, { item_id: id, field_path: record.resolution.field_path,
      expected_hash: record.resolution.expected_hash }).value).toEqual("Provisional");
  });

  it("searches full task notes on closed work, with verified excerpts and a task-only opt-out", () => {
    const item_id = task("Recheck"), owner = { ledger_id: a, actor_id, item_id };
    done(item_id, "Accepted");
    const content = "a".repeat(5000) + " \"long receipt\"";
    const saved = addAttachment(db, { ...owner, metadata: { role: "note" }, name: "memo", content });
    addAttachment(db, { ...owner, metadata: { role: "trace" }, name: "trace", content: "unrelated payload" });
    const bug_id = finding(a, "Report");
    appendBugNote(db, { ledger_id: a, bug_id, actor_id, text: "long receipt" });
    closeBug(db, { ledger_id: a, bug_id, actor_id, resolution: "fixed" });
    closeLedger(db, { ledger_id: a });
    const args = { questions: ["long receipt"], max_bytes: 8000 };
    const page = run(args);
    expect(page).toMatchObject({ total: 2, returned: 2, closed_ledger_ids: [a] });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(args.max_bytes);
    const hit = full(page, page.results.findIndex(r => r.record_id === item_id));
    expect(hit).toMatchObject({ status: "done", notes: { match_id: saved.attachment_id, total: 1 },
      excerpts: [{ reader: "read_attachment", note_id: saved.attachment_id, expected_hash: saved.hash,
        actor: actor_id, truncated: true, excerpt: expect.stringContaining("long receipt") }] });
    const excerpt = hit.excerpts[0];
    expect(readAttachment(db, { attachment_id: excerpt.note_id!, expected_hash: excerpt.expected_hash, offset: excerpt.offset }).value)
      .toBe(excerpt.excerpt);
    expect(run({ questions: ["unrelated payload"] }).total).toBe(0);
    expect(run({ ...args, search_task_notes: false })).toMatchObject({ total: 1, results: [{ record_id: bug_id }] });
    writer.prepare("UPDATE attachments SET content='corrupt' WHERE id=?").run(saved.attachment_id);
    expect(() => run(args)).toThrowError(expect.objectContaining({ code: "ATTACHMENT_INTEGRITY_ERROR" }));
    expect(run({ ...args, search_task_notes: false }).total).toBe(1);
  });

  it("binds prior-work cursors to note scope and detects new notes without a task revision", () => {
    const item_id = task("needle one");
    task("needle two");
    const args = { questions: ["needle"], limit: 1 };
    const cursor = run(args).next_cursor!;
    const skip = { ...args, search_task_notes: false };
    const other = run(skip).next_cursor!;
    expect(cursor).toBeTruthy();
    expect(() => run({ ...skip, cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    appendTaskNote(writer, { ledger_id: a, item_id, actor_id, text: "Decision withdrawn", request_id: "change" });
    expect(() => run({ ...args, cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(run({ ...skip, cursor: other }).next_cursor).toBeNull();
  });

  it("preserves a matching note behind newer unrelated entries and flags the gap", () => {
    const id = finding(a, "Archived plan");
    const note = (text: string) => appendBugNote(db, { ...ref(a,id), actor_id, text }).note_id;
    const first = note("prior ruling"), middle = note("decision withdrawn"), last = note("housekeeping");
    db.prepare("UPDATE bug_notes SET created_at='2026-01-01T00:00:00.000Z'").run();
    const r = full(run({ questions: ["ruling"] }));
    expect(r).toMatchObject({ incomplete: true, notes: { total: 3, omitted: 1, match_id: first, latest_id: last, newer_than_match: 2 } });
    expect(r.excerpts.map(e => e.note_id)).toEqual([first,last]);
    expect(full(run({ questions: ["withdrawn"] })).excerpts[0]).toMatchObject({ reader: "read_bug_note", note_id: middle });
  });

  it("points to omitted notes independently of their shared text path", () => {
    const id = finding(a, "Review");
    const notes = Array.from({ length: 3 }, (_, i) => appendBugNote(db, { ...ref(a, id), actor_id,
      text: "padding ".repeat(700) + "late marker " + i }).note_id);
    const hit = full(run({ questions: ["late marker"] }));
    expect(hit.omitted_matching_fields).toBe(2);
    expect(hit.other_matches).toHaveLength(2);
    const ids = new Set(hit.excerpts.filter(e => e.terms.length).map(e => e.note_id));
    for (const pointer of hit.other_matches!) {
      expect(pointer.reader).toBe("read_bug_note");
      expect(pointer.offset).toBeGreaterThan(4000);
      expect(readBugNote(db, { note_id: pointer.note_id!, offset: pointer.offset, expected_hash: pointer.expected_hash }).value)
        .toContain("late marker " + notes.indexOf(pointer.note_id!));
      ids.add(pointer.note_id);
    }
    expect(ids).toEqual(new Set(notes));
  });

  it("uses spare bytes for up to four field pointers without displacing results or changing the cursor", () => {
    const paths = Array.from({ length: 7 }, (_, n) => "key-" + n + "-\u00e9");
    for (let n = 0; n < 3; n++) task("summary", Object.fromEntries(paths.map(key => [key, "match " + key])));
    const args = { questions: ["match"], data_mode: "values" as const, limit: 2, max_bytes: 9999 };
    const wide = run(args);
    expect(wide.returned).toBe(2);
    expect(wide.next_cursor).toBeTruthy();
    const hit = full(wide);
    expect(hit.omitted_matching_fields).toBe(6);
    expect(hit.other_matches).toHaveLength(4);
    expect(new Set(hit.other_matches!.map(p => p.field_path[1])).size).toBe(4);
    for (const p of hit.other_matches!) {
      expect(p.reader).toBe("read_list_item_field");
      expect(p.field_path).not.toEqual(hit.excerpts[0].field_path);
      expect(readListItemField(db, { item_id: hit.record_id, field_path: p.field_path, offset: p.offset, expected_hash: p.expected_hash }).value)
        .toBe("match " + p.field_path[1]);
    }
    const plain = JSON.stringify(wide, (key, value) => key === "other_matches" ? undefined : value);
    const max_bytes = Buffer.byteLength(plain);
    const tight = run({ ...args, max_bytes });
    expect(tight).toEqual({ ...JSON.parse(plain), max_bytes });
    expect(Buffer.byteLength(JSON.stringify(tight))).toBe(max_bytes);
    expect(run({ ...args, cursor: tight.next_cursor! }).returned).toBe(1);
  });

  it("includes tag-only leads and untagged matches without matching JSON keys or joining leaves", () => {
    const tagged = addListItem(db, { list_id: active, actor_id, content: "alpha", tags: ["Save-review"] }).item_id;
    const plain = task("beta", { hidden: ["one", "two"] });
    const r = run({ questions: ["beta","one two","hidden"], tags: ["save review"], data_mode: "values" });
    expect(r).toMatchObject({ total: 2, text_hits: 1, additional: 1, terms: [{total:1},{total:0},{total:0}] });
    expect(r.results.map(h => h.record_id)).toEqual([plain, tagged]);
  });

  it("stales on a nonmatching note without a revision change, links and edits, ignoring unrelated list churn", () => {
    const id = finding(a, "Needle twice"), other = task("needle");
    const args = { questions: ["needle", "twice"], limit: 1 };
    const first = run(args); expect(full(first).record_id).toBe(id);
    const next = () => run({ ...args, cursor: first.next_cursor! });
    task("irrelevant");
    expect(next().results[0].record_id).toBe(other);
    expect(() => run({ ...args, questions: ["needle"], cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    appendBugNote(writer, { ...ref(a, id), actor_id, text: "Policy changed yesterday." });
    expect(full(run(args))).toMatchObject({ record_id: id, revision: 1 });
    expect(next).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const second = run(args);
    addRelatedLink(writer, { left: item(other), right: bug(a, id), actor_id });
    expect(() => run({ ...args, cursor: second.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const third = run(args);
    done(other, { decision: "twice needle" });
    expect(() => run({ ...args, cursor: third.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const fourth = run(args);
    removeListItem(writer, { item_id: other, actor_id });
    expect(() => run({ ...args, cursor: fourth.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("ranks single terms across text and data and keeps blank separators outside phrases", () => {
    const both = task("first cafe\u0301", { memo: "caf\u00e9" });
    const only = task("different", { memo: "cafe\u0301" });
    const plain = task("caf\u00e9");
    task("caf\u00e9s");
    const args = { questions: ["caf\u00e9"], whole_word: true, data_mode: "values" as const, limit: 2 };
    const page = run(args);
    expect(page).toMatchObject({ total: 3, data_hits: 2, data_only: 1, terms: [{ total: 3, visible: 2 }] });
    expect(new Set(page.results.map(r => r.record_id))).toEqual(new Set([only, both]));
    expect(full(run({ ...args, cursor: page.next_cursor! }))).toMatchObject({ record_id: plain, proximity: "single" });
    task("break\n\nnext");
    expect(run({ questions: ["break\n"] }).total).toBe(0);
    const one = task("break\nnext");
    expect(full(run({ questions: ["break\n"] })).record_id).toBe(one);
  });

  it("keeps original reader offsets across case expansion, composition and paragraph boundaries", () => {
    const match = "cafe\u0301 caf\u00e9";
    const text = "\u0130e\u0301\u{1f601}".repeat(900) + "\n\n" + "e\u0301 ".repeat(600) + match;
    const id = task(text);
    for (const query of ["caf\u00e9 cafe\u0301", match.normalize("NFC"), match.normalize("NFD")]) {
      const hit = full(run({ questions: [query], whole_word: true }));
      const excerpt = hit.excerpts[0];
      expect(excerpt.excerpt.endsWith(match)).toBe(true);
      expect(excerpt.offset).toBeGreaterThan(5000);
      expect(readListItemField(db, { item_id: id, field_path: excerpt.field_path, offset: excerpt.offset,
        expected_hash: excerpt.expected_hash }).value).toBe(excerpt.excerpt);
    }
    expect(run({ questions: ["\u0301"] }).total).toBe(1);
    expect(run({ questions: ["caf\u00e9s"] }).total).toBe(0);
  });

  it("bounds composed matches in stored units and counts equivalent alternatives once", () => {
    const prefix = "x".repeat(450) + " ";
    for (const [needle, stored] of [
      ["\u00e9".repeat(275), "e\u0301".repeat(275)],
      ["\u00e9", "e\u0301" + "\u0300".repeat(19000)],
      ["\uac01".repeat(100), "\u1100\u1161\u11a8".repeat(100)],
    ]) {
      const hit = compileQuestions([needle], false).scan(prefix + stored, new Set())!;
      expect(hit.offset).toBe(prefix.length);
      expect(hit.end - hit.offset).toBe(275);
    }
    const phrase = "q".repeat(274);
    const text = prefix + "\ud83c\udf15" + phrase + " back";
    const edge = compileQuestions([phrase], false).scan(text, new Set())!;
    expect(text.slice(edge.offset, edge.end)).toContain(phrase);
    expect(edge.end - edge.offset).toBeLessThanOrEqual(275);
    const same = compileQuestions(["\u00e9", "e\u0301"], false);
    expect(same.questions.map(q => q.terms)).toEqual([[0], [0]]);
    expect(same.scan("e\u0301", new Set())?.votes).toBe(1);
  });

  it("matches folded text, original offsets, shared alternatives and literal keys above bit 32", () => {
    const content = "\u0130" + "x".repeat(500) + " \ud83c\udf15 alpha beta";
    const id = task(content, { "": { "x.y": ["hidden value"] } });
    const questions = Array.from({ length: 48 }, (_, i) => "missing" + i).concat(["alpha", "beta"]);
    const first = run({ questions, whole_word: true });
    expect(full(first).matched_terms).toEqual([48, 49]);
    const e = full(first).excerpts[0];
    expect(e.excerpt).toBe(content.slice(e.offset));
    expect(readListItemField(db, { item_id: id, field_path: e.field_path, expected_hash: e.expected_hash, offset: e.offset }).value).toBe(e.excerpt);
    const nested = full(run({ questions: ["hidden"], data_mode: "values" })).excerpts[0];
    expect(nested.field_path).toEqual(["data", "", "x.y", "0"]);
    expect(readListItemField(db, { item_id: id, field_path: nested.field_path, expected_hash: nested.expected_hash }).value).toBe("hidden value");
    const q = compileQuestions([{ alternatives: ["alpha", "beta"] }, "ALPHA"], false);
    expect(q.votes([0])).toBe(1); expect(q.votes([0,1])).toBe(2);
    expect(run({ questions: ["lpha"], whole_word: true }).total).toBe(0);
    expect(() => run({ questions: [...questions, "more"] })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
  });

  it("uses the best bounded passage before record breadth, then distinct terms, independently of page size", () => {
    const best = task("red blue orange"), second = task("blue orange");
    task("red\n\norange"); task("red " + "x".repeat(300) + " orange"); task("blue red");
    const questions = [{ alternatives: ["red","blue"] }, "orange"];
    const pages = run({ questions });
    expect(pages.results.slice(0, 2).map(r => r.record_id)).toEqual([best, second]);
    task("unrelated");
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = run({ questions, limit: cursor ? 3 : 1, cursor, max_bytes: cursor ? 4096 : 16384 });
      ids.push(...page.results.map(h => h.record_id)); cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(ids).toEqual(pages.results.map(h => h.record_id));
  });

  it("bounds UTF-8 including the cursor, stubs and zero results, and rejects invalid selections", () => {
    task("large " + "\u4e00".repeat(3000)); task("large " + "x".repeat(3000));
    expect(() => searchPriorWork(db, { draft: "large" })).toThrowError(expect.objectContaining({ field: "ledger_ids" }));
    expect(() => run({ ledger_ids: [], questions: ["large"] })).toThrow();
    expect(() => run({ ledger_ids: ["missing-b", a, "missing-a", "missing-b"], questions: ["large"] }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND", extra: { missing_ledger_ids: ["missing-a", "missing-b"] } }));
    expect(() => run({ questions: ["large"], cursor: "bad" })).toThrow();
    expect(() => run({ questions: ["none"], max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    const exact = Buffer.byteLength(JSON.stringify(run({ questions: ["large"], max_bytes: 9999 })));
    expect(run({ questions: ["large"], max_bytes: exact })).toMatchObject({ returned: 2, next_cursor: null });
    expect(run({ questions: ["large"], max_bytes: exact - 1 }).returned).toBe(1);
    const args = { questions: ["large"], limit: 1, max_bytes: 1300 };
    const page = run(args);
    expect(page.results[0]).toMatchObject({ truncated: true, incomplete: true });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(args.max_bytes);
    expect(page.terms[0].visible).toBe(0);
    expect(page.next_cursor).toBeTruthy();
    expect(run({ ...args, cursor: page.next_cursor!, max_bytes: 4096 }).next_cursor).toBeNull();
  });
});

it("serves the compiled read-only contract through MCP with notes and a resolution-only hit", async () => {
  const id = task("Study"); done(id, { decision: "marker clearance" });
  const report = finding(a, "prior report");
  appendBugNote(db, { ...ref(a, report), text: "marker clearance", actor_id });
  const client = new Client({ name: "prior-work", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")],
      env: { HOME: root, LEDGER_DB: database, NODE_OPTIONS: process.env.NODE_OPTIONS!,
        VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME! }, stderr: "pipe" }));
    const listing = await client.listTools();
    expect(listing.tools.find(t => t.name === "search_prior_work")).toMatchObject({
      annotations: { readOnlyHint: true }, outputSchema: { type: "object", additionalProperties: false },
    });
    const args = { ledger_ids: [a], questions: [{ label: "choice", alternatives: ["marker clearance"] }], max_bytes: 4096 };
    const before = db.serialize();
    const call = await client.callTool({ name: "search_prior_work", arguments: args });
    expect(call.isError, JSON.stringify(call.content)).not.toBe(true);
    expect(call.structuredContent).toMatchObject({ total: 2, returned: 2, next_cursor: null });
    expect(call.content).toEqual([{ type: "text", text: JSON.stringify(call.structuredContent) }]);
    expect(Buffer.byteLength(JSON.stringify(call.structuredContent))).toBeLessThanOrEqual(4096);
    expect(db.serialize()).toEqual(before);
  } finally { await client.close(); }
});
