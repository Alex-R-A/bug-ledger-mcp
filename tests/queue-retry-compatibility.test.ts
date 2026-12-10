import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { closeLedger, createLedger } from "../src/ops.js";
import { createQueue, enqueueQueueItem, finishQueueItem, releaseQueueItem, takeQueueItem } from "../src/queues.js";

let work: string, db: Db, ledgerId: string, queueId: string;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-queue-retry-")));
  db = openDb(join(work, "ledger.db"));
  ledgerId = createLedger(db, { project_key: "queue-retry", repo_path: work, name: "fixture" }).ledger_id;
  queueId = createQueue(db, { ledger_id: ledgerId, name: "Jobs", mode: "fifo", actor_id: "manager" }).queue.queue_id;
});

afterEach(() => {
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function snapshot() {
  return ["ledgers", "queues", "queue_items", "queue_claims"].map(table =>
    db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
}
function totalChanges() {
  return (db.prepare("SELECT total_changes() AS n").safeIntegers().get() as { n: bigint }).n;
}
function unchanged<T>(operation: () => T): T {
  const rows = snapshot(), count = totalChanges();
  const result = operation();
  expect(snapshot()).toEqual(rows);
  expect(totalChanges()).toBe(count);
  return result;
}
function rejected(operation: () => unknown, code: string) {
  unchanged(() => expect(operation).toThrowError(expect.objectContaining({ code })));
}
function take(request_id: string, actor_id = "worker") {
  return takeQueueItem(db, { queue_id: queueId, request_id, actor_id });
}
function reservation(claim: ReturnType<typeof take>) {
  expect(claim.claim.state).toBe("reserved");
  if (!claim.item) throw new Error("Expected a reserved queue item");
  return { queue_id: queueId, item_id: claim.item.item_id, actor_id: claim.claim.actor_id,
    reservation_token: claim.claim.reservation_token };
}
const originalData = () => ({ z: 1, a: { y: [{ b: 2, a: 1 }], x: 0 } });
const reorderedData = () => ({ a: { x: 0, y: [{ a: 1, b: 2 }] }, z: 1 });

describe("queue request compatibility", () => {
  it.each([false, true])("replays reordered nested object keys without rewriting stored bytes, schema-17 receipt=%s", legacy => {
    const args = { queue_id: queueId, request_id: "legacy", actor_id: "manager", content: "Job", data: originalData() };
    const first = enqueueQueueItem(db, args);
    // Captured from clean compiled build 8702858, which hashed these original
    // JSON bytes. Queue and request IDs were not part of that fingerprint.
    if (legacy) db.prepare("UPDATE queue_items SET enqueue_payload=? WHERE id=?")
      .run("b58388de5114cde10a75c82a5accbedc95fce5e71715edb07e7930f8189276d2", first.item.item_id);
    const original = db.prepare("SELECT data_json,enqueue_payload FROM queue_items WHERE id=?").get(first.item.item_id);
    const replay = unchanged(() => enqueueQueueItem(db, { ...args, data: reorderedData() }));
    expect(replay).toMatchObject({ created: false, item: { item_id: first.item.item_id, data: originalData() } });
    expect(db.prepare("SELECT data_json,enqueue_payload FROM queue_items WHERE id=?").get(first.item.item_id)).toEqual(original);
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
    const conflicts: Parameters<typeof enqueueQueueItem>[1][] = [
      { ...args, data: { ...originalData(), z: 2 } },
      { ...args, actor_id: "other" },
      { ...args, content: "Different work" },
      { ...args, reference: { kind: "item", ledger_id: ledgerId, record_id: "I-not-the-original-target" } },
    ];
    for (const conflict of conflicts) rejected(() => enqueueQueueItem(db, conflict), "REQUEST_ID_CONFLICT");
  });

  it("preserves array order and literal own object keys when comparing JSON data", () => {
    const args = { queue_id: queueId, request_id: "array", actor_id: "manager", content: "Job",
      data: JSON.parse('{"__proto__":{"marker":1},"steps":[{"z":0,"a":1},2]}') };
    const first = enqueueQueueItem(db, args);
    const replay = unchanged(() => enqueueQueueItem(db, { ...args,
      data: JSON.parse('{"steps":[{"a":1,"z":0},2],"__proto__":{"marker":1}}') }));
    expect(replay).toMatchObject({ created: false, item: { item_id: first.item.item_id } });
    expect(Object.hasOwn(replay.item.data as object, "__proto__")).toBe(true);
    expect("marker" in {}).toBe(false);
    rejected(() => enqueueQueueItem(db, { ...args,
      data: JSON.parse('{"steps":[2,{"a":1,"z":0}],"__proto__":{"marker":1}}') }), "REQUEST_ID_CONFLICT");
    rejected(() => enqueueQueueItem(db, { ...args,
      data: JSON.parse('{"steps":[{"a":1,"z":0},2],"__proto__":{"marker":2}}') }), "REQUEST_ID_CONFLICT");
  });

  it("distinguishes omitted data from an explicit null value", () => {
    const args = { queue_id: queueId, request_id: "data", actor_id: "manager", content: "Job" };
    enqueueQueueItem(db, args);
    rejected(() => enqueueQueueItem(db, { ...args, data: null }), "REQUEST_ID_CONFLICT");
  });
});

describe("queue receipt recovery on closed ledgers", () => {
  it("replays enqueue, take and finish outcomes without changing any archived rows", () => {
    const args = { queue_id: queueId, request_id: "enqueue", actor_id: "manager", content: "Job", data: { b: 2, a: 1 } };
    const entry = enqueueQueueItem(db, args);
    const claim = take("take"), held = reservation(claim);
    finishQueueItem(db, held);
    closeLedger(db, { ledger_id: ledgerId });
    unchanged(() => {
      expect(enqueueQueueItem(db, { ...args, data: { a: 1, b: 2 } })).toMatchObject({ created: false, item: { item_id: entry.item.item_id } });
      expect(take("take")).toMatchObject({ replayed: true, claim: { state: "done", reservation_token: claim.claim.reservation_token } });
      expect(finishQueueItem(db, held)).toMatchObject({ changed: false, claim: { state: "done" }, item: { state: "done" } });
    });
    rejected(() => enqueueQueueItem(db, { ...args, request_id: "new enqueue" }), "LEDGER_CLOSED");
    rejected(() => take("new take"), "LEDGER_CLOSED");
    rejected(() => enqueueQueueItem(db, { ...args, actor_id: "another manager" }), "REQUEST_ID_CONFLICT");
    rejected(() => take("take", "other worker"), "REQUEST_ID_CONFLICT");
    rejected(() => finishQueueItem(db, { ...held, actor_id: "other worker" }), "CLAIM_OWNER_MISMATCH");
  });

  it("recovers an empty take receipt after closure without creating another receipt", () => {
    const empty = take("empty");
    closeLedger(db, { ledger_id: ledgerId });
    expect(unchanged(() => take("empty"))).toEqual({ ...empty, replayed: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_claims").get()).toEqual({ n: 1 });
    rejected(() => take("different attempt"), "LEDGER_CLOSED");
    rejected(() => take("empty", "other worker"), "REQUEST_ID_CONFLICT");
  });

  it("replays an old release without touching the later completed reservation or attribution", () => {
    enqueueQueueItem(db, { queue_id: queueId, request_id: "enqueue", actor_id: "manager", content: "Job" });
    const first = take("first"), held = reservation(first);
    const release = { ...held, actor_id: "recovery manager" };
    const released = releaseQueueItem(db, release);
    const second = take("second", "replacement");
    finishQueueItem(db, reservation(second));
    closeLedger(db, { ledger_id: ledgerId });
    unchanged(() => {
      expect(releaseQueueItem(db, { ...release, actor_id: "different recovery manager" })).toMatchObject({ changed: false,
        claim: { state: "released", finished_by: "recovery manager", finished_at: released.claim.finished_at }, item: { state: "done" } });
      expect(take("first")).toMatchObject({ replayed: true, claim: { state: "released" }, item: { state: "done" } });
      expect(finishQueueItem(db, reservation(second))).toMatchObject({ changed: false, claim: { state: "done" } });
    });
    rejected(() => finishQueueItem(db, held), "LEDGER_CLOSED");
  });

  it("does not turn a recorded reservation into permission for new mutations on a sealed owner", () => {
    enqueueQueueItem(db, { queue_id: queueId, request_id: "enqueue", actor_id: "manager", content: "Job" });
    const claim = take("take"), held = reservation(claim);
    // Simulate an externally sealed owner; normal close_ledger correctly
    // refuses while this reservation remains unfinished.
    db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(ledgerId);
    expect(unchanged(() => take("take"))).toMatchObject({ replayed: true, claim: { state: "reserved" } });
    rejected(() => finishQueueItem(db, held), "LEDGER_CLOSED");
    rejected(() => releaseQueueItem(db, { ...held, actor_id: "recovery" }), "LEDGER_CLOSED");
    rejected(() => take("new"), "LEDGER_CLOSED");
  });
});
