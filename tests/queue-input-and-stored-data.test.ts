import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, addListItem, closeLedger, createLedger, createList, removeListItem } from "../src/ops.js";
import {
  createQueue, enqueueQueueItem, enqueueQueueItems, findQueueItems, finishQueueItem, listQueueItems, listQueues,
  parkQueueItem, releaseQueueItem, resumeQueueItem, takeQueueItem,
} from "../src/queues.js";
import { MAX_FIELD_CHARS } from "../src/util.js";
import { markDuplicate } from "../src/workflow.js";

type Queue = Parameters<typeof enqueueQueueItem>[1];
let work: string, db: Db, ledger: string, queue_id: string, request = 0;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-queue-input-")));
  writeFileSync(join(work, "a.ts"), Array.from({ length: 9 }, (_, index) => `line ${index}`).join("\n"));
  db = openDb(join(work, "l.db"));
  ledger = createLedger(db, { project_key: "p", repo_path: work, name: "n" }).ledger_id;
  queue_id = createQueue(db, { ledger_id: ledger, name: "jobs", mode: "fifo", actor_id: "boss" }).queue.queue_id;
});
afterEach(() => { if (db.open) db.close(); rmSync(work, { recursive: true, force: true }); });

const snapshot = () => ["queues", "queue_items", "queue_claims"].map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
/** The call must fail with this exact code and field, and must write nothing. */
function refuses(operation: () => unknown, code: string, field?: string) {
  const before = snapshot();
  expect(operation).toThrowError(expect.objectContaining({ code, ...(field === undefined ? {} : { field }) }));
  expect(snapshot()).toEqual(before);
}
const add = (entry: Partial<Queue> = {}) => enqueueQueueItem(db, { queue_id, request_id: `r${++request}`, actor_id: "boss", ...(entry.reference ? {} : { content: "job" }), ...entry }).item;
const take = () => {
  const taken = takeQueueItem(db, { queue_id, request_id: `t${++request}`, actor_id: "worker" });
  return { queue_id, item_id: taken.item!.item_id, reservation_token: taken.claim.reservation_token, actor_id: "worker" };
};
const bug = (title: string, line = 1) => addBug(db, {
  ledger_id: ledger, title, location: { path: "a.ts", start_line: line, end_line: line }, code_path: "c", invariant: "i", failure: "f",
  reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high",
  categories: ["logic_bug"], actor_id: "finder", model: "synthetic/queue/1",
}).bug_id;
const token = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const scopeOf = (cursor: string) => (JSON.parse(Buffer.from(cursor, "base64url").toString()) as { scope: string }).scope;

const BAD_TEXT: [string, unknown][] = [["blank", " \n"], ["missing", undefined], ["a number", 7], ["an unpaired surrogate", "x\ud800"], ["too long", "x".repeat(MAX_FIELD_CHARS + 1)]];

