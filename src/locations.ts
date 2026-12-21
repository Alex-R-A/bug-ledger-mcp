import { closeSync, existsSync, fstatSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { LedgerError, MAX_FIELD_CHARS, openLedgerDatabasePaths } from "./util.js";
import { openCapturedSource } from "./native-capture.js";
import type { Db } from "./db.js";

export const ABSOLUTE_LOCATION_SQL = "ledger_absolute_location(l.repo_path,loc.path)";
const locationPathConnections = new WeakSet<Db>();
export function registerLocationPath(db: Db): void {
  if (locationPathConnections.has(db)) return;
  db.function("ledger_absolute_location", { deterministic: true }, (root: unknown, path: unknown) =>
    typeof root === "string" && typeof path === "string" ? resolve(root, path) : null);
  locationPathConnections.add(db);
}

export const EXCERPT_LINE_LIMIT = 50;
export const SOURCE_FILE_LIMIT_BYTES = 16 * 1024 * 1024;

export interface LocationInput {
  path: string;
  start_line: number;
  end_line?: number;
  metadata_only?: true;
}

export type LocationAnchorInput =
  | LocationInput
  | { path: string; snippet: string };

export interface CapturedLocation {
  path: string; // project-relative
  start_line: number;
  end_line: number;
  excerpt: string;
  truncated: boolean;
  content_hash: string; // hash of the full start..end range, for drift (not the truncated excerpt)
  file_hash?: string; // SHA-256 of the complete raw file bytes at capture time
  metadata_only?: true;
}

function containedRelative(root: string, candidate: string): string | null {
  const rel = relative(root, candidate);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel;
}

// Preserve out-of-repository historical paths while unifying equivalent
// absolute and relative paths that identify a file inside the repository.
export function recordedRelativePath(root: string, path: string): string {
  const absolute = resolve(root, path), relativePath = containedRelative(root, absolute);
  return relativePath === null ? absolute : relativePath.split(sep).join("/");
}

// Validate and canonicalize a project path: accept absolute or project-relative,
// require the existing target to resolve inside the physical project root, and
// require it to be a regular file. Retain root/file identities so the later
// kernel-constrained open can reject replacements before any file bytes are read.
interface ResolvedProjectFile {
  path: string;
  realRoot: string;
  rootStat: BigIntStats;
  realFile: string;
  stat: BigIntStats;
}

const ROOT_ERRORS = ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"];

export function requireProjectRoot(projectPath: string) {
  let code = "ENOTDIR";
  try {
    const realRoot = realpathSync.native(projectPath);
    const rootStat = statSync(realRoot, { bigint: true });
    if (rootStat.isDirectory()) return { realRoot, rootStat };
  } catch (error) {
    code = (error as NodeJS.ErrnoException).code ?? "";
    if (!ROOT_ERRORS.includes(code)) throw error;
  }
  throw new LedgerError("The ledger's repo_path is unavailable. Restore access to the recorded checkout or use find_ledgers without dir to check the ledger ID.", {
    code, field: "repo_path", retry: "manual_decision", extra: { repo_path: projectPath, suggested_tools: ["find_ledgers"] },
  });
}

function resolveProjectFile(projectPath: string, inputPath: string): ResolvedProjectFile {
  if (projectPath.includes("\0") || inputPath.includes("\0")) {
    throw new LedgerError("Source paths must not contain NUL bytes.", {
      code: "LOCATION_PATH_INVALID", field: "location.path",
    });
  }
  // Native resolution must see the original components. A parent traversal
  // after a symlink refers to the target's parent.
  const abs = isAbsolute(inputPath) ? inputPath : `${projectPath}${sep}${inputPath}`;
  const lexicalRel = containedRelative(projectPath, abs);
  const exists = existsSync(abs);
  const { realRoot, rootStat } = requireProjectRoot(projectPath);
  if (!exists) {
    if (lexicalRel == null) {
      throw new LedgerError(`Path is outside the project root: "${inputPath}"`, {
        code: "LOCATION_OUTSIDE_PROJECT",
        extra: { repo_path: projectPath },
        example: { path: "src/example.ts" },
      });
    }
    throw new LedgerError(`File does not exist under the project: "${lexicalRel}"`, {
      code: "LOCATION_FILE_MISSING",
      extra: { repo_path: projectPath },
    });
  }
  try {
    const realFile = realpathSync.native(abs);
    const canonicalRel = containedRelative(realRoot, realFile);
    if (canonicalRel == null) {
      throw new LedgerError(`Path resolves outside the project root: "${inputPath}"`, {
        code: "LOCATION_OUTSIDE_PROJECT",
        extra: { repo_path: projectPath },
        example: { path: "src/example.ts" },
      });
    }
    const stat = statSync(realFile, { bigint: true });
    if (!stat.isFile()) {
      throw new LedgerError(`Path is not a file: "${canonicalRel}". Locations must point at a file, not a directory.`, {
        code: "LOCATION_NOT_FILE",
        example: { path: "src/example.ts", start_line: 10 },
      });
    }
    return { path: canonicalRel.split(sep).join("/"), realRoot, rootStat, realFile, stat };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw sourceChanged(lexicalRel ?? inputPath);
    }
    throw error;
  }
}

