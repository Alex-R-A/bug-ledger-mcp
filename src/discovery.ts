import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import { compactBugReader, compactJsonBytes, compactMaxBytes, compactScope, decodeCompactCursor, encodeCompactCursor, makeCompactPageSizer, type CompactBugField } from "./compact-reads.js";
import { resolveBugSeq } from "./identity.js";
import { getLedger, jaccard, makeCanonicalResolver, queryTimestamp, titleTokens } from "./ops.js";
import { formatBugId, LedgerError, MAX_FIELD_CHARS, assertWellFormedText, parseBugId } from "./util.js";
import { ABSOLUTE_LOCATION_SQL, registerLocationPath, toProjectRelative, type LocationInput } from "./locations.js";
import { resolve } from "node:path";
import { attachmentMetadataLabel, normalizeAttachmentHash, readAttachmentMetadata, type AttachmentMetadataInput } from "./attachment-metadata.js";
import { registerTextContains } from "./text-search.js";

type BugReference = { ledger_id: string; bug_id: string };
interface DiscoveryBug {
  ledger_id: string; seq: number; title?: string;
}
const BUG_COLUMNS = "b.ledger_id,b.seq,b.title";
const VALID_LINES_SQL = "typeof(loc.start_line)='integer' AND typeof(loc.end_line)='integer' AND loc.start_line>=1 AND loc.end_line>=loc.start_line AND loc.end_line<=9007199254740991";
const LOCATION_PATH_SQL = ABSOLUTE_LOCATION_SQL;

function ledgerSelection(value: string[]): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 500
    || value.some(id => typeof id !== "string" || !id.trim())) {
    throw new LedgerError("ledger_ids must contain between 1 and 500 non-empty ledger IDs.", {
      code: "INVALID_LEDGER_SELECTION", field: "ledger_ids",
    });
  }
  return [...new Set(value)].sort();
}

function requireSelectedLedgers(db: Db, selected: string[]): void {
  const found = new Set((db.prepare(`SELECT id FROM ledgers WHERE id IN (${selected.map(() => "?").join(",")})`)
    .all(...selected) as { id: string }[]).map(row => row.id));
  if (selected.some(id => !found.has(id))) {
    throw new LedgerError("One or more selected ledgers do not exist.", {
      code: "LEDGER_NOT_FOUND", field: "ledger_ids", retry: "after_refresh",
    });
  }
}

function discoveryLimit(value: number | undefined, fallback: number, maximum: number): number {
  const limit = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new LedgerError(`limit must be a safe integer between 1 and ${maximum}.`, { code: "INVALID_LIMIT", field: "limit" });
  }
  return limit;
}

function budgetError(): never {
  throw new LedgerError("max_bytes cannot fit the result envelope and one complete identity. Increase max_bytes.", {
    code: "BUDGET_TOO_SMALL", field: "max_bytes",
  });
}

function requireBug(db: Db, ledgerId: string, bugId: string, fields: readonly CompactBugField[] = [], resolveCanonical?: ReturnType<typeof makeCanonicalResolver>) {
  const seq = resolveBugSeq(db, ledgerId, bugId);
  const record = compactBugReader(db, fields, resolveCanonical)(ledgerId, seq);
  if (!record) throw new LedgerError("The requested bug does not exist in this ledger.", {
    code: "BUG_NOT_FOUND", field: "bug_id", retry: "after_refresh",
  });
  return { seq, record };
}

export interface SimilarToBugArgs {
  ledger_id: string; bug_id: string; ledger_ids: string[];
  mode?: "title" | "location"; threshold?: number; limit?: number; max_bytes?: number; include_resolved?: boolean;
}

type DiscoveryMode = "title" | "location";
type AbsoluteLocation = { path: string; start_line: number; end_line: number };
type RankedBug = { bug: DiscoveryBug; score: number };
type SimilarityMatch = {
  ledger_id: string; bug_id: string; revision: number; score: number; canonical_ref: BugReference; truncated?: boolean;
  title?: string; severity?: string; verdict?: string; resolution?: string; duplicate_of?: BugReference | null;
  why?: { kind: string; overlap_tokens?: string[]; overlap_paths?: string[] };
  preview?: { code_path: string; failure: string };
};