describe("queue arguments", () => {
  for (const [label, bad] of BAD_TEXT) it(`refuses ${label} for every identifying argument, naming it`, () => {
    const value = bad as string;
    add(); const held = take();
    const settle = { ...held }, parking = { queue_id, item_id: held.item_id, expected_queue_revision: 1, actor_id: "a" };
    const base = { queue_id, request_id: "new", actor_id: "a" };
    const calls: [string, (patch: object) => unknown, string[]][] = [
      ["create", patch => createQueue(db, { ledger_id: ledger, name: "other", mode: "fifo", actor_id: "a", ...patch }), ["ledger_id", "name", "actor_id", "mode"]],
      ["enqueue", patch => enqueueQueueItem(db, { ...base, content: "c", ...patch }), ["queue_id", "request_id", "actor_id"]],
      ["enqueue several", patch => enqueueQueueItems(db, { ...base, items: [{ content: "c" }], ...patch }), ["queue_id", "request_id", "actor_id"]],
      ["take", patch => takeQueueItem(db, { ...base, ...patch }), ["queue_id", "request_id", "actor_id"]],
      ["finish", patch => finishQueueItem(db, { ...settle, ...patch }), ["queue_id", "reservation_token", "actor_id"]],
      ["release", patch => releaseQueueItem(db, { ...settle, ...patch }), ["queue_id", "reservation_token", "actor_id"]],
      ["park", patch => parkQueueItem(db, { ...parking, reason: "r", ...patch }), ["queue_id", "actor_id", "reason"]],
      ["resume", patch => resumeQueueItem(db, { ...parking, ...patch }), ["queue_id", "actor_id"]],
      ["list queues", patch => listQueues(db, { ledger_id: ledger, ...patch }), ["ledger_id"]],
      ["list entries", patch => listQueueItems(db, { queue_id, ...patch }), ["queue_id"]],
    ];
    for (const [, call, fields] of calls) for (const field of fields) refuses(() => call({ [field]: value }), "INVALID_TEXT", field);
  });

  it("allows the longest name and request_id and refuses one character more", () => {
    expect(createQueue(db, { ledger_id: ledger, name: "n".repeat(200), mode: "lifo", actor_id: "a" })).toMatchObject({ created: true });
    refuses(() => createQueue(db, { ledger_id: ledger, name: "n".repeat(201), mode: "lifo", actor_id: "a" }), "INVALID_TEXT", "name");
    expect(add({ request_id: "q".repeat(128) }).sequence).toBe(1);
    refuses(() => add({ request_id: "q".repeat(129) }), "INVALID_TEXT", "request_id");
    refuses(() => takeQueueItem(db, { queue_id, request_id: "q".repeat(129), actor_id: "a" }), "INVALID_TEXT", "request_id");
  });

  it("treats a padded queue name as the same queue", () => {
    const again = createQueue(db, { ledger_id: ledger, name: "  jobs ", mode: "fifo", actor_id: "other" });
    expect(again).toMatchObject({ created: false, queue: { queue_id, name: "jobs", created_by: "boss" } });
    expect(createQueue(db, { ledger_id: ledger, name: " fresh ", mode: "fifo", actor_id: "a" }).queue.name).toBe("fresh");
    refuses(() => createQueue(db, { ledger_id: ledger, name: "jobs", mode: "lifo", actor_id: "a" }), "QUEUE_NAME_TAKEN", "name");
  });

  it("accepts content and data of exactly the size limit", () => {
    expect(add({ content: "c".repeat(MAX_FIELD_CHARS) }).content).toHaveLength(MAX_FIELD_CHARS);
    refuses(() => add({ content: "c".repeat(MAX_FIELD_CHARS + 1) }), "INVALID_TEXT", "content");
    expect(add({ data: "d".repeat(MAX_FIELD_CHARS - 2) }).data).toHaveLength(MAX_FIELD_CHARS - 2);
    refuses(() => add({ data: "d".repeat(MAX_FIELD_CHARS - 1) }), "INVALID_JSON", "data");
  });

  it("refuses data JSON cannot hold, keeping the specific reason", () => {
    const loop: Record<string, unknown> = {}; loop.self = loop;
    refuses(() => add({ data: loop }), "JSON_TOO_DEEP", "data");
    refuses(() => add({ data: 1n }), "INVALID_JSON", "data");
    refuses(() => add({ data: () => 1 }), "INVALID_JSON", "data");
    refuses(() => add({ data: { n: 2 ** 53 } }), "UNSAFE_JSON_INTEGER", "data");
    refuses(() => add({ data: [Number.NaN] }), "INVALID_JSON_NUMBER", "data");
  });

  it("accepts 200 entries in one batch, in order", () => {
    const items = Array.from({ length: 200 }, (_, index) => ({ content: `c${index}` }));
    const added = enqueueQueueItems(db, { queue_id, request_id: "full", actor_id: "a", items });
    expect(added.items.map(entry => entry.sequence)).toEqual(items.map((_, index) => index + 1));
    refuses(() => enqueueQueueItems(db, { queue_id, request_id: "over", actor_id: "a", items: [...items, { content: "x" }] }), "INVALID_ITEMS", "items");
    refuses(() => enqueueQueueItems(db, { queue_id, request_id: "shape", actor_id: "a", items: { length: 1 } as never }), "INVALID_ITEMS", "items");
  });

  it("refuses malformed references, naming the entry in a batch", () => {
    const good = { kind: "bug", ledger_id: ledger, record_id: bug("real") } as const;
    for (const reference of [null, [], "B-001", { ...good, kind: "task" }, {}]) {
      refuses(() => add({ reference: reference as never, content: "c" }), "INVALID_REFERENCE", "reference");
      refuses(() => enqueueQueueItems(db, { queue_id, request_id: "b", actor_id: "a", items: [{ content: "ok" }, { reference: reference as never }] }), "INVALID_REFERENCE", "items.1.reference");
    }
    refuses(() => add({ reference: { ...good, ledger_id: " " } }), "INVALID_TEXT", "reference.ledger_id");
    refuses(() => add({ reference: { ...good, record_id: "" } }), "INVALID_TEXT", "reference.record_id");
    refuses(() => add({ reference: { kind: "item", ledger_id: ledger, record_id: "" } }), "ITEM_NOT_FOUND", "reference.record_id");
    refuses(() => add({ reference: { kind: "item", ledger_id: "L-none", record_id: "x" } }), "LEDGER_NOT_FOUND");
  });

  it("refuses filters of the wrong type", () => {
    const item_id = add().item_id;
    for (const bad of ["false", 0, null]) {
      refuses(() => listQueueItems(db, { queue_id, include_data: bad as never }), "INVALID_FILTER", "include_data");
      refuses(() => listQueueItems(db, { queue_id, include_bug_resolution: bad as never }), "INVALID_FILTER", "include_bug_resolution");
      refuses(() => parkQueueItem(db, { queue_id, item_id, expected_queue_revision: 2, actor_id: "a", reason: "r", include_data: bad as never }), "INVALID_FILTER", "include_data");
    }
    refuses(() => listQueueItems(db, { queue_id, state: "finished" }), "INVALID_ENUM", "state");
    for (const limit of [0, 501, 1.5]) { refuses(() => listQueueItems(db, { queue_id, limit }), "INVALID_LIMIT", "limit"); refuses(() => listQueues(db, { ledger_id: ledger, limit }), "INVALID_LIMIT", "limit"); }
    for (const max_chars of [999, MAX_FIELD_CHARS + 1]) refuses(() => listQueueItems(db, { queue_id, max_chars }), "INVALID_LIMIT", "max_chars");
  });
});