function sourceChanged(path: string): LedgerError {
  return new LedgerError("Source file changed while capturing this report. Re-read the file and resubmit the report.", {
    code: "LOCATION_CHANGED_DURING_CAPTURE", field: "location.path", retry: "after_refresh",
    extra: { path },
  });
}

function sameFile(path: string, target: BigIntStats): boolean {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.dev === target.dev && stat.ino === target.ino;
  } catch { return false; }
}

export function refuseOpenDatabase(path: string, target: BigIntStats, use: "location" | "attachment" = "location"): void {
  for (const database of openLedgerDatabasePaths.keys()) {
    if (["", "-wal", "-shm", "-journal"].some(suffix => sameFile(database + suffix, target))) {
      throw new LedgerError(`"${path}" is a database file Ledger has open. Reading it here would release Ledger's SQLite locks, so it cannot be ${use === "location" ? "a bug location" : "an attachment"}.`, {
        code: use === "location" ? "LOCATION_IS_LEDGER_DATABASE" : "ATTACHMENT_IS_LEDGER_DATABASE",
        field: use === "location" ? "location.path" : "path", extra: { path },
      });
    }
  }
}

function readValidatedFile({ path, realRoot, rootStat, stat: expected }: ResolvedProjectFile): Buffer {
  refuseOpenDatabase(path, expected);
  let fd: number;
  try {
    // The native helper pins the root and constrains every path component in the
    // kernel. It opens nonblocking, so a substituted FIFO cannot block inspection.
    fd = openCapturedSource(realRoot, path, rootStat.dev, rootStat.ino);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "NATIVE_CAPTURE_CHANGED") throw sourceChanged(path);
    throw error;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) throw sourceChanged(path);
    if (opened.size > SOURCE_FILE_LIMIT_BYTES) {
      throw new LedgerError("Source file grew beyond the supported byte limit during capture.", {
        code: "LOCATION_SOURCE_TOO_LARGE", field: "location.path",
        extra: { source_bytes: Number(opened.size), source_limit_bytes: SOURCE_FILE_LIMIT_BYTES },
      });
    }
    // Size the first allocation from the inspected file, then read growth in
    // bounded chunks. One extra byte distinguishes an exact-limit file from an
    // oversized one without allowing a concurrent writer to expand the budget.
    const chunks: Buffer[] = [];
    let total = 0;
    let chunkSize = Number(opened.size) + 1;
    while (total <= SOURCE_FILE_LIMIT_BYTES) {
      const chunk = Buffer.allocUnsafe(Math.min(chunkSize, SOURCE_FILE_LIMIT_BYTES + 1 - total));
      let offset = 0;
      while (offset < chunk.length) {
        const count = readSync(fd, chunk, offset, chunk.length - offset, total + offset);
        if (count === 0) {
          if (offset > 0) chunks.push(chunk.subarray(0, offset));
          total += offset;
          const finished = fstatSync(fd, { bigint: true });
          if (finished.size !== opened.size || finished.mtimeNs !== opened.mtimeNs
            || finished.ctimeNs !== opened.ctimeNs || finished.size !== BigInt(total)) throw sourceChanged(path);
          return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
        }
        offset += count;
      }
      chunks.push(chunk);
      total += chunk.length;
      chunkSize = 64 * 1024;
    }
    throw new LedgerError("Source file grew beyond the supported byte limit during capture.", {
      code: "LOCATION_SOURCE_TOO_LARGE", field: "location.path",
      extra: { source_bytes: total, source_limit_bytes: SOURCE_FILE_LIMIT_BYTES },
    });
  } finally {
    closeSync(fd);
  }
}

