import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, closeLedger, createLedger, searchBugs } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { setBugWork, verifyBug } from "../src/workflow.js";
import { resolveAndCapture, type LocationAnchorInput } from "../src/locations.js";
import { APPEND_LOCATION_LIMIT, BUG_LOCATION_LIMIT, appendBugLocations } from "../src/bug-locations.js";
import { LedgerError } from "../src/util.js";

let work: string, project: string, db: Db, other: Db, ledgerId: string, bugId: string;
let primary: string, taskSource: string, otherSource: string;
const lines = Array.from({ length: 80 }, (_, index) => `source line ${index + 1}`);

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-append-locations-")));
  project = join(work, "project"); mkdirSync(join(project, "src"), { recursive: true });
  primary = join(project, "src/primary.ts"); taskSource = join(project, "src/Task.ts"); otherSource = join(project, "src/other.ts");
  writeFileSync(primary, lines.join("\n") + "\n");
  writeFileSync(taskSource, "task first\ntask second\ntask third\n");
  writeFileSync(otherSource, "other first\nother second\n");
  const database = join(work, "ledger.db"); db = openDb(database); other = openDb(database);
  ledgerId = createLedger(db, { project_key: "append-locations", repo_path: project, name: "audit", bug_prefix: "APPEND" }).ledger_id;
  bugId = addBug(db, {
    ledger_id: ledgerId, title: "Recorded failure", location: { path: "src/primary.ts", start_line: 1, end_line: 60 },
    code_path: "Read source.", invariant: "Source behavior is correct.", failure: "The behavior is incorrect.",
    reproduction: { steps: ["Read source."], observed: "Incorrect behavior.", expected: "Correct behavior." },
    evidence: "Original evidence.", smallest_safe_fix: "Correct the behavior.", severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: "original finder", model: "synthetic/append-test/1",
  }).bug_id;
});

afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (other?.open) other.close(); if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function append(locations: LocationAnchorInput[], expected_revision = 1) {
  return appendBugLocations(db, { ledger_id: ledgerId, bug_id: bugId, locations, expected_revision, actor_id: "additional finder" });
}
function storedLocations() {
  return db.prepare("SELECT rowid,* FROM bug_locations ORDER BY ledger_id,bug_seq,idx").all() as Record<string, unknown>[];
}

it.each(["changed", "unchanged", "metadata"])("retains both original snapshots during %s promotion", mode => {
  const location = { path: "src/Task.ts", start_line: 1, ...(mode === "metadata" && { metadata_only: true as const }) };
  append([location]);
  const [original, additional] = db.prepare("SELECT idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only FROM bug_locations ORDER BY idx")
    .all() as Record<string, unknown>[];
  if (mode === "changed") writeFileSync(taskSource, "new task\n");
  appendBugLocations(db, { ledger_id: ledgerId, bug_id: bugId, locations: [location], expected_revision: 2, actor_id: "editor", replace_primary: true });
  const archived = JSON.parse(db.prepare("SELECT old_value FROM edit_log WHERE field='primary_location'").pluck().get() as string);
  expect(archived).toMatchObject({ excerpt: original.excerpt, file_hash: original.file_hash, displaced_additional: [additional] });
  expect(storedLocations()).toHaveLength(1);
  if (mode === "changed") expect(storedLocations()[0].excerpt).toBe("new task");
});
function snapshot() {
  return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "bug_events"]
    .map(table => ({ table, rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all() }));
}
function rejectsWithoutWriting(operation: () => unknown, code: string) {
  const before = snapshot(); expect(operation).toThrowError(expect.objectContaining({ code })); expect(snapshot()).toEqual(before);
}
function onCapture(callback: () => void) {
  const original = fs.readSync; let fired = false;
  vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
    if (!fired && args[4] === 0) { fired = true; callback(); }
    return Reflect.apply(original, fs, args);
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  return () => expect(fired).toBe(true);
}

