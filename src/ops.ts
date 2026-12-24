import { unshadowedRowid, type Db } from "./db.js";
import type { Statement } from "better-sqlite3";
import { visit } from "jsonc-parser";
import { bugNotFoundError, canonicalReference, isBugReference, isCanonicalPublicBugId, normalizeBugPrefix, nextBugSeq, publicBugId, resolveBugSeq, resolveBugRef, type BugRef } from "./identity.js";
import { captureTreeState, trackedFiles } from "./git.js";
import { ABSOLUTE_LOCATION_SQL, clearDriftFileBodies, dedupeLocations, detectDrift, ANCHOR_CHARS, findMovedRange, getCurrentFileHash, hashScanFile, makeDriftCache, recordedRelativePath, registerLocationPath, requireProjectRoot, SOURCE_FILE_LIMIT_BYTES, toProjectRelative, validateAndCapture, type CapturedLocation, type DriftCache, type LocationInput, type LocationAnchorInput } from "./locations.js";
import {
  ATTACHMENT_LIMIT_BYTES, CATEGORIES, CONFIDENCES, LedgerError, MAX_FIELD_CHARS, RESOLUTIONS, SEVERITIES, VERDICTS,
  assertNotDeferredJsonNumber, assertWellFormedText, canonicalTags, formatBugId, isDeferredJsonNumber, itemTitle, newLedgerId, normalizeEnum, nowIso, parseBugId, parseEnum, parseJsonArray, parseStoredJson, stringifyJsonValue,
} from "./util.js";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CREATED_AT_FALLBACK, CREATED_AT_INSTANT, UNKNOWN_TIMESTAMP_SORT_KEY, registerTimestampSortKey, timestampMillis, timestampSortKey } from "./timestamps.js";
import { encodeBoundedCursor } from "./cursors.js";
import { multiTextMatcher, textMatcher } from "./text-search.js";
import { normalizeAttachmentContext, normalizeAttachmentMetadata, readAttachmentMetadata, requireAttachmentReferences, type AttachmentContext, type AttachmentMetadataInput } from "./attachment-metadata.js";
import { ensureLedgerProject } from "./projects.js";
import { invalidNoteAnchor, requireNoteCount, notePage, NOTE_CHARS, NOTE_PAGE, type NoteInput, type NotePageArgs } from "./record-notes.js";
import { executeWriteWithReceipt, lookupWriteReceipt, prepareWriteRequest, type WriteRequest } from "./write-receipts.js";

export const BATCH_CAP = 100;
export const SAME_FILE_HINT_CAP = 10;
const LIST_LIMIT_DEFAULT = 100;
const LIST_LIMIT_MAX = 500;
const HOTSPOT_TOP_DEFAULT = 25;
const DUPLICATE_TOP_DEFAULT = 100;
// A genuine duplicate cluster holds a handful of bugs; this very high sanity cap only
// bounds the pathological case (hundreds of bugs overlapping one span), which would
// otherwise return an unbounded response. members_total reports the untruncated size.
export const DUPLICATE_CLUSTER_MEMBER_CAP = 1000;
// Conservative default below common MCP tool-result limits. The budget is the sum
// of JSON.stringify(record).length for returned records; it excludes the response
// wrapper, framing, and omitted ids. Callers may lower it via max_chars.
const GET_BUGS_MAX_CHARS = 40000;

function boundedReadLimit(value: number | undefined, fallback: number, field = "limit", maximum = LIST_LIMIT_MAX): number {
  const limit = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new LedgerError(`${field} must be a positive safe integer.`, {
      code: field === "max_chars" ? "INVALID_MAX_CHARS" : "INVALID_LIMIT", field,
    });
  }
  return Math.min(limit, maximum);
}

interface ForceOpts { force?: boolean; reason?: string }

function requireRawText(args: object, fields: readonly string[]): void {
  for (const field of fields) {
    const value = (args as Record<string, unknown>)[field];
    if (typeof value === "string") assertWellFormedText(value, field);
  }
}

function requireForceReason(opts: ForceOpts): void {
  if (opts.force && !opts.reason?.trim()) {
    throw new LedgerError("force=true requires a non-empty reason.", {
      example: { force: true, reason: "second verifier consensus overrides first verdict" },
    });
  }
}

// Unified force semantics: any mutating call accepts force=true with mandatory
// reason; it bypasses whichever guards block that call; every forced write is
// logged with its reason. Shape requirements (required fields, valid enums,
// cycles) are NOT guards and are never force-bypassable.
function guard(blocked: string, opts: ForceOpts, extra?: Record<string, unknown>): void {
  if (opts.force) {
    requireForceReason(opts);
    return;
  }
  // The public tools do not expose force; correct_bug is the administrative
  // override surface and applies force internally. Guidance must name a door
  // the caller can actually open.
  throw new LedgerError(
    `${blocked} Use correct_bug with override_reason.`,
    {
      code: "FORCE_REQUIRED",
      retry: "manual_decision",
      ...(extra ? { extra } : {}),
      example: { tool: "correct_bug", override_reason: "<why this override is correct>" },
    },
  );
}

// All read-then-write paths run under BEGIN IMMEDIATE: the write lock is taken
// up front, so a second process waits on busy_timeout instead of hitting the
// lock-upgrade deadlock that bypasses the busy handler (reproduced in review).
// Reads and guards execute inside the transaction, so guard decisions are
// never made on stale rows.
function immediateTx<T>(db: Db, fn: () => T): T {
  return db.transaction(fn).immediate();
}

// Compound responses read one point-in-time database view. Keep filesystem work
// outside this boundary so a slow source-file read does not pin the WAL reader.
function readSnapshot<T>(db: Db, fn: () => T): T {
  return db.transaction(fn).deferred();
}

function editLogRowid(db: Db): string {
  const rowid = unshadowedRowid(db, "edit_log");
  if (!rowid) throw new LedgerError("Cannot read bug history: edit_log has no accessible physical rowid. Preserve the database and inspect its schema.", {
    code: "UNSUPPORTED_HISTORY_LAYOUT", retry: "manual_decision",
  });
  return rowid;
}

export function requireEditLogCapacity(db: Db): void {
  const rowid = editLogRowid(db);
  if (db.prepare(`SELECT 1 FROM edit_log WHERE ${rowid}=9223372036854775807`).get()) {
    throw new LedgerError("The bug audit history has exhausted its event IDs. Preserve the database and inspect its history before attempting further audited changes.", {
      code: "HISTORY_SEQUENCE_EXHAUSTED", retry: "manual_decision",
    });
  }
}

// Hash only the ordered metadata stream, never attachment bodies or a buffered
// result set. A continuation must see exactly the same matching metadata.
function metadataFingerprint(rows: Iterable<unknown[]>): { fingerprint: string; total: number } {
  const hash = createHash("sha256");
  let total = 0;
  for (const row of rows) {
    hash.update(JSON.stringify(row)).update("\n");
    total++;
  }
  return { fingerprint: hash.digest("hex"), total };
}

function requireAbsoluteProjectPath(p: string, field: "repo_path" | "dir"): string {
  if (!isAbsolute(p)) {
    throw new LedgerError(`${field} must be absolute, got "${p}"`, {
      field,
      example: { [field]: "/Users/me/code/myproject" },
    });
  }
  return p.replace(/\/+$/, "") || "/";
}

function normalizeExistingPath(p: string, field: "dir"): string {
  return resolve("/", toProjectRelative("/", requireAbsoluteProjectPath(p, field), { allowProjectRoot: true }));
}

interface LedgerRow {
  id: string; project_key: string; repo_path: string; name: string; tags: string; status: string;
  bug_prefix: string | null;
  tree_commit: string | null; tree_dirty: number | null; creator_model: string | null; created_at: string;
}

export function getLedger(db: Db, ledgerId: string): LedgerRow {
  const row = db.prepare("SELECT * FROM ledgers WHERE id = ?").get(ledgerId) as LedgerRow | undefined;
  if (!row) {
    const owner = db.prepare("SELECT ledger_id FROM lists WHERE id=?").pluck().get(ledgerId);
    if (typeof owner === "string") throw new LedgerError("You supplied a list_id. Use current_ledger_id for its owning ledger.", {
      code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh", extra: { current_ledger_id: owner, suggested_tools: ["list_lists"] },
    });
    throw new LedgerError(`No ledger with id "${ledgerId}". For a name, use find_ledgers with name_fragment. Check project_key and repo_path, then copy ledger_id.`, {
      code: "LEDGER_NOT_FOUND",
      field: "ledger_id",
      retry: "after_refresh",
      extra: { suggested_tools: ["create_ledger", "find_ledgers"] },
    });
  }
  if (row.status !== "open" && row.status !== "closed") {
    throw new LedgerError("The ledger has an unrecognized stored status. Inspect its data before continuing.", {
      code: "INVALID_STORED_DATA", field: "status", retry: "manual_decision",
      extra: { ledger_id: ledgerId, status: row.status },
    });
  }
  return row;
}

export function requireOpenLedger(db: Db, ledgerId: string, opts: ForceOpts): LedgerRow {
  const ledger = getLedger(db, ledgerId);
  if (ledger.status === "closed") {
    if (!opts.force) {
      throw new LedgerError(`Ledger "${ledgerId}" is closed. Writes to a sealed ledger are rejected; reopen it with reopen_ledger to resume the audit.`, {
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      });
    }
    guard(`Ledger "${ledgerId}" is closed. Writes to a sealed ledger are rejected without force.`, opts);
  }
  return ledger;
}

interface BugRow {
  ledger_id: string; seq: number; title: string; evidence: string;
  uid: string; public_id: string | null;
  revision: number; code_path: string; invariant: string; failure: string;
  reproduction: string; smallest_safe_fix: string;
  severity: string; original_severity: string | null; confidence: string; categories: string; tags: string;
  assigned_to: string | null; work_state: string | null; blocking_reason: string | null;
  false_positive_risk: string | null; possible_duplicate_note: string | null;
  reporter_actor: string; reporter_model: string | null; created_at: string;
  verdict: string; verdict_rationale: string | null; counter_evidence: string | null;
  verifier_actor: string | null; verified_at: string | null;
  resolution: string; commit_hash: string | null; resolution_reason: string | null;
  resolver_actor: string | null; resolved_at: string | null;
  duplicate_of_uid: string | null;
}

// Scan paths select only the narrow columns they use, so wide prose fields do
// not materialize when a summary is enough.
type SummaryRow = Pick<BugRow,
  "uid" | "seq" | "public_id" | "revision" | "title" | "severity" | "original_severity" | "confidence" |
  "verdict" | "resolution" | "categories" | "tags" | "duplicate_of_uid" | "reporter_actor" | "verifier_actor">;
const SUMMARY_COLUMNS =
  "uid, seq, public_id, revision, title, severity, original_severity, confidence, verdict, resolution, categories, tags, duplicate_of_uid, reporter_actor, verifier_actor";

function getBugRow(db: Db, ledgerId: string, seq: number): BugRow {
  const row = db.prepare("SELECT * FROM bugs WHERE ledger_id = ? AND seq = ?").get(ledgerId, seq) as BugRow | undefined;
  if (!row) {
    throw bugNotFoundError(ledgerId, publicBugId(db, ledgerId, seq));
  }
  return row;
}

function logEdit(db: Db, ledgerId: string, seq: number, actor: string, field: string, oldV: unknown, newV: unknown, opts: ForceOpts): void {
  // This is the last shared boundary before every supported forced mutation
  // records its audit entry. Throwing here remains inside the caller's transaction,
  // so a guardless forced write without a reason rolls back with its log entry.
  requireForceReason(opts);
  requireEditLogCapacity(db);
  db.prepare(
    "INSERT INTO edit_log (ledger_id, bug_seq, at, actor, field, old_value, new_value, forced, reason) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(ledgerId, seq, nowIso(), actor, field, oldV == null ? null : String(oldV), newV == null ? null : String(newV), opts.force ? 1 : 0, opts.reason ?? null);
}

type CanonicalTarget = { uid: string; ref: BugRef };
type CanonicalResolver = (uid: string, forbiddenUid?: string) => CanonicalTarget;

// Stored duplicate_of_uid values are actor-asserted edges. Canonical ids are a read
// projection over that graph. One resolver prepares once and memoizes for one
// operation, avoiding both global staleness and repeated traversal in batch reads.
export function makeCanonicalResolver(db: Db): CanonicalResolver {
  const edge = db.prepare("SELECT ledger_id,seq,public_id,duplicate_of_uid FROM bugs WHERE uid=?");
  const roots = new Map<string, CanonicalTarget>();
  return (uid: string, forbiddenUid?: string): CanonicalTarget => {
    let current = uid;
    const path = new Set<string>();
    let root: CanonicalTarget;
    for (;;) {
      if (typeof current !== "string" || current.length === 0) {
        throw new LedgerError("The stored duplicate graph contains a non-text or empty UID.", { code: "DUPLICATE_GRAPH_INVALID" });
      }
      if (current === forbiddenUid) throw new LedgerError("The requested duplicate assertion would create a cycle. Force cannot bypass this integrity check.", { code: "DUPLICATE_CYCLE", field: "duplicate_of" });
      if (path.has(current)) throw new LedgerError("The stored duplicate graph contains a cycle.", { code: "DUPLICATE_GRAPH_INVALID" });
      // When checking a proposed edge, traverse every direct edge: a cached root
      // alone cannot establish that the path avoids the source bug.
      const known = forbiddenUid === undefined ? roots.get(current) : undefined;
      if (known) { root = known; break; }
      path.add(current);
      const row = edge.get(current) as { ledger_id: string; seq: number; public_id: string | null; duplicate_of_uid: string | null } | undefined;
      if (!row) throw new LedgerError("The stored duplicate graph refers to a missing bug UID.", { code: "DUPLICATE_GRAPH_INVALID" });
      if (row.duplicate_of_uid === null) {
        if (typeof row.ledger_id !== "string" || !row.ledger_id.trim() || /[\uD800-\uDFFF]/u.test(row.ledger_id)
          || !Number.isSafeInteger(row.seq) || row.seq < 1 || (row.public_id !== null && !isCanonicalPublicBugId(row.public_id))) {
          throw new LedgerError("The canonical bug has an invalid stored address.", { code: "DUPLICATE_GRAPH_INVALID" });
        }
        root = { uid: current, ref: { ledger_id: row.ledger_id, bug_id: row.public_id ?? formatBugId(row.seq) } };
        break;
      }
      current = row.duplicate_of_uid;
    }
    for (const node of path) roots.set(node, root);
    return root;
  };
}

export function requireBugRevision(db: Db, ledgerId: string, seq: number, expected: number | undefined, field = "expected_revision"): void {
  const bug = db.prepare("SELECT uid,public_id,revision,verdict,resolution,duplicate_of_uid FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq) as Pick<BugRow, "uid" | "public_id" | "revision" | "verdict" | "resolution" | "duplicate_of_uid"> | undefined;
  if (!bug) { getBugRow(db, ledgerId, seq); return; }
  if (!Number.isSafeInteger(bug.revision) || bug.revision < 1) throw new LedgerError("Bug revision is exhausted.", { code: "REVISION_EXHAUSTED", field });
  if (!Number.isSafeInteger(expected) || expected! < 1) throw new LedgerError(`${field} must be a positive safe integer.`, { code: "INVALID_REVISION", field });
  if (bug.revision !== expected) throw new LedgerError(`Bug ${publicBugId(db, ledgerId, seq)} changed since it was read. Refresh it with get_bugs and decide again before retrying; do not resubmit the same change with only the revision updated. current_state is only an advisory preview and cannot prove that the complete intended change landed.`, {
    code: "REVISION_CONFLICT", retry: "after_refresh", field,
    extra: { expected_revision: expected, current_revision: bug.revision,
      bug_ref: { ledger_id: ledgerId, bug_id: bug.public_id ?? formatBugId(seq) }, suggested_tools: ["get_bugs"],
      current_state: { verdict: bug.verdict, resolution: bug.resolution,
        duplicate_of: bug.duplicate_of_uid === null ? null : makeCanonicalResolver(db)(bug.uid).ref } },
  });
}

export function incrementBugRevision(db: Db, ledgerId: string, seq: number): number {
  const current = (db.prepare("SELECT revision FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq) as { revision: number }).revision;
  if (!Number.isSafeInteger(current) || current >= Number.MAX_SAFE_INTEGER) throw new LedgerError("Bug revision is exhausted.", { code: "REVISION_EXHAUSTED", field: "expected_revision" });
  db.prepare("UPDATE bugs SET revision=revision+1 WHERE ledger_id=? AND seq=?").run(ledgerId, seq);
  return current + 1;
}

// ---------- create_ledger ----------

function projectKey(input: string): string {
  const normalized = normalizeEnum(input);
  if (!normalized) {
    throw new LedgerError("project_key must not be blank.", {
      code: "INVALID_PROJECT_KEY", field: "project_key", example: { project_key: "billing_platform" },
    });
  }
  return normalized;
}

export function existingProjectKey(db: Db, input: string): string {
  if (!input.trim()) return projectKey(input);
  const exact = db.prepare(`SELECT 1 FROM ledgers WHERE project_key COLLATE BINARY=?
    UNION ALL SELECT 1 FROM projects WHERE project_key COLLATE BINARY=? LIMIT 1`).get(input, input);
  return exact ? input : projectKey(input);
}

export function noLedgersForKey(key: string): LedgerError {
  return new LedgerError(
    `No ledgers have project_key "${key}". For linked ledgers, use find_projects, then pass its project_id to list_project_ledgers. Set include_descendants=true for child projects.`,
    { code: "PROJECT_NOT_FOUND", field: "project_key", retry: "after_refresh",
      extra: { suggested_tools: ["find_ledgers", "find_projects", "list_project_ledgers"] } },
  );
}

/** Every ledger of one project, for searches scoped by project_key. */
export function projectLedgers(db: Db, input: string): { project_key: string; ledger_ids: string[] } {
  const key = existingProjectKey(db, input);
  const ledger_ids = (db.prepare("SELECT id FROM ledgers WHERE project_key COLLATE BINARY=? ORDER BY id").all(key) as { id: string }[]).map(row => row.id);
  if (!ledger_ids.length) throw noLedgersForKey(key);
  return { project_key: key, ledger_ids };
}

export function createLedger(db: Db, args: { project_key: string; repo_path: string; name: string; tags?: string[]; model?: string; bug_prefix?: string }) {
  requireRawText(args, ["project_key", "repo_path", "name", "model"]);
  const normalizedProjectKey = projectKey(args.project_key);
  const prefix = args.bug_prefix === undefined ? null : normalizeBugPrefix(args.bug_prefix);
  const prefixTaken = () => new LedgerError("Another ledger already uses this bug_prefix. Choose a unique prefix or omit bug_prefix to generate one.", {
    code: "LEDGER_PREFIX_TAKEN", field: "bug_prefix",
  });
  const requestedRepoPath = requireAbsoluteProjectPath(args.repo_path, "repo_path");
  // The root must be a real directory, otherwise the ledger opens but can never
  // accept a location (every report_bug would fail to resolve its path).
  if (!existsSync(requestedRepoPath) || !statSync(requestedRepoPath).isDirectory()) {
    throw new LedgerError(`repo_path must be an existing directory, got "${args.repo_path}".`, {
      code: "INVALID_PROJECT_PATH", field: "repo_path", example: { repo_path: "/Users/me/code/myproject" },
    });
  }
  const repoPath = realpathSync.native(requestedRepoPath);
  // Names are unique per repository within a logical project: the same audit name
  // can be used for sibling repositories without colliding.
  const existingLedger = () => db.prepare("SELECT id FROM ledgers WHERE project_key = ? AND repo_path = ? AND name = ?")
    .get(normalizedProjectKey, repoPath, args.name) as { id: string } | undefined;
  const existing = existingLedger();
  if (existing) throw nameTakenError(args.name, normalizedProjectKey, repoPath, existing.id);
  if (prefix !== null && db.prepare("SELECT 1 FROM ledgers WHERE bug_prefix=?").get(prefix)) throw prefixTaken();
  const id = newLedgerId();
  const tree = captureTreeState(repoPath);
  const created = nowIso();
  let distinctKey: boolean;
  try {
    distinctKey = immediateTx(db, () => {
      db.prepare(
        "INSERT INTO ledgers (id, project_key, repo_path, name, tags, status, tree_commit, tree_dirty, creator_model, created_at, bug_prefix) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      ).run(id, normalizedProjectKey, repoPath, args.name, JSON.stringify(canonicalTags(args.tags ?? [])), "open", tree.commit, tree.dirty == null ? null : (tree.dirty ? 1 : 0), args.model ?? null, created, prefix);
      ensureLedgerProject(db, { ledger_id: id, project_key: normalizedProjectKey, model: args.model, created_at: created });
      return args.project_key !== normalizedProjectKey && existingProjectKey(db, args.project_key) === args.project_key;
    });
  } catch (e) {
    // The composite UNIQUE constraint backstops a concurrent creator that passed the
    // pre-check; surface the same guidance instead of a raw SqliteError.
    if ((e as Error & { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
      const matched = existingLedger();
      if (matched) throw nameTakenError(args.name, normalizedProjectKey, repoPath, matched.id);
      if (prefix !== null && db.prepare("SELECT 1 FROM ledgers WHERE bug_prefix=?").get(prefix)) throw prefixTaken();
      throw nameTakenError(args.name, normalizedProjectKey, repoPath);
    }
    throw e;
  }
  return {
    ...ledgerRecord(getLedger(db, id)),
    ...(distinctKey && { project_key_warning: "The submitted spelling selects a separate project. Use the returned project_key for this ledger. To include it in the original project too, call find_projects with the submitted key, then link_project_ledger." }),
  };
}

function nameTakenError(name: string, project: string, repoPath: string, existingId?: string): LedgerError {
  return new LedgerError(
    `A ledger named "${name}" already exists for project "${project}" and repository "${repoPath}". Use existing_ledger_id when present, or find_ledgers to recover it. Choose a different name only for a distinct audit.`,
    { code: "LEDGER_NAME_TAKEN", field: "name", retry: "never", extra: { suggested_tools: ["find_ledgers"], ...(existingId === undefined ? {} : { existing_ledger_id: existingId }) } },
  );
}

function ledgerRecord(row: LedgerRow) {
  if (row.tree_commit != null && row.tree_dirty !== null && row.tree_dirty !== 0 && row.tree_dirty !== 1) {
    throw new LedgerError("The ledger has an invalid stored tree state.", {
      code: "INVALID_STORED_DATA", field: "tree_dirty", retry: "manual_decision",
      extra: { ledger_id: row.id, tree_dirty: row.tree_dirty },
    });
  }
  return {
    ledger_id: row.id,
    project_key: row.project_key,
    repo_path: row.repo_path,
    name: row.name,
    bug_prefix: row.bug_prefix,
    tags: parseJsonArray(row.tags, "tags", { ledger_id: row.id }),
    status: row.status,
    tree_state: row.tree_commit == null ? "none" : { commit: row.tree_commit, dirty: row.tree_dirty == null ? null : row.tree_dirty === 1 },
    creator_model: row.creator_model,
    created_at: row.created_at,
  };
}

function validateFilterArray(raw: string, field: string, identity: Record<string, unknown>): void {
  try { parseJsonArray(raw, field, identity); }
  catch (error) {
    // JSON filters have always ignored non-string members. Keep that behavior;
    // a returned record still undergoes strict string-array validation.
    if (error instanceof LedgerError && error.code === "INVALID_JSON_ARRAY" && error.extra?.index !== undefined) return;
    throw error;
  }
}

// ---------- find_ledgers ----------

interface FindLedgersArgs {
  project_key?: string;
  dir?: string;
  name_fragment?: string;
  tags?: string[];
  status?: string;
  cursor?: string;
  limit?: number;
}

interface LedgerCursor {
  version: 1;
  scope: string;
  before_created_at: string;
  before_id: string;
}

function encodeLedgerCursor(cursor: LedgerCursor): string {
  return encodeBoundedCursor(cursor);
}

function decodeLedgerCursor(input: string): LedgerCursor {
  try {
    const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<LedgerCursor>;
    if (
      !parsed || Array.isArray(parsed) || parsed.version !== 1 ||
      typeof parsed.scope !== "string" ||
      typeof parsed.before_created_at !== "string" ||
      typeof parsed.before_id !== "string" || !parsed.before_id
    ) {
      throw new Error("invalid shape");
    }
    return parsed as LedgerCursor;
  } catch {
    throw new LedgerError("Invalid find_ledgers cursor. Use the next_cursor returned by the previous page.", {
      code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
    });
  }
}

export function findLedgers(db: Db, args: FindLedgersArgs) {
  const status = args.status ? parseEnum(args.status, ["open", "closed"], "status") : undefined;
  const dir = args.dir ? normalizeExistingPath(args.dir, "dir") : undefined;
  const nameFragment = args.name_fragment?.toLowerCase();
  const matchesName = nameFragment === undefined ? undefined : textMatcher(nameFragment);
  const tags = args.tags && args.tags.length > 0 ? canonicalTags(args.tags) : [];
  const cursor = args.cursor === undefined ? undefined : decodeLedgerCursor(args.cursor);
  registerTimestampSortKey(db);
  return readSnapshot(db, () => {
    const normalizedProjectKey = args.project_key === undefined ? undefined : existingProjectKey(db, args.project_key);
    const scope = JSON.stringify({ project_key: normalizedProjectKey ?? null, status: status ?? null, dir: dir ?? null, name_fragment: nameFragment ?? null, tags, order: "instant" });
    if (cursor && cursor.scope !== scope) {
      throw new LedgerError("The find_ledgers cursor does not match this filter set. Start a new page without a cursor.", {
        code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh",
      });
    }
    const limit = boundedReadLimit(args.limit, LIST_LIMIT_DEFAULT);
    const where: string[] = [];
    const params: string[] = [];
    if (normalizedProjectKey !== undefined) {
      where.push("project_key COLLATE BINARY = ?");
      params.push(normalizedProjectKey);
    }
    if (status !== undefined) {
      where.push("status = ?");
      params.push(status);
    }
    // A query directory matches an equal project root, either ancestor direction,
    // and the filesystem root. substr keeps path comparison case-sensitive.
    if (dir !== undefined && dir !== "/") {
      where.push("(repo_path = ? OR repo_path = '/' OR substr(repo_path, 1, length(?) + 1) = ? || '/' OR substr(?, 1, length(repo_path) + 1) = repo_path || '/')");
      params.push(dir, dir, dir, dir);
    }
    if (tags.length > 0) {
      for (const row of db.prepare(`SELECT id,tags FROM ledgers${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)
        .iterate(...params) as IterableIterator<{ id: string; tags: string }>) {
        validateFilterArray(row.tags, "tags", { ledger_id: row.id });
      }
      where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) AS requested_tag
        WHERE NOT EXISTS (SELECT 1 FROM json_each(ledgers.tags) AS stored_tag
          WHERE stored_tag.type='text' AND ledger_normalize_tag(stored_tag.value)=requested_tag.value))`);
      params.push(JSON.stringify(tags));
    }
    const after = cursor ? `((${CREATED_AT_INSTANT}, ${CREATED_AT_FALLBACK}, id) < (?,?,?))` : "1";
    const query = db.prepare(
      `SELECT id,created_at${nameFragment === undefined ? "" : ",name"}, ${after} AS is_after_cursor
        FROM ledgers${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
        ORDER BY ${CREATED_AT_INSTANT} DESC, ${CREATED_AT_FALLBACK} DESC, id DESC`,
    );
    const anchor: (number | string)[] = [];
    if (cursor) {
      const instant = timestampSortKey(cursor.before_created_at);
      anchor.push(instant, instant === UNKNOWN_TIMESTAMP_SORT_KEY ? cursor.before_created_at : "", cursor.before_id);
    }
    const rows = query.iterate(...anchor, ...params);
    type LedgerKey = Pick<LedgerRow, "id" | "created_at"> & { name?: string; is_after_cursor: number };
    const fetched: LedgerKey[] = [];
    let total = 0;
    for (const row of rows as IterableIterator<LedgerKey>) {
      if (matchesName !== undefined && !matchesName(row.name!)) continue;
      total += 1;
      if (!row.is_after_cursor) continue;
      if (fetched.length < limit + 1) fetched.push(row);
    }

    const hasNext = fetched.length > limit;
    const page = fetched.slice(0, limit);
    const last = page[page.length - 1];
    const hydrated = new Map<string, LedgerRow>();
    if (page.length > 0) {
      for (const row of db.prepare(`SELECT * FROM ledgers WHERE id IN (${page.map(() => "?").join(",")})`)
        .iterate(...page.map(row => row.id)) as IterableIterator<LedgerRow>) hydrated.set(row.id, row);
    }
    return {
      total,
      returned: page.length,
      next_cursor: hasNext && last
        ? encodeLedgerCursor({
            version: 1,
            scope,
            before_created_at: last.created_at,
            before_id: last.id,
          })
        : null,
      ledgers: page.map(row => ledgerRecord(hydrated.get(row.id) ?? getLedger(db, row.id))),
    };
  });
}

// ---------- aggregation helpers ----------

// Total bucket ordering, disjoint and complete: own resolution if not open,
// else duplicate, else refuted, else actionable open.
function bucketOf(b: Pick<BugRow, "resolution" | "verdict" | "duplicate_of_uid">): string {
  if (b.resolution !== "open") return b.resolution;
  if (b.duplicate_of_uid != null) return "duplicate";
  if (b.verdict === "refuted") return "refuted";
  return "actionable_open";
}

export function isActionableBug(bug: Pick<BugRow, "resolution" | "verdict" | "duplicate_of_uid">): boolean {
  return bucketOf(bug) === "actionable_open";
}

function lastItemEvent(db: Db, itemId: string) {
  return db.prepare("SELECT ledger_id,event_type FROM work_events WHERE subject_kind='item' AND subject_id=? ORDER BY id DESC LIMIT 1")
    .get(itemId) as { ledger_id: string; event_type: string } | undefined;
}

export function lastItemLedger(db: Db, itemId: string) {
  return lastItemEvent(db, itemId)?.ledger_id;
}

export function missingItem(db: Db, itemId: string, message = "Item not found.", field = "item_id", retry: "never" | "after_refresh" = "never"): never {
  const last = lastItemEvent(db, itemId);
  if (last?.event_type === "removed") {
    throw new LedgerError("Item removed. Use last_ledger_id as ledger_id with the same item_id in list_work_history or list_attachments.", {
      code: "ITEM_NOT_FOUND", field, retry: "never",
      extra: { removed: true, last_ledger_id: last.ledger_id, suggested_tools: ["list_work_history", "list_attachments"] },
    });
  }
  throw new LedgerError(message, { code: "ITEM_NOT_FOUND", field, retry });
}

// One reader per transaction. Historical write replies omit live status.
export function makeReferenceReader(db: Db, status: "none" | "tasks" | "all") {
  type Bug = Pick<BugRow, "ledger_id" | "seq" | "public_id" | "title" | "resolution" | "verdict" | "duplicate_of_uid">;
  type Item = Pick<WorkItemRow, "kind" | "content" | "status"> & { ledger_id: string };
  let bugs: Statement<[string], Bug> | undefined, items: Statement<[string], Item> | undefined;
  let canonical: CanonicalResolver | undefined;
  return {
    bug(uid: string) {
      bugs ??= db.prepare(`SELECT ledger_id,seq,public_id,title${status === "all" ? ",resolution,verdict,duplicate_of_uid" : ""} FROM bugs WHERE uid=?`);
      const row = bugs.get(uid);
      if (!row) return;
      const bug_id = row.public_id ?? formatBugId(row.seq);
      if (status === "all") {
        for (const [field, values] of [["resolution", RESOLUTIONS], ["verdict", VERDICTS]] as const) {
          if (!values.some(value => value === row[field])) throw new LedgerError(`Invalid stored bug ${field}.`, {
            code: "INVALID_STORED_DATA", field, retry: "manual_decision", extra: { ledger_id: row.ledger_id, bug_id },
          });
        }
      }
      return { ledger_id: row.ledger_id, bug_id, title: row.title,
        ...(status === "all" && { resolution: row.resolution, verdict: row.verdict, actionable: isActionableBug(row),
          ...(row.duplicate_of_uid === null ? {} : { canonical_bug_ref: (canonical ??= makeCanonicalResolver(db))(row.duplicate_of_uid).ref }) }) };
    },
    item(id: string) {
      items ??= db.prepare(`SELECT l.ledger_id,i.content${status === "none" ? "" : ",i.kind,i.status"}
        FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?`);
      const row = items.get(id);
      if (!row) return;
      if (status !== "none" && row.kind === "task" && row.status !== null && row.status !== "pending" && row.status !== "done") {
        throw new LedgerError("Invalid stored task status.", {
          code: "INVALID_STORED_DATA", field: "status", retry: "manual_decision", extra: { ledger_id: row.ledger_id, item_id: id },
        });
      }
      return { ledger_id: row.ledger_id, title: row.content,
        ...(status !== "none" && row.kind === "task" && { task_status: row.status ?? "pending" }) };
    },
  };
}

function requireKnownResolutions(db: Db, scope: { ledger_id?: string; project_key?: string; ledger_ids?: string[] | null }): void {
  const where: string[] = [];
  const params: string[] = [];
  if (scope.ledger_id !== undefined) { where.push("b.ledger_id=?"); params.push(scope.ledger_id); }
  if (scope.project_key !== undefined) { where.push("l.project_key COLLATE BINARY=?"); params.push(scope.project_key); }
  if (scope.ledger_ids) {
    where.push(`b.ledger_id IN (${scope.ledger_ids.map(() => "?").join(",")})`);
    params.push(...scope.ledger_ids);
  }
  const scoped = `FROM bugs b JOIN ledgers l ON l.id=b.ledger_id WHERE ${where.join(" AND ") || "1"}`;
  const bad = db.prepare(`SELECT b.ledger_id,b.seq,b.public_id,b.resolution ${scoped}
    AND (b.resolution IS NULL OR typeof(b.resolution)<>'text' OR b.resolution COLLATE BINARY NOT IN ('open','fixed','already_fixed','wont_fix')) LIMIT 1`).get(...params) as
    { ledger_id: string; seq: number; public_id: string | null; resolution: unknown } | undefined;
  if (bad) throw new LedgerError("A bug has an unrecognized stored resolution. Inspect it before counting or closing work.", {
    code: "INVALID_STORED_DATA", field: "resolution", retry: "manual_decision",
    extra: { ledger_id: bad.ledger_id, bug_id: bad.public_id ?? formatBugId(bad.seq),
      resolution: typeof bad.resolution === "string" ? bad.resolution : null },
  });
  // Excluding a duplicate from open work is safe only if it reaches a real root.
  const resolve = makeCanonicalResolver(db);
  for (const target of db.prepare(`SELECT b.duplicate_of_uid ${scoped} AND b.duplicate_of_uid IS NOT NULL`)
    .pluck().iterate(...params) as Iterable<string>) resolve(target);
}

// ---------- ledger_detail ----------

const CLOSED_WITH_BUGS = "This ledger is closed but has actionable bugs. Check remaining_work and use reopen_ledger before ordinary writes.";

export function ledgerDetail(db: Db, args: { ledger_id: string }) {
  return readSnapshot(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    requireKnownResolutions(db, { ledger_id: ledger.id });
    const bugs = db.prepare(
      "SELECT seq, public_id, severity, confidence, categories, resolution, verdict, duplicate_of_uid, reporter_actor, verifier_actor FROM bugs WHERE ledger_id = ?",
    );

    const severityCounts: Record<string, number> = Object.assign(Object.create(null), Object.fromEntries(SEVERITIES.map((s) => [s, 0])));
    const confidenceCounts: Record<string, number> = Object.assign(Object.create(null), Object.fromEntries(CONFIDENCES.map((c) => [c, 0])));
    const categoryCounts: Record<string, number> = Object.create(null);
    const buckets: Record<string, number> = { fixed: 0, already_fixed: 0, wont_fix: 0, duplicate: 0, refuted: 0, actionable_open: 0 };
    const matrix: Record<string, Record<string, number>> = {};
    for (const r of RESOLUTIONS) matrix[r] = Object.fromEntries(VERDICTS.map((v) => [v, 0]));

    let totalBugs = 0;
    let selfVerified = 0;
    for (const b of bugs.iterate(ledger.id) as IterableIterator<Pick<BugRow, "seq" | "public_id" | "severity" | "confidence" | "categories" | "resolution" | "verdict" | "duplicate_of_uid" | "reporter_actor" | "verifier_actor">>) {
      totalBugs += 1;
      severityCounts[b.severity] = (severityCounts[b.severity] ?? 0) + 1;
      confidenceCounts[b.confidence] = (confidenceCounts[b.confidence] ?? 0) + 1;
      const seenCategories = new Set<string>();
      for (const c of parseJsonArray(b.categories, "categories", { ledger_id: ledger.id, bug_id: b.public_id ?? formatBugId(b.seq) })) {
        const normalized = normalizeEnum(c);
        const category = (CATEGORIES as readonly string[]).includes(normalized) ? normalized : c;
        if (seenCategories.has(category)) continue;
        seenCategories.add(category);
        categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
      }
      buckets[bucketOf(b)] += 1;
      matrix[b.resolution][b.verdict] += 1;
      if (b.verifier_actor != null && b.verifier_actor === b.reporter_actor) selfVerified += 1;
    }
    const tasks = db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(i.status='done'),0) AS done,
      COALESCE(SUM(i.status IS NOT 'done' AND i.assigned_to IS NULL),0) AS unassigned_remaining
      FROM list_items i JOIN lists l ON l.id=i.list_id
      WHERE l.ledger_id=? AND i.kind='task'`).get(ledger.id) as { total: number; done: number; unassigned_remaining:number };
    const taskCounts = { total: tasks.total, done: tasks.done, remaining: tasks.total - tasks.done, unassigned_remaining:tasks.unassigned_remaining };

    const pendingQueue = pendingQueueItems(db, { ledger_id: ledger.id });
    let suggestedAction = null;
    if (ledger.status === "closed" && buckets.actionable_open > 0) {
      suggestedAction = CLOSED_WITH_BUGS;
    } else if (ledger.status === "open" && (totalBugs > 0 || taskCounts.total > 0)
      && buckets.actionable_open === 0 && taskCounts.remaining === 0 && pendingQueue === 0) {
      suggestedAction = "No actionable bugs or pending tasks remain. If the audit is complete, seal it with close_ledger.";
    }

    return {
      ...ledgerRecord(ledger),
      total_bugs: totalBugs,
      task_counts: taskCounts,
      pending_queue_items: pendingQueue,
      severity_counts: severityCounts,
      confidence_counts: confidenceCounts,
      category_counts: categoryCounts, // non-exclusive: totals may exceed bug count
      buckets,
      resolution_verdict_matrix: matrix,
      // Rubber-stamp visibility: how many verdicts were recorded by the same actor
      // that reported the bug. High relative to total verdicts means the ledger was
      // largely never seen by a second pair of eyes.
      self_verified_count: selfVerified,
      suggested_action: suggestedAction,
    };
  });
}

// ---------- close_ledger ----------

function pendingQueueItems(db: Db, scope: { ledger_id: string } | { project_key: string }): number {
  const byLedger = "ledger_id" in scope;
  const ledgerFilter = byLedger ? "q.ledger_id=?" : "q.ledger_id IN (SELECT id FROM ledgers WHERE project_key COLLATE BINARY=?)";
  return (db.prepare(`SELECT COUNT(*) AS total FROM queue_items i JOIN queues q ON q.id=i.queue_id
    WHERE ${ledgerFilter} AND i.state<>'done'`).get(byLedger ? scope.ledger_id : scope.project_key) as { total: number }).total;
}

export function closeLedger(db: Db, args: { ledger_id: string }) {
  return immediateTx(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    if (ledger.status !== "closed") requireKnownResolutions(db, { ledger_id: ledger.id });
    const bugs = db.prepare(`SELECT COUNT(*) AS c FROM bugs
      WHERE ledger_id=? AND resolution='open' AND duplicate_of_uid IS NULL AND verdict<>'refuted'`)
      .get(ledger.id) as { c: number };
    if (ledger.status === "closed") {
      return { ledger_id: ledger.id, status: "closed", note: bugs.c > 0 ? CLOSED_WITH_BUGS : "already closed" };
    }
    const tasks = db.prepare(`SELECT COUNT(*) AS c FROM list_items i JOIN lists l ON l.id=i.list_id
      WHERE l.ledger_id=? AND i.kind='task' AND i.status IS NOT 'done'`).get(ledger.id) as { c: number };
    const queued = pendingQueueItems(db, { ledger_id: ledger.id });
    if (bugs.c > 0 || tasks.c > 0 || queued > 0) {
      throw new LedgerError(queued > 0
        ? "Unfinished work blocks closure. Use find_queue_items with this ledger in ledger_ids to check waiting, reserved and parked entries."
        : "Ledger still has actionable work and cannot be closed.", {
        code:"WORK_REMAINS",retry:"after_refresh",
        extra:{actionable_bugs:bugs.c,pending_tasks:tasks.c,...(queued > 0 ? {pending_queue_items:queued} : {}),
          suggested_tools:["remaining_work","ledger_summary",...(queued > 0 ? ["find_queue_items","list_queues","list_queue_items"] : [])]},
      });
    }
    db.prepare("UPDATE ledgers SET status = 'closed' WHERE id = ?").run(ledger.id);
    return { ledger_id: ledger.id, status: "closed" };
  });
}

export function projectSummary(db: Db, args: { project_key: string }) {
  return readSnapshot(db, () => {
    const key = existingProjectKey(db, args.project_key);
    const ledgers = db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(status='open'),0) AS open FROM ledgers WHERE project_key COLLATE BINARY=?`)
      .get(key) as { total: number; open: number };
    if (ledgers.total === 0) throw noLedgersForKey(key);
    requireKnownResolutions(db, { project_key: key });
    const bugs = db.prepare(`SELECT COUNT(*) AS c FROM bugs b JOIN ledgers l ON l.id=b.ledger_id
      WHERE l.project_key COLLATE BINARY=? AND b.resolution='open' AND b.duplicate_of_uid IS NULL AND b.verdict<>'refuted'`)
      .get(key) as { c: number };
    const tasks = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(i.status='done'),0) AS done,
      COALESCE(SUM(i.status IS NOT 'done' AND i.assigned_to IS NULL),0) AS unassigned_remaining
      FROM list_items i JOIN lists wl ON wl.id=i.list_id JOIN ledgers l ON l.id=wl.ledger_id
      WHERE l.project_key COLLATE BINARY=? AND i.kind='task'`).get(key) as { total: number; done: number; unassigned_remaining:number };
    const paths = db.prepare("SELECT DISTINCT repo_path FROM ledgers WHERE project_key COLLATE BINARY=? ORDER BY repo_path")
      .all(key) as { repo_path: string }[];
    return {
      project_key:key,
      ledger_counts:{total:ledgers.total,open:ledgers.open,closed:ledgers.total-ledgers.open},
      repo_paths:paths.map(row=>row.repo_path),
      actionable_bugs:bugs.c,
      task_counts:{total:tasks.total,done:tasks.done,remaining:tasks.total-tasks.done,unassigned_remaining:tasks.unassigned_remaining},
      remaining_total:bugs.c+tasks.total-tasks.done,
    };
  });
}

// Cursor lengths can shrink between rows, especially on the final page.
// Count each entry once, then check the actual cursor for each viable prefix.
function workPage<T, R extends object>(rows: T[], entries: readonly unknown[], maxBytes: number | undefined,
  cursor: (row: T) => string, render: (count: number, next_cursor: string | null) => R) {
  const next = (count: number) => count && count < rows.length ? cursor(rows[count - 1]) : null;
  if (maxBytes === undefined) return render(entries.length, next(entries.length));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_048_576) {
    throw new LedgerError("Use max_bytes between 1 and 1048576.", { code: "INVALID_MAX_BYTES", field: "max_bytes" });
  }
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const empty = render(0, null);
  if (!entries.length && bytes(empty) <= maxBytes) return empty;
  let fixed = bytes(empty) - bytes({ returned: 0, next_cursor: null });
  let fit = 0;
  for (let i = 0; i < entries.length; i++) {
    fixed += bytes(entries[i]) + (i ? 1 : 0);
    if (fixed > maxBytes) break;
    if (fixed + bytes({ returned: i + 1, next_cursor: next(i + 1) }) <= maxBytes) fit = i + 1;
  }
  if (!fit) throw new LedgerError("Increase max_bytes to return a work page.", { code: "BUDGET_TOO_SMALL", field: "max_bytes" });
  return render(fit, next(fit));
}

export function remainingWork(db: Db, args: {
  ledger_id?: string; project_key?: string; kind?: string; created_by?: string; assigned_to?: string | null;
  live?: boolean; limit?: number; cursor?: string; max_bytes?: number;
}) {
  return readSnapshot(db, () => {
    if ((args.ledger_id === undefined) === (args.project_key === undefined)) {
      throw new LedgerError("Pass exactly one of ledger_id or project_key.", { code:"WORK_SCOPE_REQUIRED" });
    }
    const key = args.project_key === undefined ? undefined : existingProjectKey(db, args.project_key);
    if (args.ledger_id) getLedger(db,args.ledger_id);
    else if (!(db.prepare("SELECT 1 FROM ledgers WHERE project_key COLLATE BINARY=?").get(key))) {
      throw noLedgersForKey(key!);
    }
    const kind = args.kind === undefined ? undefined : parseEnum(args.kind,["bug","task"],"kind");
    if (kind !== "task") requireKnownResolutions(db, args.ledger_id === undefined ? { project_key: key } : { ledger_id: args.ledger_id });
    const scope = JSON.stringify({ledger_id:args.ledger_id??null,project_key:key??null,kind:kind??null,
      created_by:args.created_by??null,assigned_to:args.assigned_to??null, ...(args.assigned_to === null && { unassigned: true }),
      ...(args.max_bytes !== undefined && { compact: true }), ...(args.live && { live: true }) });
    let after: [string,string,string] | undefined;
    let previousFingerprint: string | undefined;
    if (args.cursor !== undefined) {
      const decoded=decodeWorkCursor(args.cursor,"remaining_work");
      if(decoded.scope!==scope)throw new LedgerError("The remaining_work cursor does not match these filters.",{code:"CURSOR_MISMATCH",field:"cursor",retry:"after_refresh"});
      if(!args.live && decoded.fingerprint===undefined)throw new LedgerError("This cursor was made by an older server version. Restart remaining_work without a cursor.",{code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh"});
      if (!args.live) previousFingerprint=decoded.fingerprint;
      try {
        const parsed: unknown = JSON.parse(decoded.after);
        if (!Array.isArray(parsed) || parsed.length !== 3 || parsed.some(value => typeof value !== "string") || !parsed[0]
          || (parsed[1] !== "bug" && parsed[1] !== "task")) throw new Error("invalid cursor");
        after=parsed as [string,string,string];
      } catch {
        throw new LedgerError("Invalid remaining_work cursor. Restart without a cursor.", { code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh" });
      }
    }
    const where:string[]=[];const params:unknown[]=[];
    if(args.ledger_id){where.push("ledger_id=?");params.push(args.ledger_id);}else{where.push("project_key COLLATE BINARY=?");params.push(key);}
    if(kind){where.push("kind=?");params.push(kind);}
    if(args.created_by){where.push("created_by=?");params.push(args.created_by);}
    if (args.assigned_to === null) where.push("assigned_to IS NULL");
    else if (args.assigned_to) {
      const trimmed = args.assigned_to.trim();
      where.push(trimmed === args.assigned_to ? "assigned_to=?" : "(assigned_to=? OR assigned_to=?)");
      params.push(args.assigned_to); if (trimmed !== args.assigned_to) params.push(trimmed);
    }
    const work=`WITH work AS (
      SELECT 'bug' AS kind,b.ledger_id,printf('%016d',b.seq) AS sort_id,COALESCE(b.public_id,'B-'||printf('%03d',b.seq)) AS record_id,
        b.title AS title,b.reporter_actor AS created_by,b.assigned_to AS assigned_to,b.revision AS revision,NULL AS list_id,
        l.name AS ledger_name,l.project_key,l.repo_path,
        b.work_state IS NOT NULL AS has_work_state,b.blocking_reason IS NOT NULL AS has_blocker
      FROM bugs b JOIN ledgers l ON l.id=b.ledger_id
      WHERE b.resolution='open' AND b.duplicate_of_uid IS NULL AND b.verdict<>'refuted'
      UNION ALL
      SELECT 'task',wl.ledger_id,i.id,i.id,i.content,i.created_by,i.assigned_to,NULL,i.list_id,
        l.name,l.project_key,l.repo_path,NULL,NULL
      FROM list_items i JOIN lists wl ON wl.id=i.list_id JOIN ledgers l ON l.id=wl.ledger_id
      WHERE i.kind='task' AND i.status IS NOT 'done'
    )`;
    const baseWhere=where.join(" AND ");
    const { fingerprint, total } = args.live
      ? { fingerprint: undefined, total: db.prepare(work + " SELECT count(*) FROM work WHERE " + baseWhere).pluck().get(...params) as number }
      : metadataFingerprint(db.prepare(`${work} SELECT ledger_id,kind,sort_id FROM work WHERE ${baseWhere}
      ORDER BY ledger_id,kind,sort_id`).raw().iterate(...params) as IterableIterator<unknown[]>);
    if(previousFingerprint!==undefined&&previousFingerprint!==fingerprint)throw new LedgerError("The matching work records changed. Restart without a cursor.",{
      code:"CURSOR_STALE",field:"cursor",retry:"after_refresh"});
    const pageWhere=[...where];const pageParams=[...params];
    if(after){pageWhere.push("(ledger_id>? OR (ledger_id=? AND (kind>? OR (kind=? AND sort_id>?))))");pageParams.push(after[0],after[0],after[1],after[1],after[2]);}
    const limit=boundedReadLimit(args.limit,LIST_LIMIT_DEFAULT);pageParams.push(limit+1);
    const rows=db.prepare(`${work} SELECT * FROM work WHERE ${pageWhere.join(" AND ")}
      ORDER BY ledger_id,kind,sort_id LIMIT ?`).all(...pageParams) as Array<{
        kind:"bug"|"task";ledger_id:string;sort_id:string;record_id:string;title:string;created_by:string;
        assigned_to:string|null;revision:number|null;list_id:string|null;ledger_name:string;project_key:string;repo_path:string;
        has_work_state:number|null;has_blocker:number|null;
      }>;
    const compact = args.max_bytes !== undefined;
    const records = rows.slice(0, limit).map(({ sort_id: _, has_work_state, has_blocker, ...row }) => ({
      ...row, ...(compact && itemTitle(row.title)),
      ...(row.kind === "bug" && { has_work_state: !!has_work_state, has_blocker: !!has_blocker }),
    }));
    const pending_queue_items = pendingQueueItems(db, args.ledger_id === undefined ? { project_key: key! } : { ledger_id: args.ledger_id });
    return workPage(rows, records, args.max_bytes,
      last => encodeWorkCursor({ version: 1, scope, after: JSON.stringify([last.ledger_id, last.kind, last.sort_id]), fingerprint }),
      (returned, next_cursor) => ({
        scope: { ledger_id: args.ledger_id ?? null, project_key: key ?? null },
        filters: { kind: kind ?? null, created_by: args.created_by ?? null, assigned_to: args.assigned_to ?? null,
          ...(args.assigned_to === null && { unassigned: true }) },
        total, pending_queue_items, returned, next_cursor, records: records.slice(0, returned),
        ...(compact && { max_bytes: args.max_bytes, budget_scope: "result_data" as const }),
      }));
  });
}

// ---------- reopen_ledger ----------

// The inverse of close_ledger: unseal a ledger so normal writes are accepted again.
// close_ledger is reversible by design, otherwise an audit sealed prematurely could
// only be edited through the correct_bug override path. Idempotent like close_ledger.
export function reopenLedger(db: Db, args: { ledger_id: string }) {
  return immediateTx(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    if (ledger.status === "open") return { ledger_id: ledger.id, status: "open", note: "already open" };
    db.prepare("UPDATE ledgers SET status = 'open' WHERE id = ?").run(ledger.id);
    return { ledger_id: ledger.id, status: "open" };
  });
}

// ---------- add_bug ----------

export interface ReproductionInput {
  steps: string[];
  observed: string;
  expected: string;
}

export interface AddBugArgs extends ForceOpts {
  ledger_id: string;
  request_id?: string;
  title: string;
  location: LocationInput | CapturedLocation;
  additional_locations?: (LocationInput | CapturedLocation)[];
  code_path: string;
  invariant: string;
  failure: string;
  evidence: string;
  reproduction: ReproductionInput;
  smallest_safe_fix: string;
  severity: string;
  confidence: string;
  categories: string[];
  tags?: string[];
  false_positive_risk?: string;
  possible_duplicate_note?: string;
  actor_id: string;
  model?: string;
  // Initial verdict for a finder that verified before writing: the bug is born
  // with the verdict already recorded and the reporter as verifier, in the same
  // transaction as the insert, so no reader can observe a pending state under
  // the same revision that later carries the verdict.
  verdict?: string;
  verdict_rationale?: string;
  counter_evidence?: string;
  // Leaves the earlier reports out of the reply, for a reviewer who must not see them yet.
  blind_review?: boolean;
}

interface AddedBugResult {
  bug_id: string;
  ledger_id: string;
  existing_bugs_on_same_file: {
    bug_id: string; title: string; verdict: string; resolution: string; actionable?: boolean; canonical_bug_ref?: BugRef;
  }[];
  existing_bugs_on_same_file_total: number;
}
export interface ReportedBugResult extends AddedBugResult {
  revision: number;
  status: string;
  self_verified: boolean;
  locations: { primary: boolean; path: string; start_line: number; end_line: number; truncated: boolean; metadata_only?: true }[];
}
interface InternalBugReceipt {
  request: WriteRequest;
  return_receipt_result: true;
}

/** Prepare raw declared anchors before public report capture changes their shape. */
export function prepareBugWriteRequest(args: Omit<AddBugArgs, "location" | "additional_locations"> & {
  location: LocationAnchorInput | CapturedLocation; additional_locations?: (LocationAnchorInput | CapturedLocation)[];
}): WriteRequest | undefined {
  if (args.request_id === undefined) return undefined;
  const locationIntent = (location: LocationAnchorInput | CapturedLocation) => "excerpt" in location
    ? { path: location.path, start_line: location.start_line, end_line: location.end_line,
      ...(location.metadata_only ? { metadata_only: true } : {}) } : location;
  return prepareWriteRequest({ ledger_id: args.ledger_id, operation: "report_bug", actor_id: args.actor_id, request_id: args.request_id,
    payload: { title: args.title, location: locationIntent(args.location), additional_locations: args.additional_locations?.map(locationIntent),
      code_path: args.code_path, invariant: args.invariant, failure: args.failure, evidence: args.evidence, reproduction: args.reproduction,
      smallest_safe_fix: args.smallest_safe_fix, severity: args.severity, confidence: args.confidence, categories: args.categories, tags: args.tags,
      false_positive_risk: args.false_positive_risk, possible_duplicate_note: args.possible_duplicate_note, model: args.model,
      verdict: args.verdict, verdict_rationale: args.verdict_rationale, counter_evidence: args.counter_evidence, force: args.force, reason: args.reason,
      ...(args.blind_review ? { blind_review: true } : {}) } });   // absent unless set, so saved request keys still match
}

function addedBugResult(result: AddedBugResult): AddedBugResult {
  return { bug_id: result.bug_id, ledger_id: result.ledger_id, existing_bugs_on_same_file: result.existing_bugs_on_same_file,
    existing_bugs_on_same_file_total: result.existing_bugs_on_same_file_total };
}

// report_bug resolves and captures locations before calling addBug in the same
// synchronous call. A CapturedLocation already carries that excerpt, so skip a
// redundant disk read. Raw LocationInput (direct callers) is captured here.
function ensureCaptured(projectPath: string, loc: LocationInput | CapturedLocation): CapturedLocation {
  requireRawText(loc, ["path", "excerpt", "content_hash", "file_hash"]);
  if ("excerpt" in loc && typeof loc.excerpt === "string") return loc;
  return validateAndCapture(projectPath, loc);
}

function canonicalCategories(values: string[]): string[] {
  const invalid = values.findIndex((value, index) => !Object.hasOwn(values, index) || typeof value !== "string");
  if (invalid !== -1) {
    throw new LedgerError("categories must contain only category strings.", {
      code: "INVALID_CATEGORY", field: "categories", allowed: [...CATEGORIES], extra: { index: invalid },
    });
  }
  return [...new Set(values.map(category => parseEnum(category, CATEGORIES, "category")))].sort();
}

export function addBug(db: Db, args: AddBugArgs): AddedBugResult;
export function addBug(db: Db, args: AddBugArgs, internal: InternalBugReceipt): ReportedBugResult;
export function addBug(db: Db, args: AddBugArgs, internal?: InternalBugReceipt): AddedBugResult | ReportedBugResult {
  registerLocationPath(db);
  if (internal && (internal.request.operation !== "report_bug" || internal.request.ledger_id !== args.ledger_id
    || internal.request.actor_id !== args.actor_id || internal.request.request_id !== args.request_id)) {
    throw new LedgerError("The prepared report request does not match its write arguments.", { code: "INVALID_REQUEST", field: "request_id" });
  }
  const request = internal?.request ?? prepareBugWriteRequest(args);
  const previous = lookupWriteReceipt<ReportedBugResult>(db, request);
  if (previous !== undefined) return internal ? previous : addedBugResult(previous);
  requireWorkActor(args.actor_id);
  requireRawText(args, ["title", "code_path", "invariant", "failure", "evidence", "smallest_safe_fix",
    "actor_id", "model", "verdict_rationale", "counter_evidence", "false_positive_risk", "possible_duplicate_note", "reason"]);
  const ledger = request ? getLedger(db, args.ledger_id) : requireOpenLedger(db, args.ledger_id, args);
  const severity = parseEnum(args.severity, SEVERITIES, "severity");
  const confidence = parseEnum(args.confidence, CONFIDENCES, "confidence");
  if (!Array.isArray(args.categories) || args.categories.length === 0) {
    throw new LedgerError("categories is required and must be non-empty.", {
      field: "categories", allowed: [...CATEGORIES], example: { categories: ["logic_bug"] },
    });
  }
  // Sort to a canonical order: categories are a set, so reordering the same members must not
  // read as a change (it would otherwise log a forced edit and bump the revision in editBug).
  const categories = canonicalCategories(args.categories);
  for (const f of ["title", "code_path", "invariant", "failure", "evidence", "smallest_safe_fix"] as const) {
    if (!args[f] || !args[f].trim()) {
      throw new LedgerError(`${f} is required and must be non-empty.`);
    }
  }
  const repro = args.reproduction;
  if (!repro || !Array.isArray(repro.steps) || repro.steps.length === 0
    || repro.steps.findIndex((step, index) => !Object.hasOwn(repro.steps, index) || typeof step !== "string" || !step.trim()) !== -1
    || typeof repro.observed !== "string" || !repro.observed.trim()
    || typeof repro.expected !== "string" || !repro.expected.trim()) {
    throw new LedgerError("reproduction requires non-empty steps, observed, and expected.", {
      field: "reproduction",
      example: { reproduction: { steps: ["call f() with null"], observed: "throws", expected: "returns []" } },
    });
  }
  // Same shape rules as editBug's verdict axis: a verdict needs its reasoning in
  // the same call, and the reasoning fields are verdict satellites, never standalone.
  // "pending" is not accepted: it is the absence of a verdict, so omit the field.
  const initialVerdict = args.verdict === undefined
    ? null
    : parseEnum(args.verdict, ["confirmed", "partial", "refuted"], "verdict");
  if (initialVerdict === null && (args.verdict_rationale !== undefined || args.counter_evidence !== undefined)) {
    throw new LedgerError("verdict_rationale and counter_evidence may be supplied only with verdict.", {
      code: "INVALID_VERDICT_METADATA",
      field: "verdict_rationale",
    });
  }
  if (initialVerdict !== null && (!args.verdict_rationale?.trim() || !args.counter_evidence?.trim())) {
    throw new LedgerError(
      "An initial verdict requires verdict_rationale and counter_evidence in the same call. A verdict with no recorded reasoning serves no later reader.",
      {
        code: "INVALID_VERDICT",
        example: { verdict: "confirmed", verdict_rationale: "<why this verdict>", counter_evidence: "<what was considered against it>" },
      },
    );
  }
  // File I/O stays outside the transaction: never hold the write lock during reads
  // from disk. A pre-captured location (from report_bug) is trusted as-is, removing
  // the redundant second read on the hottest write path.
  let primary: CapturedLocation, additionals: CapturedLocation[];
  try {
    primary = ensureCaptured(ledger.repo_path, args.location);
    additionals = (args.additional_locations ?? []).map((location) => ensureCaptured(ledger.repo_path, location));
  } catch (error) {
    const completed = lookupWriteReceipt<ReportedBugResult>(db, request);
    if (completed !== undefined) return internal ? completed : addedBugResult(completed);
    throw error;
  }

  const result = executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    requireOpenLedger(db, args.ledger_id, args); // re-check under the write lock
    const seq = nextBugSeq(db, ledger.id);
    db.prepare(`
      INSERT INTO bugs (ledger_id, seq, title, code_path, invariant, failure, evidence, reproduction, smallest_safe_fix,
        severity, confidence, categories, tags, false_positive_risk, possible_duplicate_note,
        reporter_actor, reporter_model, created_at,
        verdict, verdict_rationale, counter_evidence, verifier_actor, verified_at, uid, public_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      ledger.id, seq, args.title, args.code_path, args.invariant, args.failure, args.evidence,
      stringifyJsonValue(repro, "reproduction"), args.smallest_safe_fix, severity, confidence,
      JSON.stringify(categories), JSON.stringify(canonicalTags(args.tags ?? [])),
      args.false_positive_risk ?? null, args.possible_duplicate_note ?? null,
      args.actor_id, args.model ?? null, nowIso(),
      initialVerdict ?? "pending",
      initialVerdict ? args.verdict_rationale! : null,
      initialVerdict ? args.counter_evidence! : null,
      initialVerdict ? args.actor_id : null,
      initialVerdict ? nowIso() : null,
      `bug:${ledger.id}:${seq}`,
      ledger.bug_prefix === null ? null : `B-${ledger.bug_prefix}-${String(seq).padStart(3, "0")}`,
    );
    // Drop exact-duplicate ranges: the same (path, start_line, end_line) never needs storing
    // twice (a repeated submission, or a real path and a symlink alias resolving to one file).
    // Primary is first so it always survives; idx is reassigned contiguously below.
    const locs = dedupeLocations([primary, ...additionals]);
    const stmt = db.prepare("INSERT INTO bug_locations (ledger_id, bug_seq, idx, path, start_line, end_line, excerpt, truncated, content_hash, file_hash, metadata_only) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
    locs.forEach((l, i) => stmt.run(ledger.id, seq, i, l.path, l.start_line, l.end_line, l.excerpt, l.truncated ? 1 : 0,
      l.content_hash, l.file_hash ?? null, l.metadata_only ? 1 : 0));
    // Spec: every forced write is logged with its reason. A forced add (e.g.
    // past a sealed ledger) must leave a trace beyond the row itself.
    if (args.force) logEdit(db, ledger.id, seq, args.actor_id, "created", null, "forced", args);
    // A bug filed as refuted is excluded from actionable totals from the start;
    // record the verdict edit so the change feed reports it like verify_bug does.
    if (initialVerdict === "refuted") logEdit(db, ledger.id, seq, args.actor_id, "verdict", "pending", "refuted", args);
    // Build all database-dependent response fields before committing. A hint
    // or public-ID lookup failure must roll back the report, not invite a retry
    // after a successful insert.

    // Passive dedup hint: existing bugs on the same file, with verdict and
    // resolution shown so a finder about to re-report a refuted claim sees it.
    // Capped: a hotspot file in a large ledger must not inflate every report
    // response; the total tells the finder how much the list omits.
    // Nearest first: a report on the same lines is the likeliest duplicate, so the
    // cap must not hide it behind older reports elsewhere in the file. distance is
    // the gap in lines to the new primary range, 0 when they share a line, taken
    // from the report's closest location on this file. Equally near reports stay
    // oldest first, a stable head.
    // Match each location once. Keep only sequence numbers until the capped title lookup.
    const hint = db.prepare(`
      WITH matches AS MATERIALIZED (
        SELECT b.seq, MIN(MAX(l.start_line - ?, ? - l.end_line, 0)) AS distance FROM bugs b
        JOIN bug_locations l ON l.ledger_id = b.ledger_id AND l.bug_seq = b.seq
        WHERE b.ledger_id = ? AND ledger_absolute_location(?,l.path) = ? AND b.seq != ?
        GROUP BY b.seq
      )
      SELECT b.seq,b.title,b.verdict,b.resolution,b.duplicate_of_uid,(SELECT COUNT(*) FROM matches) AS total
      FROM (SELECT seq, distance FROM matches ORDER BY distance, seq LIMIT ?) m JOIN bugs b ON b.ledger_id=? AND b.seq=m.seq ORDER BY m.distance, b.seq
    `).all(primary.end_line, primary.start_line, ledger.id, ledger.repo_path, resolve(ledger.repo_path, primary.path), seq, SAME_FILE_HINT_CAP, ledger.id) as
      (Pick<BugRow, "seq" | "title" | "verdict" | "resolution" | "duplicate_of_uid"> & { total: number })[];
    const hintTotal = hint[0]?.total ?? 0;

    const reportedId = publicBugId(db, ledger.id, seq);
    const hints: AddedBugResult["existing_bugs_on_same_file"] = [];
    let resolveCanonical: CanonicalResolver | undefined;
    for (const h of args.blind_review ? [] : hint) {
      // Corrupt historical hints must not invalidate the new report's response.
      if (typeof h.title !== "string" || /[\uD800-\uDFFF]/u.test(h.title)
        || !VERDICTS.some(verdict => verdict === h.verdict) || !RESOLUTIONS.some(resolution => resolution === h.resolution)
        || !Number.isSafeInteger(h.seq) || h.seq < 1) continue;
      const legacyId = formatBugId(h.seq), bugId = publicBugId(db, ledger.id, h.seq);
      if (typeof bugId !== "string" || (bugId !== legacyId && !isCanonicalPublicBugId(bugId))) continue;
      let canonical: BugRef | undefined;
      if (h.duplicate_of_uid != null) {
        try { canonical = (resolveCanonical ??= makeCanonicalResolver(db))(h.duplicate_of_uid).ref; }
        catch (error) {
          if (error instanceof LedgerError && error.code === "DUPLICATE_GRAPH_INVALID") continue;
          throw error;
        }
      }
      hints.push({ bug_id: bugId, title: h.title, verdict: h.verdict, resolution: h.resolution,
        ...(canonical ? { actionable: false, canonical_bug_ref: canonical } : {}) });
    }
    const added = {
      bug_id: reportedId,
      ledger_id: ledger.id,
      existing_bugs_on_same_file: hints,
      existing_bugs_on_same_file_total: hintTotal,
    };
    if (!request) return added;
    const status = initialVerdict ?? "pending";
    return { ...added, revision: 1, status, self_verified: status !== "pending",
      locations: locs.map((location, index) => ({ primary: index === 0, path: location.path, start_line: location.start_line,
        end_line: location.end_line, truncated: location.truncated,
        ...(location.metadata_only ? { metadata_only: true as const } : {}) })) };
  }));
  return internal ? result as ReportedBugResult : addedBugResult(result);
}

// ---------- list_bugs ----------

interface ListBugsArgs {
  ledger_id: string;
  severity?: string;
  confidence?: string;
  verdict?: string;
  resolution?: string;
  category?: string;
  tag?: string;
  title_fragment?: string;
  file?: string;
  is_duplicate?: boolean;
  self_verified?: boolean;
  actionable_only?: boolean;
  limit?: number;
  cursor?: string;
}

interface ListCursor {
  version: 1;
  ledger_id: string;
  scope: string;
  before_seq: number;
}

function encodeListCursor(cursor: ListCursor): string {
  return encodeBoundedCursor(cursor);
}

function decodeListCursor(input: string): ListCursor {
  try {
    const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<ListCursor>;
    if (
      !parsed || Array.isArray(parsed) || parsed.version !== 1 ||
      typeof parsed.ledger_id !== "string" ||
      typeof parsed.scope !== "string" ||
      !Number.isSafeInteger(parsed.before_seq) ||
      (parsed.before_seq as number) < 1
    ) {
      throw new Error("invalid shape");
    }
    return parsed as ListCursor;
  } catch {
    throw new LedgerError("Invalid list_bugs cursor. Use the next_cursor returned by the previous page.", {
      code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
    });
  }
}

export function listBugs(db: Db, args: ListBugsArgs) {
  // Existing file aliases require filesystem canonicalization. Resolve them
  // before opening the read transaction so filesystem I/O never pins a WAL read.
  const repoPath = args.file === undefined ? undefined : getLedger(db, args.ledger_id).repo_path;
  const input = args.file === undefined ? undefined : readFilterPath(args.file, "file");
  const fileFallback = input === undefined ? undefined : normalizeFilterPath(repoPath!, input);
  const fileExact = input === undefined ? undefined : exactProjectPath(repoPath!, input);
  if (args.file !== undefined) registerLocationPath(db);
  return readSnapshot(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    const exactAbsolute = fileExact === undefined ? undefined : resolve(ledger.repo_path, fileExact);
    const file = exactAbsolute !== undefined && db.prepare("SELECT 1 FROM bug_locations WHERE ledger_id=? AND ledger_absolute_location(?,path)=? LIMIT 1")
      .get(ledger.id, ledger.repo_path, exactAbsolute) ? exactAbsolute
      : fileFallback === undefined ? undefined : resolve(ledger.repo_path, fileFallback);
    // An explicit filter that contradicts the actionable predicate (refuted,
    // duplicates, non-open resolutions) overrides the actionable_only DEFAULT:
    // the caller's explicit intent beats the implicit default. An explicit
    // actionable_only=true is honored even against such filters.
    let actionableOnly = args.actionable_only !== false;
    if (args.actionable_only === undefined) {
      const contradicts =
        (args.verdict !== undefined && normalizeEnum(args.verdict) === "refuted") ||
        args.is_duplicate === true ||
        (args.resolution !== undefined && normalizeEnum(args.resolution) !== "open");
      if (contradicts) actionableOnly = false;
    }
    const severity = args.severity ? parseEnum(args.severity, SEVERITIES, "severity") : undefined;
    const confidence = args.confidence ? parseEnum(args.confidence, CONFIDENCES, "confidence") : undefined;
    const verdict = args.verdict ? parseEnum(args.verdict, VERDICTS, "verdict") : undefined;
    const resolution = args.resolution ? parseEnum(args.resolution, RESOLUTIONS, "resolution") : undefined;
    const category = args.category ? parseEnum(args.category, CATEGORIES, "category") : undefined;
    const tag = args.tag === undefined ? undefined : canonicalTags([args.tag])[0];
    const titleFragment = args.title_fragment?.toLowerCase();
    const matchesTitle = titleFragment === undefined ? undefined : textMatcher(titleFragment);
    const cursorScope = JSON.stringify({
      actionable_only: actionableOnly,
      severity: severity ?? null,
      confidence: confidence ?? null,
      verdict: verdict ?? null,
      resolution: resolution ?? null,
      category: category ?? null,
      tag: tag ?? null,
      title_fragment: titleFragment ?? null,
      file: file ?? null,
      is_duplicate: args.is_duplicate ?? null,
      self_verified: args.self_verified ?? null,
    });

    // Normalize legacy tag spellings within SQLite. Title matching
    // remains a JavaScript residual because SQLite LOWER only folds ASCII.
    const where: string[] = ["ledger_id = ?"];
    const whereParams: (string | number)[] = [ledger.id];
    if (actionableOnly) {
      requireKnownResolutions(db, { ledger_id: ledger.id });
      where.push("resolution = 'open' AND verdict != 'refuted' AND duplicate_of_uid IS NULL");
    }
    if (severity) { where.push("severity = ?"); whereParams.push(severity); }
    if (confidence) { where.push("confidence = ?"); whereParams.push(confidence); }
    if (verdict) { where.push("verdict = ?"); whereParams.push(verdict); }
    if (resolution) { where.push("resolution = ?"); whereParams.push(resolution); }
    if (args.is_duplicate !== undefined) where.push(args.is_duplicate ? "duplicate_of_uid IS NOT NULL" : "duplicate_of_uid IS NULL");
    // self_verified: the verifier is the same actor that reported the bug (true), or
    // the complement (false): still pending, or verified by a different actor. A pure
    // column comparison, so it pushes into SQL. reporter_actor is NOT NULL by schema;
    // verifier_actor stays NULL until a verdict is recorded.
    if (args.self_verified !== undefined) {
      where.push(args.self_verified
        ? "(verifier_actor IS NOT NULL AND verifier_actor COLLATE BINARY = reporter_actor)"
        : "(verifier_actor IS NULL OR verifier_actor COLLATE BINARY != reporter_actor)");
    }
    if (file) { where.push("seq IN (SELECT bug_seq FROM bug_locations WHERE ledger_id = ? AND ledger_absolute_location(?,path) = ?)"); whereParams.push(ledger.id, ledger.repo_path, file); }
    if (category || tag) {
      const fields = [...(category ? ["categories"] : []), ...(tag ? ["tags"] : [])];
      for (const row of db.prepare(`SELECT seq,public_id,${fields.join(",")} FROM bugs WHERE ${where.join(" AND ")}`)
        .iterate(...whereParams) as IterableIterator<{ seq: number; public_id: string | null; categories?: string; tags?: string }>) {
        const identity = { ledger_id: ledger.id, bug_id: row.public_id ?? formatBugId(row.seq) };
        if (category) validateFilterArray(row.categories!, "categories", identity);
        if (tag) validateFilterArray(row.tags!, "tags", identity);
      }
    }
    if (category) { where.push("EXISTS (SELECT 1 FROM json_each(categories) WHERE type='text' AND ledger_normalize_tag(value) = ?)"); whereParams.push(category); }
    if (tag) { where.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE type='text' AND ledger_normalize_tag(value) = ?)"); whereParams.push(tag); }
    const whereSql = where.join(" AND ");

    let beforeSeq: number | undefined;
    if (args.cursor !== undefined) {
      const cursor = decodeListCursor(args.cursor);
      if (cursor.ledger_id !== ledger.id || cursor.scope !== cursorScope) {
        throw new LedgerError("The list_bugs cursor does not match this ledger or filter set. Start a new page without a cursor.", {
          code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh",
        });
      }
      beforeSeq = cursor.before_seq;
    }
    const limit = boundedReadLimit(args.limit, LIST_LIMIT_DEFAULT);

    // total is the filtered count BEFORE the cursor, matching the prior contract.
    // A title residual still scans every narrowed title for an exact total, but
    // only hydrates summaries for one page plus the lookahead row.
    let total: number;
    let fetched: SummaryRow[];
    if (titleFragment === undefined) {
      total = (db.prepare(`SELECT COUNT(*) AS c FROM bugs WHERE ${whereSql}`).get(...whereParams) as { c: number }).c;
      const pageParams: (string | number)[] = [...whereParams];
      let pageSql = `SELECT ${SUMMARY_COLUMNS} FROM bugs WHERE ${whereSql}`;
      if (beforeSeq !== undefined) { pageSql += " AND seq < ?"; pageParams.push(beforeSeq); }
      pageSql += " ORDER BY seq DESC LIMIT ?";
      pageParams.push(limit + 1);
      fetched = db.prepare(pageSql).all(...pageParams) as SummaryRow[];
    } else {
      total = 0;
      const candidateSeqs: number[] = [];
      const candidates = db.prepare(`SELECT seq,title FROM bugs WHERE ${whereSql} ORDER BY seq DESC`);
      for (const candidate of candidates.iterate(...whereParams) as IterableIterator<Pick<SummaryRow, "seq" | "title">>) {
        if (!matchesTitle!(candidate.title)) continue;
        total += 1;
        if ((beforeSeq === undefined || candidate.seq < beforeSeq) && candidateSeqs.length < limit + 1) {
          candidateSeqs.push(candidate.seq);
        }
      }
      fetched = candidateSeqs.length === 0 ? [] : db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM bugs
        WHERE ledger_id=? AND seq IN (${candidateSeqs.map(() => "?").join(",")}) ORDER BY seq DESC`)
        .all(ledger.id, ...candidateSeqs) as SummaryRow[];
    }
    const hasNext = fetched.length > limit;
    const page = fetched.slice(0, limit);
    const nextCursor = hasNext && page.length > 0
      ? encodeListCursor({
          version: 1,
          ledger_id: ledger.id,
          scope: cursorScope,
          before_seq: page[page.length - 1].seq,
        })
      : null;

    // Only the page's primary paths are needed; loading every primary location in
    // the ledger made each list_bugs call O(ledger size) regardless of page size.
    const primaryPaths = new Map<number, string>();
    if (page.length > 0) {
      const placeholders = page.map(() => "?").join(",");
      const rows = db.prepare(
        `SELECT bug_seq, path FROM bug_locations WHERE ledger_id = ? AND idx = 0 AND bug_seq IN (${placeholders})`,
      ).all(ledger.id, ...page.map((b) => b.seq)) as { bug_seq: number; path: string }[];
      for (const r of rows) primaryPaths.set(r.bug_seq, r.path);
    }
    const resolveCanonical = makeCanonicalResolver(db);

    return {
      total,
      returned: page.length,
      next_cursor: nextCursor,
      // Echo the EFFECTIVE actionable filter: it defaults to true, so without this a
      // caller that never passed the flag reads a filtered total as the ledger size.
      actionable_only: actionableOnly,
      bugs: page.map((b) => {
        const identity = { ledger_id: args.ledger_id, bug_id: b.public_id ?? formatBugId(b.seq) };
        return {
        bug_id: identity.bug_id,
        revision: b.revision,
        title: b.title,
        file: primaryPaths.get(b.seq) ?? null,
        severity: b.severity,
        ...(b.original_severity && b.original_severity !== b.severity ? { original_severity: b.original_severity } : {}),
        confidence: b.confidence,
        verdict: b.verdict,
        resolution: b.resolution,
        self_verified: b.verifier_actor != null && b.verifier_actor === b.reporter_actor,
        categories: parseJsonArray(b.categories, "categories", identity),
        tags: parseJsonArray(b.tags, "tags", identity),
        ...(b.duplicate_of_uid != null ? { canonical_bug_ref: resolveCanonical(b.uid).ref } : {}),
      }; }),
    };
  });
}

// ---------- get_bug / get_bugs_batch ----------

interface BugRelated {
  locs: { idx: number; path: string; start_line: number; end_line: number; excerpt?: string; anchor?: string; truncated: number; content_hash: string; file_hash: string | null; metadata_only: number }[];
  // Absent (not empty) when the caller opted out with include_notes=false; the
  // record then omits the key entirely rather than claiming there are no notes.
  notes?: { created_at: string; actor: string; text: string }[];
  history?: { at: string; actor: string; field: string; old_value: string | null; new_value: string | null; forced: number; reason: string | null }[];
}

interface BugRecordDraft {
  ledger: LedgerRow;
  bug: BugRow;
  related: BugRelated;
  bugId: string;
  canonicalDuplicateRef: BugRef | null;
  includeExcerpts: boolean;
}

type DriftReader = (location: BugRelated["locs"][number]) => ReturnType<typeof detectDrift>;

function storedBugRevision(value: number, ledger_id: string, bug_id: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new LedgerError("Invalid stored bug revision.", {
    code: "INVALID_STORED_DATA", field: "revision", retry: "manual_decision", extra: { ledger_id, bug_id },
  });
  return value;
}

function storedLineCoordinate(value: unknown, field: "start_line" | "end_line", identity: Record<string, unknown>): number {
  if (typeof value !== "number" || !Number.isFinite(value)
    || value < Number.MIN_SAFE_INTEGER || value > Number.MAX_SAFE_INTEGER) {
    throw new LedgerError("Stored line coordinate is not a finite number within the supported range.", {
      code: "INVALID_STORED_LOCATION", field, retry: "manual_decision", extra: identity,
    });
  }
  return value;
}

function buildBugRecord(draft: BugRecordDraft, driftFor: DriftReader, cache?: DriftCache): Record<string, unknown> {
  const { ledger, bug: b, related, includeExcerpts } = draft;
  const record: Record<string, unknown> = {
    bug_id: draft.bugId,
    ledger_id: ledger.id,
    title: b.title,
    locations: related.locs.map((l) => {
      const identity = { ledger_id: ledger.id, bug_id: draft.bugId, path: l.path, location_idx: l.idx };
      const startLine = storedLineCoordinate(l.start_line, "start_line", identity);
      const endLine = storedLineCoordinate(l.end_line, "end_line", identity);
      if (l.truncated !== 0 && l.truncated !== 1) {
        throw new LedgerError("The bug location has an invalid stored truncation flag.", {
          code: "INVALID_STORED_DATA", field: "truncated", retry: "manual_decision", extra: identity,
        });
      }
      const metadataOnly = l.metadata_only === 1;
      const drift = metadataOnly ? "unavailable" : driftFor(l);
      const currentHash = metadataOnly || !cache ? null : getCurrentFileHash(ledger.repo_path, l.path, cache);
      const movedStarts = drift === "drifted" && cache
        ? findMovedRange(ledger.repo_path, { ...l, anchor: l.anchor ?? "" }, cache) : [];
      return {
      primary: l.idx === 0,
      path: l.path,
      absolute_path: resolve(ledger.repo_path, l.path),
      start_line: startLine,
      end_line: endLine,
      // Excerpts are usually the bulk of a record; a triage read drops them to fit
      // more bugs under the size budget. Drift hashes the live file, independently
      // of this stored excerpt, unless the caller disabled current-file checks.
      ...(metadataOnly ? { metadata_only: true } : includeExcerpts ? { excerpt: l.excerpt } : {}),
      truncated: l.truncated === 1,
      drift,
      ...(movedStarts.length === 1 ? { moved_to: { start_line: movedStarts[0], end_line: movedStarts[0] + endLine - startLine } } : {}),
      ...(movedStarts.length > 1 ? { possible_start_lines: movedStarts } : {}),
      reported_file_sha256: l.file_hash,
      current_file_sha256: currentHash,
      ...(!metadataOnly && cache?.nonUtf8Paths?.has(l.path) && { current_file_non_utf8: true }),
      file_changed: l.file_hash !== null && currentHash !== null ? l.file_hash !== currentHash : null,
    }; }),
    evidence: b.evidence,
    revision: b.revision,
    code_path: b.code_path,
    invariant: b.invariant,
    failure: b.failure,
    reproduction: parseStoredJson(b.reproduction, "reproduction", { ledger_id: ledger.id, bug_id: draft.bugId }),
    smallest_safe_fix: b.smallest_safe_fix,
    severity: b.severity,
    ...(b.original_severity && b.original_severity !== b.severity ? { original_severity: b.original_severity } : {}),
    confidence: b.confidence,
    categories: parseJsonArray(b.categories, "categories", { ledger_id: ledger.id, bug_id: draft.bugId }),
    tags: parseJsonArray(b.tags, "tags", { ledger_id: ledger.id, bug_id: draft.bugId }),
    assigned_to: b.assigned_to,
    work_state: b.work_state,
    blocking_reason: b.blocking_reason,
    false_positive_risk: b.false_positive_risk,
    possible_duplicate_note: b.possible_duplicate_note,
    reporter: { actor_id: b.reporter_actor, model: b.reporter_model },
    created_at: b.created_at,
    verdict: b.verdict,
    verdict_rationale: b.verdict_rationale,
    counter_evidence: b.counter_evidence,
    verifier: b.verifier_actor === null && b.verified_at === null ? null
      : { actor_id: b.verifier_actor, at: b.verified_at },
    self_verified: b.verifier_actor != null && b.verifier_actor === b.reporter_actor,
    resolution: b.resolution,
    commit_hash: b.commit_hash,
    resolution_reason: b.resolution_reason,
    resolver: b.resolver_actor === null && b.resolved_at === null ? null
      : { actor_id: b.resolver_actor, at: b.resolved_at },
    duplicate_of: draft.canonicalDuplicateRef,
    ...(related.notes ? { notes: related.notes } : {}),
  };
  if (related.history) record.history = related.history.map(entry => entry.field === "duplicate_of" ? { ...entry, legacy_reference: true } : entry);
  return record;
}

interface BugViewOpts {
  include_history?: boolean;
  include_excerpts?: boolean;
  include_notes?: boolean;
  check_files?: boolean;
}

function prepareBugDraftReader(
  db: Db,
  ledger: LedgerRow,
  view: BugViewOpts,
  resolveCanonical: CanonicalResolver,
): (bug: BugRow) => BugRecordDraft {
  const includeExcerpts = view.include_excerpts !== false;
  // The start of the captured text locates moved code, even when excerpts are omitted.
  const locationColumns = (view.check_files === false ? "" : `substr(excerpt,1,${ANCHOR_CHARS}) AS anchor, `) + (includeExcerpts
    ? "idx, path, start_line, end_line, excerpt, truncated, content_hash, file_hash, metadata_only"
    : "idx, path, start_line, end_line, truncated, content_hash, file_hash, metadata_only");
  const locations = db.prepare(
    `SELECT ${locationColumns} FROM bug_locations WHERE ledger_id = ? AND bug_seq = ? ORDER BY idx`,
  );
  if (view.include_notes !== false || view.include_history === true) registerTimestampSortKey(db);
  const notes = view.include_notes !== false
    ? db.prepare(`SELECT created_at, actor, text FROM bug_notes WHERE ledger_id = ? AND bug_seq = ?
      ORDER BY ${CREATED_AT_INSTANT}, ${CREATED_AT_FALLBACK}, rowid`)
    : null;
  const history = view.include_history === true
    ? db.prepare(`SELECT at, actor, field, old_value, new_value, forced, reason FROM edit_log WHERE ledger_id = ? AND bug_seq = ?
      ORDER BY ledger_timestamp_sort_key(at), CASE WHEN ledger_timestamp_sort_key(at) = ${UNKNOWN_TIMESTAMP_SORT_KEY} THEN at ELSE '' END, ${editLogRowid(db)}`)
    : null;

  return (bug: BugRow): BugRecordDraft => {
    const related: BugRelated = {
      locs: locations.all(ledger.id, bug.seq) as BugRelated["locs"],
    };
    if (notes) related.notes = notes.all(ledger.id, bug.seq) as BugRelated["notes"];
    if (history) related.history = history.all(ledger.id, bug.seq) as NonNullable<BugRelated["history"]>;
    return {
      ledger,
      bug,
      related,
      bugId: bug.public_id ?? formatBugId(bug.seq),
      canonicalDuplicateRef: bug.duplicate_of_uid == null ? null : resolveCanonical(bug.uid).ref,
      includeExcerpts,
    };
  };
}

function renderBugRecord(draft: BugRecordDraft, cache: DriftCache, checkFiles: boolean): Record<string, unknown> {
  if (!checkFiles) return buildBugRecord(draft, () => "unavailable");
  return buildBugRecord(draft, (location) => detectDrift(draft.ledger.repo_path, location, cache), cache);
}

function minimumBugRecordSize(draft: BugRecordDraft): number {
  // "drifted" is the shortest possible drift value. If this lower-bound record
  // does not fit, no filesystem result could make the record fit.
  return JSON.stringify(buildBugRecord(draft, () => "drifted")).length;
}

function validateBugIds(db: Db, ledgerId: string, seqs: number[]): Map<number, string> {
  if (seqs.length === 0) return new Map();
  const placeholders = seqs.map(() => "?").join(",");
  const found = new Map((db.prepare(
    `SELECT seq,public_id FROM bugs WHERE ledger_id = ? AND seq IN (${placeholders})`,
  ).all(ledgerId, ...seqs) as { seq: number; public_id: string | null }[])
    .map(row => [row.seq, row.public_id ?? formatBugId(row.seq)]));
  for (const seq of seqs) {
    if (!found.has(seq)) getBugRow(db, ledgerId, seq);
  }
  return found;
}

function readBugDraft(db: Db, ledger: LedgerRow, seq: number, view: BugViewOpts): BugRecordDraft {
  const resolveCanonical = makeCanonicalResolver(db);
  const readDraft = prepareBugDraftReader(db, ledger, view, resolveCanonical);
  return readDraft(getBugRow(db, ledger.id, seq));
}

export function getBug(db: Db, args: { ledger_id: string; bug_id: string } & BugViewOpts) {
  const draft = readSnapshot(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, ledger.id, args.bug_id);
    return readBugDraft(db, ledger, seq, args);
  });
  // Share the bounded drift cache across locations, reusing consecutive file
  // bodies and retaining first-read hashes when an evicted file is revisited.
  return renderBugRecord(draft, makeDriftCache(), args.check_files !== false);
}

function bugPageLimit(args: { max_bytes?: number; max_chars?: number }) {
  if (args.max_bytes === undefined) return boundedReadLimit(args.max_chars, GET_BUGS_MAX_CHARS, "max_chars", Number.MAX_SAFE_INTEGER);
  if (args.max_chars !== undefined) throw new LedgerError("Choose either max_bytes or max_chars.", { code: "INVALID_MAX_BYTES", field: "max_bytes" });
  if (!Number.isSafeInteger(args.max_bytes) || args.max_bytes < 1 || args.max_bytes > 1_048_576) {
    throw new LedgerError("Use max_bytes between 1 and 1048576.", { code: "INVALID_MAX_BYTES", field: "max_bytes" });
  }
  // The minimum UTF-16 length is also a lower bound on serialized UTF-8 bytes.
  return args.max_bytes;
}

function renderBugPage<T, E extends object>(snapshot: { drafts: BugRecordDraft[]; omitted: T[] },
  args: BugViewOpts & { max_bytes?: number }, limit: number, address: (draft: BugRecordDraft) => T, extra: E) {
  const caches = new Map<string, DriftCache>(), bugs: Record<string, unknown>[] = [];
  let activeCache: DriftCache | undefined;
  const omitted = [...snapshot.drafts.map(address), ...snapshot.omitted];
  const strict = args.max_bytes !== undefined;
  const metadata = strict ? { budget_scope: "result_data" as const, max_bytes: limit } : {};
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  // Start with all addresses omitted. Each admitted record replaces its
  // address. Count the array commas too, without reserializing the prefix.
  let used = strict ? bytes({ bugs, ...extra, omitted, ...metadata }) : 0;
  for (const draft of snapshot.drafts) {
    let cache = caches.get(draft.ledger.repo_path);
    if (!cache) { cache = makeDriftCache(); caches.set(draft.ledger.repo_path, cache); }
    if (activeCache && activeCache !== cache) clearDriftFileBodies(activeCache);
    activeCache = cache;
    const record = renderBugRecord(draft, cache, args.check_files !== false);
    const size = strict
      ? bytes(record) + Number(bugs.length > 0) - bytes(omitted[bugs.length]) - Number(bugs.length + 1 < omitted.length)
      : JSON.stringify(record).length;
    if ((strict || bugs.length > 0) && used + size > limit) break;
    bugs.push(record);
    used += size;
  }
  const result = { bugs, ...extra, omitted: omitted.slice(bugs.length), ...metadata,
    ...(strict && !bugs.length && omitted.length > 0 && {
      first_record_omitted: true as const,
      read_hint: "Read omitted[0] separately with more bytes or use get_compact_bugs, read_bug_fields and list_bug_notes. Request the remaining IDs separately.",
    }) };
  if (strict && bytes(result) > limit) {
    throw new LedgerError("Increase max_bytes or request fewer bugs to fit omissions, errors and read guidance.", {
      code: "BUDGET_TOO_SMALL", field: "max_bytes",
    });
  }
  return result;
}

export function getBugsBatch(db: Db, args: { ledger_id: string; bug_ids: string[]; max_chars?: number; max_bytes?: number } & BugViewOpts) {
  const cap = BATCH_CAP;
  if (args.bug_ids.length > cap) {
    throw new LedgerError(
      `Requested ${args.bug_ids.length} bugs; the cap is ${cap}. Chunk the request into batches of at most ${cap} ids.`,
      { extra: { cap, requested: args.bug_ids.length } },
    );
  }
  const limit = bugPageLimit(args);
  const snapshot = readSnapshot(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    const seqs = args.bug_ids.map((id) => resolveBugSeq(db, ledger.id, id));
    const distinct = [...new Set(seqs)];
    // Validate the complete request before the budget can stop related-row reads.
    // A missing id in the omitted tail must still produce BUG_NOT_FOUND.
    const publicIds = validateBugIds(db, ledger.id, distinct);
    const bug = db.prepare("SELECT * FROM bugs WHERE ledger_id = ? AND seq = ?");
    const readDraft = prepareBugDraftReader(db, ledger, args, makeCanonicalResolver(db));
    const drafts: BugRecordDraft[] = [];
    const omitted: string[] = [];
    let minimumUsed = 0;
    let bounded = false;
    for (const seq of distinct) {
      if (bounded) {
        omitted.push(publicIds.get(seq)!);
        continue;
      }
      const row = bug.get(ledger.id, seq) as BugRow;
      const draft = readDraft(row);
      const size = minimumBugRecordSize(draft);
      if ((args.max_bytes !== undefined || drafts.length > 0) && minimumUsed + size > limit) {
        bounded = true;
        omitted.push(publicIds.get(seq)!);
      } else {
        drafts.push(draft);
        minimumUsed += size;
      }
    }
    return { drafts, omitted };
  });

  return renderBugPage(snapshot, args, limit, draft => draft.bugId, {});
}

export function getBugsByReference(db: Db, args: {
  references: { ledger_id: string; bug_id: string }[];
  max_chars?: number; max_bytes?: number;
} & BugViewOpts) {
  if (!Array.isArray(args?.references) || args.references.length < 1 || args.references.length > BATCH_CAP) {
    throw new LedgerError(`references must contain between 1 and ${BATCH_CAP} ledger/bug addresses.`, {
      code: "INVALID_REFERENCES", field: "references", extra: { cap: BATCH_CAP },
    });
  }
  for (const [index, reference] of args.references.entries()) {
    if (!reference || typeof reference !== "object" || Array.isArray(reference)
      || typeof reference.ledger_id !== "string" || !reference.ledger_id.trim() || reference.ledger_id.length > MAX_FIELD_CHARS
      || typeof reference.bug_id !== "string" || reference.bug_id.length > MAX_FIELD_CHARS) {
      throw new LedgerError("Each reference requires a nonblank ledger_id and a bug_id string.", {
        code: "INVALID_REFERENCES", field: "references", extra: { index },
      });
    }
    if (!isBugReference(reference.bug_id)) {
      throw new LedgerError("Use a complete returned bug_id, including its audit prefix when present.", {
        code: "INVALID_BUG_ID", field: "bug_id", extra: { index }, example: { bug_id: "B-REVIEW-OCT25-001" },
      });
    }
  }
  for (const field of ["include_history", "include_excerpts", "include_notes", "check_files"] as const) {
    if (args[field] !== undefined && typeof args[field] !== "boolean") {
      throw new LedgerError(`${field} must be a boolean.`, { code: "INVALID_FIELD", field });
    }
  }
  const limit = bugPageLimit(args);
  type Reference = { ledger_id: string; bug_id: string };
  type LookupError = Reference & { code: string; error: string; retry: LedgerError["retry"]; field?: string; current_ledger_id?: string; current_bug_id?: string };
  const snapshot = readSnapshot(db, () => {
    const ledgers = new Map<string, LedgerRow>();
    const readers = new Map<string, ReturnType<typeof prepareBugDraftReader>>();
    const resolveCanonical = makeCanonicalResolver(db);
    const seenInputs = new Set<string>(), seenBugs = new Set<string>();
    const drafts: BugRecordDraft[] = [], errors: LookupError[] = [], omitted: Reference[] = [];
    let omittedBug: Statement<[string, number], Pick<BugRow, "seq" | "public_id" | "reproduction" | "categories" | "tags">> | undefined;
    let minimumUsed = 0, bounded = false;
    for (const reference of args.references) {
      const inputKey = JSON.stringify([reference.ledger_id, reference.bug_id]);
      if (seenInputs.has(inputKey)) continue;
      seenInputs.add(inputKey);
      let ledger: LedgerRow, row: BugRow;
      try {
        ledger = ledgers.get(reference.ledger_id) ?? getLedger(db, reference.ledger_id);
        ledgers.set(ledger.id, ledger);
        const seq = resolveBugSeq(db, ledger.id, reference.bug_id);
        const identity = JSON.stringify([ledger.id, seq]);
        if (seenBugs.has(identity)) continue;
        if (bounded) {
          omittedBug ??= db.prepare("SELECT seq,public_id,reproduction,categories,tags FROM bugs WHERE ledger_id = ? AND seq = ?");
          const tail = omittedBug.get(ledger.id, seq) ?? getBugRow(db, ledger.id, seq);
          const address = { ledger_id: ledger.id, bug_id: tail.public_id ?? formatBugId(tail.seq) };
          parseStoredJson(tail.reproduction, "reproduction", address);
          parseJsonArray(tail.categories, "categories", address);
          parseJsonArray(tail.tags, "tags", address);
          seenBugs.add(identity);
          omitted.push(address);
          continue;
        }
        row = getBugRow(db, ledger.id, seq);
        seenBugs.add(identity);
      } catch (error) {
        if (!(error instanceof LedgerError) || !["LEDGER_NOT_FOUND", "BUG_NOT_FOUND", "BUG_MOVED", "BUG_WRONG_LEDGER"].includes(error.code)) throw error;
        errors.push({ ledger_id: reference.ledger_id, bug_id: reference.bug_id, code: error.code, error: error.message, retry: error.retry,
          ...(error.field === undefined ? {} : { field: error.field }),
          ...(typeof error.extra?.current_ledger_id === "string" ? { current_ledger_id: error.extra.current_ledger_id } : {}),
          ...(typeof error.extra?.current_bug_id === "string" ? { current_bug_id: error.extra.current_bug_id } : {}),
        });
        continue;
      }
      const address = { ledger_id: ledger.id, bug_id: row.public_id ?? formatBugId(row.seq) };
      let readDraft = readers.get(ledger.id);
      if (!readDraft) {
        readDraft = prepareBugDraftReader(db, ledger, args, resolveCanonical);
        readers.set(ledger.id, readDraft);
      }
      const draft = readDraft(row), size = minimumBugRecordSize(draft);
      if ((args.max_bytes !== undefined || drafts.length > 0) && minimumUsed + size > limit) {
        bounded = true;
        omitted.push(address);
      } else {
        drafts.push(draft);
        minimumUsed += size;
      }
    }
    return { drafts, errors, omitted };
  });
  return renderBugPage(snapshot, args, limit, draft => ({ ledger_id: draft.ledger.id, bug_id: draft.bugId }), { errors: snapshot.errors });
}

// ---------- edit_bug ----------

// General edit fields are the simple scalar/string columns editBug rewrites in
// place. The structured claim fields (code_path, invariant, failure, reproduction,
// smallest_safe_fix) are not here: they are written directly by correct_bug, the
// only path that revises a worked finding's body.
const GENERAL_EDIT_FIELDS = [
  "title", "evidence", "tags", "false_positive_risk", "possible_duplicate_note",
] as const;

export interface EditBugArgs extends ForceOpts {
  ledger_id: string;
  bug_id: string;
  actor_id: string;
  verdict?: string;
  verdict_rationale?: string;
  counter_evidence?: string;
  severity?: string;
  confidence?: string;
  categories?: string[];
  resolution?: string;
  duplicate_of?: BugRef | null;
  expected_revision?: number;
  expected_target_revision?: number;
  title?: string; evidence?: string;
  tags?: string[]; false_positive_risk?: string | null; possible_duplicate_note?: string | null;
}

function applyDuplicateEdit(db: Db, ledgerId: string, seq: number, bug: BugRow, args: EditBugArgs): boolean {
  if (args.duplicate_of === undefined) return false;
  if (typeof bug.uid !== "string" || !bug.uid) throw new LedgerError("The source bug has no valid stable identity.", { code: "DUPLICATE_GRAPH_INVALID", field: "bug_id" });
  const auditEdge = (uid: string | null) => {
    if (uid === null) return null;
    const target = db.prepare("SELECT ledger_id,seq,public_id FROM bugs WHERE uid=?").get(uid) as { ledger_id: string; seq: number; public_id: string | null } | undefined;
    if (!target) throw new LedgerError("The stored duplicate edge has no target.", { code: "DUPLICATE_GRAPH_INVALID" });
    return JSON.stringify({ uid, bug_ref: { ledger_id: target.ledger_id, bug_id: target.public_id ?? formatBugId(target.seq) } });
  };
  if (args.duplicate_of === null) {
    if (args.expected_target_revision !== undefined) throw new LedgerError("expected_target_revision is only accepted when setting a duplicate target.", { code: "INVALID_REVISION", field: "expected_target_revision" });
    if (bug.duplicate_of_uid == null) return false;
    guard("Clearing an existing duplicate_of requires force plus reason.", args);
    const oldValue = auditEdge(bug.duplicate_of_uid);
    db.prepare("UPDATE bugs SET duplicate_of_uid=NULL WHERE ledger_id=? AND seq=?").run(ledgerId, seq);
    logEdit(db, ledgerId, seq, args.actor_id, "duplicate_of_uid", oldValue, null, args);
    return true;
  }

  const target = resolveBugRef(db, args.duplicate_of, "duplicate_of");
  requireBugRevision(db, target.ref.ledger_id, target.seq, args.expected_target_revision, "expected_target_revision");
  const resolveCanonical = makeCanonicalResolver(db);
  const requestedRoot = resolveCanonical(target.uid, bug.uid);

  const oldRoot = bug.duplicate_of_uid == null ? bug.uid : resolveCanonical(bug.uid).uid;
  // Canonically equivalent assertions are retries, even when their direct edges
  // differ. Keep the original asserted edge and its attribution unchanged.
  if (oldRoot === requestedRoot.uid) return false;
  if (bug.resolution !== "open") {
    guard(`Resolution is "${bug.resolution}". Marking this report as a duplicate requires changes.duplicate_of and expected_target_revision.`, args);
  }
  if (bug.duplicate_of_uid != null) {
    guard("duplicate_of is already set. Changing the target requires changes.duplicate_of and expected_target_revision.", args,
      { canonical_bug_ref: resolveCanonical(bug.uid).ref });
  }
  // Store the target the actor supplied, not its current root. Reads derive the
  // live root, while clearing an intermediate assertion restores this edge.
  const oldValue = auditEdge(bug.duplicate_of_uid), newValue = auditEdge(target.uid);
  db.prepare("UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=?").run(target.uid, ledgerId, seq);
  logEdit(db, ledgerId, seq, args.actor_id, "duplicate_of_uid", oldValue, newValue, args);
  return true;
}

function storedSetMatches(stored: string, expected: string, canonicalize: (values: string[]) => string): boolean {
  if (stored === expected) return true;
  try { return canonicalize(parseJsonArray(stored)) === expected; }
  catch (error) {
    // A malformed old cell must remain repairable by a validated replacement.
    if (error instanceof LedgerError && ["INVALID_JSON_ARRAY", "INVALID_TAG", "INVALID_ENUM"].includes(error.code)) return false;
    throw error;
  }
}

function applyGeneralEdits(db: Db, ledgerId: string, seq: number, bug: BugRow, args: EditBugArgs): string[] {
  const changed: string[] = [];
  for (const field of GENERAL_EDIT_FIELDS) {
    const value = args[field];
    if (value === undefined) continue;
    const newValue = field === "tags" ? JSON.stringify(canonicalTags(value as string[])) : value;
    const oldValue = bug[field];
    if (newValue === oldValue || (field === "tags"
      && storedSetMatches(bug.tags, newValue as string, values => JSON.stringify(canonicalTags(values))))) continue;
    db.prepare(`UPDATE bugs SET ${field}=? WHERE ledger_id=? AND seq=?`).run(newValue, ledgerId, seq);
    logEdit(db, ledgerId, seq, args.actor_id, field, oldValue, newValue, args);
    changed.push(field);
  }
  return changed;
}

function applyVerdictEdit(db: Db, ledgerId: string, seq: number, bug: BugRow, args: EditBugArgs): boolean {
  if (args.verdict === undefined) return false;
  const verdict = parseEnum(args.verdict, VERDICTS, "verdict");
  if (bug.verdict !== "pending") {
    if (!args.force) {
      throw new LedgerError(
        `Verdict is already "${bug.verdict}", set by ${bug.verifier_actor ?? "unknown"} at ${bug.verified_at ?? "unknown"}. To replace it, use correct_bug with override_reason and put verdict, verdict_rationale and counter_evidence in changes. For disagreement alone, use append_bug_note.`,
        {
          code: "VERDICT_ALREADY_SET",
          retry: "manual_decision",
          extra: {
            current_verdict: bug.verdict,
            set_by: bug.verifier_actor,
            set_at: bug.verified_at,
            suggested_tools: ["correct_bug", "append_bug_note"],
          },
        },
      );
    }
    guard(`Verdict is already "${bug.verdict}". A second verdict write requires an override reason.`, args);
  }

  if (verdict === "pending") {
    if (bug.verdict === "pending") return false;
    guard("Resetting a verdict to pending requires force plus reason.", args);
    db.prepare("UPDATE bugs SET verdict='pending', verdict_rationale=NULL, counter_evidence=NULL, verifier_actor=NULL, verified_at=NULL WHERE ledger_id=? AND seq=?")
      .run(ledgerId, seq);
    logEdit(db, ledgerId, seq, args.actor_id, "verdict", bug.verdict, "pending", args);
    if (bug.verdict_rationale != null) {
      logEdit(db, ledgerId, seq, args.actor_id, "verdict_rationale", bug.verdict_rationale, null, args);
    }
    if (bug.counter_evidence != null) {
      logEdit(db, ledgerId, seq, args.actor_id, "counter_evidence", bug.counter_evidence, null, args);
    }
    for (const field of ["verifier_actor", "verified_at"] as const) {
      if (bug[field] != null) logEdit(db, ledgerId, seq, args.actor_id, field, bug[field], null, args);
    }
    return true;
  }

  if (!args.verdict_rationale?.trim() || !args.counter_evidence?.trim()) {
    throw new LedgerError(
      "Setting a verdict requires verdict_rationale and counter_evidence in the same call. A terminal verdict with no recorded reasoning serves no later reader.",
      {
        code: "INVALID_VERDICT",
        example: { verdict: "confirmed", verdict_rationale: "<why this verdict>", counter_evidence: "<what was considered against it>" },
      },
    );
  }
  if (verdict === "refuted" && bug.resolution !== "open") {
    guard(`Resolution is "${bug.resolution}". To refute this report, set changes.verdict to refuted and include verdict_rationale and counter_evidence in changes.`, args);
  }
  const unchanged = verdict === bug.verdict
    && args.verdict_rationale === bug.verdict_rationale
    && args.counter_evidence === bug.counter_evidence;
  if (unchanged) return false;

  const verifiedAt = nowIso();
  db.prepare("UPDATE bugs SET verdict=?, verdict_rationale=?, counter_evidence=?, verifier_actor=?, verified_at=? WHERE ledger_id=? AND seq=?")
    .run(verdict, args.verdict_rationale, args.counter_evidence, args.actor_id, verifiedAt, ledgerId, seq);
  logEdit(db, ledgerId, seq, args.actor_id, "verdict", bug.verdict, verdict, args);
  if (bug.verdict_rationale != null && args.verdict_rationale !== bug.verdict_rationale) {
    logEdit(db, ledgerId, seq, args.actor_id, "verdict_rationale", bug.verdict_rationale, args.verdict_rationale, args);
  }
  if (bug.counter_evidence != null && args.counter_evidence !== bug.counter_evidence) {
    logEdit(db, ledgerId, seq, args.actor_id, "counter_evidence", bug.counter_evidence, args.counter_evidence, args);
  }
  for (const [field, value] of [["verifier_actor", args.actor_id], ["verified_at", verifiedAt]] as const) {
    if (bug[field] != null && bug[field] !== value) logEdit(db, ledgerId, seq, args.actor_id, field, bug[field], value, args);
  }
  return true;
}

function applyResolutionEdit(db: Db, ledgerId: string, seq: number, bug: BugRow, args: EditBugArgs): string[] {
  if (args.resolution === undefined) return [];
  const resolution = parseEnum(args.resolution, RESOLUTIONS, "resolution");
  guard(
    "A direct resolution edit requires force plus reason. Use resolve_bug to close a verified bug or reopen_bug to reopen it.",
    args,
  );
  if (resolution === "wont_fix" && !(bug.resolution_reason ?? "").trim()) {
    throw new LedgerError("wont_fix requires resolution_reason. Supply it through resolve_bug or correct_bug.", {
      example: { resolution: "wont_fix", resolution_reason: "intended behavior per product decision" },
    });
  }
  const changed: string[] = [];
  if (resolution === "open") {
    if (bug.resolution === "open" && bug.commit_hash == null && bug.resolution_reason == null) return changed;
    db.prepare(`
      UPDATE bugs
      SET resolution='open', commit_hash=NULL, resolution_reason=NULL,
          resolver_actor=NULL, resolved_at=NULL
      WHERE ledger_id=? AND seq=?
    `).run(ledgerId, seq);
    if (bug.resolution !== "open") {
      logEdit(db, ledgerId, seq, args.actor_id, "resolution", bug.resolution, "open", args);
      changed.push("resolution");
    }
    if (bug.commit_hash != null) {
      logEdit(db, ledgerId, seq, args.actor_id, "commit_hash", bug.commit_hash, null, args);
      changed.push("commit_hash");
    }
    if (bug.resolution_reason != null) {
      logEdit(db, ledgerId, seq, args.actor_id, "resolution_reason", bug.resolution_reason, null, args);
      changed.push("resolution_reason");
    }
    for (const field of ["resolver_actor", "resolved_at"] as const) {
      if (bug[field] != null) logEdit(db, ledgerId, seq, args.actor_id, field, bug[field], null, args);
    }
  } else {
    const hash = resolution === "wont_fix" ? null : bug.commit_hash;
    const reason = resolution === "fixed" || (resolution === "already_fixed" && bug.resolution !== resolution)
      ? null : bug.resolution_reason;
    if (bug.resolution !== resolution || bug.commit_hash !== hash || bug.resolution_reason !== reason) {
      const sameDisposition = bug.resolution === resolution;
      const resolverActor = sameDisposition ? bug.resolver_actor : args.actor_id;
      const resolvedAt = sameDisposition ? bug.resolved_at : nowIso();
      db.prepare("UPDATE bugs SET resolution=?, commit_hash=?, resolution_reason=?, resolver_actor=?, resolved_at=? WHERE ledger_id=? AND seq=?")
        .run(resolution, hash, reason, resolverActor, resolvedAt, ledgerId, seq);
      for (const [field, value] of [["resolution", resolution], ["commit_hash", hash], ["resolution_reason", reason]] as const) {
        if (bug[field] !== value) {
          logEdit(db, ledgerId, seq, args.actor_id, field, bug[field], value, args);
          changed.push(field);
        }
      }
      for (const [field, value] of [["resolver_actor", resolverActor], ["resolved_at", resolvedAt]] as const) {
        if (bug[field] != null && bug[field] !== value) logEdit(db, ledgerId, seq, args.actor_id, field, bug[field], value, args);
      }
    }
  }
  return changed;
}

function applyClassificationEdits(db: Db, ledgerId: string, seq: number, bug: BugRow, args: EditBugArgs): string[] {
  const changed: string[] = [];
  if (args.severity !== undefined) {
    const severity = parseEnum(args.severity, SEVERITIES, "severity");
    if (severity !== bug.severity) {
      const original = bug.original_severity ?? bug.severity;
      db.prepare("UPDATE bugs SET severity=?, original_severity=? WHERE ledger_id=? AND seq=?")
        .run(severity, original, ledgerId, seq);
      logEdit(db, ledgerId, seq, args.actor_id, "severity", bug.severity, severity, args);
      changed.push("severity");
    }
  }
  if (args.confidence !== undefined) {
    const confidence = parseEnum(args.confidence, CONFIDENCES, "confidence");
    if (confidence !== bug.confidence) {
      db.prepare("UPDATE bugs SET confidence=? WHERE ledger_id=? AND seq=?")
        .run(confidence, ledgerId, seq);
      logEdit(db, ledgerId, seq, args.actor_id, "confidence", bug.confidence, confidence, args);
      changed.push("confidence");
    }
  }
  if (args.categories !== undefined) {
    if (!Array.isArray(args.categories) || args.categories.length === 0) {
      throw new LedgerError("categories must be non-empty.", { field: "categories", allowed: [...CATEGORIES] });
    }
    const canonicalize = (values: string[]) => JSON.stringify(canonicalCategories(values));
    const categories = canonicalize(args.categories);
    if (!storedSetMatches(bug.categories, categories, canonicalize)) {
      db.prepare("UPDATE bugs SET categories=? WHERE ledger_id=? AND seq=?")
        .run(categories, ledgerId, seq);
      logEdit(db, ledgerId, seq, args.actor_id, "categories", bug.categories, categories, args);
      changed.push("categories");
    }
  }
  return changed;
}

export function editBug(db: Db, args: EditBugArgs) {
  requireWorkActor(args.actor_id);
  requireRawText(args, ["actor_id", "title", "evidence", "false_positive_risk", "possible_duplicate_note", "verdict_rationale", "counter_evidence", "reason"]);
  let seq: number;
  let revision: number | undefined;
  const changed: string[] = [];
  const mutationFields = [
    "verdict", "severity", "confidence", "categories", "resolution", "duplicate_of", ...GENERAL_EDIT_FIELDS,
  ] as const;
  // Shape rule, checked BEFORE the empty-patch test: verdict_rationale and
  // counter_evidence are verdict satellites, not standalone mutation fields, so a
  // patch carrying only these must report the specific cause. If this ran after the
  // empty-patch guard, a rationale-only patch (e.g. via correct_bug) would trip
  // EMPTY_PATCH instead, masking the real error with an edit_bug-worded one.
  if (args.verdict === undefined && (args.verdict_rationale !== undefined || args.counter_evidence !== undefined)) {
    throw new LedgerError("verdict_rationale and counter_evidence may be supplied only with verdict.", {
      code: "INVALID_VERDICT_METADATA",
      field: "verdict_rationale",
    });
  }
  if (!mutationFields.some((field) => args[field] !== undefined)) {
    throw new LedgerError("Supply at least one field to change.", {
      code: "EMPTY_PATCH",
    });
  }
  for (const field of ["title", "evidence"] as const) {
    if (args[field] !== undefined && !args[field].trim()) {
      throw new LedgerError(`${field} must be non-empty.`);
    }
  }

  immediateTx(db, () => {
    const ledger = requireOpenLedger(db, args.ledger_id, args);
    seq = resolveBugSeq(db, ledger.id, args.bug_id);
    const bug = getBugRow(db, ledger.id, seq);
    if (args.duplicate_of !== undefined) requireBugRevision(db, ledger.id, seq, args.expected_revision);
    if (applyVerdictEdit(db, ledger.id, seq, bug, args)) changed.push("verdict");
    changed.push(...applyResolutionEdit(db, ledger.id, seq, bug, args));
    if (applyDuplicateEdit(db, ledger.id, seq, bug, args)) changed.push("duplicate_of");
    changed.push(...applyClassificationEdits(db, ledger.id, seq, bug, args));
    changed.push(...applyGeneralEdits(db, ledger.id, seq, bug, args));
    if (args.duplicate_of !== undefined) revision = changed.length > 0 ? incrementBugRevision(db, ledger.id, seq) : bug.revision;
  });

  if (changed.length === 0) {
    return { bug_id: publicBugId(db, args.ledger_id, seq!), changed: [], note: "no fields changed", ...(revision === undefined ? {} : { revision }) };
  }
  return { bug_id: publicBugId(db, args.ledger_id, seq!), changed, ...(revision === undefined ? {} : { revision }) };
}

// ---------- close_bug ----------

interface CloseBugArgs extends ForceOpts {
  ledger_id: string;
  bug_id: string;
  resolution: string;
  commit_hash?: string | null;
  resolution_reason?: string | null;
  actor_id: string;
}

const RESOLUTION_SUPPLEMENT = "Added metadata to an existing resolution.";

export function closeBug(db: Db, args: CloseBugArgs) {
  requireWorkActor(args.actor_id);
  requireRawText(args, ["actor_id", "commit_hash", "resolution_reason", "reason"]);

  return immediateTx(db, () => {
    getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    const r = parseEnum(args.resolution, RESOLUTIONS, "resolution");
    const ledger = requireOpenLedger(db, args.ledger_id, args);
    const bug = getBugRow(db, ledger.id, seq);

    if (r === "open") {
      throw new LedgerError(
        "resolve_bug does not accept resolution=open. Review the bug with get_bugs. Use reopen_bug with the reviewed revision and a reason.",
        { example: { tool: "get_bugs", ledger_id: ledger.id, bug_ids: [publicBugId(db, ledger.id, seq)] } },
      );
    }
    if (r === "wont_fix" && args.commit_hash != null) {
      throw new LedgerError("wont_fix cannot carry a commit_hash.", { code: "INVALID_RESOLUTION_METADATA", field: "commit_hash" });
    }
    if (r === "fixed" && args.resolution_reason != null) {
      throw new LedgerError("fixed cannot carry a resolution_reason; use already_fixed to record a reason.", { code: "INVALID_RESOLUTION_METADATA", field: "resolution_reason" });
    }
    if (bug.verdict === "refuted") {
      guard(`Bug ${publicBugId(db, ledger.id, seq)} is refuted; closing refuted work is rejected.`, args);
    }
    if (bug.duplicate_of_uid != null) {
      const root = makeCanonicalResolver(db)(bug.uid).ref;
      guard(
        `Bug ${publicBugId(db, ledger.id, seq)} is a duplicate of ${root.bug_id} in ledger ${root.ledger_id}; close the canonical bug instead.`,
        args,
        { canonical_bug_ref: root },
      );
    }

    const sameDisposition = r === bug.resolution;
    const inheritedReason = sameDisposition ? bug.resolution_reason : null;
    const newHash = (r === "fixed" || r === "already_fixed")
      ? (args.commit_hash !== undefined ? args.commit_hash : bug.commit_hash)
      : null;
    const newReason = r === "fixed"
      ? null
      : (args.resolution_reason !== undefined ? args.resolution_reason : inheritedReason);
    if (r === "wont_fix" && !(newReason ?? "").trim()) {
      throw new LedgerError("wont_fix requires resolution_reason.", {
        example: { resolution: "wont_fix", resolution_reason: "intended behavior per product decision" },
      });
    }
    if (bug.resolution !== "open" && bug.resolution !== r) {
      guard(`Resolution is already "${bug.resolution}". To replace it, set changes.resolution.`, args);
    }
    if (args.commit_hash !== undefined && bug.commit_hash && args.commit_hash !== bug.commit_hash) {
      guard(`A different commit hash ("${bug.commit_hash}") is already recorded. To replace it, set changes.commit_hash.`, args);
    }

    if (r === bug.resolution && newHash === bug.commit_hash && newReason === bug.resolution_reason) {
      return {
        bug_id: publicBugId(db, ledger.id, seq), resolution: r,
        commit_hash: bug.commit_hash ?? null, note: "no fields changed",
      };
    }
    // Supplementing metadata is not another resolution by the metadata editor.
    const resolverActor = sameDisposition ? bug.resolver_actor : args.actor_id;
    const resolvedAt = sameDisposition ? bug.resolved_at : nowIso();
    db.prepare("UPDATE bugs SET resolution=?, commit_hash=?, resolution_reason=?, resolver_actor=?, resolved_at=? WHERE ledger_id=? AND seq=?")
      .run(r, newHash ?? null, newReason ?? null, resolverActor, resolvedAt, ledger.id, seq);
    if (bug.resolution !== r) {
      logEdit(db, ledger.id, seq, args.actor_id, "resolution", bug.resolution, r, args);
    }
    // Initial closure and a separate metadata write can share an actor and timestamp.
    const audit = sameDisposition && args.reason === undefined ? { ...args, reason: RESOLUTION_SUPPLEMENT } : args;
    if (newHash !== bug.commit_hash) {
      logEdit(db, ledger.id, seq, args.actor_id, "commit_hash", bug.commit_hash, newHash, audit);
    }
    if (newReason !== bug.resolution_reason) {
      logEdit(db, ledger.id, seq, args.actor_id, "resolution_reason", bug.resolution_reason, newReason, audit);
    }
    for (const [field, value] of [["resolver_actor", resolverActor], ["resolved_at", resolvedAt]] as const) {
      if (bug[field] != null && bug[field] !== value) logEdit(db, ledger.id, seq, args.actor_id, field, bug[field], value, args);
    }
    return { bug_id: publicBugId(db, ledger.id, seq), resolution: r, commit_hash: newHash ?? null };
  });
}

// Notes and attachments are append-only for a bug and follow it on moves.
// The compact reader and guarded mutations call this inside their own snapshot.
export function bugEvidenceCounts(db: Db, ledgerId: string, seq: number) {
  return db.prepare(`SELECT
    (SELECT count(*) FROM bug_notes WHERE ledger_id=? AND bug_seq=?) AS notes,
    (SELECT count(*) FROM attachments WHERE ledger_id=? AND subject_kind='bug'
      AND ledger_attachment_bug_seq(subject_id)=?) AS attachments`)
    .get(ledgerId, seq, ledgerId, seq) as { notes: number; attachments: number };
}

// Scope the cache to the caller's read snapshot or guarded write. Include
// individual edges and revisions so equal totals cannot mask a retarget or move.
export function duplicateEvidenceReader(db: Db) {
  const resolve = makeCanonicalResolver(db);
  const members = db.prepare(`WITH RECURSIVE members(uid) AS (
      VALUES (?) UNION ALL SELECT b.uid FROM bugs b JOIN members m ON b.duplicate_of_uid=m.uid
    ) SELECT b.uid,b.duplicate_of_uid,b.ledger_id,b.seq,b.public_id,b.revision,
      (SELECT count(*) FROM bug_notes WHERE ledger_id=b.ledger_id AND bug_seq=b.seq) AS notes,
      (SELECT count(*) FROM attachments WHERE ledger_id=b.ledger_id AND subject_kind='bug'
        AND ledger_attachment_bug_seq(subject_id)=b.seq) AS attachments
      FROM members m JOIN bugs b ON b.uid=m.uid ORDER BY b.uid`);
  type Summary = { canonical_bug_ref: BugRef; reports: number; notes: number; attachments: number; token: string };
  const groups = new Map<string, Summary>();
  return (uid: string): Summary => {
    const root = resolve(uid);
    const cached = groups.get(root.uid);
    if (cached) return cached;
    const hash = createHash("sha256");
    let reports = 0, notes = 0, attachments = 0;
    for (const row of members.iterate(root.uid) as Iterable<{ notes: number; attachments: number }>) {
      hash.update(JSON.stringify(row)).update("\n");
      reports++;
      notes += row.notes;
      attachments += row.attachments;
    }
    const summary = { canonical_bug_ref: root.ref, reports, notes, attachments, token: hash.digest("hex") };
    groups.set(root.uid, summary);
    return summary;
  };
}

// ---------- append_bug_note ----------

export function appendBugNote(db: Db, args: { ledger_id: string; bug_id: string; text: string; actor_id: string; request_id?: string } & ForceOpts) {
  requireWorkActor(args.actor_id);
  requireRawText(args, ["text", "actor_id", "reason"]);
  if (!args.text.trim()) throw new LedgerError("Note text must be non-empty.");
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "append_bug_note", actor_id: args.actor_id,
    request_id: args.request_id, payload: { bug_id: args.bug_id, text: args.text, force: args.force, reason: args.reason } });
  // Callers opened the note again just to confirm what was stored. Hash the row,
  // not args.text, and read it before the commit so a saved note cannot fail here.
  const storedText = (id: string) => (db.prepare("SELECT text FROM bug_notes WHERE note_id=?").get(id) as { text: string } | undefined)?.text;
  let text: string | undefined;
  const result = executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    const ledger = requireOpenLedger(db, args.ledger_id, args);
    getBugRow(db, ledger.id, seq);
    const noteId = `N-${randomBytes(16).toString("hex")}`;
    db.prepare("INSERT INTO bug_notes (ledger_id, bug_seq, created_at, actor, text, note_id) VALUES (?,?,?,?,?,?)")
      .run(ledger.id, seq, nowIso(), args.actor_id, args.text, noteId);
    text = storedText(noteId);
    if (args.force) logEdit(db, ledger.id, seq, args.actor_id, "note", null, "forced", args);
    return { ledger_id: ledger.id, bug_id: publicBugId(db, ledger.id, seq), note_id: noteId, noted: true };
  }));
  // A replayed receipt skips the write. Receipts keep their old shape.
  if (text === undefined && result.note_id !== undefined) text = storedText(result.note_id);
  return text === undefined ? result : { ...result, length: text.length, hash: bugNoteHash(text) };
}

/** The hash both note readers return: the complete JSON string, quotes and escapes included. */
export function bugNoteHash(text: string): string {
  return createHash("sha256").update(JSON.stringify(text), "utf8").digest("hex");
}

// ---------- hotspots ----------

interface HotspotArgs {
  ledger_id?: string;
  project_key?: string;
  dir?: string;
  depth?: number;
  group_by: string; // file | dir
  rank_by?: string;
  include_additional?: boolean;
  actionable_only?: boolean;
  verdict?: string[];
  fields?: string[];
  top?: number;
  cursor?: string;
  max_bytes?: number;
}

// Optional per-place columns. The place itself (file or dir) is always returned.
const HOTSPOT_FIELDS = ["bug_count", "open", "fixed", "wont_fix", "refuted", "duplicates", "severity", "ledgers",
  "filing_days", "first_filed", "last_filed", "distinct_fix_refs", "open_severity", "open_verdicts"] as const;

interface HotspotEntry {
  bug_count: number; open: number; fixed: number; wont_fix: number; refuted: number; duplicates: number;
  severity: Record<typeof SEVERITIES[number], number>;
  open_severity?: HotspotEntry["severity"];
  open_verdicts?: Record<"confirmed" | "partial" | "pending", number>;
  ledgers: Set<string>;
  // UTC filing days of counted, unrefuted, non-duplicate reports. One scan that
  // files many reports on one day counts as one day, not as many recurrences.
  days: Set<string>;
  fixRefs: Set<string>;
}

const HOTSPOT_VERDICTS = ["confirmed", "partial", "pending", "refuted"] as const;

export function hotspots(db: Db, args: HotspotArgs) {
  if ((args.ledger_id === undefined) === (args.project_key === undefined)) {
    throw new LedgerError("Pass exactly one of ledger_id or project_key.", { code: "HOTSPOT_SCOPE_REQUIRED", field: "ledger_id" });
  }
  // Resolve an existing alias before opening the database snapshot. A recorded
  // directory can still be useful after it disappears or becomes inaccessible.
  const inputDir = args.dir === undefined ? undefined : readFilterPath(args.dir, "dir");
  let physicalDir: string | undefined;
  if (inputDir !== undefined) {
    let path = inputDir;
    if (!isAbsolute(path)) {
      if (args.ledger_id === undefined) {
        throw new LedgerError("dir must be an absolute path when project_key is used, because a project can span several repositories.", { code: "INVALID_PATH", field: "dir" });
      }
      path = `${getLedger(db, args.ledger_id).repo_path}${sep}${path}`;
    }
    try { physicalDir = realpathSync.native(path); } catch { /* Keep the historical spelling. */ }
  }
  registerLocationPath(db);
  return readSnapshot(db, () => {
    const groupBy = parseEnum(args.group_by, ["file", "dir"], "group_by");
    const rankBy = args.rank_by === undefined ? "count" : parseEnum(args.rank_by, ["count", "severity", "filing_days"], "rank_by");
    const verdicts = args.verdict === undefined ? undefined
      : [...new Set(args.verdict.map(value => parseEnum(value, HOTSPOT_VERDICTS, "verdict")))].sort();
    if (verdicts !== undefined && verdicts.length === 0) {
      throw new LedgerError("verdict must name at least one verdict.", { code: "INVALID_FILTER", field: "verdict" });
    }
    const top = boundedReadLimit(args.top, HOTSPOT_TOP_DEFAULT, "top");
    const fields = args.fields === undefined ? undefined
      : new Set(args.fields.map(value => parseEnum(value, HOTSPOT_FIELDS, "fields")));
    const actionableOnly = args.actionable_only !== false;
    if (verdicts?.includes("refuted") && actionableOnly) {
      throw new LedgerError("Refuted reports are never actionable, so verdict=refuted counts nothing unless actionable_only=false.", { code: "INVALID_FILTER", field: "verdict" });
    }
    if (args.depth !== undefined && (groupBy !== "dir" || !Number.isSafeInteger(args.depth) || args.depth < 1)) {
      throw new LedgerError("depth must be a positive integer and requires group_by=dir.", { code: "INVALID_FILTER", field: "depth" });
    }
    const ledger = args.ledger_id === undefined ? undefined : getLedger(db, args.ledger_id);
    const project = args.project_key === undefined ? undefined : existingProjectKey(db, args.project_key);
    const ledgers = ledger ? [ledger] : db.prepare("SELECT id, repo_path FROM ledgers WHERE project_key COLLATE BINARY=? ORDER BY id").all(project) as Pick<LedgerRow, "id" | "repo_path">[];
    if (ledgers.length === 0) throw noLedgersForKey(project!);
    let scopeDir = inputDir === undefined ? undefined : resolve(ledger?.repo_path ?? "/", inputDir);
    if (scopeDir !== undefined && physicalDir !== undefined && physicalDir !== scopeDir) {
      // Prefer recorded paths if the original directory is now a symlink.
      const recorded = db.prepare(`SELECT 1 FROM bug_locations loc JOIN ledgers l ON l.id=loc.ledger_id
        WHERE ${ledger ? "l.id=?" : "l.project_key COLLATE BINARY=?"} AND instr(${ABSOLUTE_LOCATION_SQL},?)=1 LIMIT 1`);
      if (inputDir!.split(sep).includes("..") || !recorded.get(ledger?.id ?? project, `${scopeDir}/`)) scopeDir = physicalDir;
    }
    const scope = createHash("sha256").update(JSON.stringify(["hotspots", ledger?.id, project, scopeDir,
      args.depth, groupBy, rankBy, actionableOnly, !!args.include_additional, verdicts ?? null])).digest("hex");
    const cursor = args.cursor === undefined ? undefined : decodeWorkCursor(args.cursor, "hotspots");
    if (cursor && cursor.scope !== scope) {
      throw new LedgerError("The hotspots cursor does not match these filters or ranking.", {
        code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh",
      });
    }
    const inside = (root: string, path: string) => root === "/" || path === root || path.startsWith(`${root}/`);
    // One repository can contain another ledger's root. Roll directories up to
    // the outermost root so a shared parent shows the reports of both.
    const roots = scopeDir !== undefined ? [scopeDir] : [...new Set(ledgers.map(row => row.repo_path))].sort((a, b) => a.length - b.length);
    const label = (path: string) => ledger ? recordedRelativePath(ledger.repo_path, path) || "." : path;

    const zeroes = Object.fromEntries(SEVERITIES.map(value => [value, 0])) as HotspotEntry["severity"];
    const entries = new Map<string, HotspotEntry>();
    const entry = (key: string): HotspotEntry => {
      let found = entries.get(key);
      if (!found) {
        found = { bug_count: 0, open: 0, fixed: 0, wont_fix: 0, refuted: 0, duplicates: 0,
          severity: { ...zeroes }, ledgers: new Set(), days: new Set(), fixRefs: new Set() };
        if (rankBy === "severity") {
          found.open_severity = { ...zeroes };
          found.open_verdicts = { confirmed: 0, partial: 0, pending: 0 };
        }
        entries.set(key, found);
      }
      return found;
    };
    // Places a default filter hides, so an empty or short answer is not read as
    // "nothing was reported here". Each set holds places, not reports.
    const hiddenAllOutcomes = new Set<string>(), hiddenWithAdditional = new Set<string>();
    type Row = { seq: number; idx: number; path: string; resolution: string; verdict: string; severity: string; duplicate: number; created_at: unknown; commit_hash: string | null };
    const rows = db.prepare(`SELECT l.bug_seq AS seq, l.idx AS idx, ledger_absolute_location(?,l.path) AS path, b.resolution, b.verdict, b.severity,
        b.duplicate_of_uid IS NOT NULL AS duplicate, b.created_at, b.commit_hash
      FROM bug_locations l JOIN bugs b ON b.ledger_id = l.ledger_id AND b.seq = l.bug_seq
      WHERE l.ledger_id = ? ORDER BY l.bug_seq, ${groupBy === "file" ? "l.idx" : "l.path"}`);
    for (const { id, repo_path } of ledgers) {
      // Rows of one bug are adjacent, so one set keeps it from counting twice in a place.
      let current: Row | undefined;
      const places = new Set<string>(), additionalPlaces = new Set<string>();
      const flush = () => {
        if (!current) return;
        if (verdicts !== undefined && !verdicts.includes(current.verdict)) { places.clear(); additionalPlaces.clear(); return; }
        {
          const refuted = current.verdict === "refuted", duplicate = current.duplicate === 1, open = current.resolution === "open";
          const countedHere = !actionableOnly || (open && !refuted && !duplicate);
          if (actionableOnly) for (const place of places) hiddenAllOutcomes.add(place);
          if (!args.include_additional && countedHere) {
            for (const place of places) hiddenWithAdditional.add(place);
            for (const place of additionalPlaces) hiddenWithAdditional.add(place);
          }
        }
        // A malformed legacy timestamp leaves the day unknown instead of failing the ranking.
        const instant = timestampMillis(current.created_at);
        const day = instant === undefined ? undefined : new Date(instant).toISOString().slice(0, 10);
        for (const place of places) {
          const target = entry(place);
          target.ledgers.add(id);
          const refuted = current.verdict === "refuted", duplicate = current.duplicate === 1, open = current.resolution === "open";
          const counted = !actionableOnly || (open && !refuted && !duplicate);
          if (counted) target.bug_count++;
          if (counted && !refuted && !duplicate && day !== undefined) target.days.add(day);
          // A fix reference is shared by every report it closed, so distinct
          // references count fixes rather than reports. Case is folded because
          // hashes are hexadecimal; an abbreviated hash still counts separately.
          if (counted && !refuted && !duplicate && current.commit_hash) target.fixRefs.add(current.commit_hash.trim().toLowerCase());
          // Each report counts once below: false alarms and repeats never inflate real reports.
          if (refuted) target.refuted++;
          else if (duplicate) target.duplicates++;
          else {
            if (open) {
              target.open++;
              const verdict = current.verdict;
              if (target.open_verdicts && (verdict === "confirmed" || verdict === "partial" || verdict === "pending")) {
                target.open_verdicts[verdict]++;
              }
            } else if (current.resolution === "wont_fix") target.wont_fix++;
            else target.fixed++;
            const level = current.severity as keyof HotspotEntry["severity"];
            if (Object.hasOwn(target.severity, level)) {
              target.severity[level]++;
              if (open && target.open_severity) target.open_severity[level]++;
            }
          }
        }
        places.clear();
        additionalPlaces.clear();
      };
      for (const row of rows.iterate(repo_path, id) as IterableIterator<Row>) {
        if (current && row.seq !== current.seq) flush();
        current = row;
        if (scopeDir !== undefined && !inside(scopeDir, dirname(row.path))) continue;
        // Secondary locations are read only to report what include_additional would add.
        const target = row.idx === 0 || args.include_additional ? places : additionalPlaces;
        if (groupBy === "file") { target.add(row.path); continue; }
        const root = roots.find(value => inside(value, row.path)) ?? repo_path;
        const ancestors: string[] = [];
        for (let parent = dirname(row.path); ; parent = dirname(parent)) {
          ancestors.push(parent);
          if (parent === root || parent === dirname(parent)) break;
        }
        ancestors.reverse();
        // At one depth every location belongs to one directory, so counts do not overlap.
        if (args.depth !== undefined) target.add(ancestors[Math.min(args.depth, ancestors.length - 1)]);
        else for (const ancestor of ancestors) target.add(ancestor);
      }
      flush();
    }
    // Count ranking breaks severity ties. Historical severity includes closed
    // bugs, so only the open counts can decide which place needs attention.
    const real = (value: HotspotEntry) => actionableOnly ? value.open : value.open + value.fixed + value.wont_fix;
    const ranked = [...entries.entries()].filter(([, value]) => value.bug_count > 0)
      .sort(([, a], [, b]) => {
        if (rankBy === "filing_days" && b.days.size !== a.days.size) return b.days.size - a.days.size;
        if (a.open_severity && b.open_severity) {
          for (const level of SEVERITIES) {
            const diff = b.open_severity[level] - a.open_severity[level];
            if (diff) return diff;
          }
        }
        return real(b) - real(a) || b.bug_count - a.bug_count;
      });

    // An offset is safe only while the ordered places and their counts match.
    // Keep paths out of the cursor so long names cannot consume the page budget.
    function* summaries() {
      yield ledgers.map(({ id, repo_path }) => [id, repo_path]);
      for (const [path, { ledgers: sources, days, fixRefs, ...counts }] of ranked) yield [path, counts, sources.size, [...days].sort(), [...fixRefs].sort()];
    }
    const fingerprint = cursor || ranked.length > top || args.max_bytes !== undefined
      ? metadataFingerprint(summaries()).fingerprint : undefined;
    if (cursor && cursor.fingerprint !== fingerprint) {
      throw new LedgerError("Hotspots changed. Restart without a cursor.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" });
    }
    const start = cursor ? Number(cursor.after) : 0;
    if (cursor && (!Number.isSafeInteger(start) || String(start) !== cursor.after || start < 1 || start >= ranked.length)) {
      throw new LedgerError("Invalid hotspots position. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
    }
    const positions = Array.from({ length: Math.min(top + 1, ranked.length - start) }, (_, i) => start + i);
    const page = positions.slice(0, top).map(i => {
      const [path, { ledgers: sources, days, fixRefs, ...counts }] = ranked[i];
      const sorted = [...days].sort();
      const full = { ...(groupBy === "file" ? { file: label(path) } : { dir: label(path) }), ...counts, ledgers: sources.size,
        filing_days: sorted.length, ...(sorted.length > 0 && { first_filed: sorted[0], last_filed: sorted[sorted.length - 1] }),
        distinct_fix_refs: fixRefs.size };
      if (fields === undefined) return full;
      // The output schema marks every column optional, so a narrowed row stays valid.
      return Object.fromEntries(Object.entries(full).filter(([key]) =>
        key === "file" || key === "dir" || fields.has(key as typeof HOTSPOT_FIELDS[number]))) as typeof full;
    });
    // A place counts in a hidden total when the default filter alone would have kept it out.
    const withHidden = (hidden: Set<string>) => {
      let total = ranked.length;
      for (const place of hidden) if (!entries.get(place)?.bug_count) total++;
      return total;
    };
    return workPage(positions, page, args.max_bytes,
      last => encodeBoundedCursor({ version: 1, scope, after: String(last + 1), fingerprint }, 512),
      (returned, next_cursor) => ({
        group_by: groupBy, rank_by: rankBy, actionable_only: actionableOnly, include_additional: !!args.include_additional,
        ...(inputDir !== undefined && { dir: inputDir }), ...(args.depth !== undefined && { depth: args.depth }),
        ...(verdicts !== undefined && { verdict: verdicts }), ...(fields !== undefined && { fields: [...fields].sort() }), ledgers: ledgers.length,
        total_entries: ranked.length,
        ...(actionableOnly && { total_entries_all_outcomes: withHidden(hiddenAllOutcomes) }),
        ...(!args.include_additional && { total_entries_with_additional: withHidden(hiddenWithAdditional) }),
        returned, next_cursor, top: page.slice(0, returned),
        ...(args.max_bytes !== undefined && { max_bytes: args.max_bytes, budget_scope: "result_data" as const }),
      }));
  });
}

// ---------- find_overlapping_bugs ----------

interface DuplicateScanArgs {
  ledger_id: string;
  include_additional?: boolean;
  actionable_only?: boolean;
  top?: number;
}

// Title-overlap score for a candidate cluster. find_overlapping_bugs keys on
// line overlap alone, which co-locates distinct defects that merely share a span;
// this max pairwise token Jaccard lets a caller rank genuine restatements (near-
// identical titles) above incidental line-sharing. Lexical only, no model; tokens
// shorter than 3 chars are dropped as low-signal noise unless none remain.
export function titleTokens(title: string): Set<string> {
  const normalized = title.normalize("NFC").toLowerCase().normalize("NFC").trim();
  const tokens = normalized.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 2);
  // Whole-title fallback matches equal short titles without conflating all empty sets.
  return new Set(tokens.length > 0 ? tokens : normalized ? [normalized] : []);
}
/** Exact score at or above minimum. Lower scores can return zero early. */
export function jaccard(a: Set<string>, b: Set<string>, minimum = 0): number {
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  const sum = small.size + large.size;
  let possible = small.size;
  if (!possible || possible / large.size < minimum) return 0;
  for (const token of small) {
    if (large.has(token)) continue;
    // Each miss reduces the largest possible intersection. Use the same
    // division as the final score so equality at the cutoff survives.
    possible--;
    if (possible / (sum - possible) < minimum) return 0;
  }
  return possible / (sum - possible);
}
function maxPairwiseTitleSimilarity(titles: string[]): number {
  const sets = titles.map(titleTokens);
  let max = 0;
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      const score = jaccard(sets[i], sets[j], max);
      if (score > max) max = score;
      if (max === 1) return 1;
    }
  }
  return max;
}

// Merge a single bug's intervals within a cluster: intervals sharing >= 1 line
// collapse, disjoint intervals stay separate. Reports what the bug actually
// covers, never a min..max span across a gap the bug does not occupy.
function mergeRanges(ranges: { start: number; end: number }[]): { start: number; end: number }[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: { start: number; end: number }[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  return out;
}

// On-demand, determinism-proof dedup: two bugs are candidates when their stored
// line ranges intersect on the same file (share >= 1 line). It compares anchored
// locations, never report wording, so it catches cross-finder duplicates that no
// idempotency key can see. Output is candidates for mark_duplicate, never a
// merge: one line can carry distinct defects.
export function findDuplicateCandidates(db: Db, args: DuplicateScanArgs) {
  const ledger = getLedger(db, args.ledger_id);
  const top = boundedReadLimit(args.top, DUPLICATE_TOP_DEFAULT, "top");
  const actionableOnly = args.actionable_only !== false;

  // Join locations to their bug and filter eligibility in SQL: drop already-
  // reconciled duplicates always, and (by default) refuted/non-open bugs. The
  // bug metadata the output needs rides along the join.
  const where = ["l.ledger_id = ?", "b.duplicate_of_uid IS NULL"];
  if (!args.include_additional) where.push("l.idx = 0");
  if (actionableOnly) where.push("b.resolution = 'open' AND b.verdict != 'refuted'");
  const locRows = db.prepare(
    `SELECT l.bug_seq, l.path, l.start_line, l.end_line, b.public_id, b.title, b.verdict, b.resolution, b.revision
     FROM bug_locations l JOIN bugs b ON b.ledger_id = l.ledger_id AND b.seq = l.bug_seq
     WHERE ${where.join(" AND ")}`,
  ).all(ledger.id) as { bug_seq: number; path: string; start_line: number; end_line: number; public_id: string | null; title: string; verdict: string; resolution: string; revision: number }[];

  const eligible = new Map<number, typeof locRows[number]>();
  const byFile = new Map<string, { seq: number; start: number; end: number }[]>();
  for (const l of locRows) {
    // Invalid legacy coordinates identify no code lines and must not create
    // overlap candidates. They remain unchanged in ordinary bug reads.
    if (!Number.isSafeInteger(l.start_line) || !Number.isSafeInteger(l.end_line)
      || l.start_line < 1 || l.end_line < l.start_line) continue;
    if (!eligible.has(l.bug_seq)) eligible.set(l.bug_seq, l);
    const file = recordedRelativePath(ledger.repo_path, l.path);
    let arr = byFile.get(file);
    if (!arr) byFile.set(file, (arr = []));
    arr.push({ seq: l.bug_seq, start: l.start_line, end: l.end_line });
  }

  // Per file, sort by start and merge: a connected run of overlapping intervals
  // is one cluster. A run holding >= 2 distinct bugs is a duplicate candidate.
  interface Cluster { file: string; start: number; end: number; seqs: Map<number, { start: number; end: number }[]>; similarity: number }
  const clusters: Cluster[] = [];
  for (const [file, intervals] of byFile) {
    intervals.sort((a, b) => a.start - b.start || a.end - b.end);
    let run: Cluster | null = null;
    for (const iv of intervals) {
      if (run && iv.start <= run.end) {
        run.end = Math.max(run.end, iv.end);
        // Collect every interval this bug contributes; they are merged (overlapping)
        // or kept separate (disjoint) at output, never min/max'd across a gap.
        const arr = run.seqs.get(iv.seq);
        if (arr) arr.push({ start: iv.start, end: iv.end });
        else run.seqs.set(iv.seq, [{ start: iv.start, end: iv.end }]);
      } else {
        if (run && run.seqs.size >= 2) clusters.push(run);
        run = { file, start: iv.start, end: iv.end, seqs: new Map([[iv.seq, [{ start: iv.start, end: iv.end }]]]), similarity: 0 };
      }
    }
    if (run && run.seqs.size >= 2) clusters.push(run);
  }

  // Member count is the primary rank. Lower-count clusters cannot reach this
  // page; score every cluster tied at the cutoff before applying title order.
  clusters.sort((a, b) => b.seqs.size - a.seqs.size);
  const cutoff = clusters[Math.min(top, clusters.length) - 1]?.seqs.size ?? 0;
  for (const c of clusters) {
    if (c.seqs.size < cutoff) break;
    c.similarity = maxPairwiseTitleSimilarity(
      [...c.seqs.keys()].map((seq) => (eligible.get(seq) as { title: string }).title),
    );
  }

  // Most-duplicated first, then most title-alike; stable tiebreak so paging is deterministic.
  clusters.sort((a, b) =>
    b.seqs.size - a.seqs.size || b.similarity - a.similarity || a.file.localeCompare(b.file)
      || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.start - b.start);
  const page = clusters.slice(0, top);

  return {
    total_clusters: clusters.length,
    returned: page.length,
    clusters: page.map((c) => {
      const members = [...c.seqs.entries()].sort((a, b) => a[0] - b[0]);
      return {
        file: c.file,
        line_span: { start: c.start, end: c.end },
        title_similarity: Math.round(c.similarity * 100) / 100,
        members_total: members.length, // untruncated count; bugs is capped below
        bugs: members.slice(0, DUPLICATE_CLUSTER_MEMBER_CAP).map(([seq, ranges]) => {
          const meta = eligible.get(seq)!;
          const bugId = meta.public_id ?? formatBugId(seq);
          return {
            bug_id: bugId,
            revision: storedBugRevision(meta.revision, ledger.id, bugId),
            title: meta.title,
            ranges: mergeRanges(ranges).map((r) => ({ start_line: r.start, end_line: r.end })),
            verdict: meta.verdict,
            resolution: meta.resolution,
          };
        }),
      };
    }),
  };
}

// ---------- scan_targets (file coverage tracker) ----------
//
// A per-ledger, deduped inventory of the files an audit intends to cover, with an
// optional check-off (done) and the agent each file was dispatched to. It is the
// orchestrator's durable hard copy of "what files exist and which I have handed
// out," so a long dispatch loop never relies on the model's own memory. Advisory:
// it tracks, it does not enforce exclusivity. done_at IS NULL means still to scan.

interface ScanCursor { version: 1; ledger_id: string; scope: string; after_path: string; fingerprint?: string }

function encodeScanCursor(cursor: ScanCursor): string {
  return encodeBoundedCursor(cursor);
}

function decodeScanCursor(input: string): ScanCursor {
  try {
    const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<ScanCursor>;
    if (
      !parsed || Array.isArray(parsed) || parsed.version !== 1 ||
      typeof parsed.ledger_id !== "string" ||
      typeof parsed.scope !== "string" ||
      typeof parsed.after_path !== "string" || !parsed.after_path ||
      (parsed.fingerprint !== undefined && (typeof parsed.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(parsed.fingerprint)))
    ) {
      throw new Error("invalid shape");
    }
    return parsed as ScanCursor;
  } catch {
    throw new LedgerError("Invalid list_files cursor. Use the next_cursor returned by the previous page.", {
      code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
    });
  }
}

// Existing filter targets use physical identity; missing targets keep their
// normalized lexical spelling. Outside-project filters remain unmatched strings
// instead of becoming errors, preserving read-filter behavior.
function normalizeFilterPath(projectPath: string, input: string, allowProjectRoot = false): string {
  try {
    return allowProjectRoot ? toProjectRelative(projectPath, input, { allowProjectRoot: true }) : resolveRememberedFile(projectPath, input);
  } catch (error) {
    if (error instanceof LedgerError && error.code === "LOCATION_OUTSIDE_PROJECT") return resolve(projectPath, input);
    throw error;
  }
}

// A path returned by Ledger identifies its original stored row even when the
// filesystem now redirects that name. Parent traversal must still use physical
// resolution because a symlink can change the meaning of "..".
function exactProjectPath(projectPath: string, input: string): string | undefined {
  const absolute = isAbsolute(input) ? input : `${projectPath}${sep}${input}`;
  if (absolute.split(sep).includes("..")) return undefined;
  const path = relative(projectPath, absolute);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
  return path.split(sep).join("/");
}

function resolveRememberedFile(projectPath: string, input: string): string {
  const path = toProjectRelative(projectPath, input);
  const absolute = isAbsolute(input) ? input : `${projectPath}${sep}${input}`;
  if (!existsSync(absolute) && !absolute.split(sep).includes("..")) {
    const parent = dirname(absolute);
    if (existsSync(parent)) {
      const resolvedParent = toProjectRelative(projectPath, parent, { allowProjectRoot: true });
      return resolvedParent ? `${resolvedParent}/${basename(absolute)}` : basename(absolute);
    }
  }
  return path;
}

function readFilterPath(input: string, field: "file" | "dir"): string {
  // Bare "file:" may be a literal repository-relative name.
  if (!/^file:\/\//i.test(input)) return input;
  try { return fileURLToPath(input); }
  catch { throw new LedgerError(`${field} must be a path or a valid local file:// URL.`, { code: "INVALID_PATH", field }); }
}

function requireNonEmptyPaths(paths: string[] | undefined): void {
  if (!paths || paths.length === 0) {
    throw new LedgerError("paths is required and must list at least one file.", {
      example: { paths: ["src/auth/login.ts", "src/billing/invoice.ts"] },
    });
  }
}

function pendingScanCount(db: Db, ledgerId: string): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM scan_targets WHERE ledger_id = ? AND done_at IS NULL")
    .get(ledgerId) as { c: number }).c;
}

// Resolve aliases before the write lock, then choose the recorded key under the
// lock so a concurrent inventory addition cannot change which row is updated.
function resolveScanPaths(projectPath: string, paths: string[]) {
  return paths.map(input => {
    const exact = exactProjectPath(projectPath, input);
    try { return { exact, fallback: resolveRememberedFile(projectPath, input) }; }
    catch (error) { return { exact, error }; }
  });
}

function selectScanPaths(db: Db, ledgerId: string, paths: ReturnType<typeof resolveScanPaths>): string[] {
  const exists = db.prepare("SELECT 1 FROM scan_targets WHERE ledger_id=? AND path=?");
  const selected = new Set<string>();
  for (const path of paths) {
    if (path.exact !== undefined && exists.get(ledgerId, path.exact)) selected.add(path.exact);
    else if ("error" in path) throw path.error;
    else selected.add(path.fallback);
  }
  return [...selected];
}

const MAX_TRACKED_FILES = 50_000;
const MAX_REPORTED_REJECTIONS = 100;

export function addScanTargets(db: Db, args: { ledger_id: string; paths?: string[]; all_tracked?: boolean; dir?: string; actor_id: string }) {
  if ((args.paths === undefined) === (args.all_tracked !== true)) {
    throw new LedgerError("Pass either paths or all_tracked=true.", { code: "INVALID_FILE_SELECTION", field: "paths" });
  }
  if (args.dir !== undefined && args.all_tracked !== true) {
    throw new LedgerError("dir requires all_tracked=true.", { code: "INVALID_FILE_SELECTION", field: "dir" });
  }
  if (args.paths !== undefined) requireNonEmptyPaths(args.paths);
  requireWorkActor(args.actor_id);
  const ledger = requireOpenLedger(db, args.ledger_id, {});
  if (args.all_tracked) requireProjectRoot(ledger.repo_path);
  const paths = args.paths ?? trackedFiles(ledger.repo_path, args.dir);
  if (args.all_tracked && paths.length > MAX_TRACKED_FILES) {
    throw new LedgerError(`Git tracks ${paths.length} files here; the limit is ${MAX_TRACKED_FILES} per call. Pass dir to add one directory at a time.`, {
      code: "TOO_MANY_FILES", field: "dir", extra: { tracked_files: paths.length },
    });
  }
  // Partial accept: validate each path independently so one bad path (missing, a
  // directory, or escaping the project) does not reject the whole batch. Valid paths
  // are inserted; the rest come back in rejected for the caller to fix. Ledger-level
  // errors (unknown or closed ledger) still throw via requireOpenLedger above.
  const accepted: string[] = [];
  const rejected: { path: string; reason: string }[] = [];
  for (const p of paths) {
    try {
      accepted.push(toProjectRelative(ledger.repo_path, p, { mustExistAsFile: true }));
    } catch (e) {
      if (!(e instanceof LedgerError) || e.field === "repo_path") throw e;
      rejected.push({ path: p, reason: e.code });
    }
  }
  const rels = [...new Set(accepted)];
  const at = nowIso();
  let added = 0, remaining = 0;
  immediateTx(db, () => {
    requireOpenLedger(db, args.ledger_id, {}); // re-check under the write lock
    const stmt = db.prepare(
      "INSERT INTO scan_targets (ledger_id, path, added_at, added_by) VALUES (?,?,?,?) ON CONFLICT(ledger_id, path) DO NOTHING",
    );
    for (const rel of rels) added += stmt.run(ledger.id, rel, at, args.actor_id).changes;
    remaining = pendingScanCount(db, ledger.id);
  });
  // duplicates counts every accepted path that did not become a new entry (intra-
  // batch repeats and already-tracked files); added + duplicates + rejected.length
  // equals paths submitted.
  return { added, duplicates: accepted.length - added, remaining,
    // A listed repository can hold many submodules or deleted files; explicit paths are always echoed.
    ...(args.all_tracked ? { rejected: rejected.slice(0, MAX_REPORTED_REJECTIONS), rejected_total: rejected.length } : { rejected }) };
}

// Like queue results, these are optional records. Opening a database or reading
// coverage never changes its schema. A new completion never overwrites an old hash.
function hasScanFingerprints(db: Db): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_scan_fingerprints'").get();
}

function ensureScanFingerprints(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ledger_scan_fingerprints (
    id INTEGER PRIMARY KEY, ledger_id TEXT NOT NULL, path TEXT NOT NULL,
    done_at TEXT NOT NULL, done_by TEXT NOT NULL, sha256 TEXT);
    CREATE INDEX IF NOT EXISTS idx_ledger_scan_fingerprints ON ledger_scan_fingerprints(ledger_id,path,done_at,done_by,id)`);
}

function scanCompletionReader(db: Db) {
  if (!hasScanFingerprints(db)) return;
  return db.prepare<[string, string, string, string], { completion_id: string; sha256: string | null }>(
    `SELECT CAST(id AS TEXT) AS completion_id,sha256 FROM ledger_scan_fingerprints
     WHERE ledger_id=? AND path=? AND done_at=? AND done_by=? ORDER BY id DESC LIMIT 2`);
}

export function assignFiles(db: Db, args: {
  ledger_id: string; paths: string[]; actor_id: string; assigned_to: string | null;
  expected_assigned_to?: string | null; request_id?: string;
}) {
  requireNonEmptyPaths(args.paths);
  requireWorkActor(args.actor_id);
  requireRawText(args, ["assigned_to", "expected_assigned_to"]);
  for (const field of ["assigned_to", "expected_assigned_to"] as const) {
    const value = args[field];
    if (field === "expected_assigned_to" && value === undefined) continue;
    if (value !== null && (typeof value !== "string" || !value.trim())) {
      throw new LedgerError(`${field} must be a nonblank label or null.`, { code: "INVALID_TEXT", field });
    }
  }
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "assign_files", actor_id: args.actor_id,
    request_id: args.request_id, payload: { paths: args.paths, assigned_to: args.assigned_to, expected_assigned_to: args.expected_assigned_to } });
  const previous = lookupWriteReceipt<{ changed: number; unchanged: number; already_done: number; not_tracked: string[] }>(db, request);
  if (previous !== undefined) return previous;
  const ledger = requireOpenLedger(db, args.ledger_id, {});
  const paths = resolveScanPaths(ledger.repo_path, args.paths);
  const next = args.assigned_to?.trim() ?? null;
  return executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    requireOpenLedger(db, ledger.id, {});
    const read = db.prepare("SELECT done_at,assigned_to FROM scan_targets WHERE ledger_id=? AND path=?");
    const update = db.prepare("UPDATE scan_targets SET assigned_to=? WHERE ledger_id=? AND path=? AND done_at IS NULL");
    let changed = 0, unchanged = 0, already_done = 0;
    const not_tracked: string[] = [];
    for (const path of selectScanPaths(db, ledger.id, paths)) {
      const row = read.get(ledger.id, path) as { done_at: string | null; assigned_to: string | null } | undefined;
      if (!row) { not_tracked.push(path); continue; }
      if (row.done_at !== null) { already_done++; continue; }
      if (args.expected_assigned_to !== undefined && row.assigned_to !== args.expected_assigned_to) {
        throw new LedgerError("A pending file has a different assignee. No files changed. Refresh list_files before retrying.", {
          code: "ASSIGNMENT_CONFLICT", field: "expected_assigned_to", retry: "after_refresh", extra: { path, assigned_to: row.assigned_to },
        });
      }
      if (row.assigned_to === next) { unchanged++; continue; }
      changed += update.run(next, ledger.id, path).changes;
    }
    return { changed, unchanged, already_done, not_tracked };
  }));
}

function scanExpectations<T extends { path: string }>(paths: string[], entries: T[] | undefined, field: string) {
  if (entries === undefined) return undefined;
  const byPath = new Map(entries.map(entry => [entry.path, entry]));
  if (byPath.size !== entries.length || byPath.size !== paths.length || paths.some(path => !byPath.has(path))) {
    throw new LedgerError("Copy one expectation per distinct path from list_files.", { code: "INVALID_EXPECTATION", field });
  }
  return byPath;
}

export function markFilesScanned(db: Db, args: {
  ledger_id: string; paths: string[]; actor_id: string; assigned_to?: string; request_id?: string; capture_hashes?: boolean;
  expected_assigned_to?: string | null; expected_hashes?: { path: string; sha256: string }[];
}) {
  requireNonEmptyPaths(args.paths);
  requireWorkActor(args.actor_id);
  requireRawText(args, ["assigned_to", "expected_assigned_to"]);
  if (args.expected_assigned_to != null && !args.expected_assigned_to.trim()) {
    throw new LedgerError("Supply the current worker label or null.", { code: "INVALID_TEXT", field: "expected_assigned_to" });
  }
  if (args.expected_hashes !== undefined && args.capture_hashes === false) {
    throw new LedgerError("expected_hashes requires hash capture. Omit capture_hashes or set it to true.", { code: "INVALID_FILTER", field: "capture_hashes" });
  }
  if (args.assigned_to !== undefined && !args.assigned_to.trim()) {
    throw new LedgerError("assigned_to must be non-empty when provided.");
  }
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "mark_files_done", actor_id: args.actor_id,
    request_id: args.request_id, payload: { paths: args.paths, assigned_to: args.assigned_to, capture_hashes: args.capture_hashes || undefined,
      expected_assigned_to: args.expected_assigned_to, expected_hashes: args.expected_hashes } });
  const previous = lookupWriteReceipt<{ marked_done: number; already_done: number; remaining: number; not_tracked: string[] }>(db, request);
  if (previous !== undefined) return previous;
  const ledger = requireOpenLedger(db, args.ledger_id, {});
  const paths = resolveScanPaths(ledger.repo_path, args.paths);
  // Capture only tracked, pending paths before taking the write lock. Recheck
  // the selected keys in the transaction, including exact-path alias precedence.
  const hashes = new Map<string, string>();
  const oversized = new Map<string, number>();
  const capture = args.capture_hashes || args.expected_hashes !== undefined;
  if (capture) {
    const pending = db.prepare("SELECT 1 FROM scan_targets WHERE ledger_id=? AND path=? AND done_at IS NULL");
    for (const rel of selectScanPaths(db, ledger.id, paths)) {
      if (!pending.get(ledger.id, rel)) continue;
      try { hashes.set(rel, hashScanFile(ledger.repo_path, rel)); }
      catch (error) {
        // Only report failed reads if the path is still pending in the write transaction.
        if (error instanceof LedgerError && error.code === "LOCATION_SOURCE_TOO_LARGE" && typeof error.extra?.source_bytes === "number") {
          oversized.set(rel, error.extra.source_bytes);
        }
      }
    }
  }
  const at = nowIso();
  const assignedTo = args.assigned_to?.trim() ?? null;
  return executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    let markedDone = 0, alreadyDone = 0;
    const notTracked: string[] = [];
    requireOpenLedger(db, args.ledger_id, {});
    const rels = selectScanPaths(db, ledger.id, paths);
    const expected = scanExpectations(rels, args.expected_hashes, "expected_hashes");
    const cur = db.prepare("SELECT done_at,assigned_to FROM scan_targets WHERE ledger_id = ? AND path = ?");
    let saveHash: Statement | undefined;
    if (hashes.size || hasScanFingerprints(db)) {
      if (hashes.size) ensureScanFingerprints(db);
      // A reset and an unverified rescan can have the same actor and millisecond.
      // In that case append an unknown baseline so the first hash cannot leak forward.
      saveHash = db.prepare(`INSERT INTO ledger_scan_fingerprints(ledger_id,path,done_at,done_by,sha256)
        SELECT @ledger,@path,@at,@actor,@hash WHERE @hash IS NOT NULL OR EXISTS
          (SELECT 1 FROM ledger_scan_fingerprints WHERE ledger_id=@ledger AND path=@path AND done_at=@at AND done_by=@actor)`);
    }
    // Update already-tracked rows only. An untracked path is reported in not_tracked,
    // never inserted, so a nonexistent or hallucinated file cannot be marked done and
    // inflate coverage; add_files owns inventory creation (with existence validation).
    // A deleted-but-tracked file still updates (its row exists). Already-done rows are
    // skipped below. Preserve a pending assignment unless the caller supplies one.
    const upd = db.prepare(
      "UPDATE scan_targets SET done_at = ?, done_by = ?, assigned_to = COALESCE(?, assigned_to) WHERE ledger_id = ? AND path = ?",
    );
    for (const rel of rels) {
      const row = cur.get(ledger.id, rel) as { done_at: string | null; assigned_to: string | null } | undefined;
      if (!row) { notTracked.push(rel); continue; }
      // An already-done file is a no-op: preserve the first completion's done_at, done_by,
      // and assigned_to instead of overwriting attribution on a retry. To re-dispatch a
      // file (e.g. after an agent fails), reset_files clears it first, then mark again.
      if (row.done_at != null) { alreadyDone += 1; continue; }
      if (args.expected_assigned_to !== undefined && args.expected_assigned_to !== row.assigned_to) {
        throw new LedgerError("The assignee changed. Refresh list_files before completing the batch.", {
          code: "ASSIGNMENT_CONFLICT", field: "expected_assigned_to", retry: "after_refresh", extra: { path: rel, assigned_to: row.assigned_to },
        });
      }
      const hash = hashes.get(rel) ?? null;
      if (capture && !hash) {
        const size = oversized.get(rel);
        if (size !== undefined) {
          throw new LedgerError(`File exceeds the ${SOURCE_FILE_LIMIT_BYTES / 1024 / 1024} MiB hash limit. No files were marked done. Leave this file pending and exclude it from paths and expected_hashes to complete the others.`, {
            code: "FILE_HASH_UNAVAILABLE", field: "paths", retry: "never",
            extra: { path: rel, source_bytes: size, source_limit_bytes: SOURCE_FILE_LIMIT_BYTES },
          });
        }
        throw new LedgerError("Cannot fingerprint this pending file. Check the tracked path and read access before retrying. No files were marked done.",
          { code: "FILE_HASH_UNAVAILABLE", field: "paths", retry: "after_refresh", extra: { path: rel } });
      }
      if (expected && expected.get(rel)!.sha256.toLowerCase() !== hash) {
        throw new LedgerError("File content changed. Review the new bytes before completing this batch.", {
          code: "FILE_CHANGED", field: "expected_hashes", retry: "after_refresh", extra: { path: rel, current_file_sha256: hash },
        });
      }
      markedDone += 1;
      upd.run(at, args.actor_id, assignedTo, ledger.id, rel);
      saveHash?.run({ ledger: ledger.id, path: rel, at, actor: args.actor_id, hash });
    }
    return { marked_done: markedDone, already_done: alreadyDone, remaining: pendingScanCount(db, ledger.id), not_tracked: notTracked };
  }));
}

export function resetScanFiles(db: Db, args: {
  ledger_id: string; paths: string[]; actor_id?: string; request_id?: string;
  expected_completions?: { path: string; done_at: string; done_by: string; completion_id?: string }[];
}) {
  requireNonEmptyPaths(args.paths);
  if (args.request_id !== undefined) requireWorkActor(args.actor_id ?? "");
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "reset_files", actor_id: args.actor_id ?? "",
    request_id: args.request_id, payload: { paths: args.paths, expected_completions: args.expected_completions } });
  const previous = lookupWriteReceipt<{ reset: number; remaining: number }>(db, request);
  if (previous !== undefined) return previous;
  const ledger = requireOpenLedger(db, args.ledger_id, {});
  const paths = resolveScanPaths(ledger.repo_path, args.paths);
  return executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    let reset = 0;
    requireOpenLedger(db, args.ledger_id, {});
    const rels = selectScanPaths(db, ledger.id, paths);
    // Only a done file moves; clearing the assignee too so a re-queued file is
    // genuinely unassigned. A pending or unknown path is a no-op.
    const stmt = db.prepare(
      "UPDATE scan_targets SET done_at = NULL, done_by = NULL, assigned_to = NULL WHERE ledger_id = ? AND path = ? AND done_at IS NOT NULL",
    );
    const expected = scanExpectations(rels, args.expected_completions, "expected_completions");
    const read = db.prepare("SELECT done_at,done_by FROM scan_targets WHERE ledger_id=? AND path=?");
    const history = scanCompletionReader(db);
    let remember: Statement | undefined;
    for (const rel of rels) {
      const current = read.get(ledger.id, rel) as { done_at: string | null; done_by: string | null } | undefined;
      const saved = current?.done_at != null && current.done_by != null
        ? history?.all(ledger.id, rel, current.done_at, current.done_by) ?? [] : [];
      const original = expected?.get(rel);
      if (original && (!current || current.done_at !== original.done_at || current.done_by !== original.done_by
        || (original.completion_id === undefined ? saved.length > 1 : original.completion_id !== saved[0]?.completion_id))) {
        throw new LedgerError("The scan completion changed. Refresh list_files and copy completion_id when present.", {
          code: "COMPLETION_CHANGED", field: "expected_completions", retry: "after_refresh", extra: { path: rel },
        });
      }
      // Remember even an unhashed completion before clearing it. A later
      // identical actor/time tuple will then receive a distinct receipt.
      if (current?.done_at != null && current.done_by != null && !saved.length) {
        if (!remember) {
          ensureScanFingerprints(db);
          remember = db.prepare("INSERT INTO ledger_scan_fingerprints(ledger_id,path,done_at,done_by) VALUES(?,?,?,?)");
        }
        remember.run(ledger.id, rel, current.done_at, current.done_by);
      }
      reset += stmt.run(ledger.id, rel).changes;
    }
    return { reset, remaining: pendingScanCount(db, ledger.id) };
  }));
}

// Keep only the last selection's summary per connection. Pages and current
// file contents are always read again.
const scanPageMetadata = new WeakMap<Db, {
  ledgerId: string; scope: string; dataVersion: number; totalChanges: bigint;
  fingerprint: string; total: number; counts: { total: number; done: number };
}>();

export function listScanTargets(db: Db, args: {
  ledger_id: string; status?: string; dir?: string; assigned_to?: string | null; cursor?: string; limit?: number; live?: boolean; check_files?: boolean;
}) {
  const status = args.status ? parseEnum(args.status, ["pending", "done", "all"], "status") : "pending";
  // Existing directory aliases require filesystem canonicalization. Resolve them
  // before opening the read transaction so filesystem I/O never pins a WAL read.
  const repoPath = args.dir === undefined ? undefined : getLedger(db, args.ledger_id).repo_path;
  const input = args.dir === undefined ? undefined : readFilterPath(args.dir, "dir");
  const fallback = input === undefined ? undefined : normalizeFilterPath(repoPath!, input, true);
  const exact = input === undefined ? undefined : exactProjectPath(repoPath!, input);
  // An enclosing transaction can expose changes that later roll back.
  const cacheAllowed = !args.live && !db.inTransaction;

  const { repo, ...result } = readSnapshot(db, () => {
    const ledger = getLedger(db, args.ledger_id);

    // Use the same indexed directory range for identity and page selection.
    // A completed file still anchors its directory on a pending-only read.
    const underDir = "path >= ? AND path < ? AND instr(path, ?) = 1";
    const bounds = (path: string) => [path + "/", path + "0", path + "/"];
    const dir = exact !== undefined && exact !== fallback && db.prepare(`SELECT 1 FROM scan_targets
      WHERE ledger_id=? AND ${underDir} LIMIT 1`).get(ledger.id, ...bounds(exact)) ? exact : fallback;
    const where: string[] = ["ledger_id = ?"];
    const params: (string | number)[] = [ledger.id];
    if (status === "pending") where.push("done_at IS NULL");
    else if (status === "done") where.push("done_at IS NOT NULL");
    // Recursive directory match via a half-open range on the path: [dir/, dir+'0'),
    // where '0' follows '/'. The literal prefix also excludes siblings whose
    // first extra UTF-16LE code unit sorts into the indexed byte range.
    if (dir !== undefined && dir !== "") {
      where.push(underDir);
      params.push(...bounds(dir));
    }
    if (args.assigned_to === null) where.push("assigned_to IS NULL");
    else if (args.assigned_to !== undefined) {
      const trimmed = args.assigned_to.trim();
      where.push(trimmed === args.assigned_to ? "assigned_to = ?" : "(assigned_to = ? OR assigned_to = ?)");
      params.push(args.assigned_to); if (trimmed !== args.assigned_to) params.push(trimmed);
    }
    const whereSql = where.join(" AND ");

    const scope = JSON.stringify({ status, dir: dir ?? null, assigned_to: args.assigned_to ?? null, ...(args.assigned_to === null && { unassigned: true }), ...(args.live && { live: true }) });
    let afterPath: string | undefined;
    let previousFingerprint: string | undefined;
    if (args.cursor !== undefined) {
      const cursor = decodeScanCursor(args.cursor);
      if (cursor.ledger_id !== ledger.id || cursor.scope !== scope) {
        throw new LedgerError("The list_files cursor does not match this ledger or filter set. Start a new page without a cursor.", {
          code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh",
        });
      }
      afterPath = cursor.after_path;
      if (!args.live) {
        if (!cursor.fingerprint) throw new LedgerError("Invalid list_files cursor. Restart without a cursor.", {
          code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
        });
        previousFingerprint = cursor.fingerprint;
      }
    }
    // The ledger read pinned this snapshot. data_version covers other
    // connections, total_changes covers writes on this connection.
    const version = cacheAllowed ? {
      dataVersion: db.pragma("data_version", { simple: true }) as number,
      totalChanges: db.prepare("SELECT total_changes()").pluck().safeIntegers(true).get() as bigint,
    } : undefined;
    const prior = version && afterPath !== undefined ? scanPageMetadata.get(db) : undefined;
    const cached = prior && version && prior.ledgerId === ledger.id && prior.scope === scope
      && prior.dataVersion === version.dataVersion && prior.totalChanges === version.totalChanges ? prior : undefined;
    // Coverage counts include all paths, independent of the filters.
    const counts = cached?.counts ?? db.prepare(
      "SELECT COUNT(*) AS total, COUNT(done_at) AS done FROM scan_targets WHERE ledger_id = ?",
    ).get(ledger.id) as { total: number; done: number };
    const { fingerprint, total } = args.live
      ? { fingerprint: undefined, total: db.prepare("SELECT count(*) FROM scan_targets WHERE " + whereSql).pluck().get(...params) as number }
      : cached ?? metadataFingerprint(db.prepare(`SELECT path, done_at, done_by, assigned_to
      FROM scan_targets WHERE ${whereSql} ORDER BY path`).raw().iterate(...params) as IterableIterator<unknown[]>);
    if (previousFingerprint !== undefined && previousFingerprint !== fingerprint) {
      throw new LedgerError("The matching scan files changed. Restart without a cursor. During an active scan, narrow the selection with dir or assigned_to.", {
        code: "CURSOR_STALE", field: "cursor", retry: "after_refresh",
      });
    }

    const limit = boundedReadLimit(args.limit, LIST_LIMIT_DEFAULT);
    const pageParams = [...params];
    let sql = `SELECT path, done_at, done_by, assigned_to FROM scan_targets WHERE ${whereSql}`;
    if (afterPath !== undefined) { sql += args.live ? " AND path > ?" : " AND path >= ?"; pageParams.push(afterPath); }
    sql += " ORDER BY path LIMIT ?";
    pageParams.push(limit + (args.live || afterPath === undefined ? 1 : 2)); // lookahead plus the cursor row
    const fetched = db.prepare(sql).all(...pageParams) as {
      path: string; done_at: string | null; done_by: string | null; assigned_to: string | null;
    }[];
    if (!args.live && afterPath !== undefined && (fetched.shift()?.path !== afterPath || !fetched.length)) {
      throw new LedgerError("Invalid list_files cursor. Use the next_cursor returned by the previous page.", {
        code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
      });
    }
    const hasNext = fetched.length > limit;
    const page = fetched.slice(0, limit);
    const nextCursor = hasNext && page.length > 0
      ? encodeScanCursor({ version: 1, ledger_id: ledger.id, scope, after_path: page[page.length - 1].path, fingerprint })
      : null;
    if (version && nextCursor && fingerprint && !cached) {
      scanPageMetadata.set(db, { ledgerId: ledger.id, scope, ...version, fingerprint, total, counts });
    }

    const baseline = scanCompletionReader(db);
    return {
      repo: ledger.repo_path,
      total,
      returned: page.length,
      next_cursor: nextCursor,
      counts: { total: counts.total, done: counts.done, remaining: counts.total - counts.done },
      files: page.map((r) => {
        const saved = r.done_at != null && r.done_by != null ? baseline?.get(ledger.id, r.path, r.done_at, r.done_by) : undefined;
        return {
          path: r.path,
          done: r.done_at != null,
          done_at: r.done_at,
          done_by: r.done_by,
          assigned_to: r.assigned_to,
          ...(saved && { completion_id: saved.completion_id }),
          ...(args.check_files ? { scanned_file_sha256: saved?.sha256 ?? null } : {}),
        };
      }),
    };
  });
  // Current-file I/O is page-local and outside the SQLite snapshot.
  if (!args.check_files) return result;
  return { ...result, files: result.files.map(file => {
    const current = getCurrentFileHash(repo, file.path);
    return { ...file, current_file_sha256: current,
      file_changed: file.scanned_file_sha256 == null || current == null ? null : file.scanned_file_sha256 !== current };
  }) };
}

// ---------- ordered work lists ----------

export function jsonText(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  try {
    const encoded = stringifyJsonValue(value, field, true);
    if (encoded === undefined) throw new Error("not JSON");
    if (encoded.length > MAX_FIELD_CHARS) {
      throw new LedgerError(`${field} must not exceed ${MAX_FIELD_CHARS} serialized characters.`, { field });
    }
    return encoded;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(`${field} must be JSON-serializable.`, { field });
  }
}

interface WorkListRow {
  id: string; ledger_id: string; name: string; data_json: string | null;
  assigned_to: string | null;
  created_by: string; parent_item_id: string | null; created_at: string;
  revision: number;
}

interface WorkItemRow {
  id: string; list_id: string; kind: "task" | "list"; content: string; data_json: string | null;
  position: number; status: "pending" | "done" | null; resolution_json: string | null;
  assigned_to: string | null; created_by: string; created_at: string;
  completed_by: string | null; completed_at: string | null; child_list_id: string | null;
  tags: string;
}

const WORK_LIST_WITHOUT_DATA = "id, ledger_id, name, NULL AS data_json, assigned_to, created_by, parent_item_id, created_at, revision";
function workItemColumns(includeData: boolean, includeResolution = true) {
  if (includeData && includeResolution) return "i.*";
  return `i.id, i.list_id, i.kind, i.content, ${includeData ? "i.data_json" : "NULL AS data_json"}, i.position, i.status,
    ${includeResolution ? "i.resolution_json" : "NULL AS resolution_json"}, i.assigned_to, i.created_by, i.created_at, i.completed_by, i.completed_at, i.child_list_id, i.tags`;
}

function getList(db: Db, id: string, includeData = true): WorkListRow {
  const columns = includeData ? "*" : WORK_LIST_WITHOUT_DATA;
  const row = db.prepare(`SELECT ${columns} FROM lists WHERE id = ?`).get(id) as WorkListRow | undefined;
  if (!row) {
    const reason = db.prepare("SELECT 1 FROM ledgers WHERE id=?").get(id) ? "You supplied a ledger_id." : `No list with id "${id}".`;
    throw new LedgerError(`${reason} Use list_lists with the ledger_id to discover container list IDs.`, {
      code: "LIST_NOT_FOUND", field: "list_id", retry: "after_refresh", extra: { suggested_tools: ["list_lists"] },
    });
  }
  return row;
}

function getWorkItem(db: Db, id: string, includeData = true): WorkItemRow & { ledger_id: string } {
  const columns = workItemColumns(includeData);
  const row = db.prepare(`SELECT ${columns}, l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?`)
    .get(id) as (WorkItemRow & { ledger_id: string }) | undefined;
  if (!row) missingItem(db, id, `Item ${id} not found.`, "item_id", "after_refresh");
  return row;
}

function workId(prefix: "I" | "L"): string { return `${prefix}-${newLedgerId().slice(2)}`; }
function parseOptionalJson(value: string | null, field: string, identity: Record<string, unknown>): unknown {
  return value === null ? null : parseStoredJson(value, field, identity);
}
export function requireWorkActor(actorId:string):void{
  if(typeof actorId!=="string"||!actorId.trim())throw new LedgerError("actor_id is required.",{field:"actor_id"});
  assertWellFormedText(actorId, "actor_id");
}
function uniqueWorkIds(ids:string[]|undefined,field:string):string[]{
  if(!ids||ids.length===0)throw new LedgerError(`${field} must contain at least one id.`,{field});
  return [...new Set(ids)];
}

type ItemOwnerExpectation = { list_id: string; list_revision: number };
type ItemEvidenceExpectation = { note_count?: number; attachment_count?: number };
type ItemExpectation = ItemOwnerExpectation & { item_id: string };
type ListOwnerExpectation = { ledger_id: string; parent_list_id: string | null; list_revision: number };
type ListAssignmentExpectation = { list_id: string; ledger_id: string; list_revision: number };

function validateItemOwner(value: ItemOwnerExpectation): void {
  if (!value || typeof value.list_id !== "string" || !Number.isSafeInteger(value.list_revision) || value.list_revision < 1) {
    throw new LedgerError("Supply a list ID and positive list revision from the same item read.", {
      code: "INVALID_EXPECTATION", field: "expected_owner",
    });
  }
}

function expectedItems<T extends ItemExpectation>(ids: string[], values?: T[]): Map<string, T> | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length !== ids.length) {
    throw new LedgerError("expected_items must identify every distinct item exactly once.", { code: "INVALID_EXPECTATION", field: "expected_items" });
  }
  const result = new Map<string, T>();
  const requested = new Set(ids);
  for (const value of values) {
    if (!value || typeof value.item_id !== "string" || result.has(value.item_id) || !requested.has(value.item_id)) {
      throw new LedgerError("expected_items must identify every distinct item exactly once.", { code: "INVALID_EXPECTATION", field: "expected_items" });
    }
    validateItemOwner(value);
    result.set(value.item_id, value);
  }
  return result;
}

function requireItemOwner(db: Db, item: WorkItemRow & { ledger_id: string }, expected?: ItemOwnerExpectation, field = "expected_owner"): void {
  if (expected === undefined) return;
  validateItemOwner(expected);
  if (item.list_id !== expected.list_id) throw new LedgerError("The item moved. Read get_list_item before deciding again.", {
    code: "ITEM_MOVED", field, retry: "after_refresh",
    extra: { current_list_id: item.list_id, current_ledger_id: item.ledger_id, suggested_tools: ["get_list_item"] },
  });
  const actual = getList(db, item.list_id, false).revision;
  if (actual !== expected.list_revision) throw new LedgerError("The owning list changed. Read get_list_item before deciding again.", {
    code: "REVISION_CONFLICT", field, retry: "after_refresh",
    extra: { current_revision: actual, expected_revision: expected.list_revision, current_list_id: item.list_id },
  });
}

// SQLite can return replacement characters for invalid TEXT and JSON.parse
// keeps only the last value of a repeated key. Check the original bytes before
// a snapshot becomes the only surviving copy. Omitted fields means removal.
export function requireWorkHistory(db: Db, table: "lists" | "list_items", id: string, fields?: string[]): void {
  const known = table === "lists"
    ? ["id","ledger_id","name","data_json","assigned_to","created_by","parent_item_id","created_at","revision"]
    : ["id","list_id","kind","content","data_json","position","status","resolution_json","assigned_to",
      "created_by","created_at","completed_by","completed_at","child_list_id","tags"];
  const columns = fields ?? (db.pragma(`table_xinfo(${table})`) as { name: string; hidden: number }[])
    .filter(c => c.hidden === 0).map(c => c.name);
  const projection = columns.map(name => {
    const col = `"${name.replaceAll('"', '""')}"`;
    return `typeof(${col}),CASE WHEN typeof(${col})='text' THEN CAST(${col} AS BLOB) ELSE ${col} END`;
  });
  const values = db.prepare(`SELECT ${projection.join(",")} FROM ${table} WHERE id=?`).raw().get(id) as unknown[];
  const decoder = new TextDecoder((db.pragma("encoding", { simple: true }) as string).toLowerCase(), { fatal: true, ignoreBOM: true });
  for (const [i, name] of columns.entries()) {
    const type = values[2*i], value = values[2*i+1];
    if (type === "null") continue;
    const reject = (reason: string): never => {
      throw new LedgerError(`Cannot preserve ${table}.${name} in work history. ${reason}`, {
        code: "INVALID_STORED_DATA", field: name, retry: "manual_decision", extra: { table, id },
      });
    };
    if (!known.includes(name)) reject("An additional stored column has a value.");
    // recordWorkEvent already checks numeric precision, including fractional positions.
    if ((name === "position" || name === "revision") && typeof value === "number") continue;
    if (type !== "text" || !Buffer.isBuffer(value)) reject("Expected text.");
    let text: string;
    try { text = decoder.decode(value as Buffer); }
    catch { return reject("Invalid text encoding."); }
    if (name === "data_json" || name === "resolution_json") {
      const objects: Set<string>[] = [];
      visit(text, {
        onObjectBegin() { objects.push(new Set()); },
        onObjectProperty(key) {
          const keys = objects.at(-1)!;
          if (keys.has(key)) reject("Repeated JSON object key.");
          keys.add(key);
        },
        onObjectEnd() { objects.pop(); },
      });
    }
  }
}

function listSnapshot(row: WorkListRow, includeData = true) {
  return {
    list_id: row.id, name: row.name, ...(includeData ? { data: parseOptionalJson(row.data_json, "data", { ledger_id: row.ledger_id, list_id: row.id }) } : {}), assigned_to: row.assigned_to,
    parent_item_id: row.parent_item_id, created_by: row.created_by, created_at: row.created_at,
    revision: row.revision,
  };
}

function itemSnapshot(row: WorkItemRow, includeData = true, includeResolution = true) {
  return {
    item_id: row.id, list_id: row.list_id, kind: row.kind, content: row.content,
    tags: parseJsonArray(row.tags, "tags", { list_id: row.list_id, item_id: row.id }),
    ...(includeData ? { data: parseOptionalJson(row.data_json, "data", { list_id: row.list_id, item_id: row.id }) } : {}), position: row.position, status: row.status,
    ...(includeResolution ? { resolution: parseOptionalJson(row.resolution_json, "resolution", { list_id: row.list_id, item_id: row.id }) } : {}),
    assigned_to: row.assigned_to,
    created_by: row.created_by, created_at: row.created_at, completed_by: row.completed_by,
    completed_at: row.completed_at, child_list_id: row.child_list_id,
  };
}

function itemRecord(row: WorkItemRow, includeData = true, includeResolution = true) {
  const { position: _, ...record } = itemSnapshot(row, includeData, includeResolution);
  return record;
}

const TASK_ATTACHMENT = "ledger_id=? AND subject_kind='item' AND subject_id=?";
export const TASK_NOTE_ROLE = "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.role') END='note'";
export const TASK_NOTE_ORDER = `${CREATED_AT_INSTANT} DESC,${CREATED_AT_FALLBACK} DESC,id DESC`;

export function taskAttachmentCounts(db: Db, ledgerId: string, itemId: string): { attachment_count?: number; note_count?: number } {
  const counts = db.prepare(`SELECT COUNT(*) AS attachment_count, COUNT(*) FILTER (WHERE ${TASK_NOTE_ROLE}) AS note_count
    FROM attachments WHERE ${TASK_ATTACHMENT}`).get(ledgerId, itemId) as { attachment_count: number; note_count: number };
  return counts.attachment_count ? counts : {};
}

function requireItemEvidence(db: Db, item: { ledger_id: string; id: string }, expected: ItemEvidenceExpectation | undefined,
  field: "expected_items" | "expected_owner"): void {
  if (expected?.note_count === undefined && expected?.attachment_count === undefined) return;
  const counts = taskAttachmentCounts(db, item.ledger_id, item.id);
  if ((expected.note_count !== undefined && expected.note_count !== (counts.note_count ?? 0))
    || (expected.attachment_count !== undefined && expected.attachment_count !== (counts.attachment_count ?? 0))) {
    throw new LedgerError("Item evidence changed. Review get_list_item and list_attachments before retrying.", {
      code: "EVIDENCE_CHANGED", field, retry: "after_refresh", extra: { item_id: item.id, ...counts },
    });
  }
}

function taskNotes(db: Db, ledgerId: string, itemId: string, before?: string) {
  const where = `${TASK_ATTACHMENT} AND ${TASK_NOTE_ROLE}`;
  const params: (string | number)[] = [ledgerId, itemId];
  let anchor = "";
  if (before !== undefined) {
    const at = db.prepare(`SELECT created_at FROM attachments WHERE ${where} AND id=?`).pluck().get(...params, before);
    if (typeof at !== "string") invalidNoteAnchor();
    const instant = timestampSortKey(at);
    anchor = ` AND (${CREATED_AT_INSTANT},${CREATED_AT_FALLBACK},id)<(?,?,?)`;
    params.push(instant, instant === UNKNOWN_TIMESTAMP_SORT_KEY ? at : "", before);
  }
  const ids = db.prepare(`SELECT id FROM attachments WHERE ${where}${anchor}
    ORDER BY ${TASK_NOTE_ORDER} LIMIT ?`).pluck().all(...params, NOTE_PAGE + 1) as string[];
  if (!ids.length && before === undefined) return {};
  const page = notePage(ids.map(note_id => ({ note_id })));
  return { ...page, notes: page.notes.map(({ note_id }) => {
    const note = readAttachment(db, { attachment_id: note_id, max_chars: NOTE_CHARS });
    return { note_id, actor_id: note.created_by, created_at: note.created_at, text: note.value,
      ...(note.next_offset === null ? {} : { next_offset: note.next_offset }) };
  }) };
}

export function getListItem(db: Db, args: NotePageArgs & { item_id: string; include_data?: boolean; expected_attachment_count?: number }) {
  return readSnapshot(db, () => {
    const includeData = args.include_data !== false;
    const row = getWorkItem(db, args.item_id, includeData);
    const counts = taskAttachmentCounts(db, row.ledger_id, row.id);
    requireNoteCount(counts.note_count, args.expected_note_count);
    if (args.expected_attachment_count !== undefined && args.expected_attachment_count !== (counts.attachment_count ?? 0)) {
      throw new LedgerError("Task attachments changed. Restart the review with get_list_item and list_attachments.", {
        code: "EVIDENCE_CHANGED", field: "expected_attachment_count", retry: "after_refresh", extra: { item_id: row.id, ...counts },
      });
    }
    return {
      ledger_id: row.ledger_id,
      list_revision: getList(db, row.list_id, false).revision,
      ...taskNotes(db, row.ledger_id, row.id, args.before_note_id),
      item: {
        ...itemRecord(row, includeData),
        ...counts,
        done: row.kind === "task" ? row.status === "done" : null,
        child_counts: row.child_list_id !== null ? taskCounts(db, row.child_list_id) : null,
      },
    };
  });
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function readListItemField(db: Db, args: {
  item_id: string;
  field_path: string[];
  offset?: number;
  max_chars?: number;
  expected_hash?: string;
}) {
  if (!Array.isArray(args.field_path) || args.field_path.length === 0 || args.field_path.findIndex(segment => typeof segment !== "string") !== -1) {
    throw new LedgerError("field_path must be a non-empty array of string keys.", { code: "INVALID_FIELD_PATH", field: "field_path" });
  }
  const offset = args.offset === undefined ? 0 : args.offset;
  const maxChars = args.max_chars === undefined ? 4000 : args.max_chars;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new LedgerError("offset must be a non-negative safe integer.", { code: "INVALID_OFFSET", field: "offset" });
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 2 || maxChars > MAX_FIELD_CHARS) {
    throw new LedgerError(`max_chars must be a safe integer between 2 and ${MAX_FIELD_CHARS}.`, { code: "INVALID_MAX_CHARS", field: "max_chars" });
  }
  if (args.expected_hash !== undefined && (typeof args.expected_hash !== "string" || !/^[0-9a-f]{64}$/i.test(args.expected_hash))) {
    throw new LedgerError("expected_hash must be a SHA-256 hexadecimal digest.", { code: "INVALID_HASH", field: "expected_hash" });
  }

  const root = args.field_path[0];
  const storedColumns = {
    item_id: "id", list_id: "list_id", kind: "kind", content: "content", tags: "tags", data: "data_json",
    status: "status", resolution: "resolution_json", assigned_to: "assigned_to", created_by: "created_by",
    created_at: "created_at", completed_by: "completed_by", completed_at: "completed_at", child_list_id: "child_list_id",
  } as const;
  const column = Object.hasOwn(storedColumns, root) ? storedColumns[root as keyof typeof storedColumns] : undefined;
  const selected = root === "done" ? ", i.kind, i.status" : root === "child_counts" ? ", i.child_list_id"
    : column === undefined ? "" : `, i.${column} AS selected_value`;
  const result = readSnapshot(db, () => {
    // Only an allowlisted root enters SQL. The owning-list join checks identity
    // without loading other item payloads or walking an unrelated subtree.
    const row = db.prepare(`SELECT i.list_id, l.ledger_id${selected}
      FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?`).get(args.item_id) as {
        list_id: string; ledger_id: string; selected_value: string | null;
        kind?: "task" | "list"; status?: "pending" | "done" | null; child_list_id?: string | null;
      } | undefined;
    if (!row) missingItem(db, args.item_id, `Item ${args.item_id} not found.`, "item_id", "after_refresh");
    const identity = { list_id: row.list_id, item_id: args.item_id };
    let value: unknown;
    if (root === "done") value = row.kind === "task" ? row.status === "done" : null;
    else if (root === "child_counts") value = row.child_list_id !== null ? taskCounts(db, row.child_list_id!) : null;
    else if (column === undefined) {
      throw new LedgerError("No field exists at the requested field_path.", { code: "FIELD_NOT_FOUND", field: "field_path", retry: "after_refresh" });
    } else if (root === "tags") value = parseJsonArray(row.selected_value!, "tags", identity);
    else if (root === "data" || root === "resolution") value = row.selected_value === null ? null : parseStoredJson(row.selected_value, root, identity, true);
    else value = row.selected_value;
    return { ledger_id: row.ledger_id, value };
  });
  let field: unknown = result.value;
  for (const segment of args.field_path.slice(1)) {
    if (field === null || typeof field !== "object" || isDeferredJsonNumber(field) || !Object.hasOwn(field, segment)
      || (Array.isArray(field) && !/^(0|[1-9]\d*)$/.test(segment))) {
      throw new LedgerError("No field exists at the requested field_path.", { code: "FIELD_NOT_FOUND", field: "field_path", retry: "after_refresh" });
    }
    field = (field as Record<string, unknown>)[segment];
  }
  assertNotDeferredJsonNumber(field);
  const encoded = stringifyJsonValue(field, "field_path");
  if (encoded === undefined) {
    throw new LedgerError("The requested field is not JSON-serializable.", { code: "FIELD_NOT_SERIALIZABLE", field: "field_path" });
  }
  const valueType = field === null ? "null" : Array.isArray(field) ? "array"
    : typeof field === "string" ? "string" : typeof field === "number" ? "number"
      : typeof field === "boolean" ? "boolean" : "object";
  const text = typeof field === "string" ? field : encoded;
  // Hash the typed JSON value so strings and nonstrings with the same displayed
  // text differ, and JSON escaping preserves unpaired surrogate distinctions.
  const hash = createHash("sha256").update(encoded, "utf8").digest("hex");
  if (args.expected_hash !== undefined && args.expected_hash.toLowerCase() !== hash) {
    throw new LedgerError("The field changed. Restart the read from offset 0.", {
      code: "FIELD_CHANGED", field: "expected_hash", retry: "after_refresh", extra: { current_hash: hash },
    });
  }
  if (offset > text.length || splitsSurrogatePair(text, offset)) {
    throw new LedgerError("offset must be within the field and must not split a surrogate pair.", {
      code: "INVALID_OFFSET", field: "offset", extra: { length: text.length },
    });
  }
  let end = Math.min(text.length, offset + maxChars);
  if (splitsSurrogatePair(text, end)) end--;
  return {
    item_id: args.item_id,
    ledger_id: result.ledger_id,
    value_type: valueType,
    value: text.slice(offset, end),
    length: text.length,
    hash,
    offset,
    next_offset: end < text.length ? end : null,
  };
}

function taskCounts(db: Db, listId: string): { total: number; done: number; remaining: number } {
  // Hex encoding makes path membership exact even for legacy IDs containing
  // separators. Keep the cycle-closing row, but never expand it again.
  const counts = db.prepare(`WITH RECURSIVE subtree(id,path,cycle,wrong_ledger) AS (
    SELECT ?, '/' || hex(?) || '/', 0, 0 UNION ALL
    SELECT i.child_list_id, s.path || hex(i.child_list_id) || '/',
      instr(s.path, '/' || hex(i.child_list_id) || '/') > 0,
      child.ledger_id IS NOT parent.ledger_id FROM subtree s
    JOIN lists parent ON parent.id=s.id
    JOIN list_items i ON i.list_id=s.id
    LEFT JOIN lists child ON child.id=i.child_list_id
    WHERE i.kind='list' AND s.cycle=0 AND s.wrong_ledger=0
  )
  SELECT COUNT(i.id) AS total, COALESCE(SUM(i.status='done'),0) AS done,
    COALESCE(MAX(s.cycle),0) AS cycle, COALESCE(MAX(s.wrong_ledger),0) AS wrong_ledger
  FROM subtree s LEFT JOIN list_items i ON s.id=i.list_id AND i.kind='task'`)
    .get(listId, listId) as { total: number; done: number; cycle: number; wrong_ledger: number };
  if (counts.wrong_ledger) throw new LedgerError("List hierarchy crosses ledger ownership. Inspect its child links.", {
    code: "LIST_LEDGER_MISMATCH", field: "list_id", retry: "manual_decision", extra: { list_id: listId },
  });
  if (counts.cycle) throw new LedgerError("List hierarchy contains a cycle.", {
    code: "LIST_CYCLE", field: "list_id", extra: { list_id: listId },
  });
  return { total: counts.total, done: counts.done, remaining: counts.total - counts.done };
}

function taskCountsByLedger(db: Db, ledgerId: string): Map<string,{total:number;done:number;remaining:number}> {
  const rows=db.prepare(`WITH RECURSIVE subtree(root_id,id,path,cycle,wrong_ledger) AS (
    SELECT id,id,'/' || hex(id) || '/',0,0 FROM lists WHERE ledger_id=?
    UNION ALL
    SELECT s.root_id,i.child_list_id,s.path || hex(i.child_list_id) || '/',
      instr(s.path, '/' || hex(i.child_list_id) || '/') > 0,
      child.ledger_id IS NOT parent.ledger_id FROM subtree s
    JOIN lists parent ON parent.id=s.id
    JOIN list_items i ON i.list_id=s.id
    LEFT JOIN lists child ON child.id=i.child_list_id
    WHERE i.kind='list' AND s.cycle=0 AND s.wrong_ledger=0
  )
  SELECT s.root_id,COUNT(i.id) AS total,COALESCE(SUM(i.status='done'),0) AS done,MAX(s.cycle) AS cycle,MAX(s.wrong_ledger) AS wrong_ledger
  FROM subtree s LEFT JOIN list_items i ON i.list_id=s.id AND i.kind='task'
  GROUP BY s.root_id`).all(ledgerId) as Array<{root_id:string;total:number;done:number;cycle:number;wrong_ledger:number}>;
  const foreign = rows.find(row => row.wrong_ledger);
  if (foreign) throw new LedgerError("List hierarchy crosses ledger ownership. Inspect its child links.", {
    code: "LIST_LEDGER_MISMATCH", field: "ledger_id", retry: "manual_decision", extra: { ledger_id: ledgerId, list_id: foreign.root_id },
  });
  const cyclic = rows.find(row => row.cycle);
  if (cyclic) throw new LedgerError("List hierarchy contains a cycle.", {
    code: "LIST_CYCLE", field: "ledger_id", extra: { ledger_id: ledgerId, list_id: cyclic.root_id },
  });
  return new Map(rows.map(row=>[row.root_id,{total:row.total,done:row.done,remaining:row.total-row.done}]));
}

function recordWorkEvent(db: Db, args: {
  ledger_id: string; list_id: string | null; related_list_id?: string | null; subject_kind: "list" | "item"; subject_id: string;
  actor_id: string; event_type: string; old_value?: unknown; new_value?: unknown; at?: string;
}): void {
  const identity = { ledger_id: args.ledger_id, list_id: args.list_id, subject_id: args.subject_id,
    ...(args.subject_kind === "item" ? { item_id: args.subject_id } : {}) };
  for (const value of [args.old_value, args.new_value]) {
    if (value !== null && typeof value === "object") {
      for (const field of ["position", "revision"] as const) {
        if (!Object.hasOwn(value, field)) continue;
        const number = (value as Record<string, unknown>)[field];
        if (typeof number === "number" && (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number)))) {
          throw new LedgerError(`The stored ${field} cannot be retained exactly in history. The original record was left unchanged.`, {
            code: `UNREPRESENTABLE_HISTORY_${field.toUpperCase()}`, field, retry: "manual_decision", extra: identity,
          });
        }
      }
    }
  }
  db.prepare(`INSERT INTO work_events
    (ledger_id,list_id,related_list_id,subject_kind,subject_id,actor_id,event_type,old_value_json,new_value_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    args.ledger_id, args.list_id, args.related_list_id ?? null, args.subject_kind, args.subject_id, args.actor_id, args.event_type,
    args.old_value === undefined ? null : stringifyJsonValue(args.old_value, "old_value"),
    args.new_value === undefined ? null : stringifyJsonValue(args.new_value, "new_value"), args.at ?? nowIso(),
  );
}

function itemOrder(db: Db, listId: string): { ids: string[]; positions: Map<string, number> } {
  const rows = db.prepare("SELECT id,position FROM list_items WHERE list_id=? ORDER BY position,id")
    .all(listId) as { id: string; position: number }[];
  return { ids: rows.map(row => row.id), positions: new Map(rows.map(row => [row.id, row.position])) };
}

function renumberItems(db: Db, listId: string, ids: string[], positions: ReadonlyMap<string, number>): void {
  const update = db.prepare("UPDATE list_items SET list_id=?, position=? WHERE id=?");
  ids.forEach((id, index) => {
    const position = (index + 1) * 1000;
    // The map contains only this list's members. A newly moved item is absent
    // and must update its owner even when its numeric position is unchanged.
    if (positions.get(id) !== position) update.run(listId, position, id);
  });
}

function bumpListsAndAncestors(db: Db, initialIds: Iterable<string>): void {
  const pending = [...initialIds];
  const seen = new Set<string>();
  const parent = db.prepare(`SELECT l.revision,l.ledger_id,l.parent_item_id,pi.list_id AS parent_list_id,
    pi.kind AS parent_kind,pi.child_list_id AS parent_child_id,pl.ledger_id AS parent_ledger_id
    FROM lists l LEFT JOIN list_items pi ON pi.id=l.parent_item_id
    LEFT JOIN lists pl ON pl.id=pi.list_id WHERE l.id=?`);
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = parent.get(id) as { revision: number; ledger_id: string; parent_item_id: string | null;
      parent_list_id: string | null; parent_kind: string | null; parent_child_id: string | null; parent_ledger_id: string | null } | undefined;
    if (row && row.parent_item_id !== null && (row.parent_list_id === null || row.parent_kind !== "list"
      || row.parent_child_id !== id || row.parent_ledger_id !== row.ledger_id)) {
      throw new LedgerError("The list and its parent item do not have matching ownership and links.", {
        code: "LIST_PARENT_MISMATCH", field: "list_id", retry: "manual_decision", extra: { list_id: id },
      });
    }
    if (row && (!Number.isSafeInteger(row.revision) || row.revision >= Number.MAX_SAFE_INTEGER)) {
      throw new LedgerError("List revision is exhausted.", { code: "REVISION_EXHAUSTED" });
    }
    db.prepare("UPDATE lists SET revision=revision+1 WHERE id=?").run(id);
    if (row && row.parent_list_id !== null) pending.push(row.parent_list_id);
  }
}

export const MAX_LIST_DEPTH = 32;
const LIST_TREE_MAX_CHARS = 40_000;
const LIST_TREE_ENTRY_LIMIT = 500;

function listDepth(db: Db, listId: string): number {
  let current = getList(db, listId);
  let depth = 1;
  const seen = new Set([current.id]);
  while (current.parent_item_id !== null) {
    const parentItem = getWorkItem(db, current.parent_item_id);
    if (seen.has(parentItem.list_id)) throw new LedgerError("List hierarchy contains a cycle.", { code: "LIST_CYCLE" });
    seen.add(parentItem.list_id);
    current = getList(db, parentItem.list_id);
    depth += 1;
  }
  return depth;
}

function subtreeDepthAndIds(db: Db, rootListId: string): { depth: number; ids: Set<string> } {
  const rows = db.prepare(`WITH RECURSIVE tree(id, depth) AS (
    SELECT ?, 1 UNION ALL
    SELECT i.child_list_id, tree.depth + 1 FROM tree
    JOIN list_items i ON i.list_id=tree.id WHERE i.child_list_id IS NOT NULL AND tree.depth <= ?
  ) SELECT id, depth FROM tree`).iterate(rootListId, MAX_LIST_DEPTH) as Iterable<{ id: string; depth: number }>;
  const ids = new Set<string>();
  let depth = 1;
  for (const row of rows) { ids.add(row.id); depth = Math.max(depth, row.depth); }
  return { depth, ids };
}

function validateListMove(db: Db, item: WorkItemRow, targetListId: string): Set<string> {
  if (item.child_list_id === null) return new Set();
  const subtree = subtreeDepthAndIds(db, item.child_list_id);
  if (subtree.ids.has(targetListId)) {
    throw new LedgerError("A nested list cannot be moved into itself or one of its descendants.", { code: "LIST_CYCLE" });
  }
  if (listDepth(db, targetListId) + subtree.depth > MAX_LIST_DEPTH) {
    throw new LedgerError(`List nesting cannot exceed ${MAX_LIST_DEPTH} levels.`, { code: "LIST_DEPTH_EXCEEDED" });
  }
  return subtree.ids;
}

function listNameTaken(name: string, ledgerId: string, existingId?: string): LedgerError {
  const recovery = existingId === undefined
    ? "Use list_lists to find it."
    : "Pass existing_list_id as list_id to list_items and verify the list before using it.";
  return new LedgerError(`A root list named "${name}" already exists in ledger "${ledgerId}". ${recovery}`, {
    code: "LIST_NAME_TAKEN", field: "name", retry: "never",
    extra: existingId === undefined ? { suggested_tools: ["list_lists"] }
      : { existing_list_id: existingId, suggested_tools: ["list_items", "list_lists"] },
  });
}

export function createList(db: Db, args: { ledger_id: string; name: string; actor_id: string; data?: unknown; assigned_to?: string }) {
  requireRawText(args, ["name", "assigned_to"]);
  requireWorkActor(args.actor_id); if (!args.name?.trim()) throw new LedgerError("name is required.");
  if (args.assigned_to !== undefined && !args.assigned_to.trim()) throw new LedgerError("assigned_to must be non-empty when provided.");
  const data = jsonText(args.data, "data");
  const id = workId("L");
  immediateTx(db, () => {
    requireOpenLedger(db, args.ledger_id, {});
    const existing = db.prepare("SELECT id FROM lists WHERE ledger_id=? AND parent_item_id IS NULL AND name=?")
      .get(args.ledger_id, args.name.trim()) as { id: string } | undefined;
    if (existing) throw listNameTaken(args.name.trim(), args.ledger_id, existing.id);
    const at = nowIso();
    try{db.prepare(`INSERT INTO lists
      (id,ledger_id,name,data_json,assigned_to,created_by,parent_item_id,created_at)
      VALUES (?,?,?,?,?,?,NULL,?)`).run(id,args.ledger_id,args.name.trim(),data,args.assigned_to?.trim() ?? null,args.actor_id,at);
    }catch(error){if((error as Error&{code?:string}).code==="SQLITE_CONSTRAINT_UNIQUE")throw listNameTaken(args.name.trim(),args.ledger_id);throw error;}
    recordWorkEvent(db, { ledger_id:args.ledger_id,list_id:id,subject_kind:"list",subject_id:id,
      actor_id:args.actor_id,event_type:"created",new_value:listSnapshot(getList(db,id)),at });
  });
  return { list_id: id };
}

export function addListItem(db: Db, args: {
  list_id: string; kind?: string; content: string; data?: unknown; child_list_data?: unknown;
  actor_id: string; assigned_to?: string; before_item_id?: string; after_item_id?: string;
  tags?: string[];
  request_id?: string; expected_ledger_id?: string; expected_list_revision?: number;
}) {
  if (!args.content?.trim() || !args.actor_id?.trim()) throw new LedgerError("content and actor_id are required.");
  requireWorkActor(args.actor_id);
  requireRawText(args, ["content", "assigned_to"]);
  if (args.before_item_id !== undefined && args.after_item_id !== undefined) {
    throw new LedgerError("Use either before_item_id or after_item_id, not both.", { code: "LIST_ANCHOR_CONFLICT" });
  }
  if (args.assigned_to !== undefined && !args.assigned_to.trim()) throw new LedgerError("assigned_to must be non-empty when provided.");
  const data = jsonText(args.data, "data");
  const childData = jsonText(args.child_list_data, "child_list_data");
  const tags = canonicalTags(args.tags ?? []);
  const encodedTags = JSON.stringify(tags);
  if (encodedTags.length > MAX_FIELD_CHARS) throw new LedgerError("Serialized tags exceed the field limit.", { code: "INVALID_TAG", field: "tags" });
  const { request_id, expected_ledger_id, actor_id, ...payload } = args;
  if (request_id !== undefined && !expected_ledger_id) {
    throw new LedgerError("Supply the original expected_ledger_id with request_id so retries follow the original write even if the list moves.",
      { code: "INVALID_EXPECTATION", field: "expected_ledger_id" });
  }
  const request = prepareWriteRequest({ ledger_id: expected_ledger_id ?? "", operation: "add_list_item", actor_id, request_id, payload });
  let previousRevision = args.expected_list_revision;
  const result = executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    const list = getList(db, args.list_id);
    if (expected_ledger_id !== undefined && list.ledger_id !== expected_ledger_id) {
      throw new LedgerError("The list belongs to another ledger. Check list_lists before adding work.",
        { code: "LIST_MOVED", field: "expected_ledger_id", retry: "after_refresh", extra: { current_ledger_id: list.ledger_id } });
    }
    if (args.expected_list_revision !== undefined && list.revision !== args.expected_list_revision) {
      throw new LedgerError("The list changed. Read list_items before adding work.",
        { code: "REVISION_CONFLICT", field: "expected_list_revision", retry: "after_refresh", extra: { current_revision: list.revision } });
    }
    requireOpenLedger(db, list.ledger_id, {});
    const id = workId("I");
    let childListId: string | null = null;
    const { ids, positions } = itemOrder(db, list.id);
    let insertAt = ids.length;
    const anchor = args.before_item_id ?? args.after_item_id;
    if (anchor !== undefined) {
      const anchorItem = getWorkItem(db, anchor);
      if (anchorItem.list_id !== list.id) {
        throw new LedgerError("Anchor item belongs to another list.", {
          code: "LIST_ANCHOR_MISMATCH",
          field: args.before_item_id !== undefined ? "before_item_id" : "after_item_id",
        });
      }
      insertAt = ids.indexOf(anchor) + (args.after_item_id !== undefined ? 1 : 0);
    }
    const kind = args.kind ?? "task";
    if (kind !== "task" && kind !== "list") throw new LedgerError("kind must be task or list.");
    if (kind === "list") {
      if (tags.length) throw new LedgerError("Tags belong to task items, not structural nested-list entries.", { code: "INVALID_TAG_OWNER", field: "tags" });
      if (listDepth(db, list.id) >= MAX_LIST_DEPTH) throw new LedgerError(`List nesting cannot exceed ${MAX_LIST_DEPTH} levels.`, { code:"LIST_DEPTH_EXCEEDED" });
      childListId = workId("L");
    } else if (args.child_list_data !== undefined) {
      throw new LedgerError("child_list_data is valid only when kind=list.", { field:"child_list_data" });
    }
    const at = nowIso();
    if (childListId) db.prepare(`INSERT INTO lists
      (id,ledger_id,name,data_json,assigned_to,created_by,parent_item_id,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(childListId,list.ledger_id,args.content.trim(),childData,args.assigned_to?.trim() ?? null,args.actor_id,id,at);
    ids.splice(insertAt,0,id);
    db.prepare(`INSERT INTO list_items
      (id,list_id,kind,content,data_json,position,status,assigned_to,created_by,created_at,child_list_id,tags)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id,list.id,kind,args.content.trim(),data,(insertAt+1)*1000,
        kind === "task" ? "pending" : null,kind === "task" ? args.assigned_to?.trim() ?? null : null,args.actor_id,at,childListId,
        encodedTags,
      );
    positions.set(id, (insertAt + 1) * 1000);
    renumberItems(db,list.id,ids,positions);
    bumpListsAndAncestors(db,[list.id]);
    if (!request) previousRevision = list.revision;
    const item = getWorkItem(db,id);
    recordWorkEvent(db,{ledger_id:list.ledger_id,list_id:list.id,subject_kind:"item",subject_id:id,
      actor_id:args.actor_id,event_type:"created",new_value:itemSnapshot(item),at});
    if (childListId) recordWorkEvent(db,{ledger_id:list.ledger_id,list_id:childListId,subject_kind:"list",subject_id:childListId,
      actor_id:args.actor_id,event_type:"created",new_value:listSnapshot(getList(db,childListId)),at});
    return { item_id: id, child_list_id: childListId };
  }));
  // Each insert bumps the parent once. Preserve the IDs-only receipt for older
  // servers. A keyed retry can recover that revision only from its original guard.
  return { ...result, ...(previousRevision !== undefined && { list_revision: previousRevision + 1 }) };
}

export function moveListItem(db: Db, args: {
  item_id: string; actor_id: string; source_list_id: string; target_list_id: string;
  expected_source_revision: number; expected_target_revision: number;
  before_item_id?: string; after_item_id?: string;
}) {
  if (args.before_item_id !== undefined && args.after_item_id !== undefined) {
    throw new LedgerError("Use either before_item_id or after_item_id, not both.", { code: "LIST_ANCHOR_CONFLICT" });
  }
  requireWorkActor(args.actor_id);
  let result = { moved:false, list_id:"" };
  immediateTx(db, () => {
    const item = getWorkItem(db,args.item_id);
    if (item.list_id !== args.source_list_id) {
      throw new LedgerError("The item moved to another source list. Read get_list_item before deciding on another move.", {
        code: "ITEM_MOVED", field: "source_list_id", retry: "after_refresh",
        extra: { current_list_id: item.list_id, current_ledger_id: item.ledger_id, suggested_tools: ["get_list_item"] },
      });
    }
    const source = getList(db,item.list_id,false);
    requireOpenLedger(db, item.ledger_id, {});
    const anchorId = args.before_item_id ?? args.after_item_id;
    if (anchorId === item.id) throw new LedgerError("An item cannot anchor itself.");
    const anchor = anchorId !== undefined ? getWorkItem(db,anchorId) : undefined;
    const target = getList(db,args.target_list_id);
    if (target.ledger_id !== item.ledger_id) {
      throw new LedgerError("move_list_item works only within one ledger. To move this item to a list in another ledger, use move_item_across_ledgers.", { code: "LIST_CROSS_LEDGER_MOVE", field: "target_list_id" });
    }
    if (anchor && anchor.list_id !== target.id) {
      throw new LedgerError("The anchor does not belong to target_list_id.", { code: "LIST_ANCHOR_MISMATCH", field: "target_list_id" });
    }
    for (const [field, actual, expected] of [
      ["expected_source_revision", source.revision, args.expected_source_revision],
      ["expected_target_revision", target.revision, args.expected_target_revision],
    ] as const) {
      if (!Number.isSafeInteger(expected) || expected < 1) {
        throw new LedgerError(`${field} must be a positive safe integer.`, { code: "INVALID_REVISION", field });
      }
      if (actual !== expected) {
        throw new LedgerError("The list changed. Read its latest state before deciding again.", {
          code: "REVISION_CONFLICT", field, retry: "after_refresh",
          extra: { current_revision: actual, expected_revision: expected },
        });
      }
    }
    const descendants = validateListMove(db,item,target.id);
    const sourceOrder = itemOrder(db,item.list_id);
    const originalSourceIds = sourceOrder.ids;
    const sourceIds = originalSourceIds.filter(id => id !== item.id);
    const targetOrder = target.id === item.list_id ? sourceOrder : itemOrder(db,target.id);
    const targetIds = target.id === item.list_id ? sourceIds : targetOrder.ids;
    let insertAt = targetIds.length;
    if (anchorId !== undefined) insertAt = targetIds.indexOf(anchorId) + (args.after_item_id !== undefined ? 1 : 0);
    targetIds.splice(insertAt,0,item.id);
    const noOp = target.id === item.list_id && originalSourceIds.every((id,index) => id === targetIds[index]);
    result = { moved:!noOp, list_id:target.id };
    if (noOp) return;
    const before = itemSnapshot(item);
    if (target.id !== item.list_id) renumberItems(db,item.list_id,sourceIds,sourceOrder.positions);
    renumberItems(db,target.id,targetIds,targetOrder.positions);
    bumpListsAndAncestors(db, item.list_id === target.id ? [target.id] : [item.list_id,target.id,...descendants]);
    const after = itemSnapshot(getWorkItem(db,item.id));
    recordWorkEvent(db,{ledger_id:item.ledger_id,list_id:target.id,subject_kind:"item",subject_id:item.id,
      related_list_id:item.list_id===target.id?null:item.list_id,actor_id:args.actor_id,event_type:"moved",old_value:before,new_value:after});
  });
  return result;
}

export function removeListItem(db: Db, args: { item_id: string; actor_id: string; expected_owner?: ItemOwnerExpectation & ItemEvidenceExpectation }) {
  requireWorkActor(args.actor_id);
  immediateTx(db, () => {
    const item = getWorkItem(db,args.item_id);
    requireItemOwner(db, item, args.expected_owner);
    requireOpenLedger(db, item.ledger_id, {});
    requireItemEvidence(db, item, args.expected_owner, "expected_owner");
    if (item.child_list_id !== null) {
      const child = getList(db, item.child_list_id);
      if (item.kind !== "list" || child.ledger_id !== item.ledger_id || child.parent_item_id !== item.id) {
        throw new LedgerError("The item and child list do not have matching ownership and links. Inspect the hierarchy before removing it.", {
          code: "LIST_PARENT_MISMATCH", field: "item_id", retry: "manual_decision",
          extra: { item_id: item.id, list_id: child.id, ledger_id: item.ledger_id, child_ledger_id: child.ledger_id },
        });
      }
    }
    if (item.child_list_id !== null && (db.prepare("SELECT COUNT(*) AS c FROM list_items WHERE list_id=?").get(item.child_list_id) as {c:number}).c > 0) {
      throw new LedgerError("Cannot remove a non-empty nested list.", { code: "LIST_NOT_EMPTY", field: "item_id" });
    }
    requireWorkHistory(db, "list_items", item.id);
    if (item.child_list_id !== null) requireWorkHistory(db, "lists", item.child_list_id);
    const at=nowIso();
    recordWorkEvent(db,{ledger_id:item.ledger_id,list_id:item.list_id,subject_kind:"item",subject_id:item.id,
      actor_id:args.actor_id,event_type:"removed",old_value:itemSnapshot(item),at});
    if (item.child_list_id !== null) recordWorkEvent(db,{ledger_id:item.ledger_id,list_id:item.child_list_id,subject_kind:"list",subject_id:item.child_list_id,
      actor_id:args.actor_id,event_type:"removed",old_value:listSnapshot(getList(db,item.child_list_id)),at});
    db.prepare("DELETE FROM list_items WHERE id=?").run(item.id);
    if (item.child_list_id !== null) db.prepare("DELETE FROM lists WHERE id=?").run(item.child_list_id);
    const order = itemOrder(db,item.list_id);
    renumberItems(db,item.list_id,order.ids,order.positions);
    bumpListsAndAncestors(db,[item.list_id]);
  });
  return { removed: true };
}

export function removeList(db: Db,args:{list_id:string;actor_id:string;expected_owner?:ListOwnerExpectation}) {
  requireWorkActor(args.actor_id);
  immediateTx(db,()=>{
    const list=getList(db,args.list_id);
    const parentItem = list.parent_item_id === null ? null : getWorkItem(db, list.parent_item_id);
    if (parentItem !== null && (parentItem.kind !== "list" || parentItem.child_list_id !== list.id || parentItem.ledger_id !== list.ledger_id)) {
      throw new LedgerError("The list and its parent item do not have matching ownership and links. Inspect the hierarchy before removing it.", {
        code:"LIST_PARENT_MISMATCH", field:"list_id", retry:"manual_decision",
        extra:{list_id:list.id,ledger_id:list.ledger_id,parent_item_id:parentItem.id},
      });
    }
    if (args.expected_owner !== undefined) {
      const expected = args.expected_owner;
      if (!expected || typeof expected.ledger_id !== "string"
        || (expected.parent_list_id !== null && typeof expected.parent_list_id !== "string")
        || !Number.isSafeInteger(expected.list_revision) || expected.list_revision < 1) {
        throw new LedgerError("Supply the ledger, parent list, and revision from the same list read.", { code:"INVALID_EXPECTATION",field:"expected_owner" });
      }
      const parent = parentItem?.list_id ?? null;
      if (list.ledger_id !== expected.ledger_id || parent !== expected.parent_list_id) {
        throw new LedgerError("The list moved. Read get_list_tree before deciding again.", { code:"LIST_MOVED",field:"expected_owner",retry:"after_refresh",
          extra:{current_ledger_id:list.ledger_id,current_parent_list_id:parent,current_revision:list.revision} });
      }
      if (list.revision !== expected.list_revision) {
        throw new LedgerError("The list changed. Read its current state before deciding again.", { code:"REVISION_CONFLICT",field:"list_revision",retry:"after_refresh",
          extra:{current_revision:list.revision,expected_revision:expected.list_revision} });
      }
    }
    requireOpenLedger(db,list.ledger_id,{});
    if ((db.prepare("SELECT COUNT(*) AS c FROM list_items WHERE list_id=?").get(list.id) as {c:number}).c>0) {
      throw new LedgerError("Cannot remove a non-empty list. Remove its items first.", { code: "LIST_NOT_EMPTY", field: "list_id" });
    }
    requireWorkHistory(db, "lists", list.id);
    if (parentItem !== null) requireWorkHistory(db, "list_items", parentItem.id);
    const at=nowIso();
    recordWorkEvent(db,{ledger_id:list.ledger_id,list_id:list.id,subject_kind:"list",subject_id:list.id,
      actor_id:args.actor_id,event_type:"removed",old_value:listSnapshot(list),at});
    if (parentItem !== null) {
      const parent=parentItem;
      recordWorkEvent(db,{ledger_id:list.ledger_id,list_id:parent.list_id,subject_kind:"item",subject_id:parent.id,
        actor_id:args.actor_id,event_type:"removed",old_value:itemSnapshot(parent),at});
      db.prepare("DELETE FROM list_items WHERE id=?").run(parent.id);
      db.prepare("DELETE FROM lists WHERE id=?").run(list.id);
      const order = itemOrder(db,parent.list_id);
      renumberItems(db,parent.list_id,order.ids,order.positions);
      bumpListsAndAncestors(db,[parent.list_id]);
    } else db.prepare("DELETE FROM lists WHERE id=?").run(list.id);
  });
  return {removed:true};
}

export function setListItemsDone(db: Db, args: { item_ids: string[]; actor_id: string; resolution?: unknown; expected_items?: (ItemExpectation & ItemEvidenceExpectation)[] }) {
  requireWorkActor(args.actor_id);const ids=uniqueWorkIds(args.item_ids,"item_ids");
  const expectations = expectedItems(ids, args.expected_items);
  const resolution = jsonText(args.resolution, "resolution");
  let marked = 0;
  const already = new Set<string>();
  const changedLists=new Set<string>();
  immediateTx(db, () => { for (const id of ids) {
    const item=getWorkItem(db,id); requireItemOwner(db,item,expectations?.get(id),"expected_items"); requireOpenLedger(db,item.ledger_id,{});
    if (item.kind !== "task") throw new LedgerError("Only task items can be completed.", { code:"ITEM_NOT_TASK",field:"item_ids" });
    if (item.status === "done") { already.add(id); continue; }
    requireItemEvidence(db, item, expectations?.get(id), "expected_items");
    requireWorkHistory(db, "list_items", id, ["status","resolution_json","completed_by","completed_at"]);
    const at = nowIso();
    db.prepare("UPDATE list_items SET status='done',resolution_json=?,completed_by=?,completed_at=? WHERE id=?").run(resolution,args.actor_id,at,id);
    recordWorkEvent(db,{ledger_id:item.ledger_id,list_id:item.list_id,subject_kind:"item",subject_id:id,
      actor_id:args.actor_id,event_type:"completed",old_value:itemSnapshot(item),new_value:itemSnapshot(getWorkItem(db,id)),at});
    changedLists.add(item.list_id);
    marked++;
  } bumpListsAndAncestors(db,changedLists); });
  return {
    marked_done: marked, already_done: already.size,
    ...(resolution !== null && already.size > 0 && {
      resolution_skipped_indices: args.item_ids.flatMap((id, index) => already.has(id) ? [index] : []),
    }),
  };
}

export function reopenListItems(db: Db, args: { item_ids: string[]; actor_id: string; expected_items?: ItemExpectation[] }) {
  requireWorkActor(args.actor_id);const ids=uniqueWorkIds(args.item_ids,"item_ids");
  const expectations = expectedItems(ids, args.expected_items);
  let reopened = 0; const changedLists=new Set<string>(); immediateTx(db, () => { for (const id of ids) {
    const item=getWorkItem(db,id); requireItemOwner(db,item,expectations?.get(id),"expected_items"); requireOpenLedger(db,item.ledger_id,{});
    if (item.kind !== "task") throw new LedgerError("Only task items can be reopened.", { code:"ITEM_NOT_TASK",field:"item_ids" });
    if (item.status === "done") requireWorkHistory(db, "list_items", id, ["status","resolution_json","completed_by","completed_at"]);
    const at = nowIso();
    const changed = db.prepare("UPDATE list_items SET status='pending',resolution_json=NULL,completed_by=NULL,completed_at=NULL WHERE id=? AND status='done'").run(id).changes;
    if (changed) {
      recordWorkEvent(db,{ledger_id:item.ledger_id,list_id:item.list_id,subject_kind:"item",subject_id:id,
        actor_id:args.actor_id,event_type:"reopened",old_value:itemSnapshot(item),new_value:itemSnapshot(getWorkItem(db,id)),at});
      changedLists.add(item.list_id);
    }
    reopened += changed;
  } bumpListsAndAncestors(db,changedLists); }); return { reopened };
}

export function assignListItems(db: Db, args: { item_ids: string[]; assigned_to: string | null; actor_id: string; expected_items?: ItemExpectation[] }) {
  requireWorkActor(args.actor_id);const ids=uniqueWorkIds(args.item_ids,"item_ids");
  const expectations = expectedItems(ids, args.expected_items);
  requireRawText(args, ["assigned_to"]);
  if (args.assigned_to !== null && !args.assigned_to.trim()) throw new LedgerError("assigned_to must be non-empty when provided.");
  let assigned = 0; const changedLists=new Set<string>();
  immediateTx(db, () => { for (const id of ids) {
    const item=getWorkItem(db,id); requireItemOwner(db,item,expectations?.get(id),"expected_items"); requireOpenLedger(db,item.ledger_id,{});
    if (item.kind !== "task") throw new LedgerError("Assign the child list itself with assign_lists; list-link items are structural.", { code:"ITEM_NOT_TASK",field:"item_ids" });
    const next=args.assigned_to?.trim() ?? null; if(item.assigned_to===next) continue;
    requireWorkHistory(db, "list_items", id, ["assigned_to"]);
    db.prepare("UPDATE list_items SET assigned_to=? WHERE id=?").run(next,id); assigned++;
    recordWorkEvent(db,{ledger_id:item.ledger_id,list_id:item.list_id,subject_kind:"item",subject_id:id,
      actor_id:args.actor_id,event_type:"assigned",old_value:itemSnapshot(item),new_value:itemSnapshot(getWorkItem(db,id))});
    changedLists.add(item.list_id);
  } bumpListsAndAncestors(db,changedLists); });
  return { assigned };
}

export function assignLists(db:Db,args:{list_ids:string[];assigned_to:string|null;actor_id:string;expected_lists?:ListAssignmentExpectation[]}){let assigned=0;
  requireWorkActor(args.actor_id);const ids=uniqueWorkIds(args.list_ids,"list_ids");
  let expected: Map<string, ListAssignmentExpectation> | undefined;
  if (args.expected_lists !== undefined) {
    if (!Array.isArray(args.expected_lists) || args.expected_lists.length !== ids.length) {
      throw new LedgerError("expected_lists must identify every distinct list exactly once.", { code:"INVALID_EXPECTATION",field:"expected_lists" });
    }
    expected = new Map();
    const requested = new Set(ids);
    for (const value of args.expected_lists) {
      if (!value || typeof value.list_id !== "string" || !requested.has(value.list_id) || expected.has(value.list_id)
        || typeof value.ledger_id !== "string" || !value.ledger_id.trim()
        || !Number.isSafeInteger(value.list_revision) || value.list_revision < 1) {
        throw new LedgerError("expected_lists must identify every distinct list, owning ledger and positive revision.", { code:"INVALID_EXPECTATION",field:"expected_lists" });
      }
      expected.set(value.list_id, value);
    }
  }
  requireRawText(args, ["assigned_to"]);
  if(args.assigned_to!==null&&!args.assigned_to.trim())throw new LedgerError("assigned_to must be non-empty when provided.");
  const next = args.assigned_to?.trim() ?? null;
  immediateTx(db,()=>{for(const id of ids){const list=getList(db,id);const observation=expected?.get(id);
    if (observation && list.ledger_id !== observation.ledger_id) throw new LedgerError("The list moved to another ledger. Read it before deciding again.", {
      code:"LIST_MOVED",field:"expected_lists",retry:"after_refresh",extra:{list_id:id,current_ledger_id:list.ledger_id,current_revision:list.revision},
    });
    if (observation && list.revision !== observation.list_revision) throw new LedgerError("The list changed. Read it before deciding again.", {
      code:"REVISION_CONFLICT",field:"expected_lists",retry:"after_refresh",extra:{list_id:id,current_revision:list.revision,expected_revision:observation.list_revision},
    });
    requireOpenLedger(db,list.ledger_id,{});
    if(list.assigned_to===next)continue;
    requireWorkHistory(db, "lists", id, ["assigned_to"]);
    if(!Number.isSafeInteger(list.revision)||list.revision>=Number.MAX_SAFE_INTEGER) {
      throw new LedgerError("List revision is exhausted.", {code:"REVISION_EXHAUSTED"});
    }
    db.prepare("UPDATE lists SET assigned_to=?,revision=revision+1 WHERE id=?").run(next,id);
    recordWorkEvent(db,{ledger_id:list.ledger_id,list_id:id,subject_kind:"list",subject_id:id,actor_id:args.actor_id,
      event_type:"assigned",old_value:listSnapshot(list),new_value:listSnapshot(getList(db,id))}); assigned++;
  }}); return {assigned};
}

interface WorkCursor {version:1;scope:string;after:string;revision?:number;fingerprint?:string}
function encodeWorkCursor(cursor:WorkCursor):string{return encodeBoundedCursor(cursor);}
function decodeWorkCursor(input:string,tool:string):WorkCursor{try{const c=JSON.parse(Buffer.from(input,"base64url").toString("utf8")) as WorkCursor;
  if(!c||Array.isArray(c)||c.version!==1||typeof c.scope!=="string"||typeof c.after!=="string"
    ||(c.revision!==undefined&&(!Number.isSafeInteger(c.revision)||c.revision<1))
    ||(c.fingerprint!==undefined&&(typeof c.fingerprint!=="string"||!/^[0-9a-f]{64}$/.test(c.fingerprint))))throw new Error();return c;
}catch{throw new LedgerError(`Invalid ${tool} cursor. Use next_cursor from the previous page.`,{code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh"});}}

export function listLists(db: Db, args: { ledger_id: string; limit?:number; cursor?:string; include_data?:boolean }) {
  return readSnapshot(db,()=>{
  const includeData = args.include_data !== false;
  const ledger = getLedger(db,args.ledger_id); const limit=boundedReadLimit(args.limit,LIST_LIMIT_DEFAULT); const scope=ledger.id;
  let afterCreated:string|undefined,afterId:string|undefined,previousFingerprint:string|undefined;
  if(args.cursor!==undefined){const c=decodeWorkCursor(args.cursor,"list_lists");if(c.scope!==scope)throw new LedgerError("The list_lists cursor does not match this ledger.",
    {code:"CURSOR_MISMATCH",field:"cursor",retry:"after_refresh"});
    try {
      const parsed: unknown = JSON.parse(c.after);
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new Error("invalid cursor");
      [afterCreated,afterId]=parsed as [string,string];
      if (c.fingerprint === undefined) throw new Error("missing fingerprint");
      previousFingerprint=c.fingerprint;
    } catch {
      throw new LedgerError("Invalid list_lists cursor. Restart without a cursor.",{code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh"});
    }
  }
  const order = `${CREATED_AT_INSTANT},${CREATED_AT_FALLBACK},id`;
  const { fingerprint, total }=metadataFingerprint(db.prepare(`SELECT created_at,id FROM lists WHERE ledger_id=? ORDER BY ${order}`)
    .raw().iterate(ledger.id) as IterableIterator<unknown[]>);
  if(previousFingerprint!==undefined&&previousFingerprint!==fingerprint)throw new LedgerError("The matching lists changed. Restart without a cursor.",
    {code:"CURSOR_STALE",field:"cursor",retry:"after_refresh"});
  const params:unknown[]=[ledger.id]; let after="";
  if (afterCreated !== undefined) {
    const instant = timestampSortKey(afterCreated);
    after = ` AND (${order})>(?,?,?)`;
    params.push(instant, instant === UNKNOWN_TIMESTAMP_SORT_KEY ? afterCreated : "", afterId);
  }
  params.push(limit+1);
  const rows = db.prepare(`SELECT ${includeData ? "l.*" : WORK_LIST_WITHOUT_DATA} FROM lists l
    WHERE l.ledger_id=?${after} ORDER BY ${order} LIMIT ?`).all(...params) as WorkListRow[];
  const counts=taskCountsByLedger(db,ledger.id);
  const hasNext=rows.length>limit;const page=rows.slice(0,limit);const last=page.at(-1);
  return {total,returned:page.length,next_cursor:hasNext&&last?encodeWorkCursor({version:1,scope,after:JSON.stringify([last.created_at,last.id]),fingerprint}):null,
    lists:page.map(r=>({...listSnapshot(r,includeData),counts:counts.get(r.id)??{total:0,done:0,remaining:0}}))};});
}

type ListTreePosition = {
  entry_kind: "list" | "item";
  subject_id: string;
  list_id: string;
  depth: number;
};

type ListTreeEntry =
  | {
      entry_kind: "list";
      depth: number;
      list: ReturnType<typeof listSnapshot> & {
        parent_list_id: string | null;
        counts: { total: number; done: number; remaining: number };
      };
    }
  | {
      entry_kind: "item";
      depth: number;
      item: ReturnType<typeof itemRecord> & {
        done: boolean | null;
        child_counts: { total: number; done: number; remaining: number } | null;
      };
    };

/**
 * Return one bounded, depth-first view over root lists or one selected subtree.
 * The serialized budget counts entries, not the response wrapper. The first
 * entry is always returned, matching get_bugs' soft-budget behavior.
 */
export function getListTree(db: Db, args: { ledger_id: string; root_list_id?: string; max_chars?: number; include_data?: boolean }) {
  return readSnapshot(db, () => {
    const ledger = getLedger(db, args.ledger_id);
    const includeData = args.include_data !== false;
    const maxChars = args.max_chars ?? LIST_TREE_MAX_CHARS;
    if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
      throw new LedgerError("max_chars must be a positive safe integer.", {
        code: "INVALID_MAX_CHARS",
        field: "max_chars",
      });
    }

    const countsByList = args.root_list_id !== undefined ? new Map<string, ReturnType<typeof taskCounts>>() : taskCountsByLedger(db, ledger.id);
    let roots: Iterable<WorkListRow>;
    if (args.root_list_id !== undefined) {
      const root = getList(db, args.root_list_id, includeData);
      if (root.ledger_id !== ledger.id) {
        throw new LedgerError("root_list_id belongs to another ledger.", {
          code: "LIST_LEDGER_MISMATCH",
          field: "root_list_id",
        });
      }
      roots = [root];
    } else {
      roots = db.prepare(`SELECT ${includeData ? "*" : WORK_LIST_WITHOUT_DATA} FROM lists
        WHERE ledger_id=? AND parent_item_id IS NULL
        ORDER BY created_at,id LIMIT ?`).iterate(ledger.id, LIST_TREE_ENTRY_LIMIT + 1) as IterableIterator<WorkListRow>;
    }

    const entries: ListTreeEntry[] = [];
    const countsFor = (listId: string): ReturnType<typeof taskCounts> => {
      let counts = countsByList.get(listId);
      if (!counts) {
        counts = taskCounts(db, listId);
        countsByList.set(listId, counts);
      }
      return counts;
    };
    const seenLists = new Set<string>();
    let serializedChars = 0;
    let truncated = false;
    let truncatedReason: "max_chars" | "entry_limit" | null = null;
    let truncatedAt: ListTreePosition | null = null;

    const entryLimitReached = (position: ListTreePosition): boolean => {
      if (entries.length < LIST_TREE_ENTRY_LIMIT) return false;
      truncated = true;
      truncatedReason = "entry_limit";
      truncatedAt = position;
      return true;
    };

    const include = (entry: ListTreeEntry, position: ListTreePosition): boolean => {
      const size = JSON.stringify(entry).length;
      if (entries.length > 0 && serializedChars + size > maxChars) {
        truncated = true;
        truncatedReason = "max_chars";
        truncatedAt = position;
        return false;
      }
      entries.push(entry);
      serializedChars += size;
      return true;
    };

    const walk = (list: WorkListRow, depth: number): boolean => {
      if (seenLists.has(list.id)) {
        throw new LedgerError("List hierarchy contains a cycle.", { code: "LIST_CYCLE" });
      }
      seenLists.add(list.id);
      const counts = countsFor(list.id);
      let parentListId: string | null = null;
      if (list.parent_item_id !== null) {
        const parent = db.prepare("SELECT i.list_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?")
          .get(list.parent_item_id) as { list_id: string } | undefined;
        if (!parent) throw new LedgerError(`Item ${list.parent_item_id} not found.`, { code: "ITEM_NOT_FOUND", field: "item_id", retry: "after_refresh" });
        parentListId = parent.list_id;
      }
      const listPosition = { entry_kind: "list", subject_id: list.id, list_id: list.id, depth } satisfies ListTreePosition;
      if (entryLimitReached(listPosition)) return false;
      const listEntry: ListTreeEntry = {
        entry_kind: "list",
        depth,
        list: {
          ...listSnapshot(list, includeData),
          parent_list_id: parentListId,
          counts,
        },
      };
      if (!include(listEntry, listPosition)) return false;

      const queryLimit = Math.max(1, LIST_TREE_ENTRY_LIMIT - entries.length + 1);
      const items = db.prepare(`SELECT ${workItemColumns(includeData)}
        FROM list_items i WHERE i.list_id=? ORDER BY i.position,i.id LIMIT ?`)
        .iterate(list.id, queryLimit) as IterableIterator<WorkItemRow>;
      for (const item of items) {
        const itemDepth = depth + 1;
        const itemPosition = { entry_kind: "item", subject_id: item.id, list_id: item.list_id, depth: itemDepth } satisfies ListTreePosition;
        if (entryLimitReached(itemPosition)) return false;
        const itemEntry: ListTreeEntry = {
          entry_kind: "item",
          depth: itemDepth,
          item: {
            ...itemRecord(item, includeData),
            ...taskAttachmentCounts(db, list.ledger_id, item.id),
            done: item.kind === "task" ? item.status === "done" : null,
            child_counts: item.child_list_id !== null ? countsFor(item.child_list_id) : null,
          },
        };
        if (!include(itemEntry, itemPosition)) return false;
        if (item.child_list_id !== null && !walk(getList(db, item.child_list_id, includeData), depth + 2)) return false;
      }
      return true;
    };

    for (const root of roots) {
      if (!walk(root, 0)) break;
    }

    return {
      ledger_id: ledger.id,
      root_list_id: args.root_list_id ?? null,
      max_chars: maxChars,
      entry_limit: LIST_TREE_ENTRY_LIMIT,
      serialized_entry_chars: serializedChars,
      returned: entries.length,
      truncated,
      truncated_reason: truncatedReason,
      truncated_at: truncatedAt,
      entries,
    };
  });
}

export function listItems(db: Db, args: { list_id: string; status?: string; limit?:number; cursor?:string; include_data?:boolean; include_resolution?: boolean; max_bytes?: number }) {
  return readSnapshot(db,()=>{
  const compact = args.max_bytes !== undefined;
  const includeData = args.include_data ?? !compact, includeResolution = args.include_resolution ?? !compact;
  const list = getList(db,args.list_id,includeData); const status = args.status ?? "all";
  if (!["pending","done","all"].includes(status)) throw new LedgerError("status must be pending, done, or all.");
  const scope=JSON.stringify({list_id:list.id,status,...(compact && {compact:true}),...(status==="pending"?{unfinished:"non-done"}:{})});let afterPos:number|undefined,afterId:string|undefined;
  if(args.cursor!==undefined){const c=decodeWorkCursor(args.cursor,"list_items");
    if(c.scope!==scope){
      // Old pending cursors are safe only when the expanded filter includes no
      // legacy statuses that the old server omitted.
      const legacyScope=JSON.stringify({list_id:list.id,status});
      const legacySafe=!compact && status==="pending" && c.scope===legacyScope && !db.prepare(`SELECT 1 FROM list_items
        WHERE list_id=? AND kind='task' AND (status IS NULL OR status COLLATE BINARY NOT IN ('pending','done')) LIMIT 1`).get(list.id);
      if(!legacySafe)throw new LedgerError("The list_items cursor does not match this list and filter. Restart without a cursor.",
        {code:"CURSOR_MISMATCH",field:"cursor",retry:"after_refresh"});
    }
    try {
      const parsed: unknown = JSON.parse(c.after);
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "number" || !Number.isFinite(parsed[0])
        || typeof parsed[1] !== "string" || c.revision === undefined) throw new Error("invalid cursor");
      [afterPos,afterId]=parsed as [number,string];
    } catch {
      throw new LedgerError("Invalid list_items cursor. Restart without a cursor.",{code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh"});
    }
    if(c.revision!==list.revision)throw new LedgerError("The list_items cursor is stale. Restart without a cursor.",
      {code:"CURSOR_STALE",field:"cursor",retry:"after_refresh"});}
  const statusSql=status==="all"?"":status==="pending"?" AND i.kind='task' AND i.status IS NOT 'done'":" AND i.kind='task' AND i.status='done'";
  const baseParams:unknown[]=[list.id];
  if (afterId !== undefined) {
    const anchor = db.prepare(`SELECT i.position FROM list_items i WHERE i.id=? AND i.list_id=?${statusSql}`)
      .get(afterId, ...baseParams) as { position: number } | undefined;
    if (!anchor || anchor.position !== afterPos) {
      throw new LedgerError("Invalid list_items cursor position. Restart without a cursor.", {code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh"});
    }
  }
  const total=(db.prepare(`SELECT COUNT(*) AS c FROM list_items i WHERE i.list_id=?${statusSql}`).get(...baseParams) as {c:number}).c;
  const counts=taskCounts(db,list.id);
  // The cursor's number may be a rounded legacy INTEGER. Order using the exact
  // SQLite value belonging to its checked anchor, never that JS approximation.
  const pageParams=[...baseParams];let after="";if(afterId!==undefined){after=" AND (i.position,i.id)>((SELECT position FROM list_items WHERE id=?),?)";pageParams.push(afterId,afterId);}
  const limit=boundedReadLimit(args.limit,LIST_LIMIT_DEFAULT);pageParams.push(limit+1);
  const rows=db.prepare(`SELECT ${workItemColumns(includeData, includeResolution)} FROM list_items i WHERE i.list_id=?${statusSql}${after} ORDER BY i.position,i.id LIMIT ?`).all(...pageParams) as WorkItemRow[];
  const parent = listSnapshot(list, includeData);
  const items = rows.slice(0, limit).map(r => {
    const preview = compact ? itemTitle(r.content) : undefined;
    return { ...itemRecord(r, includeData, includeResolution),
      ...(preview?.title_truncated && { content: preview.title, content_truncated: true as const }),
      ...taskAttachmentCounts(db, list.ledger_id, r.id), done: r.kind === "task" ? r.status === "done" : null,
      child_counts: r.child_list_id !== null ? taskCounts(db, r.child_list_id) : null };
  });
  return workPage(rows, items, args.max_bytes,
    last => encodeWorkCursor({ version: 1, scope, revision: list.revision, after: stringifyJsonValue([last.position, last.id], "cursor")! }),
    (returned, next_cursor) => ({ list: parent, total, returned, next_cursor, counts, items: items.slice(0, returned),
      ...(compact && { max_bytes: args.max_bytes, budget_scope: "result_data" as const }) }));
  });
}

export function listWorkHistory(db: Db, args: {
  ledger_id: string; list_id?: string; item_id?: string; limit?: number; cursor?: string;
  after_event_id?: string; include_values?: boolean;
}) {
  return readSnapshot(db,()=>{
  getLedger(db,args.ledger_id);const scope=JSON.stringify({ledger_id:args.ledger_id,list_id:args.list_id??null,item_id:args.item_id??null});
  let after = args.after_event_id;
  if (args.cursor !== undefined) {
    if (after !== undefined) throw new LedgerError("Pass cursor or after_event_id, not both.", { code: "INVALID_FILTER", field: "after_event_id" });
    const c=decodeWorkCursor(args.cursor,"list_work_history");
    if(c.scope!==scope)throw new LedgerError("The history cursor does not match these filters.",
      {code:"CURSOR_MISMATCH",field:"cursor",retry:"after_refresh"});
    after = c.after;
  }
  const where:string[]=[];const params:unknown[]=[];
  if (after !== undefined) {
    if (typeof after !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(after) || BigInt(after) > 9223372036854775807n || BigInt(after) < -9223372036854775808n) {
      if (args.cursor !== undefined) throw new LedgerError("Invalid list_work_history cursor. Restart without a cursor.",
        {code:"INVALID_CURSOR",field:"cursor",retry:"after_refresh"});
      throw new LedgerError("Copy event_id as a signed 64-bit decimal string.", { code: "INVALID_FILTER", field: "after_event_id" });
    }
    where.push("id>?");
    params.push(BigInt(after));
  }
  if (args.item_id !== undefined) {
    const historical = db.prepare("SELECT 1 FROM work_events WHERE ledger_id=? AND subject_kind='item' AND subject_id=? LIMIT 1").get(args.ledger_id,args.item_id);
    const current = !historical && db.prepare("SELECT 1 FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=? AND l.ledger_id=?").get(args.item_id,args.ledger_id);
    if (!historical && !current) throw new LedgerError("The item has no current or historical membership in this ledger.",{code:"ITEM_NOT_FOUND",field:"item_id"});
  } else { where.push("ledger_id=?"); params.push(args.ledger_id); }
  const limit=boundedReadLimit(args.limit,LIST_LIMIT_DEFAULT);
  if (args.list_id !== undefined && args.item_id === undefined) {
    // Both indexes supply event IDs in order. UNION counts a self-link only once.
    const prefix = where.join(" AND ");
    where.splice(0, where.length, `id IN (SELECT id FROM work_events WHERE ${prefix} AND list_id=?
      UNION SELECT id FROM work_events WHERE ${prefix} AND related_list_id=? ORDER BY id LIMIT ?)`);
    params.push(args.list_id, ...params, args.list_id, limit+1);
  } else if (args.item_id !== undefined) {
    if (args.list_id !== undefined) { where.push("(list_id=? OR related_list_id=?)"); params.push(args.list_id,args.list_id); }
    where.push("subject_kind='item' AND subject_id=?"); params.push(args.item_id);
  }
  params.push(limit+1);
  const values = args.include_values === false ? "" : ",old_value_json,new_value_json";
  const rows=db.prepare(`SELECT id,ledger_id,list_id,related_list_id,subject_kind,subject_id,actor_id,event_type,created_at${values}
    FROM work_events WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`).safeIntegers(true).all(...params) as {id:bigint;ledger_id:string;list_id:string|null;related_list_id:string|null;subject_kind:string;subject_id:string;actor_id:string;event_type:string;old_value_json:string|null;new_value_json:string|null;created_at:string}[];
  if (!rows.length && args.list_id !== undefined && args.item_id === undefined) {
    // A poll can be quiet even after a list has moved or been removed.
    const historical = after !== undefined && db.prepare(`
      SELECT 1 FROM work_events WHERE ledger_id=? AND list_id=?
      UNION ALL SELECT 1 FROM work_events WHERE ledger_id=? AND related_list_id=? LIMIT 1`)
      .get(args.ledger_id, args.list_id, args.ledger_id, args.list_id);
    if (!historical) {
      const owner = getList(db, args.list_id, false).ledger_id;
      if (owner !== args.ledger_id) throw new LedgerError("No list history in this ledger. Retry with current_ledger_id as ledger_id and the same list_id, without a cursor or after_event_id.", {
        code: "LIST_LEDGER_MISMATCH", field: "ledger_id", retry: "after_refresh",
        extra: { current_ledger_id: owner, suggested_tools: ["list_work_history"] },
      });
    }
  }
  const hasNext=rows.length>limit;const page=rows.slice(0,limit);const last=page.at(-1);
  return{returned:page.length,next_cursor:hasNext&&last?encodeWorkCursor({version:1,scope,after:String(last.id)}):null,events:page.map(r=>{
    const identity={event_id:r.id.toString(),ledger_id:r.ledger_id,list_id:r.list_id,...(r.subject_kind==="item"?{item_id:r.subject_id}:{})};
    return {event_id:r.id.toString(),ledger_id:r.ledger_id,list_id:r.list_id,related_list_id:r.related_list_id,subject_kind:r.subject_kind,subject_id:r.subject_id,actor_id:r.actor_id,event_type:r.event_type,
      ...(args.include_values === false ? {} : { old_value:parseOptionalJson(r.old_value_json,"old_value",identity),
        new_value:parseOptionalJson(r.new_value_json,"new_value",identity) }),created_at:r.created_at};
  })};});
}

// ---------- find_similar_titles ----------

interface SimilarBugsArgs {
  ledger_id: string;
  min_title_similarity?: number;
  actionable_only?: boolean;
  top?: number;
}

// Location-independent dedup. find_overlapping_bugs only clusters bugs whose
// line ranges overlap, so two finders who anchor the same defect at different lines
// (a producer-side vs a consumer-side anchor) never compare. This returns ranked
// PAIRS of bugs whose titles meet the threshold, regardless of location. Pairs (not
// transitive clusters) so every reported score is the exact pairwise similarity, and
// top bounds the output even at a low threshold. Candidates for mark_duplicate, never
// a merge. O(n^2) comparisons. The output working set remains bounded by `top`.
export function findSimilarBugs(db: Db, args: SimilarBugsArgs) {
  const ledger = getLedger(db, args.ledger_id);
  const threshold = args.min_title_similarity === undefined ? 0.5 : args.min_title_similarity;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new LedgerError("min_title_similarity must be a finite number between 0 and 1.", {
      code: "INVALID_FILTER", field: "min_title_similarity",
    });
  }
  const top = boundedReadLimit(args.top, DUPLICATE_TOP_DEFAULT, "top");
  const actionableOnly = args.actionable_only !== false;

  const where = ["b.ledger_id = ?", "b.duplicate_of_uid IS NULL"];
  if (actionableOnly) where.push("b.resolution = 'open' AND b.verdict != 'refuted'");
  const rows = db.prepare(
    `SELECT b.seq, b.public_id, b.title, b.verdict, b.resolution, l.path, l.start_line, l.end_line, b.revision
     FROM bugs b LEFT JOIN bug_locations l ON l.ledger_id = b.ledger_id AND l.bug_seq = b.seq AND l.idx = 0
     WHERE ${where.join(" AND ")} ORDER BY b.seq`,
  ).all(ledger.id) as {
    seq: number; public_id: string | null; title: string; verdict: string; resolution: string; revision: number;
    path: string | null; start_line: number | null; end_line: number | null;
  }[];

  const tokens = rows.map((r) => titleTokens(r.title));
  // Strongest first; stable tiebreak so paging is deterministic.
  const byScore = (a: { i: number; j: number; score: number }, b: { i: number; j: number; score: number }) =>
    b.score - a.score || rows[a.i].seq - rows[b.i].seq || rows[a.j].seq - rows[b.j].seq;
  const pairs: { i: number; j: number; score: number }[] = [];
  let totalPairs = 0;
  let cutoff = -1;
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const s = jaccard(tokens[i], tokens[j], threshold);
      if (s < threshold) continue;
      totalPairs += 1;
      // Pairs arrive in seq tiebreak order. A later tie cannot displace the
      // last retained pair. Compare raw scores and round only for output.
      if (s <= cutoff) continue;
      pairs.push({ i, j, score: s });
      if (pairs.length >= top * 4) {
        pairs.sort(byScore);
        pairs.length = top;
        cutoff = pairs[top - 1].score;
      }
    }
  }
  pairs.sort(byScore);
  const page = pairs.slice(0, top);
  const entry = (r: typeof rows[number]) => {
    const bugId = r.public_id ?? formatBugId(r.seq);
    const identity = { ledger_id: ledger.id, bug_id: bugId, path: r.path, location_idx: 0 };
    return {
      bug_id: bugId,
      revision: storedBugRevision(r.revision, ledger.id, bugId),
      title: r.title,
      file: r.path,
      start_line: r.path === null ? null : storedLineCoordinate(r.start_line, "start_line", identity),
      end_line: r.path === null ? null : storedLineCoordinate(r.end_line, "end_line", identity),
      verdict: r.verdict,
      resolution: r.resolution,
    };
  };
  return {
    total_pairs: totalPairs,
    returned: page.length,
    pairs: page.map((p) => ({
      title_similarity: Math.round(p.score * 100) / 100,
      bugs: [entry(rows[p.i]), entry(rows[p.j])],
    })),
  };
}

export { ATTACHMENT_LIMIT_BYTES };

interface AttachmentOwnerArgs {
  ledger_id: string;
  bug_id?: string;
  item_id?: string;
}

export interface AttachmentMetadata {
  attachment_id: string;
  ledger_id: string;
  subject_kind: "ledger" | "bug" | "item";
  subject_id: string;
  name: string;
  char_length: number;
  byte_length: number;
  hash: string;
  created_at: string;
  created_by: string;
  metadata?: AttachmentMetadataInput;
}

type StoredAttachmentMetadata = Omit<AttachmentMetadata, "metadata"> & { metadata_json: unknown };
const ATTACHMENT_METADATA_COLUMNS = "id AS attachment_id, ledger_id, subject_kind, subject_id, name, char_length, byte_length, content_hash AS hash, created_at, created_by, metadata_json";

export function attachmentSubject(db: Db, args: AttachmentOwnerArgs, mode: "read" | "write"): { kind: AttachmentMetadata["subject_kind"]; id: string } {
  if (args.bug_id !== undefined && args.item_id !== undefined) {
    throw new LedgerError("Use at most one of bug_id and item_id.", { code: "ATTACHMENT_OWNER_CONFLICT", field: "item_id" });
  }
  if (args.bug_id !== undefined) return { kind: "bug", id: formatBugId(resolveBugSeq(db, args.ledger_id, args.bug_id)) };
  if (args.item_id !== undefined) {
    if (typeof args.item_id !== "string") {
      throw new LedgerError("item_id must be a string.", { code: "INVALID_ATTACHMENT_OWNER", field: "item_id" });
    }
    if (mode === "write") {
      const owner = getWorkItem(db, args.item_id, false);
      if (owner.ledger_id !== args.ledger_id) throw new LedgerError("This item belongs to another ledger. Check get_list_item before writing. Changing ledger_id starts a new request.", {
        code: "ATTACHMENT_OWNER_MISMATCH", field: "item_id", retry: "after_refresh",
        extra: { current_ledger_id: owner.ledger_id, current_list_id: owner.list_id, suggested_tools: ["get_list_item"] },
      });
    }
    return { kind: "item", id: args.item_id };
  }
  return { kind: "ledger", id: args.ledger_id };
}

function storageReadLimit(value: number | undefined): number {
  const limit = value === undefined ? LIST_LIMIT_DEFAULT : value;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    throw new LedgerError(`limit must be a safe integer between 1 and ${LIST_LIMIT_MAX}.`, { code: "INVALID_LIMIT", field: "limit" });
  }
  return limit;
}

export function appendTaskNote(db: Db, args: NoteInput & { ledger_id: string; item_id: string }) {
  if (typeof args.text !== "string" || !args.text.trim() || args.text.length > NOTE_CHARS) {
    throw new LedgerError(`Use nonblank note text up to ${NOTE_CHARS} characters.`, { code: "INVALID_TEXT", field: "text" });
  }
  requireRawText(args, ["text", "item_id"]);
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "append_task_note", actor_id: args.actor_id,
    request_id: args.request_id, payload: { item_id: args.item_id, text: args.text } });
  if (!request) throw new LedgerError("Supply a unique request_id for this note.", { code: "INVALID_TEXT", field: "request_id" });
  return executeWriteWithReceipt(db, request, () => {
    const task = getWorkItem(db, args.item_id, false);
    if (task.kind !== "task") throw new LedgerError("Use a task item_id, not a nested list.", { code: "ITEM_NOT_TASK", field: "item_id" });
    const saved = addAttachment(db, { ledger_id: args.ledger_id, item_id: task.id, actor_id: args.actor_id,
      name: "Task note", content: args.text, metadata: { role: "note" } });
    return { ledger_id: saved.ledger_id, item_id: task.id, note_id: saved.attachment_id, created_at: saved.created_at };
  });
}

export function addAttachment(db: Db, args: AttachmentOwnerArgs & {
  name: string; content: string; actor_id: string; metadata?: AttachmentMetadataInput; expected_context?: AttachmentContext; request_id?: string;
}): AttachmentMetadata {
  if (typeof args.name !== "string" || !args.name.trim() || args.name.length > MAX_FIELD_CHARS) {
    throw new LedgerError(`name must be non-empty and at most ${MAX_FIELD_CHARS} characters.`, { code: "INVALID_ATTACHMENT_NAME", field: "name" });
  }
  if (typeof args.actor_id !== "string" || !args.actor_id.trim() || args.actor_id.length > MAX_FIELD_CHARS) {
    throw new LedgerError(`actor_id must be non-empty and at most ${MAX_FIELD_CHARS} characters.`, { code: "INVALID_ACTOR", field: "actor_id" });
  }
  requireRawText(args, ["name", "actor_id"]);
  if (typeof args.content !== "string") {
    throw new LedgerError("content must be a string.", { code: "INVALID_ATTACHMENT_CONTENT", field: "content" });
  }
  if (/[\uD800-\uDFFF]/u.test(args.content)) {
    throw new LedgerError("content must not contain unpaired UTF-16 surrogates.", { code: "INVALID_ATTACHMENT_CONTENT", field: "content" });
  }
  const byteLength = Buffer.byteLength(args.content, "utf8");
  if (byteLength > ATTACHMENT_LIMIT_BYTES) {
    throw new LedgerError(`content must not exceed ${ATTACHMENT_LIMIT_BYTES} UTF-8 bytes.`, {
      code: "ATTACHMENT_TOO_LARGE", field: "content", extra: { byte_length: byteLength, limit_bytes: ATTACHMENT_LIMIT_BYTES },
    });
  }
  const producerMetadata = args.metadata === undefined ? undefined : normalizeAttachmentMetadata(args.metadata);
  const expectedContext = args.expected_context === undefined ? undefined : normalizeAttachmentContext(args.expected_context);
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "add_attachment", actor_id: args.actor_id,
    request_id: args.request_id, payload: { bug_id: args.bug_id, item_id: args.item_id, name: args.name, content: args.content,
      metadata: args.metadata, expected_context: args.expected_context } });
  const previous = lookupWriteReceipt<AttachmentMetadata>(db, request);
  if (previous !== undefined) return previous;
  const hash = createHash("sha256").update(args.content, "utf8").digest("hex");
  return executeWriteWithReceipt(db, request, () => immediateTx(db, () => {
    getLedger(db, args.ledger_id);
    const subject = attachmentSubject(db, args, "write");
    requireOpenLedger(db, args.ledger_id, {});
    if (subject.kind === "bug") getBugRow(db, args.ledger_id, parseBugId(subject.id));
    const destination: AttachmentContext = { ledger_id: args.ledger_id, kind: subject.kind,
      record_id: subject.kind === "bug" ? publicBugId(db, args.ledger_id, parseBugId(subject.id)) : subject.id };
    for (const [field, context] of [["expected_context", expectedContext], ["metadata.context", producerMetadata?.context]] as const) {
      if (context && (context.ledger_id !== destination.ledger_id || context.kind !== destination.kind || context.record_id !== destination.record_id)) {
        throw new LedgerError("The context you supplied names a different ledger, bug or item than the one this attachment would belong to. Compare expected_context with destination_context, then correct whichever is wrong.", {
          code: "ATTACHMENT_CONTEXT_MISMATCH", field, extra: { expected_context: context, destination_context: destination },
        });
      }
    }
    if (producerMetadata) requireAttachmentReferences(db, producerMetadata);
    const id = `A-${newLedgerId().slice(2)}`;
    const at = nowIso();
    db.prepare(`INSERT INTO attachments
      (id, ledger_id, subject_kind, subject_id, name, content, char_length, byte_length, content_hash, created_at, created_by, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, args.ledger_id, subject.kind, subject.id, args.name, args.content, args.content.length, byteLength, hash, at, args.actor_id,
        producerMetadata === undefined ? null : JSON.stringify(producerMetadata));
    return publicAttachmentMetadata(db, db.prepare(`SELECT ${ATTACHMENT_METADATA_COLUMNS} FROM attachments WHERE id=?`).get(id) as StoredAttachmentMetadata);
  }));
}

export function listAttachments(db: Db, args: AttachmentOwnerArgs & { limit?: number; cursor?: string }) {
  return readSnapshot(db, () => {
  getLedger(db, args.ledger_id);
  const subject = attachmentSubject(db, args, "read");
  const limit = storageReadLimit(args.limit);
  const scope = JSON.stringify({ ledger_id: args.ledger_id, subject_kind: subject.kind, subject_id: subject.id });
  let afterId: string | undefined;
  let previousFingerprint: string | undefined;
  if (args.cursor !== undefined) {
    const cursor = decodeWorkCursor(args.cursor, "list_attachments");
    if (cursor.scope !== scope) {
      throw new LedgerError("The attachment cursor does not match this owner.", { code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh" });
    }
    if (cursor.fingerprint === undefined) {
      throw new LedgerError("Invalid list_attachments cursor. Restart without a cursor.", {
        code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
      });
    }
    afterId = cursor.after;
    previousFingerprint = cursor.fingerprint;
  }
    const bugOwner = subject.kind === "bug" ? getBugRow(db, args.ledger_id, parseBugId(subject.id)) : undefined;
    const publicOwnerId = bugOwner ? bugOwner.public_id ?? formatBugId(bugOwner.seq) : subject.id;
    const ownerWhere = bugOwner
      ? "ledger_id=? AND subject_kind=? AND ledger_attachment_bug_seq(subject_id)=?"
      : "ledger_id=? AND subject_kind=? AND subject_id=?";
    const ownerParams = [args.ledger_id, subject.kind, bugOwner ? bugOwner.seq : subject.id];
    const { fingerprint, total } = metadataFingerprint(db.prepare(`SELECT ${ATTACHMENT_METADATA_COLUMNS} FROM attachments
      WHERE ${ownerWhere} ORDER BY id`).raw().iterate(...ownerParams) as IterableIterator<unknown[]>);
    if (previousFingerprint !== undefined && previousFingerprint !== fingerprint) {
      throw new LedgerError("The matching attachments changed. Restart without a cursor.", {
        code: "CURSOR_STALE", field: "cursor", retry: "after_refresh",
      });
    }
    if (afterId !== undefined && !db.prepare(`SELECT 1 FROM attachments WHERE id=? AND ${ownerWhere}`)
      .get(afterId, ...ownerParams)) {
      throw new LedgerError("Invalid list_attachments cursor position. Restart without a cursor.", {
        code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
      });
    }
    // Keep retained evidence readable even when the item no longer exists.
    // Only check ownership when the requested address has no evidence.
    if (total === 0) {
      if (subject.kind === "item") {
        const owner = db.prepare("SELECT i.list_id,l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?")
          .get(subject.id) as { list_id: string; ledger_id: string } | undefined;
        if (owner && owner.ledger_id !== args.ledger_id) {
          throw new LedgerError("This item belongs to another ledger. Retry list_attachments with current_ledger_id as ledger_id and the same item_id, without a cursor.", {
            code: "ITEM_MOVED", field: "ledger_id", retry: "after_refresh",
            extra: { current_ledger_id: owner.ledger_id, current_list_id: owner.list_id, suggested_tools: ["list_attachments", "get_list_item"] },
          });
        }
        if (!owner) {
          const last = lastItemEvent(db, subject.id);
          if (!last) throw new LedgerError("Unknown item_id. Check the ID with list_items or search_tasks.", {
            code: "ITEM_NOT_FOUND", field: "item_id", retry: "after_refresh",
            extra: { suggested_tools: ["list_items", "search_tasks"] },
          });
          if (last.event_type === "removed" && last.ledger_id !== args.ledger_id) {
            return { total, returned: 0, next_cursor: null, attachments: [], removed: true as const, last_ledger_id: last.ledger_id };
          }
        }
      }
      return { total, returned: 0, next_cursor: null, attachments: [] };
    }
    const rows = db.prepare(`SELECT ${ATTACHMENT_METADATA_COLUMNS} FROM attachments
      WHERE ${ownerWhere}${afterId === undefined ? "" : " AND id>?"}
      ORDER BY id LIMIT ?`).all(...ownerParams, ...(afterId === undefined ? [] : [afterId]), limit + 1) as StoredAttachmentMetadata[];
    const hasNext = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      total,
      returned: page.length,
      next_cursor: hasNext && last ? encodeWorkCursor({ version: 1, scope, after: last.attachment_id, fingerprint }) : null,
      attachments: page.map(row => publicAttachmentMetadata(db, row, publicOwnerId)),
    };
  });
}

function publicAttachmentMetadata(db: Db, stored: StoredAttachmentMetadata, publicOwnerId?: string): AttachmentMetadata {
  const { metadata_json, ...metadata } = stored;
  const producerMetadata = readAttachmentMetadata(metadata_json);
  return { ...metadata,
    ...(metadata.subject_kind === "bug" ? { subject_id: publicOwnerId ?? publicBugId(db, metadata.ledger_id, parseBugId(metadata.subject_id)) } : {}),
    ...(producerMetadata === undefined ? {} : { metadata: producerMetadata }) };
}

interface AttachmentReadCacheEntry {
  attachmentId: string;
  hash: string;
  dataVersion: number;
  totalChanges: bigint;
  content: string;
}

// Retain at most one body process-wide, conservatively charging two bytes per
// UTF-16 code unit. Weak ownership does not keep a database connection alive.
const ATTACHMENT_READ_CACHE_BYTES = 32 * 1024 * 1024;
const attachmentReadCache = new WeakMap<Db, AttachmentReadCacheEntry>();
let attachmentReadCacheOwner: WeakRef<Db> | undefined;

function clearAttachmentReadCache(): void {
  const owner = attachmentReadCacheOwner?.deref();
  if (owner) attachmentReadCache.delete(owner);
  attachmentReadCacheOwner = undefined;
}

export function verifiedAttachmentBody(db: Db, metadata: Pick<AttachmentMetadata, "attachment_id" | "hash" | "char_length" | "byte_length">,
  encoding = db.pragma("encoding", { simple: true }) as string): string {
  // Decode the bytes in the database's own encoding before trusting the
  // logical UTF-8 hash. SQLite's normal TEXT conversion can replace invalid
  // bytes with U+FFFD, concealing corruption of an original U+FFFD.
  const stored = db.prepare("SELECT typeof(content) AS content_type, CASE WHEN typeof(content)='text' THEN CAST(content AS BLOB) END AS content_bytes FROM attachments WHERE id=?")
    .get(metadata.attachment_id) as { content_type: string; content_bytes: unknown } | undefined;
  let body: string | undefined;
  let invalidEncoding = false;
  if (stored?.content_type === "text" && Buffer.isBuffer(stored.content_bytes)) {
    try {
      body = new TextDecoder(encoding.toLowerCase(), { fatal: true, ignoreBOM: true }).decode(stored.content_bytes);
    } catch {
      invalidEncoding = true;
    }
  }
  const computedHash = typeof body === "string" ? createHash("sha256").update(body, "utf8").digest("hex") : undefined;
  const computedCharLength = typeof body === "string" ? body.length : undefined;
  const computedByteLength = typeof body === "string" ? Buffer.byteLength(body, "utf8") : undefined;
  if (typeof body !== "string" || computedHash !== metadata.hash
    || computedCharLength !== metadata.char_length || computedByteLength !== metadata.byte_length) {
    throw new LedgerError("Stored attachment content does not match its recorded integrity metadata.", {
      code: "ATTACHMENT_INTEGRITY_ERROR", field: "attachment_id", retry: "manual_decision",
      extra: { attachment_id: metadata.attachment_id,
        recorded_hash: metadata.hash, recorded_char_length: metadata.char_length, recorded_byte_length: metadata.byte_length,
        ...(typeof body === "string"
          ? { computed_hash: computedHash, computed_char_length: computedCharLength, computed_byte_length: computedByteLength }
          : { content_type: stored?.content_type ?? "undefined", ...(invalidEncoding ? { invalid_encoding: encoding } : {}) }),
      },
    });
  }
  return body;
}

export function readAttachment(db: Db, args: { attachment_id: string; offset?: number; max_chars?: number; expected_hash?: string }) {
  const offset = args.offset === undefined ? 0 : args.offset;
  const maxChars = args.max_chars === undefined ? 4000 : args.max_chars;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new LedgerError("offset must be a non-negative safe integer.", { code: "INVALID_OFFSET", field: "offset" });
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 2 || maxChars > MAX_FIELD_CHARS) {
    throw new LedgerError(`max_chars must be a safe integer between 2 and ${MAX_FIELD_CHARS}.`, { code: "INVALID_MAX_CHARS", field: "max_chars" });
  }
  if (args.expected_hash !== undefined && (typeof args.expected_hash !== "string" || !/^[0-9a-f]{64}$/i.test(args.expected_hash))) {
    throw new LedgerError("expected_hash must be a SHA-256 hexadecimal digest.", { code: "INVALID_HASH", field: "expected_hash" });
  }
  // An existing transaction may read uncommitted content and later roll back.
  // Such reads must neither reuse nor populate the cross-call body cache.
  const cacheAllowed = !db.inTransaction;
  const read = () => {
    const metadata = db.prepare(`SELECT ${ATTACHMENT_METADATA_COLUMNS} FROM attachments WHERE id=?`)
      .get(args.attachment_id) as StoredAttachmentMetadata | undefined;
    if (!metadata) {
      throw new LedgerError("Attachment not found.", { code: "ATTACHMENT_NOT_FOUND", field: "attachment_id", retry: "after_refresh" });
    }
    if (args.expected_hash !== undefined && args.expected_hash.toLowerCase() !== metadata.hash) {
      throw new LedgerError("The attachment hash does not match. Restart the read from offset 0.", {
        code: "FIELD_CHANGED", field: "expected_hash", retry: "after_refresh", extra: { current_hash: metadata.hash },
      });
    }
    const dataVersion = cacheAllowed ? db.pragma("data_version", { simple: true }) as number : undefined;
    const totalChanges = cacheAllowed ? db.prepare("SELECT total_changes()").pluck().safeIntegers(true).get() as bigint : undefined;
    const cached = cacheAllowed ? attachmentReadCache.get(db) : undefined;
    let content: string;
    if (cached && cached.attachmentId === args.attachment_id && cached.hash === metadata.hash
      && cached.dataVersion === dataVersion && cached.totalChanges === totalChanges) {
      content = cached.content;
    } else {
      content = verifiedAttachmentBody(db, metadata);
      if (cacheAllowed) {
        clearAttachmentReadCache();
        if (content.length <= ATTACHMENT_READ_CACHE_BYTES / 2) {
          attachmentReadCache.set(db, {
            attachmentId: args.attachment_id, hash: metadata.hash,
            dataVersion: dataVersion!, totalChanges: totalChanges!, content,
          });
          attachmentReadCacheOwner = new WeakRef(db);
        }
      }
    }
    if (offset > content.length || splitsSurrogatePair(content, offset)) {
      throw new LedgerError("offset must be within the attachment and must not split a surrogate pair.", {
        code: "INVALID_OFFSET", field: "offset", extra: { length: content.length },
      });
    }
    let end = Math.min(content.length, offset + maxChars);
    if (splitsSurrogatePair(content, end)) end--;
    return { ...publicAttachmentMetadata(db, metadata), value: content.slice(offset, end), offset, next_offset: end < content.length ? end : null };
  };
  return cacheAllowed ? readSnapshot(db, read) : read();
}

export function setBugWorkFields(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  actor_id: string;
  assigned_to?: string | null;
  work_state?: string | null;
  blocking_reason?: string | null;
}) {
  requireWorkActor(args.actor_id);
  const fields = ["assigned_to", "work_state", "blocking_reason"] as const;
  const updates: { field: typeof fields[number]; value: string | null }[] = [];
  for (const field of fields) {
    const value = args[field];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== "string" || !value.trim() || value.length > MAX_FIELD_CHARS)) {
      throw new LedgerError(`${field} must be null or a non-empty string of at most ${MAX_FIELD_CHARS} characters.`, {
        code: "INVALID_WORK_FIELD", field,
      });
    }
    if (value !== null) assertWellFormedText(value, field);
    updates.push({ field, value: value === null ? null : value.trim() });
  }
  if (updates.length === 0) {
    throw new LedgerError("Provide at least one work field to update.", { code: "EMPTY_CHANGE_SET" });
  }
  return immediateTx(db, () => {
    requireOpenLedger(db, args.ledger_id, {});
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    const bug = getBugRow(db, args.ledger_id, seq);
    const changed: string[] = [];
    for (const { field, value } of updates) {
      if (bug[field] === value) continue;
      db.prepare(`UPDATE bugs SET ${field}=? WHERE ledger_id=? AND seq=?`).run(value, args.ledger_id, seq);
      logEdit(db, args.ledger_id, seq, args.actor_id, field, bug[field], value, {});
      changed.push(field);
    }
    return { changed };
  });
}

interface BugChangeCursor {
  version: 1;
  scope: string[] | null;
  after_id: string;
  after_triage_id?: string;
}

type BugChangePosition = { lifecycle: bigint; triage: bigint };

function changeFeedSelection(db: Db, ledgerIds: string[] | undefined): string[] | null {
  if (ledgerIds === undefined) return null;
  if (!Array.isArray(ledgerIds) || ledgerIds.length < 1 || ledgerIds.length > 500
    || ledgerIds.findIndex(id => typeof id !== "string" || !id.trim()) !== -1) {
    throw new LedgerError("ledger_ids must contain between 1 and 500 non-empty ledger IDs.", {
      code: "INVALID_LEDGER_SELECTION", field: "ledger_ids",
    });
  }
  const selected = [...new Set(ledgerIds)].sort();
  const found = new Set((db.prepare(`SELECT id FROM ledgers WHERE id IN (${selected.map(() => "?").join(",")})`)
    .all(...selected) as { id: string }[]).map(row => row.id));
  const missing = selected.filter(id => !found.has(id));
  if (missing.length > 0) {
    throw new LedgerError("One or more selected ledgers do not exist. Use find_ledgers to look up the intended ledgers and replace the missing IDs in ledger_ids.", {
      code: "LEDGER_NOT_FOUND", field: "ledger_ids", retry: "after_refresh", extra: { missing_ledger_ids: missing },
    });
  }
  return selected;
}

function changeFeedMaximum(db: Db, editRowid: string): BugChangePosition {
  const lifecycle = (db.prepare("SELECT id FROM bug_events ORDER BY id DESC LIMIT 1").safeIntegers(true)
    .get() as { id: bigint } | undefined)?.id ?? 0n;
  const triage = (db.prepare(`SELECT ${editRowid} FROM edit_log ORDER BY ${editRowid} DESC LIMIT 1`)
    .safeIntegers(true).pluck().get() as bigint | undefined) ?? 0n;
  return { lifecycle, triage };
}

function encodeBugChangeCursor(scope: string[] | null, position: BugChangePosition): string {
  return encodeBoundedCursor({ version: 1, scope, after_id: position.lifecycle.toString(),
    after_triage_id: position.triage.toString() } satisfies BugChangeCursor);
}

function bugChangePosition(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|-?[1-9]\d{0,18})$/.test(value)) throw new Error("Invalid event ID");
  const id = BigInt(value);
  if (id < -9223372036854775808n || id > 9223372036854775807n) throw new Error("Invalid event ID");
  return id;
}

function decodeBugChangeCursor(input: string, scope: string[] | null): { lifecycle: bigint; triage?: bigint } {
  let cursor: Partial<BugChangeCursor>;
  let position: { lifecycle: bigint; triage?: bigint };
  try {
    cursor = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<BugChangeCursor>;
    if (!cursor || typeof cursor !== "object" || cursor.version !== 1
      || !(cursor.scope === null || (Array.isArray(cursor.scope) && cursor.scope.findIndex(id => typeof id !== "string") === -1))) {
      throw new Error("invalid cursor");
    }
    position = { lifecycle: bugChangePosition(cursor.after_id), ...(cursor.after_triage_id === undefined ? {} : { triage: bugChangePosition(cursor.after_triage_id) }) };
  } catch {
    throw new LedgerError("Invalid list_bug_changes cursor.", { code: "INVALID_CURSOR", field: "cursor" });
  }
  if (JSON.stringify(cursor.scope) !== JSON.stringify(scope)) {
    throw new LedgerError("This cursor was made for a different ledger_ids selection. Use the same ledger_ids, or get a new cursor from summarize_ledgers.", {
      code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh",
    });
  }
  return position;
}

export function bugChangeCursor(db: Db, ledger_ids?: string[]): string {
  return readSnapshot(db, () => encodeBugChangeCursor(changeFeedSelection(db, ledger_ids), changeFeedMaximum(db, editLogRowid(db))));
}

function triageChangePage(db: Db, selected: string[] | null, after: bigint | undefined, maximum: bigint, limit: number, editRowid: string) {
  const placeholders = selected === null ? "" : selected.map(() => "?").join(",");
  // A move concerns both ledgers: it is reported to monitors of either one.
  const filter = selected === null ? "" : `WHERE historical_ledger_id IN (${placeholders}) OR from_ledger_id IN (${placeholders})`;
  // A move relocates the audit rows with their bug. The first subsequent move
  // records the ledger that owned the bug when this edit was made.
  const rows = db.prepare(`WITH edits AS (
      SELECT e.${editRowid} AS id, e.ledger_id, e.bug_seq, e.at, e.actor,
        CASE WHEN e.field='ledger_id' THEN 'moved'
          WHEN e.field='verdict' AND e.new_value='refuted' THEN 'refuted'
          WHEN e.field='verdict' THEN 'refutation_cleared'
          WHEN e.new_value IS NULL THEN 'duplicate_cleared'
          WHEN e.old_value IS NULL THEN 'duplicate_marked'
          ELSE 'duplicate_retargeted' END AS event_type,
        COALESCE((SELECT m.old_value FROM edit_log m
          WHERE m.ledger_id=e.ledger_id AND m.bug_seq=e.bug_seq AND m.${editRowid}>e.${editRowid} AND m.field='ledger_id'
          ORDER BY m.${editRowid} LIMIT 1), e.ledger_id) AS historical_ledger_id,
        CASE WHEN e.field='ledger_id' THEN e.old_value END AS from_ledger_id
      FROM edit_log e WHERE ${after === undefined ? "" : `e.${editRowid}>? AND `}e.${editRowid}<=? AND e.old_value IS NOT e.new_value
        AND (e.field IN ('duplicate_of','duplicate_of_uid','ledger_id')
          OR (e.field='verdict' AND (e.old_value='refuted' OR e.new_value='refuted')))
    ) SELECT edits.*, b.ledger_id AS current_ledger_id, b.seq AS current_seq, b.public_id
      FROM edits LEFT JOIN bugs b ON b.ledger_id=edits.ledger_id AND b.seq=edits.bug_seq
      ${filter} ORDER BY edits.id LIMIT ?`).safeIntegers(true)
    .all(...(after === undefined ? [] : [after]), maximum, ...(selected ?? []), ...(selected ?? []), limit + 1) as {
      id: bigint; historical_ledger_id: string; from_ledger_id: string | null; current_ledger_id: string | null; current_seq: bigint | null;
      public_id: string | null; at: string; actor: string;
      event_type: "duplicate_marked" | "duplicate_cleared" | "duplicate_retargeted" | "refuted" | "refutation_cleared" | "moved";
    }[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    nextAfter: hasMore ? page[page.length - 1].id : maximum,
    hasMore,
    changes: page.map(row => ({
      event_id: row.id.toString(), ledger_id: row.historical_ledger_id, from_ledger_id: row.from_ledger_id, current_ledger_id: row.current_ledger_id,
      current_bug_id: row.current_seq === null ? null : row.public_id ?? formatBugId(row.current_seq),
      event_type: row.event_type, at: row.at, actor_id: row.actor,
    })),
  };
}

export function listBugChanges(db: Db, args: { ledger_ids?: string[]; cursor?: string; limit?: number }) {
  const limit = storageReadLimit(args.limit);
  return readSnapshot(db, () => {
    const selected = changeFeedSelection(db, args.ledger_ids);
    const after: { lifecycle?: bigint; triage?: bigint } = args.cursor === undefined ? {} : decodeBugChangeCursor(args.cursor, selected);
    const editRowid = editLogRowid(db);
    const maximum = changeFeedMaximum(db, editRowid);
    if ((after.lifecycle !== undefined && after.lifecycle > maximum.lifecycle) || (after.triage !== undefined && after.triage > maximum.triage)) {
      throw new LedgerError("This cursor is newer than the database, which may have been restored or replaced. Get a new cursor from summarize_ledgers.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
    }
    const selectedSql = selected === null ? "" : ` AND ledger_id IN (${selected.map(() => "?").join(",")})`;
    const rows = db.prepare(`SELECT id, ledger_id, bug_seq, bug_uid, event_type, at, actor_id, old_resolution, new_resolution
      FROM bug_events WHERE ${after.lifecycle === undefined ? "" : "id>? AND "}id<=?${selectedSql} ORDER BY id LIMIT ?`).safeIntegers(true)
      .all(...(after.lifecycle === undefined ? [] : [after.lifecycle]), maximum.lifecycle, ...(selected ?? []), limit + 1) as {
        id: bigint; ledger_id: string; bug_seq: bigint; event_type: "filed" | "resolved" | "reopened";
        at: string; actor_id: string; old_resolution: string | null; new_resolution: string | null; bug_uid: string | null;
      }[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const nextAfter = hasMore ? page[page.length - 1].id : maximum.lifecycle;
    const triage = triageChangePage(db, selected, after.triage, maximum.triage, limit, editRowid);
    type CurrentBug = { ledger_id: string; seq: number; public_id: string | null };
    const currentByUid = new Map<string, CurrentBug | undefined>();
    let currentQuery: ReturnType<Db["prepare"]> | undefined;
    return {
      returned: page.length,
      triage_changes: triage.changes,
      next_cursor: encodeBugChangeCursor(selected, { lifecycle: nextAfter, triage: triage.nextAfter }),
      has_more: hasMore || triage.hasMore,
      changes: page.map(row => {
        if (row.bug_uid !== null && !currentByUid.has(row.bug_uid)) {
          currentQuery ??= db.prepare("SELECT ledger_id,seq,public_id FROM bugs WHERE uid=?");
          currentByUid.set(row.bug_uid, currentQuery.get(row.bug_uid) as CurrentBug | undefined);
        }
        const current = row.bug_uid === null ? undefined : currentByUid.get(row.bug_uid);
        return {
        event_id: row.id.toString(), ledger_id: row.ledger_id, bug_id: current?.public_id ?? formatBugId(row.bug_seq),
        current_ledger_id: current?.ledger_id ?? null,
        current_bug_id: current ? current.public_id ?? formatBugId(current.seq) : null,
        event_type: row.event_type, at: row.at, actor_id: row.actor_id,
        old_resolution: row.old_resolution, new_resolution: row.new_resolution,
      }; }),
    };
  });
}

export function queryTimestamp(value: string, field: string): string {
  const instant = timestampMillis(value);
  if (instant !== undefined) return new Date(instant).toISOString();
  throw new LedgerError(`${field} must be a valid ISO 8601 timestamp with an explicit timezone and at most millisecond precision.`, {
    code: "INVALID_TIMESTAMP", field,
  });
}

function absoluteQueryPath(input: string | undefined, field: "file" | "dir") {
  if (input === undefined) return {};
  try {
    const path = /^file:/i.test(input) ? fileURLToPath(input) : input;
    if (!isAbsolute(path)) throw new Error("not absolute");
    const resolved = resolve("/", field === "file" && path !== "/"
      ? resolveRememberedFile("/", path) : toProjectRelative("/", path, { allowProjectRoot: true }));
    return { resolved, exact: path.split(sep).includes("..") ? undefined : resolve(path) };
  } catch {
    throw new LedgerError(`${field} must be an absolute filesystem path or a valid file:// URL.`, { code: "INVALID_PATH", field });
  }
}

export function summarizeLedgers(db: Db, args: { ledger_ids?: string[]; since?: string }) {
  const since = args.since === undefined ? undefined : queryTimestamp(args.since, "since");
  return readSnapshot(db, () => {
    const selected = changeFeedSelection(db, args.ledger_ids);
    requireKnownResolutions(db, { ledger_ids: selected });
    // Pin the database snapshot before taking the report time, including when
    // all-ledger selection itself performs no read.
    const changeCursor = bugChangeCursor(db, selected ?? undefined);
    const asOf = nowIso();
    if (since !== undefined && Date.parse(since) > Date.parse(asOf)) {
      throw new LedgerError("since must not be later than the report timestamp.", { code: "INVALID_TIMESTAMP", field: "since" });
    }
    const selectionSql = selected === null ? "" : ` WHERE ledger_id IN (${selected.map(() => "?").join(",")})`;
    const counts = db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(resolution='open'),0) AS open,
      COALESCE(SUM(resolution='open' AND duplicate_of_uid IS NULL AND verdict!='refuted'),0) AS actionable_open,
      COALESCE(SUM(resolution!='open'),0) AS closed,
      COALESCE(SUM(resolution='fixed'),0) AS fixed,
      COALESCE(SUM(resolution='already_fixed'),0) AS already_fixed,
      COALESCE(SUM(resolution='wont_fix'),0) AS wont_fix
      FROM bugs${selectionSql}`).get(...(selected ?? [])) as {
        total: number; open: number; actionable_open: number; closed: number; fixed: number; already_fixed: number; wont_fix: number;
      };
    let interval: {
      since: string; until: string; filed: number; closure_events: number; reopening_events: number;
      event_membership: "ledger_at_event"; distinct_membership: "current_ledger";
      closure_events_by_resolution: { fixed: number; already_fixed: number; wont_fix: number };
      distinct_currently_closed: {
        total: number; fixed: number; already_fixed: number; wont_fix: number; counts_complete: boolean;
        missing_identity_events: number; missing_identity_events_scope: "all_ledgers_all_time";
        missing_current_identity: number; missing_closure_history: number;
      };
    } | null = null;
    if (since !== undefined) {
      const changes = db.prepare(`SELECT
        COALESCE(SUM(event_type='filed'),0) AS filed,
        COALESCE(SUM(event_type='resolved' AND old_resolution='open' AND new_resolution!='open'),0) AS closure_events,
        COALESCE(SUM(event_type='reopened' AND old_resolution!='open' AND new_resolution='open'),0) AS reopening_events,
        COALESCE(SUM(event_type='resolved' AND old_resolution='open' AND new_resolution='fixed'),0) AS fixed,
        COALESCE(SUM(event_type='resolved' AND old_resolution='open' AND new_resolution='already_fixed'),0) AS already_fixed,
        COALESCE(SUM(event_type='resolved' AND old_resolution='open' AND new_resolution='wont_fix'),0) AS wont_fix
        FROM bug_events WHERE ledger_timestamp_millis(at,'at',ledger_id,CAST(id AS TEXT)) BETWEEN ? AND ?${selected === null ? "" : ` AND ledger_id IN (${selected.map(() => "?").join(",")})`}`)
        .get(Date.parse(since), Date.parse(asOf), ...(selected ?? [])) as {
          filed: number; closure_events: number; reopening_events: number; fixed: number; already_fixed: number; wont_fix: number;
        };
      // Match search_bugs.resolved_since: the latest actual closure is ordered
      // by event id, follows the stable UID across moves, and ignores later
      // closed-to-closed administrative corrections. Materialize only selected
      // closed-row metadata so each indexed UID history lookup runs once.
      const distinct = db.prepare(`WITH closed AS MATERIALIZED (
        SELECT b.uid,b.resolution,b.ledger_id,COALESCE(b.public_id,'B-'||printf('%03d',b.seq)) AS bug_id,
          (SELECT e.at FROM bug_events e WHERE e.bug_uid=NULLIF(b.uid,'')
            AND e.event_type='resolved' AND e.old_resolution='open' AND e.new_resolution!='open'
            ORDER BY e.id DESC LIMIT 1) AS closure_at
        FROM bugs b WHERE b.resolution!='open'${selected === null ? "" : ` AND b.ledger_id IN (${selected.map(() => "?").join(",")})`}
      ), dated AS MATERIALIZED (
        SELECT uid,resolution,closure_at,
          ledger_timestamp_millis(closure_at,'resolved_at',ledger_id,bug_id) BETWEEN ? AND ? AS in_interval
        FROM closed
      ) SELECT COUNT(DISTINCT CASE WHEN in_interval THEN uid END) AS total,
        COUNT(DISTINCT CASE WHEN in_interval AND resolution='fixed' THEN uid END) AS fixed,
        COUNT(DISTINCT CASE WHEN in_interval AND resolution='already_fixed' THEN uid END) AS already_fixed,
        COUNT(DISTINCT CASE WHEN in_interval AND resolution='wont_fix' THEN uid END) AS wont_fix,
        COALESCE(SUM(uid IS NULL OR uid=''),0) AS missing_current_identity,
        COALESCE(SUM(uid IS NOT NULL AND uid!='' AND closure_at IS NULL),0) AS missing_closure_history
        FROM dated`).get(...(selected ?? []), Date.parse(since), Date.parse(asOf)) as {
          total: number; fixed: number; already_fixed: number; wont_fix: number;
          missing_current_identity: number; missing_closure_history: number;
        };
      // Unknown historical identities cannot safely be assigned to a current
      // ledger after moves. Report global uncertainty without guessing from
      // the old local bug number or reading unrelated event timestamps.
      const missingIdentity = (db.prepare(`SELECT COUNT(*) AS n FROM bug_events e
        WHERE e.event_type='resolved' AND e.old_resolution='open' AND e.new_resolution!='open'
          AND NOT EXISTS (SELECT 1 FROM bugs b WHERE b.uid=NULLIF(e.bug_uid,''))`).get() as { n: number }).n;
      const { fixed, already_fixed, wont_fix, ...eventCounts } = changes;
      // UTC can fall outside four-digit years even when the accepted local
      // timestamp does not. Keep a replayable spelling of that same instant.
      const reportedSince = /^[+-]/.test(since)
        ? args.since!.replace("t", "T").replace(/z$/i, "Z").replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
        : since;
      interval = {
        since: reportedSince, until: asOf, ...eventCounts,
        event_membership: "ledger_at_event", distinct_membership: "current_ledger",
        closure_events_by_resolution: { fixed, already_fixed, wont_fix },
        distinct_currently_closed: {
          ...distinct,
          counts_complete: missingIdentity === 0 && distinct.missing_current_identity === 0 && distinct.missing_closure_history === 0,
          missing_identity_events: missingIdentity, missing_identity_events_scope: "all_ledgers_all_time",
        },
      };
    }
    const ledgerCount = selected === null
      ? (db.prepare("SELECT COUNT(*) AS n FROM ledgers").get() as { n: number }).n
      : selected.length;
    return { as_of: asOf, ledger_count: ledgerCount, counts, interval, change_cursor: changeCursor };
  });
}

export const SEARCH_PROSE_FIELDS = ["code_path", "invariant", "failure", "evidence", "reproduction", "smallest_safe_fix",
  "false_positive_risk", "possible_duplicate_note", "verdict_rationale", "counter_evidence", "resolution_reason"] as const;
const SEARCH_TEXT_FIELDS = ["title", "blocking_reason", ...SEARCH_PROSE_FIELDS.filter(field => field !== "reproduction")] as const;

interface CrossLedgerBugRow {
  ledger_id: string; seq: number; public_id?: string | null; title: string; created_at: string; resolution: string; verdict: string; severity: string;
  tags: string; reporter_model: string | null; assigned_to: string | null; work_state: string | null;
  blocking_reason: string | null; repo_path: string;
}

export interface BugSearchArgs {
  ledger_ids?: string[];
  project_key?: string;
  bug_id?: string;
  commit_hash?: string;
  include_commit_history?: boolean;
  evidence_after_resolution?: boolean;
  query?: string;
  queries?: string[];
  status?: "open" | "closed" | "all";
  tags?: string[];
  file?: string;
  dir?: string;
  created_since?: string;
  resolved_since?: string;
  changed_since?: string;
  assigned_to?: string | null;
  work_state?: string;
  has_blocker?: boolean;
  limit?: number;
  cursor?: string;
  severity?: string;
  confidence?: string;
  category?: string;
  verdict?: string;
  actionable_only?: boolean;
  whole_word?: boolean;
  reporter_actor?: string;
  sort?: typeof SEARCH_SORTS[number];
}

export const SEARCH_SORTS = ["newest", "title_first"] as const;
export const MAX_SEARCH_QUERIES = 50;

export const BUG_CHANGES = ["filed", "verdict_set", "note_added", "attachment_added", "work_updated", "resolved", "reopened", "resolution_edited",
  "duplicate_updated", "location_updated", "reference_updated", "moved", "report_edited"] as const;
export type BugChange = { changes: typeof BUG_CHANGES[number][]; last_changed_at: string };
type CommitMatch = "current" | "previous" | "corrected";
type LaterEvidence = {
  closed_at: string; notes: number; attachments: number; latest_note_at: string | null; latest_attachment_at: string | null;
  tied_notes: number; tied_attachments: number;
};
export type BugSearchDetails = Partial<BugChange> & { commit_matches?: CommitMatch[]; post_resolution_evidence?: LaterEvidence };
const CHANGE_OF_FIELD: Record<string, typeof BUG_CHANGES[number]> = {
  verdict: "verdict_set", verdict_rationale: "verdict_set", counter_evidence: "verdict_set", verifier_actor: "verdict_set", verified_at: "verdict_set",
  assigned_to: "work_updated", work_state: "work_updated", blocking_reason: "work_updated",
  resolution: "resolution_edited", commit_hash: "resolution_edited", resolution_reason: "resolution_edited", resolver_actor: "resolution_edited", resolved_at: "resolution_edited",
  duplicate_of: "duplicate_updated", duplicate_of_uid: "duplicate_updated", locations_appended: "location_updated", primary_location: "location_updated",
  bug_reference: "reference_updated", ledger_id: "moved",
};

/** What happened to each bug at or after a time, keyed by its current ledger and number. */
function bugChangesSince(db: Db, since: string, selected: string[] | null, project: string | undefined): Map<string, BugChange> {
  const found = new Map<string, { kinds: Set<typeof BUG_CHANGES[number]>; latest: number; at: string }>();
  const scope = `b.uid IS NOT NULL
    ${selected ? `AND b.ledger_id IN (${selected.map(() => "?").join(",")})` : ""}
    ${project === undefined ? "" : "AND b.ledger_id IN (SELECT id FROM ledgers WHERE project_key COLLATE BINARY=?)"}`;
  // The bare predicate permits indexed seeks. CASE keeps strict parsing inside
  // the owner's scope regardless of the optimizer's join and predicate order.
  const millis = (column: string, alias: string) =>
    `ledger_timestamp_millis(${alias}.${column},'${column}',b.ledger_id,b.seq)`;
  const recent = (stamp: string, condition = "1") =>
    `${scope} AND ${condition} AND CASE WHEN ${scope} AND ${condition} THEN ${stamp} END>=?`;
  const owners = [...(selected ?? []), ...(project === undefined ? [] : [project])];
  const bounds = [...owners, ...owners, Date.parse(since)];
  type ChangeRow = { ledger_id: string; seq: number; at: string; millis: number };
  const add = (row: ChangeRow, kind: typeof BUG_CHANGES[number]) => {
    const key = `${row.ledger_id}/${row.seq}`;
    let entry = found.get(key);
    if (!entry) { entry = { kinds: new Set(), latest: -Infinity, at: row.at }; found.set(key, entry); }
    entry.kinds.add(kind);
    if (row.millis > entry.latest) { entry.latest = row.millis; entry.at = row.at; }
  };
  type Row = ChangeRow & { kind: string };
  // Events keep the ledger they happened in, so a moved bug is found by its stable identity.
  for (const row of db.prepare(`SELECT b.ledger_id,b.seq,e.at,e.event_type AS kind,${millis("at", "e")} AS millis
    FROM bug_events e JOIN bugs b ON b.uid=e.bug_uid WHERE ${recent(millis("at", "e"))}`).iterate(...bounds) as IterableIterator<Row>) {
    add(row, row.kind as typeof BUG_CHANGES[number]);
  }
  // A normal close writes metadata too. Corrections are forced edits, as are
  // the clears on reopen. Use audit order to distinguish those even at tied times.
  const corrected = new Set<string>(), reopened = new Set<string>();
  for (const row of db.prepare(`SELECT e.ledger_id,e.bug_seq AS seq,e.at,e.field AS kind,${millis("at", "e")} AS millis,
      (e.forced OR e.reason=?) AS edited, CASE WHEN e.field='resolution' THEN e.new_value END AS disposition
    FROM edit_log e JOIN bugs b ON b.ledger_id=e.ledger_id AND b.seq=e.bug_seq
    WHERE ${recent(millis("at", "e"), "e.field<>'created'")} ORDER BY e.${editLogRowid(db)}`)
    .iterate(RESOLUTION_SUPPLEMENT, ...bounds) as IterableIterator<Row & { edited: number | null; disposition: string | null }>) {
    const key = `${row.ledger_id}/${row.seq}`;
    if (row.kind === "resolution") {
      if (row.disposition === "open") reopened.add(key);
      else reopened.delete(key);
    } else if (row.edited && (row.kind === "commit_hash" || row.kind === "resolution_reason") && !reopened.has(key)) {
      corrected.add(key);
    }
    add(row, CHANGE_OF_FIELD[row.kind] ?? "report_edited");
  }
  for (const row of db.prepare(`SELECT n.ledger_id,n.bug_seq AS seq,n.created_at AS at,${millis("created_at", "n")} AS millis
    FROM bug_notes n JOIN bugs b ON b.ledger_id=n.ledger_id AND b.seq=n.bug_seq
    WHERE ${recent(millis("created_at", "n"))}`).iterate(...bounds) as IterableIterator<ChangeRow>) add(row, "note_added");
  // Attachments follow the bug's current ledger and sequence, including legacy ID spellings.
  for (const row of db.prepare(`SELECT b.ledger_id,b.seq,a.created_at AS at,${millis("created_at", "a")} AS millis
    FROM attachments a JOIN bugs b ON b.ledger_id=a.ledger_id AND b.seq=ledger_attachment_bug_seq(a.subject_id)
    WHERE ${recent(millis("created_at", "a"), "a.subject_kind='bug'")}`)
    .iterate(...bounds) as IterableIterator<ChangeRow>) add(row, "attachment_added");
  return new Map([...found].map(([key, { kinds, at }]) => {
    if (!corrected.has(key) && (kinds.has("resolved") || kinds.has("reopened"))) kinds.delete("resolution_edited");
    return [key, { changes: BUG_CHANGES.filter(kind => kinds.has(kind)), last_changed_at: at }];
  }));
}

// A correction between closed dispositions can change resolver.at without
// starting a new interval. Follow the bug UID back through any moves.
const LAST_CLOSURE = `(SELECT e.at FROM bug_events e WHERE e.bug_uid=b.uid
  AND e.event_type='resolved' AND e.old_resolution='open' AND e.new_resolution!='open' ORDER BY e.id DESC LIMIT 1)`;

function evidenceAfterResolution(db: Db, selected: string[] | null, project: string | undefined) {
  const found = new Map<string, LaterEvidence>();
  // Read timestamps only. Compare instants, including legacy time zone offsets.
  const rows = db.prepare(`WITH evidence AS (
      SELECT ledger_id,bug_seq AS seq,created_at,'note' AS kind FROM bug_notes
      UNION ALL
      SELECT ledger_id,ledger_attachment_bug_seq(subject_id),created_at,'attachment' FROM attachments WHERE subject_kind='bug'
    )
    SELECT b.ledger_id,b.seq,v.kind,${LAST_CLOSURE} AS closed_at,
      ledger_timestamp_millis(v.created_at,'created_at',b.ledger_id,b.seq) AS instant
    FROM evidence v JOIN bugs b ON b.ledger_id=v.ledger_id AND b.seq=v.seq
    WHERE b.resolution!='open'
      ${selected ? `AND b.ledger_id IN (${selected.map(() => "?").join(",")})` : ""}
      ${project === undefined ? "" : "AND b.ledger_id IN (SELECT id FROM ledgers WHERE project_key COLLATE BINARY=?)"}`)
    .iterate(...(selected ?? []), ...(project === undefined ? [] : [project])) as Iterable<{
      ledger_id: string; seq: number; kind: "note" | "attachment"; closed_at: string | null; instant: number;
    }>;
  for (const row of rows) {
    if (row.closed_at === null) continue;
    const closed = timestampMillis(row.closed_at);
    if (closed === undefined) throw new LedgerError("Invalid stored closure timestamp.", {
      code: "INVALID_STORED_TIMESTAMP", field: "resolved_at", extra: { ledger_id: row.ledger_id, seq: row.seq },
    });
    if (row.instant < closed) continue;
    const key = `${row.ledger_id}/${row.seq}`;
    const entry = found.get(key) ?? { closed_at: row.closed_at, notes: 0, attachments: 0, latest_note_at: null,
      latest_attachment_at: null, tied_notes: 0, tied_attachments: 0 };
    const note = row.kind === "note";
    if (row.instant === closed) entry[note ? "tied_notes" : "tied_attachments"]++;
    else {
      entry[note ? "notes" : "attachments"]++;
      const latest = note ? "latest_note_at" : "latest_attachment_at";
      if (row.instant > timestampSortKey(entry[latest])) entry[latest] = new Date(row.instant).toISOString();
    }
    found.set(key, entry);
  }
  return found;
}

export function normalizeBugSearch(args: BugSearchArgs, db?: Db) {
  const limit = storageReadLimit(args.limit);
  const status = args.status === undefined ? "all" : args.status;
  if (!["open", "closed", "all"].includes(status)) {
    throw new LedgerError("status must be open, closed, or all.", { code: "INVALID_FILTER", field: "status" });
  }
  if (args.query !== undefined && (typeof args.query !== "string" || !args.query.trim())) {
    throw new LedgerError("query must be non-empty when provided.", { code: "INVALID_FILTER", field: "query" });
  }
  if (args.whole_word !== undefined && typeof args.whole_word !== "boolean") {
    throw new LedgerError("whole_word must be a boolean.", { code: "INVALID_FILTER", field: "whole_word" });
  }
  if (args.queries !== undefined) {
    if (args.query !== undefined) {
      throw new LedgerError("Pass either query or queries, not both.", { code: "INVALID_FILTER", field: "queries" });
    }
    if (!Array.isArray(args.queries) || args.queries.length < 1 || args.queries.length > MAX_SEARCH_QUERIES
      || Array.from(args.queries).some(query => typeof query !== "string" || !query.trim())) {
      throw new LedgerError(`queries must contain 1 to ${MAX_SEARCH_QUERIES} non-empty search terms.`, { code: "INVALID_FILTER", field: "queries" });
    }
  }
  if (args.whole_word === true && args.query === undefined && args.queries === undefined) {
    throw new LedgerError("whole_word requires query or queries.", { code: "INVALID_FILTER", field: "whole_word" });
  }
  if (args.sort !== undefined && !SEARCH_SORTS.includes(args.sort)) {
    throw new LedgerError("sort must be newest or title_first. Omit it for the default order.", { code: "INVALID_FILTER", field: "sort" });
  }
  if (args.sort === "title_first" && args.query === undefined && args.queries === undefined) {
    throw new LedgerError("sort=title_first requires query or queries.", { code: "INVALID_FILTER", field: "sort" });
  }
  if (args.commit_hash !== undefined) {
    if (typeof args.commit_hash !== "string" || !args.commit_hash.trim() || args.commit_hash.length > MAX_FIELD_CHARS) {
      throw new LedgerError("Use the exact stored commit reference.", { code: "INVALID_FILTER", field: "commit_hash" });
    }
    assertWellFormedText(args.commit_hash, "commit_hash");
  }
  if (args.include_commit_history !== undefined && (typeof args.include_commit_history !== "boolean"
    || (args.include_commit_history && args.commit_hash === undefined))) {
    throw new LedgerError("Use include_commit_history=true with an exact commit_hash.", { code: "INVALID_FILTER", field: "include_commit_history" });
  }
  if (args.evidence_after_resolution !== undefined && (typeof args.evidence_after_resolution !== "boolean"
    || (args.evidence_after_resolution && (status === "open" || args.actionable_only)))) {
    throw new LedgerError("evidence_after_resolution=true requires currently closed bugs. Omit status=open and actionable_only=true.",
      { code: "INVALID_FILTER", field: "evidence_after_resolution" });
  }
  if (args.reporter_actor !== undefined && (typeof args.reporter_actor !== "string" || !args.reporter_actor.trim())) {
    throw new LedgerError("reporter_actor must be a non-empty actor label.", { code: "INVALID_FILTER", field: "reporter_actor" });
  }
  if (args.assigned_to !== undefined && args.assigned_to !== null
    && (typeof args.assigned_to !== "string" || !args.assigned_to.trim())) {
    throw new LedgerError("assigned_to must be null or a non-empty string.", { code: "INVALID_FILTER", field: "assigned_to" });
  }
  if (args.work_state !== undefined && (typeof args.work_state !== "string" || !args.work_state.trim())) {
    throw new LedgerError("work_state must be non-empty when provided.", { code: "INVALID_FILTER", field: "work_state" });
  }
  if (args.has_blocker !== undefined && typeof args.has_blocker !== "boolean") {
    throw new LedgerError("has_blocker must be a boolean.", { code: "INVALID_FILTER", field: "has_blocker" });
  }
  const query = args.query?.trim().toLowerCase();
  const queries = args.queries?.map(term => term.trim());
  const exactId = args.bug_id === undefined ? undefined : canonicalReference(args.bug_id);
  const tags = canonicalTags(args.tags ?? []);
  function scopedPath(input: string | undefined, field: "file" | "dir") {
    if (input === undefined || isAbsolute(input) || /^file:/i.test(input)) return input;
    if (!db || args.ledger_ids?.length !== 1 || !input.trim() || /^[a-z][a-z0-9+.-]*:/i.test(input)) {
      throw new LedgerError("Use one ledger_ids entry for a relative path, or pass an absolute path or file:// URL.", { code: "INVALID_PATH", field });
    }
    const root = getLedger(db, args.ledger_ids[0]).repo_path;
    // Check containment before resolving. Preserve the original spelling for
    // recorded paths that now point to a different in-repository symlink target.
    toProjectRelative(root, input, { allowProjectRoot: field === "dir" });
    return `${root}${sep}${input}`;
  }
  const { resolved: file, exact: fileExact } = absoluteQueryPath(scopedPath(args.file, "file"), "file");
  const { resolved: dir, exact: dirExact } = absoluteQueryPath(scopedPath(args.dir, "dir"), "dir");
  const createdSince = args.created_since === undefined ? undefined : queryTimestamp(args.created_since, "created_since");
  const resolvedSince = args.resolved_since === undefined ? undefined : queryTimestamp(args.resolved_since, "resolved_since");
  const changedSince = args.changed_since === undefined ? undefined : queryTimestamp(args.changed_since, "changed_since");
  const assignedTo = args.assigned_to;
  const workState = args.work_state?.trim();
  if (resolvedSince !== undefined && status === "open") {
    throw new LedgerError("resolved_since requires currently closed bugs and conflicts with status=open.", {
      code: "INVALID_FILTER", field: "resolved_since",
    });
  }

  const severity = args.severity === undefined ? undefined : parseEnum(args.severity, SEVERITIES, "severity");
  const verdict = args.verdict === undefined ? undefined : parseEnum(args.verdict, VERDICTS, "verdict");
  const confidence = args.confidence === undefined ? undefined : parseEnum(args.confidence, CONFIDENCES, "confidence");
  const category = args.category === undefined ? undefined : parseEnum(args.category, CATEGORIES, "category");
  if (args.actionable_only !== undefined && typeof args.actionable_only !== "boolean") {
    throw new LedgerError("actionable_only must be a boolean.", { code: "INVALID_FILTER", field: "actionable_only" });
  }
  return { args, changedSince, confidence, category, queries, limit, status, query, exactId, tags, file, fileExact, dir, dirExact, createdSince, resolvedSince, assignedTo, workState, severity, verdict };
}

export function bugSearchMatches(db: Db, normalized: ReturnType<typeof normalizeBugSearch>, compactKeys = false) {
  const { args, changedSince, confidence, category, queries, status, query, exactId, tags, file, fileExact, dir, dirExact, createdSince, resolvedSince, assignedTo, workState, severity, verdict } = normalized;
  if (file !== undefined || dir !== undefined) registerLocationPath(db);
  const selected = changeFeedSelection(db, args.ledger_ids);
  const project = args.project_key === undefined ? undefined : existingProjectKey(db, args.project_key);
  if (project !== undefined && !db.prepare("SELECT 1 FROM ledgers WHERE project_key COLLATE BINARY=? LIMIT 1").get(project)) {
    throw noLedgersForKey(project);
  }
  const scope = JSON.stringify({ ledger_ids: selected, query: query ?? null, status, tags, file: file ?? null, dir: dir ?? null,
    ...(fileExact !== undefined && fileExact !== file ? { file_exact: fileExact } : {}),
    ...(dirExact !== undefined && dirExact !== dir ? { dir_exact: dirExact } : {}),
    created_since: createdSince ?? null, resolved_since: resolvedSince ?? null,
    ...(assignedTo === undefined ? {} : { assigned_to: assignedTo }), work_state: workState ?? null, has_blocker: args.has_blocker ?? null,
    ...(severity === undefined ? {} : { severity }), ...(verdict === undefined ? {} : { verdict }),
    ...(changedSince === undefined ? {} : { changed_since: changedSince }),
    ...(project === undefined ? {} : { project_key: project }), ...(queries === undefined ? {} : { queries }),
    ...(confidence === undefined ? {} : { confidence }), ...(category === undefined ? {} : { category }),
    ...(args.actionable_only === undefined ? {} : { actionable_only: args.actionable_only }),
    ...(args.whole_word === true ? { whole_word: true } : {}),
    ...(args.reporter_actor === undefined ? {} : { reporter_actor: args.reporter_actor }),
    ...(args.commit_hash === undefined ? {} : { commit_hash: args.commit_hash }),
    ...(args.include_commit_history && { include_commit_history: true }),
    ...(args.evidence_after_resolution && { evidence_after_resolution: true }),
    ...(args.sort === undefined ? {} : { sort: args.sort }),
    ...(exactId === undefined ? {} : { bug_id: exactId.id }) });
  // A single query and a list share one path: a bug matches when any term occurs.
  const terms = queries ?? (query === undefined ? undefined : [query]);
  if (args.actionable_only === true) requireKnownResolutions(db, { ledger_ids: selected, project_key: project });
  const changes = changedSince === undefined ? undefined : bugChangesSince(db, changedSince, selected, project);
  const evidence = args.evidence_after_resolution ? evidenceAfterResolution(db, selected, project) : undefined;
  // Reopening forcibly clears a reference too. The preceding resolution edit
  // distinguishes that from a correction even if timestamps are identical.
  const order = args.include_commit_history ? editLogRowid(db) : undefined;
  const history = order ? db.prepare(`SELECT e.forced, e.new_value IS NULL AS cleared,
    (SELECT r.new_value FROM edit_log r WHERE r.ledger_id=e.ledger_id AND r.bug_seq=e.bug_seq
      AND r.field='resolution' AND r.${order}<e.${order} ORDER BY r.${order} DESC LIMIT 1) AS disposition
    FROM edit_log e WHERE e.ledger_id=? AND e.bug_seq=? AND e.field='commit_hash' AND e.old_value COLLATE BINARY=?`) : undefined;
  const matchTerms = terms === undefined ? undefined : multiTextMatcher(terms, args.whole_word === true);
  const queryTotals = queries?.map(term => ({ query: term, total: 0 }));
  let titleMatches = 0;
  function* matchingRows(after?: readonly [string, number]) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (selected !== null) { where.push(`b.ledger_id IN (${selected.map(() => "?").join(",")})`); params.push(...selected); }
    if (exactId !== undefined) {
      where.push(exactId.seq === undefined ? "b.public_id=?" : "b.seq=? AND b.public_id IS NULL");
      params.push(exactId.seq ?? exactId.id);
    }
    if (project !== undefined) { where.push("l.project_key COLLATE BINARY=?"); params.push(project); }
    if (severity !== undefined) { where.push("b.severity=?"); params.push(severity); }
    if (confidence !== undefined) { where.push("b.confidence=?"); params.push(confidence); }
    if (verdict !== undefined) { where.push("b.verdict=?"); params.push(verdict); }
    if (args.reporter_actor !== undefined) { where.push("b.reporter_actor COLLATE BINARY=?"); params.push(args.reporter_actor); }
    if (args.commit_hash !== undefined) {
      if (history) {
        where.push(`(b.commit_hash COLLATE BINARY=? OR EXISTS (SELECT 1 FROM edit_log h
          WHERE h.ledger_id=b.ledger_id AND h.bug_seq=b.seq AND h.field='commit_hash'
          AND (h.old_value COLLATE BINARY=? OR h.new_value COLLATE BINARY=?)))`);
        params.push(args.commit_hash, args.commit_hash, args.commit_hash);
      } else { where.push("b.commit_hash COLLATE BINARY=?"); params.push(args.commit_hash); }
    }
    if (args.actionable_only === true) where.push("b.resolution='open' AND b.verdict!='refuted' AND b.duplicate_of_uid IS NULL");
    if (status === "open") where.push("b.resolution='open'");
    if (status === "closed" || resolvedSince !== undefined || evidence) where.push("b.resolution!='open'");
    if (createdSince !== undefined) {
      where.push("ledger_timestamp_millis(b.created_at,'created_at',b.ledger_id,COALESCE(b.public_id,'B-'||printf('%03d',b.seq)))>=?");
      params.push(Date.parse(createdSince));
    }
    if (resolvedSince !== undefined) {
      where.push(`ledger_timestamp_millis(${LAST_CLOSURE},
        'resolved_at',b.ledger_id,COALESCE(b.public_id,'B-'||printf('%03d',b.seq)))>=?`);
      params.push(Date.parse(resolvedSince));
    }
    if (assignedTo === null) where.push("b.assigned_to IS NULL");
    else if (assignedTo !== undefined) {
      const trimmed = assignedTo.trim();
      where.push(trimmed === assignedTo ? "b.assigned_to=?" : "(b.assigned_to=? OR b.assigned_to=?)");
      params.push(assignedTo); if (trimmed !== assignedTo) params.push(trimmed);
    }
    if (workState !== undefined) { where.push("b.work_state=?"); params.push(workState); }
    if (args.has_blocker !== undefined) where.push(args.has_blocker ? "b.blocking_reason IS NOT NULL" : "b.blocking_reason IS NULL");
    for (const [path, exact, directory] of [[file, fileExact, false], [dir, dirExact, true]] as const) {
      if (path === undefined) continue;
      // Append a separator to match an exact path or its descendants with
      // one location resolution. "src/" must never match "src-old/".
      const matches = (column: string, target: string) => directory ? `instr(${column} || '/',${target})=1` : `${column}=${target}`;
      const value = (p: string) => directory && p !== "/" ? p + "/" : p;
      let target = "?";
      if (exact !== undefined && exact !== path) {
        // A ledger with the literal path keeps its historical identity. Build
        // that set once, independent of the outer bug and its other filters.
        const owners: string[] = [];
        if (selected !== null) { owners.push(`owner.id IN (${selected.map(() => "?").join(",")})`); params.push(...selected); }
        if (project !== undefined) { owners.push("owner.project_key COLLATE BINARY=?"); params.push(project); }
        owners.push(`EXISTS (SELECT 1 FROM bug_locations original WHERE original.ledger_id=owner.id
          AND ${matches("ledger_absolute_location(owner.repo_path,original.path)", "?")})`);
        target = `CASE WHEN b.ledger_id IN (SELECT owner.id FROM ledgers owner WHERE ${owners.join(" AND ")}) THEN ? ELSE ? END`;
        params.push(value(exact), value(exact));
      }
      where.push(`EXISTS (SELECT 1 FROM bug_locations loc WHERE loc.ledger_id=b.ledger_id AND loc.bug_seq=b.seq
        AND ${matches(ABSOLUTE_LOCATION_SQL, target)})`);
      params.push(value(path));
    }
    if (tags.length > 0) {
      for (const row of db.prepare(`SELECT b.ledger_id,b.seq,b.public_id,b.tags FROM bugs b JOIN ledgers l ON l.id=b.ledger_id${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)
        .iterate(...params) as IterableIterator<{ ledger_id: string; seq: number; public_id: string | null; tags: string }>) {
        validateFilterArray(row.tags, "tags", { ledger_id: row.ledger_id, bug_id: row.public_id ?? formatBugId(row.seq) });
      }
      where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) AS requested_tag
        WHERE NOT EXISTS (SELECT 1 FROM json_each(b.tags) AS stored_tag
          WHERE stored_tag.type='text' AND ledger_normalize_tag(stored_tag.value)=requested_tag.value))`);
      params.push(JSON.stringify(tags));
    }
    if (category !== undefined) {
      for (const row of db.prepare(`SELECT b.ledger_id,b.seq,b.public_id,b.categories FROM bugs b JOIN ledgers l ON l.id=b.ledger_id${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)
        .iterate(...params) as IterableIterator<{ ledger_id: string; seq: number; public_id: string | null; categories: string }>) {
        validateFilterArray(row.categories, "categories", { ledger_id: row.ledger_id, bug_id: row.public_id ?? formatBugId(row.seq) });
      }
      where.push("EXISTS (SELECT 1 FROM json_each(b.categories) WHERE type='text' AND ledger_normalize_tag(value)=?)");
      params.push(category);
    }
    const columns = compactKeys ? "b.ledger_id, b.seq" + (args.sort === undefined ? "" : ", b.created_at") + (terms === undefined ? "" : ", b.title, b.blocking_reason") : "b.ledger_id, b.seq, b.title, b.created_at, b.resolution, b.verdict, b.severity, b.tags, b.reporter_model, b.assigned_to, b.work_state, b.blocking_reason, l.repo_path";
    const continuation = after ? ", (b.ledger_id>? OR (b.ledger_id=? AND b.seq>?)) AS is_after_cursor" : "";
    const prose = terms === undefined ? "" : `, ${SEARCH_PROSE_FIELDS.map(field => `b.${field}`).join(", ")},
      EXISTS (SELECT 1 FROM bug_notes n WHERE n.ledger_id=b.ledger_id AND n.bug_seq=b.seq) AS has_notes`;
    const candidates = db.prepare(`SELECT ${columns}${history ? ", b.commit_hash" : ""}${continuation}${prose}
      FROM bugs b JOIN ledgers l ON l.id=b.ledger_id${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`}
      ORDER BY b.ledger_id, b.seq`);
    const notes = terms === undefined ? null : db.prepare("SELECT note_id,text FROM bug_notes WHERE ledger_id=? AND bug_seq=? ORDER BY created_at,rowid");
    for (const row of candidates.iterate(...(after ? [after[0], after[0], after[1]] : []), ...params) as IterableIterator<CrossLedgerBugRow & { is_after_cursor?: number; has_notes?: number; matched_queries?: string[]; title_match?: boolean; commit_hash?: string | null; details?: BugSearchDetails } & Partial<Record<typeof SEARCH_PROSE_FIELDS[number], string | null>>>) {
      const key = `${row.ledger_id}/${row.seq}`;
      const change = changes?.get(key);
      if (changes !== undefined && change === undefined) continue;
      const later = evidence?.get(key);
      if (evidence && !later) continue;
      if (change || later) row.details = { ...change, ...(later && { post_resolution_evidence: later }) };
      if (history) {
        const matches = new Set<CommitMatch>();
        if (row.commit_hash === args.commit_hash) matches.add("current");
        for (const edit of history.iterate(row.ledger_id, row.seq, args.commit_hash) as Iterable<{ forced: number; cleared: number; disposition: string | null }>) {
          matches.add(edit.forced && !(edit.cleared && edit.disposition === "open") ? "corrected" : "previous");
        }
        if (!matches.size) matches.add("previous");
        row.details = { ...row.details, commit_matches: [...matches] };
      }
      if (matchTerms !== undefined) {
        const match = matchTerms();
        // One query needs any match; several need every text until all are found.
        const search = (): void => {
          for (const field of SEARCH_TEXT_FIELDS) {
            const value = row[field];
            const complete = typeof value === "string" && match.add(value);
            if (field === "title") row.title_match = match.found.includes(true);
            if (complete) return;
          }
          if (typeof row.reproduction === "string") {
            // A JSON reviver can overflow on deeply nested stored values and
            // accidentally search the raw keys and escapes instead.
            const pending: unknown[] = [];
            try { pending.push(JSON.parse(row.reproduction)); }
            catch { pending.push(row.reproduction); }
            while (pending.length) {
              const value = pending.pop();
              if (typeof value === "string" && match.add(value)) return;
              if (value && typeof value === "object") {
                for (const child of Object.values(value)) pending.push(child);
              }
            }
          }
          if (!row.has_notes) return;
          for (const note of notes!.iterate(row.ledger_id, row.seq) as IterableIterator<{ note_id: string; text: unknown }>) {
            if (typeof note.text !== "string") throw new LedgerError("Stored note text is not a string.", {
              code: "INVALID_STORED_FIELD", field: "text", retry: "manual_decision",
              extra: { ledger_id: row.ledger_id, bug_id: publicBugId(db, row.ledger_id, row.seq), note_id: note.note_id },
            });
            if (match.add(note.text)) return;
          }
        };
        search();
        if (!match.found.includes(true)) continue;
        if (row.title_match) titleMatches++;
        if (queries !== undefined && queryTotals !== undefined) {
          row.matched_queries = queries.filter((_term, index) => match.found[index]);
          match.found.forEach((found, index) => { if (found) queryTotals[index].total++; });
        }
      }
      yield row;
    }
  }
  // Sorting has to see every match first. Keep a small key for each, never its report text.
  function* sorted(after?: readonly [string, number]) {
    const keys = Array.from(matchingRows(), ({ ledger_id, seq, created_at, title_match, matched_queries, details }) =>
      ({ ledger_id, seq, title_match, matched_queries, details, instant: timestampSortKey(created_at) }));
    keys.sort((a, b) => (args.sort === "title_first" ? Number(b.title_match) - Number(a.title_match) : 0)
      || b.instant - a.instant || (a.ledger_id < b.ledger_id ? -1 : a.ledger_id > b.ledger_id ? 1 : b.seq - a.seq));
    let passed = false;
    for (const key of keys) {
      yield { ...key, is_after_cursor: Number(passed) };
      passed ||= key.ledger_id === after?.[0] && key.seq === after[1];
    }
  }
  // Both totals are complete once rows() has been read to its end.
  const textTotals = () => ({ ...(terms === undefined ? {} : { title_matches: titleMatches }), ...(queryTotals === undefined ? {} : { query_totals: queryTotals }) });
  return { scope, rows: args.sort === undefined ? matchingRows : sorted, textTotals };
}

export function searchBugs(db: Db, args: BugSearchArgs) {
  const normalized = normalizeBugSearch(args, db);
  const { limit } = normalized;
  return readSnapshot(db, () => {
    const { scope, rows, textTotals } = bugSearchMatches(db, normalized, true);
    let after: [string, number] | undefined;
    let previousFingerprint: string | undefined;
    if (args.cursor !== undefined) {
      const cursor = decodeWorkCursor(args.cursor, "search_bugs");
      if (cursor.scope !== scope) {
        throw new LedgerError("The search cursor does not match these filters. Repeat every original argument with it, or restart without a cursor.", { code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh" });
      }
      if (cursor.fingerprint === undefined) {
        throw new LedgerError("This cursor was made by an older server version. Restart search_bugs without a cursor.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
      }
      previousFingerprint = cursor.fingerprint;
      try {
        const parsed: unknown = JSON.parse(cursor.after);
        if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || !parsed[0]
          || !Number.isSafeInteger(parsed[1]) || parsed[1] < 1) throw new Error("invalid cursor");
        after = parsed as [string, number];
      } catch {
        throw new LedgerError("Invalid search_bugs cursor.", { code: "INVALID_CURSOR", field: "cursor" });
      }
    }
    const page: (Pick<CrossLedgerBugRow, "ledger_id" | "seq"> & { matched_queries?: string[]; details?: BugSearchDetails })[] = [];
    const membershipHash = createHash("sha256");
    let total = 0;
    for (const row of rows(after)) {
      total++;
      membershipHash.update(JSON.stringify([row.ledger_id, row.seq])).update("\n");
      if (after && !row.is_after_cursor) continue;
      if (page.length <= limit) {
        page.push({ ledger_id: row.ledger_id, seq: row.seq, details: row.details, ...(row.matched_queries ? { matched_queries: row.matched_queries } : {}) });
      }
    }
    const fingerprint = membershipHash.digest("hex");
    if (previousFingerprint !== undefined && previousFingerprint !== fingerprint) {
      throw new LedgerError("The matching bugs changed. Restart without a cursor.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" });
    }
    const hasNext = page.length > limit;
    const returned = page.slice(0, limit);
    const last = returned.at(-1);
    const locations = db.prepare("SELECT idx,path,start_line,end_line FROM bug_locations WHERE ledger_id=? AND bug_seq=? ORDER BY idx");
    // Hydrate only returned metadata after membership validation, within the
    // same snapshot. Unreturned prose and metadata need not reach JavaScript.
    type SearchSummaryRow = CrossLedgerBugRow & Pick<BugRow, "revision" | "duplicate_of_uid" | "reporter_actor" | "verifier_actor">;
    const byLedger = new Map<string, Map<number, SearchSummaryRow | undefined>>();
    for (const row of returned) {
      let rows = byLedger.get(row.ledger_id);
      if (!rows) { rows = new Map(); byLedger.set(row.ledger_id, rows); }
      rows.set(row.seq, undefined);
    }
    for (const [ledgerId, rows] of byLedger) {
      for (const record of db.prepare(`SELECT b.ledger_id,b.seq,b.public_id,b.title,b.created_at,b.resolution,b.verdict,b.severity,b.tags,b.revision,
          b.reporter_model,b.reporter_actor,b.verifier_actor,b.duplicate_of_uid,b.assigned_to,b.work_state,b.blocking_reason,l.repo_path
        FROM bugs b JOIN ledgers l ON l.id=b.ledger_id
        WHERE b.ledger_id=? AND b.seq IN (${[...rows.keys()].map(() => "?").join(",")})`)
        .iterate(ledgerId, ...rows.keys()) as Iterable<SearchSummaryRow>) {
        rows.set(record.seq, record);
      }
    }
    let resolveCanonical: CanonicalResolver | undefined;
    return {
      total,
      ...textTotals(),
      returned: returned.length,
      next_cursor: hasNext && last ? encodeWorkCursor({ version: 1, scope, after: JSON.stringify([last.ledger_id, last.seq]), fingerprint }) : null,
      bugs: returned.map(key => {
        const row = byLedger.get(key.ledger_id)!.get(key.seq)!;
        const bugId = row.public_id ?? formatBugId(row.seq);
        return {
          ledger_id: row.ledger_id, bug_id: bugId, revision: storedBugRevision(row.revision, row.ledger_id, bugId),
          title: row.title, created_at: row.created_at,
          ...(key.matched_queries ? { matched_queries: key.matched_queries } : {}), ...key.details,
          resolution: row.resolution, verdict: row.verdict, severity: row.severity,
          actionable: isActionableBug(row), self_verified: row.verifier_actor !== null && row.verifier_actor === row.reporter_actor,
          ...(row.duplicate_of_uid == null ? {} : { canonical_bug_ref: (resolveCanonical ??= makeCanonicalResolver(db))(row.duplicate_of_uid).ref }),
          tags: parseJsonArray(row.tags, "tags", { ledger_id: row.ledger_id, bug_id: bugId }),
          reporter_model: row.reporter_model, assigned_to: row.assigned_to, work_state: row.work_state, blocking_reason: row.blocking_reason,
          locations: (locations.all(row.ledger_id, row.seq) as { idx: number; path: string; start_line: number; end_line: number }[])
            .map(location => {
              const identity = { ledger_id: row.ledger_id, bug_id: bugId, path: location.path, location_idx: location.idx };
              return { path: location.path, absolute_path: resolve(row.repo_path, location.path),
                start_line: storedLineCoordinate(location.start_line, "start_line", identity),
                end_line: storedLineCoordinate(location.end_line, "end_line", identity), primary: location.idx === 0 };
            }),
        };
      }),
    };
  });
}

interface CrossDuplicateBug {
  ledger_id: string;
  seq: number;
  public_id: string | null;
  revision: number;
  duplicate_of_uid: string | null;
  title: string;
  resolution: string;
  repo_path: string;
}

export function findCrossLedgerDuplicates(db: Db, args: {
  ledger_ids?: string[];
  mode?: "location" | "title";
  include_resolved?: boolean;
  min_similarity?: number;
  limit?: number;
  cursor?: string;
}) {
  const mode = args.mode === undefined ? "location" : args.mode;
  const limit = storageReadLimit(args.limit);
  const threshold = args.min_similarity === undefined ? 0.6 : args.min_similarity;
  if (mode !== "location" && mode !== "title") {
    throw new LedgerError("mode must be location or title.", { code: "INVALID_FILTER", field: "mode" });
  }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new LedgerError("min_similarity must be between 0 and 1.", { code: "INVALID_FILTER", field: "min_similarity" });
  }
  if (args.include_resolved !== undefined && typeof args.include_resolved !== "boolean") {
    throw new LedgerError("include_resolved must be a boolean.", { code: "INVALID_FILTER", field: "include_resolved" });
  }
  return readSnapshot(db, () => {
    let resolveCanonical: CanonicalResolver | undefined;
    const publicBug = (bug: Omit<CrossDuplicateBug, "repo_path">) => {
      const bugId = bug.public_id ?? formatBugId(bug.seq);
      return {
        ledger_id: bug.ledger_id, bug_id: bugId, revision: storedBugRevision(bug.revision, bug.ledger_id, bugId),
        title: bug.title, resolution: bug.resolution,
        ...(bug.duplicate_of_uid === null ? {} : { canonical_bug_ref: (resolveCanonical ??= makeCanonicalResolver(db))(bug.duplicate_of_uid).ref }),
      };
    };
    const selected = changeFeedSelection(db, args.ledger_ids);
    const scope = JSON.stringify(["find_cross_ledger_duplicates", selected, mode, args.include_resolved !== false, threshold]);
    const previous = args.cursor === undefined ? undefined : decodeWorkCursor(args.cursor, "find_cross_ledger_duplicates");
    if (previous && previous.scope !== scope) throw new LedgerError("Keep the same ledgers, mode and filters when paging duplicate pairs.", {
      code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh",
    });
    const invalid = () => new LedgerError("Invalid duplicate pair cursor. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
    const check = (fingerprint: string) => {
      if (previous && !previous.fingerprint) throw invalid();
      if (previous && previous.fingerprint !== fingerprint) throw new LedgerError("The duplicate candidates changed. Restart without a cursor.", {
        code: "CURSOR_STALE", field: "cursor", retry: "after_refresh",
      });
      return fingerprint;
    };
    if (selected?.length === 1) return { total: 0, returned: 0, truncated: false, pairs: [] };
    const where: string[] = [];
    const params: string[] = [];
    if (selected !== null) { where.push(`b.ledger_id IN (${selected.map(() => "?").join(",")})`); params.push(...selected); }
    if (args.include_resolved === false) where.push("b.resolution='open'");
    const whereSql = where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`;
    if (mode === "location") {
      registerLocationPath(db);
      const offset = previous ? Number(previous.after) : 0;
      if (previous && (!Number.isSafeInteger(offset) || offset < 1 || String(offset) !== previous.after)) throw invalid();
      // Guard the ordered inputs, excluding revisions and duplicate links:
      // marking an already reviewed pair does not change the candidate set.
      const locationsFingerprint = () => metadataFingerprint(db.prepare(`SELECT b.ledger_id,b.seq,b.uid,l.repo_path,
          loc.idx,loc.path,loc.start_line,loc.end_line,typeof(loc.start_line),typeof(loc.end_line)
        FROM bug_locations loc JOIN bugs b ON b.ledger_id=loc.ledger_id AND b.seq=loc.bug_seq
        JOIN ledgers l ON l.id=b.ledger_id${whereSql} ORDER BY b.ledger_id,b.seq,loc.idx`)
        .raw().iterate(...params) as IterableIterator<unknown[]>).fingerprint;
      const fingerprint = previous && check(locationsFingerprint());
      // Full-path equality excludes unrelated repositories sharing a relative
      // filename. Grouping collapses repeated and additional-anchor overlaps.
      // Count the same grouped pairs used for ordering. Only join full bug
      // details and send them to JS for the requested page.
      const matches = db.prepare(`WITH candidate_locations AS MATERIALIZED (
        SELECT b.ledger_id, b.seq, loc.start_line, loc.end_line, ${ABSOLUTE_LOCATION_SQL} AS absolute_path
        FROM bug_locations loc JOIN bugs b ON b.ledger_id=loc.ledger_id AND b.seq=loc.bug_seq
        JOIN ledgers l ON l.id=b.ledger_id${whereSql}${whereSql ? " AND " : " WHERE "}
          typeof(loc.start_line)='integer' AND typeof(loc.end_line)='integer'
          AND loc.start_line>=1 AND loc.end_line>=loc.start_line AND loc.end_line<=9007199254740991
      ), overlap_pairs AS MATERIALIZED (
        SELECT a.ledger_id AS left_ledger_id, a.seq AS left_seq, z.ledger_id AS right_ledger_id, z.seq AS right_seq,
          json_group_array(DISTINCT a.absolute_path) AS files_json
        FROM candidate_locations a JOIN candidate_locations z
          ON a.absolute_path=z.absolute_path AND a.ledger_id<z.ledger_id
          AND a.start_line<=z.end_line AND z.start_line<=a.end_line
        GROUP BY a.ledger_id,a.seq,z.ledger_id,z.seq
      ), first_pairs AS (
        SELECT * FROM overlap_pairs ORDER BY left_ledger_id,left_seq,right_ledger_id,right_seq LIMIT ? OFFSET ?
      ) SELECT p.*, (SELECT COUNT(*) FROM overlap_pairs) AS total,
          ba.public_id AS left_public_id, ba.title AS left_title, ba.resolution AS left_resolution,
          ba.revision AS left_revision, ba.duplicate_of_uid AS left_duplicate,
          bz.public_id AS right_public_id, bz.title AS right_title, bz.resolution AS right_resolution,
          bz.revision AS right_revision, bz.duplicate_of_uid AS right_duplicate
        FROM first_pairs p JOIN bugs ba ON ba.ledger_id=p.left_ledger_id AND ba.seq=p.left_seq
          JOIN bugs bz ON bz.ledger_id=p.right_ledger_id AND bz.seq=p.right_seq
        ORDER BY p.left_ledger_id,p.left_seq,p.right_ledger_id,p.right_seq`);
      const pairs: { left: ReturnType<typeof publicBug>; right: ReturnType<typeof publicBug>; similarity: number; files: string[] }[] = [];
      let total = 0;
      for (const row of matches.iterate(...params, limit, offset) as IterableIterator<{
        total: number;
        left_ledger_id: string; left_seq: number; left_public_id: string | null; left_title: string; left_resolution: string;
        left_revision: number; left_duplicate: string | null;
        right_ledger_id: string; right_seq: number; right_public_id: string | null; right_title: string; right_resolution: string; files_json: string;
        right_revision: number; right_duplicate: string | null;
      }>) {
        total = row.total;
        pairs.push({
          left: publicBug({ ledger_id: row.left_ledger_id, seq: row.left_seq, public_id: row.left_public_id, title: row.left_title,
            resolution: row.left_resolution, revision: row.left_revision, duplicate_of_uid: row.left_duplicate }),
          right: publicBug({ ledger_id: row.right_ledger_id, seq: row.right_seq, public_id: row.right_public_id, title: row.right_title,
            resolution: row.right_resolution, revision: row.right_revision, duplicate_of_uid: row.right_duplicate }),
          similarity: 1,
          files: parseJsonArray(row.files_json).sort(),
        });
      }
      if (previous && !pairs.length) throw invalid();
      const next = offset + pairs.length, truncated = total > next;
      return { total, returned: pairs.length, truncated, pairs, ...(truncated && {
        next_cursor: encodeWorkCursor({ version: 1, scope, after: String(next), fingerprint: fingerprint ?? locationsFingerprint() }),
      }) };
    }

    const rows = db.prepare(`SELECT b.ledger_id,b.seq,b.uid,b.public_id,b.title,b.resolution,l.repo_path,b.revision,b.duplicate_of_uid
      FROM bugs b JOIN ledgers l ON l.id=b.ledger_id${whereSql} ORDER BY b.ledger_id,b.seq`).all(...params) as (CrossDuplicateBug & { uid: string })[];
    const titleFingerprint = () => {
      const hash = createHash("sha256");
      for (const row of rows) hash.update(JSON.stringify([row.ledger_id, row.seq, row.uid, row.title])).update("\n");
      return hash.digest("hex");
    };
    const fingerprint = previous && check(titleFingerprint());
    if (rows.length < 2 || rows[0].ledger_id === rows[rows.length - 1].ledger_id) {
      return { total: 0, returned: 0, truncated: false, pairs: [] };
    }
    const tokens = rows.map(row => titleTokens(row.title));
    type RankedPair = { left: typeof rows[number]; right: typeof rows[number]; similarity: number };
    const compareBug = (a: CrossDuplicateBug, b: CrossDuplicateBug) =>
      a.ledger_id < b.ledger_id ? -1 : a.ledger_id > b.ledger_id ? 1 : a.seq - b.seq;
    const compare = (a: RankedPair, b: RankedPair) => b.similarity - a.similarity
      || compareBug(a.left, b.left) || compareBug(a.right, b.right);
    // The sorted input rows are stable under the fingerprint. Seek after
    // the last ranked pair without retaining the prefix of earlier pages.
    let anchor: RankedPair | undefined;
    if (previous) {
      const [i, j] = previous.after.split(",").map(Number);
      if (!Number.isSafeInteger(i) || !Number.isSafeInteger(j) || i < 0 || i >= j || j >= rows.length
        || previous.after !== [i, j].join(",") || rows[i].ledger_id === rows[j].ledger_id) throw invalid();
      const similarity = jaccard(tokens[i], tokens[j], threshold);
      if (similarity < threshold) throw invalid();
      anchor = { left: rows[i], right: rows[j], similarity };
    }
    const ranked: RankedPair[] = [];
    let total = 0, remaining = 0;
    // Rows are grouped by ledger. Only cross-ledger pairs can contribute;
    // those comparisons remain quadratic in a balanced selection.
    let nextLedgerStart = 0;
    for (let i = 0; i < rows.length; i++) {
      if (i === nextLedgerStart) {
        nextLedgerStart = i + 1;
        while (nextLedgerStart < rows.length && rows[nextLedgerStart].ledger_id === rows[i].ledger_id) nextLedgerStart++;
      }
      for (let j = nextLedgerStart; j < rows.length; j++) {
        const similarity = jaccard(tokens[i], tokens[j], threshold);
        if (similarity < threshold) continue;
        total++;
        const pair = { left: rows[i], right: rows[j], similarity };
        if (anchor && compare(pair, anchor) <= 0) continue;
        remaining++;
        if (ranked.length === limit && compare(pair, ranked[limit - 1]) >= 0) continue;
        let low = 0;
        let high = ranked.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (compare(pair, ranked[middle]) < 0) high = middle;
          else low = middle + 1;
        }
        if (low < limit) {
          ranked.splice(low, 0, pair);
          if (ranked.length > limit) ranked.pop();
        }
      }
    }
    const fileQuery = db.prepare("SELECT path FROM bug_locations WHERE ledger_id=? AND bug_seq=?");
    const fileCache = new Map<string, Set<string>>();
    const filesFor = (bug: CrossDuplicateBug): Set<string> => {
      const key = JSON.stringify([bug.ledger_id, bug.seq]);
      let files = fileCache.get(key);
      if (!files) {
        files = new Set((fileQuery.all(bug.ledger_id, bug.seq) as { path: string }[]).map(row => resolve(bug.repo_path, row.path)));
        fileCache.set(key, files);
      }
      return files;
    };
    const pairs = ranked.map(pair => ({
      left: publicBug(pair.left),
      right: publicBug(pair.right),
      similarity: pair.similarity,
      files: [...filesFor(pair.left)].filter(file => filesFor(pair.right).has(file)).sort(),
    }));
    if (previous && !pairs.length) throw invalid();
    const last = ranked.at(-1), truncated = remaining > pairs.length;
    return { total, returned: pairs.length, truncated, pairs, ...(last && truncated && {
      next_cursor: encodeWorkCursor({ version: 1, scope, fingerprint: fingerprint ?? titleFingerprint(),
        after: [rows.indexOf(last.left), rows.indexOf(last.right)].join(",") }),
    }) };
  });
}
