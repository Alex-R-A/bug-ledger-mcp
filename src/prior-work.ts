import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Db } from "./db.js";
import type { RecordEndpoint } from "./extended-ops.js";
import { resolveBugRef } from "./identity.js";
import { getLedger, makeCanonicalResolver, missingItem, projectLedgers, TASK_NOTE_ORDER, TASK_NOTE_ROLE, verifiedAttachmentBody } from "./ops.js";
import { compactMaxBytes, compactScope, decodeCompactCursor, encodeCompactCursor, makeCompactPageSizer } from "./compact-reads.js";
import { CREATED_AT_FALLBACK, CREATED_AT_INSTANT, registerTimestampSortKey } from "./timestamps.js";
import { canonicalTags, formatBugId, isDeferredJsonNumber, LedgerError, parseJsonArray, parseStoredJson } from "./util.js";
import { clipEnd, compileQuestions, excerptBounds, WINDOW, type Passage, type Question } from "./prior-evidence.js";
import { textMatcher } from "./text-search.js";

export interface PriorWorkArgs {
  ledger_ids?: string[];
  project_key?: string;
  seed?: RecordEndpoint;
  draft?: string;
  questions?: Question[];
  paths?: string[];
  references?: RecordEndpoint[];
  tags?: string[];
  whole_word?: boolean;
  search_task_notes?: boolean;
  data_mode?: "off" | "values";
  cursor?: string;
  limit?: number;
  max_bytes?: number;
}

const tool = "search_prior_work";
const prose = ["title", "code_path", "invariant", "failure", "evidence", "smallest_safe_fix",
  "false_positive_risk", "possible_duplicate_note", "verdict_rationale", "counter_evidence", "resolution_reason", "blocking_reason"] as const;
type Bug = Record<typeof prose[number], string | null> & {
  ledger_id: string; uid: string; seq: number; public_id: string | null; duplicate_of_uid: string | null;
  revision: number; verdict: string; resolution: string; severity: string; verifier_actor: string | null;
  reporter_actor: string; reproduction: string; tags: string;
};
type Task = { ledger_id: string; list_id: string; id: string; content: string; status: string | null;
  completed_at: string | null; resolution_json: string | null; data_json: string | null; tags: string };
type Note = { note_id: string; text: string; created_at: string; actor: string; attachmentHash?: string };
type Address = RecordEndpoint;
type Target = Address & { state: "selected" | "outside_scope" | "unavailable" | "structural" };
type Link = { relation: "related" | "incoming" | "outgoing" | "duplicate_of" | "duplicate"; target: Target; id?: string };
type Source = { field_path: string[]; value: string; note?: Note; noteIndex?: number };
type Match = { source: Source; passage: Passage };
type Citation = { id: string; field_path: string[]; note_id?: string; ledger_id?: string; name?: string; ambiguous?: boolean };
type Candidate = {
  address: Address; score: number[]; terms: number[]; data: boolean; ordinary: boolean;
  digest: string; proximity: "together" | "scattered" | "single" | "none";
};

function key(a: Address) { return JSON.stringify([a.ledger_id, a.kind, a.record_id]); }
function fail(message: string, field: string, code = "INVALID_FILTER"): never {
  throw new LedgerError(message, { code, field });
}
function compare(a: Candidate, b: Candidate) {
  for (let i = 0; i < a.score.length; i++) if (a.score[i] !== b.score[i]) return b.score[i] - a.score[i];
  for (const field of ["ledger_id", "kind", "record_id"] as const) {
    if (a.address[field] !== b.address[field]) return a.address[field] < b.address[field] ? -1 : 1;
  }
  return 0;
}

function visitText(value: unknown, path: string[], visit: (s: Source) => void) {
  if (typeof value === "string") visit({ field_path: path, value });
  else if (value && typeof value === "object" && !isDeferredJsonNumber(value)) {
    for (const [k, child] of Object.entries(value)) visitText(child, [...path, k], visit);
  }
}

function best(previous: Match | undefined, match: Match) {
  const p = previous?.passage, m = match.passage;
  return !p || m.votes > p.votes || (m.votes === p.votes && m.terms.length > p.terms.length) ? match : previous;
}

function preview({ field_path, value, note }: Source, passage?: Passage) {
  const reader = note ? (note.attachmentHash ? "read_attachment" : "read_bug_note")
    : ["content", "resolution", "data"].includes(field_path[0]) ? "read_list_item_field" : "read_bug_field";
  const offset = passage?.offset ?? 0;
  const end = passage?.end ?? clipEnd(value, Math.min(WINDOW, value.length));
  return { reader, field_path, ...(note ? { note_id: note.note_id, created_at: note.created_at, actor: note.actor } : {}),
    excerpt: value.slice(offset, end), offset, length: value.length, expected_hash: note?.attachmentHash ?? compactScope(value),
    truncated: offset !== 0 || end < value.length, terms: passage?.terms ?? [] };
}