// Existing paths use their physical project-relative identity, so case and symlink
// aliases converge on one key. Physical containment is authoritative for existing
// paths, including an absolute project-root alias. A missing path has no physical
// identity, so it must be lexically contained and keeps that exact normalized
// spelling; mark/reset can address a tracked file after deletion but cannot guess a
// former alias.
export function toProjectRelative(
  projectPath: string,
  inputPath: string,
  opts?: { mustExistAsFile?: boolean; allowProjectRoot?: boolean },
): string {
  const abs = isAbsolute(inputPath) ? inputPath : `${projectPath}${sep}${inputPath}`;
  const exists = existsSync(abs);
  const requiredRoot = opts?.mustExistAsFile ? requireProjectRoot(projectPath).realRoot : undefined;
  if (!exists) {
    const lexicalRel = containedRelative(projectPath, abs);
    if (lexicalRel == null || (lexicalRel === "" && !opts?.allowProjectRoot)) {
      throw new LedgerError(`Path is not a file under the project root: "${inputPath}"`, {
        code: "LOCATION_OUTSIDE_PROJECT",
        extra: { repo_path: projectPath },
        example: { path: "src/example.ts" },
      });
    }
    if (opts?.mustExistAsFile || abs.split(sep).includes("..")) {
      throw new LedgerError(`File does not exist under the project: "${lexicalRel}"`, {
        code: "LOCATION_FILE_MISSING",
        extra: { repo_path: projectPath },
      });
    }
    return lexicalRel.split(sep).join("/");
  }
  try {
    const realFile = realpathSync.native(abs);
    const canonicalRel = containedRelative(requiredRoot ?? realpathSync.native(projectPath), realFile);
    if (canonicalRel == null || (canonicalRel === "" && !opts?.allowProjectRoot)) {
      throw new LedgerError(`Path resolves outside the project root: "${inputPath}"`, {
        code: "LOCATION_OUTSIDE_PROJECT",
        extra: { repo_path: projectPath },
        example: { path: "src/example.ts" },
      });
    }
    if (opts?.mustExistAsFile && !statSync(realFile).isFile()) {
      throw new LedgerError(`Path is not a file: "${canonicalRel}". Scan targets must be files, not directories.`, {
        code: "LOCATION_NOT_FILE",
        example: { path: "src/example.ts" },
      });
    }
    return canonicalRel.split(sep).join("/");
  } catch (error) {
    // An unavailable checkout is a ledger-wide failure. A disappearing leaf
    // can still be rejected independently of the rest of a scan batch.
    const { code = "", path } = error as NodeJS.ErrnoException;
    if (ROOT_ERRORS.includes(code) && (requiredRoot !== undefined || path === projectPath)) requireProjectRoot(projectPath);
    if (opts?.mustExistAsFile && ["ENOENT", "ENOTDIR"].includes(code)) {
      const lexicalRel = containedRelative(projectPath, abs);
      if (lexicalRel == null || (lexicalRel === "" && !opts.allowProjectRoot)) {
        throw new LedgerError(`Path is not a file under the project root: "${inputPath}"`, {
          code: "LOCATION_OUTSIDE_PROJECT", extra: { repo_path: projectPath }, example: { path: "src/example.ts" },
        });
      }
      throw new LedgerError(`File does not exist under the project: "${lexicalRel}"`, {
        code: "LOCATION_FILE_MISSING", extra: { repo_path: projectPath },
      });
    }
    throw error;
  }
}

interface LoadedProjectFile {
  path: string;
  realFile: string;
  lines: readonly string[];
  // Keep the decoded body until snippet matching needs a normalized view.
  matchContent: string;
  matchLineStarts?: readonly number[];
  file_hash: string;
  extendedLineEndings: boolean;
}

// Retain one physical file body per call, with aliases sharing that body. Compact
// first-read hashes survive eviction so revisiting a changed file cannot combine
// evidence captured from different versions in one report.
export type FileReadCache = Map<string, LoadedProjectFile>;
const captureFileHashes = new WeakMap<FileReadCache, { paths: Map<string, string>; inodes: Map<string, string> }>();

function lineStartOffsets(content: string): number[] {
  const lineStarts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  return lineStarts;
}

const legacyFileLines = new WeakMap<readonly string[], readonly string[]>();
const extendedLineJoiners = new WeakMap<readonly string[], Uint8Array>();

function javascriptSource(path: string): boolean {
  return [".js", ".cjs", ".mjs", ".jsx", ".ts", ".cts", ".mts", ".tsx"].includes(extname(path).toLowerCase());
}

function splitContent(content: string, path: string): Pick<LoadedProjectFile, "lines" | "extendedLineEndings"> {
  const unicode = javascriptSource(path);
  const extendedLineEndings = /\r(?!\n)/.test(content) || (unicode && /[\u2028\u2029]/.test(content));
  let lines: string[];
  if (extendedLineEndings) {
    lines = [];
    const joiners = new Uint8Array(content.length);
    const separators = unicode ? /\r\n|\r|\n|[\u2028\u2029]/g : /\r\n|\r|\n/g;
    let start = 0, count = 0;
    for (const match of content.matchAll(separators)) {
      const ending = match[0], index = match.index;
      // Keep the existing convention that CR is part of a CRLF line's hash.
      lines.push(content.slice(start, index + (ending === "\n" ? 0 : 1)));
      joiners[count++] = ending === "\r\n" || ending === "\n" ? 1 : 0;
      start = index + ending.length;
    }
    if (start < content.length) lines.push(content.slice(start));
    extendedLineJoiners.set(lines, joiners.subarray(0, count));
  } else lines = content.split("\n");
  // A final line terminator closes the preceding line; it does not create an
  // addressable empty line after EOF. Preserve Ledger's one virtual empty line
  // for a file with no bytes so an empty-file finding can still be anchored.
  if (!extendedLineEndings && content.length > 0 && lines.at(-1) === "") lines.pop();
  if (extendedLineEndings) {
    const legacy = content.split("\n");
    if (content.length > 0 && legacy.at(-1) === "") legacy.pop();
    legacyFileLines.set(lines, legacy);
  }
  return { lines, extendedLineEndings };
}

