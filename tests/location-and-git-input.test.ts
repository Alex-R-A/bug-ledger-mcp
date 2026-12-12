import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendBugLocations } from "../src/bug-locations.js";
import { openDb, type Db } from "../src/db.js";
import { captureDirtyState, captureTreeState, trackedFiles } from "../src/git.js";
import { addBug, createLedger } from "../src/ops.js";
import { MAX_FIELD_CHARS } from "../src/util.js";

type Args = Parameters<typeof appendBugLocations>[1];
let work: string, repo: string, db: Db, ledger_id: string, bug_id: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-loc-input-"))); repo = join(work, "repo"); mkdirSync(repo);
  writeFileSync(join(repo, "a.ts"), Array.from({ length: 12 }, (_, index) => `const value${index} = compute(${index});`).join("\n") + "\n");
  db = openDb(join(work, "l.db")); ledger_id = createLedger(db, { project_key: "p", repo_path: repo, name: "n" }).ledger_id;
  bug_id = addBug(db, { ledger_id, title: "t", location: { path: "a.ts", start_line: 2, end_line: 3 }, code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: "finder", model: "synthetic/loc/1" }).bug_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

const append = (patch: object = {}) => appendBugLocations(db, { ledger_id, bug_id, actor_id: "a", expected_revision: 1, locations: [{ path: "a.ts", start_line: 5 }], ...patch } as Args);
const stored = () => ["bugs", "bug_locations", "edit_log"].map(table => db.prepare(`SELECT * FROM ${table}`).all());
function refuses(patch: object, code: string, field: string, extra?: object) {
  const before = stored();
  expect(() => append(patch)).toThrowError(expect.objectContaining({ code, field, ...(extra ? { extra: expect.objectContaining(extra) as unknown } : {}) }));
  expect(stored()).toEqual(before);
}

describe("append_bug_locations arguments", () => {
  it("names the argument that is blank, oversized, missing or not storable text", () => {
    for (const field of ["ledger_id", "bug_id", "actor_id"]) for (const bad of ["", "  ", undefined, 4, "x".repeat(MAX_FIELD_CHARS + 1), "x\ud800"]) refuses({ [field]: bad }, "INVALID_TEXT", field);
    for (const bad of ["", "x\udc00", "x".repeat(MAX_FIELD_CHARS + 1)]) {
      refuses({ locations: [{ path: "a.ts", start_line: 5 }, { path: bad, start_line: 1 }] }, "INVALID_TEXT", "locations[1].path");
      refuses({ locations: [{ path: "a.ts", snippet: bad }] }, "INVALID_TEXT", "locations[0].snippet");
    }
  });
  it("accepts an actor name of exactly the size limit", () => { expect(append({ actor_id: "a".repeat(MAX_FIELD_CHARS) })).toMatchObject({ added_count: 1 }); });
  it("refuses revisions and switches of the wrong type before reading any file", () => {
    for (const bad of [0, -1, 1.5, "1", undefined, 2 ** 53]) refuses({ expected_revision: bad, locations: [{ path: "missing.ts", start_line: 1 }] }, "INVALID_REVISION", "expected_revision");
    for (const bad of ["true", 1, null]) refuses({ replace_primary: bad }, "INVALID_LOCATION", "replace_primary");
  });
  it("accepts 100 locations and refuses 101, none, or something that is not a list", () => {
    const many = Array.from({ length: 101 }, (_, index) => ({ path: "a.ts", start_line: 1 + index % 12, end_line: 1 + index % 12 }));
    for (const locations of [many, [], { length: 1 }, "a.ts"]) refuses({ locations }, "INVALID_LOCATIONS", "locations");
    expect(append({ locations: many.slice(0, 100) })).toMatchObject({ added_count: 12, duplicate_count: 88, total_locations: 13 });
  });
  it("says which location is malformed", () => {
    const good = { path: "a.ts", start_line: 5 }, at1 = { location_index: 1 };
    for (const bad of [null, "a.ts", [], { path: "a.ts" }, { path: "a.ts", start_line: 1, snippet: "x" }, { path: "a.ts", snippet: "x", end_line: 4 }, { path: "a.ts", snippet: "x", metadata_only: true }]) {
      refuses({ locations: [good, bad] }, "INVALID_LOCATION", "locations", at1);
    }
    for (const range of [{ start_line: 0 }, { start_line: 1.5 }, { start_line: "1" }, { start_line: 5, end_line: 4 }, { start_line: 5, end_line: 5.5 }, { start_line: 1, end_line: 2 ** 53 }]) {
      refuses({ locations: [good, { path: "a.ts", ...range }] }, "LOCATION_RANGE_INVALID", "locations", at1);
    }
    refuses({ locations: [good, { path: "gone.ts", start_line: 1 }] }, "LOCATION_FILE_MISSING", "locations", at1);
    refuses({ replace_primary: true, locations: [{ path: "gone.ts", start_line: 1 }] }, "LOCATION_FILE_MISSING", "locations", { location_index: 0 });
  });
});

