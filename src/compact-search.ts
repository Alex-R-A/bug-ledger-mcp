import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import { bugSearchMatches, makeCanonicalResolver, normalizeBugSearch, type BugSearchDetails, type BugSearchArgs } from "./ops.js";
import {
  compactJsonBytes, compactMaxBytes, compactScope, decodeCompactCursor, encodeCompactCursor, makeCompactPageSizer,
  compactBugReader, compactEvidenceReader, compactTextChars, validateCompactFields, type CompactBugField, type CompactBugRecord,
} from "./compact-reads.js";
import { LedgerError } from "./util.js";

export type CompactSearchBug = ({ kind: "record"; matched_queries?: string[] } & BugSearchDetails & CompactBugRecord)
  | { kind: "truncated"; ledger_id: string; bug_id: string; revision: number };
export interface CompactSearchArgs extends BugSearchArgs { fields?: CompactBugField[]; max_chars_per_field?: number; max_bytes?: number }

export function searchCompactBugs(db: Db, args: CompactSearchArgs) {
  // Path-filter canonicalization deliberately retains the normal search behavior.
  const normalized = normalizeBugSearch(args, db);
  const fields = validateCompactFields(args.fields), maxBytes = compactMaxBytes(args.max_bytes);
  // Default search results gain triage cues; explicit projections stay exact.
  const outputFields: CompactBugField[] = args.fields === undefined ? [...fields, "actionable", "self_verified"] : fields;
  const maxChars = compactTextChars(outputFields, args.max_chars_per_field);
  return db.transaction(() => {
    const resolveCanonical = fields.includes("duplicate_of") ? makeCanonicalResolver(db) : undefined;
    const search = bugSearchMatches(db, normalized, true);
    // Older cursors did not distinguish the default projection from an explicit
    // ten-field projection. They must restart rather than silently change shape.
    const scope = compactScope({ projection_version: 2, filters: JSON.parse(search.scope), fields: outputFields }), tool = "search_bugs:compact";
    const hash = createHash("sha256");
    let total = 0;
    // Decode position syntax before scanning, then check membership afterward.
    const start = decodeCompactCursor(args.cursor, tool, scope);
    const keys: { ledger_id: string; seq: number; matched_queries?: string[]; details?: BugSearchDetails }[] = [];
    for (const row of search.rows()) {
      hash.update(JSON.stringify([row.ledger_id, row.seq])).update("\n");
      if (total >= start && keys.length < normalized.limit) keys.push({ ledger_id: row.ledger_id, seq: row.seq, details: row.details, ...(row.matched_queries ? { matched_queries: row.matched_queries } : {}) });
      total++;
    }
    const fingerprint = hash.digest("hex");
    decodeCompactCursor(args.cursor, tool, scope, total, fingerprint);
    const page = (bugs: CompactSearchBug[], next: number) => ({
      view: "compact" as const, total, ...search.textTotals(), returned: bugs.length, bugs,
      next_cursor: next < total ? encodeCompactCursor(tool, scope, next, fingerprint) : null,
      budget_scope: "result_data" as const, max_bytes: maxBytes,
    });
    const counts = outputFields.includes("evidence_counts") ? compactEvidenceReader(db, keys) : undefined;
    const readBug = compactBugReader(db, outputFields, resolveCanonical, counts, maxChars);
    const hydrate = ({ matched_queries, details, ...key }: typeof keys[number]) => {
      const record = readBug(key.ledger_id, key.seq);
      if (!record) throw new LedgerError("A matching bug is missing from its read snapshot.", { code: "INVALID_STORED_DATA" });
      return { ...record, ...details, ...(matched_queries === undefined ? {} : { matched_queries }) };
    };
    const pageBytes = makeCompactPageSizer("bugs");
    const fits = (bugs: CompactSearchBug[], next: number) => pageBytes(page(bugs, next)) <= maxBytes;
    const tooSmall = (): never => { throw new LedgerError("max_bytes cannot fit a complete search identity and continuation.", {
      code: "BUDGET_TOO_SMALL", field: "max_bytes",
    }); };
    const finish = (bugs: CompactSearchBug[], next: number) => {
      const result = page(bugs, next);
      if (compactJsonBytes(result) > maxBytes) tooSmall();
      return result;
    };
    // A completed tail has no cursor. It can fit even when an intermediate
    // page cannot. Only inspect that bounded tail after ordinary packing fails.
    const terminalPage = () => {
      if (start + keys.length !== total) tooSmall();
      const records = keys.map(key => {
        return hydrate(key);
      });
      const tail: CompactSearchBug[] = records.map(record => {
        const full: CompactSearchBug = { kind: "record", ...record };
        const stub: CompactSearchBug = { kind: "truncated", ledger_id: record.ledger_id, bug_id: record.bug_id, revision: record.revision };
        return compactJsonBytes(full) <= compactJsonBytes(stub) ? full : stub;
      });
      if (!fits(tail, total)) tooSmall();
      for (const [index, record] of records.entries()) {
        const before = tail[index];
        tail[index] = { kind: "record", ...record };
        if (!fits(tail, total)) tail[index] = before;
      }
      return finish(tail, total);
    };
    const bugs: CompactSearchBug[] = [];
    let next = start;
    for (const key of keys) {
      const record = hydrate(key);
      let result: CompactSearchBug = { kind: "record", ...record };
      if (!fits([...bugs, result], next + 1)) {
        if (fits([result], next + 1)) break;
        result = { kind: "truncated", ledger_id: record.ledger_id, bug_id: record.bug_id, revision: record.revision };
        if (!fits([...bugs, result], next + 1)) { if (bugs.length === 0) return terminalPage(); break; }
      }
      bugs.push(result); next++;
    }
    if (!fits(bugs, next)) tooSmall();
    if (bugs.length === 0 && next < total) tooSmall();
    return finish(bugs, next);
  }).deferred();
}
