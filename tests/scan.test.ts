import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs, { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, type Db } from "../src/db.js";
import { SOURCE_FILE_LIMIT_BYTES, validateAndCapture } from "../src/locations.js";
import {
  addScanTargets, assignFiles, closeLedger, createLedger, listScanTargets, markFilesScanned, resetScanFiles,
} from "../src/ops.js";

let db: Db;
let work: string;
let project: string;
let dbPath: string;

// A project tree that exercises the directory filter's edge cases: a sibling
// directory sharing a prefix (auth vs authentication) and an underscore in a
// directory name (a LIKE wildcard, but the range filter must treat it literally).
const FILES = [
  "src/auth/login.ts",
  "src/auth/token.ts",
  "src/authentication/sso.ts",
  "src/a_b/x.ts",
  "src/axb/y.ts",
  "src/billing/invoice.ts",
];

function makeLedger(name = "scan"): string {
  return createLedger(db, { project_key: "test_project", repo_path: project, name }).ledger_id as string;
}

function afterLedgerRead(connection: Db, callback: () => void) {
  const originalPrepare = connection.prepare;
  let fired = false;
  connection.prepare = ((source: string) => {
    const statement = Reflect.apply(originalPrepare, connection, [source]) as ReturnType<Db["prepare"]>;
    if (source === "SELECT * FROM ledgers WHERE id = ?") {
      const originalGet = statement.get;
      statement.get = ((...params: unknown[]) => {
        const result = Reflect.apply(originalGet, statement, params);
        if (!fired && result !== undefined) {
          fired = true;
          callback();
        }
        return result;
      }) as typeof statement.get;
    }
    return statement;
  }) as Db["prepare"];
  return {
    didFire: () => fired,
    restore: () => { connection.prepare = originalPrepare; },
  };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-scan-"));
  project = join(work, "proj");
  for (const f of FILES) {
    mkdirSync(join(project, f, ".."), { recursive: true });
    writeFileSync(join(project, f), "x\n");
  }
  dbPath = join(work, "test.db");
  db = openDb(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("pending file assignments", () => {
  it("guards the whole batch and replays a receipt without overwriting a later owner", () => {
    const ledger_id = makeLedger(), actor_id = "lead", paths = FILES.slice(0, 2);
    const scan = { ledger_id, paths, actor_id };
    addScanTargets(db, scan);
    const page = listScanTargets(db, { ledger_id, assigned_to: null, limit: 1 });
    const cursor = page.next_cursor!;
    expect(cursor).toBeTruthy();
    expect(() => listScanTargets(db, { ledger_id, cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    const request = { ...scan, paths: [paths[1], "./" + paths[1]], assigned_to: " Bob ", expected_assigned_to: null, request_id: "dispatch" };
    const saved = assignFiles(db, request);
    expect(saved).toEqual({ changed: 1, unchanged: 0, already_done: 0, not_tracked: [] });
    expect(() => listScanTargets(db, { ledger_id, assigned_to: null, cursor })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(() => assignFiles(db, { ...scan, assigned_to: "Pat", expected_assigned_to: null }))
      .toThrowError(expect.objectContaining({ code: "ASSIGNMENT_CONFLICT" }));
    expect(listScanTargets(db, { ledger_id, assigned_to: null }).files).toMatchObject([{ path: paths[0], done: false }]);
    expect(listScanTargets(db, { ledger_id, assigned_to: "Bob" }).files).toMatchObject([{ path: paths[1], done: false }]);
    expect(assignFiles(db, { ...scan, assigned_to: "Bob" })).toMatchObject({ changed: 1, unchanged: 1 });
    expect(assignFiles(db, { ...scan, assigned_to: null, expected_assigned_to: "Bob" }).changed).toBe(2);
    expect(() => assignFiles(db, { ...request, assigned_to: null })).toThrowError(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
    closeLedger(db, { ledger_id });
    expect(assignFiles(db, request)).toEqual(saved);
    expect(listScanTargets(db, { ledger_id, assigned_to: null }).files).toHaveLength(2);
    expect(() => assignFiles(db, { ...request, request_id: "again" })).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
  });

  it("preserves or overrides a label on completion and skips finished and unknown files", () => {
    const ledger_id = makeLedger(), scan = { ledger_id, paths: FILES.slice(0, 2), actor_id: "lead" };
    addScanTargets(db, scan);
    assignFiles(db, { ...scan, assigned_to: "Pat" });
    markFilesScanned(db, { ...scan, paths: [FILES[0]], actor_id: "tester" });
    expect(assignFiles(db, { ...scan, paths: [FILES[0], FILES[2]], assigned_to: "new", expected_assigned_to: null }))
      .toEqual({ changed: 0, unchanged: 0, already_done: 1, not_tracked: [FILES[2]] });
    markFilesScanned(db, { ...scan, assigned_to: "override" });
    expect(listScanTargets(db, { ledger_id, status: "all" }).files).toMatchObject([
      { path: FILES[0], done_by: "tester", assigned_to: "Pat" }, { path: FILES[1], assigned_to: "override" },
    ]);
    resetScanFiles(db, scan);
    expect(listScanTargets(db, { ledger_id, assigned_to: null }).files).toHaveLength(2);
  });
});

describe("optional file fingerprints", () => {
  afterEach(() => vi.useRealTimers());

  it.each([false, true])("guards a repeated actor and instant across reopen (hashes %s)", capture_hashes => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ledger_id = makeLedger(), path = FILES[0], scan = { ledger_id, paths: [path], actor_id: "same" };
    const receipt = () => {
      const file = listScanTargets(db, { ledger_id, status: "done" }).files[0];
      return { path, done_at: file.done_at!, done_by: file.done_by!, completion_id: file.completion_id };
    };
    addScanTargets(db, scan);
    markFilesScanned(db, { ...scan, capture_hashes });
    const stale = receipt();
    resetScanFiles(db, { ...scan, expected_completions: [stale] });
    db.close(); db = openDb(dbPath);
    markFilesScanned(db, { ...scan, capture_hashes });
    const current = receipt();
    expect(current.done_at).toBe(stale.done_at);
    expect(current.completion_id).toEqual(expect.any(String));
    expect(current.completion_id).not.toBe(stale.completion_id);
    for (const expected of [stale, { ...current, completion_id: undefined }]) {
      expect(() => resetScanFiles(db, { ...scan, expected_completions: [expected] }))
        .toThrowError(expect.objectContaining({ code: "COMPLETION_CHANGED" }));
      expect(receipt()).toEqual(current);
    }
    expect(resetScanFiles(db, { ...scan, expected_completions: [current] })).toMatchObject({ reset: 1 });
  });

  it("compares raw bytes across restarts without reusing a baseline after a same-time reset", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ledger_id = makeLedger(), path = FILES[0], file = join(project, path);
    const scan = { ledger_id, paths: [path], actor_id: "reader" };
    const mark = { ...scan, capture_hashes: true, request_id: "scan-A" };
    const check = () => listScanTargets(db, { ledger_id, status: "all", check_files: true }).files[0];
    const hash = createHash("sha256").update("x\n").digest("hex");
    addScanTargets(db, scan);
    expect(check()).toMatchObject({ scanned_file_sha256: null, current_file_sha256: hash, file_changed: null });
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ledger_scan_fingerprints'").get()).toBeUndefined();
    const saved = markFilesScanned(db, mark);
    db.close(); db = openDb(dbPath, { initialize: false });
    expect(check()).toMatchObject({ done: true, scanned_file_sha256: hash, current_file_sha256: hash, file_changed: false });
    writeFileSync(file, "x\r\n");
    expect(markFilesScanned(db, mark)).toEqual(saved);
    expect(markFilesScanned(db, { ...scan, capture_hashes: true })).toMatchObject({ already_done: 1 });
    expect(check()).toMatchObject({ done: true, scanned_file_sha256: hash, file_changed: true });
    expect(listScanTargets(db, { ledger_id, status: "done" }).files[0]).not.toHaveProperty("file_changed");
    expect(() => markFilesScanned(db, { ...mark, capture_hashes: false })).toThrowError(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
    resetScanFiles(db, scan);
    expect(markFilesScanned(db, mark)).toEqual(saved);
    expect(check()).toMatchObject({ done: false, scanned_file_sha256: null, file_changed: null });
    markFilesScanned(db, scan);
    expect(check()).toMatchObject({ done: true, scanned_file_sha256: null, file_changed: null });
    resetScanFiles(db, scan);
    markFilesScanned(db, { ...mark, request_id: "scan-B" });
    expect(check()).toMatchObject({ done: true, file_changed: false });
    expect(db.prepare("SELECT count(*) FROM ledger_scan_fingerprints WHERE sha256=?").pluck().get(hash)).toBe(1);
    rmSync(file);
    expect(check()).toMatchObject({ done: true, current_file_sha256: null, file_changed: null });
  });

  it("checks and captures the raw bytes at the file size limit without decoding source lines", () => {
    const args = { ledger_id: makeLedger(), paths: [FILES[0]], actor_id: "reader" };
    const bytes = Buffer.alloc(SOURCE_FILE_LIMIT_BYTES, 65);
    const expected = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(project, FILES[0]), bytes);
    addScanTargets(db, args);
    const decoder = vi.spyOn(Buffer.prototype, "toString");
    try {
      markFilesScanned(db, { ...args, capture_hashes: true });
      const page = listScanTargets(db, { ledger_id: args.ledger_id, status: "done", check_files: true });
      expect(page.files).toMatchObject([{ scanned_file_sha256: expected, current_file_sha256: expected, file_changed: false }]);
      expect(decoder.mock.contexts.some(value => Buffer.isBuffer(value) && value.length === bytes.length)).toBe(false);
    } finally { decoder.mockRestore(); }
  });

  it("identifies oversized scan inputs without completing or saving a receipt for any path", () => {
    const args = { ledger_id: makeLedger(), paths: FILES.slice(0, 2), actor_id: "reader" };
    const size = SOURCE_FILE_LIMIT_BYTES + 1;
    fs.truncateSync(join(project, FILES[1]), size);
    addScanTargets(db, args);
    expect(() => markFilesScanned(db, { ...args, capture_hashes: true, request_id: "large" }))
      .toThrowError(expect.objectContaining({
        code: "FILE_HASH_UNAVAILABLE", retry: "never", message: expect.stringContaining("16 MiB"),
        extra: { path: FILES[1], source_bytes: size, source_limit_bytes: SOURCE_FILE_LIMIT_BYTES },
      }));
    expect(listScanTargets(db, { ledger_id: args.ledger_id }).counts.remaining).toBe(2);
    expect(db.prepare("SELECT count(*) FROM operation_receipts").pluck().get()).toBe(0);
    expect(markFilesScanned(db, { ...args, paths: [FILES[0]], capture_hashes: true }).marked_done).toBe(1);
  });

  it("rolls back the entire batch on an unavailable file and permits a fresh retry", () => {
    const ledger_id = makeLedger(), paths = FILES.slice(0, 2), actor_id = "reader";
    addScanTargets(db, { ledger_id, paths, actor_id });
    const mark = { ledger_id, paths: [...paths, "unknown.ts"], actor_id, capture_hashes: true, request_id: "scan" };
    rmSync(join(project, paths[1]));
    expect(() => markFilesScanned(db, mark)).toThrowError(expect.objectContaining({ code: "FILE_HASH_UNAVAILABLE", retry: "after_refresh" }));
    expect(listScanTargets(db, { ledger_id }).counts).toMatchObject({ remaining: 2 });
    expect(db.prepare("SELECT count(*) FROM operation_receipts").pluck().get()).toBe(0);
    writeFileSync(join(project, paths[1]), "restored");
    expect(markFilesScanned(db, mark)).toMatchObject({ marked_done: 2, not_tracked: ["unknown.ts"] });
    expect(listScanTargets(db, { ledger_id, status: "done", check_files: true }).files)
      .toMatchObject([{ file_changed: false }, { file_changed: false }]);
  });
});

describe("add_files", () => {
  it("captures and tracks the physical target of a symlink followed by parent traversal", () => {
    mkdirSync(join(project, "physical", "child"), { recursive: true });
    mkdirSync(join(project, "lexical"));
    symlinkSync(join(project, "physical", "child"), join(project, "lexical", "alias"));
    writeFileSync(join(project, "lexical", "chosen.ts"), "wrong file\n");
    writeFileSync(join(project, "physical", "chosen.ts"), "chosen file\n");
    const path = "lexical/alias/../chosen.ts", ledger_id = makeLedger();
    expect(validateAndCapture(project, { path, start_line: 1 })).toMatchObject({ path: "physical/chosen.ts", excerpt: "chosen file" });
    expect(addScanTargets(db, { ledger_id, paths: [path], actor_id: "scanner" }).added).toBe(1);
    expect(listScanTargets(db, { ledger_id }).files.map(row => row.path)).toEqual(["physical/chosen.ts"]);
    expect(addScanTargets(db, { ledger_id, paths: ["lexical/chosen.ts"], actor_id: "scanner" }).added).toBe(1);
    expect(markFilesScanned(db, { ledger_id, paths: [path], actor_id: "scanner" })).toMatchObject({ marked_done: 1, remaining: 1 });
    expect(listScanTargets(db, { ledger_id, status: "done" }).files.map(row => row.path)).toEqual(["physical/chosen.ts"]);
    expect(() => markFilesScanned(db, { ledger_id, paths: ["physical/absent/../chosen.ts"], actor_id: "scanner" }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_FILE_MISSING" }));
  });

  it("excludes a UTF-16LE sibling from the indexed slash-prefix scan filter", () => {
    const encoded = join(work, "utf16.db");
    const seed = new Database(encoded);
    seed.pragma("encoding = 'UTF-16le'");
    seed.exec("CREATE TABLE initialize_encoding (x); DROP TABLE initialize_encoding"); seed.close();
    const connection = openDb(encoded);
    try {
      expect(connection.pragma("encoding", { simple: true })).toBe("UTF-16le");
      mkdirSync(join(project, "dir"));
      const paths = ["dir/a.ts", "dir\u012fsibling.ts"];
      for (const path of paths) writeFileSync(join(project, path), "x\n");
      const ledger_id = createLedger(connection, { project_key: "encoded", repo_path: project, name: "Encoded files" }).ledger_id;
      addScanTargets(connection, { ledger_id, paths, actor_id: "scanner" });
      const filtered = listScanTargets(connection, { ledger_id, dir: "dir", limit: 1 });
      expect(filtered.files.map(row => row.path)).toEqual(["dir/a.ts"]);
      expect(filtered.next_cursor).toBeNull();
      expect(listScanTargets(connection, { ledger_id }).files).toHaveLength(2);
    } finally { connection.close(); }
  });

  it("rejects empty paths", () => {
    const l = makeLedger();
    expect(() => addScanTargets(db, { ledger_id: l, paths: [], actor_id: "orch" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("paths is required and must list at least one file."),
      }));
  });

  it("requires actor_id for add_file mutations", () => {
    const l = makeLedger();
    expect(() => addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "   " }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("actor_id is required."),
      }));
  });

  it("adds, dedups within and across calls, and reports remaining", () => {
    const l = makeLedger();
    const r1 = addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/auth/login.ts", "src/auth/token.ts"], actor_id: "orch" });
    expect(r1).toEqual({ added: 2, duplicates: 1, remaining: 2, rejected: [] });
    const r2 = addScanTargets(db, { ledger_id: l, paths: ["src/auth/token.ts", "src/billing/invoice.ts"], actor_id: "orch" });
    expect(r2).toEqual({ added: 1, duplicates: 1, remaining: 3, rejected: [] });
  });

  it("normalizes absolute and ./-prefixed paths to the same project-relative key", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    const r = addScanTargets(db, { ledger_id: l, paths: [join(project, "src/auth/login.ts"), "./src/auth/login.ts"], actor_id: "orch" });
    expect(r.added).toBe(0);
    expect(r.duplicates).toBe(2);
  });

  it("deduplicates an existing symlink alias against its physical file", () => {
    const l = makeLedger();
    symlinkSync(join(project, "src/auth/login.ts"), join(project, "src/login-alias.ts"));
    const added = addScanTargets(db, {
      ledger_id: l,
      paths: ["src/login-alias.ts", "src/auth/login.ts"],
      actor_id: "orch",
    });

    expect(added).toMatchObject({ added: 1, duplicates: 1, rejected: [] });
    expect(listScanTargets(db, { ledger_id: l, status: "all" }).files.map(({ path }) => path))
      .toEqual(["src/auth/login.ts"]);
    expect(markFilesScanned(db, { ledger_id: l, paths: ["src/login-alias.ts"], actor_id: "orch" }))
      .toMatchObject({ marked_done: 1, not_tracked: [] });
  });

  it("returns a non-existent file in rejected so a hallucinated path cannot enter the inventory", () => {
    const l = makeLedger();
    const r = addScanTargets(db, { ledger_id: l, paths: ["src/auth/ghost.ts"], actor_id: "orch" });
    expect(r).toEqual({ added: 0, duplicates: 0, remaining: 0, rejected: [{ path: "src/auth/ghost.ts", reason: "LOCATION_FILE_MISSING" }] });
  });

  it("rejects an unknown ledger but partially accepts a batch with bad paths", () => {
    expect(() => addScanTargets(db, { ledger_id: "L-nope", paths: ["src/auth/login.ts"], actor_id: "orch" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_NOT_FOUND",
        field: "ledger_id",
        retry: "after_refresh",
      }));
    const l = makeLedger();
    // Valid paths are added; an escape and a missing file come back in rejected, in order.
    const r = addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts", "../escape.ts", "src/auth/ghost.ts", "src/auth/token.ts"], actor_id: "orch" });
    expect(r.added).toBe(2);
    expect(r.remaining).toBe(2);
    expect(r.rejected).toEqual([
      { path: "../escape.ts", reason: "LOCATION_OUTSIDE_PROJECT" },
      { path: "src/auth/ghost.ts", reason: "LOCATION_FILE_MISSING" },
    ]);
  });

  it("records surviving files when another candidate disappears after its existence check", () => {
    const l = makeLedger();
    const vanished = join(project, "src", "raced.ts");
    writeFileSync(vanished, "temporary\n");
    const originalExistsSync = fs.existsSync;
    let removed = false;
    fs.existsSync = ((path: Parameters<typeof fs.existsSync>[0]) => {
      const exists = originalExistsSync(path);
      if (exists && !removed && String(path).endsWith("/src/raced.ts")) {
        removed = true; fs.unlinkSync(path);
      }
      return exists;
    }) as typeof fs.existsSync;
    syncBuiltinESMExports();
    try {
      expect(addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/raced.ts"], actor_id: "orch" }))
        .toMatchObject({ added: 1, rejected: [{ path: "src/raced.ts", reason: "LOCATION_FILE_MISSING" }] });
      expect(removed).toBe(true);
      expect(listScanTargets(db, { ledger_id: l }).files.map(row => row.path)).toEqual(["src/auth/login.ts"]);
    } finally {
      fs.existsSync = originalExistsSync;
      syncBuiltinESMExports();
    }
    expect(addScanTargets(db, { ledger_id: l, paths: ["src/raced.ts"], actor_id: "orch" }))
      .toMatchObject({ added: 0, rejected: [{ path: "src/raced.ts", reason: "LOCATION_FILE_MISSING" }] });
  });

  it("propagates an unexpected filesystem error instead of labeling it a missing file", () => {
    const l = makeLedger();
    writeFileSync(join(project, "src", "raced.ts"), "fixture\n");
    const originalNative = fs.realpathSync.native;
    fs.realpathSync.native = ((path: Parameters<typeof fs.realpathSync.native>[0], options?: Parameters<typeof fs.realpathSync.native>[1]) => {
      if (String(path).endsWith("/src/raced.ts")) throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
      return originalNative(path, options);
    }) as typeof fs.realpathSync.native;
    syncBuiltinESMExports();
    try {
      expect(() => addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/raced.ts"], actor_id: "orch" }))
        .toThrowError(expect.objectContaining({ code: "EACCES" }));
      expect(listScanTargets(db, { ledger_id: l }).total).toBe(0);
    } finally {
      fs.realpathSync.native = originalNative;
      syncBuiltinESMExports();
    }
  });

  it("records surviving files when a candidate disappears before its final stat", () => {
    const l = makeLedger(), vanished = join(project, "src", "raced.ts");
    writeFileSync(vanished, "temporary\n");
    const originalStat = fs.statSync;
    let removed = false;
    fs.statSync = ((path: fs.PathLike, options?: fs.StatOptions) => {
      if (!removed && String(path).endsWith("/src/raced.ts")) {
        removed = true; fs.unlinkSync(path);
      }
      return originalStat(path, options);
    }) as typeof fs.statSync;
    syncBuiltinESMExports();
    try {
      expect(addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/raced.ts"], actor_id: "orch" }))
        .toMatchObject({ added: 1, rejected: [{ path: "src/raced.ts", reason: "LOCATION_FILE_MISSING" }] });
      expect(removed).toBe(true);
      expect(listScanTargets(db, { ledger_id: l }).files.map(row => row.path)).toEqual(["src/auth/login.ts"]);
    } finally {
      fs.statSync = originalStat;
      syncBuiltinESMExports();
    }
  });

  it("does not treat an unavailable project root as a missing candidate", () => {
    const l = makeLedger(), held = project + "-held";
    fs.renameSync(project, held);
    try {
      expect(() => addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" }))
        .toThrowError(expect.objectContaining({ code: "ENOENT" }));
      expect(listScanTargets(db, { ledger_id: l }).total).toBe(0);
    } finally { fs.renameSync(held, project); }
  });

  it.each(["before", "after"])("propagates a project root removed %s the candidate check", phase => {
    const l = makeLedger(), held = project + "-held";
    const originalExistsSync = fs.existsSync;
    let moved = false;
    fs.existsSync = ((path: Parameters<typeof fs.existsSync>[0]) => {
      const target = !moved && String(path).endsWith("/src/auth/token.ts");
      if (target && phase === "before") { moved = true; fs.renameSync(project, held); }
      const exists = originalExistsSync(path);
      if (target && phase === "after") { moved = true; fs.renameSync(project, held); }
      return exists;
    }) as typeof fs.existsSync;
    syncBuiltinESMExports();
    try {
      expect(() => addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/auth/token.ts"], actor_id: "orch" }))
        .toThrowError(expect.objectContaining({ code: "ENOENT", field: "repo_path", retry: "manual_decision" }));
      expect(moved).toBe(true);
      expect(listScanTargets(db, { ledger_id: l }).total).toBe(0);
    } finally {
      fs.existsSync = originalExistsSync;
      syncBuiltinESMExports();
      if (moved) fs.renameSync(held, project);
    }
  });
});

describe("mark_files_done and reset_files", () => {
  it("uses the recorded file before a redirected symlink and still accepts an unrecorded alias", () => {
    const ledger_id = makeLedger(), original = "src/auth/login.ts", target = "src/auth/token.ts", alias = "src/auth/alias.ts";
    addScanTargets(db, { ledger_id, paths: [original, target], actor_id: "fixture" });
    rmSync(join(project, original));
    symlinkSync(join(project, target), join(project, original));
    symlinkSync(join(project, target), join(project, alias));
    expect(markFilesScanned(db, { ledger_id, paths: [original], actor_id: "first" })).toMatchObject({ marked_done: 1, remaining: 1, not_tracked: [] });
    const state = () => db.prepare("SELECT path,done_by FROM scan_targets WHERE ledger_id=? ORDER BY path").all(ledger_id);
    expect(state()).toEqual([{ path: original, done_by: "first" }, { path: target, done_by: null }]);
    expect(resetScanFiles(db, { ledger_id, paths: [original] })).toMatchObject({ reset: 1, remaining: 2 });
    expect(markFilesScanned(db, { ledger_id, paths: [alias], actor_id: "second" })).toMatchObject({ marked_done: 1, remaining: 1 });
    expect(state()).toEqual([{ path: original, done_by: null }, { path: target, done_by: "second" }]);
    rmSync(join(project, original));
    expect(markFilesScanned(db, { ledger_id, paths: [original], actor_id: "third" })).toMatchObject({ marked_done: 1, remaining: 0 });
    expect(state()).toEqual([{ path: original, done_by: "third" }, { path: target, done_by: "second" }]);
  });

  it("resolves an existing directory alias after its tracked leaf disappears", () => {
    const ledger_id = makeLedger(), aliasDir = join(project, "auth-alias"), alias = "auth-alias/login.ts", original = "src/auth/login.ts";
    symlinkSync(join(project, "src/auth"), aliasDir);
    expect(addScanTargets(db, { ledger_id, paths: [alias], actor_id: "fixture" }).added).toBe(1);
    rmSync(join(project, original));
    expect(markFilesScanned(db, { ledger_id, paths: [alias], actor_id: "fixture" })).toMatchObject({ marked_done: 1, not_tracked: [] });
    expect(resetScanFiles(db, { ledger_id, paths: [alias] })).toMatchObject({ reset: 1 });
    expect(markFilesScanned(db, { ledger_id, paths: ["auth-alias/missing.ts"], actor_id: "fixture" }))
      .toMatchObject({ marked_done: 0, not_tracked: ["src/auth/missing.ts"] });
  });

  it.each(["add", "mark", "reset"] as const)("counts remaining files inside the %s transaction", operation => {
    const ledger_id = makeLedger(), path = "src/auth/login.ts";
    if (operation !== "add") addScanTargets(db, { ledger_id, paths: [path], actor_id: "fixture" });
    if (operation === "reset") markFilesScanned(db, { ledger_id, paths: [path], actor_id: "fixture" });
    const originalPrepare = db.prepare;
    let checked = false;
    db.prepare = ((sql: string) => {
      if (sql === "SELECT COUNT(*) AS c FROM scan_targets WHERE ledger_id = ? AND done_at IS NULL") {
        checked = true;
        expect(db.inTransaction).toBe(true);
      }
      return Reflect.apply(originalPrepare, db, [sql]);
    }) as Db["prepare"];
    try {
      const result = operation === "add" ? addScanTargets(db, { ledger_id, paths: [path], actor_id: "fixture" })
        : operation === "mark" ? markFilesScanned(db, { ledger_id, paths: [path], actor_id: "fixture" })
        : resetScanFiles(db, { ledger_id, paths: [path] });
      expect(result.remaining).toBe(operation === "mark" ? 0 : 1);
      expect(checked).toBe(true);
    } finally { db.prepare = originalPrepare; }
  });

  it.each(["add", "mark", "reset"] as const)("rolls back the %s write if its remaining count fails", operation => {
    const ledger_id = makeLedger(), path = "src/auth/login.ts";
    if (operation !== "add") addScanTargets(db, { ledger_id, paths: [path], actor_id: "fixture" });
    if (operation === "reset") markFilesScanned(db, { ledger_id, paths: [path], actor_id: "fixture" });
    const rows = () => db.prepare("SELECT * FROM scan_targets WHERE ledger_id=? ORDER BY path").all(ledger_id);
    const before = rows(), originalPrepare = db.prepare;
    let checked = false;
    db.prepare = ((sql: string) => {
      if (sql === "SELECT COUNT(*) AS c FROM scan_targets WHERE ledger_id = ? AND done_at IS NULL") {
        checked = true;
        throw new Error("fixture count failure");
      }
      return Reflect.apply(originalPrepare, db, [sql]);
    }) as Db["prepare"];
    try {
      const action = () => operation === "add" ? addScanTargets(db, { ledger_id, paths: [path], actor_id: "fixture" })
        : operation === "mark" ? markFilesScanned(db, { ledger_id, paths: [path], actor_id: "fixture" })
        : resetScanFiles(db, { ledger_id, paths: [path] });
      expect(action).toThrow("fixture count failure");
      expect(checked).toBe(true);
    } finally { db.prepare = originalPrepare; }
    expect(rows()).toEqual(before);
  });

  it("rejects empty paths on mark and reset", () => {
    const l = makeLedger();
    expect(() => markFilesScanned(db, { ledger_id: l, paths: [], actor_id: "orch" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("paths is required and must list at least one file."),
      }));
    expect(() => resetScanFiles(db, { ledger_id: l, paths: [] }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("paths is required and must list at least one file."),
      }));
  });

  it("requires actor_id and assigned_to for mark mutations", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    expect(() => markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "   " }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("actor_id is required."),
      }));
    expect(() => markFilesScanned(db, {
      ledger_id: l,
      paths: ["src/auth/login.ts"],
      actor_id: "orch",
      assigned_to: "   ",
    })).toThrowError(expect.objectContaining({
      code: "LEDGER_ERROR",
      message: expect.stringContaining("assigned_to must be non-empty when provided."),
    }));
  });

  it("marks done, counts re-marks as already_done, and tracks remaining", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    const m1 = markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/auth/token.ts"], actor_id: "orch" });
    expect(m1).toEqual({ marked_done: 2, already_done: 0, remaining: 4, not_tracked: [] });
    const m2 = markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/billing/invoice.ts"], actor_id: "orch" });
    expect(m2).toEqual({ marked_done: 1, already_done: 1, remaining: 3, not_tracked: [] });
  });

  it("a re-mark of an already-done file preserves the original completion attribution", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "alice", assigned_to: "agent-1" });
    const before = listScanTargets(db, { ledger_id: l, status: "all" }).files.find((f) => f.path === "src/auth/login.ts");
    expect(before).toBeDefined();
    // A second mark by a different actor with a different assignee must not rewrite attribution.
    const m = markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "bob", assigned_to: "agent-2" });
    expect(m).toMatchObject({ marked_done: 0, already_done: 1 });
    const after = listScanTargets(db, { ledger_id: l, status: "all" }).files.find((f) => f.path === "src/auth/login.ts");
    expect(after).toMatchObject({ done_by: "alice", assigned_to: "agent-1", done_at: before?.done_at ?? null });
  });

  it("reports an untracked path in not_tracked without inserting it (no phantom coverage)", () => {
    const l = makeLedger();
    // src/ghost.ts does not exist and was never added; marking it must not create a done row.
    const m = markFilesScanned(db, { ledger_id: l, paths: ["src/ghost.ts"], actor_id: "orch" });
    expect(m).toEqual({ marked_done: 0, already_done: 0, remaining: 0, not_tracked: ["src/ghost.ts"] });
    expect(listScanTargets(db, { ledger_id: l, status: "all" }).total).toBe(0);
  });

  it("rejects a symlink whose target escapes the project", () => {
    const l = makeLedger();
    const outside = join(work, "outside.ts");
    writeFileSync(outside, "secret\n");
    symlinkSync(outside, join(project, "src/escape.ts"));
    const r = addScanTargets(db, { ledger_id: l, paths: ["src/escape.ts"], actor_id: "orch" });
    expect(r.added).toBe(0);
    expect(r.rejected).toEqual([{ path: "src/escape.ts", reason: "LOCATION_OUTSIDE_PROJECT" }]);
  });

  it("records the assignee, keeps it when omitted on a re-mark, and exposes it via filter", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/auth/token.ts"], actor_id: "orch", assigned_to: "agent-1" });
    // Re-mark without assigned_to must not clear the existing assignee.
    markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    const forAgent = listScanTargets(db, { ledger_id: l, assigned_to: "agent-1", status: "all" });
    expect(forAgent.files.map((f) => f.path)).toEqual(["src/auth/login.ts", "src/auth/token.ts"]);
    expect(forAgent.files).toHaveLength(2);
    expect(forAgent.files.map(({ path, done, assigned_to }) => ({ path, done, assigned_to }))
      .sort((a, b) => a.path.localeCompare(b.path)))
      .toEqual([
        { path: "src/auth/login.ts", done: true, assigned_to: "agent-1" },
        { path: "src/auth/token.ts", done: true, assigned_to: "agent-1" },
      ]);
  });

  it("reset returns done files to pending and clears the assignee; pending/unknown is a no-op", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch", assigned_to: "agent-1" });
    const r = resetScanFiles(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/auth/token.ts"] });
    expect(r).toEqual({ reset: 1, remaining: 6 }); // only the done file moved
    const back = listScanTargets(db, { ledger_id: l, status: "all" });
    const login = back.files.find((f) => f.path === "src/auth/login.ts");
    expect(login).toMatchObject({ done: false, done_at: null, assigned_to: null });
  });

  it("a file deleted after being added can still be marked done and reset", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    rmSync(join(project, "src/auth/login.ts")); // file disappears mid-audit
    // mark/reset key on the inventory path and must not re-require existence.
    expect(markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch", assigned_to: "agent-1" }))
      .toEqual({ marked_done: 1, already_done: 0, remaining: 0, not_tracked: [] });
    expect(resetScanFiles(db, { ledger_id: l, paths: ["src/auth/login.ts"] }))
      .toEqual({ reset: 1, remaining: 1 });
  });

  it("rejects mutations on a closed ledger but still lists", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    closeLedger(db, { ledger_id: l });
    expect(() => addScanTargets(db, { ledger_id: l, paths: ["src/auth/token.ts"], actor_id: "orch" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    expect(() => markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      }));
    expect(listScanTargets(db, { ledger_id: l, status: "all" }).total).toBe(1);
  });
});

