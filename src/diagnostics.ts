import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openPrivateLog } from "./native-capture.js";
import { openLedgerDatabasePaths } from "./util.js";

export interface DiagnosticsContext {
  build?: { version?: string; commit?: string; built_at?: string };
  schema_version?: number;
  db_path?: string;
  requested_db_path?: string;
  client_name?: string;
  client_version?: string;
}

export interface DiagnosticEvent {
  event: string;
  stage?: string;
  incident_id?: string;
  request_id?: string | number;
  method?: string;
  tool?: string;
  ledger_id?: string;
  bug_id?: string;
  item_id?: string;
  list_id?: string;
  queue_id?: string;
  project_id?: string;
  field?: string;
  actor_id?: string;
  attachment_id?: string;
  elapsed_ms?: number;
  tracked_pending_count?: number;
  error?: unknown;
}

export interface DiagnosticsOptions {
  directory?: string;
  now?: () => Date;
  stderr?: (line: string) => void;
  /** Test seam. The default appender checks private targets and uses O_APPEND. */
  append?: (file: string, line: Buffer) => void;
}

type JsonValue = string | number | boolean | JsonRecord | JsonValue[];
type JsonRecord = { [key: string]: JsonValue };
const MAX_LINE_BYTES = 16 * 1024;

function read(value: unknown, key: string): unknown {
  try {
    if (value !== null && (typeof value === "object" || typeof value === "function")) {
      return Reflect.get(value, key);
    }
  } catch { /* An error with throwing accessors must not break the caller. */ }
  return undefined;
}

// Inspect only ten slots, never an untrusted iterator or serialization hook.
export function diagnosticCandidateLines(error: unknown): number[] | undefined {
  const candidates = read(error, "candidate_lines");
  try { if (!Array.isArray(candidates)) return undefined; }
  catch { return undefined; }
  const length = read(candidates, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return undefined;
  const result: number[] = [];
  for (let index = 0; index < Math.min(length, 10); index++) {
    const line = read(candidates, String(index));
    if (typeof line === "number" && Number.isSafeInteger(line) && line > 0) result.push(line);
  }
  return result;
}

// Only schema field labels and array positions are useful here, never issue
// messages, received values, unknown-key lists or arbitrary JSON properties.
export function diagnosticValidationIssues(value: unknown): { code: string; path: (string | number)[] }[] | undefined {
  try { if (!Array.isArray(value)) return undefined; }
  catch { return undefined; }
  const length = read(value, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return undefined;
  const result: { code: string; path: (string | number)[] }[] = [];
  for (let index = 0; index < Math.min(length, 10); index++) {
    const issue = read(value, String(index)), code = read(issue, "code"), path = read(issue, "path");
    if (typeof code !== "string" || !/^[a-z_]{1,64}$/.test(code)) continue;
    try { if (!Array.isArray(path)) continue; }
    catch { continue; }
    const count = read(path, "length");
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 8) continue;
    const clean: (string | number)[] = [];
    for (let part = 0; part < count; part++) {
      const label = read(path, String(part));
      if ((typeof label === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(label)) ||
          (typeof label === "number" && Number.isSafeInteger(label) && label >= 0)) clean.push(label);
      else break;
    }
    if (clean.length === count) result.push({ code, path: clean });
  }
  return result;
}

function text(target: JsonRecord, key: string, value: unknown, limit: number, state: { truncated: boolean }): void {
  if (typeof value !== "string") return;
  if (value.length > limit) {
    target[key] = `${value.slice(0, limit)}[truncated]`;
    state.truncated = true;
  } else {
    target[key] = value;
  }
}

function number(target: JsonRecord, key: string, value: unknown): void {
  if (typeof value === "number" && Number.isFinite(value)) target[key] = value;
}

function errorRecord(error: unknown, state: { truncated: boolean }): JsonRecord {
  const result: JsonRecord = {};
  for (const key of ["name", "code", "field", "retry", "ledger_id", "bug_id", "list_id", "item_id", "queue_id", "project_id", "attachment_id", "event_id"]) {
    text(result, key, read(error, key), 256, state);
  }
  number(result, "code", read(error, "code"));
  const message = read(error, "message") ?? read(error, "error");
  text(result, "message", message, 2048, state);
  for (const key of ["event_id", "current_line_count", "start_line", "end_line"]) {
    number(result, key, read(error, key));
  }
  const candidateLines = diagnosticCandidateLines(error);
  if (candidateLines !== undefined) result.candidate_lines = candidateLines;
  for (const key of ["expected_revision", "current_revision"]) {
    const value = read(error, key);
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) result[key] = value;
  }
  const validationStage = read(error, "validation_stage");
  if (validationStage === "input" || validationStage === "output") result.validation_stage = validationStage;
  const issues = diagnosticValidationIssues(read(error, "validation_issues"));
  if (issues !== undefined) result.validation_issues = issues;
  if (error instanceof Error) text(result, "stack", read(error, "stack"), 4096, state);
  if (typeof error === "string") text(result, "message", error, 2048, state);
  else if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    text(result, "message", String(error), 256, state);
  }
  if (Object.keys(result).length === 0) result.message = "Non-Error value thrown.";
  return result;
}