describe("what queue entries show about the work they point at", () => {
  const view = (include_bug_resolution?: boolean) => listQueueItems(db, { queue_id, ...(include_bug_resolution === undefined ? {} : { include_bug_resolution }) }).items.map(entry => entry.reference);

  it("shows a bug's state only on request, and sends a duplicate to its canonical bug", () => {
    const canonical = bug("canonical", 1), copy = bug("copy", 5);
    for (const record_id of [canonical, copy]) add({ reference: { kind: "bug", ledger_id: ledger, record_id } });
    markDuplicate(db, { ledger_id: ledger, bug_id: copy, canonical_bug_ref: { ledger_id: ledger, bug_id: canonical }, actor_id: "a", expected_revision: 1, expected_target_revision: 1 });
    expect(view()).toEqual([
      { kind: "bug", ledger_id: ledger, record_id: canonical, title: "canonical", available: true },
      { kind: "bug", ledger_id: ledger, record_id: copy, title: "copy", available: true },
    ]);
    expect(view(false)).toEqual(view());
    const [first, second] = view(true);
    expect(first).toMatchObject({ resolution: "open", verdict: "pending", actionable: true });
    expect(first).not.toHaveProperty("canonical_bug_ref");
    expect(second).toMatchObject({ actionable: false, canonical_bug_ref: { ledger_id: ledger, bug_id: canonical } });
  });

  it("refuses to infer work from invalid linked statuses and preserves the queue", () => {
    const record_id = bug("damaged");
    add({ reference: { kind: "bug", ledger_id: ledger, record_id } });
    const { list_id } = createList(db, { ledger_id: ledger, name: "tasks", actor_id: "a" });
    const task = addListItem(db, { list_id, content: "task", actor_id: "a" }).item_id;
    add({ reference: { kind: "item", ledger_id: ledger, record_id: task } });
    db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE bugs SET verdict='unknown' WHERE ledger_id=?").run(ledger);
    expect(view()).toHaveLength(2);
    refuses(() => view(true), "INVALID_STORED_DATA", "verdict");
    db.prepare("UPDATE bugs SET verdict='pending', resolution='unknown' WHERE ledger_id=?").run(ledger);
    refuses(() => findQueueItems(db, { queue_id }), "INVALID_STORED_DATA", "resolution");
    db.prepare("UPDATE list_items SET status='unknown' WHERE id=?").run(task);
    refuses(() => view(), "INVALID_STORED_DATA", "status");
  });

  it("marks a bug or task that no longer exists as unavailable", () => {
    const record_id = bug("gone"); add({ reference: { kind: "bug", ledger_id: ledger, record_id } });
    const { list_id } = createList(db, { ledger_id: ledger, name: "l", actor_id: "a" });
    const task = addListItem(db, { list_id, content: "task text", actor_id: "a" }).item_id;
    add({ reference: { kind: "item", ledger_id: ledger, record_id: task } });
    expect(view()[1]).toEqual({ kind: "item", ledger_id: ledger, record_id: task, title: "task text", task_status: "pending", available: true });
    db.prepare("UPDATE list_items SET status=NULL WHERE id=?").run(task);
    expect(view()[1]).toMatchObject({ task_status: "pending" });
    removeListItem(db, { item_id: task, actor_id: "a" });
    db.pragma("foreign_keys = OFF"); db.prepare("DELETE FROM bugs").run();
    expect(view()[0]).toMatchObject({ kind: "bug", ledger_id: ledger, title: null, available: false });
    expect(view()[1]).toEqual({ kind: "item", ledger_id: ledger, record_id: task, title: null, available: false });
    db.prepare("DELETE FROM work_events").run();
    expect(view()[1]).toEqual({ kind: "item", ledger_id: ledger, record_id: task, title: null, available: false });
    const reference = { kind: "item" as const, ledger_id: ledger, record_id: task };
    expect(findQueueItems(db, { reference })).toMatchObject({ total: 1, items: [{ reference: view()[1] }] });
    refuses(() => findQueueItems(db, { reference: { ...reference, record_id: "missing" } }), "ITEM_NOT_FOUND", "reference.record_id");
    refuses(() => add({ reference }), "ITEM_NOT_FOUND", "reference.record_id");
  });

  it("leaves data out unless asked, and then distinguishes no data from a saved null", () => {
    add({ data: { a: 1 } }); add();
    expect(listQueueItems(db, { queue_id }).items.every(entry => !("data" in entry))).toBe(true);
    expect(listQueueItems(db, { queue_id, include_data: true }).items.map(entry => entry.data)).toEqual([{ a: 1 }, null]);
  });
});