function retainRanked(ranked: RankedBug[], entry: RankedBug, limit: number): void {
  const compare = (a: RankedBug, b: RankedBug) => b.score - a.score
    || (a.bug.ledger_id < b.bug.ledger_id ? -1 : a.bug.ledger_id > b.bug.ledger_id ? 1 : a.bug.seq - b.bug.seq);
  let index = 0;
  while (index < ranked.length && compare(entry, ranked[index]) >= 0) index++;
  if (index < limit) {
    ranked.splice(index, 0, entry);
    if (ranked.length > limit) ranked.pop();
  }
}

function* locationCandidates(db: Db, anchors: AbsoluteLocation[], candidateWhere: string, params: (string | number)[]): IterableIterator<DiscoveryBug> {
  if (anchors.length === 0) return;
  const intervals = new Map<string, { start: number; end: number }[]>();
  for (const anchor of anchors) {
    let ranges = intervals.get(anchor.path);
    if (!ranges) { ranges = []; intervals.set(anchor.path, ranges); }
    const previous = ranges.at(-1);
    if (previous && anchor.start_line <= previous.end) previous.end = Math.max(previous.end, anchor.end_line);
    else ranges.push({ start: anchor.start_line, end: anchor.end_line });
  }
  const rows = db.prepare(`SELECT b.ledger_id,b.seq,${LOCATION_PATH_SQL} AS path,loc.start_line,loc.end_line
    FROM bugs b JOIN bug_locations loc ON loc.ledger_id=b.ledger_id AND loc.bug_seq=b.seq
    JOIN ledgers l ON l.id=loc.ledger_id WHERE ${candidateWhere} AND ${VALID_LINES_SQL}
    ORDER BY b.ledger_id,b.seq`).iterate(...params) as IterableIterator<DiscoveryBug & AbsoluteLocation>;
  let current: DiscoveryBug | undefined, matched = false;
  for (const row of rows) {
    if (!current || row.ledger_id !== current.ledger_id || row.seq !== current.seq) {
      if (current && matched) yield current;
      current = { ledger_id: row.ledger_id, seq: row.seq }; matched = false;
    }
    if (matched) continue;
    const ranges = intervals.get(row.path);
    if (!ranges) continue;
    let low = 0, high = ranges.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (ranges[middle].end < row.start_line) low = middle + 1; else high = middle;
    }
    matched = low < ranges.length && ranges[low].start <= row.end_line;
  }
  if (current && matched) yield current;
}

function overlapReader(db: Db, anchors: AbsoluteLocation[]): (bug: DiscoveryBug) => string[] {
  const locations = db.prepare(`SELECT ${LOCATION_PATH_SQL} AS path,loc.start_line,loc.end_line
    FROM bug_locations loc JOIN ledgers l ON l.id=loc.ledger_id
    WHERE loc.ledger_id=? AND loc.bug_seq=? AND ${VALID_LINES_SQL}
    ORDER BY path,loc.start_line,loc.end_line`);
  return bug => {
    const paths = new Set<string>();
    for (const location of locations.iterate(bug.ledger_id, bug.seq) as IterableIterator<AbsoluteLocation>) {
      if (anchors.some(anchor => anchor.path === location.path && anchor.start_line <= location.end_line && location.start_line <= anchor.end_line)) paths.add(location.path);
    }
    return [...paths].sort();
  };
}

function previewText(value: unknown, field: string, decoder: TextDecoder): string {
  if (!Buffer.isBuffer(value)) throw new LedgerError("Invalid stored discovery preview.", { code: "INVALID_STORED_DATA", field });
  const text = decoder.decode(value);
  let end = Math.min(text.length, 400);
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return text.slice(0, end);
}

