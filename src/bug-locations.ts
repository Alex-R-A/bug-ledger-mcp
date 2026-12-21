import type { Db } from "./db.js";
import { resolveBugRef } from "./identity.js";
import {
  assertCompatibleCaptureModes, dedupeLocations, locationRangeKey, recordedRelativePath, resolveAndCapture, toProjectRelative,
  type CapturedLocation, type FileReadCache, type LocationAnchorInput,
} from "./locations.js";
import { getLedger, incrementBugRevision, requireBugRevision, requireEditLogCapacity, requireOpenLedger } from "./ops.js";
import { LedgerError, MAX_FIELD_CHARS, assertWellFormedText, nowIso } from "./util.js";

export const APPEND_LOCATION_LIMIT = 100;
export const BUG_LOCATION_LIMIT = 1001;

interface StoredAnchor { idx: number; path: string; start_line: number; end_line: number }
interface AppendBugLocationsArgs {
  ledger_id: string;
  bug_id: string;
  locations: LocationAnchorInput[];
  expected_revision: number;
  actor_id: string;
  replace_primary?: boolean;
}

function fail(message: string, code: string, field?: string, extra?: Record<string, unknown>): never {
  throw new LedgerError(message, { code, field, extra });
}
function rethrowLocationError(error: unknown, index?: number): never {
  if (error instanceof LedgerError) {
    if (error.field !== "repo_path") error.field = "locations";
    if (index !== undefined) error.extra = { ...error.extra, location_index: index };
  }
  throw error;
}
function requiredText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_FIELD_CHARS) {
    fail(`${field} must be nonblank text of at most ${MAX_FIELD_CHARS} characters.`, "INVALID_TEXT", field);
  }
  assertWellFormedText(value, field);
}
function validateArgs(args: AppendBugLocationsArgs): void {
  requiredText(args.ledger_id, "ledger_id"); requiredText(args.bug_id, "bug_id"); requiredText(args.actor_id, "actor_id");
  if (!Number.isSafeInteger(args.expected_revision) || args.expected_revision < 1) {
    fail("expected_revision must be a positive safe integer.", "INVALID_REVISION", "expected_revision");
  }
  if (!Array.isArray(args.locations) || args.locations.length < 1 || args.locations.length > APPEND_LOCATION_LIMIT) {
    fail(`locations must contain between 1 and ${APPEND_LOCATION_LIMIT} anchors.`, "INVALID_LOCATIONS", "locations");
  }
  if (args.replace_primary !== undefined && typeof args.replace_primary !== "boolean") {
    fail("replace_primary must be a boolean.", "INVALID_LOCATION", "replace_primary");
  }
  if (args.replace_primary && args.locations.length !== 1) {
    fail("replace_primary needs exactly one location, the bug's new primary one.", "INVALID_LOCATIONS", "locations");
  }
  for (const [index, location] of args.locations.entries()) {
    if (!location || typeof location !== "object" || Array.isArray(location)) {
      fail("Each location must be a source anchor.", "INVALID_LOCATION", "locations", { location_index: index });
    }
    requiredText(location.path, `locations[${index}].path`);
    const hasLine = Object.hasOwn(location, "start_line"), hasSnippet = Object.hasOwn(location, "snippet");
    if (hasLine === hasSnippet || (hasSnippet && (Object.hasOwn(location, "end_line") || Object.hasOwn(location, "metadata_only")))) {
      fail("Use either start_line/end_line or snippet for each location.", "INVALID_LOCATION", "locations", { location_index: index });
    }
    if ("start_line" in location) {
      const end = location.end_line ?? location.start_line;
      if (!Number.isSafeInteger(location.start_line) || location.start_line < 1
        || (location.end_line !== undefined && !Number.isSafeInteger(location.end_line))
        || !Number.isSafeInteger(end) || end < location.start_line) {
        fail("Location line ranges must be positive safe integers with end_line >= start_line.", "LOCATION_RANGE_INVALID", "locations", { location_index: index });
      }
    } else {
      requiredText(location.snippet, `locations[${index}].snippet`);
    }
  }
}

function storedAnchors(db: Db, ledgerId: string, seq: number): StoredAnchor[] {
  const rows = db.prepare("SELECT idx,path,start_line,end_line FROM bug_locations WHERE ledger_id=? AND bug_seq=? ORDER BY idx")
    .all(ledgerId, seq) as StoredAnchor[];
  if (rows.length === 0 || rows[0].idx !== 0 || rows.some(row => !Number.isSafeInteger(row.idx) || row.idx < 0)) {
    fail("The stored bug locations have no primary anchor or contain an invalid index. Existing evidence was left unchanged.", "INVALID_STORED_LOCATIONS", "locations", { ledger_id: ledgerId });
  }
  return rows;
}