describe("paging through queues and entries", () => {
  it("stops a page at the character budget and continues without gaps or repeats", () => {
    for (const name of ["b", "c", "d"]) createQueue(db, { ledger_id: ledger, name: name.repeat(150), mode: "fifo", actor_id: "a".repeat(400) });
    const seen: string[] = []; let cursor: string | undefined, pages = 0;
    do {
      const page = listQueues(db, { ledger_id: ledger, max_chars: 1000, cursor });
      expect(page.total).toBe(4); expect(page.serialized_chars).toBe(page.queues.reduce((sum, row) => sum + JSON.stringify(row).length, 0));
      if (page.returned > 1) expect(page.serialized_chars).toBeLessThanOrEqual(1000);
      seen.push(...page.queues.map(row => row.name[0])); cursor = page.next_cursor ?? undefined; pages++;
    } while (cursor);
    expect(seen).toEqual(["b", "c", "d", "j"]); expect(pages).toBeGreaterThan(1);
  });

  it("fits a page that uses exactly the budget, and still returns one oversized row", () => {
    add({ content: "x".repeat(700) }); add({ content: "y".repeat(700) }); add({ content: "z".repeat(3000) });
    const exact = listQueueItems(db, { queue_id, limit: 2 }).serialized_chars;
    expect(listQueueItems(db, { queue_id, max_chars: exact }).returned).toBe(2);
    const short = listQueueItems(db, { queue_id, max_chars: exact - 1 }); expect(short.returned).toBe(1);
    const second = listQueueItems(db, { queue_id, max_chars: exact - 1, cursor: short.next_cursor! }); expect(second.items[0].content[0]).toBe("y");
    const last = listQueueItems(db, { queue_id, max_chars: 1000, cursor: second.next_cursor! });
    expect(last).toMatchObject({ returned: 1, next_cursor: null }); expect(last.serialized_chars).toBeGreaterThan(1000);
  });

  it("refuses forged, foreign and outdated cursors", () => {
    add(); add();
    const items = listQueueItems(db, { queue_id, limit: 1 }).next_cursor!, scope = scopeOf(items);
    const list = (cursor: string, extra = {}) => () => listQueueItems(db, { queue_id, cursor, ...extra });
    for (const cursor of ["%%%", token(null), token([1]), token("x"), token({ version: 2, scope })]) refuses(list(cursor), "INVALID_CURSOR", "cursor");
    for (const patch of [{ after: "1" }, { after: 0 }, { after: 1.5 }, { revision: "3" }]) refuses(list(token({ version: 1, scope, revision: 3, after: 1, ...patch })), "INVALID_CURSOR", "cursor");
    refuses(list(items, { state: "waiting" }), "CURSOR_MISMATCH", "cursor");
    refuses(list(items, { include_bug_resolution: true }), "CURSOR_MISMATCH", "cursor");
    add(); refuses(list(items), "CURSOR_STALE", "cursor");

    createQueue(db, { ledger_id: ledger, name: "zz", mode: "fifo", actor_id: "a" });
    const queues = listQueues(db, { ledger_id: ledger, limit: 1 }).next_cursor!, queueScope = scopeOf(queues);
    for (const patch of [{ after: 1 }, { fingerprint: null }]) refuses(() => listQueues(db, { ledger_id: ledger, cursor: token({ version: 1, scope: queueScope, after: "jobs", fingerprint: "f", ...patch }) }), "INVALID_CURSOR", "cursor");
    createQueue(db, { ledger_id: ledger, name: "zzz", mode: "fifo", actor_id: "a" });
    refuses(() => listQueues(db, { ledger_id: ledger, cursor: queues }), "CURSOR_STALE", "cursor");
  });

  it("reports the total of the state that was asked for", () => {
    add(); add(); add(); finishQueueItem(db, take()); take();
    const totals = Object.fromEntries(["all", "waiting", "reserved", "done", "parked"].map(state => [state, listQueueItems(db, { queue_id, state }).total]));
    expect(totals).toEqual({ all: 3, waiting: 1, reserved: 1, done: 1, parked: 0 });
  });
});

