import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addBug, addListItem, closeLedger, createLedger, createList, getListItem, ledgerDetail, listItems,
  removeListItem, setListItemsDone,
} from "../src/ops.js";
import { moveBug, moveTask } from "../src/extended-ops.js";
import {
  createQueue, enqueueQueueItem, finishQueueItem, listQueueItems, listQueues,
  parkQueueItem, releaseQueueItem, resumeQueueItem, takeQueueItem,
} from "../src/queues.js";
import { LedgerError } from "../src/util.js";

let work: string, project: string, db: Db, second: Db, owner: string, target: string, queue: string;
let enqueueRequest = 0;

beforeEach(() => {
  enqueueRequest = 0;
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-queues-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  const database = join(work, "ledger.db");
  db = openDb(database); second = openDb(database);
  owner = createLedger(db, { project_key: "queues", repo_path: project, name: "queue owner" }).ledger_id;
  target = createLedger(db, { project_key: "queues", repo_path: project, name: "reference owner" }).ledger_id;
  queue = createQueue(db, { ledger_id: owner, name: "Investigate later", mode: "fifo", actor_id: "manager" }).queue.queue_id;
});

afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  if (second?.open) second.close();
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function enqueue(content: string, queue_id = queue, data?: unknown) {
  return enqueueQueueItem(db, { queue_id, request_id: `enqueue-${++enqueueRequest}`, content, actor_id: "manager", ...(data === undefined ? {} : { data }) }).item;
}

function take(request_id: string, actor_id = "worker", connection = db, queue_id = queue) {
  return takeQueueItem(connection, { queue_id, request_id, actor_id });
}

function held(result: ReturnType<typeof take>) {
  expect(result.claim.state).toBe("reserved");
  if (!result.item) throw new Error("Expected one reserved queue entry");
  return { queue_id: result.queue_id, item_id: result.item.item_id, reservation_token: result.claim.reservation_token, actor_id: result.claim.actor_id };
}

function queueState() {
  return ["queues", "queue_items", "queue_claims"].map(table => ({ table,
    rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all(),
  }));
}

function targetState() {
  return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "lists", "list_items", "work_events", "bug_events"]
    .map(table => ({ table, rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all() }));
}

function unchangedOnFailure(operation: () => unknown, code?: string) {
  const before = queueState();
  expect(operation).toThrowError(code ? expect.objectContaining({ code }) : LedgerError);
  expect(queueState()).toEqual(before);
}

function bug(ledger_id: string, title = "Original report", verdict?: "refuted") {
  return addBug(db, { ledger_id, title, location: { path: "app.ts", start_line: 1 },
    code_path: "Read value.", invariant: "The value is correct.", failure: "The value is wrong.",
    evidence: "Read the source.", reproduction: { steps: ["Read app.ts."], observed: "1", expected: "2" },
    smallest_safe_fix: "Correct the value.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/queue-test/1",
    ...(verdict === undefined ? {} : { verdict, verdict_rationale: "Counterexample found.", counter_evidence: "The invariant does not apply." }),
  }).bug_id;
}

