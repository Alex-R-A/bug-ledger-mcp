import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import { encodeBoundedCursor, MAX_CURSOR_CHARS, noteWindow } from "./cursors.js";
import { CREATED_AT_FALLBACK, CREATED_AT_INSTANT, UNKNOWN_TIMESTAMP_SORT_KEY, registerTimestampSortKey, timestampSortKey } from "./timestamps.js";
import { registerTextContains } from "./text-search.js";
import { assertWellFormedText, LedgerError, MAX_FIELD_CHARS, newLedgerId, normalizeEnum, nowIso } from "./util.js";

interface ProjectRow {
  id: string; project_key: string; name: string; description: string;
  created_by: string; creator_model: string | null; created_at: string; updated_at: string; revision: number;
}
interface ProjectNoteRow { id: string; project_id: string; actor_id: string; model: string | null; text: string; created_at: string }
interface ProjectLedgerRow {
  id: string; project_key: string; repo_path: string; name: string; status: string;
  bug_prefix: string | null; creator_model: string | null; created_at: string;
}
interface PageArgs { limit?: number; cursor?: string; max_chars?: number }
interface ProjectWrite { actor_id: string }
interface ProjectMutation extends ProjectWrite { project_id: string; expected_revision: number }
interface ProjectLinkMutation extends ProjectWrite { parent_id: string; child_id: string; expected_revision: number }
interface ProjectCursor { version: 1; scope: string; after: string; fingerprint: string }

const PAGE_MAX_CHARS = 1_048_576;
const PROJECT_COLUMNS = "id,project_key,name,description,created_by,creator_model,created_at,updated_at,revision";
const PROJECT_DISCOVERY_COLUMNS = "id,project_key,name,NULL AS description,created_by,creator_model,created_at,updated_at,revision";

function text(value: unknown, field: string, nonempty = true): asserts value is string {
  if (typeof value !== "string" || (nonempty && !value.trim()) || value.length > MAX_FIELD_CHARS) {
    throw new LedgerError(`${field} must be ${nonempty ? "non-empty " : ""}text of at most ${MAX_FIELD_CHARS} characters.`, { code: "INVALID_TEXT", field });
  }
  assertWellFormedText(value, field);
}

function actor(args: ProjectWrite): void { text(args.actor_id, "actor_id"); }
function model(value: string | undefined): void { if (value !== undefined) text(value, "model"); }
function key(value: string): string {
  text(value, "project_key"); const normalized = normalizeEnum(value);
  if (!normalized) throw new LedgerError("project_key must not normalize to an empty value.", { code: "INVALID_PROJECT_KEY", field: "project_key" });
  return normalized;
}
function id(prefix: "P" | "N"): string { return `${prefix}-${newLedgerId().slice(2)}`; }
function immediate<T>(db: Db, action: () => T): T { return db.transaction(action).immediate(); }
function snapshot<T>(db: Db, action: () => T): T { return db.transaction(action).deferred(); }

