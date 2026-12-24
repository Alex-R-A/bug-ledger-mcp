import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Db } from "./db.js";
import { COMPACT_MAX_BYTES, compactJsonBytes, makeCompactPageSizer } from "./compact-reads.js";
import { encodeBoundedCursor, noteWindow } from "./cursors.js";
import { nextBugSeq, publicBugId, resolveBugSeq } from "./identity.js";
import { bugSearchMatches, existingProjectKey, lastItemLedger, makeReferenceReader, MAX_LIST_DEPTH, missingItem, projectLedgers, queryTimestamp, requireEditLogCapacity, requireOpenLedger, requireWorkHistory, jsonText, taskAttachmentCounts, TASK_NOTE_ORDER, TASK_NOTE_ROLE, noLedgersForKey, normalizeBugSearch } from "./ops.js";
import { assertNotDeferredJsonNumber, assertWellFormedText, canonicalTags, formatBugId, isDeferredJsonNumber, itemTitle, LedgerError, MAX_FIELD_CHARS, MAX_JSON_DEPTH, MAX_NORMALIZED_LOOKUP_CHARS, nowIso, parseStoredJson, stringifyJsonValue } from "./util.js";
import { executeWriteWithReceipt, prepareWriteRequest } from "./write-receipts.js";
import { registerTextContains, textMatcher } from "./text-search.js";
import { CREATED_AT_FALLBACK, CREATED_AT_INSTANT, UNKNOWN_TIMESTAMP_SORT_KEY, registerTimestampSortKey, timestampSortKey } from "./timestamps.js";

const LIMIT = 500;
type Ledger = { id: string; repo_path: string; status: string };
type List = { id: string; ledger_id: string; parent_item_id: string | null; revision: number };
type Item = { id: string; list_id: string; ledger_id: string; kind: "task" | "list"; child_list_id: string | null; tags: string; [key: string]: unknown };