function similarityPage<T extends object>(db: Db, base: T, ranked: RankedBug[], mode: DiscoveryMode, threshold: number, total: number,
  maxBytes: number, seedTokens: Set<string>, overlapPaths: (bug: DiscoveryBug) => string[], resolveCanonical: ReturnType<typeof makeCanonicalResolver>, previews = false) {
  const matches: SimilarityMatch[] = [];
  const result = () => ({ ...base, mode, threshold, total, returned: matches.length,
    truncated: total > matches.length || matches.some(match => match.truncated), budget_scope: "result_data" as const, max_bytes: maxBytes, matches });
  const pageBytes = makeCompactPageSizer("matches");
  if (pageBytes(result()) > maxBytes) budgetError();
  const encoding = previews && ranked.length > 0 ? db.pragma("encoding", { simple: true }) : undefined;
  if (encoding !== undefined && encoding !== "UTF-8" && encoding !== "UTF-16le" && encoding !== "UTF-16be") {
    throw new LedgerError("Unsupported database text encoding for discovery previews.", { code: "INVALID_STORED_DATA", field: "encoding" });
  }
  // TEXT substr stops at NUL. BLOB prefixes preserve it in the database's own
  // encoding. Three UTF-8 bytes per UTF-16 unit plus one complete code point,
  // or 401 UTF-16 units, provide lookahead for the surrogate-safe 400-unit cap.
  // Only these prefixes cross into JavaScript; SQLite's internal reads may be larger.
  const prefixBytes = encoding === "UTF-8" ? 1204 : 802;
  const decoder = encoding === undefined ? undefined : new TextDecoder(encoding.toLowerCase(), { ignoreBOM: true });
  const preview = decoder ? db.prepare(`SELECT
    CASE WHEN typeof(code_path)='text' THEN substr(CAST(code_path AS BLOB),1,${prefixBytes}) END AS code_path,
    CASE WHEN typeof(failure)='text' THEN substr(CAST(failure AS BLOB),1,${prefixBytes}) END AS failure
    FROM bugs WHERE ledger_id=? AND seq=?`) : undefined;
  const readBug = compactBugReader(db, ["title", "severity", "verdict", "resolution", "duplicate_of"], resolveCanonical);
  for (const { bug, score } of ranked) {
    const record = readBug(bug.ledger_id, bug.seq);
    if (!record) throw new LedgerError("A selected discovery bug is missing.", { code: "INVALID_STORED_DATA", field: "bug_id" });
    const address = { ledger_id: record.ledger_id, bug_id: record.bug_id };
    const identity: SimilarityMatch = { ...address, revision: record.revision, score, canonical_ref: record.duplicate_of ?? address };
    const details: SimilarityMatch = { ...identity, title: record.title, severity: record.severity, verdict: record.verdict, resolution: record.resolution,
      duplicate_of: record.duplicate_of,
      why: mode === "title" ? { kind: "title_token_jaccard", overlap_tokens: [...titleTokens(record.title!)].filter(token => seedTokens.has(token)).sort() }
        : { kind: "location_overlap", overlap_paths: overlapPaths(bug) } };
    const stored = preview?.get(bug.ledger_id, bug.seq) as { code_path: unknown; failure: unknown } | undefined;
    const full = stored ? { ...details, preview: { code_path: previewText(stored.code_path, "code_path", decoder!), failure: previewText(stored.failure, "failure", decoder!) } } : details;
    matches.push(full);
    if (pageBytes(result()) <= maxBytes) continue;
    if (stored) {
      matches[matches.length - 1] = details;
      if (pageBytes(result()) <= maxBytes) continue;
    }
    matches[matches.length - 1] = { ...identity, truncated: true };
    if (pageBytes(result()) <= maxBytes) continue;
    matches.pop();
    if (matches.length === 0) budgetError();
    break;
  }
  const finished = result();
  if (compactJsonBytes(finished) > maxBytes) budgetError();
  return finished;
}