function projectRow(db: Db, projectId: string, field = "project_id"): ProjectRow {
  text(projectId, field);
  const row = db.prepare(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id=?`).get(projectId) as ProjectRow | undefined;
  if (!row) throw new LedgerError(`No project with id "${projectId}". Use find_projects with the stored project_key or a name_fragment and copy the returned project_id.`, {
    code: "PROJECT_NOT_FOUND", field, retry: "after_refresh",
  });
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) {
    throw new LedgerError("The stored project revision is invalid.", { code: "PROJECT_REVISION_INVALID", extra: { project_id: projectId } });
  }
  return row;
}

function record(row: ProjectRow) { const { id: project_id, ...rest } = row; return { project_id, ...rest }; }
function compactRecord(row: ProjectRow) { const { description: _, ...rest } = record(row); return rest; }
type ProjectDiscoveryRecord = ({ kind: "project" } & ReturnType<typeof compactRecord>)
  | { kind: "truncated"; project_id: string; revision: number; omitted_fields: string[] };
function discoveryRecord(row: ProjectRow, maxChars: number): ProjectDiscoveryRecord {
  const full: ProjectDiscoveryRecord = { kind: "project", ...compactRecord(row) };
  if (JSON.stringify(full).length <= maxChars) return full;
  return { kind: "truncated", project_id: row.id, revision: row.revision,
    omitted_fields: ["project_key", "name", "created_by", "creator_model", "created_at", "updated_at"] };
}
type LedgerDiscoveryRecord = ({ kind: "ledger"; ledger_id: string } & Omit<ProjectLedgerRow, "id">)
  | { kind: "truncated"; ledger_id: string; omitted_fields: string[] };
function ledgerDiscoveryRecord(row: ProjectLedgerRow, maxChars: number): LedgerDiscoveryRecord {
  const { id: ledger_id, ...rest } = row;
  const full: LedgerDiscoveryRecord = { kind: "ledger", ledger_id, ...rest };
  if (JSON.stringify(full).length <= maxChars) return full;
  return { kind: "truncated", ledger_id,
    omitted_fields: ["project_key", "repo_path", "name", "status", "bug_prefix", "creator_model", "created_at"] };
}

function expected(row: ProjectRow, revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new LedgerError("expected_revision must be a positive safe integer.", { code: "INVALID_REVISION", field: "expected_revision" });
  if (row.revision !== revision) throw new LedgerError("The project changed. Refresh it before retrying.", {
    code: "REVISION_CONFLICT", field: "expected_revision", retry: "after_refresh", extra: { project_id: row.id, current_revision: row.revision },
  });
}

function bump(db: Db, projectIds: Iterable<string>, at: string): void {
  for (const projectId of new Set(projectIds)) {
    const row = projectRow(db, projectId);
    if (row.revision >= Number.MAX_SAFE_INTEGER) throw new LedgerError("Project revision is exhausted.", { code: "REVISION_EXHAUSTED", field: "expected_revision", extra: { project_id: projectId } });
    db.prepare("UPDATE projects SET revision=revision+1,updated_at=? WHERE id=?").run(at, projectId);
  }
}

function requireLedger(db: Db, ledgerId: string): void {
  text(ledgerId, "ledger_id");
  if (!db.prepare("SELECT 1 FROM ledgers WHERE id=?").get(ledgerId)) throw new LedgerError(`No ledger with id "${ledgerId}".`, { code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh" });
}

/** Called inside createLedger's transaction, so the ledger and its primary link commit together. */
export function ensureLedgerProject(db: Db, args: { ledger_id: string; project_key: string; model?: string; created_at: string }): void {
  let project = db.prepare(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE project_key=?`).get(args.project_key) as ProjectRow | undefined;
  const isNew = project === undefined;
  if (!project) {
    const projectId = id("P");
    db.prepare("INSERT INTO projects(id,project_key,name,description,created_by,creator_model,created_at,updated_at,revision) VALUES (?,?,?,'','create_ledger',?,?,?,1)")
      .run(projectId, args.project_key, args.project_key, args.model ?? null, args.created_at, args.created_at);
    project = projectRow(db, projectId);
  }
  const changed = db.prepare("INSERT OR IGNORE INTO project_ledgers(project_id,ledger_id,linked_by,linked_at) VALUES (?,?,'create_ledger',?)")
    .run(project.id, args.ledger_id, args.created_at).changes;
  if (changed && !isNew) bump(db, [project.id], args.created_at);
}

export function createProject(db: Db, args: { project_key: string; name: string; description?: string; actor_id: string; model?: string }) {
  actor(args); model(args.model); text(args.name, "name");
  const projectKey = key(args.project_key), description = args.description === undefined ? "" : args.description; text(description, "description", false);
  return immediate(db, () => {
    const existing = db.prepare("SELECT id FROM projects WHERE project_key=?").get(projectKey) as { id: string } | undefined;
    if (existing) throw new LedgerError("A project already has this normalized project_key. Pass existing_project_id as project_id to get_project.", {
      code: "PROJECT_KEY_TAKEN", field: "project_key", extra: { existing_project_id: existing.id, suggested_tools: ["get_project"] },
    });
    const projectId = id("P"), at = nowIso();
    db.prepare("INSERT INTO projects(id,project_key,name,description,created_by,creator_model,created_at,updated_at,revision) VALUES (?,?,?,?,?,?,?,?,1)")
      .run(projectId, projectKey, args.name.trim(), description, args.actor_id, args.model ?? null, at, at);
    return record(projectRow(db, projectId));
  });
}

