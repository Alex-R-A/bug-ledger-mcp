import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";
import { encodeBoundedCursor } from "./cursors.js";
import { resolveBugRef } from "./identity.js";
import { appendRecordNote, hasRecordNotes, matchingNoteColumn, noteSince, requireNoteCount, NOTE_CHARS, recordNoteCount, recordNotes, type NoteInput, type NotePageArgs } from "./record-notes.js";
import { registerTextContains } from "./text-search.js";
import { getLedger, isActionableBug, makeCanonicalResolver, requireOpenLedger } from "./ops.js";
import { LedgerError, MAX_FIELD_CHARS, RESOLUTIONS, VERDICTS, assertWellFormedText, formatBugId, itemTitle, nowIso, parseEnum, parseStoredJson, stringifyJsonValue } from "./util.js";

type QueueMode = "fifo" | "lifo";
type ItemState = "waiting" | "reserved" | "parked" | "done";
type ClaimState = "reserved" | "released" | "done" | "empty";
type QueueReference = { kind: "bug" | "item"; ledger_id: string; record_id: string };
interface QueueRow {
  id: string; ledger_id: string; name: string; mode: QueueMode;
  revision: number; created_by: string; created_at: string;
}
interface ItemRow {
  id: string; queue_id: string; seq: number; content: string; data_json?: string | null;
  reference_kind: "bug" | "item" | null; reference_id: string | null; reference_ledger_id: string | null;
  enqueued_by: string; created_at: string; enqueue_payload: string; state: ItemState;
  active_claim_id: string | null; completed_by: string | null; completed_at: string | null;
  parked_reason: string | null; parked_by: string | null; parked_at: string | null;
}
interface ClaimRow {
  id: string; queue_id: string; request_id: string; actor_id: string; item_id: string | null;
  state: ClaimState; reserved_at: string; finished_at: string | null; finished_by: string | null;
}

export const queueItemOutput = z.strictObject({
  item_id: z.string(), queue_id: z.string(), sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  content: z.string(), state: z.enum(["waiting", "reserved", "parked", "done"]),
  reference: z.strictObject({ kind: z.enum(["bug", "item"]), ledger_id: z.string(), record_id: z.string(), title: z.string().nullable(), available: z.boolean(),
    title_truncated: z.literal(true).optional(),
    resolution: z.enum(RESOLUTIONS).optional(), verdict: z.enum(VERDICTS).optional(),
    actionable: z.boolean().describe("True for an unresolved, unrefuted report without a duplicate classification. Follow a duplicate's canonical reference for any remaining bug work.").optional(),
    canonical_bug_ref: z.strictObject({ ledger_id: z.string(), bug_id: z.string() }).optional() }).nullable(),
  enqueued_by: z.string(), created_at: z.string(),
  reservation: z.strictObject({ reservation_token: z.string(), actor_id: z.string(), reserved_at: z.string() }).nullable(),
  completed_by: z.string().nullable(), completed_at: z.string().nullable(), data: z.unknown().optional(),
  result: z.unknown().optional().describe("What the worker saved when finishing. Absent when nothing was saved."),
  note_count: z.number().int().positive().optional().describe("Follow-ups available through get_queue_item."),
  parked_reason: z.string().nullable(), parked_by: z.string().nullable(), parked_at: z.string().nullable(),
});