// Score only the requested seed against the selected candidates. The retained
// ranking stays bounded by limit even when every candidate meets the threshold.
export function findSimilarToBug(db: Db, args: SimilarToBugArgs) {
  registerLocationPath(db);
  const selected = ledgerSelection(args.ledger_ids);
  const maxBytes = compactMaxBytes(args.max_bytes);
  const limit = discoveryLimit(args.limit, 25, 100);
  const mode = args.mode === undefined ? "title" : args.mode;
  const threshold = args.threshold === undefined ? 0.5 : args.threshold;
  if (typeof args.ledger_id !== "string" || !args.ledger_id.trim()) {
    throw new LedgerError("ledger_id must be non-empty.", { code: "INVALID_FIELD", field: "ledger_id" });
  }
  if (typeof args.bug_id !== "string" || !args.bug_id.trim()) {
    throw new LedgerError("bug_id must be non-empty.", { code: "INVALID_BUG_ID", field: "bug_id" });
  }
  if (mode !== "title" && mode !== "location") {
    throw new LedgerError("mode must be title or location.", { code: "INVALID_FILTER", field: "mode" });
  }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new LedgerError("threshold must be a finite number between 0 and 1.", { code: "INVALID_FILTER", field: "threshold" });
  }
  if (args.include_resolved !== undefined && typeof args.include_resolved !== "boolean") {
    throw new LedgerError("include_resolved must be a boolean.", { code: "INVALID_FILTER", field: "include_resolved" });
  }
  return db.transaction(() => {
    requireSelectedLedgers(db, selected);
    getLedger(db, args.ledger_id);
    const resolveCanonical = makeCanonicalResolver(db);
    const seed = requireBug(db, args.ledger_id, args.bug_id, mode === "title" ? ["title", "duplicate_of"] : ["duplicate_of"], resolveCanonical);
    const seedTokens = mode === "title" ? titleTokens(seed.record.title!) : new Set<string>();
    const seedLocations = mode === "location" ? db.prepare(`SELECT ${LOCATION_PATH_SQL} AS path,loc.start_line,loc.end_line
      FROM bug_locations loc JOIN ledgers l ON l.id=loc.ledger_id
      WHERE loc.ledger_id=? AND loc.bug_seq=? AND ${VALID_LINES_SQL}
      ORDER BY path,loc.start_line,loc.end_line`).all(seed.record.ledger_id, seed.seq) as { path: string; start_line: number; end_line: number }[] : [];
    const overlapPaths = overlapReader(db, seedLocations);
    const ranked: RankedBug[] = [];
    let total = 0;
    const candidateWhere = `b.ledger_id IN (${selected.map(() => "?").join(",")}) AND NOT (b.ledger_id=? AND b.seq=?)
      ${args.include_resolved === false ? "AND b.resolution='open'" : ""}`;
    const candidateParams = [...selected, seed.record.ledger_id, seed.seq];
    const candidates = mode === "location" ? locationCandidates(db, seedLocations, candidateWhere, candidateParams)
      : db.prepare(`SELECT ${BUG_COLUMNS} FROM bugs b WHERE ${candidateWhere} ORDER BY b.ledger_id,b.seq`)
        .iterate(...candidateParams);
    for (const bug of candidates as Iterable<DiscoveryBug>) {
      if (mode === "title" && typeof bug.title !== "string") {
        throw new LedgerError("Invalid stored discovery title.", { code: "INVALID_STORED_DATA", field: "title" });
      }
      const score = mode === "title" ? jaccard(seedTokens, titleTokens(bug.title!)) : 1;
      if (score < threshold || (mode === "location" && score === 0)) continue;
      total++;
      retainRanked(ranked, { bug, score }, limit);
    }
    const seedReference = { ledger_id: seed.record.ledger_id, bug_id: seed.record.bug_id, revision: seed.record.revision };
    return similarityPage(db, { seed: seedReference }, ranked, mode, threshold, total, maxBytes, seedTokens, overlapPaths, resolveCanonical);
  }).deferred();
}

export interface SimilarToDraftArgs {
  ledger_id: string; title?: string; locations?: LocationInput[];
  mode?: DiscoveryMode; threshold?: number; limit?: number; max_bytes?: number; include_resolved?: boolean;
}

