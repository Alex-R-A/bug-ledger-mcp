import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, addListItem, closeLedger, createLedger, createList, getListItem } from "../src/ops.js";
import {
  createQueue, enqueueQueueItem, finishQueueItem, listQueueItems, parkQueueItem,
  releaseQueueItem, resumeQueueItem, takeQueueItem,
} from "../src/queues.js";
import { MAX_FIELD_CHARS } from "../src/util.js";

let work: string, db: Db, second: Db, owner: string, target: string, queue: string, request: number;

beforeEach(() => {
  request = 0;
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-queue-parking-")));
  writeFileSync(join(work, "app.ts"), "export const value = 1;\n");
  const database = join(work, "ledger.db");
  db = openDb(database); second = openDb(database);
  owner = createLedger(db, { project_key: "parking", repo_path: work, name: "Owner" }).ledger_id;
  target = createLedger(db, { project_key: "parking", repo_path: work, name: "Reference owner" }).ledger_id;
  queue = createQueue(db, { ledger_id: owner, name: "Jobs", mode: "fifo", actor_id: "manager" }).queue.queue_id;
});

afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  if (second?.open) second.close();
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function revision(queue_id = queue) { return listQueueItems(db, { queue_id }).queue.revision; }
function enqueue(content: string, queue_id = queue, data?: unknown) {
  return enqueueQueueItem(db, { queue_id, request_id: `enqueue-${++request}`, actor_id: "manager", content,
    ...(data === undefined ? {} : { data }) }).item;
}
function park(item_id: string, queue_id = queue, reason = "Waiting for a decision") {
  return parkQueueItem(db, { queue_id, item_id, expected_queue_revision: revision(queue_id), actor_id: "manager", reason });
}
function resume(item_id: string, queue_id = queue) {
  return resumeQueueItem(second, { queue_id, item_id, expected_queue_revision: revision(queue_id), actor_id: "operator" });
}
function take(request_id: string, queue_id = queue) { return takeQueueItem(db, { queue_id, request_id, actor_id: "worker" }); }
function held(result: ReturnType<typeof take>) {
  if (!result.item) throw new Error("Expected a reserved item");
  return { queue_id: result.queue_id, item_id: result.item.item_id, reservation_token: result.claim.reservation_token, actor_id: "worker" };
}
function snapshot(tables = ["queues", "queue_items", "queue_claims"]) {
  return tables.map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
}
function unchanged(operation: () => unknown, code?: string) {
  const before = snapshot();
  if (code) expect(operation).toThrowError(expect.objectContaining({ code }));
  else operation();
  expect(snapshot()).toEqual(before);
}

