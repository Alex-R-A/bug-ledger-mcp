import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import { encodeBoundedCursor } from "./cursors.js";
import { bugEvidenceCounts, duplicateEvidenceReader, makeCanonicalResolver, SEARCH_PROSE_FIELDS } from "./ops.js";
import { canonicalReference, isBugReference, isCanonicalPublicBugId, normalizeBugPrefix, resolveBugSeq } from "./identity.js";
import { chunkEnd, formatBugId, LedgerError, MAX_FIELD_CHARS, maxFieldChars, parseBugId, parseJsonArray, parseStoredJson, RESOLUTIONS, SEVERITIES, storedValueText, VERDICTS } from "./util.js";

const DEFAULT_COMPACT_MAX_BYTES = 16_384;
export const COMPACT_MAX_BYTES = 1_048_576;
const DEFAULT_COMPACT_BUG_FIELDS = ["title", "severity", "verdict", "resolution", "duplicate_of", "assigned_to", "work_state", "blocking_reason", "commit_hash", "locations"] as const;
export const COMPACT_BUG_FIELDS = [...DEFAULT_COMPACT_BUG_FIELDS, "tags", "reporter_actor", "created_at", "actionable", "self_verified", "confidence", "categories", "evidence_counts", "duplicate_evidence", ...SEARCH_PROSE_FIELDS] as const;
export type CompactBugField = typeof COMPACT_BUG_FIELDS[number];
type ReportText = typeof SEARCH_PROSE_FIELDS[number];
/** Report text can be long, so each value is cut. At this default 88-100% of stored values, by field, came back whole. */
export const DEFAULT_COMPACT_FIELD_CHARS = 1000;
const isReportText = (field: string): field is ReportText => (SEARCH_PROSE_FIELDS as readonly string[]).includes(field);
export type QualifiedBugId = { ledger_id: string; bug_id: string };
export type CompactBugRecord = QualifiedBugId & { revision: number } & Partial<{
  title: string; severity: string; confidence: string; categories: string[]; verdict: string; resolution: string; duplicate_of: QualifiedBugId | null;
  duplicate_evidence: ReturnType<ReturnType<typeof duplicateEvidenceReader>>;
  actionable: boolean; self_verified: boolean; evidence_counts: ReturnType<typeof bugEvidenceCounts>;
  assigned_to: string | null; work_state: string | null; blocking_reason: string | null; commit_hash: string | null;
  locations: string[]; tags: string[]; reporter_actor: string; created_at: string;
  note_count: number; cut_fields: { field: ReportText; length: number; next_offset: number; hash: string }[];
}> & Partial<Record<ReportText, string | null>>;
export type CompactLookupCode = "LEDGER_NOT_FOUND" | "BUG_NOT_FOUND" | "BUG_MOVED" | "BUG_WRONG_LEDGER" | "INVALID_BUG_ID";
export type CompactBugOutcome =
  | ({ kind: "record"; input_index: number } & CompactBugRecord)
  | { kind: "lookup_error"; input_index: number; code: CompactLookupCode; current_ledger_id?: string; current_bug_id?: string; current_locator_omitted?: true }
  | { kind: "truncated"; input_index: number; ledger_id?: string; bug_id?: string; revision?: number };
export type CompactBugPage = { outcomes: CompactBugOutcome[]; next_cursor: string | null; budget_scope: "result_data"; max_bytes: number };
export interface CompactBugsArgs { references: QualifiedBugId[]; fields?: CompactBugField[]; max_chars_per_field?: number; cursor?: string; max_bytes?: number }

export function compactMaxBytes(value: number | undefined): number {
  const bytes = value === undefined ? DEFAULT_COMPACT_MAX_BYTES : value;
  if (!Number.isSafeInteger(bytes) || bytes < 1) {
    throw new LedgerError("max_bytes must be a positive safe integer.", { code: "INVALID_MAX_BYTES", field: "max_bytes" });
  }
  return Math.min(bytes, COMPACT_MAX_BYTES);
}

