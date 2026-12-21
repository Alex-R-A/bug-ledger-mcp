// Regressions for the 2026-12-09 whole-project audit (ledger L-4a2ad0ecce5ac25a).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addAttachmentFromFile, resolveAttachmentDirectory } from "../src/attachment-files.js";
import { captureDirtyState } from "../src/git.js";
import { resolveAndCapture } from "../src/locations.js";
import {
  addBug, addListItem, bugChangeCursor, createLedger, createList, findLedgers, getListTree, listBugChanges, listItems, listWorkHistory,
  type AddBugArgs,
} from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { createQueue, enqueueQueueItem } from "../src/queues.js";
import { appendProjectNote, createProject, listProjectNotes } from "../src/projects.js";
import { MAX_JSON_DEPTH, canonicalTags } from "../src/util.js";

let db: Db, work: string, repo: string, dbPath: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-audit-1209-")); repo = join(work, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "app.ts"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  dbPath = join(work, "ledger.db"); db = openDb(dbPath);
});
afterEach(() => { if (db.open) db.close(); rmSync(work, { recursive: true, force: true }); });

const ledger = (name: string, repo_path = repo) => createLedger(db, { project_key: "fixture", repo_path, name }).ledger_id as string;
function bug(ledger_id: string, changes: Partial<AddBugArgs> = {}) {
  return addBug(db, {
    ledger_id, title: "boundary failure", location: { path: "src/app.ts", start_line: 2, end_line: 3 },
    code_path: "read then update", invariant: "value remains valid", failure: "invalid value accepted",
    evidence: "traced", reproduction: { steps: ["call"], observed: "bad", expected: "good" },
    smallest_safe_fix: "validate", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", verdict: "confirmed", verdict_rationale: "reproduced", counter_evidence: "checked", ...changes,
  });
}
const nested = (depth: number): unknown => { let value: unknown = 1; for (let i = 0; i < depth; i++) value = [value]; return value; };