describe("queue parking and resuming", () => {
  it("parks a waiting entry with malformed optional data without reading or changing its bytes", () => {
    const first = enqueue("Blocked", queue, { evidence: "original" }), secondEntry = enqueue("Healthy", queue, { ready: true });
    const malformed = '{"evidence":';
    db.prepare("UPDATE queue_items SET data_json=? WHERE id=?").run(malformed, first.item_id);
    const before = listQueueItems(db, { queue_id: queue, include_data: false });
    const args = { queue_id: queue, item_id: first.item_id, expected_queue_revision: before.queue.revision, actor_id: "manager", reason: "Unreadable payload" };
    unchanged(() => take("retryable"), "INVALID_JSON");
    unchanged(() => parkQueueItem(db, args), "INVALID_JSON");
    unchanged(() => parkQueueItem(db, { ...args, include_data: "false" as unknown as boolean }), "INVALID_FILTER");
    const prepare = vi.spyOn(db, "prepare");
    const parked = parkQueueItem(db, { ...args, include_data: false });
    const itemReads = prepare.mock.calls.map(([sql]) => sql).filter(sql => /FROM queue_items WHERE id=\?/.test(sql));
    expect(itemReads.length).toBeGreaterThan(0);
    expect(itemReads.every(sql => !sql.includes("data_json"))).toBe(true);
    prepare.mockRestore();
    expect(parked).toMatchObject({ changed: true, queue: { revision: before.queue.revision + 1 }, item: { item_id: first.item_id, state: "parked" } });
    expect(parked.item).not.toHaveProperty("data");
    expect(db.prepare("SELECT data_json FROM queue_items WHERE id=?").get(first.item_id)).toEqual({ data_json: malformed });
    expect(listQueueItems(db, { queue_id: queue, include_data: false }).counts)
      .toEqual({ waiting: 1, reserved: 0, parked: 1, done: 0, total: 2 });
    expect(take("retryable").item).toMatchObject({ item_id: secondEntry.item_id, data: { ready: true }, state: "reserved" });
  });

  it.each(["fifo", "lifo"] as const)("skips parked work and resumes its original %s position", mode => {
    const queue_id = createQueue(db, { ledger_id: owner, name: mode, mode, actor_id: "manager" }).queue.queue_id;
    const entries = ["A", "B", "C"].map(content => enqueue(content, queue_id));
    const ordered = mode === "fifo" ? entries : [...entries].reverse();
    park(ordered[0].item_id, queue_id);
    expect(take("skip parked", queue_id).item?.item_id).toBe(ordered[1].item_id);
    expect(listQueueItems(db, { queue_id }).items.map(item => item.item_id)).toEqual(ordered.map(item => item.item_id));
    resume(ordered[0].item_id, queue_id);
    expect(take("resumed first", queue_id).item?.item_id).toBe(ordered[0].item_id);
    expect(take("remaining", queue_id).item?.item_id).toBe(ordered[2].item_id);
  });

  it("preserves identity, enqueue bytes, payload and last parking metadata", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-30T15:00:00.000Z"));
    const entry = enqueue("Original", queue, { z: 0, a: [false, null] });
    expect(entry).toMatchObject({ parked_reason: null, parked_by: null, parked_at: null });
    const original = db.prepare("SELECT id,queue_id,seq,content,data_json,reference_kind,reference_id,reference_ledger_id,enqueued_by,created_at,enqueue_request_id,enqueue_payload FROM queue_items WHERE id=?").get(entry.item_id);
    const before = revision(), parked = park(entry.item_id, queue, "  Needs review  ");
    expect(parked).toMatchObject({ changed: true, queue: { queue_id: queue, revision: before + 1 }, item: {
      item_id: entry.item_id, state: "parked", reservation: null, completed_by: null, completed_at: null,
      parked_reason: "  Needs review  ", parked_by: "manager", parked_at: "2026-10-30T15:00:00.000Z",
    } });
    const page = listQueueItems(db, { queue_id: queue });
    expect(page.counts).toEqual({ waiting: 0, reserved: 0, parked: 1, done: 0, total: 1 });
    expect(page.items[0]).not.toHaveProperty("data");
    expect(listQueueItems(db, { queue_id: queue, state: " PARKED ", include_data: true })).toMatchObject({ total: 1, items: [parked.item] });
    vi.setSystemTime(new Date("2026-10-30T16:00:00.000Z"));
    const resumed = resume(entry.item_id);
    expect(resumed).toMatchObject({ changed: true, queue: { revision: before + 2 }, item: {
      ...parked.item, state: "waiting",
    } });
    expect(db.prepare("SELECT id,queue_id,seq,content,data_json,reference_kind,reference_id,reference_ledger_id,enqueued_by,created_at,enqueue_request_id,enqueue_payload FROM queue_items WHERE id=?").get(entry.item_id)).toEqual(original);
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_claims").get()).toEqual({ count: 0 });
    const again = park(entry.item_id, queue, "Second decision");
    expect(again.item).toMatchObject({ parked_reason: "Second decision", parked_by: "manager", parked_at: "2026-10-30T16:00:00.000Z" });
  });

  it("preserves leading NUL reason and actor through parking and resuming while rejecting blank text", () => {
    const entry = enqueue("A"), reason = "\0Waiting for review", actor_id = "\0manager";
    const args = { queue_id: queue, item_id: entry.item_id, expected_queue_revision: revision(), reason, actor_id };
    for (const blank of ["", " \t\n"]) {
      unchanged(() => parkQueueItem(db, { ...args, reason: blank }), "INVALID_TEXT");
      unchanged(() => parkQueueItem(db, { ...args, actor_id: blank }), "INVALID_TEXT");
    }
    const parked = parkQueueItem(db, args);
    expect(parked.item).toMatchObject({ state: "parked", parked_reason: reason, parked_by: actor_id });
    expect(db.prepare("SELECT parked_reason,parked_by FROM queue_items WHERE id=?").get(entry.item_id))
      .toEqual({ parked_reason: reason, parked_by: actor_id });
    for (const actor of ["", " \t\n"]) unchanged(() => resumeQueueItem(second, {
      queue_id: queue, item_id: entry.item_id, expected_queue_revision: parked.queue.revision, actor_id: actor,
    }), "INVALID_TEXT");
    const resumed = resumeQueueItem(second, {
      queue_id: queue, item_id: entry.item_id, expected_queue_revision: parked.queue.revision, actor_id: "\0operator",
    });
    expect(resumed.item).toMatchObject({ state: "waiting", parked_reason: reason, parked_by: actor_id, parked_at: parked.item.parked_at });
    expect(listQueueItems(db, { queue_id: queue }).items[0]).toMatchObject({ state: "waiting", parked_reason: reason, parked_by: actor_id });
  });

  it("records an all-parked empty take as a historical outcome after resume", () => {
    const entry = enqueue("Later"); park(entry.item_id);
    const before = revision(), empty = take("all parked");
    expect(empty).toMatchObject({ replayed: false, item: null, claim: { state: "empty" } });
    expect(revision()).toBe(before);
    resume(entry.item_id);
    unchanged(() => expect(take("all parked")).toEqual({ ...empty, replayed: true }));
    expect(take("new attempt").item?.item_id).toBe(entry.item_id);
  });

  it("replays old enqueue, take and release receipts without changing parked work or later claims", () => {
    const args = { queue_id: queue, request_id: "enqueue", actor_id: "manager", content: "Job", data: { retained: true } };
    const entry = enqueueQueueItem(db, args).item, original = take("first"), reservation = held(original);
    const released = releaseQueueItem(db, { ...reservation, actor_id: "recovery" });
    park(entry.item_id);
    const oldClaims = snapshot(["queue_claims"]);
    unchanged(() => {
      expect(enqueueQueueItem(second, args)).toMatchObject({ created: false, item: { state: "parked" } });
      expect(take("first")).toMatchObject({ replayed: true, claim: released.claim, item: { state: "parked", reservation: null } });
      expect(releaseQueueItem(second, { ...reservation, actor_id: "other" })).toMatchObject({ changed: false, claim: released.claim, item: { state: "parked" } });
    });
    expect(snapshot(["queue_claims"])).toEqual(oldClaims);
    unchanged(() => finishQueueItem(db, reservation), "CLAIM_RELEASED");
    resume(entry.item_id); const replacement = take("replacement"), current = held(replacement);
    unchanged(() => {
      expect(take("first")).toMatchObject({ claim: released.claim, item: { reservation: { reservation_token: current.reservation_token } } });
      expect(releaseQueueItem(db, reservation)).toMatchObject({ changed: false, item: { state: "reserved", reservation: { reservation_token: current.reservation_token } } });
    });
    finishQueueItem(db, current);
    expect(listQueueItems(db, { queue_id: queue }).items[0]).toMatchObject({ state: "done", parked_reason: "Waiting for a decision" });
  });

  it.each(["enqueue", "take", "take-release", "park-resume"] as const)("rejects a stale park revision after %s", change => {
    const first = enqueue("A"), entry = enqueue("B"), expected_queue_revision = revision();
    if (change === "enqueue") enqueue("C");
    else if (change === "take") take("another worker");
    else if (change === "take-release") releaseQueueItem(db, held(take("ABA")));
    else { park(first.item_id); resume(first.item_id); }
    unchanged(() => parkQueueItem(second, { queue_id: queue, item_id: entry.item_id, expected_queue_revision, actor_id: "manager", reason: "Stale decision" }), "REVISION_CONFLICT");
    expect(listQueueItems(db, { queue_id: queue, state: "waiting" }).items.some(item => item.item_id === entry.item_id)).toBe(true);
  });

  it("rejects stale resume and repeated park/resume requests across ABA transitions", () => {
    const entry = enqueue("A"), parkArgs = { queue_id: queue, item_id: entry.item_id, expected_queue_revision: revision(), actor_id: "manager", reason: "Pause" };
    const parked = parkQueueItem(db, parkArgs);
    unchanged(() => parkQueueItem(second, parkArgs), "REVISION_CONFLICT");
    const resumeArgs = { queue_id: queue, item_id: entry.item_id, expected_queue_revision: parked.queue.revision, actor_id: "manager" };
    resumeQueueItem(db, resumeArgs);
    unchanged(() => resumeQueueItem(second, resumeArgs), "REVISION_CONFLICT");
    park(entry.item_id);
    unchanged(() => resumeQueueItem(second, resumeArgs), "REVISION_CONFLICT");
  });

  it.each([
    ["park", "reserved"], ["park", "done"], ["park", "parked"],
    ["resume", "waiting"], ["resume", "reserved"], ["resume", "done"],
  ] as const)("rejects %s of a %s item without touching receipts", (operation, state) => {
    const entry = enqueue("A");
    if (state === "reserved") take("held");
    else if (state === "done") finishQueueItem(db, held(take("completed")));
    else if (state === "parked") park(entry.item_id);
    unchanged(() => operation === "park" ? park(entry.item_id) : resume(entry.item_id), "QUEUE_ITEM_STATE_CONFLICT");
  });

  it("rejects missing items and membership in another ledger's queue", () => {
    const entry = enqueue("A"), other = createQueue(db, { ledger_id: target, name: "Other", mode: "fifo", actor_id: "manager" }).queue.queue_id;
    for (const operation of [parkQueueItem, resumeQueueItem]) {
      unchanged(() => operation(second, { queue_id: other, item_id: entry.item_id, expected_queue_revision: revision(other), actor_id: "manager", reason: "Wrong queue" }), "QUEUE_ITEM_WRONG_QUEUE");
      unchanged(() => operation(second, { queue_id: queue, item_id: "QI-missing", expected_queue_revision: revision(), actor_id: "manager", reason: "Missing item" }), "QUEUE_ITEM_NOT_FOUND");
      unchanged(() => operation(second, { queue_id: "Q-missing", item_id: entry.item_id, expected_queue_revision: revision(), actor_id: "manager", reason: "Missing queue" }), "QUEUE_NOT_FOUND");
    }
  });

  it.each(["waiting", "parked"] as const)("requires an open owner before changing %s work", state => {
    const entry = enqueue("A"); if (state === "parked") park(entry.item_id);
    // Normal closure rejects unfinished items; simulate an externally sealed owner.
    db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(owner);
    unchanged(() => state === "waiting" ? park(entry.item_id) : resume(entry.item_id), "LEDGER_CLOSED");
  });

  it("treats parked items as unfinished work for ledger closure", () => {
    const entry = enqueue("A"); park(entry.item_id);
    expect(() => closeLedger(db, { ledger_id: owner })).toThrowError(expect.objectContaining({ code: "WORK_REMAINS", extra: expect.objectContaining({ pending_queue_items: 1 }) }));
    resume(entry.item_id); finishQueueItem(db, held(take("finish"))); closeLedger(db, { ledger_id: owner });
    unchanged(() => park(entry.item_id), "LEDGER_CLOSED");
    unchanged(() => resume(entry.item_id), "LEDGER_CLOSED");
  });

  it("does not change linked bugs or tasks, even when their ledger is closed", () => {
    const bug = addBug(db, { ledger_id: target, title: "Archived bug", location: { path: "app.ts", start_line: 1 },
      code_path: "Read value.", invariant: "Value is correct.", failure: "Value is incorrect.", evidence: "Read source.",
      reproduction: { steps: ["Read app.ts"], observed: "1", expected: "2" }, smallest_safe_fix: "Correct value.",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/parking/1",
      verdict: "refuted", verdict_rationale: "Counterexample", counter_evidence: "Invariant does not apply.",
    }).bug_id;
    const list_id = createList(db, { ledger_id: target, name: "Tasks", actor_id: "manager" }).list_id;
    const task = addListItem(db, { list_id, content: "Still pending", actor_id: "manager", data: { retained: true } }).item_id;
    const entries = ([['bug', bug], ['item', task]] as const).map(([kind, record_id]) => enqueueQueueItem(db, {
      queue_id: queue, request_id: `reference-${kind}`, actor_id: "manager", reference: { kind, ledger_id: target, record_id },
    }).item);
    db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(target);
    const tables = ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "lists", "list_items", "work_events", "bug_events"];
    const before = snapshot(tables);
    for (const entry of entries) { park(entry.item_id); resume(entry.item_id); }
    expect(snapshot(tables)).toEqual(before);
    expect(getListItem(db, { item_id: task }).item.status).toBe("pending");
  });

  it.each(["park", "resume"] as const)("invalidates item cursors after %s", operation => {
    const entry = enqueue("A"); enqueue("B"); if (operation === "resume") park(entry.item_id);
    const page = listQueueItems(db, { queue_id: queue, limit: 1 }); expect(page.next_cursor).not.toBeNull();
    if (operation === "park") park(entry.item_id); else resume(entry.item_id);
    expect(() => listQueueItems(second, { queue_id: queue, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("validates reason, actor and queue revisions without partial mutations", () => {
    const entry = enqueue("A"), args = { queue_id: queue, item_id: entry.item_id, expected_queue_revision: revision(), actor_id: "manager", reason: "Pause" };
    for (const value of [undefined, null, false, 0, "", " \n\t", "x".repeat(MAX_FIELD_CHARS + 1), "\ud800"]) {
      unchanged(() => parkQueueItem(db, { ...args, reason: value as string }), "INVALID_TEXT");
      for (const operation of [parkQueueItem, resumeQueueItem]) unchanged(() => operation(db, { ...args, actor_id: value as string }), "INVALID_TEXT");
    }
    for (const expected_queue_revision of [undefined, null, "2", 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const operation of [parkQueueItem, resumeQueueItem]) unchanged(() => operation(db, { ...args, expected_queue_revision: expected_queue_revision as number }), "INVALID_REVISION");
    }
    expect(parkQueueItem(db, { ...args, reason: "r".repeat(MAX_FIELD_CHARS), actor_id: "a".repeat(MAX_FIELD_CHARS) }).item)
      .toMatchObject({ parked_reason: "r".repeat(MAX_FIELD_CHARS), parked_by: "a".repeat(MAX_FIELD_CHARS) });
    expect(resume(entry.item_id).item.state).toBe("waiting");
  });

  it.each(["park", "resume"] as const)("rolls back %s when rendering the payload fails", operation => {
    const entry = enqueue("A", queue, { retained: true }); if (operation === "resume") park(entry.item_id);
    db.prepare("UPDATE queue_items SET data_json='{' WHERE id=?").run(entry.item_id);
    unchanged(() => operation === "park" ? park(entry.item_id) : resume(entry.item_id), "INVALID_JSON");
    db.prepare("UPDATE queue_items SET data_json=? WHERE id=?").run('{"retained":true}', entry.item_id);
    expect((operation === "park" ? park(entry.item_id) : resume(entry.item_id)).changed).toBe(true);
  });

  it.each(["park", "resume"] as const)("rejects %s when queue revision is exhausted", operation => {
    const entry = enqueue("A"); if (operation === "resume") park(entry.item_id);
    db.prepare("UPDATE queues SET revision=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, queue);
    unchanged(() => operation === "park" ? park(entry.item_id) : resume(entry.item_id), "REVISION_EXHAUSTED");
  });
});