export function compactJsonBytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
// Items are immutable once projected; packing replaces items rather than mutating them.
export function makeCompactPageSizer(arrayField: string): (page: Record<string, unknown>) => number {
  const sizes = new WeakMap<object, number>();
  return page => {
    const items = page[arrayField] as object[];
    let bytes = compactJsonBytes({ ...page, [arrayField]: [] }) + Math.max(0, items.length - 1);
    for (const item of items) {
      let size = sizes.get(item);
      if (size === undefined) { size = compactJsonBytes(item); sizes.set(item, size); }
      bytes += size;
    }
    return bytes;
  };
}
export function compactScope(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

export function validateCompactFields(value: readonly CompactBugField[] | undefined): CompactBugField[] {
  if (value === undefined) return [...DEFAULT_COMPACT_BUG_FIELDS];
  if (!Array.isArray(value) || value.length > COMPACT_BUG_FIELDS.length || Array.from(value).some(field => !COMPACT_BUG_FIELDS.includes(field))) {
    throw new LedgerError("fields contains an unsupported name. Use only the names listed in allowed.", { code: "INVALID_FIELDS", field: "fields", allowed: [...COMPACT_BUG_FIELDS] });
  }
  return COMPACT_BUG_FIELDS.filter(field => value.includes(field));
}

/** The cut length for report text, or undefined when no report text was selected. */
export function compactTextChars(fields: readonly CompactBugField[], value: number | undefined): number | undefined {
  if (fields.some(isReportText)) return maxFieldChars(value, "max_chars_per_field", DEFAULT_COMPACT_FIELD_CHARS);
  if (value === undefined) return;
  throw new LedgerError("max_chars_per_field only cuts report text. Name a text field such as failure in fields, or omit max_chars_per_field.", {
    code: "INVALID_FIELDS", field: "max_chars_per_field", allowed: [...SEARCH_PROSE_FIELDS],
  });
}

export function encodeCompactCursor(tool: string, scope: string, next: number, fingerprint?: string): string {
  return encodeBoundedCursor({ version: 1, tool, scope, next, ...(fingerprint === undefined ? {} : { fingerprint }) }, 512);
}

export function decodeCompactCursor(cursor: string | undefined, tool: string, scope: string, total?: number, fingerprint?: string): number {
  if (cursor === undefined) return 0;
  let parsed: { version?: unknown; tool?: unknown; scope?: unknown; next?: unknown; fingerprint?: unknown };
  try {
    if (typeof cursor !== "string" || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error();
    parsed = JSON.parse(bytes.toString("utf8"));
    if (!parsed || parsed.version !== 1 || typeof parsed.tool !== "string" || typeof parsed.scope !== "string"
      || !/^[a-f0-9]{64}$/.test(parsed.scope) || !Number.isSafeInteger(parsed.next) || (parsed.next as number) < 0) throw new Error();
  } catch {
    throw new LedgerError("Invalid compact continuation cursor.", { code: "INVALID_CURSOR", field: "cursor" });
  }
  if (parsed.tool !== tool || parsed.scope !== scope) {
    throw new LedgerError("The cursor belongs to a different request. Repeat every original argument with it, or restart without a cursor.", { code: "CURSOR_MISMATCH", field: "cursor" });
  }
  if (fingerprint !== undefined) {
    if (typeof parsed.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(parsed.fingerprint)) {
      throw new LedgerError("Invalid compact continuation fingerprint.", { code: "INVALID_CURSOR", field: "cursor" });
    }
    if (parsed.fingerprint !== fingerprint) {
      throw new LedgerError("The matching compact records changed.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" });
    }
  }
  // Membership readers only know the total after scanning. A changed
  // fingerprint takes precedence if a valid position has disappeared.
  if (total !== undefined && (parsed.next === 0 || (parsed.next as number) >= total)) {
    throw new LedgerError("Invalid compact continuation position. Restart without a cursor.", {
      code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh",
    });
  }
  return parsed.next as number;
}

function storedFault(field: string): never {
  throw new LedgerError("Invalid stored compact metadata.", { code: "INVALID_STORED_DATA", field });
}
function storedId(seq: unknown, publicId: unknown): string {
  if (!Number.isSafeInteger(seq) || (seq as number) < 1) storedFault("seq");
  if (publicId !== null && (typeof publicId !== "string" || !isCanonicalPublicBugId(publicId))) storedFault("public_id");
  return publicId === null ? formatBugId(seq as number) : publicId as string;
}

const COMPACT_BUG_PROJECTIONS: Partial<Record<CompactBugField, string>> = {
  duplicate_of: "duplicate_of_uid",
  actionable: "(resolution='open' AND duplicate_of_uid IS NULL AND verdict<>'refuted') AS actionable",
  self_verified: "(verifier_actor IS NOT NULL AND verifier_actor COLLATE BINARY=reporter_actor) AS self_verified",
};

type AttachmentCounts = (ledgerId: string, seq: number) => ReturnType<typeof bugEvidenceCounts>;

// Read each hydrated ledger once and retain only the bounded page's counts.
// Prefixed IDs survive a move, so their numeric suffix is not a local sequence.
export function compactEvidenceReader(db: Db, keys: readonly (QualifiedBugId | { ledger_id: string; seq: number })[]): AttachmentCounts | undefined {
  if (keys.length < 2) return;
  const counts = new Map<string, Map<number, number>>();
  const notes = db.prepare("SELECT count(*) FROM bug_notes WHERE ledger_id=? AND bug_seq=?").pluck();
  return (ledgerId, seq) => {
    let bySeq = counts.get(ledgerId);
    if (!bySeq) {
      const wanted = new Set<number>([seq]), publicIds: string[] = [];
      for (const key of keys) {
        if (key.ledger_id !== ledgerId) continue;
        if ("seq" in key) wanted.add(key.seq);
        else {
          const ref = canonicalReference(key.bug_id);
          if (ref.seq === undefined) publicIds.push(ref.id);
          else wanted.add(ref.seq);
        }
      }
      if (publicIds.length) {
        const local = db.prepare(`SELECT seq FROM bugs WHERE ledger_id=? AND public_id IN (${publicIds.map(() => "?")})`).pluck();
        for (const value of local.iterate(ledgerId, ...publicIds) as Iterable<number>) wanted.add(value);
      }
      bySeq = new Map();
      const rows = db.prepare(`SELECT ledger_attachment_bug_seq(subject_id),count(*) FROM attachments
        WHERE ledger_id=? AND subject_kind='bug' AND ledger_attachment_bug_seq(subject_id) IN (${[...wanted].map(() => "?")}) GROUP BY 1`);
      for (const [id, n] of rows.raw().iterate(ledgerId, ...wanted) as Iterable<[number, number]>) bySeq.set(id, n);
      counts.set(ledgerId, bySeq);
    }
    return { notes: notes.get(ledgerId, seq) as number, attachments: bySeq.get(seq) ?? 0 };
  };
}

// The caller owns the page snapshot. Projection selects only the requested columns.
export function compactBugReader(db: Db, fields: readonly CompactBugField[], resolveCanonical?: ReturnType<typeof makeCanonicalResolver>, counts?: AttachmentCounts, maxChars = DEFAULT_COMPACT_FIELD_CHARS) {
  const group = fields.includes("duplicate_evidence") ? duplicateEvidenceReader(db) : undefined;
  const columns = ["seq", "public_id", "revision", ...(group ? ["uid"] : []),
    ...fields.filter(field => field !== "locations" && field !== "evidence_counts" && field !== "duplicate_evidence").map(field => COMPACT_BUG_PROJECTIONS[field] ?? field)];
  const metadata = db.prepare<[string, number], Record<string, unknown>>(`SELECT ${columns.join(", ")} FROM bugs WHERE ledger_id=? AND seq=?`);
  const paths = fields.includes("locations") ? db.prepare<[string, number], { path: unknown }>(
    "SELECT path FROM bug_locations WHERE ledger_id=? AND bug_seq=? ORDER BY idx",
  ) : undefined;
  // Notes correct a report without changing its text or revision, so its text alone never shows that they exist.
  const notes = fields.some(isReportText) ? db.prepare<[string, number], number>("SELECT count(*) FROM bug_notes WHERE ledger_id=? AND bug_seq=?").pluck() : undefined;
  return (ledgerId: string, seq: number): CompactBugRecord | undefined => {
    const row = metadata.get(ledgerId, seq);
    if (!row) return undefined;
    const bugId = storedId(row.seq, row.public_id);
    if (!Number.isSafeInteger(row.revision) || (row.revision as number) < 1) storedFault("revision");
    const result: CompactBugRecord = { ledger_id: ledgerId, bug_id: bugId, revision: row.revision as number };
    const cut: NonNullable<CompactBugRecord["cut_fields"]> = [];
    for (const field of fields) {
      if (field === "duplicate_evidence") {
        result.duplicate_evidence = group!(row.uid as string);
      } else if (field === "evidence_counts") {
        result.evidence_counts = counts ? counts(ledgerId, seq) : bugEvidenceCounts(db, ledgerId, seq);
      } else if (field === "locations") {
        const locations = paths!.all(ledgerId, seq);
        result.locations = locations.map(location => { if (typeof location.path !== "string") storedFault("locations"); return location.path; });
      } else if (field === "tags") {
        if (typeof row.tags !== "string") storedFault("tags");
        result.tags = parseJsonArray(row.tags, "tags");
      } else if (field === "categories") {
        if (typeof row.categories !== "string") storedFault("categories");
        result.categories = parseJsonArray(row.categories, "categories");
      } else if (field === "duplicate_of") {
        if (row.duplicate_of_uid === null) result.duplicate_of = null;
        else {
          if (typeof row.duplicate_of_uid !== "string" || !row.duplicate_of_uid) storedFault("duplicate_of_uid");
          result.duplicate_of = (resolveCanonical ?? makeCanonicalResolver(db))(row.duplicate_of_uid as string).ref;
        }
      } else if (field === "actionable" || field === "self_verified") {
        const value = row[field];
        if (value !== 0 && value !== 1) storedFault(field);
        result[field] = value === 1;
      } else if (isReportText(field)) {
        const stored = row[field];
        if (stored === null) { result[field] = null; continue; }
        if (typeof stored !== "string") storedFault(field);
        const identity = { ledger_id: ledgerId, bug_id: bugId };
        const { displayed, hash } = storedValueText(field === "reproduction" ? parseStoredJson(stored, field, identity) : stored, field, identity);
        const end = chunkEnd(displayed, 0, maxChars);
        result[field] = displayed.slice(0, end);
        if (end < displayed.length) cut.push({ field, length: displayed.length, next_offset: end, hash });
      } else {
        const value = row[field];
        const nullable = ["assigned_to", "work_state", "blocking_reason", "commit_hash"].includes(field);
        if (typeof value !== "string" && !(nullable && value === null)) storedFault(field);
        if (field === "severity" && !SEVERITIES.includes(value as typeof SEVERITIES[number])) storedFault(field);
        if (field === "verdict" && !VERDICTS.includes(value as typeof VERDICTS[number])) storedFault(field);
        if (field === "resolution" && !RESOLUTIONS.includes(value as typeof RESOLUTIONS[number])) storedFault(field);
        (result as Record<string, unknown>)[field] = value;
      }
    }
    if (notes) result.note_count = notes.get(ledgerId, seq);
    if (cut.length > 0) result.cut_fields = cut;
    return result;
  };
}

function normalizedReference(value: string): string {
  const match = /^B-(.+)-(\d+)$/i.exec(value.trim());
  return match ? `B-${normalizeBugPrefix(match[1])}-${String(parseBugId(match[2])).padStart(3, "0")}` : formatBugId(parseBugId(value));
}

function validateReferences(references: QualifiedBugId[]): QualifiedBugId[] {
  if (!Array.isArray(references) || references.length < 1 || references.length > 100) {
    throw new LedgerError("references must contain between 1 and 100 qualified bug addresses.", { code: "INVALID_REFERENCES", field: "references" });
  }
  return Array.from(references, (reference, index) => {
    if (!reference || typeof reference !== "object" || Array.isArray(reference) || typeof reference.ledger_id !== "string"
      || !reference.ledger_id.trim() || reference.ledger_id.length > MAX_FIELD_CHARS || typeof reference.bug_id !== "string" || reference.bug_id.length > MAX_FIELD_CHARS) {
      throw new LedgerError("Each reference requires bounded ledger_id and bug_id strings.", { code: "INVALID_REFERENCES", field: "references", extra: { index } });
    }
    if (!isBugReference(reference.bug_id)) {
      throw new LedgerError("Invalid bug reference syntax.", { code: "INVALID_BUG_ID", field: "bug_id", extra: { index } });
    }
    return { ledger_id: reference.ledger_id, bug_id: normalizedReference(reference.bug_id) };
  });
}

export function getCompactBugs(db: Db, args: CompactBugsArgs): CompactBugPage {
  const references = validateReferences(args?.references);
  const fields = validateCompactFields(args.fields), maxBytes = compactMaxBytes(args.max_bytes);
  const maxChars = compactTextChars(fields, args.max_chars_per_field);
  const scope = compactScope({ references, fields }), tool = "get_compact_bugs";
  const start = decodeCompactCursor(args.cursor, tool, scope, references.length);
  const page = (outcomes: CompactBugOutcome[], next: number): CompactBugPage => ({
    outcomes, next_cursor: next < references.length ? encodeCompactCursor(tool, scope, next) : null, budget_scope: "result_data", max_bytes: maxBytes,
  });
  const pageBytes = makeCompactPageSizer("outcomes");
  const fits = (outcomes: CompactBugOutcome[], next: number): boolean => pageBytes(page(outcomes, next)) <= maxBytes;
  const tooSmall = (): never => { throw new LedgerError("max_bytes is too small to return even one record. Increase max_bytes.", { code: "BUDGET_TOO_SMALL", field: "max_bytes" }); };
  const finish = (outcomes: CompactBugOutcome[], next: number): CompactBugPage => {
    const result = page(outcomes, next);
    if (compactJsonBytes(result) > maxBytes) tooSmall();
    return result;
  };
  const terminalOnly = !fits([{ kind: "truncated", input_index: start }], start + 1);
  if (terminalOnly && !fits(references.slice(start).map((_, index) => ({ kind: "truncated", input_index: start + index })), references.length)) tooSmall();
  return db.transaction(() => {
    const resolveCanonical = fields.includes("duplicate_of") ? makeCanonicalResolver(db) : undefined;
    const counts = fields.includes("evidence_counts") ? compactEvidenceReader(db, references.slice(start)) : undefined;
    const ledgers = db.prepare("SELECT id FROM ledgers WHERE id=?");
    const readBug = compactBugReader(db, fields, resolveCanonical, counts, maxChars);
    function lookupOutcome(reference: QualifiedBugId, index: number): CompactBugOutcome {
      try {
        if (!ledgers.get(reference.ledger_id)) return { kind: "lookup_error", input_index: index, code: "LEDGER_NOT_FOUND" };
        const seq = resolveBugSeq(db, reference.ledger_id, reference.bug_id);
        const record = readBug(reference.ledger_id, seq);
        return record ? { kind: "record", input_index: index, ...record } : { kind: "lookup_error", input_index: index, code: "BUG_NOT_FOUND" };
      } catch (error) {
        if (!(error instanceof LedgerError) || !["LEDGER_NOT_FOUND", "BUG_NOT_FOUND", "BUG_MOVED", "BUG_WRONG_LEDGER", "INVALID_BUG_ID"].includes(error.code)) throw error;
        const outcome: CompactBugOutcome = { kind: "lookup_error", input_index: index, code: error.code as CompactLookupCode };
        if (error.code === "BUG_MOVED" || error.code === "BUG_WRONG_LEDGER") {
          if (typeof error.extra?.current_ledger_id === "string" && typeof error.extra?.current_bug_id === "string") {
            outcome.current_ledger_id = error.extra.current_ledger_id;
            outcome.current_bug_id = error.extra.current_bug_id;
          } else outcome.current_locator_omitted = true;
        }
        return outcome;
      }
    }
    // A tiny cap can fit the complete final page while its cursor cannot fit.
    // Read the bounded tail only when even the smallest continuation cannot fit.
    if (terminalOnly) {
      const terminal = references.slice(start).map((reference, index) => lookupOutcome(reference, start + index));
      if (fits(terminal, references.length)) return finish(terminal, references.length);
      for (let index = 0; index < terminal.length; index++) {
        const outcome = terminal[index];
        terminal[index] = outcome.kind === "record"
          ? { kind: "truncated", input_index: outcome.input_index, ledger_id: outcome.ledger_id, bug_id: outcome.bug_id, revision: outcome.revision }
          : outcome.kind === "lookup_error" && (outcome.current_ledger_id !== undefined || outcome.current_bug_id !== undefined)
            ? { kind: "lookup_error", input_index: outcome.input_index, code: outcome.code, current_locator_omitted: true }
            : outcome;
        if (fits(terminal, references.length)) return finish(terminal, references.length);
      }
      for (let index = 0; index < terminal.length; index++) {
        if (terminal[index].kind !== "lookup_error") terminal[index] = { kind: "truncated", input_index: terminal[index].input_index };
        if (fits(terminal, references.length)) return finish(terminal, references.length);
      }
      tooSmall();
    }
    const outcomes: CompactBugOutcome[] = [];
    let next = start;
    for (; next < references.length; next++) {
      let outcome = lookupOutcome(references[next], next);
      if (!fits([...outcomes, outcome], next + 1)) {
        if (fits([outcome], next + 1)) break;
        if (outcome.kind === "lookup_error" && (outcome.current_ledger_id !== undefined || outcome.current_bug_id !== undefined)) {
          outcome = { kind: "lookup_error", input_index: next, code: outcome.code, current_locator_omitted: true };
          if (!fits([...outcomes, outcome], next + 1) && fits([outcome], next + 1)) break;
        }
        if (!fits([...outcomes, outcome], next + 1) && outcome.kind === "record") {
          outcome = { kind: "truncated", input_index: next, ledger_id: outcome.ledger_id, bug_id: outcome.bug_id, revision: outcome.revision };
          if (!fits([...outcomes, outcome], next + 1) && fits([outcome], next + 1)) break;
          if (!fits([...outcomes, outcome], next + 1)) outcome = { kind: "truncated", input_index: next };
        }
        if (!fits([...outcomes, outcome], next + 1)) { if (outcomes.length === 0) tooSmall(); break; }
      }
      outcomes.push(outcome);
    }
    return finish(outcomes, next);
  }).deferred();
}