describe("list_files", () => {
  it("keeps global counts, filtered totals, and page rows on one database snapshot", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    const second = openDb(dbPath);
    const hook = afterLedgerRead(db, () => {
      addScanTargets(second, { ledger_id: l, paths: ["src/auth/token.ts"], actor_id: "other" });
    });
    const during = (() => {
      try {
        return listScanTargets(db, { ledger_id: l, status: "pending" });
      } finally {
        hook.restore();
        second.close();
      }
    })();

    expect(hook.didFire()).toBe(true);
    expect(during).toMatchObject({
      total: 1,
      returned: 1,
      counts: { total: 1, done: 0, remaining: 1 },
    });
    expect(during.files.map(({ path }) => path)).toEqual(["src/auth/login.ts"]);
    expect(listScanTargets(db, { ledger_id: l, status: "pending" }).total).toBe(2);
  });

  it("filters by status with global coverage counts", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    markFilesScanned(db, { ledger_id: l, paths: ["src/auth/login.ts", "src/auth/token.ts"], actor_id: "orch" });
    const pending = listScanTargets(db, { ledger_id: l, status: "pending" });
    expect(pending.total).toBe(4);
    expect(pending.counts).toEqual({ total: 6, done: 2, remaining: 4 });
    expect(listScanTargets(db, { ledger_id: l, status: "done" }).total).toBe(2);
    expect(listScanTargets(db, { ledger_id: l, status: "all" }).total).toBe(6);
  });

  it("directory filter is recursive, slash-boundary correct, and wildcard-safe", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    // "src/auth" must not pull in the sibling "src/authentication".
    const auth = listScanTargets(db, { ledger_id: l, dir: "src/auth", status: "all" });
    expect(auth.files.map((f) => f.path)).toEqual(["src/auth/login.ts", "src/auth/token.ts"]);
    // The underscore in "src/a_b" is literal, not a LIKE wildcard, so "src/axb" is excluded.
    const ab = listScanTargets(db, { ledger_id: l, dir: "src/a_b", status: "all" });
    expect(ab.files.map((f) => f.path)).toEqual(["src/a_b/x.ts"]);
    // A directory with no tracked files returns nothing rather than erroring.
    expect(listScanTargets(db, { ledger_id: l, dir: "src/nonexistent", status: "all" }).total).toBe(0);
  });

  it("canonicalizes existing directory aliases and dot segments", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    symlinkSync(join(project, "src/auth"), join(project, "src/auth-alias"));

    const aliased = listScanTargets(db, { ledger_id: l, dir: "src/auth-alias", status: "all" });
    const dotted = listScanTargets(db, { ledger_id: l, dir: "src/billing/../auth", status: "all" });
    expect(aliased.files.map(({ path }) => path).sort()).toEqual(["src/auth/login.ts", "src/auth/token.ts"]);
    expect(dotted.files).toEqual(aliased.files);
    expect(listScanTargets(db, { ledger_id: l, dir: join(work, "outside"), status: "all" }).total).toBe(0);
  });

  it("rethrows non-location path errors from list_files directory filters", () => {
    const l = makeLedger();
    try {
      listScanTargets(db, { ledger_id: l, dir: 123 as unknown as string, status: "all" });
      expect.unreachable("non-string dir should fail");
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(/The .*path.*argument must be/);
    }
  });

  it("pages to exhaustion in path order with a filter-scoped cursor", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = listScanTargets(db, cursor === null
        ? { ledger_id: l, status: "all", limit: 2 }
        : { ledger_id: l, status: "all", limit: 2, cursor });
      expect(page.total).toBe(6);
      for (const f of page.files) seen.push(f.path);
      cursor = page.next_cursor;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(7);
    } while (cursor !== null);
    expect(seen).toEqual([...FILES].sort());
    expect(new Set(seen).size).toBe(6);
  });

  it("rejects a cursor reused with a different filter set", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: FILES, actor_id: "orch" });
    const first = listScanTargets(db, { ledger_id: l, status: "all", limit: 1 });
    expect(() => listScanTargets(db, { ledger_id: l, status: "pending", limit: 1, cursor: first.next_cursor as string }))
      .toThrowError(expect.objectContaining({
        code: "CURSOR_MISMATCH",
        message: "The list_files cursor does not match this ledger or filter set. Start a new page without a cursor.",
      }));
  });

  it("names the public tool when rejecting a malformed cursor", () => {
    const l = makeLedger();
    expect(() => listScanTargets(db, { ledger_id: l, cursor: "not-a-cursor" }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_CURSOR",
        message: "Invalid list_files cursor. Use the next_cursor returned by the previous page.",
      }));
  });

  it("rejects a cursor with an invalid list_files cursor shape", () => {
    const l = makeLedger();
    const malformedCursor = Buffer.from(JSON.stringify({ version: 1, ledger_id: l }), "utf8").toString("base64url");
    expect(() => listScanTargets(db, { ledger_id: l, cursor: malformedCursor }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_CURSOR",
        message: "Invalid list_files cursor. Use the next_cursor returned by the previous page.",
      }));
  });

  it("rejects a list_files cursor with a non-string after_path", () => {
    const l = makeLedger();
    addScanTargets(db, { ledger_id: l, paths: ["src/auth/login.ts"], actor_id: "orch" });
    const malformedCursor = Buffer.from(JSON.stringify({
      version: 1,
      ledger_id: l,
      scope: JSON.stringify({ status: "pending", dir: null, assigned_to: null }),
      after_path: 123,
    }), "utf8").toString("base64url");
    expect(() => listScanTargets(db, { ledger_id: l, cursor: malformedCursor }))
      .toThrowError(expect.objectContaining({
        code: "INVALID_CURSOR",
        message: "Invalid list_files cursor. Use the next_cursor returned by the previous page.",
      }));
  });
});