// A draft is not inserted or assigned an identity. Only its selected lexical or
// location signal is compared with reports in the context ledger's project.
export function findSimilarToDraft(db: Db, args: SimilarToDraftArgs) {
  registerLocationPath(db);
  const maxBytes = compactMaxBytes(args.max_bytes), limit = discoveryLimit(args.limit, 25, 100);
  const mode = args.mode === undefined ? "title" : args.mode, threshold = args.threshold === undefined ? 0.5 : args.threshold;
  if (typeof args.ledger_id !== "string" || !args.ledger_id.trim() || args.ledger_id.length > MAX_FIELD_CHARS) {
    throw new LedgerError("ledger_id must be bounded nonblank text.", { code: "INVALID_FIELD", field: "ledger_id" });
  }
  if (mode !== "title" && mode !== "location") throw new LedgerError("mode must be title or location.", { code: "INVALID_FILTER", field: "mode" });
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new LedgerError("threshold must be a finite number between 0 and 1.", { code: "INVALID_FILTER", field: "threshold" });
  if (args.include_resolved !== undefined && typeof args.include_resolved !== "boolean") throw new LedgerError("include_resolved must be a boolean.", { code: "INVALID_FILTER", field: "include_resolved" });
  if (args.title !== undefined || mode === "title") {
    if (typeof args.title !== "string" || !args.title.trim() || args.title.length > MAX_FIELD_CHARS) throw new LedgerError("Title mode requires bounded nonblank title text.", { code: "INVALID_FIELD", field: "title" });
    assertWellFormedText(args.title, "title");
  }
  if (args.locations !== undefined || mode === "location") {
    if (!Array.isArray(args.locations) || args.locations.length < 1 || args.locations.length > 1000) throw new LedgerError("Location mode requires between 1 and 1000 resolved line locations.", { code: "INVALID_LOCATIONS", field: "locations" });
    for (const location of args.locations) {
      if (!location || typeof location !== "object" || typeof location.path !== "string" || !location.path.trim() || location.path.length > MAX_FIELD_CHARS) throw new LedgerError("Each location requires a bounded nonblank path and line range.", { code: "INVALID_LOCATIONS", field: "locations" });
      assertWellFormedText(location.path, "locations.path");
      if (!Number.isSafeInteger(location.start_line) || location.start_line < 1 || (location.end_line !== undefined && (!Number.isSafeInteger(location.end_line) || location.end_line < location.start_line))) {
        throw new LedgerError("Location lines must be positive safe integers with end_line at or after start_line.", { code: "INVALID_LOCATIONS", field: "locations" });
      }
      if ("snippet" in location) throw new LedgerError("Draft matching accepts resolved line ranges, not snippets.", { code: "INVALID_LOCATIONS", field: "locations" });
    }
  }
  return db.transaction(() => {
    const ledger = getLedger(db, args.ledger_id), resolveCanonical = makeCanonicalResolver(db);
    const seedTokens = mode === "title" ? titleTokens(args.title!) : new Set<string>();
    const anchors: AbsoluteLocation[] = mode === "location" ? args.locations!.map(location => ({
      path: resolve(ledger.repo_path, toProjectRelative(ledger.repo_path, location.path)),
      start_line: location.start_line, end_line: location.end_line ?? location.start_line,
    })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start_line - b.start_line || a.end_line - b.end_line)) : [];
    const candidateWhere = `l.project_key COLLATE BINARY=? ${args.include_resolved === false ? "AND b.resolution='open'" : ""}`;
    const candidates = mode === "location" ? locationCandidates(db, anchors, candidateWhere, [ledger.project_key])
      : db.prepare(`SELECT ${BUG_COLUMNS} FROM bugs b JOIN ledgers l ON l.id=b.ledger_id WHERE ${candidateWhere} ORDER BY b.ledger_id,b.seq`)
        .iterate(ledger.project_key) as Iterable<DiscoveryBug>;
    const ranked: RankedBug[] = []; let total = 0;
    for (const bug of candidates) {
      if (mode === "title" && typeof bug.title !== "string") throw new LedgerError("Invalid stored discovery title.", { code: "INVALID_STORED_DATA", field: "title" });
      const score = mode === "title" ? jaccard(seedTokens, titleTokens(bug.title!)) : 1;
      if (score < threshold) continue;
      total++; retainRanked(ranked, { bug, score }, limit);
    }
    return similarityPage(db, { context_ledger_id: ledger.id, project_key: ledger.project_key }, ranked, mode, threshold, total,
      maxBytes, seedTokens, overlapReader(db, anchors), resolveCanonical, true);
  }).deferred();
}