describe("FIFO and LIFO queue reservations", () => {
  it.each(["fifo", "lifo"] as const)("uses enqueue sequence for %s even when timestamps tie", mode => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-27T15:00:00.000Z"));
    const selected = createQueue(db, { ledger_id: owner, name: `Order ${mode}`, mode, actor_id: "manager" }).queue.queue_id;
    const entries = ["A", "B", "C"].map(content => enqueue(content, selected));
    expect(new Set(entries.map(item => item.created_at)).size).toBe(1);
    expect(entries.map(item => item.sequence)).toEqual([1, 2, 3]);
    const expected = mode === "fifo" ? entries : [...entries].reverse();
    expect(listQueueItems(db, { queue_id: selected }).items.map(item => item.item_id)).toEqual(expected.map(item => item.item_id));
    const results = ["first", "second", "third"].map(request => take(request, "worker", db, selected));
    expect(results.map(result => result.item?.item_id)).toEqual(expected.map(item => item.item_id));
    expect(take("fourth", "worker", db, selected)).toMatchObject({ item: null, claim: { state: "empty" } });
    expect(listQueueItems(db, { queue_id: selected }).counts).toEqual({ waiting: 0, reserved: 3, parked: 0, done: 0, total: 3 });
  });

  it("recovers queue creation retries without changing mode or first attribution", () => {
    const before = queueState();
    expect(createQueue(second, { ledger_id: owner, name: "Investigate later", mode: "fifo", actor_id: "another manager" }))
      .toMatchObject({ created: false, queue: { queue_id: queue, mode: "fifo", created_by: "manager" } });
    expect(queueState()).toEqual(before);
    unchangedOnFailure(() => createQueue(second, { ledger_id: owner, name: "Investigate later", mode: "lifo", actor_id: "manager" }), "QUEUE_NAME_TAKEN");
  });

  it("gives successive clients different entries and replays one take without consuming more", () => {
    const a = enqueue("A"), b = enqueue("B"), c = enqueue("C");
    const first = take("first", "worker one"), next = take("second", "worker two", second);
    expect(first.item?.item_id).toBe(a.item_id); expect(next.item?.item_id).toBe(b.item_id);
    expect(next.claim.reservation_token).not.toBe(first.claim.reservation_token);
    const before = queueState();
    expect(take("first", "worker one", second)).toMatchObject({ replayed: true, claim: first.claim, item: { item_id: a.item_id } });
    expect(queueState()).toEqual(before);
    expect(take("third", "worker three").item?.item_id).toBe(c.item_id);
  });

  it("retains an empty take receipt when new work arrives", () => {
    const empty = take("empty", "worker"); expect(empty).toMatchObject({ replayed: false, item: null, claim: { state: "empty" } });
    const item = enqueue("arrived later"), before = queueState();
    expect(take("empty", "worker", second)).toMatchObject({ replayed: true, item: null, claim: empty.claim });
    expect(queueState()).toEqual(before);
    expect(take("new attempt", "worker", second).item?.item_id).toBe(item.item_id);
  });

  it("rejects actor collisions for reserved and empty request receipts", () => {
    take("empty"); enqueue("A"); take("reserved");
    for (const request of ["empty", "reserved"]) unchangedOnFailure(() => take(request, "another worker", second), "REQUEST_ID_CONFLICT");
    expect(listQueueItems(db, { queue_id: queue }).counts).toEqual({ waiting: 0, reserved: 1, parked: 0, done: 0, total: 1 });
  });

  it("replays enqueues only for the original request payload and actor", () => {
    const args = { queue_id: queue, request_id: "same request", actor_id: "manager", content: "A", data: { count: 0, ready: false } };
    const first = enqueueQueueItem(db, args), before = queueState();
    expect(enqueueQueueItem(second, args)).toMatchObject({ created: false, item: { item_id: first.item.item_id, data: { count: 0, ready: false } } });
    expect(queueState()).toEqual(before);
    for (const changes of [{ actor_id: "other" }, { content: "B" }, { data: { count: 1, ready: false } }]) {
      unchangedOnFailure(() => enqueueQueueItem(second, { ...args, ...changes }), "REQUEST_ID_CONFLICT");
    }
    expect(listQueueItems(db, { queue_id: queue }).total).toBe(1);
  });

  it("returns released entries at their original FIFO position", () => {
    const a = enqueue("A"); enqueue("B");
    const first = take("first");
    expect(releaseQueueItem(second, { ...held(first), actor_id: "recovery operator" }))
      .toMatchObject({ changed: true, claim: { state: "released", finished_by: "recovery operator" }, item: { state: "waiting", reservation: null } });
    const secondClaim = take("again", "replacement"); expect(secondClaim.item?.item_id).toBe(a.item_id);
    expect(secondClaim.claim.reservation_token).not.toBe(first.claim.reservation_token);
    unchangedOnFailure(() => finishQueueItem(db, held(first)), "CLAIM_RELEASED");
    const before = queueState();
    expect(releaseQueueItem(db, held(first))).toMatchObject({ changed: false, claim: { state: "released" } });
    expect(queueState()).toEqual(before);
    expect(listQueueItems(db, { queue_id: queue, state: "reserved" }).items[0].reservation?.reservation_token).toBe(secondClaim.claim.reservation_token);
    expect(take("first")).toMatchObject({ replayed: true, claim: { state: "released", reservation_token: first.claim.reservation_token } });
  });

  it("requires the current claim's actor to finish and retains completed entries", () => {
    enqueue("A"); const claim = take("work"), reservation = held(claim);
    unchangedOnFailure(() => finishQueueItem(second, { ...reservation, actor_id: "another worker" }), "CLAIM_OWNER_MISMATCH");
    expect(finishQueueItem(second, reservation)).toMatchObject({ changed: true, claim: { state: "done", finished_by: "worker" },
      item: { state: "done", completed_by: "worker", completed_at: expect.any(String) } });
    const before = queueState();
    expect(finishQueueItem(db, reservation)).toMatchObject({ changed: false, claim: { state: "done" } });
    expect(queueState()).toEqual(before);
    unchangedOnFailure(() => releaseQueueItem(db, reservation), "CLAIM_FINISHED");
    expect(take("after completion").item).toBeNull();
    expect(listQueueItems(db, { queue_id: queue, state: "done" }).items).toHaveLength(1);
  });

  it("does not accept a token for another item or queue", () => {
    const a = enqueue("A"), b = enqueue("B"), claim = take("work");
    const other = createQueue(db, { ledger_id: owner, name: "Other", mode: "fifo", actor_id: "manager" }).queue.queue_id;
    for (const operation of [finishQueueItem, releaseQueueItem]) {
      unchangedOnFailure(() => operation(db, { ...held(claim), item_id: b.item_id }));
      unchangedOnFailure(() => operation(db, { ...held(claim), queue_id: other }));
      unchangedOnFailure(() => operation(db, { ...held(claim), reservation_token: "QC-missing" }));
    }
    expect(listQueueItems(db, { queue_id: queue, state: "reserved" }).items[0].item_id).toBe(a.item_id);
  });
});