function requireSameBug(db: Db, args: AppendBugLocationsArgs, preflight: { uid: string; repo_path: string }) {
  const ledger = getLedger(db, args.ledger_id);
  const bug = resolveBugRef(db, { ledger_id: args.ledger_id, bug_id: args.bug_id }, "bug_id");
  requireOpenLedger(db, ledger.id, {});
  requireBugRevision(db, ledger.id, bug.seq, args.expected_revision);
  if (bug.uid !== preflight.uid || ledger.repo_path !== preflight.repo_path) {
    throw new LedgerError("The bug or repository identity changed during capture. Read the current record before retrying.", {
      code: "BUG_IDENTITY_CHANGED", field: "bug_id", retry: "after_refresh",
    });
  }
  return { ledger, bug };
}

/**
 * Points a bug at where its code is now. The previous primary row, including its
 * excerpt and hashes, moves into the edit history, so filed evidence stays readable
 * while file searches and drift checks follow the current code.
 */
function replacePrimaryLocation(db: Db, args: AppendBugLocationsArgs, preflight: { uid: string; repo_path: string }) {
  let captured: CapturedLocation;
  try { captured = resolveAndCapture(preflight.repo_path, args.locations[0], new Map()); }
  catch (error) { rethrowLocationError(error, 0); }
  return db.transaction(() => {
    const { ledger, bug } = requireSameBug(db, args, preflight);
    const existing = storedAnchors(db, ledger.id, bug.seq);
    const key = (location: StoredAnchor) => locationRangeKey({ ...location, path: recordedRelativePath(ledger.repo_path, location.path) });
    const previous = db.prepare("SELECT path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only FROM bug_locations WHERE ledger_id=? AND bug_seq=? AND idx=0")
      .get(ledger.id, bug.seq) as { path: string; start_line: number; end_line: number; excerpt: string; truncated: number; content_hash: string; file_hash: string | null; metadata_only: number };
    const view = { idx: 0, path: captured.path, start_line: captured.start_line, end_line: captured.end_line,
      content_hash: captured.metadata_only ? null : captured.content_hash, reported_file_sha256: captured.file_hash ?? null,
      ...(captured.metadata_only ? { metadata_only: true as const } : {}) };
    const result = (revision: number, changed: boolean, total: number) => ({ ledger_id: ledger.id, bug_id: bug.ref.bug_id, revision,
      added_count: 0, duplicate_count: changed ? 0 : 1, total_locations: total, locations: changed ? [view] : [],
      previous_primary: { path: previous.path, start_line: previous.start_line, end_line: previous.end_line } });
    if (key(existing[0]) === locationRangeKey(captured) && previous.content_hash === captured.content_hash
      && (previous.metadata_only === 1) === (captured.metadata_only === true)) return result(args.expected_revision, false, existing.length);
    const revision = incrementBugRevision(db, ledger.id, bug.seq);
    // The new primary may already be recorded as an additional location.
    const promoted = existing.slice(1).filter(location => key(location) === locationRangeKey(captured));
    const displaced = promoted.map(({ idx }) => db.prepare(`SELECT idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only
      FROM bug_locations WHERE ledger_id=? AND bug_seq=? AND idx=?`).get(ledger.id, bug.seq, idx));
    const archived = displaced.length ? { ...previous, displaced_additional: displaced } : previous;
    for (const location of promoted) db.prepare("DELETE FROM bug_locations WHERE ledger_id=? AND bug_seq=? AND idx=?").run(ledger.id, bug.seq, location.idx);
    db.prepare(`UPDATE bug_locations SET path=?,start_line=?,end_line=?,excerpt=?,truncated=?,content_hash=?,file_hash=?,metadata_only=?
      WHERE ledger_id=? AND bug_seq=? AND idx=0`).run(captured.path, captured.start_line, captured.end_line, captured.excerpt, captured.truncated ? 1 : 0,
      captured.content_hash, captured.file_hash ?? null, captured.metadata_only ? 1 : 0, ledger.id, bug.seq);
    requireEditLogCapacity(db);
    db.prepare(`INSERT INTO edit_log (ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason) VALUES (?,?,?,?,?,?,?,0,NULL)`)
      .run(ledger.id, bug.seq, nowIso(), args.actor_id, "primary_location", JSON.stringify(archived), JSON.stringify(view));
    return result(revision, true, existing.length - promoted.length);
  }).immediate();
}