function fail(message: string, code: string, field?: string, extra?: Record<string, unknown>): never {
  throw new LedgerError(message, { code, field, extra });
}
function text(value: string, field: string): void {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_FIELD_CHARS) fail(`${field} must be nonblank and at most ${MAX_FIELD_CHARS} characters.`, "INVALID_FIELD", field);
  assertWellFormedText(value, field);
}
function actor(value: string): void { text(value, "actor_id"); }
function workIdText(value: string, field: string): void {
  if (typeof value !== "string" || value.length > MAX_FIELD_CHARS) fail(`${field} must be a stored string ID.`, "INVALID_FIELD", field);
  assertWellFormedText(value, field);
}
function id(prefix: string): string { return `${prefix}-${randomBytes(8).toString("hex")}`; }
function ledger(db: Db, value: string): Ledger {
  text(value, "ledger_id");
  const row = db.prepare("SELECT id, repo_path, status FROM ledgers WHERE id=?").get(value) as Ledger | undefined;
  if (!row) throw new LedgerError("Ledger not found. Use find_ledgers to recover and copy the complete ledger_id.", {
    code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh",
  });
  return row;
}
function list(db: Db, value: string): List {
  workIdText(value, "list_id");
  const row = db.prepare("SELECT id, ledger_id, parent_item_id, revision FROM lists WHERE id=?").get(value) as List | undefined;
  if (!row) fail("List not found.", "LIST_NOT_FOUND", "list_id");
  return row;
}
function item(db: Db, value: string): Item {
  workIdText(value, "item_id");
  const row = db.prepare("SELECT i.*, l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?").get(value) as Item | undefined;
  if (!row) missingItem(db, value);
  return row;
}
function limit(value: number | undefined): number {
  const result = value ?? 100;
  if (!Number.isSafeInteger(result) || result < 1 || result > LIMIT) fail(`limit must be between 1 and ${LIMIT}.`, "INVALID_LIMIT", "limit");
  return result;
}
function selection(db: Db, values?: string[]): string[] | null {
  if (values === undefined) return null;
  if (!Array.isArray(values) || !values.length || values.length > LIMIT) fail(`ledger_ids must contain between 1 and ${LIMIT} IDs.`, "INVALID_LEDGER_SELECTION", "ledger_ids");
  const ids = [...new Set(values)].sort();
  for (const value of ids) ledger(db, value);
  return ids;
}
function tags(values: string[]): string[] {
  if (!Array.isArray(values) || !values.every(value => typeof value === "string" && value.length <= MAX_NORMALIZED_LOOKUP_CHARS)) fail("tags must be an array of bounded strings.", "INVALID_TAG", "tags");
  return canonicalTags(values);
}
function storedTags(value: string, identity: Record<string, unknown>): string[] {
  const result = parseStoredJson(value, "tags", identity);
  if (!Array.isArray(result) || !result.every(entry => typeof entry === "string")) fail("Stored tags are not a string array.", "INVALID_STORED_TAGS", "tags", identity);
  try { return canonicalTags(result); }
  catch (error) {
    if (error instanceof LedgerError) error.extra = { ...error.extra, ...identity };
    throw error;
  }
}
function cursor(value: string | undefined, scope: string, fingerprint?: string): string[] | undefined {
  if (value === undefined) return undefined;
  let parsed: { version: number; scope: string; after: unknown; fingerprint?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || parsed.version !== 1 || typeof parsed.scope !== "string" || !Array.isArray(parsed.after) || !parsed.after.every(entry => typeof entry === "string")) throw new Error();
  } catch { return fail("Invalid continuation cursor.", "INVALID_CURSOR", "cursor"); }
  if (parsed.scope !== scope) fail("The cursor belongs to different filters. Restart without a cursor.", "CURSOR_MISMATCH", "cursor");
  if (fingerprint !== undefined) {
    if (typeof parsed.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(parsed.fingerprint)) {
      throw new LedgerError("Invalid continuation cursor. Restart without a cursor.", { code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" });
    }
    if (parsed.fingerprint !== fingerprint) {
      throw new LedgerError("The matching records changed. Restart without a cursor.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" });
    }
  }
  return parsed.after as string[];
}
function nextCursor(scope: string, after: string[], fingerprint?: string): string {
  return encodeBoundedCursor({ version: 1, scope, after, ...(fingerprint === undefined ? {} : { fingerprint }) });
}
function datedCursor(after: string[] | undefined): void {
  if (!after) return;
  // Stored IDs and timestamps may predate today's writers. Callers validate
  // the exact scoped ordering tuple instead of its spelling.
  if (after.length !== 2) fail("Invalid cursor position.", "INVALID_CURSOR", "cursor");
}
function revision(actual: number, expected: number, field: string): void {
  if (!Number.isSafeInteger(expected) || expected < 1) fail(`${field} must be a positive safe integer.`, "INVALID_REVISION", field);
  if (expected !== actual) throw new LedgerError("The record changed. Read its latest state before deciding again.", { code: "REVISION_CONFLICT", field, retry: "after_refresh", extra: { current_revision: actual, expected_revision: expected } });
}
function bumpAncestors(db: Db, initial: Iterable<string>): void {
  const pending = [...initial];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const row = list(db, current);
    if (!Number.isSafeInteger(row.revision) || row.revision >= Number.MAX_SAFE_INTEGER) fail("List revision is exhausted.", "REVISION_EXHAUSTED");
    const parent = row.parent_item_id === null ? null : item(db, row.parent_item_id);
    if (parent !== null && (parent.kind !== "list" || parent.child_list_id !== current || parent.ledger_id !== row.ledger_id)) {
      throw new LedgerError("The list and its parent item do not have matching ownership and links.", {
        code: "LIST_PARENT_MISMATCH", field: "list_id", retry: "manual_decision", extra: { list_id: current },
      });
    }
    db.prepare("UPDATE lists SET revision=revision+1 WHERE id=?").run(current);
    if (parent !== null) pending.push(parent.list_id);
  }
}
function workEvent(db: Db, args: { ledger_id: string; list_id: string; related_list_id?: string; subject_kind?: "item" | "list"; subject_id: string; actor_id: string; event_type: string; old_value?: unknown; new_value?: unknown; at: string }): void {
  db.prepare(`INSERT INTO work_events (ledger_id,list_id,related_list_id,subject_kind,subject_id,actor_id,event_type,old_value_json,new_value_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(args.ledger_id, args.list_id, args.related_list_id ?? null, args.subject_kind ?? "item", args.subject_id, args.actor_id, args.event_type,
    args.old_value === undefined ? null : JSON.stringify(args.old_value), args.new_value === undefined ? null : JSON.stringify(args.new_value), args.at);
}

export function appendLedgerNote(db: Db, args: { ledger_id: string; actor_id: string; text: string; request_id?: string }) {
  actor(args.actor_id); text(args.text, "text");
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "append_ledger_note", actor_id: args.actor_id,
    request_id: args.request_id, payload: { text: args.text } });
  return executeWriteWithReceipt(db, request, () => db.transaction(() => {
    requireOpenLedger(db, args.ledger_id, {});
    const note = { note_id: id("N"), ledger_id: args.ledger_id, actor_id: args.actor_id, text: args.text, created_at: nowIso() };
    db.prepare("INSERT INTO ledger_notes (id,ledger_id,actor_id,text,created_at) VALUES (?,?,?,?,?)").run(note.note_id, note.ledger_id, note.actor_id, note.text, note.created_at);
    return note;
  }).immediate());
}

export function listLedgerNotes(db: Db, args: { snapshot?: boolean; ledger_id: string; note_id?: string; query?: string; cursor?: string; limit?: number; max_chars?: number; order?: "oldest" | "newest"; include_text?: boolean }) {
  const pageLimit = limit(args.limit), budget = args.max_chars ?? MAX_FIELD_CHARS;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > MAX_FIELD_CHARS) fail(`max_chars must be between 1 and ${MAX_FIELD_CHARS}.`, "INVALID_MAX_CHARS", "max_chars");
  if (args.order !== undefined && args.order !== "oldest" && args.order !== "newest") fail("Use oldest or newest.", "INVALID_FIELD", "order");
  const newest = args.order === "newest";
  let filter = "ledger_id=?";
  const params = [args.ledger_id];
  if (args.note_id !== undefined) {
    text(args.note_id, "note_id");
    filter += " AND id=?";
    params.push(args.note_id);
  }
  if (args.query !== undefined) {
    text(args.query, "query");
    registerTextContains(db);
    filter += " AND ledger_text_contains(text,?)";
    params.push(args.query);
  }
  registerTimestampSortKey(db);
  return db.transaction(() => {
    ledger(db, args.ledger_id);
    const window = noteWindow(db, "ledger_notes", args, filter, params);
    const scope = JSON.stringify({ ledger_id: args.ledger_id, order: newest ? "newest" : undefined, query: args.query, note_id: args.note_id, snapshot: window.boundary });
    const hash = createHash("sha256");
    // Appends in the same millisecond have random IDs. Resolve the cursor's
    // stable note ID to its current rowid inside this snapshot only.
    const columns = [CREATED_AT_INSTANT, CREATED_AT_FALLBACK, "rowid"];
    const order = columns.map(column => newest ? column + " DESC" : column).join(",");
    const keys = db.prepare(`SELECT created_at,id FROM ledger_notes WHERE ${window.filter} ORDER BY ${order}`)
      .raw().iterate(...window.params) as Iterable<unknown[]>;
    let total = 0;
    for (const key of keys) { hash.update(JSON.stringify(key)).update("\n"); total++; }
    const fingerprint = hash.digest("hex"), after = cursor(args.cursor, scope, fingerprint);
    datedCursor(after);
    const anchor = after ? db.prepare(`SELECT rowid FROM ledger_notes WHERE ${window.filter} AND created_at=? AND id=?`)
      .safeIntegers().pluck().get(...window.params, after[0], after[1]) as bigint | undefined : undefined;
    if (after && anchor === undefined) fail("Invalid ledger-note cursor position.", "INVALID_CURSOR", "cursor");
    const instant = after ? timestampSortKey(after[0]) : undefined;
    type Note = { note_id: string; ledger_id: string; actor_id: string; text?: string; created_at: string };
    const rows = db.prepare(`SELECT id AS note_id,ledger_id,actor_id,${args.include_text === false ? "" : "text,"}created_at FROM ledger_notes WHERE ${window.filter}
      ${after ? `AND (${columns.join(",")}) ${newest ? "<" : ">"} (?,?,?)` : ""} ORDER BY ${order} LIMIT ?`)
      .iterate(...window.params, ...(after ? [instant, instant === UNKNOWN_TIMESTAMP_SORT_KEY ? after[0] : "", anchor] : []), pageLimit + 1) as Iterable<Note>;
    const notes: Note[] = [];
    let chars = 0, more = false;
    for (const row of rows) {
      const size = JSON.stringify(row).length;
      if (notes.length === pageLimit || (notes.length > 0 && chars + size > budget)) { more = true; break; }
      notes.push(row); chars += size;
    }
    const last = notes.at(-1);
    return { ledger_id: args.ledger_id, ...window.info, total, returned: notes.length, notes, serialized_chars: chars,
      next_cursor: more && last ? window.wrap(nextCursor(scope, [last.created_at, last.note_id], fingerprint)) : null };
  }).deferred();
}

export function setItemTags(db: Db, args: { item_id: string; list_id: string; tags: string[]; expected_list_revision: number; actor_id: string }) {
  actor(args.actor_id); workIdText(args.list_id, "list_id");
  const normalized = tags(args.tags);
  return db.transaction(() => {
    const row = item(db, args.item_id);
    if (row.list_id !== args.list_id) throw new LedgerError("The item moved to another list. Read get_list_item before deciding on a change in its current owner.", {
      code: "ITEM_MOVED", field: "list_id", retry: "after_refresh", extra: { current_list_id: row.list_id, current_ledger_id: row.ledger_id, suggested_tools: ["get_list_item"] },
    });
    const owner = list(db, row.list_id);
    requireOpenLedger(db, row.ledger_id, {});
    revision(owner.revision, args.expected_list_revision, "expected_list_revision");
    if (row.kind !== "task") fail("Only tasks can have tags, and this item is a nested list. Tag the tasks inside it instead.", "ITEM_NOT_TASK", "item_id");
    const before = storedTags(row.tags, { ledger_id: row.ledger_id, list_id: row.list_id, item_id: row.id }), encoded = JSON.stringify(normalized), changed = JSON.stringify(before) !== encoded;
    if (changed) {
      // Older task records could exceed this limit. Unchanged sets remain valid,
      // but no new oversized tag set may be stored.
      if (encoded.length > MAX_FIELD_CHARS) fail("Serialized tags exceed the field limit.", "INVALID_TAG", "tags");
      requireWorkHistory(db, "list_items", row.id, ["tags"]);
      db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(encoded, row.id);
      workEvent(db, { ledger_id: row.ledger_id, list_id: row.list_id, subject_id: row.id, actor_id: args.actor_id,
        event_type: "tags_changed", old_value: { tags: before }, new_value: { tags: normalized }, at: nowIso() });
      bumpAncestors(db, [row.list_id]);
    }
    return { item_id: row.id, ledger_id: row.ledger_id, tags: normalized, changed, list_revision: list(db, row.list_id).revision };
  }).immediate();
}

/** Records only what changed, so history does not copy large unchanged task data. */
function changedData(before: unknown, after: unknown): { before: object; after: object } | undefined {
  if (JSON.stringify(before) === JSON.stringify(after)) return undefined;
  const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!plain(before) || !plain(after)) return { before: { data: before }, after: { data: after } };
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => Object.hasOwn(before, key) !== Object.hasOwn(after, key) || JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  if (keys.length === 0) return undefined; // The same values in another key order.
  const pick = (value: Record<string, unknown>) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
  return { before: { data_fields: pick(before) }, after: { data_fields: pick(after) } };
}

export function editTask(db: Db, args: { item_id: string; list_id: string; expected_list_revision: number; actor_id: string; content?: string; data?: unknown }) {
  actor(args.actor_id); workIdText(args.list_id, "list_id");
  if (args.content === undefined && args.data === undefined) fail("Pass content, data or both.", "NO_CHANGES", "content");
  if (args.content !== undefined) text(args.content, "content");
  // null clears the data; every other value replaces it.
  const encoded = args.data === undefined || args.data === null ? null : jsonText(args.data, "data");
  return db.transaction(() => {
    const row = item(db, args.item_id);
    if (row.list_id !== args.list_id) throw new LedgerError("The item moved to another list. Read get_list_item before deciding on a change in its current owner.", {
      code: "ITEM_MOVED", field: "list_id", retry: "after_refresh", extra: { current_list_id: row.list_id, current_ledger_id: row.ledger_id, suggested_tools: ["get_list_item"] },
    });
    const owner = list(db, row.list_id);
    requireOpenLedger(db, row.ledger_id, {});
    revision(owner.revision, args.expected_list_revision, "expected_list_revision");
    if (row.kind !== "task") fail("Only tasks can be edited, and this item is a nested list.", "ITEM_NOT_TASK", "item_id");
    const stored = db.prepare("SELECT content,data_json,status FROM list_items WHERE id=?").get(row.id) as { content: string; data_json: string | null; status: string | null };
    if (stored.status === "done") throw new LedgerError("Use append_task_note to add context to a completed task. To edit its instructions, reopen it with reopen_list_items first.", {
      code: "TASK_DONE", field: "item_id", retry: "manual_decision", extra: { suggested_tools: ["append_task_note", "reopen_list_items"] },
    });
    const identity = { ledger_id: row.ledger_id, list_id: row.list_id, item_id: row.id };
    const previous = stored.data_json === null ? null : parseStoredJson(stored.data_json, "data", identity);
    const next = encoded === null ? null : parseStoredJson(encoded, "data", identity);
    const contentChanged = args.content !== undefined && args.content !== stored.content;
    const data = args.data === undefined ? undefined : changedData(previous, next), dataChanged = data !== undefined;
    if (contentChanged || dataChanged) {
      requireWorkHistory(db, "list_items", row.id, [...(contentChanged ? ["content"] : []), ...(dataChanged ? ["data_json"] : [])]);
      if (contentChanged) db.prepare("UPDATE list_items SET content=? WHERE id=?").run(args.content, row.id);
      if (dataChanged) db.prepare("UPDATE list_items SET data_json=? WHERE id=?").run(encoded, row.id);
      workEvent(db, { ledger_id: row.ledger_id, list_id: row.list_id, subject_id: row.id, actor_id: args.actor_id, event_type: "edited",
        old_value: { ...(contentChanged ? { content: stored.content } : {}), ...data?.before },
        new_value: { ...(contentChanged ? { content: args.content } : {}), ...data?.after }, at: nowIso() });
      bumpAncestors(db, [row.list_id]);
    }
    return { item_id: row.id, ledger_id: row.ledger_id, changed: [...(contentChanged ? ["content"] : []), ...(dataChanged ? ["data"] : [])] as ("content" | "data")[],
      list_revision: list(db, row.list_id).revision };
  }).immediate();
}

type TaskSearchArgs = { live?: boolean; list_id?: string; ledger_ids?: string[]; project_key?: string; status?: "pending" | "done" | "all"; query?: string; tags?: string[]; assigned_to?: string | null;
  search_notes?: boolean; noted_since?: string;
  data_filter?: { path: string[]; equals: string | number | boolean | null };
  created_since?: string; completed_since?: string; include_data?: boolean; include_resolution?: boolean; include_list_revision?: boolean; limit?: number; cursor?: string; max_bytes?: number };
type TaskSearchRecord = { item_id: string; list_id: string; list_revision?: number; ledger_id: string; content: string; status: "pending" | "done"; tags: string[];
  note_count?: number; attachment_count?: number; matching_note_id?: string;
  assigned_to: string | null; created_by: string; created_at: string; completed_by: string | null; completed_at: string | null; resolution?: unknown; data?: unknown };
type TaskSearchStub = Pick<TaskSearchRecord, "item_id" | "list_id" | "ledger_id" | "list_revision" | "matching_note_id" | "note_count" | "attachment_count"> & { truncated: true };
type TaskSearchResult = { total: number; returned: number; next_cursor: string | null; tasks: TaskSearchRecord[] };
type BudgetedTaskSearchResult = Omit<TaskSearchResult, "tasks"> & { tasks: (TaskSearchRecord | TaskSearchStub)[]; budget_scope: "result_data"; max_bytes: number };

export function searchTasks(db: Db, args: TaskSearchArgs & { max_bytes?: undefined }): TaskSearchResult;
export function searchTasks(db: Db, args: TaskSearchArgs & { max_bytes: number }): BudgetedTaskSearchResult;
export function searchTasks(db: Db, args: TaskSearchArgs): TaskSearchResult | BudgetedTaskSearchResult;
export function searchTasks(db: Db, args: TaskSearchArgs): TaskSearchResult | BudgetedTaskSearchResult {
  const pageLimit = limit(args.limit), status = args.status ?? "all", normalized = tags(args.tags ?? []);
  const maxBytes = args.max_bytes;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > COMPACT_MAX_BYTES)) {
    fail(`max_bytes must be a safe integer between 1 and ${COMPACT_MAX_BYTES}.`, "INVALID_MAX_BYTES", "max_bytes");
  }
  if (!["all", "pending", "done"].includes(status)) fail("status must be all, pending, or done.", "INVALID_FILTER", "status");
  const filter = args.data_filter;
  if (filter !== undefined) {
    if (!filter || !Array.isArray(filter.path) || !filter.path.length || filter.path.length > MAX_JSON_DEPTH
      || filter.path.some(key => typeof key !== "string" || key.length > MAX_FIELD_CHARS)
      || (filter.equals !== null && !["string", "boolean", "number"].includes(typeof filter.equals))
      || (typeof filter.equals === "string" && filter.equals.length > MAX_FIELD_CHARS)) {
      fail("Supply a nonempty path of string keys and a scalar or null for equals.", "INVALID_FILTER", "data_filter");
    }
    stringifyJsonValue(filter.equals, "data_filter.equals", true);
  }
  if (args.query !== undefined) text(args.query, "query");
  if (args.assigned_to !== undefined && args.assigned_to !== null) text(args.assigned_to, "assigned_to");
  const createdSince = args.created_since === undefined ? undefined : queryTimestamp(args.created_since, "created_since");
  const completedSince = args.completed_since === undefined ? undefined : queryTimestamp(args.completed_since, "completed_since");
  if (completedSince && status === "pending") fail("completed_since selects currently completed tasks and conflicts with status=pending.", "INVALID_FILTER", "completed_since");
  const notedSince = args.noted_since === undefined ? undefined : queryTimestamp(args.noted_since, "noted_since");
  if (notedSince && args.search_notes === false) fail("noted_since requires task notes. Omit search_notes=false.", "INVALID_FILTER", "search_notes");
  const searchNotes = args.query !== undefined && args.search_notes !== false;
  if (searchNotes) registerTextContains(db);
  return db.transaction(() => {
    const selected = selection(db, args.ledger_ids);
    const projectKey = args.project_key === undefined ? undefined : projectLedgers(db, args.project_key).project_key;
    const scope = JSON.stringify({ ledger_ids: selected, status, query: args.query ?? null, tags: normalized, ...(args.live && { live: true }),
      ...(projectKey !== undefined && { project_key: projectKey }),
      ...(args.list_id !== undefined && { list_id: args.list_id }),
      ...(searchNotes && { search_notes: true }),
      ...(notedSince && { noted_since: notedSince }),
      ...(filter && { data_filter: createHash("sha256").update(JSON.stringify([filter.path, filter.equals])).digest("hex") }),
      assigned_to: args.assigned_to === undefined ? { omitted: true } : args.assigned_to, created_since: createdSince ?? null, completed_since: completedSince ?? null });
    const after = cursor(args.cursor, scope);
    datedCursor(after);
    const where = ["i.kind='task'"], params: (string | number)[] = [];
    if (selected) { where.push(`l.ledger_id IN (${selected.map(() => "?").join(",")})`); params.push(...selected); }
    if (projectKey !== undefined) { where.push("l.ledger_id IN (SELECT id FROM ledgers WHERE project_key COLLATE BINARY=?)"); params.push(projectKey); }
    if (args.list_id !== undefined) { where.push("i.list_id=?"); params.push(list(db, args.list_id).id); }
    // The writer's fixed-width UTC timestamps already sort in index order.
    // Probe only keys in this snapshot. Any other spelling (or invalid date)
    // requires the instant comparator for both the cursor and the page.
    const liveAfter = args.live ? after : undefined;
    const instant = liveAfter && timestampSortKey(liveAfter[0]);
    const legacyAnchor = liveAfter && (instant === UNKNOWN_TIMESTAMP_SORT_KEY || new Date(instant!).toISOString() !== liveAfter[0]);
    const mixed = legacyAnchor || db.prepare(`SELECT 1 FROM list_items i ${selected || projectKey !== undefined ? "JOIN lists l ON l.id=i.list_id" : ""}
      WHERE ${where.join(" AND ")} AND (typeof(i.created_at)<>'text' OR
      i.created_at COLLATE BINARY IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',i.created_at,'+0 seconds')) LIMIT 1`).get(...params);
    const order = mixed
      ? `ledger_timestamp_sort_key(i.created_at),CASE WHEN ledger_timestamp_sort_key(i.created_at)=${UNKNOWN_TIMESTAMP_SORT_KEY} THEN i.created_at ELSE '' END,i.id`
      : "i.created_at,i.id";
    if (status === "pending") where.push("i.status IS NOT 'done'");
    else if (status === "done") where.push("i.status='done'");
    if (args.assigned_to === null) where.push("i.assigned_to IS NULL");
    else if (args.assigned_to !== undefined) {
      where.push("i.assigned_to IN (?,?)"); params.push(args.assigned_to, args.assigned_to.trim());
    }
    if (createdSince) { where.push("ledger_timestamp_millis(i.created_at,'created_at',l.ledger_id,i.id)>=?"); params.push(Date.parse(createdSince)); }
    if (completedSince) { where.push("i.status='done' AND ledger_timestamp_millis(i.completed_at,'completed_at',l.ledger_id,i.id)>=?"); params.push(Date.parse(completedSince)); }
    if (normalized.length) {
      // Validate scoped tag fields before SQLite's JSON predicate can lose the
      // offending record identity. This intentionally precedes the later JS
      // content filter, matching the existing SQL tag-filter order. No item
      // data or resolution is read here.
      const candidates = db.prepare(`SELECT i.id AS item_id,i.list_id,l.ledger_id,i.tags
        FROM list_items i JOIN lists l ON l.id=i.list_id WHERE ${where.join(" AND ")}`)
        .iterate(...params) as Iterable<{ item_id: string; list_id: string; ledger_id: string; tags: string }>;
      for (const row of candidates) storedTags(row.tags, { item_id: row.item_id, list_id: row.list_id, ledger_id: row.ledger_id });
      where.push("NOT EXISTS (SELECT 1 FROM json_each(?) q WHERE NOT EXISTS (SELECT 1 FROM json_each(i.tags) t WHERE t.type='text' AND ledger_normalize_tag(t.value)=q.value))");
      params.push(JSON.stringify(normalized));
    }
    const from = `FROM list_items i JOIN lists l ON l.id=i.list_id WHERE ${where.join(" AND ")}`;
    type Row = { item_id: string; list_id: string; list_revision?: number; ledger_id: string; content: string; status: "pending" | "done"; tags: string;
      assigned_to: string | null; created_by: string; created_at: string; completed_by: string | null; completed_at: string | null;
      resolution_json?: string | null; data_json?: string | null };
    const revision = args.include_list_revision === true ? ",l.revision AS list_revision" : "";
    const columns = `i.id AS item_id,i.list_id,l.ledger_id${revision},i.content,CASE WHEN i.status='done' THEN 'done' ELSE 'pending' END AS status,i.tags,i.assigned_to,i.created_by,i.created_at,i.completed_by,i.completed_at${args.include_resolution === false ? "" : ",i.resolution_json"}${args.include_data === true ? ",i.data_json" : ""}`;
    // Stream ordered matching keys for the cursor guard, retaining at most one
    // page plus a continuation marker. Content is read only for text filtering;
    // JavaScript case folding preserves the existing Unicode search behavior.
    type TaskKey = { id: string; created_at: string; list_id: string; ledger_id: string; list_revision?: number };
    const query = args.query?.toLowerCase(), pageKeys: TaskKey[] = [], hash = args.live ? undefined : createHash("sha256");
    const matchesContent = !searchNotes && query !== undefined ? textMatcher(query) : undefined;
    // With a cutoff, the same note must meet both the time and text filters.
    // Otherwise preserve the instruction-first shortcut.
    const noteConditions = [
      notedSince && "ledger_timestamp_millis(a.created_at,'created_at',a.ledger_id,a.id)>=?",
      searchNotes && "ledger_text_contains(a.content,?)",
    ].filter(Boolean).join(" AND ");
    const noteMatch = `(SELECT a.id FROM attachments a WHERE a.ledger_id=l.ledger_id AND a.subject_kind='item' AND a.subject_id=i.id
      AND CASE WHEN ${TASK_NOTE_ROLE} THEN ${noteConditions} END=1
      ORDER BY ${TASK_NOTE_ORDER} LIMIT 1)`;
    const matchColumn = notedSince ? `,${noteMatch} AS hit`
      : searchNotes ? `,CASE WHEN ledger_text_contains(i.content,?) THEN 1 ELSE ${noteMatch} END AS hit`
      : matchesContent ? ",i.content" : "";
    const matchParams = notedSince ? [Date.parse(notedSince), ...(searchNotes ? [query] : [])] : searchNotes ? [query, query] : [];
    const matches = new Map<string, string>();
    // Use SQLite's own collation and instant ordering even if the anchor
    // was removed or stopped matching. Count matches on both sides.
    const boundary = liveAfter && (mixed ? [instant, instant === UNKNOWN_TIMESTAMP_SORT_KEY ? liveAfter[0] : "", liveAfter[1]] : liveAfter);
    const beyond = boundary ? ",(" + order + ") > (" + boundary.map(() => "?").join(",") + ") AS beyond" : "";
    let total = 0, anchorFound = !!args.live || after === undefined;
    const candidates = db.prepare(`SELECT i.id,i.created_at,i.list_id,l.ledger_id${revision}${matchColumn}${beyond}${filter ? ",i.data_json" : ""} ${from} ORDER BY ${order}`)
      .iterate(...matchParams, ...(boundary ?? []), ...params) as Iterable<TaskKey & { beyond?: number; content?: string; hit?: 1 | string | null; data_json?: string | null }>;
    for (const row of candidates) {
      if (row.hit === null || (matchesContent && !matchesContent(row.content!))) continue;
      if (filter) {
        if (row.data_json == null) continue;
        let value = parseStoredJson(row.data_json, "data", { ledger_id: row.ledger_id, list_id: row.list_id, item_id: row.id }, true);
        for (const key of filter.path) {
          if (value === null || typeof value !== "object" || isDeferredJsonNumber(value) || !Object.hasOwn(value, key)
            || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key))) {
            value = undefined;
            break;
          }
          value = (value as Record<string, unknown>)[key];
        }
        assertNotDeferredJsonNumber(value);
        if (value !== filter.equals) continue;
      }
      total++;
      if (row.beyond === 0) continue;
      hash?.update(JSON.stringify([row.created_at, row.id, ...(typeof row.hit === "string" ? [row.hit] : [])])).update("\n");
      if (after && !anchorFound) {
        if (row.created_at === after[0] && row.id === after[1]) anchorFound = true;
        continue;
      }
      if (pageKeys.length <= pageLimit) {
        if (typeof row.hit === "string") matches.set(row.id, row.hit);
        pageKeys.push({ id: row.id, created_at: row.created_at, list_id: row.list_id, ledger_id: row.ledger_id, list_revision: row.list_revision });
      }
    }
    const fingerprint = hash?.digest("hex");
    if (fingerprint) cursor(args.cursor, scope, fingerprint);
    if (!anchorFound) fail("The cursor position is not a matching task. Restart without a cursor.", "INVALID_CURSOR", "cursor");
    const page = pageKeys.slice(0, pageLimit);
    const project = ({ tags: encoded, data_json, resolution_json, ...row }: Row): TaskSearchRecord => {
      const identity = { ledger_id: row.ledger_id, list_id: row.list_id, item_id: row.item_id };
      return { ...row, tags: storedTags(encoded, identity),
        ...taskAttachmentCounts(db, row.ledger_id, row.item_id),
        ...(matches.has(row.item_id) ? { matching_note_id: matches.get(row.item_id) } : {}),
        ...(args.include_resolution === false ? {} : { resolution: resolution_json === null ? null : parseStoredJson(resolution_json!, "resolution", identity) }),
        ...(args.include_data === true ? { data: data_json === null || data_json === undefined ? null : parseStoredJson(data_json, "data", identity) } : {}) };
    };
    const continuation = (next: number) => next < pageKeys.length && next > 0
      ? nextCursor(scope, [page[next - 1].created_at, page[next - 1].id], fingerprint) : null;
    if (maxBytes === undefined) {
      const rows = page.length ? db.prepare(`SELECT ${columns} FROM list_items i JOIN lists l ON l.id=i.list_id
        WHERE i.id IN (${page.map(() => "?").join(",")}) ORDER BY ${order}`).all(...page.map(key => key.id)) as Row[] : [];
      return { total, returned: rows.length, next_cursor: continuation(rows.length), tasks: rows.map(project) };
    }
    const result = (tasks: (TaskSearchRecord | TaskSearchStub)[], next: number): BudgetedTaskSearchResult => ({
      total, returned: tasks.length, next_cursor: continuation(next), tasks, budget_scope: "result_data", max_bytes: maxBytes,
    });
    const pageBytes = makeCompactPageSizer("tasks");
    const fits = (tasks: (TaskSearchRecord | TaskSearchStub)[], next: number) => {
      try { return pageBytes(result(tasks, next)) <= maxBytes; }
      catch (error) {
        if (error instanceof LedgerError && error.code === "CURSOR_TOO_LARGE") return false;
        throw error;
      }
    };
    const tooSmall = (): never => fail("max_bytes cannot fit a task identity and its required continuation.", "BUDGET_TOO_SMALL", "max_bytes");
    const counts: ReturnType<typeof taskAttachmentCounts>[] = [];
    const finish = (tasks: (TaskSearchRecord | TaskSearchStub)[], next: number) => {
      const output = result(tasks, next);
      // Spend only the space left after choosing records and the final cursor.
      // Prioritize note links, then keep both evidence counts together.
      let remaining = maxBytes - pageBytes(output);
      for (const links of [true, false]) {
        for (const [index, task] of tasks.entries()) {
          if (!("truncated" in task) || !counts[index]) continue;
          const match = matches.get(task.item_id);
          if (links && match === undefined) continue;
          const extra = links ? { matching_note_id: match } : counts[index];
          const added = compactJsonBytes(extra) - 1; // Replace braces with one comma.
          if (added <= remaining) {
            tasks[index] = { ...task, ...extra };
            remaining -= added;
          }
        }
      }
      if (compactJsonBytes(output) > maxBytes) tooSmall();
      return output;
    };
    const records: (TaskSearchRecord | undefined)[] = [];
    const detail = db.prepare(`SELECT ${columns} FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?`);
    const recordAt = (index: number) => {
      if (records[index] !== undefined) return records[index]!;
      const row = detail.get(page[index].id) as Row | undefined;
      if (!row) fail("A matching task is missing from its read snapshot.", "INVALID_STORED_DATA", "item_id", { item_id: page[index].id });
      const record = project(row);
      if (record.attachment_count !== undefined) counts[index] = { note_count: record.note_count, attachment_count: record.attachment_count };
      return records[index] = record;
    };
    const stub = (key: TaskKey): TaskSearchStub => ({ item_id: key.id, list_id: key.list_id, ledger_id: key.ledger_id,
      ...(key.list_revision === undefined ? {} : { list_revision: key.list_revision }), truncated: true });
    // A terminal tail may fit because it needs no cursor. Keep any record that
    // fits a fresh page complete, even when that makes the tail impossible.
    const terminalPage = () => {
      if (page.length !== pageKeys.length) tooSmall();
      const tail: (TaskSearchRecord | TaskSearchStub)[] = page.map((row, index) => {
        const record = recordAt(index);
        return fits([record], index + 1) ? record : stub(row);
      });
      if (!fits(tail, page.length)) tooSmall();
      for (let index = 0; index < tail.length; index++) {
        const before = tail[index];
        tail[index] = recordAt(index);
        if (!fits(tail, page.length)) tail[index] = before;
      }
      return finish(tail, page.length);
    };
    const tasks: (TaskSearchRecord | TaskSearchStub)[] = [];
    let next = 0;
    for (const key of page) {
      const identity = stub(key);
      // A full record contains every identity field plus more metadata, so if
      // its stub cannot fit an existing page, its body cannot fit either.
      if (tasks.length > 0 && !fits([...tasks, identity], next + 1)) break;
      let record: TaskSearchRecord | TaskSearchStub = recordAt(next);
      if (!fits([...tasks, record], next + 1)) {
        if (fits([record], next + 1)) break;
        record = identity;
        if (!fits([...tasks, record], next + 1)) { if (tasks.length === 0) return terminalPage(); break; }
      }
      if (record === identity) records[next] = undefined;
      tasks.push(record); next++;
    }
    if ((tasks.length === 0 && pageKeys.length > 0) || !fits(tasks, next)) tooSmall();
    return finish(tasks, next);
  }).deferred();
}