function short(value: string, max = 100) { return value.slice(0, clipEnd(value, Math.min(max, value.length))); }

// Keep the actual JSON labels. A decision may itself be a reference, a scalar
// or an object. Never infer it from the first paragraph of a proposal.
function decision(value: unknown) {
  if (value === null) return null;
  const object = typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const all = JSON.stringify(value);
  const useDecision = all.length > WINDOW && object !== undefined && Object.hasOwn(object, "decision");
  const selected = useDecision ? object!.decision : value;
  const rendered = typeof selected === "string" ? selected : JSON.stringify(selected);
  const keys = Object.keys(object ?? {});
  return { field_path: useDecision ? ["resolution", "decision"] : ["resolution"],
    excerpt: short(rendered, WINDOW), length: rendered.length, expected_hash: compactScope(selected),
    truncated: rendered.length > WINDOW || Boolean(useDecision), keys: keys.slice(0, 12), omitted_keys: Math.max(0, keys.length - 12) };
}

// The stable IDs generated by Ledger are recognizable tokens. An unqualified
// short bug number in prose is never a lookup, even if just one ledger is open.
function* mentions(value: string) {
  const pattern = /(?<![\p{L}\p{N}_-])(?:(L-[a-f0-9]{16})\/)?(I-[a-f0-9]{16}|A-[a-f0-9]{16}|N-[a-f0-9]{32}|B-(?:[A-Za-z][A-Za-z0-9-]{0,31}-)?\d+)(?![\p{L}\p{N}_-])/gu;
  for (const m of value.matchAll(pattern)) {
    yield { id: m[2], ledger_id: m[1], offset: m.index, end: m.index + m[0].length,
      ambiguous: !m[1] && /^B-\d+$/.test(m[2]) };
  }
}

function fileOffset(value: string, path: string) {
  for (let i = value.indexOf(path); i >= 0; i = value.indexOf(path, i + 1)) {
    const left = value.slice(0, i), right = value.slice(i + path.length);
    if (/[\p{L}\p{N}_.-]$/u.test(left) || (path.includes("/") && left.endsWith("/"))) continue;
    if (!/^[\p{L}\p{N}_/-]|^\.[\p{L}\p{N}_.-]/u.test(right)) return i;
  }
  return -1;
}