describe("damaged or exhausted queue records", () => {
  it("refuses to write when the revision cannot grow", () => {
    add(); const held = take();
    for (const revision of [Number.MAX_SAFE_INTEGER, 0, 1.5]) {
      db.pragma("ignore_check_constraints = ON"); db.prepare("UPDATE queues SET revision=?").run(revision);
      refuses(() => add(), "REVISION_EXHAUSTED"); refuses(() => finishQueueItem(db, held), "REVISION_EXHAUSTED");
    }
  });

  it("uses the last safe sequence number but never passes it", () => {
    add(); db.prepare("UPDATE queue_items SET seq=?").run(Number.MAX_SAFE_INTEGER - 2);
    refuses(() => enqueueQueueItems(db, { queue_id, request_id: "three", actor_id: "a", items: [{ content: "1" }, { content: "2" }, { content: "3" }] }), "QUEUE_SEQUENCE_EXHAUSTED");
    expect(enqueueQueueItems(db, { queue_id, request_id: "two", actor_id: "a", items: [{ content: "1" }, { content: "2" }] }).items.at(-1)!.sequence).toBe(Number.MAX_SAFE_INTEGER);
    refuses(() => add(), "QUEUE_SEQUENCE_EXHAUSTED");
  });

  it("names the damaged field instead of returning an entry that breaks its contract", () => {
    const item_id = add().item_id; db.pragma("ignore_check_constraints = ON");
    for (const [column, value, field] of [["content", Buffer.from("x"), "content"], ["seq", -1, "sequence"], ["state", "lost", "state"], ["enqueued_by", Buffer.from("x"), "enqueued_by"]] as const) {
      const old = db.prepare(`SELECT ${column} FROM queue_items`).pluck().get();
      db.prepare(`UPDATE queue_items SET ${column}=?`).run(value);
      expect(() => listQueueItems(db, { queue_id })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field, extra: { queue_id, item_id } }));
      db.prepare(`UPDATE queue_items SET ${column}=?`).run(old);
    }
    expect(listQueueItems(db, { queue_id }).returned).toBe(1);
  });

  it("does not finish an entry whose reservation was replaced or whose state moved on", () => {
    add(); const held = take();
    db.pragma("foreign_keys = OFF"); db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE queue_items SET active_claim_id='QC-other'").run(); refuses(() => finishQueueItem(db, held), "CLAIM_STALE", "reservation_token");
    db.prepare("UPDATE queue_items SET active_claim_id=?,state='waiting'").run(held.reservation_token); refuses(() => finishQueueItem(db, held), "CLAIM_STALE", "reservation_token");
    refuses(() => releaseQueueItem(db, held), "CLAIM_STALE", "reservation_token");
  });
});

describe("closed ledgers", () => {
  it("keep reservations and entries as they are, while finished retries still answer", () => {
    add(); add(); const done = take(); finishQueueItem(db, { ...done, result: "ok" }); const held = take();
    expect(() => closeLedger(db, { ledger_id: ledger })).toThrowError(expect.objectContaining({ code: "WORK_REMAINS" }));
    db.prepare("UPDATE ledgers SET status='closed'").run();
    for (const call of [() => finishQueueItem(db, held), () => releaseQueueItem(db, held), () => add(), () => take(), () => createQueue(db, { ledger_id: ledger, name: "late", mode: "fifo", actor_id: "a" })]) refuses(call, "LEDGER_CLOSED");
    expect(finishQueueItem(db, { ...done, result: "ok" })).toMatchObject({ changed: false, item: { result: "ok" } });
    expect(listQueues(db, { ledger_id: ledger }).total).toBe(1);
  });
});