describe("audit 2026-12-09 regressions", () => {
  it("001: a default list_project_notes page returns a maximum-length note", () => {
    const { project_id } = createProject(db, { project_key: "k", name: "n", actor_id: "a" });
    // Quotes double under JSON escaping, so this note serializes far past 40000.
    appendProjectNote(db, { project_id, text: "\"".repeat(40000), actor_id: "a" });
    appendProjectNote(db, { project_id, text: "second", actor_id: "a" });
    // Notes in one millisecond tie-break by ID, so either note can come first;
    // the oversized one must be the first record of some default page.
    const page = listProjectNotes(db, { project_id });
    expect(page.notes).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
    const rest = listProjectNotes(db, { project_id, cursor: page.next_cursor! });
    expect([...page.notes, ...rest.notes].map(note => note.text.length).sort((a, b) => a - b)).toEqual([6, 40000]);
    // An explicit budget keeps its strict contract.
    const only = createProject(db, { project_key: "k2", name: "n2", actor_id: "a" }).project_id;
    appendProjectNote(db, { project_id: only, text: "\"".repeat(40000), actor_id: "a" });
    expect(() => listProjectNotes(db, { project_id: only, max_chars: 40000 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("002: a clean repository whose tracked listing exceeds 1 MiB records dirty=false", () => {
    const big = join(work, "big"); mkdirSync(join(big, "d"), { recursive: true });
    const git = (args: string[]) => execFileSync("git", args, { cwd: big, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    git(["init", "-q"]); git(["config", "user.email", "probe@example.invalid"]); git(["config", "user.name", "probe"]);
    for (let i = 0; i < 12000; i++) writeFileSync(join(big, "d", `${String(i).padStart(6, "0")}${"_".repeat(90)}.txt`), "");
    git(["add", "-A"]); git(["commit", "-qm", "fixture"]);
    expect(git(["ls-files", "-v", "-z"]).length).toBeGreaterThan(1024 * 1024);
    expect(captureDirtyState(big)).toBe(false);
  }, 60_000);

  it("003: a snippet starting with a newline anchors on the quoted line", () => {
    writeFileSync(join(repo, "src", "b.txt"), "one\ntwo\nthree\n");
    expect(resolveAndCapture(repo, { path: "src/b.txt", snippet: "\ntwo" })).toMatchObject({ start_line: 2, end_line: 2, excerpt: "two" });
    writeFileSync(join(repo, "src", "c.txt"), "a\r\nb\r\nc\r\n");
    expect(resolveAndCapture(repo, { path: "src/c.txt", snippet: "\r\nb" })).toMatchObject({ start_line: 2, end_line: 2 });
    // A snippet of only a newline still anchors on the line it terminates.
    writeFileSync(join(repo, "src", "d.txt"), "solo\n");
    expect(resolveAndCapture(repo, { path: "src/d.txt", snippet: "\n" })).toMatchObject({ start_line: 1, end_line: 1 });
  });

  it("004: NFC and NFD spellings of a tag are one tag on write and on filter", () => {
    const nfc = "café", nfd = "café";
    expect(canonicalTags([nfc, nfd])).toEqual([nfc]);
    const id = ledger("tags");
    // Legacy rows can hold NFD bytes; the SQL filter must still match an NFC query.
    bug(id);
    db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=?").run(JSON.stringify([nfd]), id);
    const row = db.prepare("SELECT COUNT(*) AS c FROM bugs, json_each(bugs.tags) t WHERE bugs.ledger_id=? AND ledger_normalize_tag(t.value)=?").get(id, nfc) as { c: number };
    expect(row.c).toBe(1);
  });

  it.each([false, true])("keeps capture protection until the last handle closes (first opened closes first %s)", first => {
    db.close();
    dbPath = join(repo, "shared.db");
    const one = openDb(dbPath), two = openDb(dbPath);
    const closing = first ? one : two;
    db = first ? two : one;
    closing.close(); closing.close();
    const version = db.pragma("user_version", { simple: true });
    db.pragma("user_version = 999");
    try { expect(() => openDb(dbPath, { initialize: false })).toThrow(); }
    finally { db.pragma(`user_version = ${version}`); }
    const id = ledger("shared");
    expect(() => bug(id, { location: { path: "shared.db", start_line: 1 } }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_IS_LEDGER_DATABASE" }));
    expect(bug(id).bug_id).toBeTruthy();
  });

  it("007: refuses a location on the open database file and its sidecars", () => {
    db.close();
    dbPath = join(repo, "ledger.db"); db = openDb(dbPath);
    const id = ledger("in-repo");
    for (const path of ["ledger.db", "ledger.db-wal"]) {
      expect(() => bug(id, { location: { path, start_line: 1, end_line: 1 } }))
        .toThrowError(expect.objectContaining({ code: "LOCATION_IS_LEDGER_DATABASE" }));
    }
    // An ordinary file in the same repository is unaffected.
    expect(bug(id).bug_id).toBeTruthy();
  });

  it("007: refuses an attachment upload of the open database file", () => {
    const id = ledger("attachment"), directory = resolveAttachmentDirectory(work);
    const upload = (path: string, sha: string) => addAttachmentFromFile(db, directory, {
      ledger_id: id, actor_id: "a", name: path, path, expected_sha256: sha, request_id: `upload:${path}`,
    });
    for (const path of ["ledger.db", "ledger.db-wal"]) {
      expect(() => upload(path, "0".repeat(64))).toThrowError(expect.objectContaining({ code: "ATTACHMENT_IS_LEDGER_DATABASE", field: "path" }));
    }
    writeFileSync(join(work, "evidence.txt"), "ok");
    expect(upload("evidence.txt", createHash("sha256").update("ok").digest("hex")).byte_length).toBe(2);
  });

  it("004: project keys keep the stored spelling that earlier versions wrote", () => {
    const nfd = "cafe\u0301";
    // 0.3.0 stored project keys without Unicode composition.
    expect(createLedger(db, { project_key: nfd, repo_path: repo, name: "first" })).toBeTruthy();
    createLedger(db, { project_key: nfd, repo_path: repo, name: "second" });
    expect(db.prepare("SELECT DISTINCT project_key FROM ledgers").pluck().all()).toEqual([nfd]);
    expect(findLedgers(db, { project_key: nfd })).toMatchObject({ total: 2 });
  });

  it("008: a bug filed as refuted produces a refuted triage event", () => {
    const id = ledger("born-refuted");
    const cursor = bugChangeCursor(db, [id]);
    const filed = bug(id, { verdict: "refuted" });
    const feed = listBugChanges(db, { ledger_ids: [id], cursor });
    expect(feed.changes.map(change => change.event_type)).toEqual(["filed"]);
    expect(feed.triage_changes).toEqual([expect.objectContaining({ event_type: "refuted", ledger_id: id, current_bug_id: filed.bug_id })]);
    // Other initial verdicts add no triage entry.
    const next = listBugChanges(db, { ledger_ids: [id], cursor: feed.next_cursor });
    bug(id); bug(id, { verdict: undefined, verdict_rationale: undefined, counter_evidence: undefined });
    expect(listBugChanges(db, { ledger_ids: [id], cursor: next.next_cursor }).triage_changes).toEqual([]);
  });

  it("009: move_bug is reported to monitors of both the source and the destination ledger", () => {
    const source = ledger("source"), target = ledger("target"), unrelated = ledger("unrelated");
    const moved = bug(source);
    const cursors = Object.fromEntries([source, target, unrelated].map(id => [id, bugChangeCursor(db, [id])]));
    const result = moveBug(db, { ledger_id: source, bug_id: moved.bug_id as string, target_ledger_id: target, expected_revision: 1, actor_id: "mover" });
    for (const id of [source, target]) {
      expect(listBugChanges(db, { ledger_ids: [id], cursor: cursors[id] }).triage_changes).toEqual([expect.objectContaining({
        event_type: "moved", ledger_id: target, from_ledger_id: source, current_ledger_id: target, current_bug_id: result.bug_id,
      })]);
    }
    expect(listBugChanges(db, { ledger_ids: [unrelated], cursor: cursors[unrelated] }).triage_changes).toEqual([]);
  });

  it("010: task and queue data nested past the limit is rejected and data at the limit reads back", () => {
    const id = ledger("deep");
    const { list_id } = createList(db, { ledger_id: id, name: "work", actor_id: "a" });
    expect(() => addListItem(db, { list_id, content: "too deep", data: nested(MAX_JSON_DEPTH + 1), actor_id: "a" }))
      .toThrowError(expect.objectContaining({ code: "JSON_TOO_DEEP" }));
    const queue = createQueue(db, { ledger_id: id, name: "q", mode: "fifo", actor_id: "a" }).queue.queue_id;
    expect(() => enqueueQueueItem(db, { queue_id: queue, request_id: "deep-1", content: "too deep", data: nested(MAX_JSON_DEPTH + 1), actor_id: "a" }))
      .toThrowError(expect.objectContaining({ code: "JSON_TOO_DEEP" }));
    addListItem(db, { list_id, content: "at limit", data: nested(MAX_JSON_DEPTH), actor_id: "a" });
    expect(listItems(db, { list_id, include_data: true }).items).toHaveLength(1);
    expect(getListTree(db, { ledger_id: id, include_data: true })).toBeTruthy();
    expect(listWorkHistory(db, { ledger_id: id })).toBeTruthy();
    // A cyclic value is rejected rather than walked forever.
    const cyclic: Record<string, unknown> = {}; cyclic.a = cyclic; cyclic.b = cyclic;
    expect(() => addListItem(db, { list_id, content: "cyclic", data: cyclic, actor_id: "a" })).toThrowError();
  });
});