function normalizeLineEndings(content: string, path: string): string {
  return content.replace(javascriptSource(path) ? /\r\n|\r|[\u2028\u2029]/g : /\r\n|\r/g, "\n");
}

function buildMatchIndex(content: string, path: string): { matchContent: string; matchLineStarts: readonly number[] } {
  const matchContent = normalizeLineEndings(content, path);
  return { matchContent, matchLineStarts: lineStartOffsets(matchContent) };
}

function loadProjectFile(projectPath: string, inputPath: string, cache?: FileReadCache): LoadedProjectFile {
  const cached = cache?.get(inputPath);
  if (cached) return cached;
  const resolved = resolveProjectFile(projectPath, inputPath);
  const physical = cache?.get(resolved.realFile);
  if (physical) {
    cache?.set(inputPath, physical);
    return physical;
  }
  if (resolved.stat.size > SOURCE_FILE_LIMIT_BYTES) {
    throw new LedgerError(
      `Source file "${resolved.path}" is ${resolved.stat.size} bytes; the limit is ${SOURCE_FILE_LIMIT_BYTES} bytes. Narrow the location to a supported source file.`,
      {
        code: "LOCATION_SOURCE_TOO_LARGE",
        field: "location.path",
        extra: { source_bytes: Number(resolved.stat.size), source_limit_bytes: SOURCE_FILE_LIMIT_BYTES },
      },
    );
  }
  cache?.clear();
  const bytes = readValidatedFile(resolved);
  const fileHash = createHash("sha256").update(bytes).digest("hex");
  if (cache) {
    let firstHashes = captureFileHashes.get(cache);
    if (!firstHashes) { firstHashes = { paths: new Map(), inodes: new Map() }; captureFileHashes.set(cache, firstHashes); }
    const inode = `${resolved.stat.dev}:${resolved.stat.ino}`;
    const pathHash = firstHashes.paths.get(resolved.realFile), inodeHash = firstHashes.inodes.get(inode);
    if ((pathHash !== undefined && pathHash !== fileHash) || (inodeHash !== undefined && inodeHash !== fileHash)) {
      throw sourceChanged(resolved.path);
    }
    firstHashes.paths.set(resolved.realFile, fileHash);
    firstHashes.inodes.set(inode, fileHash);
  }
  const content = bytes.toString("utf8");
  const result: LoadedProjectFile = {
    path: resolved.path,
    realFile: resolved.realFile,
    file_hash: fileHash,
    ...splitContent(content, resolved.path),
    matchContent: content,
  };
  cache?.set(inputPath, result);
  cache?.set(resolved.realFile, result);
  return result;
}

// Stable content hash of a full line range, used for drift detection independently
// of the display excerpt (which is truncated to EXCERPT_LINE_LIMIT). Hashing the
// whole range lets a location longer than 50 lines detect a change anywhere in it,
// including the tail the excerpt drops. captureLines and detectDrift MUST hash the
// range identically for the comparison to hold.
function rangeHash(lines: readonly string[], start: number, end: number, extended = false): string {
  const hash = createHash("sha256");
  // Invalid UTF-8 cannot prefix the UTF-8 bytes used by any legacy range hash.
  if (extended) hash.update(Buffer.from([0xff, 0xfe, 0x00, 0x01]));
  return hash.update(lineRangeText(lines, start, end)).digest("hex");
}

function lineRangeText(lines: readonly string[], start: number, end: number): string {
  const joiners = extendedLineJoiners.get(lines);
  if (!joiners) return lines.slice(start - 1, end).join("\n");
  const parts: string[] = [];
  for (let index = start - 1; index < end; index++) {
    parts.push(lines[index]);
    if (index + 1 < end && joiners[index]) parts.push("\n");
  }
  return parts.join("");
}