export interface AttachmentSearchOwner { ledger_id: string; kind: "ledger" | "bug" | "item"; record_id?: string }
export interface SearchAttachmentsArgs {
  ledger_ids: string[]; query?: string; hash?: string; role?: string; language?: string;
  browse?: boolean; created_since?: string; created_by?: string;
  owner?: AttachmentSearchOwner; limit?: number; cursor?: string; max_bytes?: number;
}
interface AttachmentMetadata {
  attachment_id: string; ledger_id: string; subject_kind: "ledger" | "bug" | "item"; subject_id: string;
  name: string; hash: string; char_length: number; byte_length: number; created_at: string; created_by: string;
  metadata?: AttachmentMetadataInput;
}
type StoredAttachmentMetadata = Omit<AttachmentMetadata, "metadata"> & { metadata_json: unknown };
export function searchAttachments(db: Db, args: SearchAttachmentsArgs) {
  const selected = ledgerSelection(args.ledger_ids);
  const limit = discoveryLimit(args.limit, 100, 500);
  const maxBytes = compactMaxBytes(args.max_bytes);
  if (args.query !== undefined && (typeof args.query !== "string" || !args.query.trim() || args.query.length > MAX_FIELD_CHARS)) {
    throw new LedgerError(`query must be a nonblank attachment name substring of at most ${MAX_FIELD_CHARS} characters.`, { code: "INVALID_FILTER", field: "query" });
  }
  if (args.query !== undefined) assertWellFormedText(args.query, "query");
  const query = args.query?.toLowerCase();
  if (query !== undefined) registerTextContains(db);
  const contentHash = args.hash === undefined ? undefined : normalizeAttachmentHash(args.hash, "hash");
  const role = args.role === undefined ? undefined : attachmentMetadataLabel(args.role, "role");
  const language = args.language === undefined ? undefined : attachmentMetadataLabel(args.language, "language");
  const since = args.created_since === undefined ? undefined : queryTimestamp(args.created_since, "created_since");
  const creator = args.created_by;
  if (creator !== undefined && (typeof creator !== "string" || !creator.trim() || creator.length > MAX_FIELD_CHARS)) {
    throw new LedgerError("Use a nonblank actor ID.", { code: "INVALID_FILTER", field: "created_by" });
  }
  if (creator !== undefined) assertWellFormedText(creator, "created_by");
  if (query === undefined && contentHash === undefined && role === undefined && since === undefined && creator === undefined && args.browse !== true) {
    throw new LedgerError("Provide query, hash, role, created_since or created_by, or set browse=true.", { code: "INVALID_FILTER", field: "query" });
  }
  const owner = args.owner;
  if (owner !== undefined && (!owner || typeof owner !== "object" || Array.isArray(owner)
    || typeof owner.ledger_id !== "string" || !owner.ledger_id.trim()
    || !["ledger", "bug", "item"].includes(owner.kind)
    || (owner.kind !== "ledger" && (typeof owner.record_id !== "string" || (owner.kind === "bug" && !owner.record_id.trim())))
    || (owner.kind === "ledger" && owner.record_id !== undefined && owner.record_id !== owner.ledger_id))) {
    throw new LedgerError("owner must specify a ledger_id, kind, and record_id for a bug or item.", {
      code: "INVALID_ATTACHMENT_OWNER", field: "owner",
    });
  }
  if (owner && !selected.includes(owner.ledger_id)) {
    throw new LedgerError("The attachment owner must belong to the selected ledgers.", { code: "ATTACHMENT_OWNER_MISMATCH", field: "owner" });
  }
  return db.transaction(() => {
    requireSelectedLedgers(db, selected);
    let bugOwnerId: string | undefined, bugOwnerSeq: number | undefined;
    if (owner?.kind === "bug") {
      try { bugOwnerSeq = requireBug(db, owner.ledger_id, owner.record_id!).seq; bugOwnerId = formatBugId(bugOwnerSeq); }
      catch (error) {
        if (error instanceof LedgerError && ["BUG_NOT_FOUND", "BUG_MOVED", "BUG_WRONG_LEDGER", "INVALID_BUG_ID"].includes(error.code)) error.field = "owner.record_id";
        throw error;
      }
    }
    const subject = owner ? { ledger_id: owner.ledger_id, kind: owner.kind,
      id: owner.kind === "bug" ? bugOwnerId! : owner.kind === "ledger" ? owner.ledger_id : owner.record_id! } : undefined;
    const scope = compactScope({ ledger_ids: selected, query: query ?? null, hash: contentHash ?? null,
      role: role ?? null, language: language ?? null, owner: subject ?? null, since, creator, browse: args.browse || undefined });
    // Do not join live items: attachments survive removal of their item owner.
    // Project public bug IDs only for page rows, using indexed owner lookups.
    const metadataColumns = `a.id AS attachment_id,a.ledger_id,a.subject_kind,a.subject_id,
      a.name,a.content_hash AS hash,a.char_length,a.byte_length,a.created_at,a.created_by,a.metadata_json`;
    const rows = db.prepare(`SELECT ${metadataColumns} FROM attachments a
      WHERE a.ledger_id IN (${selected.map(() => "?").join(",")})
      ${subject ? `AND a.ledger_id=? AND a.subject_kind=? AND ${subject.kind === "bug" ? "ledger_attachment_bug_seq(a.subject_id)=?" : "a.subject_id=?"}` : ""}
      ${creator === undefined ? "" : "AND a.created_by COLLATE BINARY=?"}
      ${since === undefined ? "" : "AND ledger_timestamp_millis(a.created_at,'created_at',a.ledger_id,a.id)>=?"}
      ${contentHash === undefined ? "" : "AND a.content_hash=?"}
      ${query === undefined ? "" : "AND (typeof(a.name)<>'text' OR ledger_text_contains(a.name,?)=1)"}
      ${role === undefined ? "" : "AND CASE WHEN json_valid(a.metadata_json) THEN json_extract(a.metadata_json,'$.role') END=?"}
      ${language === undefined ? "" : "AND CASE WHEN json_valid(a.metadata_json) THEN json_extract(a.metadata_json,'$.language') END=?"} ORDER BY a.id`);
    const params = [...selected, ...(subject ? [subject.ledger_id, subject.kind, subject.kind === "bug" ? bugOwnerSeq! : subject.id] : []),
      ...(creator === undefined ? [] : [creator]), ...(since === undefined ? [] : [Date.parse(since)]),
      ...(contentHash === undefined ? [] : [contentHash]), ...(query === undefined ? [] : [query]),
      ...(role === undefined ? [] : [role]), ...(language === undefined ? [] : [language])];
    const storedFault = (field: string): never => { throw new LedgerError("Invalid stored attachment metadata.", {
      code: "INVALID_STORED_DATA", field,
    }); };
    const start = decodeCompactCursor(args.cursor, "search_attachments", scope, Number.MAX_SAFE_INTEGER);
    const pageIds: string[] = [];
    const hash = createHash("sha256");
    let total = 0;
    for (const row of rows.iterate(...params) as IterableIterator<StoredAttachmentMetadata>) {
      if (query !== undefined && typeof row.name !== "string") storedFault("name");
      hash.update(JSON.stringify(row)).update("\n");
      if (total >= start && pageIds.length < limit) {
        pageIds.push(row.attachment_id);
      }
      total++;
    }
    const fingerprint = hash.digest("hex");
    decodeCompactCursor(args.cursor, "search_attachments", scope, Number.MAX_SAFE_INTEGER, fingerprint);
    if (args.cursor !== undefined && (start < 1 || start >= total)) throw new LedgerError("The cursor position is outside this attachment search.", {
      code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
    });
    // The required fingerprint scan retains only page IDs. All packing passes
    // reread that bounded window instead of traversing the campaign again.
    const malformedIds = pageIds.some(id => typeof id !== "string" || !id);
    const pageRows = db.prepare(`SELECT ${metadataColumns} FROM attachments a
      WHERE ${malformedIds ? "a.id IS ?" : pageIds.length ? `a.id IN (${pageIds.map(() => "?").join(",")})` : "0"} ORDER BY a.id`);
    function* pageMetadata(): IterableIterator<StoredAttachmentMetadata> {
      // Defer malformed identity errors until projection reaches that row,
      // preserving healthy prefixes and stale-cursor error precedence.
      if (malformedIds) {
        for (const id of pageIds) yield pageRows.get(id) as StoredAttachmentMetadata;
      } else yield* pageRows.iterate(...pageIds) as IterableIterator<StoredAttachmentMetadata>;
    }
    type AttachmentResult = Partial<AttachmentMetadata> & Pick<AttachmentMetadata, "attachment_id" | "ledger_id" | "subject_kind" | "subject_id" | "hash"> & { truncated?: boolean };
    const attachments: AttachmentResult[] = [];
    let next = start;
    const result = (page = attachments, end = next) => ({ total, returned: page.length,
      next_cursor: end < total ? encodeCompactCursor("search_attachments", scope, end, fingerprint) : null,
      truncated: end < total || page.some(row => row.truncated), budget_scope: "result_data" as const, max_bytes: maxBytes, attachments: page });
    const pageBytes = makeCompactPageSizer("attachments");
    const finish = (page = attachments, end = next) => {
      const finished = result(page, end);
      if (compactJsonBytes(finished) > maxBytes) budgetError();
      return finished;
    };
    const publicOwners = new Map<string, string>();
    let readOwner: ReturnType<typeof compactBugReader> | undefined;
    const publicMetadata = (stored: StoredAttachmentMetadata): AttachmentMetadata => {
      const { metadata_json, ...row } = stored;
      const producerMetadata = readAttachmentMetadata(metadata_json);
      const metadata = { ...row, ...(producerMetadata === undefined ? {} : { metadata: producerMetadata }) };
      if (typeof row.attachment_id !== "string" || !row.attachment_id) storedFault("attachment_id");
      if (typeof row.name !== "string") storedFault("name");
      if (typeof row.subject_id !== "string" || (row.subject_kind !== "item" && !row.subject_id) || !["ledger", "bug", "item"].includes(row.subject_kind)) storedFault("subject_id");
      if (!Number.isSafeInteger(row.char_length) || row.char_length < 0) storedFault("char_length");
      if (!Number.isSafeInteger(row.byte_length) || row.byte_length < 0) storedFault("byte_length");
      if (typeof row.hash !== "string" || !/^[a-f0-9]{64}$/.test(row.hash)) storedFault("hash");
      if (typeof row.created_at !== "string" || typeof row.created_by !== "string") storedFault("created_at");
      if (row.subject_kind === "ledger" && row.subject_id !== row.ledger_id) storedFault("subject_id");
      if (row.subject_kind !== "bug") return metadata;
      const key = JSON.stringify([row.ledger_id, row.subject_id]);
      let subjectId = publicOwners.get(key);
      if (subjectId === undefined) {
        let seq: number;
        try { seq = parseBugId(row.subject_id); } catch { storedFault("subject_id"); }
        const ownerRecord = (readOwner ??= compactBugReader(db, []))(row.ledger_id, seq!);
        if (!ownerRecord) return storedFault("subject_id");
        subjectId = ownerRecord.bug_id; publicOwners.set(key, subjectId);
      }
      return { ...metadata, subject_id: subjectId };
    };
    const stub = (metadata: AttachmentMetadata): AttachmentResult => ({
      attachment_id: metadata.attachment_id, ledger_id: metadata.ledger_id,
      subject_kind: metadata.subject_kind, subject_id: metadata.subject_id, hash: metadata.hash,
      char_length: metadata.char_length, byte_length: metadata.byte_length, truncated: true,
    });
    const terminalStubPage = () => {
      if (total - start > limit) budgetError();
      const tail: AttachmentResult[] = [];
      if (pageBytes(result(tail, total)) > maxBytes) budgetError();
      for (const row of pageMetadata()) {
        tail.push(stub(publicMetadata(row)));
        if (pageBytes(result(tail, total)) > maxBytes) budgetError();
      }
      // Upgrade in a second pass so large names never accumulate in memory.
      let index = 0;
      for (const row of pageMetadata()) {
        const before = tail[index];
        tail[index] = publicMetadata(row);
        if (pageBytes(result(tail, total)) > maxBytes) tail[index] = before;
        index++;
      }
      return finish(tail, total);
    };
    // A terminal page has no cursor. Its complete contents can fit even when an
    // intermediate prefix with a continuation would exceed the same byte cap.
    if (total - start <= limit) {
      const terminal: AttachmentResult[] = [];
      for (const row of pageMetadata()) {
        terminal.push(publicMetadata(row));
        if (pageBytes(result(terminal, total)) > maxBytes) break;
      }
      if (terminal.length === total - start && pageBytes(result(terminal, total)) <= maxBytes) return finish(terminal, total);
    }
    if (pageBytes(result()) > maxBytes) return terminalStubPage();
    for (const row of pageMetadata()) {
      if (attachments.length === limit) break;
      const metadata = publicMetadata(row);
      attachments.push(metadata); next++;
      if (pageBytes(result()) <= maxBytes) continue;
      if (attachments.length > 1 && pageBytes(result([metadata])) <= maxBytes) {
        attachments.pop(); next--; break;
      }
      attachments[attachments.length - 1] = stub(metadata);
      if (pageBytes(result()) <= maxBytes) continue;
      attachments.pop(); next--;
      break;
    }
    if (attachments.length === 0 && next < total) return terminalStubPage();
    return finish();
  }).deferred();
}