describe("what appending records", () => {
  it("counts one place given twice, by lines and by text, as one location", () => {
    const line = "const value6 = compute(6);";
    const result = append({ locations: [{ path: "a.ts", start_line: 7 }, { path: "a.ts", snippet: line }, { path: join(repo, "a.ts"), start_line: 7, end_line: 7 }] });
    expect(result).toMatchObject({ added_count: 1, duplicate_count: 2, total_locations: 2 });
    expect(append({ expected_revision: 2, locations: [{ path: "a.ts", snippet: line }] })).toMatchObject({ added_count: 0, duplicate_count: 1, revision: 2 });
  });
  it("keeps the file checksum with captured code, and none without reading the file", () => {
    const captured = append().locations[0], recorded = append({ expected_revision: 2, locations: [{ path: "a.ts", start_line: 9, metadata_only: true }] }).locations[0];
    expect(captured.reported_file_sha256).toMatch(/^[0-9a-f]{64}$/); expect(captured.content_hash).toMatch(/^[0-9a-f]+$/); expect(captured).not.toHaveProperty("metadata_only");
    expect(recorded).toMatchObject({ content_hash: null, reported_file_sha256: null, metadata_only: true });
    expect(db.prepare("SELECT idx,file_hash IS NULL AS none,metadata_only AS bare FROM bug_locations ORDER BY idx").all()).toEqual([{ idx: 0, none: 0, bare: 0 }, { idx: 1, none: 0, bare: 0 }, { idx: 2, none: 1, bare: 1 }]);
  });
  it("replaces the primary when only its text changed, and does nothing when nothing changed", () => {
    const target = { replace_primary: true, locations: [{ path: "a.ts", start_line: 2, end_line: 3 }] };
    expect(append(target)).toMatchObject({ revision: 1, duplicate_count: 1, locations: [], total_locations: 1 });
    expect(db.prepare("SELECT COUNT(*) FROM edit_log").pluck().get()).toBe(0);
    writeFileSync(join(repo, "a.ts"), "one\ntwo\nthree\n");
    expect(append(target)).toMatchObject({ revision: 2, duplicate_count: 0, total_locations: 1, locations: [{ idx: 0, start_line: 2, end_line: 3 }] });
    const row = db.prepare("SELECT excerpt,file_hash FROM bug_locations").get() as { excerpt: string; file_hash: string };
    expect(row.excerpt).toContain("two"); expect(row.file_hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it("can turn the primary into one recorded without reading the file, and back", () => {
    const at = { path: "a.ts", start_line: 2, end_line: 3 };
    expect(append({ replace_primary: true, locations: [{ ...at, metadata_only: true }] })).toMatchObject({ revision: 2, locations: [{ metadata_only: true, content_hash: null }] });
    expect(append({ replace_primary: true, expected_revision: 2, locations: [at] })).toMatchObject({ revision: 3, locations: [{ content_hash: expect.any(String) as string }] });
  });
});

describe("files Git tracks", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const commit = () => { git("add", "-A"); git("commit", "-qm", "x"); };
  beforeEach(() => { git("init", "-q"); git("config", "user.name", "t"); git("config", "user.email", "t@example.invalid"); });

  it("stays inside repo_path but accepts a folder whose name starts with two dots", () => {
    mkdirSync(join(repo, "..kept")); writeFileSync(join(repo, "..kept", "x.ts"), "1\n"); commit();
    expect(trackedFiles(repo, "..kept")).toEqual(["..kept/x.ts"]); expect(trackedFiles(repo, join(repo, "..kept"))).toEqual(["..kept/x.ts"]);
    expect(trackedFiles(repo, ".").sort()).toEqual(["..kept/x.ts", "a.ts"]);
    for (const dir of ["..", "../", "../other", work, "/"]) expect(() => trackedFiles(repo, dir), dir).toThrowError(expect.objectContaining({ code: "LOCATION_OUTSIDE_PROJECT", field: "dir" }));
  });
  it("says whether the whole repository or only the directory has no tracked files", () => {
    expect(() => trackedFiles(repo)).toThrowError(expect.objectContaining({ code: "NO_TRACKED_FILES", field: "all_tracked", message: expect.stringContaining("repo_path") as string }));
    commit(); expect(() => trackedFiles(repo, "docs")).toThrowError(expect.objectContaining({ code: "NO_TRACKED_FILES", field: "dir", message: expect.stringContaining('"docs"') as string }));
  });
  it("lists an unmerged file once", () => {
    commit(); const base = git("rev-parse", "HEAD").trim(); writeFileSync(join(repo, "a.ts"), "left\n"); commit(); const left = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", base); writeFileSync(join(repo, "a.ts"), "right\n"); commit();
    expect(() => git("merge", left)).toThrow(); expect(git("ls-files").trim().split("\n").length).toBeGreaterThan(1);
    expect(trackedFiles(repo)).toEqual(["a.ts"]);
  });
  it("calls a tree clean even when a file name looks like a Git status flag", () => {
    for (const name of ["h x.ts", "S y.ts", "dir a b.ts"]) writeFileSync(join(repo, name), "1\n");
    commit(); expect(captureDirtyState(repo)).toBe(false); expect(captureTreeState(repo)).toMatchObject({ dirty: false });
    writeFileSync(join(repo, "a.ts"), "changed\n"); expect(captureDirtyState(repo)).toBe(true);
  });
  it("does not know the state of a tree whose folder is missing", () => {
    expect(captureDirtyState(join(work, "nowhere"))).toBeNull(); expect(captureTreeState(join(work, "nowhere"))).toEqual({ commit: null, dirty: null });
    expect(() => trackedFiles(join(work, "nowhere"))).toThrowError(expect.objectContaining({ code: "TRACKED_FILES_UNAVAILABLE", field: "all_tracked" }));
  });
});