function lineBuffer(record: JsonRecord): Buffer {
  let line = Buffer.from(`${JSON.stringify(record)}\n`);
  // All values were copied from a fixed allowlist. Shrinking these fresh objects
  // cannot invoke toJSON or accessors from a request or thrown object.
  for (let limit = 1024; line.length > MAX_LINE_BYTES; limit = Math.floor(limit / 2)) {
    record.truncated = true;
    const shrink = (value: JsonValue): JsonValue => {
      if (typeof value === "string" && value.length > limit) return `${value.slice(0, limit)}[truncated]`;
      if (Array.isArray(value)) return value.map(shrink);
      if (typeof value === "object") {
        for (const [key, child] of Object.entries(value)) value[key] = shrink(child);
      }
      return value;
    };
    shrink(record);
    line = Buffer.from(`${JSON.stringify(record)}\n`);
  }
  return line;
}

function requirePrivate(stat: BigIntStats, directory: boolean): void {
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) || (stat.mode & 0o077n) !== 0n ||
      (process.getuid !== undefined && stat.uid !== BigInt(process.getuid()))) {
    throw Object.assign(new Error("Diagnostic target must be private and owned by this user."), { code: "UNSAFE_LOG_TARGET" });
  }
}

function appendPrivate(file: string, line: Buffer): void {
  const directory = dirname(file);
  let inspected: BigIntStats;
  try {
    inspected = lstatSync(directory, { bigint: true });
  } catch (error) {
    if (read(error, "code") !== "ENOENT") throw error;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    inspected = lstatSync(directory, { bigint: true });
  }
  requirePrivate(inspected, true);
  // Older releases allowed a database to occupy a monthly log path. Even
  // closing a second descriptor for an active database releases SQLite locks.
  const prior = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (prior) {
    requirePrivate(prior, false);
    if (openLedgerDatabasePaths.has(realpathSync.native(file))) {
      throw Object.assign(new Error("Diagnostic target is an open database."), { code: "UNSAFE_LOG_TARGET" });
    }
  }
  const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(directoryFd, { bigint: true });
    requirePrivate(opened, true);
    if (opened.dev !== inspected.dev || opened.ino !== inspected.ino) {
      throw Object.assign(new Error("Diagnostic directory changed during opening."), { code: "UNSAFE_LOG_TARGET" });
    }
    const fd = openPrivateLog(directoryFd, basename(file));
    try {
      const target = fstatSync(fd, { bigint: true });
      requirePrivate(target, false);
      if (target.size >= 16n) {
        // The private append handle is write-only. Inspect the same file before appending.
        const reader = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const current = fstatSync(reader, { bigint: true });
          const header = Buffer.alloc(16);
          if (current.dev !== target.dev || current.ino !== target.ino ||
              readSync(reader, header, 0, 16, 0) !== 16 || header.toString("latin1") === "SQLite format 3\0") {
            throw Object.assign(new Error("Cannot verify diagnostic target."), { code: "UNSAFE_LOG_TARGET" });
          }
        } finally { closeSync(reader); }
      }
      // One bounded Node write minimizes interleaving. libuv can internally retry
      // short writes; intact JSON records are not guaranteed after I/O failures.
      if (writeSync(fd, line) !== line.length) {
        throw Object.assign(new Error("Incomplete diagnostic append."), { code: "SHORT_LOG_WRITE" });
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(directoryFd);
  }
}