describe("queue references preserve Ledger records", () => {
  it("stores a bug's stable identity and follows its current address after a move", () => {
    const original = bug(target), destination = createLedger(db, { project_key: "queues", repo_path: project, name: "destination" }).ledger_id;
    bug(destination, "Different finding");
    const args = { queue_id: queue, request_id: "bug reference", actor_id: "manager", reference: { kind: "bug" as const, ledger_id: target, record_id: original } };
    const enqueued = enqueueQueueItem(db, args);
    const moved = moveBug(db, { ledger_id: target, bug_id: original, target_ledger_id: destination, expected_revision: 1, actor_id: "mover" });
    const before = targetState();
    const read = listQueueItems(db, { queue_id: queue }).items[0];
    expect(read.reference).toEqual({ kind: "bug", ledger_id: destination, record_id: moved.bug_id, title: "Original report", available: true });
    expect(read.item_id).toBe(enqueued.item.item_id);
    expect(enqueueQueueItem(second, args)).toMatchObject({ created: false, item: { item_id: enqueued.item.item_id, reference: read.reference } });
    const claim = take("investigate"); finishQueueItem(db, held(claim));
    expect(targetState()).toEqual(before);
  });

  it("follows item moves and retains an explicitly unavailable removed item", () => {
    const sourceList = createList(db, { ledger_id: target, name: "source", actor_id: "manager" }).list_id;
    const destinationList = createList(db, { ledger_id: owner, name: "destination", actor_id: "manager" }).list_id;
    const task = addListItem(db, { list_id: sourceList, content: "Original task", actor_id: "manager", data: { retained: true } }).item_id;
    const args = { queue_id: queue, request_id: "task reference", actor_id: "manager", reference: { kind: "item" as const, ledger_id: target, record_id: task } };
    const original = enqueueQueueItem(db, args).item;
    moveTask(db, { item_id: task, source_list_id: sourceList, target_list_id: destinationList,
      expected_source_revision: getListItem(db, { item_id: task }).list_revision,
      expected_target_revision: listItems(db, { list_id: destinationList }).list.revision, actor_id: "mover" });
    expect(listQueueItems(db, { queue_id: queue }).items[0].reference)
      .toEqual({ kind: "item", ledger_id: owner, record_id: task, title: "Original task", task_status: "pending", available: true });
    removeListItem(db, { item_id: task, actor_id: "remover" });
    const before = targetState(), after = listQueueItems(db, { queue_id: queue });
    expect(after.total).toBe(1); expect(after.items[0]).toMatchObject({ item_id: original.item_id, reference: { kind: "item", ledger_id: owner, record_id: task, available: false } });
    expect(enqueueQueueItem(second, args)).toMatchObject({ created: false, item: { item_id: original.item_id, reference: { available: false } } });
    finishQueueItem(db, held(take("inspect unavailable")));
    expect(targetState()).toEqual(before);
  });

  it("can reference a sealed ledger without changing its bug or completed task", () => {
    const bugId = bug(target, "Refuted report", "refuted");
    const list = createList(db, { ledger_id: target, name: "archive", actor_id: "manager" }).list_id;
    const task = addListItem(db, { list_id: list, content: "Completed task", actor_id: "manager" }).item_id;
    setListItemsDone(db, { item_ids: [task], actor_id: "worker" }); closeLedger(db, { ledger_id: target });
    const before = targetState();
    for (const [kind, record_id] of [["bug", bugId], ["item", task]] as const) {
      enqueueQueueItem(db, { queue_id: queue, request_id: `archive ${kind}`, actor_id: "manager", reference: { kind, ledger_id: target, record_id } });
      finishQueueItem(db, held(take(`archive ${kind}`)));
    }
    expect(targetState()).toEqual(before);
    expect(listQueueItems(db, { queue_id: queue }).counts.done).toBe(2);
  });

  it("finishes a queued task activity without completing the linked task", () => {
    const list = createList(db, { ledger_id: target, name: "tasks", actor_id: "manager" }).list_id;
    const task = addListItem(db, { list_id: list, content: "Still pending", actor_id: "manager" }).item_id;
    const before = targetState();
    enqueueQueueItem(db, { queue_id: queue, request_id: "separate work", actor_id: "manager", reference: { kind: "item", ledger_id: target, record_id: task } });
    const claim = take("inspect"); releaseQueueItem(db, held(claim)); finishQueueItem(db, held(take("inspect again")));
    expect(targetState()).toEqual(before); expect(getListItem(db, { item_id: task }).item.status).toBe("pending");
  });

  it("rejects missing and wrong-ledger references without adding entries", () => {
    const bugId = bug(target);
    const list = createList(db, { ledger_id: target, name: "tasks", actor_id: "manager" }).list_id;
    const task = addListItem(db, { list_id: list, content: "Task", actor_id: "manager" }).item_id;
    const references = [
      { kind: "bug" as const, ledger_id: "L-missing", record_id: bugId },
      { kind: "bug" as const, ledger_id: target, record_id: "B-999" },
      { kind: "item" as const, ledger_id: target, record_id: "I-missing" },
      { kind: "item" as const, ledger_id: owner, record_id: task },
    ];
    for (const [index, reference] of references.entries()) unchangedOnFailure(() => enqueueQueueItem(db, {
      queue_id: queue, request_id: `bad reference ${index}`, actor_id: "manager", reference,
    }));
    expect(listQueueItems(db, { queue_id: queue }).total).toBe(0);
  });
});