function captureLines(file: LoadedProjectFile, start: number, end: number): CapturedLocation {
  const { path, lines } = file;
  const inBounds = Number.isSafeInteger(start) && start >= 1 && start <= lines.length
    && Number.isSafeInteger(end) && end >= 1 && end <= lines.length;
  if (!inBounds || end < start) {
    throw new LedgerError(
      inBounds
        ? `end_line ${end} precedes start_line ${start} in "${path}". Set end_line at or after start_line.`
        : `Line range ${start}-${end} is out of bounds for "${path}", which currently has ${lines.length} lines. Re-read the file and resubmit with current line numbers.`,
      {
        code: "LOCATION_RANGE_INVALID",
        field: "location",
        extra: { current_line_count: lines.length },
        retry: "after_refresh",
      },
    );
  }
  const sliceEnd = Math.min(end, start + EXCERPT_LINE_LIMIT - 1);
  let truncated = sliceEnd < end;
  let excerpt = lineRangeText(lines, start, sliceEnd);
  if (truncated) excerpt += `\n[truncated: showing ${EXCERPT_LINE_LIMIT} of ${end - start + 1} lines]`;
  if (excerpt.length > MAX_FIELD_CHARS) {
    const marker = `\n[truncated: excerpt capped at ${MAX_FIELD_CHARS} characters]`;
    let cut = MAX_FIELD_CHARS - marker.length;
    const before = excerpt.charCodeAt(cut - 1);
    const after = excerpt.charCodeAt(cut);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) cut--;
    excerpt = excerpt.slice(0, cut) + marker;
    truncated = true;
  }
  // A small substring may otherwise retain the full source string after cache
  // eviction. UTF-16 preserves every code unit, including unmatched surrogates.
  excerpt = Buffer.from(excerpt, "utf16le").toString("utf16le");
  return { path, start_line: start, end_line: end, excerpt, truncated, content_hash: rangeHash(lines, start, end, file.extendedLineEndings), file_hash: file.file_hash };
}

// Accept absolute or project-relative, store relative. Reject escapes from the
// project root. The file must exist and the range must fall within its current
// length: a fabricated location is the cheapest hallucination to catch. The
// out-of-bounds error reports the file's current line count and instructs
// re-read and resubmit, so both the hallucinated-range case and the genuine
// drift case self-correct in the agent loop.
export function validateAndCapture(projectPath: string, loc: LocationInput, cache?: FileReadCache): CapturedLocation {
  const start = loc.start_line;
  const end = loc.end_line ?? loc.start_line;
  if (loc.metadata_only === true) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new LedgerError("Metadata-only locations require positive safe integer lines with end_line >= start_line.", {
        code: "LOCATION_RANGE_INVALID", field: "location.start_line",
      });
    }
    const { path } = resolveProjectFile(projectPath, loc.path);
    return { path, start_line: start, end_line: end, excerpt: "", truncated: false, content_hash: "", metadata_only: true };
  }
  return captureLines(loadProjectFile(projectPath, loc.path, cache), start, end);
}

// Drop exact duplicate submitted anchors before path resolution and capture. Line
// anchors with an omitted end_line and an explicit end_line equal to start_line are
// equivalent. Preserve the first occurrence and input order.
export function dedupeLocationAnchors<T extends LocationAnchorInput>(locs: T[]): T[] {
  const seen = new Map<string, boolean>();
  return locs.filter((loc) => {
    const key = "start_line" in loc
      ? JSON.stringify([loc.path, "line", loc.start_line, loc.end_line ?? loc.start_line])
      : JSON.stringify([loc.path, "snippet", loc.snippet]);
    const metadataOnly = "start_line" in loc && loc.metadata_only === true;
    const previous = seen.get(key);
    if (previous !== undefined) {
      if (previous !== metadataOnly) throw new LedgerError("The same path and line range was submitted both with and without metadata_only=true. Submit it once.", {
        code: "LOCATION_CAPTURE_CONFLICT", field: "location",
      });
      return false;
    }
    seen.set(key, metadataOnly);
    return true;
  });
}

export function locationRangeKey(location: Pick<CapturedLocation, "path" | "start_line" | "end_line">): string {
  return JSON.stringify([location.path, location.start_line, location.end_line]);
}

// Resolve aliases before source capture when a request mixes explicit capture
// modes. Already stored ranges are no-ops when appending evidence.
export function assertCompatibleCaptureModes(
  projectPath: string, anchors: readonly (LocationAnchorInput & { location_index?: number })[], stored?: ReadonlySet<string>,
): void {
  const ranges = anchors.filter(anchor => "start_line" in anchor);
  if (!ranges.some(range => range.metadata_only === true) || ranges.every(range => range.metadata_only === true)) return;
  const canonical = ranges.map(range => {
    try {
      return { ...range, path: toProjectRelative(projectPath, range.path), end_line: range.end_line ?? range.start_line };
    } catch (error) {
      if (error instanceof LedgerError && range.location_index !== undefined) {
        error.extra = { ...error.extra, location_index: range.location_index };
      }
      throw error;
    }
  });
  dedupeLocations(canonical.filter(range => !stored?.has(locationRangeKey(range))));
}