function readers(db: Db, selected: Set<string>, data: boolean) {
  // The read snapshot keeps these emptiness checks valid for this page only.
  const present = db.prepare(`SELECT EXISTS(SELECT 1 FROM record_links) AS links,
    EXISTS(SELECT 1 FROM bug_references) AS refs, EXISTS(SELECT 1 FROM bug_notes) AS notes,
    EXISTS(SELECT 1 FROM attachments) AS attachments`).get() as Record<string, number>;
  const bugSql = "SELECT ledger_id,uid,seq,public_id,duplicate_of_uid,revision,verdict,resolution,severity,verifier_actor,reporter_actor,reproduction,tags,"
    + prose.join(",") + " FROM bugs WHERE ledger_id=?";
  const taskSql = "SELECT l.ledger_id,i.list_id,i.id,i.content,i.status,i.completed_at,i.resolution_json,i.tags,"
    + (data ? "i.data_json" : "NULL AS data_json") + " FROM lists l JOIN list_items i ON i.list_id=l.id WHERE l.ledger_id=? AND i.kind='task'";
  const bugs = db.prepare(bugSql), tasks = db.prepare(taskSql);
  const bug = db.prepare(bugSql + " AND uid=?"), task = db.prepare(taskSql + " AND i.id=?");
  const byUid = db.prepare("SELECT ledger_id,seq,public_id FROM bugs WHERE uid=?");
  const byItem = db.prepare("SELECT l.ledger_id,i.kind FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?");
  const lastOwner = db.prepare("SELECT ledger_id FROM work_events WHERE subject_kind='item' AND subject_id=? ORDER BY id DESC LIMIT 1");
  const attachment = db.prepare("SELECT ledger_id,name FROM attachments WHERE id=? AND ledger_id IN (" + [...selected].map(() => "?").join(",") + ")");
  const links = db.prepare("SELECT * FROM record_links WHERE (left_kind=? AND left_id=?) OR (right_kind=? AND right_id=?) ORDER BY id");
  const refs = db.prepare("SELECT id,source_bug_uid,target_bug_uid FROM bug_references WHERE source_bug_uid=? OR target_bug_uid=? ORDER BY id");
  const duplicates = db.prepare("SELECT uid FROM bugs WHERE duplicate_of_uid=? ORDER BY uid");
  const resolveCanonical = makeCanonicalResolver(db);
  const notes = db.prepare("SELECT note_id,created_at,actor,text FROM bug_notes WHERE ledger_id=? AND bug_seq=? ORDER BY "
    + CREATED_AT_INSTANT + " DESC," + CREATED_AT_FALLBACK + " DESC,rowid DESC");
  // better-sqlite3 cannot run a pragma while the task iterator is active.
  const encoding = db.pragma("encoding", { simple: true }) as string;
  // Sort only metadata. A role=note attachment can be much larger than append_task_note allows.
  const taskNotes = db.prepare(`SELECT id AS attachment_id,content_hash AS hash,char_length,byte_length,created_at,created_by
    FROM attachments WHERE ledger_id=? AND subject_kind='item' AND subject_id=? AND ${TASK_NOTE_ROLE}
    ORDER BY ${TASK_NOTE_ORDER}`);
  const locations = db.prepare("SELECT path FROM bug_locations WHERE ledger_id=? AND bug_seq=? ORDER BY idx");
  const dataField = db.prepare("SELECT data_json FROM list_items WHERE id=?");

  function target(kind: Address["kind"], id: string, fallback: string): Target {
    if (kind === "bug") {
      const row = byUid.get(id) as Pick<Bug, "ledger_id" | "seq" | "public_id"> | undefined;
      if (!row) return { kind, ledger_id: fallback, record_id: id, state: "unavailable" };
      return { kind, ledger_id: row.ledger_id, record_id: row.public_id ?? formatBugId(row.seq),
        state: selected.has(row.ledger_id) ? "selected" : "outside_scope" };
    }
    const item = byItem.get(id) as { ledger_id: string; kind: string } | undefined;
    const ledger_id = item?.ledger_id ?? (lastOwner.get(id) as { ledger_id: string } | undefined)?.ledger_id ?? fallback;
    return { kind, ledger_id, record_id: id, state: !item ? "unavailable" : item.kind !== "task" ? "structural"
      : selected.has(ledger_id) ? "selected" : "outside_scope" };
  }
  function relationships(row: Bug | Task, includeReverseDuplicates = false) {
    const result: Link[] = [];
    const kind = "uid" in row ? "bug" : "item", id = "uid" in row ? row.uid : row.id;
    type Edge = { id: string; left_kind: Address["kind"]; right_kind: Address["kind"]; left_id: string; right_id: string;
      left_ledger_id: string; right_ledger_id: string };
    if (present.links) for (const edge of links.iterate(kind, id, kind, id) as Iterable<Edge>) {
      const other = edge.left_kind === kind && edge.left_id === id
        ? target(edge.right_kind, edge.right_id, edge.right_ledger_id)
        : target(edge.left_kind, edge.left_id, edge.left_ledger_id);
      result.push({ relation: "related", id: edge.id, target: other });
    }
    if ("uid" in row) {
      if (present.refs) for (const ref of refs.iterate(id, id) as Iterable<{ id: string; source_bug_uid: string; target_bug_uid: string }>) {
        const incoming = ref.target_bug_uid === id;
        result.push({ relation: incoming ? "incoming" : "outgoing", id: ref.id,
          target: target("bug", incoming ? ref.source_bug_uid : ref.target_bug_uid, row.ledger_id) });
      }
      if (row.duplicate_of_uid !== null) {
        result.push({ relation: "duplicate_of", target: target("bug", resolveCanonical(row.duplicate_of_uid).uid, row.ledger_id) });
      }
      if (includeReverseDuplicates) {
        for (const other of duplicates.iterate(id) as Iterable<{ uid: string }>) {
          result.push({ relation: "duplicate", target: target("bug", other.uid, row.ledger_id) });
        }
      }
    }
    return result;
  }
  function one(input: Address): Bug | Task {
    if (input.kind === "bug") {
      const { uid } = resolveBugRef(db, { ledger_id: input.ledger_id, bug_id: input.record_id }, "record_id");
      return bug.get(input.ledger_id, uid) as Bug;
    }
    const row = task.get(input.ledger_id, input.record_id) as Task | undefined;
    if (row) return row;
    const actual = target("item", input.record_id, input.ledger_id);
    if (actual.state === "structural") fail("Choose a task leaf, not a nested list.", "record_id", "INVALID_RECORD_KIND");
    if (actual.state === "unavailable") missingItem(db, input.record_id, "Task not found. Refresh its address.", "record_id");
    throw new LedgerError("Refresh the task owner with get_list_item.", { code: "ITEM_WRONG_LEDGER", field: "ledger_id", extra: { current_ledger_id: actual.ledger_id } });
  }
  function* scan(ledger: string) {
    yield* bugs.iterate(ledger) as Iterable<Bug>;
    yield* tasks.iterate(ledger) as Iterable<Task>;
  }
  function* recordNotes(row: Bug | Task): Generator<Note> {
    if ("uid" in row) {
      if (present.notes) yield* notes.iterate(row.ledger_id, row.seq) as Iterable<Note>;
      return;
    }
    if (!present.attachments) return;
    type Metadata = Parameters<typeof verifiedAttachmentBody>[1] & { created_at: string; created_by: string };
    for (const entry of taskNotes.iterate(row.ledger_id, row.id) as Iterable<Metadata>) {
      yield { note_id: entry.attachment_id, actor: entry.created_by, created_at: entry.created_at,
        attachmentHash: entry.hash, text: verifiedAttachmentBody(db, entry, encoding) };
    }
  }
  function paths(row: Bug) { return (locations.all(row.ledger_id, row.seq) as { path: string }[]).map(l => l.path); }
  function dataKeys(id: string) {
    const raw = (dataField.get(id) as Pick<Task, "data_json">).data_json;
    const value = raw === null ? null : parseStoredJson(raw, "data", { item_id: id }, true);
    const keys = value && typeof value === "object" && !isDeferredJsonNumber(value) ? Object.keys(value) : [];
    return { present: raw !== null, keys: keys.slice(0, 10), omitted_keys: Math.max(0, keys.length - 10) };
  }
  function attachmentPointer(id: string) {
    const a = attachment.get(id, ...selected) as { ledger_id: string; name: string } | undefined;
    return a && selected.has(a.ledger_id) ? { ledger_id: a.ledger_id, name: short(a.name) } : {};
  }
  return { scan, one, paths, relationships, recordNotes, dataKeys, attachmentPointer };
}