type TagSource = { tags: string; ledger_id: string; seq?: number; public_id?: string | null; item_id?: string; list_id?: string };
// search_bugs owns project, verdict and path matching. Read its matches, so the two tools cannot disagree.
function* searchedBugTags(db: Db, search: ReturnType<typeof normalizeBugSearch>): Generator<TagSource> {
  const stored = db.prepare("SELECT tags,ledger_id,seq,public_id FROM bugs WHERE ledger_id=? AND seq=?");
  for (const match of bugSearchMatches(db, search, true).rows()) yield stored.get(match.ledger_id, match.seq) as TagSource;
}

export function tagCloud(db: Db, args: { ledger_ids?: string[]; project_key?: string; kind?: "bug" | "task" | "all"; status?: "open" | "closed" | "all";
  verdict?: string; dir?: string; file?: string; limit?: number }) {
  // Tasks have no verdict or source location, so these filters alone select bug tags.
  const bugOnly = (["verdict", "dir", "file"] as const).filter(field => args[field] !== undefined);
  const pageLimit = limit(args.limit), kind = args.kind ?? (bugOnly.length > 0 ? "bug" : "all"), status = args.status ?? "all";
  if (!["bug", "task", "all"].includes(kind)) fail("kind must be bug, task, or all.", "INVALID_FILTER", "kind");
  if (!["open", "closed", "all"].includes(status)) fail("status must be open, closed, or all.", "INVALID_FILTER", "status");
  if (bugOnly.length > 0 && kind !== "bug") {
    fail(`${bugOnly.join(", ")} ${bugOnly.length === 1 ? "filters" : "filter"} bugs only. Set kind to "bug" or omit kind. Tasks have no verdict or source location.`, "INVALID_FILTER", bugOnly[0]);
  }
  return db.transaction(() => {
    const selected = selection(db, args.ledger_ids), counts = new Map<string, { tag: string; bug_count: number; task_count: number; total: number }>();
    const project = args.project_key === undefined ? undefined : existingProjectKey(db, args.project_key);
    if (project !== undefined && !db.prepare("SELECT 1 FROM ledgers WHERE project_key COLLATE BINARY=? LIMIT 1").get(project)) throw noLedgersForKey(project);
    // A call without the new filters keeps its original query.
    const search = bugOnly.length > 0 || project !== undefined
      ? normalizeBugSearch({ ledger_ids: args.ledger_ids, project_key: args.project_key, status, verdict: args.verdict, dir: args.dir, file: args.file }, db) : undefined;
    for (const source of kind === "all" ? ["bug", "task"] : [kind]) {
      const where = source === "bug" ? ["1=1"] : ["i.kind='task'"], ledgerColumn = source === "bug" ? "b.ledger_id" : "l.ledger_id", params: string[] = [];
      if (selected) { where.push(`${ledgerColumn} IN (${selected.map(() => "?").join(",")})`); params.push(...selected); }
      if (project !== undefined) { where.push(`${ledgerColumn} IN (SELECT id FROM ledgers WHERE project_key COLLATE BINARY=?)`); params.push(project); }
      if (status !== "all") where.push(source === "bug" ? `b.resolution${status === "open" ? "=" : "!="}'open'` : status === "open" ? "i.status IS NOT 'done'" : "i.status='done'");
      const sql = source === "bug" ? `SELECT b.tags,b.ledger_id,b.seq,b.public_id FROM bugs b WHERE ${where.join(" AND ")}` : `SELECT i.tags,i.id AS item_id,i.list_id,l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE ${where.join(" AND ")}`;
      for (const row of source === "bug" && search ? searchedBugTags(db, search) : db.prepare(sql).iterate(...params) as Iterable<TagSource>) {
        const identity = source === "bug" ? { ledger_id: row.ledger_id, bug_id: row.public_id ?? formatBugId(row.seq!) }
          : { ledger_id: row.ledger_id, list_id: row.list_id, item_id: row.item_id };
        for (const name of storedTags(row.tags, identity)) {
          const value = counts.get(name) ?? { tag: name, bug_count: 0, task_count: 0, total: 0 };
          if (source === "bug") value.bug_count++; else value.task_count++;
          value.total++; counts.set(name, value);
        }
      }
    }
    const sorted = [...counts.values()].sort((a, b) => b.total - a.total || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
    return { kind, status, total_tags: sorted.length, returned: Math.min(sorted.length, pageLimit), truncated: sorted.length > pageLimit, tags: sorted.slice(0, pageLimit) };
  }).deferred();
}

export type RecordEndpoint = { kind: "bug" | "item"; ledger_id: string; record_id: string };
type Endpoint = { kind: "bug" | "item"; id: string; ledger_id: string };
type LinkRow = { id: string; left_kind: "bug" | "item"; left_id: string; left_ledger_id: string; right_kind: "bug" | "item"; right_id: string; right_ledger_id: string; actor_id: string; created_at: string };

function endpoint(db: Db, input: RecordEndpoint, allowRemoved = false): Endpoint {
  ledger(db, input.ledger_id);
  if (input.kind === "item") workIdText(input.record_id, "record_id");
  else text(input.record_id, "record_id");
  if (input.kind === "bug") {
    const seq = resolveBugSeq(db, input.ledger_id, input.record_id);
    const row = db.prepare("SELECT uid FROM bugs WHERE ledger_id=? AND seq=?").get(input.ledger_id, seq) as { uid: string | null } | undefined;
    if (!row?.uid) fail("Bug identity is unavailable.", "BUG_NOT_FOUND", "record_id");
    return { kind: "bug", id: row.uid, ledger_id: input.ledger_id };
  }
  if (input.kind !== "item") fail("Record kind must be bug or item.", "INVALID_RECORD_KIND", "kind");
  const current = db.prepare("SELECT l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?")
    .get(input.record_id) as { ledger_id: string } | undefined;
  const owner = current?.ledger_id ?? (allowRemoved ? lastItemLedger(db, input.record_id) : undefined);
  if (owner === undefined) missingItem(db, input.record_id);
  if (owner !== input.ledger_id) fail("Use the item's current or last owning ledger.", "ITEM_WRONG_LEDGER", "ledger_id", { current_ledger_id: owner });
  return { kind: "item", id: input.record_id, ledger_id: owner };
}
function endpointView(db: Db, value: Endpoint, reader: ReturnType<typeof makeReferenceReader>) {
  if (value.kind === "bug") {
    const row = reader.bug(value.id);
    if (!row) return { kind: value.kind, ledger_id: value.ledger_id, record_id: value.id, title: null, available: false };
    if (typeof row.title !== "string") throw new LedgerError("The linked bug has an invalid stored title.", {
      code: "INVALID_STORED_DATA", field: "title", retry: "manual_decision",
      extra: { ledger_id: row.ledger_id, bug_id: row.bug_id },
    });
    const { bug_id, ...details } = row;
    return { kind: value.kind, ...details, record_id: bug_id, available: true };
  }
  const row = reader.item(value.id);
  if (row && typeof row.title !== "string") throw new LedgerError("The linked item has invalid stored content.", {
    code: "INVALID_STORED_DATA", field: "content", retry: "manual_decision",
    extra: { ledger_id: row.ledger_id, item_id: value.id },
  });
  if (row) return { kind: value.kind, ...row, record_id: value.id, available: true };
  return { kind: value.kind, ledger_id: lastItemLedger(db, value.id) ?? value.ledger_id, record_id: value.id, title: null, available: false };
}
function linkView(db: Db, row: LinkRow, reader = makeReferenceReader(db, "none"), views?: Map<string, ReturnType<typeof endpointView>>) {
  const view = (value: Endpoint) => {
    if (!views) return endpointView(db, value, reader);
    // Missing endpoints may use the link's historical ledger as a fallback.
    const key = JSON.stringify([value.kind, value.id, value.ledger_id]);
    let result = views.get(key);
    if (!result) { result = endpointView(db, value, reader); views.set(key, result); }
    return { ...result };
  };
  return { link_id: row.id, relation: "related" as const, actor_id: row.actor_id, created_at: row.created_at,
    left: view({ kind: row.left_kind, id: row.left_id, ledger_id: row.left_ledger_id }),
    right: view({ kind: row.right_kind, id: row.right_id, ledger_id: row.right_ledger_id }) };
}

// Keep the complete snapshot in write receipts, including on retries from older clients.
function compactLink<T extends ReturnType<typeof linkView>>(link: T) {
  const summarize = (end: T["left"]) => end.kind === "item" && end.title !== null
    ? { ...end, ...itemTitle(end.title) } : end;
  return { ...link, left: summarize(link.left), right: summarize(link.right) };
}

export function addRelatedLink(db: Db, args: { left: RecordEndpoint; right: RecordEndpoint; actor_id: string; request_id?: string }) {
  actor(args.actor_id);
  const request = prepareWriteRequest({ ledger_id: args.left.ledger_id, operation: "add_related_link",
    actor_id: args.actor_id, request_id: args.request_id, payload: { left: args.left, right: args.right } });
  const link = executeWriteWithReceipt(db, request, () => db.transaction(() => {
    const first = endpoint(db, args.left), second = endpoint(db, args.right);
    // The pair constraint uses SQLite's native text order, which differs from
    // JavaScript for some preserved IDs and database text encodings.
    const order = db.prepare("SELECT (?<? OR (?=? AND ?<?)) AS ordered")
      .get(first.kind, second.kind, first.kind, second.kind, first.id, second.id) as { ordered: number };
    const [left, right] = order.ordered ? [first, second] : [second, first];
    if (left.kind === right.kind && left.id === right.id) fail("A record cannot be related to itself.", "SELF_LINK");
    requireOpenLedger(db, left.ledger_id, {}); requireOpenLedger(db, right.ledger_id, {});
    const previous = db.prepare("SELECT * FROM record_links WHERE left_kind=? AND left_id=? AND right_kind=? AND right_id=?").get(left.kind, left.id, right.kind, right.id) as LinkRow | undefined;
    if (previous) return { ...linkView(db, previous), created: false };
    const row: LinkRow = { id: id("R"), left_kind: left.kind, left_id: left.id, left_ledger_id: left.ledger_id,
      right_kind: right.kind, right_id: right.id, right_ledger_id: right.ledger_id, actor_id: args.actor_id, created_at: nowIso() };
    db.prepare(`INSERT INTO record_links (id,left_kind,left_id,left_ledger_id,right_kind,right_id,right_ledger_id,actor_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(row.id, row.left_kind, row.left_id, row.left_ledger_id, row.right_kind, row.right_id, row.right_ledger_id, row.actor_id, row.created_at);
    return { ...linkView(db, row), created: true };
  }).immediate());
  return compactLink(link);
}

export function listRelatedLinks(db: Db, args: RecordEndpoint & { cursor?: string; limit?: number }) {
  const pageLimit = limit(args.limit);
  return db.transaction(() => {
    const owner = endpoint(db, args, true), scope = JSON.stringify({ kind: owner.kind, id: owner.id });
    const where = "((left_kind=? AND left_id=?) OR (right_kind=? AND right_id=?))", params = [owner.kind, owner.id, owner.kind, owner.id];
    const hash = createHash("sha256"), framedHash = createHash("sha256");
    let total = 0, nativeIdsOnly = true;
    // Stream only membership and ordering keys. Endpoint metadata remains live
    // within each page, and large evidence and attachments are not read.
    for (const row of db.prepare(`SELECT id FROM record_links WHERE ${where} ORDER BY id`).iterate(...params) as IterableIterator<{ id: string }>) {
      hash.update(row.id).update("\n");
      framedHash.update(JSON.stringify(row.id)).update("\n");
      nativeIdsOnly &&= /^R-[0-9a-f]{16}$/.test(row.id);
      total++;
    }
    // Preserve issued native cursors; arbitrary legacy IDs need framing so an
    // embedded newline cannot disguise a different matching membership.
    const fingerprint = (nativeIdsOnly ? hash : framedHash).digest("hex"), after = cursor(args.cursor, scope, fingerprint);
    if (after && (after.length !== 1 || !db.prepare(`SELECT 1 FROM record_links WHERE ${where} AND id=?`)
      .get(...params, after[0]))) fail("Invalid related-link cursor position.", "INVALID_CURSOR", "cursor");
    const rows = db.prepare(`SELECT * FROM record_links WHERE ${where}${after ? " AND id>?" : ""} ORDER BY id LIMIT ?`).all(...params, ...(after ?? []), pageLimit + 1) as LinkRow[];
    const page = rows.slice(0, pageLimit), last = page.at(-1);
    const views = page.length > 1 ? new Map<string, ReturnType<typeof endpointView>>() : undefined;
    const reader = makeReferenceReader(db, "all");
    return { total, returned: page.length, links: page.map(row => compactLink(linkView(db, row, reader, views))), next_cursor: rows.length > pageLimit && last ? nextCursor(scope, [last.id], fingerprint) : null };
  }).deferred();
}

export function removeRelatedLink(db: Db, args: { link_id: string; actor_id: string }) {
  actor(args.actor_id); text(args.link_id, "link_id");
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM record_links WHERE id=?").get(args.link_id) as LinkRow | undefined;
    if (!row) return { link_id: args.link_id, removed: false };
    const view = linkView(db, row);
    requireOpenLedger(db, view.left.ledger_id, {}); requireOpenLedger(db, view.right.ledger_id, {});
    db.prepare("DELETE FROM record_links WHERE id=?").run(row.id);
    return { link_id: row.id, removed: true };
  }).immediate();
}

export function moveBug(db: Db, args: { ledger_id: string; bug_id: string; target_ledger_id: string; expected_revision: number; actor_id: string }) {
  if (db.inTransaction) fail("move_bug must own its transaction. Call it outside an existing transaction so foreign-key deferral cannot affect unrelated writes.", "NESTED_MOVE_UNSUPPORTED");
  actor(args.actor_id);
  return db.transaction(() => {
    const source = ledger(db, args.ledger_id), target = ledger(db, args.target_ledger_id);
    const seq = resolveBugSeq(db, source.id, args.bug_id);
    requireOpenLedger(db, source.id, {}); requireOpenLedger(db, target.id, {});
    const bug = db.prepare("SELECT uid,public_id,revision FROM bugs WHERE ledger_id=? AND seq=?").get(source.id, seq) as { uid: string; public_id: string | null; revision: number } | undefined;
    if (!bug?.uid) fail("Bug identity is unavailable.", "BUG_NOT_FOUND", "bug_id");
    revision(bug.revision, args.expected_revision, "expected_revision");
    const oldId = publicBugId(db, source.id, seq);
    if (source.id === target.id) return { moved: false, from_ledger_id: source.id, ledger_id: target.id, old_bug_id: oldId, bug_id: oldId, revision: bug.revision, locations_remapped: 0 };
    if (bug.revision >= Number.MAX_SAFE_INTEGER) fail("Bug revision is exhausted.", "REVISION_EXHAUSTED", "expected_revision");
    const locations = db.prepare("SELECT idx,path FROM bug_locations WHERE ledger_id=? AND bug_seq=? ORDER BY idx").all(source.id, seq) as { idx: number; path: string }[];
    const remapped = locations.map(location => {
      const absolute = resolve(source.repo_path, location.path), next = relative(target.repo_path, absolute);
      if (!next || next === ".." || next.startsWith(`..${sep}`) || isAbsolute(next)) fail("The target repository must contain every recorded file. Choose a ledger whose repository includes those absolute paths; evidence was not changed.", "BUG_MOVE_LOCATION_OUTSIDE_TARGET", "target_ledger_id", { path: absolute });
      return { idx: location.idx, path: next.split(sep).join("/") };
    });
    const next = nextBugSeq(db, target.id), at = nowIso();
    // Composite child foreign keys have no ON UPDATE action. Deferral keeps the
    // parent and all historical child rows in one transaction without copying.
    db.pragma("defer_foreign_keys = ON");
    db.prepare("UPDATE bugs SET ledger_id=?,seq=?,revision=revision+1 WHERE uid=?").run(target.id, next, bug.uid);
    for (const table of ["bug_locations", "bug_notes", "edit_log"]) db.prepare(`UPDATE ${table} SET ledger_id=?,bug_seq=? WHERE ledger_id=? AND bug_seq=?`).run(target.id, next, source.id, seq);
    const updateLocation = db.prepare("UPDATE bug_locations SET path=? WHERE ledger_id=? AND bug_seq=? AND idx=?");
    for (const location of remapped) updateLocation.run(location.path, target.id, next, location.idx);
    db.prepare("UPDATE attachments SET ledger_id=?,subject_id=? WHERE ledger_id=? AND subject_kind='bug' AND ledger_attachment_bug_seq(subject_id)=?")
      .run(target.id, formatBugId(next), source.id, seq);
    // Reserve every old local number, including repeated departures of a bug
    // whose stable public prefix never changes.
    db.prepare("INSERT INTO bug_move_aliases (source_ledger_id,source_seq,alias_id,bug_uid,created_at,actor_id) VALUES (?,?,?,?,?,?)")
      .run(source.id, seq, formatBugId(seq), bug.uid, at, args.actor_id);
    requireEditLogCapacity(db);
    db.prepare("INSERT INTO edit_log (ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason) VALUES (?,?,?,?,?,?,?,0,?)")
      .run(target.id, next, at, args.actor_id, "ledger_id", source.id, target.id, "Moved with original notes, evidence, attachments and lifecycle history preserved.");
    return { moved: true, from_ledger_id: source.id, ledger_id: target.id, old_bug_id: oldId, bug_id: publicBugId(db, target.id, next),
      revision: bug.revision + 1, locations_remapped: remapped.filter((location, index) => location.path !== locations[index].path).length };
  }).immediate();
}

function listDepth(db: Db, listId: string): number {
  let current = list(db, listId), depth = 1;
  const seen = new Set<string>();
  while (current.parent_item_id !== null) {
    if (seen.has(current.id)) fail("List hierarchy contains a cycle.", "LIST_CYCLE");
    seen.add(current.id); current = list(db, item(db, current.parent_item_id).list_id); depth++;
    if (depth > MAX_LIST_DEPTH) fail("List hierarchy exceeds supported depth.", "LIST_DEPTH_EXCEEDED");
  }
  return depth;
}

export function moveTask(db: Db, args: { item_id: string; source_list_id: string; target_list_id: string; expected_source_revision: number; expected_target_revision: number; actor_id: string }) {
  actor(args.actor_id); workIdText(args.source_list_id, "source_list_id");
  return db.transaction(() => {
    const row = item(db, args.item_id);
    if (row.list_id !== args.source_list_id) throw new LedgerError("The item moved to another source list. Read get_list_item before deciding on another move.", {
      code: "ITEM_MOVED", field: "source_list_id", retry: "after_refresh", extra: { current_list_id: row.list_id, current_ledger_id: row.ledger_id, suggested_tools: ["get_list_item"] },
    });
    const source = list(db, row.list_id), target = list(db, args.target_list_id);
    requireOpenLedger(db, source.ledger_id, {}); requireOpenLedger(db, target.ledger_id, {});
    revision(source.revision, args.expected_source_revision, "expected_source_revision");
    revision(target.revision, args.expected_target_revision, "expected_target_revision");
    if (source.id === target.id) return { item_id: row.id, moved: false, from_ledger_id: source.ledger_id, ledger_id: target.ledger_id, from_list_id: source.id, list_id: target.id,
      source_list_revision: source.revision, target_list_revision: target.revision, moved_lists: 0 };
    const movedItem = { id: row.id, list_id: source.id };
    const descendants: string[] = [], itemOwners = [movedItem], pending = row.child_list_id !== null ? [{ id: row.child_list_id, parent: row.id, depth: 1 }] : [];
    const seen = new Set<string>();
    let subtreeDepth = 0;
    while (pending.length) {
      const current = pending.pop()!;
      if (seen.has(current.id)) fail("Nested-list hierarchy contains a cycle.", "LIST_CYCLE");
      seen.add(current.id);
      if (current.depth > MAX_LIST_DEPTH) fail("Nested-list hierarchy exceeds supported depth.", "LIST_DEPTH_EXCEEDED");
      const child = list(db, current.id);
      if (child.ledger_id !== source.ledger_id) fail("Nested lists have inconsistent ledger ownership.", "LIST_OWNER_MISMATCH");
      if (child.parent_item_id !== current.parent) fail("A nested list does not point back to its owning item.", "LIST_PARENT_MISMATCH", "item_id");
      descendants.push(current.id); subtreeDepth = Math.max(subtreeDepth, current.depth);
      for (const entry of db.prepare("SELECT id,child_list_id FROM list_items WHERE list_id=? ORDER BY position,id").all(current.id) as { id: string; child_list_id: string | null }[]) {
        itemOwners.push({ id: entry.id, list_id: current.id }); if (entry.child_list_id !== null) pending.push({ id: entry.child_list_id, parent: entry.id, depth: current.depth + 1 });
      }
    }
    if (seen.has(target.id)) fail("A nested list cannot move into itself or a descendant.", "LIST_CYCLE", "target_list_id");
    if (listDepth(db, target.id) + subtreeDepth > MAX_LIST_DEPTH) fail(`List nesting cannot exceed ${MAX_LIST_DEPTH} levels.`, "LIST_DEPTH_EXCEEDED", "target_list_id");
    type PositionRow = { id: string; list_id: string; position: number };
    const sourceItems = db.prepare("SELECT id,list_id,position FROM list_items WHERE list_id=? AND id!=? ORDER BY position,id").all(source.id, row.id) as PositionRow[];
    const targetItems = db.prepare("SELECT id,list_id,position FROM list_items WHERE list_id=? ORDER BY position,id").all(target.id) as PositionRow[];
    targetItems.push({ id: row.id, list_id: source.id, position: row.position as number });
    const position = db.prepare("UPDATE list_items SET list_id=?,position=? WHERE id=?");
    sourceItems.forEach((value, index) => {
      const next = (index + 1) * 1000;
      if (value.list_id !== source.id || value.position !== next) position.run(source.id, next, value.id);
    });
    targetItems.forEach((value, index) => {
      const next = (index + 1) * 1000;
      if (value.list_id !== target.id || value.position !== next) position.run(target.id, next, value.id);
    });
    const sameLedger = source.ledger_id === target.ledger_id;
    if (!sameLedger) {
      for (const child of descendants) db.prepare("UPDATE lists SET ledger_id=? WHERE id=?").run(target.ledger_id, child);
      for (const value of itemOwners) db.prepare("UPDATE attachments SET ledger_id=? WHERE subject_kind='item' AND subject_id=? AND ledger_id=?").run(target.ledger_id, value.id, source.ledger_id);
    }
    const at = nowIso();
    for (const value of sameLedger ? [movedItem] : itemOwners) {
      if (value !== movedItem) workIdText(value.id, "item_id");
      const sourceList = value.list_id;
      const targetList = value === movedItem ? target.id : sourceList;
      const before = { ledger_id: source.ledger_id, list_id: sourceList }, after = { ledger_id: target.ledger_id, list_id: targetList };
      workEvent(db, { ledger_id: source.ledger_id, list_id: sameLedger ? targetList : sourceList,
        related_list_id: sourceList === targetList ? undefined : sameLedger ? sourceList : targetList,
        subject_id: value.id, actor_id: args.actor_id, event_type: sameLedger ? "moved" : "moved_out", old_value: before, new_value: after, at });
      if (!sameLedger) workEvent(db, { ledger_id: target.ledger_id, list_id: targetList,
        related_list_id: sourceList === targetList ? undefined : sourceList, subject_id: value.id, actor_id: args.actor_id,
        event_type: "moved_in", old_value: before, new_value: after, at });
    }
    if (!sameLedger) for (const listId of descendants) {
      const before = { ledger_id: source.ledger_id, list_id: listId }, after = { ledger_id: target.ledger_id, list_id: listId };
      for (const [ledgerId, eventType] of [[source.ledger_id, "moved_out"], [target.ledger_id, "moved_in"]] as const) {
        workEvent(db, { ledger_id: ledgerId, list_id: listId, subject_kind: "list", subject_id: listId,
          actor_id: args.actor_id, event_type: eventType, old_value: before, new_value: after, at });
      }
    }
    bumpAncestors(db, new Set([source.id, target.id, ...descendants]));
    return { item_id: row.id, moved: true, from_ledger_id: source.ledger_id, ledger_id: target.ledger_id, from_list_id: source.id, list_id: target.id,
      source_list_revision: list(db, source.id).revision, target_list_revision: list(db, target.id).revision, moved_lists: descendants.length };
  }).immediate();
}