describe("queue bounds, snapshots and ledger lifecycle", () => {
  it("omits opaque data by default and bounds large pages without losing continuation", () => {
    const first = enqueue("A".repeat(1600), queue, { hidden: "x".repeat(2000) }); enqueue("B"); enqueue("C");
    const page = listQueueItems(db, { queue_id: queue, max_chars: 1000 });
    expect(page.items).toHaveLength(1); expect(page.items[0].item_id).toBe(first.item_id);
    expect(page.items[0]).not.toHaveProperty("data");
    expect(page.serialized_chars).toBe(JSON.stringify(page.items[0]).length);
    expect(page.serialized_chars).toBeGreaterThan(1000); expect(page.next_cursor).not.toBeNull();
    const next = listQueueItems(db, { queue_id: queue, cursor: page.next_cursor!, max_chars: 40000 });
    expect(next.items.map(item => item.content)).toEqual(["B", "C"]); expect(next.next_cursor).toBeNull();
    expect(listQueueItems(db, { queue_id: queue, include_data: true, limit: 1 }).items[0].data).toEqual({ hidden: "x".repeat(2000) });
  });

  it.each(["enqueue", "take", "finish", "release"] as const)("invalidates continuation after %s changes queue membership or state", change => {
    enqueue("A"); enqueue("B"); enqueue("C");
    const claim = change === "finish" || change === "release" ? take("prepare") : undefined;
    const page = listQueueItems(db, { queue_id: queue, limit: 1 }); expect(page.next_cursor).not.toBeNull();
    if (change === "enqueue") enqueue("D");
    else if (change === "take") take("change");
    else if (change === "finish") finishQueueItem(db, held(claim!));
    else releaseQueueItem(db, held(claim!));
    expect(() => listQueueItems(second, { queue_id: queue, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("does not invalidate continuation for an idempotent request replay", () => {
    enqueue("A"); enqueue("B"); const claim = take("work");
    const page = listQueueItems(db, { queue_id: queue, limit: 1 }); expect(page.next_cursor).not.toBeNull();
    expect(take("work", "worker", second)).toMatchObject({ replayed: true, claim: claim.claim });
    expect(listQueueItems(db, { queue_id: queue, cursor: page.next_cursor! }).returned).toBe(1);
  });

  it("binds item cursors to queue and filters", () => {
    enqueue("A"); enqueue("B"); const page = listQueueItems(db, { queue_id: queue, state: "waiting", limit: 1 });
    const other = createQueue(db, { ledger_id: owner, name: "other", mode: "lifo", actor_id: "manager" }).queue.queue_id;
    expect(() => listQueueItems(db, { queue_id: other, state: "waiting", cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => listQueueItems(db, { queue_id: queue, state: "all", cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  });

  it("discovers only the requested ledger's queues and rejects stale discovery cursors", () => {
    createQueue(db, { ledger_id: owner, name: "Second", mode: "lifo", actor_id: "manager" });
    createQueue(db, { ledger_id: target, name: "Other ledger", mode: "fifo", actor_id: "manager" });
    const first = listQueues(db, { ledger_id: owner, limit: 1 });
    expect(first.total).toBe(2); expect(first.queues).toHaveLength(1); expect(first.next_cursor).not.toBeNull();
    const rest = listQueues(db, { ledger_id: owner, cursor: first.next_cursor! });
    expect(rest.queues).toHaveLength(1); expect(rest.next_cursor).toBeNull();
    expect(new Set([...first.queues, ...rest.queues].map(value => value.queue_id)).size).toBe(2);
    expect([...first.queues, ...rest.queues].every(value => value.ledger_id === owner)).toBe(true);
    createQueue(db, { ledger_id: owner, name: "Third", mode: "fifo", actor_id: "manager" });
    expect(() => listQueues(db, { ledger_id: owner, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("blocks closure for waiting or reserved entries, then permits closure after completion", () => {
    enqueue("A");
    expect(() => closeLedger(db, { ledger_id: owner })).toThrowError(expect.objectContaining({ code: "WORK_REMAINS", extra: expect.objectContaining({ pending_queue_items: 1 }) }));
    const claim = take("work");
    expect(() => closeLedger(db, { ledger_id: owner })).toThrowError(expect.objectContaining({ code: "WORK_REMAINS" }));
    finishQueueItem(db, held(claim)); closeLedger(db, { ledger_id: owner });
    expect(listQueueItems(db, { queue_id: queue }).counts).toEqual({ waiting: 0, reserved: 0, parked: 0, done: 1, total: 1 });
    expect(listQueues(db, { ledger_id: owner }).total).toBe(1);
    unchangedOnFailure(() => enqueue("new"), "LEDGER_CLOSED");
    unchangedOnFailure(() => take("new"), "LEDGER_CLOSED");
    unchangedOnFailure(() => createQueue(db, { ledger_id: owner, name: "new", mode: "fifo", actor_id: "manager" }), "LEDGER_CLOSED");
  });

  it("withholds closure guidance while queue work remains without inflating task totals", () => {
    const list = createList(db, { ledger_id: owner, name: "Finished work", actor_id: "manager" }).list_id;
    const task = addListItem(db, { list_id: list, content: "Complete", actor_id: "manager" }).item_id;
    setListItemsDone(db, { item_ids: [task], actor_id: "worker" });
    const before = ledgerDetail(db, { ledger_id: owner });
    expect(before.suggested_action).toContain("close_ledger");
    enqueue("Review later");
    expect(ledgerDetail(db, { ledger_id: owner })).toMatchObject({ suggested_action: null, task_counts: before.task_counts });
    const claim = take("review");
    expect(ledgerDetail(db, { ledger_id: owner }).suggested_action).toBeNull();
    finishQueueItem(db, held(claim));
    expect(ledgerDetail(db, { ledger_id: owner }).suggested_action).toContain("close_ledger");
  });

  it("rolls back a take when rendering its stored payload fails before commit", () => {
    const item = enqueue("A", queue, { original: true });
    db.prepare("UPDATE queue_items SET data_json='{' WHERE id=?").run(item.item_id);
    unchangedOnFailure(() => take("recoverable"), "INVALID_JSON");
    expect(listQueueItems(db, { queue_id: queue }).counts.waiting).toBe(1);
    db.prepare("UPDATE queue_items SET data_json=? WHERE id=?").run('{"original":true}', item.item_id);
    expect(take("recoverable", "worker", second)).toMatchObject({ replayed: false, item: { item_id: item.item_id } });
  });

  it("rejects exhausted sequence and revision boundaries without partial entries or claims", () => {
    const item = enqueue("A");
    db.prepare("UPDATE queue_items SET seq=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, item.item_id);
    unchangedOnFailure(() => enqueue("B"));
    db.prepare("UPDATE queues SET revision=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, queue);
    unchangedOnFailure(() => take("cannot reserve"), "REVISION_EXHAUSTED");
    expect(db.prepare("SELECT COUNT(*) AS total FROM queue_claims").get()).toEqual({ total: 0 });
  });

  it("rejects invalid page sizes, cursors, empty requests and non-JSON data", () => {
    for (const limit of [0, -1, 1.5, NaN, Infinity, 501]) {
      expect(() => listQueueItems(db, { queue_id: queue, limit })).toThrowError(LedgerError);
      expect(() => listQueues(db, { ledger_id: owner, limit })).toThrowError(LedgerError);
    }
    for (const max_chars of [0, -1, 1.5, NaN, Infinity, 40001]) {
      expect(() => listQueueItems(db, { queue_id: queue, max_chars })).toThrowError(LedgerError);
      expect(() => listQueues(db, { ledger_id: owner, max_chars })).toThrowError(LedgerError);
    }
    expect(() => listQueueItems(db, { queue_id: queue, cursor: "garbage" })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    unchangedOnFailure(() => enqueueQueueItem(db, { queue_id: queue, request_id: "no content", actor_id: "manager" }));
    unchangedOnFailure(() => enqueueQueueItem(db, { queue_id: queue, request_id: "bad data", actor_id: "manager", content: "A", data: { value: Infinity } }));
    unchangedOnFailure(() => take(" "));
    unchangedOnFailure(() => take("identity", " "));
  });

  it("returns structured validation errors for malformed direct-call references and modes", () => {
    type Reference = NonNullable<Parameters<typeof enqueueQueueItem>[1]["reference"]>;
    for (const reference of [null, false, 0, "bug", [], {}, { kind: "bug" }, { kind: "other", ledger_id: target, record_id: "B-001" }]) {
      unchangedOnFailure(() => enqueueQueueItem(db, {
        queue_id: queue, request_id: "malformed reference", actor_id: "manager", reference: reference as Reference,
      }));
    }
    for (const mode of [null, false, 0, [], {}]) {
      unchangedOnFailure(() => createQueue(db, { ledger_id: owner, name: "Invalid", mode: mode as string, actor_id: "manager" }));
    }
  });

  it("rejects unknown stored queue modes without selecting an entry", () => {
    enqueue("First");
    enqueue("Second");
    db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE queues SET mode='priority' WHERE id=?").run(queue);
    db.pragma("ignore_check_constraints = OFF");
    unchangedOnFailure(() => take("invalid-mode"), "INVALID_STORED_DATA");
    expect(() => listQueueItems(db, { queue_id: queue })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "mode" }));
    expect(() => listQueues(db, { ledger_id: owner })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "mode" }));
  });

  it("does not settle or replay a claim whose item belongs to another queue", () => {
    const other = createQueue(db, { ledger_id: target, name: "Other", mode: "fifo", actor_id: "manager" }).queue.queue_id;
    enqueue("Held");
    const original = take("moved-item");
    const reservation = held(original);
    closeLedger(db, { ledger_id: target });
    db.prepare("UPDATE queue_items SET queue_id=? WHERE id=?").run(other, reservation.item_id);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    unchangedOnFailure(() => finishQueueItem(db, reservation), "INVALID_STORED_DATA");
    unchangedOnFailure(() => releaseQueueItem(db, reservation), "INVALID_STORED_DATA");
    unchangedOnFailure(() => take("moved-item"), "INVALID_STORED_DATA");
  });

  it("does not settle a claim with an unknown stored state", () => {
    enqueue("Held");
    const reservation = held(take("unknown-state"));
    db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE queue_claims SET state='cancelled' WHERE id=?").run(reservation.reservation_token);
    db.pragma("ignore_check_constraints = OFF");
    unchangedOnFailure(() => finishQueueItem(db, reservation), "INVALID_STORED_DATA");
    unchangedOnFailure(() => releaseQueueItem(db, reservation), "INVALID_STORED_DATA");
  });

  it("parks, replays, releases and finishes an entry with an empty legacy ID", () => {
    const original = enqueue("Legacy");
    db.prepare("UPDATE queue_items SET id='' WHERE id=?").run(original.item_id);
    let revision = listQueueItems(db, { queue_id: queue }).queue.revision;
    parkQueueItem(db, { queue_id: queue, item_id: "", actor_id: "manager", reason: "later", expected_queue_revision: revision });
    revision = listQueueItems(db, { queue_id: queue }).queue.revision;
    resumeQueueItem(db, { queue_id: queue, item_id: "", actor_id: "manager", expected_queue_revision: revision });
    const first = take("legacy-first");
    expect(take("legacy-first")).toMatchObject({ replayed: true, item: { item_id: "" } });
    expect(releaseQueueItem(db, held(first))).toMatchObject({ item: { item_id: "", state: "waiting" } });
    const second = take("legacy-second");
    expect(finishQueueItem(db, held(second))).toMatchObject({ item: { item_id: "", state: "done" } });
  });
});