function address(row: Bug | Task): Address {
  return "uid" in row ? { ledger_id: row.ledger_id, kind: "bug", record_id: row.public_id ?? formatBugId(row.seq) }
    : { ledger_id: row.ledger_id, kind: "item", record_id: row.id };
}

function searchSnapshot(db: Db, args: PriorWorkArgs) {
  const { seed, draft, limit = 20, data_mode = "off", whole_word = false, search_task_notes = true } = args;
  if (typeof search_task_notes !== "boolean") fail("Use true or false.", "search_task_notes");
  if (seed && draft !== undefined) fail("Use one seed or an unfiled draft.", "draft");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail("limit must be 1..100.", "limit", "INVALID_LIMIT");
  if (data_mode !== "off" && data_mode !== "values") fail("Use off or values.", "data_mode");
  // A cursor holds a position, not the search. Sent alone, it must not be answered
  // with advice for starting a new one.
  const orResend = (advice: string) => args.cursor === undefined ? advice
    : "Repeat every original argument together with the cursor. Only limit and max_bytes may change.";
  if (args.ledger_ids && args.project_key !== undefined) fail("Pass ledger_ids or project_key, not both.", "project_key");
  const project = args.project_key === undefined ? undefined : projectLedgers(db, args.project_key);
  const scopeIds = args.ledger_ids ?? project?.ledger_ids ?? (seed ? [seed.ledger_id] : []);
  if (project && scopeIds.length > 500) fail("This project has more than 500 ledgers. Pass up to 500 of them in ledger_ids.", "project_key");
  if (!scopeIds.length || scopeIds.length > 500) fail(orResend("Pass project_key for every ledger of a project, or copy 1..500 ledger IDs from find_ledgers into ledger_ids. Only a seed can default to its owner."), "ledger_ids");
  const ledger_ids = [...new Set(scopeIds)].sort(), selected = new Set(ledger_ids);
  const paths = [...new Set(args.paths)], tags = canonicalTags(args.tags ?? []);
  const questions = args.questions ?? (draft === undefined ? [] : [draft]);
  if (!seed && !questions.length && !paths.length && !tags.length && !args.references?.length) {
    fail(orResend("Supply questions, a draft phrase, paths, tags, references or a seed."), "questions");
  }
  if (paths.some(p => !p.trim()) || paths.length > 50 || tags.length > 50 || (args.references?.length ?? 0) > 50) {
    fail("Use up to 50 paths, 50 tags and 50 references.", "paths");
  }
  const query = compileQuestions(questions, whole_word);
  // One term needs no proximity or offset calculation until display. Leave
  // line breaks to the paragraph scanner, which excludes blank separators.
  const single = query.terms.length === 1 && !/[\r\n]/.test(query.terms[0]) ? textMatcher(query.terms[0], whole_word) : undefined;
  const max_bytes = compactMaxBytes(args.max_bytes);
  const scope = compactScope([1, project ? { project_key: project.project_key } : ledger_ids, seed, draft, questions, paths, tags, args.references, data_mode, whole_word, search_task_notes]);
  const start = decodeCompactCursor(args.cursor, tool, scope);
  const ledgers = new Map<string, ReturnType<typeof getLedger>>();
  const missing: string[] = [];
  for (const id of ledger_ids) {
    try { ledgers.set(id, getLedger(db, id)); }
    catch (error) {
      if (!(error instanceof LedgerError) || error.code !== "LEDGER_NOT_FOUND") throw error;
      missing.push(id);
    }
  }
  if (missing.length) throw new LedgerError("Replace all missing ledger IDs with exact IDs from find_ledgers.", {
    code: "LEDGER_NOT_FOUND", field: "ledger_ids", retry: "after_refresh", extra: { missing_ledger_ids: missing },
  });
  const closed_ledger_ids = ledger_ids.filter(id => ledgers.get(id)!.status === "closed");
  const read = readers(db, selected, data_mode === "values");
  if (seed && !selected.has(seed.ledger_id)) getLedger(db, seed.ledger_id);
  const context = seed && read.one(seed);
  const origin = context && address(context);
  const seedLinks = context ? read.relationships(context, true) : [];
  const linked = new Set(seedLinks.filter(l => l.target.state === "selected").map(l => key(l.target)));
  const requested = new Set<string>();
  const lookFor = new Set<string>();
  function incoming(a: Address) {
    lookFor.add(a.ledger_id + "/" + a.record_id);
    if (a.kind === "item" || !/^B-\d+$/.test(a.record_id)) lookFor.add(a.record_id);
  }
  if (origin) incoming(origin);
  for (const ref of args.references ?? []) {
    if (!selected.has(ref.ledger_id)) fail("Each reference must belong to a selected ledger.", "references");
    const current = address(read.one(ref));
    requested.add(key(current)); incoming(current);
  }
  const cited = new Set<string>();
  function indexCitations(text: string) {
    for (const m of mentions(text)) if (!m.ambiguous && /^[IB]-/.test(m.id)) {
      cited.add(m.ledger_id ? m.ledger_id + "/" + m.id : m.id);
    }
  }
  if (draft) indexCitations(draft);
  const candidates: Candidate[] = [];

  // Reuse the same scan when hydrating a page. Keep only scores, term IDs,
  // locators and digests for the tail, never all the matched bodies.
  function inspect(row: Bug | Task, mode: "seed" | "rank" | "display") {
    const a = address(row), identity = key(a), display = mode === "display";
    const ordinary = new Set<number>(), data = new Set<number>();
    const fileHits = new Set<string>(), citations = new Map<string, Citation>();
    const digest = createHash("sha256");
    let first: Match | undefined, dataMatch: Match | undefined, noteMatch: Match | undefined, exact: Match | undefined;
    const byTerm = new Map<number, Match>();
    // Each visit has a distinct path array, including notes whose path is always ["text"].
    // Keep at most four visible matches plus four pointers, only for the current page.
    const matches = display ? new Map<string[], ReturnType<typeof preview>>() : undefined;
    let latest: Source | undefined, noteCount = 0, matchingFields = 0, mentionsTarget = false;
    let resolution: unknown = null;
    const remember = (source: Source, start: number, end: number) => {
      if (exact) return;
      const [offset, stop] = excerptBounds(source.value, start, end);
      exact = { source, passage: { offset, end: stop, terms: [], votes: 0 } };
    };
    function visit(source: Source) {
      const { value, field_path, note } = source;
      if (mode === "seed") indexCitations(value);
      const isData = field_path[0] === "data";
      const found = isData ? data : ordinary;
      let passage: Passage | undefined;
      if (single && mode === "rank") {
        if (!found.size && single(value)) found.add(0);
      } else passage = query.scan(value, found);
      if (passage) {
        matchingFields++;
        const m = { source, passage };
        if (matches && matches.size < 8) matches.set(field_path, preview(source, passage));
        if (display) for (const id of passage.terms) if (!byTerm.has(id)) byTerm.set(id, m);
        if (isData) dataMatch = best(dataMatch, m);
        else first = best(first, m);
        if (note) noteMatch = best(noteMatch, m);
      }
      for (const path of paths) {
        const i = fileOffset(value, path);
        if (i >= 0) { fileHits.add(path); remember(source, i, i + path.length); }
      }
      if (display || mode === "seed" || lookFor.size) {
        for (const m of mentions(value)) {
          const token = m.ledger_id ? m.ledger_id + "/" + m.id : m.id;
          if (!m.ambiguous && lookFor.has(token)) { mentionsTarget = true; remember(source, m.offset, m.end); }
          if ((display || mode === "seed") && !citations.has(token)) {
            citations.set(token, { id: m.id, field_path, ...(m.ledger_id ? { ledger_id: m.ledger_id } : {}),
              ...(m.ambiguous ? { ambiguous: true } : {}), ...(note ? { note_id: note.note_id } : {}),
              ...(citations.size < 8 && m.id.startsWith("A-") ? read.attachmentPointer(m.id) : {}) });
          }
        }
      }
    }
    let recorded: string[] = [];
    if ("uid" in row) {
      for (const field of prose) {
        const value = row[field];
        if (value !== null && typeof value !== "string") fail("Invalid stored bug prose.", field, "INVALID_STORED_FIELD");
        if (value !== null) visit({ field_path: [field], value });
      }
      visitText(parseStoredJson(row.reproduction, "reproduction", { ...a }, true), ["reproduction"], visit);
      if (paths.length) {
        recorded = read.paths(row);
        for (const stored of recorded) {
          const full = resolve(ledgers.get(row.ledger_id)?.repo_path ?? "/", stored);
          for (const p of paths) if (p === stored || p === full || (!p.includes("/") && stored.endsWith("/" + p))) fileHits.add(p);
        }
      }
    } else {
      visit({ field_path: ["content"], value: row.content });
      if (row.resolution_json !== null) {
        resolution = parseStoredJson(row.resolution_json, "resolution", { ...a });
        visitText(resolution, ["resolution"], visit);
      }
      if (row.data_json !== null) visitText(parseStoredJson(row.data_json, "data", { ...a }, true), ["data"], visit);
    }
    if ("uid" in row || search_task_notes) {
      for (const note of read.recordNotes(row)) {
        if (typeof note.text !== "string") fail("Invalid stored note.", "text", "INVALID_STORED_FIELD");
        const source = { field_path: ["text"], note, noteIndex: noteCount++, value: note.text };
        latest ??= source;
        digest.update(JSON.stringify([note.note_id, note.created_at, note.actor, note.attachmentHash ?? note.text])).update("\n");
        visit(source);
      }
    }
    const matchedTags = tags.length ? canonicalTags(parseJsonArray(row.tags, "tags", { ...a })).filter(t => tags.includes(t)) : [];
    const direct = requested.has(identity), fromSeed = linked.has(identity);
    const citedByInput = cited.has(a.record_id) || cited.has(a.ledger_id + "/" + a.record_id);
    const terms = [...new Set([...ordinary, ...data])].sort((x, y) => x - y);
    if (mode === "rank" && !terms.length && !fileHits.size && !matchedTags.length && !direct && !fromSeed && !mentionsTarget && !citedByInput) return;
    const relations = mode === "seed" ? seedLinks : read.relationships(row);
    digest.update(JSON.stringify([row, recorded, relations]));
    const strongest = dataMatch ? best(first, dataMatch) : first;
    const close = strongest?.passage.terms.length ?? 0;
    const candidate: Candidate = { address: a, terms, data: data.size > 0, ordinary: ordinary.size > 0,
      score: [Number(data.size > 0), Number(direct), Number(fromSeed), Number(mentionsTarget || citedByInput), Number(fileHits.size > 0),
        terms.length === 1 ? 1 : strongest?.passage.votes ?? 0, query.votes(terms), terms.length, matchedTags.length],
      digest: digest.digest("hex"), proximity: !terms.length ? "none" : terms.length === 1 ? "single" : close > 1 ? "together" : "scattered" };
    if (mode === "rank") { candidates.push(candidate); return; }

    const excerpts: ReturnType<typeof preview>[] = [];
    const shown = new Set<Source>();
    const covered = new Set<number>();
    const add = (m: Match | undefined) => {
      if (!m || shown.has(m.source)) return;
      shown.add(m.source);
      const match = m.passage.terms.length ? matches?.get(m.source.field_path) : undefined;
      if (match) matches?.delete(m.source.field_path);
      excerpts.push(match ?? preview(m.source, m.passage));
      for (const term of m.passage.terms) covered.add(term);
    };
    add(dataMatch); add(first); add(noteMatch); add(exact);
    for (const [term, match] of byTerm) if (!covered.has(term) && shown.size < 4) add(match);
    if (latest && !shown.has(latest)) { shown.add(latest); excerpts.push(preview(latest)); }
    const visibleNotes = excerpts.filter(e => e.note_id).length;
    const renderedMatches = excerpts.filter(e => e.terms.length).length;
    const otherMatches = matches && [...matches.values()].slice(0, 4).map(({ reader, field_path, note_id, offset, expected_hash }) =>
      ({ reader, field_path, ...(note_id !== undefined && { note_id }), offset, expected_hash }));
    const allCitations = [...citations.values()];
    const title = "uid" in row ? row.title ?? fail("Missing stored title.", "title", "INVALID_STORED_FIELD") : row.content;
    const taskDecision = decision(resolution);
    const reason = "uid" in row && row.resolution_reason !== null
      ? preview({ field_path: ["resolution_reason"], value: row.resolution_reason }) : null;
    const data_keys = display && !("uid" in row) ? read.dataKeys(row.id) : undefined;
    const clipped = excerpts.some(e => e.truncated) || matchingFields > renderedMatches || visibleNotes < noteCount
      || ("uid" in row && (row.resolution_reason?.length ?? 0) > WINDOW) || Boolean(data_keys?.omitted_keys)
      || Boolean(taskDecision?.truncated) || relations.length > 8 || allCitations.length > 8;
    const hit = { ...a, title: short(title), title_truncated: title.length > 100,
      ...(("uid" in row || noteCount) && { notes: { total: noteCount, omitted: noteCount - visibleNotes,
        match_id: noteMatch?.source.note?.note_id ?? null, latest_id: latest?.note?.note_id ?? null,
        newer_than_match: noteMatch?.source.noteIndex ?? null } }),
      ...("uid" in row ? {
        status: row.resolution, revision: row.revision, severity: row.severity, verdict: row.verdict,
        self_verified: row.verifier_actor !== null && row.verifier_actor === row.reporter_actor,
        actionable: row.resolution === "open" && row.verdict !== "refuted" && row.duplicate_of_uid === null,
        duplicate_of: relations.find(l => l.relation === "duplicate_of")?.target ?? null,
        resolution_reason: reason,
      } : {
        list_id: row.list_id, status: row.status === "done" ? "done" : "pending", completed_at: row.completed_at,
        resolution: taskDecision, data_keys,
      }),
      matched_terms: terms, proximity: candidate.proximity, matched_paths: [...fileHits], matched_tags: matchedTags,
      reasons: [...(direct ? ["requested"] : []), ...(fromSeed ? ["seed_link"] : []), ...(citedByInput ? ["cited_by_input"] : []),
        ...(mentionsTarget ? ["mentions_input"] : []), ...(fileHits.size ? ["path"] : []), ...(matchedTags.length ? ["tag"] : []),
        ...(ordinary.size ? ["text"] : []), ...(data.size ? ["data"] : [])],
      excerpts, omitted_matching_fields: matchingFields - renderedMatches,
      ...(otherMatches?.length && { other_matches: otherMatches }),
      links: relations.slice(0, 8), omitted_links: Math.max(0, relations.length - 8),
      citations: allCitations.slice(0, 8), omitted_citations: Math.max(0, citations.size - 8),
      incomplete: clipped || title.length > 100, truncated: false };
    return { hit, candidate };
  }
  const seedResult = context && inspect(context, "seed");
  for (const id of ledger_ids) {
    for (const row of read.scan(id)) {
      if (origin && key(address(row)) === key(origin)) continue;
      inspect(row, "rank");
    }
  }
  candidates.sort(compare);
  const total = candidates.length;
  const evidence = createHash("sha256").update(JSON.stringify([closed_ledger_ids, seedResult?.hit.citations, seedResult?.candidate.digest]));
  for (const c of candidates) evidence.update(JSON.stringify([c.address, c.digest, c.score, c.terms])).update("\n");
  // Ordinary matching skips task data. Recheck the key previews for the
  // prefix already returned without loading every candidate's payload.
  if (data_mode === "off") for (const c of candidates.slice(0, start)) {
    if (c.address.kind === "item") evidence.update(JSON.stringify(read.dataKeys(c.address.record_id))).update("\n");
  }
  const fingerprint = () => evidence.copy().digest("hex");
  decodeCompactCursor(args.cursor, tool, scope, total, fingerprint());

  const termCounts = query.terms.map(() => 0), questionCounts = query.questions.map(() => 0);
  let text_hits = 0, data_hits = 0, data_only = 0, together = 0, scattered = 0;
  function count(ids: number[], terms: number[], groups: number[]) {
    for (const i of ids) terms[i]++;
    query.questions.forEach((q, i) => { if (q.terms.some(id => ids.includes(id))) groups[i]++; });
  }
  for (const candidate of candidates) {
    count(candidate.terms, termCounts, questionCounts);
    if (candidate.terms.length) text_hits++;
    if (candidate.data) { data_hits++; if (!candidate.ordinary) data_only++; }
    if (candidate.proximity === "together") together++;
    if (candidate.proximity === "scattered") scattered++;
  }
  const common = {
    // A project can span many ledgers. Repeating their IDs on every page would crowd out results.
    ...(project ? { project_key: project.project_key, ledger_count: ledger_ids.length } : { ledger_ids }), closed_ledger_ids, ...(origin ? { seed: origin, seed_links: seedLinks.slice(0, 8),
      omitted_seed_links: Math.max(0, seedLinks.length - 8), seed_citations: seedResult!.hit.citations,
      omitted_seed_citations: seedResult!.hit.omitted_citations } : {}),
    data_mode, whole_word, window_chars: WINDOW, paths, tags,
    ...(data_mode === "off" ? { data_hint: "Task data values unsearched. Repeat without cursor using data_mode=values." } : {}),
    excluded: ["history", "ledger_notes", "project_notes", search_task_notes ? "other_attachment_bodies" : "attachment_bodies", "source_files", "queue_results",
      ...(!search_task_notes ? ["task_notes"] : []),
      ...(data_mode === "off" ? ["task_data_values"] : [])],
    total, text_hits, additional: total - text_hits, together, scattered,
    ...(data_mode === "values" ? { data_hits, data_only } : {}),
    budget_scope: "result_data" as const, max_bytes,
  };
  type Hit = NonNullable<ReturnType<typeof inspect>>["hit"];
  type Stub = Address & { list_id?: string; status: string; truncated: true; incomplete: true };
  const stub = (hit: Hit): Stub => ({ kind: hit.kind, ledger_id: hit.ledger_id, record_id: hit.record_id,
    ...("list_id" in hit ? { list_id: hit.list_id } : {}), status: hit.status, truncated: true, incomplete: true });
  function page(results: (Hit | Stub)[]) {
    const next = start + results.length;
    const visibleTerms = query.terms.map(() => 0), visibleQuestions = query.questions.map(() => 0);
    for (const result of results) if ("excerpts" in result) {
      count([...new Set(result.excerpts.flatMap(e => e.terms))], visibleTerms, visibleQuestions);
    }
    return { ...common, terms: query.terms.map((term, i) => ({ term, total: termCounts[i], visible: visibleTerms[i] })),
      questions: query.questions.map((q, i) => ({ ...q, total: questionCounts[i], visible: visibleQuestions[i] })),
      results, returned: results.length, next_cursor: next < total ? encodeCompactCursor(tool, scope, next, fingerprint()) : null };
  }
  const pageBytes = makeCompactPageSizer("results");
  const fits = (results: (Hit | Stub)[]) => pageBytes(page(results)) <= max_bytes;
  const tooSmall = (): never => fail("Increase max_bytes or narrow the questions or scope to fit a result and continuation.", "max_bytes", "BUDGET_TOO_SMALL");
  const hydrate = (c: Candidate) => inspect(read.one(c.address), "display")!.hit;
  const results: (Hit | Stub)[] = [];
  const withPointers = new Map<number, Hit>();
  for (let i = start; i < total && results.length < limit; i++) {
    const { other_matches, ...hit } = hydrate(candidates[i]);
    const previewHash = data_mode === "off" && "data_keys" in hit ? JSON.stringify(hit.data_keys) : undefined;
    if (fits([...results, hit])) {
      if (previewHash !== undefined) evidence.update(previewHash).update("\n");
      if (other_matches) withPointers.set(results.length, { ...hit, other_matches });
      results.push(hit); continue;
    }
    if (results.length) break;
    if (fits([stub(hit)])) {
      if (previewHash !== undefined) evidence.update(previewHash).update("\n");
      results.push(stub(hit)); break;
    }
    // Removing the final cursor can free enough room for a short terminal tail.
    if (total - start > limit) tooSmall();
    const tail = candidates.slice(start).map(c => stub(hydrate(c)));
    if (!fits(tail)) tooSmall();
    return page(tail);
  }
  if (!fits(results)) tooSmall();
  // Never trade a full result or its continuation for optional pointers.
  for (const [index, expanded] of withPointers) {
    const original = results[index];
    results[index] = expanded;
    if (!fits(results)) results[index] = original;
  }
  return page(results);
}

export function searchPriorWork(db: Db, args: PriorWorkArgs) {
  registerTimestampSortKey(db);
  return db.transaction(() => searchSnapshot(db, args)).deferred();
}