describe("append-only bug source locations", () => {
  it("does not append an existing range stored as an absolute path", () => {
    db.prepare("UPDATE bug_locations SET path=? WHERE ledger_id=? AND bug_seq=1 AND idx=0").run(primary, ledgerId);
    const before = snapshot();
    expect(append([{ path: primary, start_line: 1, end_line: 60 }]))
      .toMatchObject({ revision: 1, added_count: 0, duplicate_count: 1, total_locations: 1 });
    expect(snapshot()).toEqual(before);
  });
  it("adds searchable locations while preserving old rows, primary excerpt, hashes and attribution", () => {
    const newSource = join(project, "feature/Task.ts"); mkdirSync(join(project, "feature"));
    writeFileSync(newSource, "new first\nnew second\n");
    const original = storedLocations();
    const beforeBug = db.prepare("SELECT rowid,* FROM bugs").get() as Record<string, unknown>;
    expect(original[0]).toMatchObject({ idx: 0, truncated: 1 });
    expect(searchBugs(db, { ledger_ids: [ledgerId], file: newSource }).total).toBe(0);
    expect(searchBugs(db, { ledger_ids: [ledgerId], dir: join(project, "feature") }).total).toBe(0);
    db.pragma("recursive_triggers = ON");
    db.exec(`CREATE TRIGGER reject_location_update BEFORE UPDATE ON bug_locations BEGIN SELECT RAISE(ABORT,'Existing evidence was updated'); END;
      CREATE TRIGGER reject_location_delete BEFORE DELETE ON bug_locations BEGIN SELECT RAISE(ABORT,'Existing evidence was deleted'); END;`);
    const result = append([{ path: newSource, start_line: 1, end_line: 2 }, { path: "src/primary.ts", start_line: 61, end_line: 80 }]);
    expect(result).toMatchObject({ ledger_id: ledgerId, bug_id: bugId, revision: 2, added_count: 2, duplicate_count: 0, total_locations: 3 });
    expect(result.locations.map(location => [location.idx, location.path, location.start_line, location.end_line]))
      .toEqual([[1, "feature/Task.ts", 1, 2], [2, "src/primary.ts", 61, 80]]);
    expect(result.locations.every(location => !Object.hasOwn(location, "excerpt"))).toBe(true);
    expect(storedLocations().slice(0, original.length)).toEqual(original);
    expect(db.prepare("SELECT rowid,* FROM bugs").get()).toEqual({ ...beforeBug, revision: 2 });
    expect(result.locations[0].reported_file_sha256).toBe(createHash("sha256").update(readFileSync(newSource)).digest("hex"));
    expect(result.locations[1].content_hash).toBe(createHash("sha256").update(lines.slice(60).join("\n")).digest("hex"));
    expect(searchBugs(db, { ledger_ids: [ledgerId], file: newSource }).bugs.map(bug => bug.bug_id)).toEqual([bugId]);
    expect(searchBugs(db, { ledger_ids: [ledgerId], dir: join(project, "feature") }).bugs.map(bug => bug.bug_id)).toEqual([bugId]);
    const audit = db.prepare("SELECT at,actor,field,new_value,forced,reason FROM edit_log").get() as { at: string; actor: string; field: string; new_value: string; forced: number; reason: null };
    expect(audit).toMatchObject({ actor: "additional finder", field: "locations_appended", forced: 0, reason: null });
    expect(new Date(audit.at).toISOString()).toBe(audit.at);
    expect(JSON.parse(audit.new_value)).toEqual({ previous_revision: 1, revision: 2, locations: result.locations });
    expect(audit.new_value).not.toContain("excerpt");
  });

  it("captures unique snippets, deduplicates aliases/ranges, and reads one physical file per capture batch", () => {
    symlinkSync(taskSource, join(project, "src/Task-alias.ts"));
    const original = fs.readFileSync, read = vi.spyOn(fs, "readSync"); syncBuiltinESMExports();
    const result = append([
      { path: "src/Task.ts", start_line: 1 }, { path: "src/Task-alias.ts", start_line: 2 },
      { path: taskSource, snippet: "task third" }, { path: taskSource, start_line: 1, end_line: 1 },
    ]);
    expect(result).toMatchObject({ added_count: 3, duplicate_count: 1, revision: 2 });
    expect(result.locations.map(location => location.start_line)).toEqual([1, 2, 3]);
    expect(read.mock.calls.filter(args => (args as unknown[])[4] === 0)).toHaveLength(1);
    expect(read.mock.calls[0][0]).toEqual(expect.any(Number));
    expect(new Set(result.locations.map(location => location.reported_file_sha256)).size).toBe(1);
    expect(original(taskSource, "utf8")).toContain("task third");
  });

  it("does not recapture an existing explicit range after its file changes or disappears", () => {
    const original = snapshot(); writeFileSync(primary, "replacement\n");
    const reads = [vi.spyOn(fs, "readSync"), vi.spyOn(fs, "readFileSync")]; syncBuiltinESMExports();
    expect(append([{ path: primary, start_line: 1, end_line: 60 }]))
      .toMatchObject({ added_count: 0, duplicate_count: 1, revision: 1, locations: [] });
    unlinkSync(primary);
    expect(append([{ path: "src/primary.ts", start_line: 1, end_line: 60 }])).toMatchObject({ added_count: 0, revision: 1 });
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(original);
    resolveAndCapture(project, { path: "src/Task.ts", start_line: 1 });
    expect(reads[0].mock.calls.filter(args => (args as unknown[])[4] === 0)).toHaveLength(1);
  });

  it("does not replace old hashes when an overlapping new range captures a changed file", () => {
    const original = storedLocations(); writeFileSync(primary, "replacement first\nreplacement second\n");
    const result = append([{ path: "src/primary.ts", start_line: 1, end_line: 2 }]);
    expect(result.added_count).toBe(1); expect(storedLocations()[0]).toEqual(original[0]);
    expect(result.locations[0].reported_file_sha256).not.toBe(original[0].file_hash);
  });

  it("leaves no partial locations or audit entries when a later file/range/snippet capture fails", () => {
    for (const location of [
      { path: "src/missing.ts", start_line: 1 }, { path: "src/Task.ts", start_line: 100 },
      { path: "src/Task.ts", snippet: "not in this source" },
    ]) {
      const before = snapshot();
      expect(() => append([{ path: "src/other.ts", start_line: 1 }, location])).toThrowError(LedgerError);
      expect(snapshot()).toEqual(before);
    }
  });

  it("rolls back inserted anchors and the revision when writing the audit entry fails", () => {
    db.exec(`CREATE TRIGGER reject_location_audit BEFORE INSERT ON edit_log
      WHEN NEW.field='locations_appended' BEGIN SELECT RAISE(ABORT,'Synthetic audit failure'); END;`);
    const before = snapshot();
    expect(() => append([{ path: "src/Task.ts", start_line: 1 }])).toThrow("Synthetic audit failure");
    expect(snapshot()).toEqual(before);
  });

  it("checks stale revisions and closed ledgers before reading source content", () => {
    setBugWork(other, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: "other", assigned_to: "worker" });
    const reads = [vi.spyOn(fs, "readSync"), vi.spyOn(fs, "readFileSync")]; syncBuiltinESMExports();
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }]), "REVISION_CONFLICT");
    verifyBug(other, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 2, actor_id: "reviewer", verdict: "refuted", rationale: "Synthetic closure fixture.", counter_evidence: "No actionable issue." });
    closeLedger(other, { ledger_id: ledgerId });
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }], 3), "LEDGER_CLOSED");
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("captures without a SQL transaction and rejects a concurrent revision change before inserting", () => {
    let changed: ReturnType<typeof snapshot> | undefined;
    const fired = onCapture(() => {
      expect(db.inTransaction).toBe(false);
      setBugWork(other, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: "other", assigned_to: "worker" });
      changed = snapshot();
    });
    expect(() => append([{ path: "src/Task.ts", start_line: 1 }])).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    fired(); expect(snapshot()).toEqual(changed);
  });

  it("rejects an address moved by another connection during capture without appending to either bug", () => {
    const destination = createLedger(db, { project_key: "append-locations", repo_path: project, name: "destination" }).ledger_id;
    let changed: ReturnType<typeof snapshot> | undefined;
    const fired = onCapture(() => {
      moveBug(other, { ledger_id: ledgerId, bug_id: bugId, target_ledger_id: destination, expected_revision: 1, actor_id: "mover" });
      changed = snapshot();
    });
    expect(() => append([{ path: "src/Task.ts", start_line: 1 }])).toThrowError(expect.objectContaining({ code: "BUG_MOVED" }));
    fired(); expect(snapshot()).toEqual(changed);
  });

  it("reports a concurrent move before a seal when capture is already in progress", () => {
    const destination = createLedger(db, { project_key: "append-locations", repo_path: project, name: "destination" }).ledger_id;
    let changed: ReturnType<typeof snapshot> | undefined;
    const fired = onCapture(() => {
      moveBug(other, { ledger_id: ledgerId, bug_id: bugId, target_ledger_id: destination, expected_revision: 1, actor_id: "mover" });
      closeLedger(other, { ledger_id: ledgerId });
      changed = snapshot();
    });
    expect(() => append([{ path: "src/Task.ts", start_line: 1 }])).toThrowError(expect.objectContaining({
      code: "BUG_MOVED", extra: expect.objectContaining({ current_ledger_id: destination }),
    }));
    fired(); expect(snapshot()).toEqual(changed);
  });

  it("rechecks that the ledger stayed open while source capture took place", () => {
    verifyBug(other, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: "reviewer", verdict: "refuted", rationale: "Synthetic fixture.", counter_evidence: "No actionable issue." });
    let changed: ReturnType<typeof snapshot> | undefined;
    const fired = onCapture(() => { closeLedger(other, { ledger_id: ledgerId }); changed = snapshot(); });
    expect(() => append([{ path: "src/Task.ts", start_line: 1 }], 2)).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    fired(); expect(snapshot()).toEqual(changed);
  });

  it("rejects a missing primary or corrupt stored index before capturing files", () => {
    db.prepare("UPDATE bug_locations SET idx=1 WHERE idx=0").run();
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }]), "INVALID_STORED_LOCATIONS");
    db.prepare("UPDATE bug_locations SET idx=0 WHERE idx=1").run();
    db.prepare(`INSERT INTO bug_locations SELECT ledger_id,bug_seq,1.5,path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only FROM bug_locations WHERE idx=0`).run();
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }]), "INVALID_STORED_LOCATIONS");
  });

  it("rejects nested transactions and malformed inputs without changing records", () => {
    rejectsWithoutWriting(() => db.transaction(() => append([{ path: "src/Task.ts", start_line: 1 }]))(), "ACTIVE_TRANSACTION");
    const base = { ledger_id: ledgerId, bug_id: bugId, locations: [{ path: "src/Task.ts", start_line: 1 }], expected_revision: 1, actor_id: "finder" };
    for (const patch of [
      { locations: [] }, { locations: Array.from({ length: APPEND_LOCATION_LIMIT + 1 }, () => base.locations[0]) },
      { locations: [null] }, { locations: [{ path: "src/Task.ts", snippet: "task first", start_line: 1 }] },
      { locations: [{ path: "src/Task.ts", start_line: 0 }] }, { locations: [{ path: "src/Task.ts", start_line: 1, end_line: null }] },
      { expected_revision: 0 }, { actor_id: " " },
    ]) {
      const before = snapshot();
      expect(() => appendBugLocations(db, { ...base, ...patch } as Parameters<typeof appendBugLocations>[1])).toThrowError(LedgerError);
      expect(snapshot()).toEqual(before);
    }
  });

  it("bounds new growth without trimming oversized legacy anchors or consuming no-op revisions", () => {
    const clone = db.prepare(`INSERT INTO bug_locations SELECT ledger_id,bug_seq,?,path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only FROM bug_locations WHERE idx=0`);
    db.transaction(() => { for (let index = 1; index < BUG_LOCATION_LIMIT; index++) clone.run(index); })();
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }]), "LOCATION_LIMIT_EXCEEDED");
    clone.run(BUG_LOCATION_LIMIT);
    const before = snapshot();
    expect(append([{ path: "src/primary.ts", start_line: 1, end_line: 60 }])).toMatchObject({ added_count: 0, revision: 1, total_locations: BUG_LOCATION_LIMIT + 1 });
    expect(snapshot()).toEqual(before);
  });

  it("checks index and revision exhaustion atomically but permits an exact duplicate no-op", () => {
    db.prepare(`INSERT INTO bug_locations SELECT ledger_id,bug_seq,?,path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only FROM bug_locations WHERE idx=0`).run(Number.MAX_SAFE_INTEGER);
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }]), "LOCATION_INDEX_EXHAUSTED");
    db.prepare("DELETE FROM bug_locations WHERE idx=?").run(Number.MAX_SAFE_INTEGER);
    db.prepare("UPDATE bugs SET revision=?").run(Number.MAX_SAFE_INTEGER);
    rejectsWithoutWriting(() => append([{ path: "src/Task.ts", start_line: 1 }], Number.MAX_SAFE_INTEGER), "REVISION_EXHAUSTED");
    const before = snapshot();
    expect(append([{ path: "src/primary.ts", start_line: 1, end_line: 60 }], Number.MAX_SAFE_INTEGER)).toMatchObject({ added_count: 0, revision: Number.MAX_SAFE_INTEGER });
    expect(snapshot()).toEqual(before);
  });
});