// Keep the first occurrence of each resolved range, provided capture modes agree.
// This also checks ranges learned from snippets or paths that changed during capture.
export function dedupeLocations<T extends Pick<CapturedLocation, "path" | "start_line" | "end_line" | "metadata_only">
  & { location_index?: number }>(locs: T[]): T[] {
  const seen = new Map<string, boolean>();
  return locs.filter((location) => {
    const key = locationRangeKey(location), metadataOnly = location.metadata_only === true;
    const previous = seen.get(key);
    if (previous !== undefined) {
      if (previous !== metadataOnly) throw new LedgerError("Two submitted locations point to the same file and line range, one with metadata_only=true and one without. Submit only one of them.", {
        code: "LOCATION_CAPTURE_CONFLICT", field: "location",
        extra: { path: location.path, start_line: location.start_line, end_line: location.end_line,
          ...(location.location_index === undefined ? {} : { location_index: location.location_index }) },
      });
      return false;
    }
    seen.set(key, metadataOnly);
    return true;
  });
}

// Whitespace-insensitive form for fallback matching: an LLM quoting a line of
// source rarely reproduces indentation and internal spacing byte-for-byte.
function normalizeWs(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

function tokenize(s: string): string[] {
  return normalizeWs(s).toLowerCase().split(/[^a-z0-9_]+/i).filter(Boolean);
}

// When a snippet matches nothing, point the finder at the lines that share the
// most tokens with it, so it can re-anchor with start_line instead of re-reading
// the whole file and regenerating the finding.
function nearestLines(lines: readonly string[], snippet: string): number[] {
  const want = new Set(tokenize(snippet));
  if (want.size === 0) return [];
  const nearest: { line: number; overlap: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    let overlap = 0;
    for (const t of tokenize(lines[i])) if (want.has(t)) overlap++;
    if (overlap === 0 || (nearest.length === 5 && overlap <= nearest[4].overlap)) continue;
    let at = 0;
    // Earlier lines already win equal scores because the scan is in line order.
    while (at < nearest.length && nearest[at].overlap >= overlap) at++;
    if (nearest.length === 5) nearest.pop();
    nearest.splice(at, 0, { line: i + 1, overlap });
  }
  return nearest.map((entry) => entry.line);
}

function lineAtOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (lineStarts[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function exactMatches(content: string, snippet: string): { count: number; positions: number[] } {
  let count = 0;
  const positions: number[] = [];
  let from = 0;
  for (;;) {
    const index = content.indexOf(snippet, from);
    if (index < 0) break;
    count++;
    if (positions.length < 10) positions.push(index);
    from = index + 1;
  }
  return { count, positions };
}

function ambiguous(path: string, count: number, candidateLines: number[]): never {
  throw new LedgerError(
    `Snippet matched ${count} locations in "${path}"; it must match exactly once. Re-anchor with start_line from the candidates.`,
    {
      code: "LOCATION_SNIPPET_AMBIGUOUS",
      field: "location.snippet",
      retry: "after_refresh",
      extra: { candidate_lines: candidateLines },
    },
  );
}

export function resolveAndCapture(projectPath: string, loc: LocationAnchorInput, cache?: FileReadCache): CapturedLocation {
  if ("start_line" in loc) return validateAndCapture(projectPath, loc, cache);
  if (!loc.snippet) {
    throw new LedgerError("location.snippet must be non-empty.", {
      code: "LOCATION_SNIPPET_EMPTY",
      field: "location.snippet",
    });
  }
  const file = loadProjectFile(projectPath, loc.path, cache);

  if (file.matchLineStarts === undefined) {
    const index = buildMatchIndex(file.matchContent, file.path);
    file.matchContent = index.matchContent;
    file.matchLineStarts = index.matchLineStarts;
  }
  const matchLineStarts = file.matchLineStarts;

  // Exact substring match is authoritative when it lands a single hit.
  const snippet = normalizeLineEndings(loc.snippet, file.path);
  const matches = exactMatches(file.matchContent, snippet);
  if (matches.count === 1) {
    // A leading "\n" terminates the previous line rather than quoting it, the
    // same reasoning as the trailing terminator below, so start after it.
    let first = 0;
    while (first < snippet.length - 1 && snippet[first] === "\n") first++;
    const start = lineAtOffset(matchLineStarts, matches.positions[0] + first);
    // end is the line of the snippet's LAST character, not start + its newline
    // count: a trailing "\n" is a line terminator, not a spanned line, and would
    // otherwise push end_line and the captured excerpt one line past the quoted text.
    const end = lineAtOffset(matchLineStarts, matches.positions[0] + snippet.length - 1);
    return captureLines(file, start, end);
  }
  if (matches.count > 1) {
    ambiguous(file.path, matches.count, matches.positions.map((index) => lineAtOffset(matchLineStarts, index)));
  }

  // Exact match found nothing. For a single-line snippet, retry whitespace-
  // insensitively so the common "LLM tidied the spacing" case still anchors.
  // A unique normalized hit is almost certainly the intended line; drift
  // detection catches a wrong anchor later.
  const fileLines = file.lines;
  if (!snippet.includes("\n")) {
    const norm = normalizeWs(loc.snippet);
    let count = 0;
    const candidateLines: number[] = [];
    if (norm.length > 0) fileLines.forEach((line, i) => {
      const matches = exactMatches(normalizeWs(line), norm);
      count += matches.count;
      for (let index = 0; index < matches.positions.length && candidateLines.length < 10; index++) candidateLines.push(i + 1);
    });
    if (count === 1) {
      const line = candidateLines[0];
      return captureLines(file, line, line);
    }
    if (count > 1) {
      ambiguous(file.path, count, candidateLines);
    }
  }

  throw new LedgerError(
    `Snippet was not found in "${file.path}". Re-anchor with start_line, or fix the snippet; the nearest lines by content are suggested.`,
    {
      code: "LOCATION_SNIPPET_NOT_FOUND",
      field: "location.snippet",
      retry: "after_refresh",
      extra: { candidate_lines: nearestLines(file.lines, loc.snippet) },
    },
  );
}

type Drift = "unchanged" | "drifted" | "file_missing" | "unavailable";

// Keep one physical file body and compact first-read metadata. Unchanged evicted
// files can be read again; changed rereads cannot safely reconstruct the first
// range view, so return unavailable while preserving the first whole-file hash.
export interface DriftCache {
  realRoot?: string;
  files: Map<string, readonly string[] | "file_missing" | "unavailable">;
  hashes?: Map<string, string | null>;
  nonUtf8Paths?: Set<string>;
}
export function makeDriftCache(): DriftCache {
  return { files: new Map(), hashes: new Map() };
}
interface DriftFileState {
  physicalPaths: Map<string, string>;
  firstHashes: Map<string, string>;
  activeAlias?: string;
}
const driftFileStates = new WeakMap<DriftCache, DriftFileState>();

/** Release source bodies while keeping first-read hashes and failure states. */
export function clearDriftFileBodies(cache: DriftCache): void {
  for (const [path, value] of cache.files) if (typeof value !== "string") cache.files.delete(path);
  const state = driftFileStates.get(cache);
  if (state) state.activeAlias = undefined;
}

function resolveFileLines(
  projectPath: string,
  relPath: string,
  cache?: DriftCache,
): readonly string[] | "file_missing" | "unavailable" {
  const cached = cache?.files.get(relPath);
  if (cached !== undefined) return cached;
  let state = cache && driftFileStates.get(cache);
  if (cache && !state) {
    state = { physicalPaths: new Map(), firstHashes: new Map() };
    driftFileStates.set(cache, state);
  }
  let result: readonly string[] | "file_missing" | "unavailable";
  let fileHash: string | null = null;
  const abs = isAbsolute(relPath) ? relPath : `${projectPath}${sep}${relPath}`;
  if (!existsSync(abs)) {
    result = cache?.hashes?.has(relPath) ? "unavailable" : "file_missing";
  } else {
    try {
      const realRoot = cache?.realRoot ?? realpathSync.native(projectPath);
      if (cache && !cache.realRoot) cache.realRoot = realRoot;
      const rootStat = statSync(realRoot, { bigint: true });
      const realFile = realpathSync.native(abs);
      const stat = statSync(realFile, { bigint: true });
      const firstPhysicalPath = state?.physicalPaths.get(relPath);
      const canonicalRel = containedRelative(realRoot, realFile);
      if (canonicalRel == null || !stat.isFile()
        || (firstPhysicalPath !== undefined && firstPhysicalPath !== realFile)) {
        result = "unavailable";
      } else if (stat.size > SOURCE_FILE_LIMIT_BYTES) {
        result = "unavailable";
      } else {
        state?.physicalPaths.set(relPath, realFile);
        const activeAlias = state?.activeAlias;
        const active = activeAlias === undefined ? undefined : cache?.files.get(activeAlias);
        if (state && activeAlias !== undefined && active !== undefined && typeof active !== "string"
          && state.physicalPaths.get(activeAlias) === realFile) {
          result = active;
          fileHash = state.firstHashes.get(realFile) ?? null;
        } else {
          if (cache) clearDriftFileBodies(cache);
          const bytes = readValidatedFile({ path: canonicalRel.split(sep).join("/"), realRoot, rootStat, realFile, stat });
          const currentHash = createHash("sha256").update(bytes).digest("hex");
          const firstHash = state?.firstHashes.get(realFile);
          fileHash = firstHash ?? currentHash;
          if (firstHash !== undefined && firstHash !== currentHash) {
            result = "unavailable";
          } else if (!isUtf8(bytes)) {
            if (cache) (cache.nonUtf8Paths ??= new Set()).add(relPath);
            result = "unavailable";
          } else {
            result = splitContent(bytes.toString("utf8"), canonicalRel).lines;
            state?.firstHashes.set(realFile, currentHash);
            if (state) state.activeAlias = relPath;
          }
        }
      }
    } catch {
      result = "unavailable";
    }
  }
  cache?.files.set(relPath, result);
  if (cache) {
    const hashes = cache.hashes ??= new Map();
    if (!hashes.has(relPath)) hashes.set(relPath, fileHash);
  }
  return result;
}

/** Scan fingerprints need validated bytes but no text or line index. */
export function hashScanFile(projectPath: string, relativePath: string): string {
  const file = resolveProjectFile(projectPath, relativePath);
  return createHash("sha256").update(readValidatedFile(file)).digest("hex");
}

/** Bug reads share the first-read view with detectDrift. Standalone checks read fresh bytes. */
export function getCurrentFileHash(projectPath: string, relativePath: string, cache?: DriftCache): string | null {
  if (!cache) {
    try { return hashScanFile(projectPath, relativePath); }
    catch { return null; }
  }
  if (!cache.hashes?.has(relativePath)) resolveFileLines(projectPath, relativePath, cache);
  return cache.hashes?.get(relativePath) ?? null;
}

export function detectDrift(
  projectPath: string,
  loc: { path: string; start_line: number; end_line: number; content_hash: string | null; file_hash?: string | null },
  cache?: DriftCache,
): Drift {
  // An invalid legacy anchor cannot identify a line range. Reject it before
  // slicing, which would otherwise treat zero/negative starts as tail offsets.
  if (!Number.isSafeInteger(loc.start_line) || !Number.isSafeInteger(loc.end_line)
    || loc.start_line < 1 || loc.end_line < loc.start_line) return "unavailable";
  // "unavailable" also means no hash was captured (absent record). Drift compares a hash
  // of the FULL captured range, not the display excerpt, so a change anywhere in a
  // location longer than EXCERPT_LINE_LIMIT lines, including the truncated tail, is
  // detected instead of silently reading as unchanged.
  if (!loc.content_hash) return "unavailable";
  const current = cache ?? makeDriftCache();
  const resolved = resolveFileLines(projectPath, loc.path, current);
  if (resolved === "file_missing" || resolved === "unavailable") return resolved;
  const lines = resolved;
  // captureLines enforced end_line <= lines.length at capture; a file that shrank
  // below it has drifted (and the range slice would be short), so report it directly.
  if (loc.end_line > lines.length) return "drifted";
  let checkedLines = legacyFileLines.get(lines) ?? lines;
  if (loc.end_line > checkedLines.length || rangeHash(checkedLines, loc.start_line, loc.end_line) !== loc.content_hash) {
    checkedLines = lines;
    if (rangeHash(lines, loc.start_line, loc.end_line, true) !== loc.content_hash) return "drifted";
  } else if (checkedLines !== lines
    && lineRangeText(checkedLines, loc.start_line, loc.end_line) !== lineRangeText(lines, loc.start_line, loc.end_line)
    && (loc.file_hash == null || current.hashes?.get(loc.path) !== loc.file_hash)) {
    // The old and current line interpretations disagree after a file change.
    // Neither interpretation can establish that the original anchor still refers
    // to the same current lines, so avoid a false unchanged result.
    return "unavailable";
  }
  // A historical lossy decode is indistinguishable from a real replacement
  // character. Only the unchanged whole-file hash removes that ambiguity.
  if (loc.file_hash == null || current.hashes?.get(loc.path) !== loc.file_hash) {
    for (let i = loc.start_line - 1; i < loc.end_line; i++) {
      if (checkedLines[i].includes("\ufffd")) return "unavailable";
    }
  }
  return "unchanged";
}

const MAX_MOVED_CANDIDATES = 10;
/** How much captured text findMovedRange needs to find candidate lines. */
export const ANCHOR_CHARS = 2000;

/**
 * Finds where a changed range's exact captured text now stands in the same file.
 * Call only for a "drifted" location, with the cache detectDrift used.
 */
export function findMovedRange(
  projectPath: string,
  loc: { path: string; start_line: number; end_line: number; content_hash: string | null; anchor: string },
  cache: DriftCache,
): number[] {
  const lines = resolveFileLines(projectPath, loc.path, cache);
  if (typeof lines === "string" || !loc.content_hash) return [];
  // Text such as "}" or "return;" recurs by chance, so its position proves nothing.
  if ((loc.anchor.match(/[\p{L}\p{N}_]/gu) ?? []).length < 12) return [];
  const length = loc.end_line - loc.start_line + 1;
  const breakAt = loc.anchor.indexOf("\n");
  // Without a line break the first line may continue past the anchor; the hash decides.
  const first = (breakAt < 0 ? loc.anchor : loc.anchor.slice(0, breakAt)).replace(/\r$/, "");
  const starts: number[] = [];
  for (let index = 0; index + length <= lines.length; index++) {
    if (breakAt < 0 ? !lines[index].startsWith(first) : lines[index].replace(/\r$/, "") !== first) continue;
    const start = index + 1, end = start + length - 1;
    if (rangeHash(lines, start, end) !== loc.content_hash && rangeHash(lines, start, end, true) !== loc.content_hash) continue;
    starts.push(start);
    if (starts.length === MAX_MOVED_CANDIDATES) break;
  }
  return starts;
}
