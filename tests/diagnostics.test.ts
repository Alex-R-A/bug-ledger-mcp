import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb } from "../src/db.js";
import { createDiagnostics } from "../src/diagnostics.js";
import * as nativeCapture from "../src/native-capture.js";

let work: string;
let directory: string;
const fixed = () => new Date("2026-10-25T20:00:00.000Z");
const filename = () => join(directory, "ledger-2026-10.jsonl");
const records = () => readFileSync(filename(), "utf8").trim().split("\n").map((line) => JSON.parse(line));

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-diagnostics-"));
  directory = join(work, "private", "logs");
});
afterEach(() => { rmSync(work, { recursive: true, force: true }); });

describe("monthly JSONL diagnostics", () => {
  it("does not create a log at the requested database path on startup failure", () => {
    const errors: string[] = [];
    for (const context of [{ requested_db_path: filename() }, { db_path: filename().toUpperCase() }]) {
      createDiagnostics(context, { directory, now: fixed, stderr: line => errors.push(line) })
        .record({ event: "uncaught_exception", stage: "startup" });
    }
    expect(errors).toEqual(Array(2).fill("ledger diagnostics: UNSAFE_LOG_TARGET; entry not recorded.\n"));
    expect(existsSync(directory)).toBe(false);
  });

  it("leaves an active or closed Ledger database at a monthly log path untouched", () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const errors: string[] = [];
    const log = createDiagnostics({}, { directory, now: fixed, stderr: line => errors.push(line) });
    const open = vi.spyOn(nativeCapture, "openPrivateLog");
    try {
      const db = openDb(filename());
      try {
        log.record({ event: "tool_error" });
        expect(errors).toHaveLength(1);
        // Even opening and closing another descriptor can drop SQLite's locks.
        expect(open).not.toHaveBeenCalled();
        expect(db.pragma("quick_check", { simple: true })).toBe("ok");
      } finally { db.close(); }
      const before = readFileSync(filename());
      expect(before.subarray(0, 16).toString()).toBe("SQLite format 3\0");
      log.record({ event: "tool_error" });
      expect(open).toHaveBeenCalledOnce();
      expect(errors).toEqual(Array(2).fill("ledger diagnostics: UNSAFE_LOG_TARGET; entry not recorded.\n"));
      expect(readFileSync(filename())).toEqual(before);
    } finally { open.mockRestore(); }
  });

  it("appends private attributed records without retaining arguments or arbitrary payloads", () => {
    const context = { schema_version: 15, build: { version: "test", commit: "fixture", built_at: "then" }, db_path: "/fixture/shared.db" };
    const log = createDiagnostics(context, { directory, now: fixed });
    const event = {
      event: "tool_error", request_id: 3, tool: "report_bug", ledger_id: "L-test", bug_id: "B-REVIEW-001",
      arguments: { evidence: "DO_NOT_COPY_ARGUMENTS" },
      error: { code: "LOCATION_RANGE_INVALID", error: "Out of bounds", field: "location", retry: "after_refresh", current_line_count: 21, evidence: "DO_NOT_COPY_EVIDENCE" },
    };
    log.record(event);
    context.db_path = "/fixture/updated-selection.db";
    log.record({ event: "rpc_error", error: { code: -32602, message: "Invalid request" } });
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(filename()).mode & 0o777).toBe(0o600);
    const rows = records();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      timestamp: fixed().toISOString(), pid: process.pid, schema_version: 15,
      db_path: "/fixture/shared.db", request_id: 3, tool: "report_bug", ledger_id: "L-test",
      bug_id: "B-REVIEW-001", error: { code: "LOCATION_RANGE_INVALID", message: "Out of bounds", field: "location", retry: "after_refresh", current_line_count: 21 },
    });
    expect(rows[1]).toMatchObject({ db_path: context.db_path, error: { code: -32602, message: "Invalid request" } });
    expect(rows[0].process_instance).toBe(rows[1].process_instance);
    expect(rows[0].incident_id).not.toBe(rows[1].incident_id);
    expect(readFileSync(filename(), "utf8")).not.toMatch(/DO_NOT_COPY/);
  });

  it("bounds queue and project IDs while omitting private fields and non-string IDs", () => {
    const queueId = "Q-" + "q".repeat(300), projectId = "P-" + "p".repeat(300);
    const log = createDiagnostics({}, { directory, now: fixed });
    const event = { event: "tool_error", queue_id: queueId, project_id: projectId,
      private_extra: "DO_NOT_COPY_PRIVATE", arguments: { payload: "DO_NOT_COPY_ARGUMENTS" },
      error: { code: "QUEUE_NOT_FOUND", queue_id: queueId, project_id: projectId,
        private_extra: "DO_NOT_COPY_ERROR", payload: { content: "DO_NOT_COPY_CONTENT" } } };
    log.record(event);
    const first = records()[0], boundedQueue = queueId.slice(0, 256) + "[truncated]", boundedProject = projectId.slice(0, 256) + "[truncated]";
    expect(first).toMatchObject({ queue_id: boundedQueue, project_id: boundedProject, truncated: true,
      error: { code: "QUEUE_NOT_FOUND", queue_id: boundedQueue, project_id: boundedProject } });
    log.record({ event: "tool_error", error: { code: "QUEUE_NOT_FOUND", queue_id: {}, project_id: 42 } });
    const second = records()[1];
    expect(second).not.toHaveProperty("queue_id"); expect(second).not.toHaveProperty("project_id");
    expect(second.error).toEqual({ code: "QUEUE_NOT_FOUND" });
    expect(readFileSync(filename(), "utf8")).not.toContain("DO_NOT_COPY");
  });

  it.each([
    ["2026-10-31T23:59:59.999Z", "2026-10-31T20:00:00-04:00", "ledger-2026-10.jsonl", "ledger-2026-11.jsonl"],
    ["2026-12-31T23:59:59.999Z", "2026-12-31T20:00:00-04:00", "ledger-2026-12.jsonl", "ledger-2027-01.jsonl"],
  ])("selects each file from its UTC month across %s", (first, second, oldFile, newFile) => {
    const times = [new Date(first), new Date(second)];
    const log = createDiagnostics({}, { directory, now: () => times.shift()! });
    log.record({ event: "first" });
    const original = readFileSync(join(directory, oldFile));
    log.record({ event: "second" });
    expect(readdirSync(directory).sort()).toEqual([oldFile, newFile].sort());
    expect(readFileSync(join(directory, oldFile))).toEqual(original);
    expect(JSON.parse(readFileSync(join(directory, newFile), "utf8")).event).toBe("second");
  });

  it("bounds final UTF-8 JSON bytes, including escaped controls and supplementary characters", () => {
    const wide = (String.fromCodePoint(0x10400) + String.fromCharCode(1)).repeat(12000);
    const log = createDiagnostics({ db_path: wide, requested_db_path: wide, build: { version: wide, commit: wide, built_at: wide } }, { directory, now: fixed });
    log.record({ event: wide, stage: wide, tool: wide, ledger_id: wide, bug_id: wide, item_id: wide, list_id: wide, request_id: wide,
      method: wide, field: wide, error: Object.assign(new Error(wide), { code: wide, field: wide, retry: wide }) });
    const bytes = readFileSync(filename());
    expect(bytes.length).toBeLessThanOrEqual(16 * 1024);
    expect(bytes.at(-1)).toBe(10);
    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ truncated: true, event: expect.any(String) });
  });

  it("keeps bounded client, request and validation context without copying issue payloads", () => {
    const issues = Array.from({ length: 11 }, (_, index) => ({ code: "too_big", path: ["references", index, "bug_id"],
      message: "DO_NOT_LOG_ISSUE_MESSAGE", input: "DO_NOT_LOG_VALUE", keys: ["DO_NOT_LOG_KEYS"] }));
    Object.defineProperty(issues, "toJSON", { value() { throw new Error("must not serialize original issues"); } });
    Object.defineProperty(issues[0].path, "toJSON", { value() { throw new Error("must not serialize original path"); } });
    const context = { client_name: "fixture-client", client_version: "1", extra: "DO_NOT_LOG_CLIENT_EXTRA" };
    const log = createDiagnostics(context, { directory, now: fixed });
    log.record({ event: "tool_error", actor_id: "finder", attachment_id: "A-fixture", elapsed_ms: 12.5,
      tracked_pending_count: 2, error: { validation_stage: "input", validation_issues: issues,
        expected_revision: Number.MAX_SAFE_INTEGER + 1, current_revision: 3 } });
    issues[0].path[0] = "changed";
    expect(records()[0]).toMatchObject({ client_name: "fixture-client", client_version: "1", actor_id: "finder", attachment_id: "A-fixture",
      elapsed_ms: 12.5, tracked_pending_count: 2, error: { validation_stage: "input", current_revision: 3,
        validation_issues: Array.from({ length: 10 }, (_, index) => ({ code: "too_big", path: ["references", index, "bug_id"] })) } });
    expect(records()[0].error).not.toHaveProperty("expected_revision");
    expect(readFileSync(filename(), "utf8")).not.toContain("DO_NOT_LOG");
  });

  it("sanitizes malformed validation summaries and bounds hostile array inspection", () => {
    const seen: PropertyKey[] = [];
    const issues = new Proxy([], { get(_target, key) {
      seen.push(key);
      if (key === "length") return Number.MAX_SAFE_INTEGER;
      if (key === "0") throw new Error("unreadable issue");
      if (key === "1") return { code: "invalid_type", path: ["x", {}] };
      if (key === "2") return { code: "invalid_type", path: ["x".repeat(65)] };
      if (key === "3") return { code: "invalid_type", path: Array.from({ length: 9 }, () => "x") };
      if (key === "4") return { code: "invalid_type", path: [Number.MAX_SAFE_INTEGER + 1] };
      if (key === "5") return { get code() { throw new Error("unreadable code"); }, path: [] };
      return { code: "invalid_type", path: ["items", 0, "content"] };
    } });
    const log = createDiagnostics({}, { directory, now: fixed });
    log.record({ event: "tool_error", elapsed_ms: -1, tracked_pending_count: 1.5,
      error: { message: "kept", validation_stage: "private", validation_issues: issues, expected_revision: 0, current_revision: "private" } });
    expect(seen).toEqual(["length", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    expect(records()[0].error).toEqual({ message: "kept", validation_issues: Array.from({ length: 4 }, () => ({ code: "invalid_type", path: ["items", 0, "content"] })) });
    expect(records()[0]).not.toHaveProperty("elapsed_ms"); expect(records()[0]).not.toHaveProperty("tracked_pending_count");
    const revoked = Proxy.revocable([], {}); revoked.revoke();
    for (const validation_issues of [revoked.proxy, null, {}, "private"]) {
      log.record({ event: "tool_error", error: { message: "kept", validation_issues } });
      expect(records().at(-1).error).toEqual({ message: "kept" });
    }
  });

  it("bounds expanded client and issue context within the existing UTF-8 record cap", () => {
    const wide = (String.fromCodePoint(0x10400) + String.fromCharCode(1)).repeat(12000);
    createDiagnostics({ client_name: wide, client_version: wide, db_path: wide, requested_db_path: wide,
      build: { version: wide, commit: wide, built_at: wide } }, { directory, now: fixed }).record({
      event: wide, stage: wide, tool: wide, actor_id: wide, attachment_id: wide, ledger_id: wide, bug_id: wide,
      item_id: wide, list_id: wide, request_id: wide, method: wide, field: wide,
      error: { message: wide, validation_stage: "input", validation_issues: Array.from({ length: 11 }, () => ({
        code: "invalid_type", path: Array.from({ length: 8 }, () => "x".repeat(64)),
      })) },
    });
    const bytes = readFileSync(filename());
    expect(bytes.length).toBeLessThanOrEqual(16 * 1024);
    const record = JSON.parse(bytes.toString());
    expect(record.truncated).toBe(true); expect(record.error.validation_issues).toHaveLength(10);
  });

  it("copies only bounded positive candidate line numbers into private error records", () => {
    const candidates: unknown[] = [2, 2, 0, -1, 1.5, "DO_NOT_LOG_CANDIDATE_TEXT", null, Number.MAX_SAFE_INTEGER, 9, 12, 14];
    const log = createDiagnostics({}, { directory, now: fixed });
    log.record({ event: "tool_error", error: {
      code: "LOCATION_SNIPPET_AMBIGUOUS", message: "Choose a candidate line.", candidate_lines: candidates,
      evidence: "DO_NOT_LOG_EVIDENCE", arguments: { snippet: "DO_NOT_LOG_SNIPPET" },
    } });
    candidates[0] = 1000;
    expect(records()[0].error).toEqual({
      code: "LOCATION_SNIPPET_AMBIGUOUS", message: "Choose a candidate line.", candidate_lines: [2, 2, Number.MAX_SAFE_INTEGER, 9, 12],
    });
    expect(readFileSync(filename(), "utf8")).not.toContain("DO_NOT_LOG");
    expect(statSync(filename()).mode & 0o777).toBe(0o600);
  });

  it("bounds candidate inspection without invoking iterators, coercion or serialization hooks", () => {
    const accessed: PropertyKey[] = [];
    const candidates = new Proxy([], { get(_target, key) {
      accessed.push(key);
      if (key === "length") return Number.MAX_SAFE_INTEGER;
      if (key === "3") throw new Error("unreadable candidate");
      if (key === "4") return { valueOf() { throw new Error("must not coerce"); }, toJSON() { throw new Error("must not serialize"); } };
      if (typeof key === "string" && /^\d+$/.test(key)) return Number(key) + 1;
      throw new Error("must not read arbitrary array properties");
    } });
    createDiagnostics({}, { directory, now: fixed }).record({ event: "tool_error", error: { message: "bounded", candidate_lines: candidates } });
    expect(records()[0].error.candidate_lines).toEqual([1, 2, 3, 6, 7, 8, 9, 10]);
    expect(accessed).toEqual(["length", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  it("omits unusable candidate arrays while preserving the remaining error and log entry", () => {
    const revoked = Proxy.revocable([], {}); revoked.revoke();
    const log = createDiagnostics({}, { directory, now: fixed });
    for (const candidate_lines of [undefined, null, "private", {}, revoked.proxy,
      new Proxy([], { get() { throw new Error("length unavailable"); } })]) {
      expect(() => log.record({ event: "tool_error", error: { message: "kept", candidate_lines } })).not.toThrow();
    }
    log.record({ event: "tool_error", error: { message: "kept", get candidate_lines() { throw new Error("unavailable"); } } });
    expect(records()).toHaveLength(7);
    for (const row of records()) expect(row.error).toEqual({ message: "kept" });
  });

  it("retains candidate numbers when a large record must shrink to the UTF-8 line cap", () => {
    const wide = (String.fromCodePoint(0x10400) + String.fromCharCode(1)).repeat(12000);
    createDiagnostics({ db_path: wide, requested_db_path: wide, build: { version: wide, commit: wide, built_at: wide } }, { directory, now: fixed })
      .record({ event: wide, stage: wide, tool: wide, ledger_id: wide, bug_id: wide, item_id: wide, list_id: wide,
        request_id: wide, method: wide, field: wide,
        error: Object.assign(new Error(wide), { candidate_lines: Array.from({ length: 100 }, () => Number.MAX_SAFE_INTEGER) }) });
    const bytes = readFileSync(filename());
    expect(bytes.length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ truncated: true,
      error: { candidate_lines: Array.from({ length: 10 }, () => Number.MAX_SAFE_INTEGER) } });
  });

  it("ignores throwing accessors and toJSON without replacing the caller's result", () => {
    const error = { get message(): never { throw new Error("accessor unavailable"); }, error: "Fallback error", toJSON(): never { throw new Error("must not serialize"); } };
    const log = createDiagnostics({}, { directory, now: fixed });
    expect(() => log.record({ event: "tool_error", error })).not.toThrow();
    expect(records()[0].error.message).toBe("Fallback error");
    const bad = createDiagnostics({}, { directory, now: fixed, append: () => { throw Object.assign(new Error("private path"), { code: "ENOSPC" }); }, stderr: () => { throw new Error("stderr unavailable"); } });
    const result = { committed: true };
    expect(() => { bad.record({ event: "send_error", error }); return result; }).not.toThrow();
    expect(result).toEqual({ committed: true });
  });

  it("reports a bounded fallback for a disk error without leaking its message", () => {
    const stderr: string[] = [];
    const log = createDiagnostics({}, { directory, now: fixed,
      append: () => { throw Object.assign(new Error("DO_NOT_PRINT_PRIVATE_PATH"), { code: "ENOSPC" }); },
      stderr: (line) => { stderr.push(line); },
    });
    log.record({ event: "tool_error", error: new Error("original failure") });
    expect(stderr).toEqual(["ledger diagnostics: ENOSPC; entry not recorded.\n"]);
    expect(existsSync(directory)).toBe(false);
  });

  it("closes a descriptor after an incomplete append and preserves the original error", () => {
    const original = fs.writeSync;
    let descriptor: number | undefined;
    fs.writeSync = ((fd: number, buffer: Buffer) => { descriptor = fd; return buffer.length - 1; }) as typeof fs.writeSync;
    syncBuiltinESMExports();
    const stderr: string[] = [];
    try {
      const log = createDiagnostics({}, { directory, now: fixed, stderr: (line) => { stderr.push(line); } });
      expect(() => log.record({ event: "tool_error" })).not.toThrow();
      expect(stderr).toEqual(["ledger diagnostics: SHORT_LOG_WRITE; entry not recorded.\n"]);
      expect(descriptor).toBeTypeOf("number");
      expect(() => fs.fstatSync(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
    } finally {
      fs.writeSync = original;
      syncBuiltinESMExports();
    }
  });

  it.each(["directory-symlink", "file-symlink", "file-hardlink", "insecure-directory", "insecure-file", "nonregular-file"])("refuses an unsafe %s without changing the existing target", (kind) => {
    const target = join(work, "existing-target");
    writeFileSync(target, "valuable existing bytes", { mode: 0o600 });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (kind === "directory-symlink") {
      rmSync(directory, { recursive: true }); mkdirSync(join(work, "other-logs"), { mode: 0o700 }); symlinkSync(join(work, "other-logs"), directory);
    } else if (kind === "file-symlink") symlinkSync(target, filename());
    else if (kind === "file-hardlink") linkSync(target, filename());
    else if (kind === "insecure-directory") chmodSync(directory, 0o750);
    else if (kind === "insecure-file") { writeFileSync(filename(), "private log", { mode: 0o640 }); chmodSync(filename(), 0o640); }
    else mkdirSync(filename(), { mode: 0o700 });
    const stderr: string[] = [];
    const log = createDiagnostics({}, { directory, now: fixed, stderr: (line) => { stderr.push(line); } });
    expect(() => log.record({ event: "tool_error" })).not.toThrow();
    expect(stderr).toHaveLength(1);
    expect(readFileSync(target, "utf8")).toBe("valuable existing bytes");
    if (kind === "insecure-file") expect(readFileSync(filename(), "utf8")).toBe("private log");
    if (kind === "insecure-directory") expect(statSync(directory).mode & 0o777).toBe(0o750);
  });

  it("retains a partial existing line rather than repairing or truncating the shared file", () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(filename(), "partial prior record", { mode: 0o600 });
    createDiagnostics({}, { directory, now: fixed }).record({ event: "next" });
    expect(readFileSync(filename(), "utf8").startsWith("partial prior record")).toBe(true);
  });

  it("appends inside the opened directory if its pathname is replaced", () => {
    const other = join(work, "other");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(other, { mode: 0o700 });
    const victim = join(other, "ledger-2026-10.jsonl");
    writeFileSync(victim, "unrelated private data\n", { mode: 0o600 });
    const original = fs.openSync;
    let swapped = false;
    fs.openSync = ((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      const fd = original(path, flags, mode);
      if (path === directory && !swapped) {
        swapped = true;
        fs.renameSync(directory, directory + ".held");
        fs.symlinkSync(other, directory);
      }
      return fd;
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const stderr: string[] = [];
      createDiagnostics({}, { directory, now: fixed, stderr: line => { stderr.push(line); } }).record({ event: "race" });
      expect(swapped).toBe(true);
      expect(stderr).toEqual([]);
      expect(readFileSync(victim, "utf8")).toBe("unrelated private data\n");
      expect(JSON.parse(readFileSync(join(directory + ".held", "ledger-2026-10.jsonl"), "utf8")).event).toBe("race");
    } finally {
      fs.openSync = original;
      syncBuiltinESMExports();
      if (swapped) { fs.unlinkSync(directory); fs.renameSync(directory + ".held", directory); }
    }
  });

  it("appends complete normal records from independent processes", async () => {
    const module = join(process.cwd(), "dist", "diagnostics.js");
    const code = `import { createDiagnostics } from ${JSON.stringify(pathToFileURL(module).href)};
const log = createDiagnostics({}, { directory: process.argv[1], now: () => new Date('2026-10-25T20:00:00Z') });
for (let i=0; i<100; i++) log.record({event:'tool_error',request_id:process.argv[2]+':'+i,error:{code:'FIXTURE',message:'normal append'}});`;
    const children = Array.from({ length: 8 }, (_, i) => spawn(process.execPath, ["--input-type=module", "-e", code, directory, String(i)], { env: { ...process.env, HOME: work }, stdio: ["ignore", "ignore", "pipe"] }));
    try {
      await Promise.all(children.map((child) => new Promise<void>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", (status) => status === 0 && stderr === "" ? resolve() : reject(new Error(`append child ${status}: ${stderr}`)));
      })));
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
    const rows = records();
    expect(rows).toHaveLength(800);
    expect(new Set(rows.map((row) => row.request_id)).size).toBe(800);
    expect(new Set(rows.map((row) => row.process_instance)).size).toBe(8);
  }, 15000);
});