export function appendBugLocations(db: Db, args: AppendBugLocationsArgs) {
  validateArgs(args);
  // A nested transaction would retain the caller's lock/snapshot during file
  // capture and could turn the authoritative write check into a lock upgrade.
  if (db.inTransaction) {
    fail("Append locations outside an existing transaction so source capture does not hold its database lock.", "ACTIVE_TRANSACTION", "locations");
  }
  const preflight = db.transaction(() => {
    const ledger = getLedger(db, args.ledger_id);
    const bug = resolveBugRef(db, { ledger_id: args.ledger_id, bug_id: args.bug_id }, "bug_id");
    requireOpenLedger(db, ledger.id, {});
    requireBugRevision(db, ledger.id, bug.seq, args.expected_revision);
    const locations = storedAnchors(db, ledger.id, bug.seq);
    return { repo_path: ledger.repo_path, uid: bug.uid, known: new Set(locations.map(location =>
      locationRangeKey({ ...location, path: recordedRelativePath(ledger.repo_path, location.path) }))) };
  }).deferred();
  if (args.replace_primary) return replacePrimaryLocation(db, args, preflight);

  try {
    assertCompatibleCaptureModes(preflight.repo_path,
      args.locations.map((location, location_index) => ({ ...location, location_index })), preflight.known);
  } catch (error) {
    rethrowLocationError(error);
  }
  const captured: Array<CapturedLocation & { location_index: number }> = [];
  const cache: FileReadCache = new Map();
  const capturedModes = new Map<string, boolean>();
  for (const [index, location] of args.locations.entries()) {
    try {
      // An exact existing explicit range remains a no-op even after its file
      // changes or disappears. Its original excerpt and hashes are evidence.
      if ("start_line" in location) {
        const canonical = { path: toProjectRelative(preflight.repo_path, location.path),
          start_line: location.start_line, end_line: location.end_line ?? location.start_line };
        const key = locationRangeKey(canonical);
        if (preflight.known.has(key) || capturedModes.get(key) === (location.metadata_only === true)) continue;
      }
      const resolved = resolveAndCapture(preflight.repo_path, location, cache), key = locationRangeKey(resolved);
      const metadataOnly = resolved.metadata_only === true;
      if (preflight.known.has(key) || capturedModes.get(key) === metadataOnly) continue;
      capturedModes.set(key, metadataOnly);
      captured.push({ ...resolved, location_index: index });
    } catch (error) {
      rethrowLocationError(error, index);
    }
  }
  let uniqueCaptures: CapturedLocation[];
  try {
    uniqueCaptures = dedupeLocations(captured);
  } catch (error) {
    rethrowLocationError(error);
  }

  return db.transaction(() => {
    const { ledger, bug } = requireSameBug(db, args, preflight);
    const existing = storedAnchors(db, ledger.id, bug.seq), known = new Set(existing.map(location =>
      locationRangeKey({ ...location, path: recordedRelativePath(ledger.repo_path, location.path) })));
    const additions = uniqueCaptures.filter(location => !known.has(locationRangeKey(location)));
    if (additions.length > 0 && existing.length + additions.length > BUG_LOCATION_LIMIT) {
      fail(`A bug cannot grow beyond ${BUG_LOCATION_LIMIT} recorded locations. Existing evidence was left unchanged.`, "LOCATION_LIMIT_EXCEEDED", "locations",
        { current_locations: existing.length, requested_additions: additions.length, limit: BUG_LOCATION_LIMIT });
    }
    const maximum = existing.at(-1)!.idx;
    if (additions.length > Number.MAX_SAFE_INTEGER - maximum) {
      fail("The next location index exceeds the supported safe-integer range.", "LOCATION_INDEX_EXHAUSTED", "locations");
    }
    const locations = additions.map((location, index) => ({ idx: maximum + index + 1,
      path: location.path, start_line: location.start_line, end_line: location.end_line,
      content_hash: location.metadata_only ? null : location.content_hash, reported_file_sha256: location.file_hash ?? null,
      ...(location.metadata_only ? { metadata_only: true as const } : {}) }));
    let revision = args.expected_revision;
    if (additions.length > 0) {
      revision = incrementBugRevision(db, ledger.id, bug.seq);
      const insert = db.prepare(`INSERT INTO bug_locations
        (ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash,metadata_only)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      additions.forEach((location, index) => insert.run(ledger.id, bug.seq, locations[index].idx,
        location.path, location.start_line, location.end_line, location.excerpt, location.truncated ? 1 : 0,
        location.content_hash, location.file_hash ?? null, location.metadata_only ? 1 : 0));
      requireEditLogCapacity(db);
      db.prepare(`INSERT INTO edit_log (ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason)
        VALUES (?,?,?,?,?,NULL,?,0,NULL)`).run(ledger.id, bug.seq, nowIso(), args.actor_id, "locations_appended",
        JSON.stringify({ previous_revision: args.expected_revision, revision, locations }));
    }
    return { ledger_id: ledger.id, bug_id: bug.ref.bug_id, revision, added_count: additions.length,
      duplicate_count: args.locations.length - additions.length, total_locations: existing.length + additions.length, locations };
  }).immediate();
}
