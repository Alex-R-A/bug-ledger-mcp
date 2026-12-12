import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, addListItem, closeBug, createLedger, createList, editBug, getListItem, listWorkHistory, moveListItem } from "../src/ops.js";
import { moveTask } from "../src/extended-ops.js";
import { correctBug } from "../src/workflow.js";

let db: Db, work: string, project: string, ledgerId: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-resolution-move-metadata-")); project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n"); db = openDb(join(work, "ledger.db"));
  ledgerId = createLedger(db, { project_key: "metadata", repo_path: project, name: "fixture" }).ledger_id;
});
afterEach(() => { vi.useRealTimers(); db.close(); rmSync(work, { recursive: true, force: true }); });
function bug() {
  return addBug(db, { ledger_id: ledgerId, title: "metadata fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture", reproduction: { steps: ["Read."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Change.", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder" }).bug_id;
}
function snapshot() {
  return ["bugs", "bug_locations", "bug_events", "edit_log"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
function stored() { return db.prepare("SELECT resolution,commit_hash,resolution_reason,resolver_actor,resolved_at FROM bugs WHERE ledger_id=? AND seq=1").get(ledgerId); }
function close(bug_id: string) { return { ledger_id: ledgerId, bug_id, actor_id: "resolver", resolution: "already_fixed" }; }
function patch(bug_id: string, resolution: string) { return { ledger_id: ledgerId, bug_id, resolution, actor_id: "editor", force: true, reason: "Administrative correction." }; }

describe("direct close rejects incompatible provided metadata", () => {
  it.each([false, true])("rejects forbidden metadata even with force=%s and leaves every row unchanged", force => {
    const id = bug(); const before = snapshot();
    for (const invalid of [
      { resolution: "wont_fix", resolution_reason: "Recorded decision.", commit_hash: "not-a-fix", field: "commit_hash" },
      { resolution: "fixed", resolution_reason: "not-accepted", field: "resolution_reason" },
    ]) {
      const { field, ...metadata } = invalid;
      expect(() => closeBug(db, { ...close(id), ...metadata, force, ...(force ? { reason: "Override." } : {}) }))
        .toThrowError(expect.objectContaining({ code: "INVALID_RESOLUTION_METADATA", field }));
      expect(snapshot()).toEqual(before);
    }
  });

  it("allows explicit null metadata and preserves no-op attribution and allowed clearing", () => {
    const id = bug();
    closeBug(db, { ...close(id), commit_hash: "known-fix", resolution_reason: "Already repaired." });
    const original = stored() as Record<string, unknown>;
    closeBug(db, { ...close(id), actor_id: "metadata-editor", commit_hash: null, resolution_reason: null, force: true, reason: "Remove incorrect metadata." });
    expect(stored()).toEqual({ ...original, commit_hash: null, resolution_reason: null });
    const before = snapshot(); expect(closeBug(db, { ...close(id), commit_hash: null, resolution_reason: null })).toMatchObject({ note: "no fields changed" }); expect(snapshot()).toEqual(before);
    expect(closeBug(db, { ...close(id), resolution: "fixed", resolution_reason: null, force: true, reason: "Actually repaired here." })).toMatchObject({ resolution: "fixed" });
    expect(closeBug(db, { ...close(id), resolution: "wont_fix", resolution_reason: "Intended behavior.", commit_hash: null, force: true, reason: "Product decision." })).toMatchObject({ resolution: "wont_fix", commit_hash: null });
  });
});

describe("direct edit clears target-incompatible stored metadata", () => {
  it("clears the wont_fix reason when the direct editor changes to already_fixed, matching public correction", () => {
    const direct = bug(), corrected = bug(), oldReason = "Intentional behavior. No repair planned.";
    for (const bug_id of [direct, corrected]) closeBug(db, { ...close(bug_id), resolution: "wont_fix", resolution_reason: oldReason });
    expect(editBug(db, patch(direct, "already_fixed"))).toMatchObject({ changed: ["resolution", "resolution_reason"] });
    expect(correctBug(db, { ledger_id: ledgerId, bug_id: corrected, expected_revision: 1, actor_id: "editor",
      override_reason: "Administrative correction.", changes: { resolution: "already_fixed" } })).toMatchObject({ changed: ["resolution", "resolution_reason"] });
    expect(db.prepare("SELECT seq,resolution,resolution_reason FROM bugs WHERE ledger_id=? ORDER BY seq").all(ledgerId)).toEqual([
      { seq: 1, resolution: "already_fixed", resolution_reason: null },
      { seq: 2, resolution: "already_fixed", resolution_reason: null },
    ]);
    expect(db.prepare("SELECT old_value,new_value FROM edit_log WHERE ledger_id=? AND bug_seq=1 AND field='resolution_reason' ORDER BY rowid DESC LIMIT 1").get(ledgerId))
      .toEqual({ old_value: oldReason, new_value: null });
  });

  it("clears an inherited reason on fixed, preserves resolver history, and retains a subsequent no-op", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-01-01T10:00:00Z");
    const id = bug(); closeBug(db, { ...close(id), commit_hash: "known-fix", resolution_reason: "Already repaired." });
    const editCount = (db.prepare("SELECT COUNT(*) AS n FROM edit_log").get() as { n: number }).n;
    vi.setSystemTime("2026-01-01T11:00:00Z");
    expect(editBug(db, patch(id, "fixed"))).toMatchObject({ changed: ["resolution", "resolution_reason"] });
    expect(stored()).toMatchObject({ resolution: "fixed", commit_hash: "known-fix", resolution_reason: null, resolver_actor: "editor" });
    expect(db.prepare("SELECT field,old_value,new_value,forced,reason FROM edit_log ORDER BY rowid").all().slice(editCount)).toEqual([
      { field: "resolution", old_value: "already_fixed", new_value: "fixed", forced: 1, reason: "Administrative correction." },
      { field: "resolution_reason", old_value: "Already repaired.", new_value: null, forced: 1, reason: "Administrative correction." },
      { field: "resolver_actor", old_value: "resolver", new_value: "editor", forced: 1, reason: "Administrative correction." },
      { field: "resolved_at", old_value: "2026-01-01T10:00:00.000Z", new_value: "2026-01-01T11:00:00.000Z", forced: 1, reason: "Administrative correction." },
    ]);
    const before = snapshot(); expect(editBug(db, patch(id, "fixed"))).toMatchObject({ changed: [], note: "no fields changed" }); expect(snapshot()).toEqual(before);
  });

  it("clears a hash on wont_fix while retaining the existing valid reason", () => {
    const id = bug(); closeBug(db, { ...close(id), commit_hash: "old-hash", resolution_reason: "Recorded product decision." });
    expect(editBug(db, patch(id, "wont_fix"))).toMatchObject({ changed: ["resolution", "commit_hash"] });
    expect(stored()).toMatchObject({ resolution: "wont_fix", commit_hash: null, resolution_reason: "Recorded product decision." });
    expect(db.prepare("SELECT field,old_value,new_value FROM edit_log WHERE field='commit_hash' ORDER BY rowid DESC LIMIT 1").get()).toEqual({ field: "commit_hash", old_value: "old-hash", new_value: null });
  });

  it("repairs prohibited same-disposition legacy metadata without replacing resolution attribution", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-01-01T10:00:00Z");
    const id = bug(); closeBug(db, { ...close(id), resolution: "fixed", commit_hash: "valid-hash" });
    db.prepare("UPDATE bugs SET resolution_reason='legacy-invalid' WHERE ledger_id=?").run(ledgerId);
    vi.setSystemTime("2026-01-02T11:00:00Z");
    expect(editBug(db, patch(id, "fixed"))).toMatchObject({ changed: ["resolution_reason"] });
    expect(stored()).toMatchObject({ resolution_reason: null, resolver_actor: "resolver", resolved_at: "2026-01-01T10:00:00.000Z" });
    db.prepare("UPDATE bugs SET resolution='wont_fix',resolution_reason='Valid decision.',commit_hash='legacy-invalid' WHERE ledger_id=?").run(ledgerId);
    expect(editBug(db, patch(id, "wont_fix"))).toMatchObject({ changed: ["commit_hash"] });
    expect(stored()).toMatchObject({ resolution: "wont_fix", commit_hash: null, resolution_reason: "Valid decision.", resolver_actor: "resolver", resolved_at: "2026-01-01T10:00:00.000Z" });
  });

  it("retains permitted already_fixed metadata and still rejects a missing wont_fix reason", () => {
    const id = bug(); closeBug(db, { ...close(id), commit_hash: "known-fix", resolution_reason: "Already repaired." });
    const before = snapshot(); expect(editBug(db, patch(id, "already_fixed"))).toMatchObject({ changed: [] }); expect(snapshot()).toEqual(before);
    closeBug(db, { ...close(id), resolution: "fixed", force: true, reason: "Repair disposition." }); const fixed = snapshot();
    expect(() => editBug(db, patch(id, "wont_fix"))).toThrow("wont_fix requires resolution_reason."); expect(snapshot()).toEqual(fixed);
  });

  it("rolls back the metadata cleanup and disposition together if the audit insertion fails", () => {
    const id = bug(); closeBug(db, { ...close(id), commit_hash: "known-fix", resolution_reason: "Already repaired." });
    db.exec("CREATE TRIGGER reject_cleanup BEFORE INSERT ON edit_log WHEN NEW.field='resolution_reason' BEGIN SELECT RAISE(ABORT,'injected cleanup audit failure'); END");
    const before = snapshot(); expect(() => editBug(db, patch(id, "fixed"))).toThrow("injected cleanup audit failure"); expect(snapshot()).toEqual(before);
  });
});

function list(name: string, ledger_id = ledgerId) { return createList(db, { ledger_id, name, actor_id: "fixture" }).list_id; }
function guards(item_id: string, target_list_id: string) {
  const current = getListItem(db, { item_id });
  const revision = (db.prepare("SELECT revision FROM lists WHERE id=?").get(target_list_id) as { revision: number }).revision;
  return { item_id, source_list_id: current.item.list_id as string, target_list_id, expected_source_revision: current.list_revision, expected_target_revision: revision, actor_id: "fixture" };
}
describe("move_item_across_ledgers event addressing", () => {
  it("uses destination-primary for same-ledger moves, matching move_list_item, and keeps both list filters", () => {
    const source = list("source"), target = list("target"), id = addListItem(db, { list_id: source, content: "task", actor_id: "fixture" }).item_id;
    const originalEvents = db.prepare("SELECT * FROM work_events ORDER BY id").all(); moveTask(db, guards(id, target));
    const event = listWorkHistory(db, { ledger_id: ledgerId, item_id: id }).events.at(-1)!;
    expect(event).toMatchObject({ event_type: "moved", list_id: target, related_list_id: source, old_value: { list_id: source }, new_value: { list_id: target } });
    for (const list_id of [source, target]) expect(listWorkHistory(db, { ledger_id: ledgerId, list_id }).events.map(value => value.event_id)).toContain(event.event_id);
    expect(db.prepare("SELECT * FROM work_events ORDER BY id LIMIT ?").all(originalEvents.length)).toEqual(originalEvents);
    moveListItem(db, guards(id, source)); expect(listWorkHistory(db, { ledger_id: ledgerId, item_id: id }).events.at(-1)).toMatchObject({ event_type: "moved", list_id: source, related_list_id: target });
    const before = db.prepare("SELECT * FROM work_events ORDER BY id").all(); expect(moveTask(db, guards(id, source))).toMatchObject({ moved: false }); expect(db.prepare("SELECT * FROM work_events ORDER BY id").all()).toEqual(before);
  });

  it("preserves cross-ledger moved_out/moved_in source and destination addresses", () => {
    const other = createLedger(db, { project_key: "metadata", repo_path: project, name: "target ledger" }).ledger_id;
    const source = list("source"), target = list("target", other), id = addListItem(db, { list_id: source, content: "task", actor_id: "fixture" }).item_id;
    moveTask(db, guards(id, target));
    expect(listWorkHistory(db, { ledger_id: ledgerId, item_id: id }).events.filter(event => event.event_type.startsWith("moved")))
      .toMatchObject([
        { ledger_id: ledgerId, event_type: "moved_out", list_id: source, related_list_id: target, old_value: { ledger_id: ledgerId, list_id: source }, new_value: { ledger_id: other, list_id: target } },
        { ledger_id: other, event_type: "moved_in", list_id: target, related_list_id: source, old_value: { ledger_id: ledgerId, list_id: source }, new_value: { ledger_id: other, list_id: target } },
      ]);
  });
});