function fail(message: string, code: string, field?: string): never { throw new LedgerError(message, { code, field }); }
function text(value: unknown, field: string, maximum = MAX_FIELD_CHARS, allowBlank = false): asserts value is string {
  if (typeof value !== "string" || (!allowBlank && !value.trim()) || value.length > maximum) fail(`${field} must be ${allowBlank ? "" : "nonblank "}text of at most ${maximum} characters.`, "INVALID_TEXT", field);
  assertWellFormedText(value, field);
}
function size(value: number | undefined, fallback: number, field: string, minimum: number, maximum: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) fail(`${field} must be an integer from ${minimum} to ${maximum}.`, "INVALID_LIMIT", field);
  return result;
}
function id(prefix: string): string { return `${prefix}-${randomBytes(16).toString("hex")}`; }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonicalData(encoded: string | null, identity: Record<string, unknown> = {}): string | null {
  if (encoded === null) return null;
  return JSON.stringify(parseStoredJson(encoded, "data", identity), (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const ordered: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) ordered[key] = (value as Record<string, unknown>)[key];
    return ordered;
  })!;
}
function queue(db: Db, queueId: string): QueueRow {
  const row = db.prepare("SELECT * FROM queues WHERE id=?").get(queueId) as QueueRow | undefined;
  if (!row) fail("Queue not found. Use list_queues with its owning ledger to discover queue IDs.", "QUEUE_NOT_FOUND", "queue_id");
  validateQueueMode(row);
  return row;
}
function validateQueueMode(row: QueueRow): void {
  if (row.mode !== "fifo" && row.mode !== "lifo") {
    throw new LedgerError("The queue has an unrecognized stored mode. Inspect its data before continuing.", {
      code: "INVALID_STORED_DATA", field: "mode", retry: "manual_decision",
      extra: { queue_id: row.id, ledger_id: row.ledger_id, mode: row.mode },
    });
  }
}
function queueView(row: QueueRow) {
  validateQueueMode(row);
  return { queue_id: row.id, ledger_id: row.ledger_id, name: row.name, mode: row.mode,
    revision: row.revision, created_by: row.created_by, created_at: row.created_at };
}
function bump(db: Db, row: QueueRow): void {
  if (!Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision >= Number.MAX_SAFE_INTEGER) fail("Queue revision is exhausted.", "REVISION_EXHAUSTED");
  db.prepare("UPDATE queues SET revision=revision+1 WHERE id=?").run(row.id);
  row.revision++;
}
const ITEM_COLUMNS = "id,queue_id,seq,content,reference_kind,reference_id,reference_ledger_id,enqueued_by,created_at,enqueue_payload,state,active_claim_id,completed_by,completed_at,parked_reason,parked_by,parked_at";
function item(db: Db, itemId: string, includeData = true): ItemRow {
  const row = db.prepare(`SELECT ${ITEM_COLUMNS}${includeData ? ",data_json" : ""} FROM queue_items WHERE id=?`).get(itemId) as ItemRow | undefined;
  if (!row) fail("Queue item not found.", "QUEUE_ITEM_NOT_FOUND", "item_id");
  return row;
}
function lastItemLedger(db: Db, itemId: string) {
  return db.prepare("SELECT ledger_id FROM work_events WHERE subject_kind='item' AND subject_id=? ORDER BY id DESC LIMIT 1")
    .pluck().get(itemId) as string | undefined;
}
function reference(db: Db, input: QueueReference, search = false): { kind: "bug" | "item"; id: string; ledger_id: string; storedOnly?: true } {
  if (!input || (input.kind !== "bug" && input.kind !== "item")) fail("reference.kind must be bug or item.", "INVALID_REFERENCE", "reference");
  text(input.ledger_id, "reference.ledger_id"); text(input.record_id, "reference.record_id", MAX_FIELD_CHARS, input.kind === "item");
  if (input.kind === "bug") {
    const resolved = resolveBugRef(db, { ledger_id: input.ledger_id, bug_id: input.record_id }, "reference");
    return { kind: "bug", id: resolved.uid, ledger_id: input.ledger_id };
  }
  getLedger(db, input.ledger_id);
  const current = db.prepare("SELECT l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?").pluck().get(input.record_id) as string | undefined;
  const owner = current ?? (search ? lastItemLedger(db, input.record_id) : undefined);
  if (owner === undefined) {
    // Without history, each retained entry can confirm only its own saved address.
    if (search && db.prepare("SELECT 1 FROM queue_items WHERE reference_kind='item' AND reference_id=? AND reference_ledger_id=? LIMIT 1")
      .get(input.record_id, input.ledger_id)) {
      return { kind: "item", id: input.record_id, ledger_id: input.ledger_id, storedOnly: true };
    }
    fail("The referenced list item does not exist.", "ITEM_NOT_FOUND", "reference.record_id");
  }
  if (owner !== input.ledger_id) throw new LedgerError("The item belongs to another ledger. Retry with current_ledger_id as reference.ledger_id.", {
    code: "ITEM_WRONG_LEDGER", field: "reference.ledger_id", retry: "after_refresh", extra: { current_ledger_id: owner },
  });
  return { kind: "item", id: input.record_id, ledger_id: input.ledger_id };
}
type ReferenceRow = Pick<ItemRow, "id" | "queue_id" | "reference_kind" | "reference_id" | "reference_ledger_id">;
function referenceView(db: Db, row: ReferenceRow, includeBugResolution: boolean, resolveCanonical?: ReturnType<typeof makeCanonicalResolver>) {
  if (!row.reference_kind) return null;
  if (row.reference_kind === "bug") {
    const target = db.prepare(`SELECT ledger_id,seq,public_id,title${includeBugResolution ? ",resolution,verdict,duplicate_of_uid" : ""} FROM bugs WHERE uid=?`).get(row.reference_id) as {
      ledger_id: string; seq: number; public_id: string | null; title: string;
      resolution: typeof RESOLUTIONS[number]; verdict: string; duplicate_of_uid: string | null;
    } | undefined;
    return target
      ? { kind: "bug" as const, ledger_id: target.ledger_id, record_id: target.public_id ?? formatBugId(target.seq), title: target.title, available: true,
        ...(includeBugResolution ? { resolution: target.resolution, verdict: target.verdict, actionable: isActionableBug(target),
          ...(target.duplicate_of_uid == null ? {} : { canonical_bug_ref: (resolveCanonical ?? makeCanonicalResolver(db))(target.duplicate_of_uid).ref }) } : {}) }
      : { kind: "bug" as const, ledger_id: row.reference_ledger_id!, record_id: row.reference_id!, title: null, available: false };
  }
  const target = db.prepare("SELECT l.ledger_id,i.content FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?").get(row.reference_id) as { ledger_id: string; content: string } | undefined;
  if (target) {
    if (typeof target.content !== "string") throw new LedgerError("Invalid stored queue reference title.", {
      code: "INVALID_STORED_DATA", field: "reference.title", retry: "manual_decision", extra: { queue_id: row.queue_id, item_id: row.id },
    });
    return { kind: "item" as const, ledger_id: target.ledger_id, record_id: row.reference_id!, ...itemTitle(target.content), available: true };
  }
  return { kind: "item" as const, ledger_id: lastItemLedger(db, row.reference_id!) ?? row.reference_ledger_id!, record_id: row.reference_id!, title: null, available: false };
}
function claimView(row: ClaimRow) {
  return { reservation_token: row.id, request_id: row.request_id, actor_id: row.actor_id, state: row.state,
    reserved_at: row.reserved_at, finished_at: row.finished_at, finished_by: row.finished_by };
}
function itemView(db: Db, row: ItemRow, includeData = true, includeBugResolution = false, resolveCanonical?: ReturnType<typeof makeCanonicalResolver>) {
  const active = row.state === "reserved" && row.active_claim_id
    ? db.prepare("SELECT id,actor_id,reserved_at FROM queue_claims WHERE id=?").get(row.active_claim_id) as Pick<ClaimRow, "id" | "actor_id" | "reserved_at"> | undefined : undefined;
  const outcome = row.state === "done" ? storedResult(db, row.id) : undefined;
  const result = { item_id: row.id, queue_id: row.queue_id, sequence: row.seq, content: row.content, state: row.state,
    ...recordNoteCount(db, "queue", row.id),
    reference: referenceView(db, row, includeBugResolution, resolveCanonical), enqueued_by: row.enqueued_by, created_at: row.created_at,
    reservation: active ? { reservation_token: active.id, actor_id: active.actor_id, reserved_at: active.reserved_at } : null,
    completed_by: row.completed_by, completed_at: row.completed_at,
    parked_reason: row.parked_reason, parked_by: row.parked_by, parked_at: row.parked_at,
    ...(outcome === undefined ? {} : { result: parseStoredJson(outcome, "result", { queue_id: row.queue_id, item_id: row.id }) }),
    ...(includeData ? { data: row.data_json == null ? null : parseStoredJson(row.data_json, "data", { queue_id: row.queue_id, item_id: row.id }) } : {}) };
  const validated = queueItemOutput.safeParse(result);
  if (!validated.success) {
    throw new LedgerError("Stored queue entry cannot be returned safely. Inspect the indicated record before retrying.", {
      code: "INVALID_STORED_DATA", field: validated.error.issues[0]?.path.map(String).join(".") || "item", retry: "manual_decision",
      extra: { ...(typeof row.queue_id === "string" ? { queue_id: row.queue_id } : {}),
        ...(typeof row.id === "string" ? { item_id: row.id } : {}) },
    });
  }
  return result;
}
function encode(value: object): string { return encodeBoundedCursor(value); }
function decode(value: string | undefined, scope: string): Record<string, unknown> | undefined {
  if (value === undefined) return;
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); }
  catch { fail("Invalid queue cursor. Restart without a cursor.", "INVALID_CURSOR", "cursor"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as Record<string, unknown>).version !== 1) fail("Invalid queue cursor. Restart without a cursor.", "INVALID_CURSOR", "cursor");
  const result = parsed as Record<string, unknown>;
  if (result.scope !== scope) fail("Queue cursor belongs to different filters. Restart without a cursor.", "CURSOR_MISMATCH", "cursor");
  return result;
}
function stale(): never { throw new LedgerError("The queue changed. Restart without a cursor.", { code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" }); }

export function createQueue(db: Db, args: { ledger_id: string; name: string; mode: string; actor_id: string }) {
  text(args.ledger_id, "ledger_id"); text(args.name, "name", 200); text(args.actor_id, "actor_id");
  text(args.mode, "mode");
  const mode = parseEnum(args.mode, ["fifo", "lifo"], "mode") as QueueMode;
  return db.transaction(() => {
    requireOpenLedger(db, args.ledger_id, {});
    const existing = db.prepare("SELECT * FROM queues WHERE ledger_id=? AND name=?").get(args.ledger_id, args.name.trim()) as QueueRow | undefined;
    if (existing) {
      validateQueueMode(existing);
      if (existing.mode !== mode) fail("A queue with this name already uses a different mode. Use its existing mode or choose another name.", "QUEUE_NAME_TAKEN", "name");
      return { queue: queueView(existing), created: false };
    }
    const row: QueueRow = { id: id("Q"), ledger_id: args.ledger_id, name: args.name.trim(), mode, revision: 1, created_by: args.actor_id, created_at: nowIso() };
    db.prepare("INSERT INTO queues (id,ledger_id,name,mode,created_by,created_at) VALUES (?,?,?,?,?,?)").run(row.id, row.ledger_id, row.name, row.mode, row.created_by, row.created_at);
    return { queue: queueView(row), created: true };
  }).immediate();
}

interface QueueEntryInput { content?: string; data?: unknown; reference?: QueueReference }
const MAX_BATCH_ENTRIES = 200;

/** Validates one new entry and the fingerprints that recognize its retry. */
function prepareEntry(entry: QueueEntryInput, actorId: string, at: string, batch?: number) {
  const field = (name: string) => `${at}${name}`;
  if (entry.content !== undefined) text(entry.content, field("content"));
  if (entry.content === undefined && entry.reference === undefined) fail("Provide content or a reference to existing Ledger work.", "QUEUE_ITEM_EMPTY", field("content"));
  if (entry.reference !== undefined && (!entry.reference || typeof entry.reference !== "object" || Array.isArray(entry.reference)
    || (entry.reference.kind !== "bug" && entry.reference.kind !== "item"))) {
    fail("reference must identify a bug or list item with kind, ledger_id and record_id.", "INVALID_REFERENCE", field("reference"));
  }
  if (entry.reference !== undefined) {
    text(entry.reference.ledger_id, field("reference.ledger_id")); text(entry.reference.record_id, field("reference.record_id"), MAX_FIELD_CHARS, entry.reference.kind === "item");
  }
  const data = entry.data === undefined ? null : encodedJson(entry.data, field("data"));
  // Compare original addresses before resolving them: retries still work after
  // moves/removal, without storing a second copy of large content/data values.
  const fingerprint = (encodedData: string | null) => digest(JSON.stringify({ actor_id: actorId, content: entry.content ?? null, data: encodedData,
    reference: entry.reference === undefined ? null : { kind: entry.reference.kind, ledger_id: entry.reference.ledger_id, record_id: entry.reference.record_id },
    ...(batch === undefined ? {} : { batch }) }));
  const normalizedData = canonicalData(data);
  return { entry, data, fingerprint, normalizedData, payload: fingerprint(normalizedData) };
}
function encodedJson(value: unknown, field: string): string {
  try {
    const encoded = stringifyJsonValue(value, field, true);
    if (encoded === undefined || encoded.length > MAX_FIELD_CHARS) fail(`${field} must be JSON of at most ${MAX_FIELD_CHARS} characters.`, "INVALID_JSON", field);
    return encoded;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    return fail(`${field} must be JSON-serializable.`, "INVALID_JSON", field);
  }
}
type PreparedEntry = ReturnType<typeof prepareEntry>;

function previousEntry(db: Db, owner: QueueRow, requestKey: string, prepared: PreparedEntry): string | undefined {
  const existing = db.prepare("SELECT id,enqueue_payload,data_json FROM queue_items WHERE queue_id=? AND enqueue_request_id=?")
    .get(owner.id, requestKey) as { id: string; enqueue_payload: string; data_json: string | null } | undefined;
  if (!existing) return undefined;
  // Schema-17 receipts used the original JSON key order. Check that frozen
  // fingerprint with the original stored bytes, without rewriting it.
  const matches = existing.enqueue_payload === prepared.payload || (existing.enqueue_payload === prepared.fingerprint(existing.data_json)
    && canonicalData(existing.data_json, { queue_id: owner.id, item_id: existing.id }) === prepared.normalizedData);
  if (!matches) requestConflict();
  return existing.id;
}
function requestConflict(): never {
  return fail("request_id was already used with different enqueue arguments. Reuse original values for retries; use a new ID for new work.", "REQUEST_ID_CONFLICT", "request_id");
}
function insertEntries(db: Db, owner: QueueRow, actorId: string, entries: { prepared: PreparedEntry; requestKey: string }[]): { id: string; seq: number }[] {
  requireOpenLedger(db, owner.ledger_id, {});
  const targets = entries.map(({ prepared }) => prepared.entry.reference === undefined ? null : reference(db, prepared.entry.reference));
  const maximum = (db.prepare("SELECT COALESCE(MAX(seq),0) AS maximum FROM queue_items WHERE queue_id=?").get(owner.id) as { maximum: number }).maximum;
  if (!Number.isSafeInteger(maximum) || maximum > Number.MAX_SAFE_INTEGER - entries.length) fail("Queue sequence is exhausted.", "QUEUE_SEQUENCE_EXHAUSTED");
  bump(db, owner);
  const insert = db.prepare(`INSERT INTO queue_items (id,queue_id,seq,content,data_json,reference_kind,reference_id,reference_ledger_id,enqueued_by,created_at,enqueue_request_id,enqueue_payload)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const at = nowIso();
  return entries.map(({ prepared, requestKey }, index) => {
    const itemId = id("QI"), seq = maximum + index + 1, target = targets[index];
    insert.run(itemId, owner.id, seq, prepared.entry.content ?? "", prepared.data, target?.kind ?? null, target?.id ?? null, target?.ledger_id ?? null,
      actorId, at, requestKey, prepared.payload);
    return { id: itemId, seq };
  });
}
// Legacy batches used a suffix also legal in public keys. Keep those receipts
// readable. New internal keys exceed the public limit and end in a tab, so
// neither a literal key nor an old batch member can alias them.
const legacyBatchKey = (requestId: string, index: number) => `${requestId}\tbatch\t${index}`;
const entryKey = (requestId: string, index?: number) => index === undefined && !/\tbatch\t\d+$/.test(requestId)
  ? requestId : `${requestId}\t${index ?? "single"}\t`.padEnd(129, "\t");

export function enqueueQueueItem(db: Db, args: { queue_id: string; request_id: string; actor_id: string } & QueueEntryInput) {
  text(args.queue_id, "queue_id"); text(args.request_id, "request_id", 128); text(args.actor_id, "actor_id");
  const prepared = prepareEntry(args, args.actor_id, "");
  return db.transaction(() => {
    const owner = queue(db, args.queue_id);
    const requestKey = entryKey(args.request_id);
    const existing = previousEntry(db, owner, requestKey, prepared)
      ?? (requestKey === args.request_id ? undefined : previousEntry(db, owner, args.request_id, prepared));
    if (existing !== undefined) return { queue_id: owner.id, queue_revision: owner.revision, item: itemView(db, item(db, existing)), created: false };
    if (requestKeyUsed(db, owner, entryKey(args.request_id, 0)) || requestKeyUsed(db, owner, legacyBatchKey(args.request_id, 0))) requestConflict();
    const [inserted] = insertEntries(db, owner, args.actor_id, [{ prepared, requestKey }]);
    return { queue_id: owner.id, queue_revision: owner.revision, item: itemView(db, item(db, inserted.id)), created: true };
  }).immediate();
}
function requestKeyUsed(db: Db, owner: QueueRow, requestKey: string): boolean {
  return db.prepare("SELECT 1 FROM queue_items WHERE queue_id=? AND enqueue_request_id=?").get(owner.id, requestKey) !== undefined;
}

/** Adds every entry in order or none, under one retry key. */
export function enqueueQueueItems(db: Db, args: { queue_id: string; request_id: string; actor_id: string; items: QueueEntryInput[] }) {
  text(args.queue_id, "queue_id"); text(args.request_id, "request_id", 128); text(args.actor_id, "actor_id");
  if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > MAX_BATCH_ENTRIES) {
    fail(`items must contain 1 to ${MAX_BATCH_ENTRIES} entries.`, "INVALID_ITEMS", "items");
  }
  const preparedItems = args.items.map((entry, index) => prepareEntry(entry, args.actor_id, `items.${index}.`, args.items.length));
  return db.transaction(() => {
    const owner = queue(db, args.queue_id);
    const single = entryKey(args.request_id);
    if (requestKeyUsed(db, owner, single) || (single !== args.request_id && requestKeyUsed(db, owner, args.request_id))) requestConflict();
    const key = requestKeyUsed(db, owner, legacyBatchKey(args.request_id, 0)) ? legacyBatchKey : entryKey;
    const entries = preparedItems.map((prepared, index) => ({ prepared, requestKey: key(args.request_id, index) }));
    const created = !requestKeyUsed(db, owner, entries[0].requestKey);
    const rows = created ? insertEntries(db, owner, args.actor_id, entries) : entries.map(({ prepared, requestKey }) => {
      const existing = previousEntry(db, owner, requestKey, prepared);
      return existing === undefined ? requestConflict() : { id: existing, seq: item(db, existing, false).seq };
    });
    return { queue_id: owner.id, queue_revision: owner.revision, items: rows.map(row => ({ item_id: row.id, sequence: row.seq })), created };
  }).immediate();
}

export function takeQueueItem(db: Db, args: { queue_id: string; request_id: string; actor_id: string }) {
  text(args.queue_id, "queue_id"); text(args.request_id, "request_id", 128); text(args.actor_id, "actor_id");
  return db.transaction(() => {
    const owner = queue(db, args.queue_id);
    const previous = db.prepare("SELECT * FROM queue_claims WHERE queue_id=? AND request_id=?").get(owner.id, args.request_id) as ClaimRow | undefined;
    if (previous) {
      if (previous.actor_id !== args.actor_id) fail("request_id was already used by another actor. Use your own new request ID.", "REQUEST_ID_CONFLICT", "request_id");
      const previousItem = previous.item_id === null ? null : item(db, previous.item_id);
      if (previousItem && previousItem.queue_id !== owner.id) throw new LedgerError("The reservation and item belong to different queues. Inspect their stored ownership.", {
        code: "INVALID_STORED_DATA", field: "item_id", retry: "manual_decision",
        extra: { queue_id: owner.id, item_id: previousItem.id, current_queue_id: previousItem.queue_id },
      });
      return { queue_id: owner.id, claim: claimView(previous), item: previousItem ? itemView(db, previousItem) : null, replayed: true };
    }
    requireOpenLedger(db, owner.ledger_id, {});
    const next = db.prepare(`SELECT id FROM queue_items WHERE queue_id=? AND state='waiting' ORDER BY seq ${owner.mode === "fifo" ? "ASC" : "DESC"} LIMIT 1`).get(owner.id) as { id: string } | undefined;
    const claim: ClaimRow = { id: id("QC"), queue_id: owner.id, request_id: args.request_id, actor_id: args.actor_id,
      item_id: next?.id ?? null, state: next ? "reserved" : "empty", reserved_at: nowIso(), finished_at: null, finished_by: null };
    db.prepare("INSERT INTO queue_claims (id,queue_id,request_id,actor_id,item_id,state,reserved_at) VALUES (?,?,?,?,?,?,?)").run(claim.id, claim.queue_id, claim.request_id, claim.actor_id, claim.item_id, claim.state, claim.reserved_at);
    if (next) {
      bump(db, owner);
      db.prepare("UPDATE queue_items SET state='reserved',active_claim_id=? WHERE id=?").run(claim.id, next.id);
    }
    return { queue_id: owner.id, claim: claimView(claim), item: next ? itemView(db, item(db, next.id)) : null, replayed: false };
  }).immediate();
}

type ReservationArgs = { queue_id: string; item_id: string; reservation_token: string; actor_id: string; result?: unknown; expected_note_count?: number };

// Results live beside the schema rather than in it: older builds ignore the
// table, and it exists only once a result has been saved. It has no foreign key,
// so an older build's reset can still delete queue entries.
const RESULT_TABLE = "ledger_queue_results";
function hasResults(db: Db): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(RESULT_TABLE) !== undefined;
}
function storedResult(db: Db, itemId: string): string | undefined {
  if (!hasResults(db)) return undefined;
  return db.prepare(`SELECT result_json FROM ${RESULT_TABLE} WHERE item_id=?`).pluck().get(itemId) as string | undefined;
}
function saveResult(db: Db, itemId: string, actorId: string, encoded: string, at: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${RESULT_TABLE} (
    item_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL)`);
  db.prepare(`INSERT INTO ${RESULT_TABLE} (item_id,result_json,recorded_by,recorded_at) VALUES (?,?,?,?)`).run(itemId, encoded, actorId, at);
}
function settle(db: Db, args: ReservationArgs, release: boolean) {
  for (const field of ["queue_id", "reservation_token", "actor_id"] as const) text(args[field], field);
  text(args.item_id, "item_id", MAX_FIELD_CHARS, true);
  const encoded = args.result === undefined ? undefined : encodedJson(args.result, "result");
  return db.transaction(() => {
    const owner = queue(db, args.queue_id);
    const claim = db.prepare("SELECT * FROM queue_claims WHERE id=? AND queue_id=? AND item_id=?").get(args.reservation_token, owner.id, args.item_id) as ClaimRow | undefined;
    if (!claim) fail("This reservation does not belong to this queue item. Read list_queue_items for its current reservation.", "CLAIM_NOT_FOUND", "reservation_token");
    if (!release && claim.actor_id !== args.actor_id) fail("Only the actor that reserved this entry can finish it. If that worker has stopped, read the reservation token from list_queue_items, call release_queue_item with it, then take_queue_item.", "CLAIM_OWNER_MISMATCH", "actor_id");
    const current = item(db, args.item_id), desired = release ? "released" : "done";
    if (current.queue_id !== owner.id) throw new LedgerError("The reservation and item belong to different queues. Inspect their stored ownership.", {
      code: "INVALID_STORED_DATA", field: "item_id", retry: "manual_decision",
      extra: { queue_id: owner.id, item_id: current.id, current_queue_id: current.queue_id },
    });
    if (claim.state !== "reserved" && claim.state !== "released" && claim.state !== "done") throw new LedgerError("The reservation has an invalid stored state. Inspect it before continuing.", {
      code: "INVALID_STORED_DATA", field: "state", retry: "manual_decision",
      extra: { queue_id: owner.id, item_id: current.id, reservation_token: claim.id, state: claim.state },
    });
    if (claim.state === desired) {
      const saved = encoded === undefined ? undefined : storedResult(db, current.id);
      if (encoded !== undefined && (saved === undefined || canonicalData(saved) !== canonicalData(encoded))) {
        fail("This entry is finished. Read the original result with get_queue_item. Record a correction with append_queue_item_note.", "RESULT_ALREADY_FINAL", "result");
      }
      return { queue_id: owner.id, item: itemView(db, current), claim: claimView(claim), changed: false };
    }
    requireOpenLedger(db, owner.ledger_id, {});
    if (claim.state === "released") fail("This reservation was released. Check get_queue_item. A new take_queue_item may select a different entry. Only finish this work if claim.state=reserved and item.item_id matches.", "CLAIM_RELEASED", "reservation_token");
    if (claim.state === "done") fail("This reservation is finished and cannot be released.", "CLAIM_FINISHED", "reservation_token");
    if (current.state !== "reserved" || current.active_claim_id !== claim.id) fail("This reservation is no longer current. Read list_queue_items before deciding again.", "CLAIM_STALE", "reservation_token");
    if (!release && args.expected_note_count !== undefined) requireNoteCount(recordNoteCount(db, "queue", current.id).note_count, args.expected_note_count);
    bump(db, owner);
    const at = nowIso();
    db.prepare("UPDATE queue_claims SET state=?,finished_at=?,finished_by=? WHERE id=?").run(desired, at, args.actor_id, claim.id);
    if (release) db.prepare("UPDATE queue_items SET state='waiting',active_claim_id=NULL WHERE id=?").run(current.id);
    else db.prepare("UPDATE queue_items SET state='done',completed_at=?,completed_by=? WHERE id=?").run(at, args.actor_id, current.id);
    if (encoded !== undefined) saveResult(db, current.id, args.actor_id, encoded, at);
    claim.state = desired; claim.finished_at = at; claim.finished_by = args.actor_id;
    return { queue_id: owner.id, item: itemView(db, item(db, current.id)), claim: claimView(claim), changed: true };
  }).immediate();
}
export function finishQueueItem(db: Db, args: ReservationArgs) { return settle(db, args, false); }
export function releaseQueueItem(db: Db, args: Omit<ReservationArgs, "result">) { return settle(db, args, true); }

export interface ResumeQueueItemArgs {
  queue_id: string;
  item_id: string;
  expected_queue_revision: number;
  actor_id: string;
}
export interface ParkQueueItemArgs extends ResumeQueueItemArgs { reason: string; include_data?: boolean }

function changeParking(db: Db, args: ResumeQueueItemArgs, reason?: string, includeData = true) {
  for (const field of ["queue_id", "actor_id"] as const) text(args[field], field);
  text(args.item_id, "item_id", MAX_FIELD_CHARS, true);
  if (!Number.isSafeInteger(args.expected_queue_revision) || args.expected_queue_revision < 1) {
    fail("expected_queue_revision must be a positive safe integer.", "INVALID_REVISION", "expected_queue_revision");
  }
  return db.transaction(() => {
    const owner = queue(db, args.queue_id);
    requireOpenLedger(db, owner.ledger_id, {});
    const current = item(db, args.item_id, false);
    if (current.queue_id !== owner.id) throw new LedgerError("The item belongs to another queue. Read list_queue_items before deciding again.", {
      code: "QUEUE_ITEM_WRONG_QUEUE", field: "item_id", retry: "after_refresh", extra: { current_queue_id: current.queue_id },
    });
    if (owner.revision !== args.expected_queue_revision) throw new LedgerError("The queue changed. Read list_queue_items and decide again before retrying.", {
      code: "REVISION_CONFLICT", field: "expected_queue_revision", retry: "after_refresh",
      extra: { current_revision: owner.revision, expected_revision: args.expected_queue_revision },
    });
    const parking = reason !== undefined, required = parking ? "waiting" : "parked";
    if (current.state !== required) throw new LedgerError(`Only ${required} queue items can be ${parking ? "parked" : "resumed"}. Read list_queue_items before deciding again.`, {
      code: "QUEUE_ITEM_STATE_CONFLICT", field: "item_id", retry: "after_refresh", extra: { current_state: current.state },
    });
    bump(db, owner);
    if (parking) db.prepare("UPDATE queue_items SET state='parked',parked_reason=?,parked_by=?,parked_at=? WHERE id=?")
      .run(reason, args.actor_id, nowIso(), current.id);
    // Last parking metadata remains visible after resuming or later claiming.
    else db.prepare("UPDATE queue_items SET state='waiting' WHERE id=?").run(current.id);
    return { queue: queueView(owner), item: itemView(db, item(db, current.id, includeData), includeData), changed: true as const };
  }).immediate();
}
export function parkQueueItem(db: Db, args: ParkQueueItemArgs) {
  text(args.reason, "reason");
  if (args.include_data !== undefined && typeof args.include_data !== "boolean") fail("include_data must be boolean.", "INVALID_FILTER", "include_data");
  return changeParking(db, args, args.reason, args.include_data !== false);
}
export function resumeQueueItem(db: Db, args: ResumeQueueItemArgs) { return changeParking(db, args); }

export function listQueues(db: Db, args: { ledger_id: string; limit?: number; cursor?: string; max_chars?: number }) {
  text(args.ledger_id, "ledger_id");
  const limit = size(args.limit, 100, "limit", 1, 500), budget = size(args.max_chars, MAX_FIELD_CHARS, "max_chars", 1000, MAX_FIELD_CHARS), scope = JSON.stringify({ ledger_id: args.ledger_id });
  return db.transaction(() => {
    getLedger(db, args.ledger_id);
    const cursor = decode(args.cursor, scope), hash = createHash("sha256"); let total = 0;
    for (const row of db.prepare("SELECT id,name FROM queues WHERE ledger_id=? ORDER BY name").iterate(args.ledger_id) as Iterable<{ id: string; name: string }>) { hash.update(JSON.stringify([row.id, row.name])); total++; }
    const fingerprint = hash.digest("hex");
    if (cursor && (typeof cursor.after !== "string" || typeof cursor.fingerprint !== "string")) fail("Invalid queue cursor position.", "INVALID_CURSOR", "cursor");
    if (cursor && cursor.fingerprint !== fingerprint) stale();
    const rows = db.prepare(`SELECT * FROM queues WHERE ledger_id=? ${cursor ? "AND name>?" : ""} ORDER BY name LIMIT ?`).iterate(args.ledger_id, ...(cursor ? [cursor.after] : []), limit + 1) as Iterable<QueueRow>;
    const queues: ReturnType<typeof queueView>[] = []; let chars = 0, more = false;
    for (const row of rows) {
      const value = queueView(row), length = JSON.stringify(value).length;
      if (queues.length === limit || (queues.length > 0 && chars + length > budget)) { more = true; break; }
      queues.push(value); chars += length;
    }
    return { total, returned: queues.length, queues, serialized_chars: chars, next_cursor: more ? encode({ version: 1, scope, fingerprint, after: queues.at(-1)!.name }) : null };
  }).deferred();
}

export function findQueueItems(db: Db, args: {
  reference?: QueueReference; queue_id?: string; ledger_ids?: string[]; state?: string; reserved_by?: string; unfinished_with_resolved_bug?: boolean;
  note_query?: string; noted_since?: string; limit?: number; cursor?: string; max_chars?: number;
}) {
  const state = parseEnum(args.state ?? "all", ["waiting", "reserved", "parked", "done", "all"], "state");
  const since = noteSince(args.noted_since);
  if (args.note_query !== undefined) {
    text(args.note_query, "note_query", 256);
    registerTextContains(db);
  }
  const limit = size(args.limit, 100, "limit", 1, 500), budget = size(args.max_chars, MAX_FIELD_CHARS, "max_chars", 1000, MAX_FIELD_CHARS);
  if (args.reserved_by !== undefined) {
    text(args.reserved_by, "reserved_by");
    if (state !== "all" && state !== "reserved") fail("reserved_by requires an active reservation.", "INVALID_FILTER", "state");
  }
  if (args.unfinished_with_resolved_bug !== undefined && typeof args.unfinished_with_resolved_bug !== "boolean") {
    fail("unfinished_with_resolved_bug must be boolean.", "INVALID_FILTER", "unfinished_with_resolved_bug");
  }
  if (args.unfinished_with_resolved_bug && (state === "done" || args.reference?.kind === "item")) {
    fail("Select unfinished entries linked to bugs only.", "INVALID_FILTER", "unfinished_with_resolved_bug");
  }
  if (args.ledger_ids !== undefined && (!Array.isArray(args.ledger_ids) || !args.ledger_ids.length || args.ledger_ids.length > 500)) {
    fail("Select 1 to 500 queue owner ledgers.", "INVALID_LEDGER_SELECTION", "ledger_ids");
  }
  return db.transaction(() => {
    const owners = args.ledger_ids && [...new Set(args.ledger_ids)].sort();
    const target = args.reference === undefined ? undefined : reference(db, args.reference, true);
    const where: string[] = [], params: string[] = [];
    if (owners) {
      for (const owner of owners) { text(owner, "ledger_ids"); getLedger(db, owner); }
      where.push(`q.ledger_id IN (${owners.map(() => "?").join(",")})`); params.push(...owners);
    }
    if (args.queue_id !== undefined) {
      text(args.queue_id, "queue_id");
      where.push("i.queue_id=?"); params.push(queue(db, args.queue_id).id);
    }
    if (target) { where.push("i.reference_kind=? AND i.reference_id=?"); params.push(target.kind, target.id); }
    if (target?.storedOnly) { where.push("i.reference_ledger_id=?"); params.push(target.ledger_id); }
    if (state !== "all") { where.push("i.state=?"); params.push(state); }
    if (args.reserved_by !== undefined) { where.push("c.actor_id COLLATE BINARY=?"); params.push(args.reserved_by); }
    if (args.unfinished_with_resolved_bug) {
      where.push(`i.state!='done' AND i.reference_kind='bug' AND EXISTS
        (SELECT 1 FROM bugs b WHERE b.uid=i.reference_id AND b.resolution!='open')`);
    }
    let noteColumn = "";
    if (args.note_query !== undefined || since !== undefined) {
      if (hasRecordNotes(db)) {
        noteColumn = matchingNoteColumn("queue", args.note_query, since, params);
        where.push("matching_note_id IS NOT NULL");
      } else where.push("0");
    }
    const scope = digest(JSON.stringify(["find_queue_items", owners, target?.kind, target?.id, state, args.reserved_by,
      ...(target?.storedOnly ? [{ stored_ledger_id: target.ledger_id }] : []),
      !!args.unfinished_with_resolved_bug, ...(args.queue_id === undefined ? [] : [{ queue_id: args.queue_id }]),
      ...(since ? [{ noted_since: since }] : []), ...(args.note_query === undefined ? [] : [args.note_query])]));
    const cursor = decode(args.cursor, scope), start = (cursor?.after ?? 0) as number;
    if (cursor && (!Number.isSafeInteger(cursor.after) || start < 1 || typeof cursor.fingerprint !== "string")) {
      fail("Invalid queue search cursor.", "INVALID_CURSOR", "cursor");
    }
    // Only read discovery metadata. Outcomes and instructions can be large and
    // are available separately from get_queue_item using the returned IDs.
    type Match = ReferenceRow & { ledger_id: string; queue_name: string; queue_revision: number; sequence: number; matching_note_id?: string;
      state: ItemState; reserved_by: string | null; reserved_at: string | null; parked_reason: string | null };
    const rows = db.prepare(`SELECT q.ledger_id,q.name AS queue_name,q.revision AS queue_revision,i.queue_id,i.id,i.seq AS sequence,
      i.state,i.reference_kind,i.reference_id,i.reference_ledger_id,c.actor_id AS reserved_by,c.reserved_at,
      CASE WHEN i.state='parked' THEN i.parked_reason END AS parked_reason${noteColumn}
      FROM queue_items i JOIN queues q ON q.id=i.queue_id
      LEFT JOIN queue_claims c ON i.state='reserved' AND c.id=i.active_claim_id AND c.state='reserved'
      ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY q.ledger_id,i.queue_id,i.seq`).iterate(...params) as Iterable<Match>;
    const hash = createHash("sha256"), items = [], canonical = makeCanonicalResolver(db);
    let total = 0, chars = 0, full = false;
    for (const row of rows) {
      hash.update(JSON.stringify([row.id, row.queue_revision]));
      if (total++ < start || full || items.length === limit) continue;
      const value = { ledger_id: row.ledger_id, queue_id: row.queue_id, queue_name: row.queue_name,
        queue_revision: row.queue_revision, item_id: row.id, sequence: row.sequence, state: row.state,
        reserved_by: row.reserved_by, reserved_at: row.reserved_at, parked_reason: row.parked_reason,
        ...(row.matching_note_id && { matching_note_id: row.matching_note_id }),
        ...recordNoteCount(db, "queue", row.id),
        reference: referenceView(db, row, true, canonical) };
      const length = JSON.stringify(value).length;
      if (items.length && chars + length > budget) { full = true; continue; }
      items.push(value); chars += length;
    }
    const fingerprint = hash.digest("hex"), after = start + items.length;
    if (cursor && cursor.fingerprint !== fingerprint) stale();
    if (cursor && start >= total) fail("Invalid queue search position.", "INVALID_CURSOR", "cursor");
    return { total, returned: items.length, items, serialized_chars: chars,
      next_cursor: after < total ? encode({ version: 1, scope, fingerprint, after }) : null };
  }).deferred();
}

export function appendQueueItemNote(db: Db, args: NoteInput & { queue_id: string; item_id: string }) {
  text(args.queue_id, "queue_id");
  text(args.item_id, "item_id", MAX_FIELD_CHARS, true);
  text(args.request_id, "request_id", 128);
  text(args.actor_id, "actor_id", 128);
  text(args.text, "text", NOTE_CHARS);
  return db.transaction(() => {
    const owner = queue(db, args.queue_id);
    if (!db.prepare("SELECT 1 FROM queue_items WHERE queue_id=? AND id=?").get(owner.id, args.item_id)) {
      fail("Copy item_id from list_queue_items for this queue.", "QUEUE_ITEM_NOT_FOUND", "item_id");
    }
    const receipt = appendRecordNote(db, "queue", args.item_id, args, () => {
      requireOpenLedger(db, owner.ledger_id, {});
      bump(db, owner);
    });
    return { queue_id: owner.id, item_id: args.item_id, ...receipt };
  }).immediate();
}

export function getQueueItem(db: Db, args: NotePageArgs & { queue_id: string; item_id?: string; sequence?: number; include_data?: boolean; include_bug_resolution?: boolean }) {
  text(args.queue_id, "queue_id");
  if ((args.item_id === undefined) === (args.sequence === undefined)) {
    fail("Supply exactly one of item_id and sequence.", "INVALID_FILTER", "item_id");
  }
  if (args.item_id !== undefined) text(args.item_id, "item_id", MAX_FIELD_CHARS, true);
  if (args.sequence !== undefined) size(args.sequence, 1, "sequence", 1, Number.MAX_SAFE_INTEGER);
  return db.transaction(() => {
    const owner = queue(db, args.queue_id), includeData = args.include_data === true;
    const key = args.sequence === undefined ? "id" : "seq";
    const row = db.prepare(`SELECT ${ITEM_COLUMNS}${includeData ? ",data_json" : ""} FROM queue_items WHERE queue_id=? AND ${key}=?`)
      .get(owner.id, args.sequence ?? args.item_id) as ItemRow | undefined;
    if (!row) fail("No such entry in this queue. Check list_queue_items.", "QUEUE_ITEM_NOT_FOUND", args.sequence === undefined ? "item_id" : "sequence");
    const entry = itemView(db, row, includeData, args.include_bug_resolution === true);
    requireNoteCount(entry.note_count, args.expected_note_count);
    return { queue: queueView(owner), item: entry,
      ...recordNotes(db, "queue", row.id, args.before_note_id) };
  }).deferred();
}

export function listQueueItems(db: Db, args: { queue_id: string; state?: string; include_data?: boolean; include_bug_resolution?: boolean; limit?: number; cursor?: string; max_chars?: number }) {
  text(args.queue_id, "queue_id");
  const state = parseEnum(args.state ?? "all", ["waiting", "reserved", "parked", "done", "all"], "state");
  if (args.include_data !== undefined && typeof args.include_data !== "boolean") fail("include_data must be boolean.", "INVALID_FILTER", "include_data");
  if (args.include_bug_resolution !== undefined && typeof args.include_bug_resolution !== "boolean") {
    fail("include_bug_resolution must be boolean.", "INVALID_FILTER", "include_bug_resolution");
  }
  const limit = size(args.limit, 100, "limit", 1, 500), budget = size(args.max_chars, MAX_FIELD_CHARS, "max_chars", 1000, MAX_FIELD_CHARS);
  const includeData = args.include_data === true, includeBugResolution = args.include_bug_resolution === true;
  const scope = JSON.stringify({ queue_id: args.queue_id, state, include_data: includeData,
    ...(includeBugResolution ? { include_bug_resolution: true } : {}) });
  return db.transaction(() => {
    const owner = queue(db, args.queue_id), cursor = decode(args.cursor, scope);
    if (cursor && (!Number.isSafeInteger(cursor.after) || (cursor.after as number) < 1 || !Number.isSafeInteger(cursor.revision))) fail("Invalid queue cursor position.", "INVALID_CURSOR", "cursor");
    if (cursor && cursor.revision !== owner.revision) stale();
    const counts = db.prepare(`SELECT COUNT(*) AS total,COALESCE(SUM(state='waiting'),0) AS waiting,COALESCE(SUM(state='reserved'),0) AS reserved,COALESCE(SUM(state='parked'),0) AS parked,COALESCE(SUM(state='done'),0) AS done FROM queue_items WHERE queue_id=?`).get(owner.id) as { total: number; waiting: number; reserved: number; parked: number; done: number };
    const ascending = owner.mode === "fifo";
    const rows = db.prepare(`SELECT ${ITEM_COLUMNS}${includeData ? ",data_json" : ""} FROM queue_items WHERE queue_id=? ${state === "all" ? "" : "AND state=?"} ${cursor ? `AND seq${ascending ? ">" : "<"}?` : ""} ORDER BY seq ${ascending ? "ASC" : "DESC"} LIMIT ?`)
      .iterate(owner.id, ...(state === "all" ? [] : [state]), ...(cursor ? [cursor.after] : []), limit + 1) as Iterable<ItemRow>;
    const items: ReturnType<typeof itemView>[] = []; let chars = 0, more = false;
    const resolveCanonical = includeBugResolution ? makeCanonicalResolver(db) : undefined;
    for (const row of rows) {
      if (items.length === limit) { more = true; break; }
      const value = itemView(db, row, includeData, includeBugResolution, resolveCanonical), length = JSON.stringify(value).length;
      if (items.length > 0 && chars + length > budget) { more = true; break; }
      items.push(value); chars += length;
    }
    return { queue: queueView(owner), counts, total: state === "all" ? counts.total : counts[state as ItemState], returned: items.length, items, serialized_chars: chars,
      next_cursor: more ? encode({ version: 1, scope, revision: owner.revision, after: items.at(-1)!.sequence }) : null };
  }).deferred();
}