/**
 * Best-effort monthly JSONL diagnostics. Reads context at record time, so the
 * caller can set db_path after database selection. Unknown properties and full
 * request payloads are omitted; error text may itself contain user input.
 * Logging failures never escape record(). There is no retention or fsync policy.
 */
export function createDiagnostics(context: DiagnosticsContext, options: DiagnosticsOptions = {}): {
  record(event: DiagnosticEvent): void;
} {
  let instance = `${process.pid}-${Date.now()}`;
  let sequence = 0;
  try { instance = randomUUID(); } catch { /* Logging does not require entropy. */ }
  return {
    record(event): void {
      try {
        const now = (options.now ?? (() => new Date()))();
        const timestamp = now.toISOString();
        const state = { truncated: false };
        const record: JsonRecord = { timestamp, process_instance: instance, pid: process.pid, incident_id: `${instance}:${++sequence}` };
        for (const key of ["event", "stage", "incident_id", "method", "tool", "ledger_id", "bug_id", "item_id", "list_id", "queue_id", "project_id", "field", "actor_id", "attachment_id"]) {
          text(record, key, read(event, key), 256, state);
        }
        const requestId = read(event, "request_id");
        if (typeof requestId === "number") number(record, "request_id", requestId);
        else text(record, "request_id", requestId, 256, state);
        number(record, "schema_version", read(context, "schema_version"));
        for (const key of ["client_name", "client_version"]) text(record, key, read(context, key), 256, state);
        for (const key of ["elapsed_ms", "tracked_pending_count"]) {
          const value = read(event, key);
          if (typeof value === "number" && Number.isFinite(value) && value >= 0 &&
              (key !== "tracked_pending_count" || Number.isSafeInteger(value))) record[key] = value;
        }
        const directory = options.directory ?? join(homedir(), ".ledger", "logs");
        const file = join(directory, `ledger-${timestamp.slice(0, 7)}.jsonl`);
        for (const key of ["db_path", "requested_db_path"]) {
          // Startup can fail before the requested database exists. Do not
          // create a diagnostic log in its place while reporting that failure.
          const path = read(context, key);
          if (typeof path === "string" && path.length === file.length && path.toLowerCase() === file.toLowerCase()) {
            throw Object.assign(new Error("Diagnostic path matches the requested database."), { code: "UNSAFE_LOG_TARGET" });
          }
          text(record, key, path, 2048, state);
        }
        const build: JsonRecord = {};
        for (const key of ["version", "commit", "built_at"]) text(build, key, read(read(context, "build"), key), 256, state);
        if (Object.keys(build).length !== 0) record.build = build;
        const error = read(event, "error");
        if (error !== undefined) record.error = errorRecord(error, state);
        if (state.truncated) record.truncated = true;
        (options.append ?? appendPrivate)(file, lineBuffer(record));
      } catch (error) {
        try {
          const code = read(error, "code");
          const label = typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : "LOG_WRITE_FAILED";
          (options.stderr ?? ((line) => { writeSync(process.stderr.fd, line); }))(`ledger diagnostics: ${label}; entry not recorded.\n`);
        } catch { /* A broken stderr must not replace the original tool result. */ }
      }
    },
  };
}