export function getProject(db: Db, args: { project_id: string }) {
  return snapshot(db, () => {
    const row = projectRow(db, args.project_id);
    const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM project_ledgers WHERE project_id=?) AS direct_ledgers,
      (SELECT COUNT(*) FROM project_links WHERE parent_id=?) AS child_projects,
      (SELECT COUNT(*) FROM project_links WHERE child_id=?) AS parent_projects,
      (SELECT COUNT(*) FROM project_notes WHERE project_id=?) AS notes`).get(row.id, row.id, row.id, row.id) as {
        direct_ledgers: number; child_projects: number; parent_projects: number; notes: number;
      };
    return { ...record(row), counts };
  });
}

export function updateProject(db: Db, args: ProjectMutation & { name?: string; description?: string }) {
  actor(args);
  if (args.name === undefined && args.description === undefined) throw new LedgerError("Provide name or description.", { code: "EMPTY_PROJECT_UPDATE" });
  if (args.name !== undefined) text(args.name, "name");
  if (args.description !== undefined) text(args.description, "description", false);
  return immediate(db, () => {
    const row = projectRow(db, args.project_id); expected(row, args.expected_revision);
    const name = args.name === undefined ? row.name : args.name.trim(), description = args.description ?? row.description;
    if (name !== row.name || description !== row.description) {
      const at = nowIso(); bump(db, [row.id], at);
      db.prepare("UPDATE projects SET name=?,description=? WHERE id=?").run(name, description, row.id);
    }
    return record(projectRow(db, row.id));
  });
}

export function appendProjectNote(db: Db, args: { project_id: string; text: string; actor_id: string; model?: string; request_id?: string }) {
  actor(args); model(args.model); text(args.text, "text");
  if (args.request_id !== undefined) {
    text(args.request_id, "request_id");
    if (args.request_id.length > 128) throw new LedgerError("Use a request_id of up to 128 characters.", { code: "INVALID_TEXT", field: "request_id" });
  }
  return immediate(db, () => {
    const row = projectRow(db, args.project_id);
    if (args.request_id !== undefined) {
      db.exec(`CREATE TABLE IF NOT EXISTS ledger_project_note_receipts (
        project_id TEXT NOT NULL, request_id TEXT NOT NULL, note_id TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(project_id,request_id))`);
      const prior = db.prepare(`SELECT r.note_id,r.revision,n.actor_id,n.model,n.text,n.created_at
        FROM ledger_project_note_receipts r LEFT JOIN project_notes n ON n.id=r.note_id AND n.project_id=r.project_id
        WHERE r.project_id=? AND r.request_id=?`).get(row.id, args.request_id) as
        (Omit<ProjectNoteRow, "id" | "project_id"> & { note_id: string; revision: number }) | undefined;
      if (prior) {
        if (prior.text !== args.text || prior.actor_id !== args.actor_id || prior.model !== (args.model ?? null)) {
          throw new LedgerError("This request_id already identifies a different project note.", { code: "REQUEST_ID_CONFLICT", field: "request_id" });
        }
        return { ...prior, project_id: row.id };
      }
    }
    const noteId = id("N"), at = nowIso();
    bump(db, [row.id], at);
    db.prepare("INSERT INTO project_notes(id,project_id,actor_id,model,text,created_at) VALUES (?,?,?,?,?,?)")
      .run(noteId, row.id, args.actor_id, args.model ?? null, args.text, at);
    if (args.request_id !== undefined) db.prepare(`INSERT INTO ledger_project_note_receipts(project_id,request_id,note_id,revision)
      VALUES (?,?,?,?)`).run(row.id, args.request_id, noteId, row.revision + 1);
    return { note_id: noteId, project_id: row.id, actor_id: args.actor_id, model: args.model ?? null, text: args.text, created_at: at, revision: row.revision + 1 };
  });
}

export function linkProjectLedger(db: Db, args: ProjectMutation & { ledger_id: string }) { return editProjectLedger(db, args, true); }
export function unlinkProjectLedger(db: Db, args: ProjectMutation & { ledger_id: string }) { return editProjectLedger(db, args, false); }
function editProjectLedger(db: Db, args: ProjectMutation & { ledger_id: string }, link: boolean) {
  actor(args);
  return immediate(db, () => {
    const row = projectRow(db, args.project_id); expected(row, args.expected_revision); requireLedger(db, args.ledger_id);
    const exists = !!db.prepare("SELECT 1 FROM project_ledgers WHERE project_id=? AND ledger_id=?").get(row.id, args.ledger_id);
    const changed = exists !== link;
    if (changed) {
      const at = nowIso(); bump(db, [row.id], at);
      if (link) db.prepare("INSERT INTO project_ledgers(project_id,ledger_id,linked_by,linked_at) VALUES (?,?,?,?)").run(row.id, args.ledger_id, args.actor_id, at);
      else db.prepare("DELETE FROM project_ledgers WHERE project_id=? AND ledger_id=?").run(row.id, args.ledger_id);
    }
    return { project_id: row.id, ledger_id: args.ledger_id, linked: link, changed, revision: row.revision + (changed ? 1 : 0) };
  });
}

// Iterative DFS checks only the requested reachable component. Shared children
// are visited once; an active-path edge signals corruption instead of looping.
function descendants(db: Db, rootId: string): Set<string> {
  const colors = new Map<string, 1 | 2>(), result = new Set<string>();
  const children = db.prepare("SELECT child_id FROM project_links WHERE parent_id=? ORDER BY child_id");
  const load = (projectId: string) => (children.all(projectId) as Array<{ child_id: string }>).map(row => row.child_id);
  const stack: Array<{ id: string; children: string[]; index: number }> = [{ id: rootId, children: load(rootId), index: 0 }];
  colors.set(rootId, 1); result.add(rootId);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.children.length) { colors.set(frame.id, 2); stack.pop(); continue; }
    const childId = frame.children[frame.index++], color = colors.get(childId);
    if (color === 1) throw new LedgerError("The project hierarchy contains a cycle.", { code: "PROJECT_CYCLE", field: "project_id", extra: { project_id: rootId } });
    if (color === 2) continue;
    if (!db.prepare("SELECT 1 FROM projects WHERE id=?").get(childId)) throw new LedgerError("The project hierarchy references a missing project.", { code: "PROJECT_GRAPH_INVALID", extra: { project_id: childId } });
    colors.set(childId, 1); result.add(childId); stack.push({ id: childId, children: load(childId), index: 0 });
  }
  return result;
}

export function linkChildProject(db: Db, args: ProjectLinkMutation) { return editChildProject(db, args, true); }
export function unlinkChildProject(db: Db, args: ProjectLinkMutation) { return editChildProject(db, args, false); }
function editChildProject(db: Db, args: ProjectLinkMutation, link: boolean) {
  actor(args);
  return immediate(db, () => {
    const parent = projectRow(db, args.parent_id, "parent_id"); expected(parent, args.expected_revision);
    const child = projectRow(db, args.child_id, "child_id");
    if (parent.id === child.id) throw new LedgerError("A project cannot be its own child.", { code: "PROJECT_CYCLE", field: "child_id" });
    const exists = !!db.prepare("SELECT 1 FROM project_links WHERE parent_id=? AND child_id=?").get(parent.id, child.id), changed = exists !== link;
    if (link) {
      descendants(db, parent.id);
      if (descendants(db, child.id).has(parent.id)) throw new LedgerError("The requested child link would create a project cycle.", { code: "PROJECT_CYCLE", field: "child_id" });
    }
    if (changed) {
      const at = nowIso(); bump(db, [parent.id, child.id], at);
      if (link) db.prepare("INSERT INTO project_links(parent_id,child_id,linked_by,linked_at) VALUES (?,?,?,?)").run(parent.id, child.id, args.actor_id, at);
      else db.prepare("DELETE FROM project_links WHERE parent_id=? AND child_id=?").run(parent.id, child.id);
    }
    return { parent_id: parent.id, child_id: child.id, linked: link, changed, revision: parent.revision + (changed ? 1 : 0), child_revision: child.revision + (changed ? 1 : 0) };
  });
}

function pageOptions(args: PageArgs) {
  const limit = args.limit === undefined ? 100 : args.limit, maxChars = args.max_chars === undefined ? 40000 : args.max_chars;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new LedgerError("limit must be a positive safe integer.", { code: "INVALID_LIMIT", field: "limit" });
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new LedgerError("max_chars must be a positive safe integer.", { code: "INVALID_MAX_CHARS", field: "max_chars" });
  return { limit: Math.min(limit, 500), maxChars: Math.min(maxChars, PAGE_MAX_CHARS) };
}

function fingerprint(rows: Iterable<unknown[]>): { fingerprint: string; total: number } {
  const hash = createHash("sha256"); let total = 0;
  for (const row of rows) { hash.update(JSON.stringify(row)).update("\n"); total++; }
  return { fingerprint: hash.digest("hex"), total };
}

function cursor(input: string | undefined, scope: string): ProjectCursor | undefined {
  if (input === undefined) return;
  try {
    if (typeof input !== "string" || input.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(input)) throw new Error();
    const value = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as ProjectCursor;
    if (!value || Array.isArray(value) || value.version !== 1 || typeof value.scope !== "string" || typeof value.after !== "string" || !/^[0-9a-f]{64}$/.test(value.fingerprint)) throw new Error();
    if (value.scope !== scope) throw new LedgerError("The cursor does not match these project filters.", { code: "CURSOR_MISMATCH", field: "cursor", retry: "after_refresh" });
    return value;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError("Invalid project cursor. Use next_cursor from the previous page.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
  }
}

function stale(previous: ProjectCursor | undefined, current: string): void {
  if (previous !== undefined && previous.fingerprint !== current) throw new LedgerError("The matching records changed. Restart without a cursor.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" });
}

function page<T>(rows: Iterable<T>, args: { limit: number; maxChars: number; total: number; scope: string; fingerprint: string; firstRecordExempt?: boolean }, identify: (row: T) => string) {
  // Sum serialized record characters only; the response wrapper, cursor, array
  // separators and framing are excluded. This is not a UTF-8 transport budget.
  const records: T[] = []; let chars = 0, hasNext = false;
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (records.length === args.limit || (chars + size > args.maxChars && !(args.firstRecordExempt && !records.length))) {
      if (!records.length) throw new LedgerError("max_chars is too small for the next complete record.", { code: "BUDGET_TOO_SMALL", field: "max_chars", extra: { required_chars: size } });
      hasNext = true; break;
    }
    records.push(row); chars += size;
  }
  return { total: args.total, returned: records.length, next_cursor: hasNext ? encodeBoundedCursor({ version: 1, scope: args.scope, after: identify(records[records.length - 1]), fingerprint: args.fingerprint }) : null,
    max_chars: args.maxChars, budget_scope: "records", records };
}

export function findProjects(db: Db, args: PageArgs & { project_key?: string; name_fragment?: string; parent_id?: string; child_id?: string; ledger_id?: string } = {}) {
  const options = pageOptions(args);
  if (args.project_key !== undefined) {
    if (typeof args.project_key !== "string" || !args.project_key.trim()) throw new LedgerError("project_key must be non-empty text.", { code: "INVALID_TEXT", field: "project_key" });
    assertWellFormedText(args.project_key, "project_key");
  }
  if (args.name_fragment !== undefined) text(args.name_fragment, "name_fragment");
  if (args.name_fragment !== undefined) registerTextContains(db);
  return snapshot(db, () => {
    if (args.parent_id !== undefined) projectRow(db, args.parent_id, "parent_id");
    if (args.child_id !== undefined) projectRow(db, args.child_id, "child_id");
    if (args.ledger_id !== undefined) requireLedger(db, args.ledger_id);
    // Explicit project keys include preserved legacy keys; discovery matches raw keys exactly.
    const scope = createHash("sha256").update(JSON.stringify(["projects", args.project_key ?? null, args.name_fragment ?? null, args.parent_id ?? null,
      ...(args.child_id === undefined && args.ledger_id === undefined ? [] : [args.child_id ?? null, args.ledger_id ?? null])])).digest("hex");
    const previous = cursor(args.cursor, scope);
    const where: string[] = [], params: unknown[] = [];
    if (args.project_key !== undefined) { where.push("p.project_key=?"); params.push(args.project_key); }
    if (args.name_fragment !== undefined) { where.push("ledger_text_contains(p.name,?)=1"); params.push(args.name_fragment); }
    if (args.parent_id !== undefined) { where.push("EXISTS(SELECT 1 FROM project_links e WHERE e.parent_id=? AND e.child_id=p.id)"); params.push(args.parent_id); }
    if (args.child_id !== undefined) { where.push("p.id IN (SELECT parent_id FROM project_links WHERE child_id=?)"); params.push(args.child_id); }
    if (args.ledger_id !== undefined) { where.push("p.id IN (SELECT project_id FROM project_ledgers WHERE ledger_id=?)"); params.push(args.ledger_id); }
    const filter = where.length ? where.join(" AND ") : "1";
    const info = fingerprint(db.prepare(`SELECT p.id,p.revision FROM projects p WHERE ${filter} ORDER BY p.id`).raw().iterate(...params) as Iterable<unknown[]>); stale(previous, info.fingerprint);
    const after = previous === undefined ? "" : " AND p.id>?", pageParams = previous === undefined ? params : [...params, previous.after];
    const rows = db.prepare(`SELECT ${PROJECT_DISCOVERY_COLUMNS} FROM projects p WHERE ${filter}${after} ORDER BY p.id LIMIT ?`).all(...pageParams, options.limit + 1) as ProjectRow[];
    const result = page(rows.map(row => discoveryRecord(row, options.maxChars)), { ...options, ...info, scope }, row => row.project_id);
    const { records: projects, ...rest } = result; return { ...rest, projects };
  });
}

export function listProjectNotes<IncludeText extends boolean = true>(db: Db, args: PageArgs & {
  project_id: string; snapshot?: boolean; note_id?: string; query?: string; order?: "oldest" | "newest"; include_text?: IncludeText;
}) {
  const options = pageOptions(args);
  registerTimestampSortKey(db);
  if (args.order !== undefined && args.order !== "oldest" && args.order !== "newest") {
    throw new LedgerError("Use oldest or newest.", { code: "INVALID_FIELD", field: "order" });
  }
  const { query, note_id } = args, newest = args.order === "newest";
  if (note_id !== undefined) text(note_id, "note_id");
  if (query !== undefined) { text(query, "query"); registerTextContains(db); }
  return snapshot(db, () => {
    const project = projectRow(db, args.project_id);
    let where = "project_id=?", after = "", params: unknown[] = [project.id];
    if (note_id !== undefined) { where += " AND id=?"; params.push(note_id); }
    if (query !== undefined) { where += " AND ledger_text_contains(text,?)=1"; params.push(query); }
    const window = noteWindow(db, "project_notes", args, where, params);
    where = window.filter;
    params = window.params;
    const scope = JSON.stringify(["project_notes", project.id, "instant", ...(query === undefined ? [] : [query]),
      ...(newest ? [{ newest }] : []), ...(note_id === undefined ? [] : [{ note_id }]), ...(args.snapshot ? [{ snapshot: window.boundary }] : [])]);
    const previous = cursor(args.cursor, scope);
    const columns = [CREATED_AT_INSTANT, CREATED_AT_FALLBACK, "id"];
    const order = columns.map(column => newest ? column + " DESC" : column).join(",");
    const info = fingerprint(db.prepare(`SELECT id,created_at FROM project_notes WHERE ${where} ORDER BY ${order}`).raw().iterate(...params) as Iterable<unknown[]>);
    stale(previous, info.fingerprint);
    if (previous !== undefined) {
      let pair: unknown; try { pair = JSON.parse(previous.after); } catch { pair = null; }
      if (!Array.isArray(pair) || pair.length !== 2 || pair.some(value => typeof value !== "string")) throw new LedgerError("Invalid project notes cursor.", { code: "INVALID_CURSOR", field: "cursor" });
      const instant = timestampSortKey(pair[0]);
      after = ` AND (${columns.join(",")}) ${newest ? "<" : ">"} (?,?,?)`;
      params = [...params, instant, instant === UNKNOWN_TIMESTAMP_SORT_KEY ? pair[0] : "", pair[1]];
    }
    // Sort keys only: sorting a projection containing text would materialize
    // every candidate body inside SQLite before the iterator could yield one.
    const keys = db.prepare(`SELECT id FROM project_notes
      WHERE ${where}${after} ORDER BY ${order} LIMIT ?`).iterate(...params, options.limit + 1) as Iterable<{ id: string }>;
    const detail = db.prepare(`SELECT id,project_id,actor_id,model,${args.include_text === false ? "" : "text,"}created_at FROM project_notes WHERE project_id=? AND id=?`);
    const projected = (function* () {
      for (const { id } of keys) {
        const row = detail.get(project.id, id) as (IncludeText extends false ? Omit<ProjectNoteRow, "text"> : ProjectNoteRow) | undefined;
        if (!row) throw new LedgerError("A project note is missing from its read snapshot.", { code: "INVALID_STORED_DATA", extra: { project_id: project.id, note_id: id } });
        const { id: note_id, ...rest } = row;
        yield { note_id, ...rest };
      }
    })();
    // An accepted note can serialize past the default budget (40000 text chars
    // plus JSON escaping), so a default page always returns its first note.
    const result = page(projected, { ...options, ...info, scope, firstRecordExempt: args.max_chars === undefined }, row => JSON.stringify([row.created_at, row.note_id]));
    const { records: notes, ...rest } = result; return { project_id: project.id, ...rest, ...window.info, next_cursor: window.wrap(rest.next_cursor), notes };
  });
}

export function listProjectLedgers(db: Db, args: PageArgs & { project_id: string; include_descendants?: boolean }) {
  const options = pageOptions(args);
  if (args.include_descendants !== undefined && typeof args.include_descendants !== "boolean") throw new LedgerError("include_descendants must be a boolean.", { field: "include_descendants" });
  return snapshot(db, () => {
    const project = projectRow(db, args.project_id), includeDescendants = args.include_descendants === true;
    const scope = JSON.stringify(["project_ledgers", project.id, includeDescendants]), previous = cursor(args.cursor, scope);
    // UNION (not UNION ALL) deduplicates shared descendant projects and ledger membership.
    if (includeDescendants) descendants(db, project.id);
    const cte = includeDescendants ? `WITH RECURSIVE selected(id) AS (SELECT ? UNION SELECT e.child_id FROM project_links e JOIN selected s ON e.parent_id=s.id)` : "WITH selected(id) AS (SELECT ?)";
    const base = `${cte} SELECT DISTINCT l.id,l.project_key,l.repo_path,l.name,l.status,l.bug_prefix,l.creator_model,l.created_at FROM selected s JOIN project_ledgers e ON e.project_id=s.id JOIN ledgers l ON l.id=e.ledger_id`;
    const info = fingerprint(db.prepare(`${base} ORDER BY l.id`).raw().iterate(project.id) as Iterable<unknown[]>); stale(previous, info.fingerprint);
    const after = previous === undefined ? "" : " WHERE l.id>?", params = previous === undefined ? [project.id] : [project.id, previous.after];
    const rows = db.prepare(`${base}${after} ORDER BY l.id LIMIT ?`).all(...params, options.limit + 1) as ProjectLedgerRow[];
    const result = page(rows.map(row => ledgerDiscoveryRecord(row, options.maxChars)), { ...options, ...info, scope }, row => row.ledger_id);
    const { records: ledgers, ...rest } = result; return { project_id: project.id, include_descendants: includeDescendants, ...rest, ledgers };
  });
}
