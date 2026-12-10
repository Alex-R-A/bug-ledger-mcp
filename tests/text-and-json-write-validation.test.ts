import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import {
  addAttachment, addBug, addListItem, addScanTargets, appendBugNote, assignListItems, assignLists,
  closeBug, createLedger, createList, editBug, getBug, getListItem, markFilesScanned, moveListItem,
  removeList, removeListItem, reopenListItems, setBugWorkFields, setListItemsDone,
} from "../src/ops.js";
import { addRelatedLink, appendLedgerNote, moveBug, moveTask, removeRelatedLink, setItemTags } from "../src/extended-ops.js";
import { correctBug } from "../src/workflow.js";

let db: Db, work: string, project: string, ledger: string, list: string, item: string, bug: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-write-validation-")); project = join(work, "project");
  mkdirSync(project); writeFileSync(join(project, "app.ts"), "fixture\n");
  db = openDb(join(work, "synthetic.db"));
  ledger = createLedger(db, { project_key: "fixture", repo_path: project, name: "audit" }).ledger_id;
  list = createList(db, { ledger_id: ledger, name: "tasks", actor_id: "fixture" }).list_id;
  item = addListItem(db, { list_id: list, content: "task", actor_id: "fixture" }).item_id;
  bug = addBug(db, report()).bug_id;
  addScanTargets(db, { ledger_id: ledger, paths: ["app.ts"], actor_id: "fixture" });
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });
function report() {
  return { ledger_id: ledger, title: "finding", location: { path: "app.ts", start_line: 1 },
    code_path: "read fixture", invariant: "zero", failure: "one", evidence: "fixture evidence", smallest_safe_fix: "zero",
    reproduction: { steps: ["read"], observed: "one", expected: "zero" }, severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: "finder", model: "fixture/model" };
}
function state() {
  return (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()]);
}

describe("raw TEXT write preservation", () => {
  it.each(["\uD800", "\uDC00", "prefix\uD800suffix"])("rejects malformed text %j across direct writers without changing any rows", value => {
    const writes: [string, () => unknown][] = [];
    for (const field of ["project_key", "repo_path", "name", "model"] as const) writes.push([`createLedger.${field}`, () => createLedger(db, { project_key: "new", repo_path: project, name: "new", [field]: value })]);
    for (const field of ["title", "code_path", "invariant", "failure", "evidence", "smallest_safe_fix", "actor_id", "model", "false_positive_risk", "possible_duplicate_note", "verdict_rationale", "counter_evidence", "reason"] as const) {
      writes.push([`addBug.${field}`, () => addBug(db, { ...report(), verdict: "confirmed", verdict_rationale: "read", counter_evidence: "none", [field]: value })]);
    }
    for (const field of ["actor_id", "title", "evidence", "false_positive_risk", "possible_duplicate_note", "verdict_rationale", "counter_evidence", "reason"] as const) {
      writes.push([`editBug.${field}`, () => editBug(db, { ledger_id: ledger, bug_id: bug, actor_id: "editor", verdict: "confirmed", verdict_rationale: "read", counter_evidence: "none", [field]: value })]);
    }
    for (const field of ["actor_id", "commit_hash", "resolution_reason", "reason"] as const) writes.push([`closeBug.${field}`, () => closeBug(db, { ledger_id: ledger, bug_id: bug, actor_id: "resolver", resolution: "already_fixed", [field]: value })]);
    for (const field of ["actor_id", "text", "reason"] as const) writes.push([`appendBugNote.${field}`, () => appendBugNote(db, { ledger_id: ledger, bug_id: bug, actor_id: "writer", text: "note", [field]: value })]);
    for (const field of ["name", "actor_id", "assigned_to"] as const) writes.push([`createList.${field}`, () => createList(db, { ledger_id: ledger, name: "new", actor_id: "writer", [field]: value })]);
    for (const field of ["content", "actor_id", "assigned_to"] as const) writes.push([`addListItem.${field}`, () => addListItem(db, { list_id: list, content: "new", actor_id: "writer", [field]: value })]);
    for (const field of ["assigned_to", "actor_id"] as const) {
      writes.push([`assignListItems.${field}`, () => assignListItems(db, { item_ids: [item], assigned_to: "worker", actor_id: "writer", [field]: value })]);
      writes.push([`assignLists.${field}`, () => assignLists(db, { list_ids: [list], assigned_to: "worker", actor_id: "writer", [field]: value })]);
      writes.push([`markFilesScanned.${field}`, () => markFilesScanned(db, { ledger_id: ledger, paths: ["app.ts"], actor_id: "writer", [field]: value })]);
    }
    for (const field of ["actor_id", "assigned_to", "work_state", "blocking_reason"] as const) writes.push([`setBugWorkFields.${field}`, () => setBugWorkFields(db, { ledger_id: ledger, bug_id: bug, actor_id: "writer", assigned_to: "worker", [field]: value })]);
    for (const field of ["name", "actor_id"] as const) writes.push([`addAttachment.${field}`, () => addAttachment(db, { ledger_id: ledger, name: "proof", content: "evidence", actor_id: "writer", [field]: value })]);
    for (const field of ["actor_id", "override_reason"] as const) writes.push([`correctBug.${field}`, () => correctBug(db, { ledger_id: ledger, bug_id: bug, expected_revision: 1, actor_id: "admin", override_reason: "correction", changes: { code_path: "changed" }, [field]: value })]);
    for (const field of ["code_path", "invariant", "failure", "smallest_safe_fix", "commit_hash", "resolution_reason"] as const) writes.push([`correctBug.changes.${field}`, () => correctBug(db, { ledger_id: ledger, bug_id: bug, expected_revision: 1, actor_id: "admin", override_reason: "correction", changes: { resolution: "already_fixed", [field]: value } })]);
    for (const field of ["actor_id", "text"] as const) writes.push([`appendLedgerNote.${field}`, () => appendLedgerNote(db, { ledger_id: ledger, actor_id: "writer", text: "note", [field]: value })]);
    writes.push(
      ["addBug.location.path", () => addBug(db, { ...report(), location: { path: value, start_line: 1 } })],
      ["addBug.location.excerpt", () => addBug(db, { ...report(), location: { path: "app.ts", start_line: 1, end_line: 1, excerpt: value, truncated: false, content_hash: "fixture" } })],
      ["addBug.additional_locations.excerpt", () => addBug(db, { ...report(), additional_locations: [{ path: "app.ts", start_line: 1, end_line: 1, excerpt: value, truncated: false, content_hash: "fixture" }] })],
      ["addScanTargets.actor_id", () => addScanTargets(db, { ledger_id: ledger, paths: ["app.ts"], actor_id: value })],
      ["removeListItem.actor_id", () => removeListItem(db, { item_id: item, actor_id: value })],
      ["removeList.actor_id", () => removeList(db, { list_id: list, actor_id: value })],
      ["setListItemsDone.actor_id", () => setListItemsDone(db, { item_ids: [item], actor_id: value })],
      ["reopenListItems.actor_id", () => reopenListItems(db, { item_ids: [item], actor_id: value })],
      ["moveListItem.actor_id", () => moveListItem(db, { item_id: item, source_list_id: list, target_list_id: list, expected_source_revision: 2, expected_target_revision: 2, actor_id: value })],
      ["moveTask.actor_id", () => moveTask(db, { item_id: item, source_list_id: list, target_list_id: list, expected_source_revision: 2, expected_target_revision: 2, actor_id: value })],
      ["moveBug.actor_id", () => moveBug(db, { ledger_id: ledger, bug_id: bug, target_ledger_id: ledger, expected_revision: 1, actor_id: value })],
      ["setItemTags.actor_id", () => setItemTags(db, { item_id: item, list_id: list, expected_list_revision: 2, tags: [], actor_id: value })],
      ["addRelatedLink.actor_id", () => addRelatedLink(db, { left: { kind: "bug", ledger_id: ledger, record_id: bug }, right: { kind: "item", ledger_id: ledger, record_id: item }, actor_id: value })],
      ["removeRelatedLink.actor_id", () => removeRelatedLink(db, { link_id: "R-missing", actor_id: value })],
    );
    const before = state();
    for (const [name, write] of writes) {
      expect(write, name).toThrowError(expect.objectContaining({ code: "INVALID_TEXT" }));
      expect(state(), name).toEqual(before);
    }
  });

  it("preserves valid surrogate pairs and isolated surrogates inside opaque JSON", () => {
    const paired = "text \uD801\uDC00", data = { high: "\uD800", low: "\uDC00", paired };
    const created = createList(db, { ledger_id: ledger, name: paired, actor_id: paired, data });
    const added = addListItem(db, { list_id: created.list_id, content: paired, actor_id: paired, assigned_to: paired, data });
    setListItemsDone(db, { item_ids: [added.item_id], actor_id: paired, resolution: data });
    expect(getListItem(db, { item_id: added.item_id }).item).toMatchObject({ content: paired, created_by: paired, assigned_to: paired, data, resolution: data });
    const reported = addBug(db, { ...report(), actor_id: paired, model: paired, evidence: paired });
    expect(getBug(db, { ledger_id: ledger, bug_id: reported.bug_id, check_files: false })).toMatchObject({ evidence: paired, reporter: { actor_id: paired, model: paired } });
  });
});

describe("structured JSON finite numbers", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("rejects nested nonfinite number %s before any write", measurement => {
    const invalid = { measurements: [1, { measurement }] }, before = state();
    for (const write of [
      () => createList(db, { ledger_id: ledger, name: "invalid", actor_id: "writer", data: invalid }),
      () => addListItem(db, { list_id: list, content: "invalid", actor_id: "writer", data: invalid }),
      () => addListItem(db, { list_id: list, kind: "list", content: "invalid", actor_id: "writer", child_list_data: invalid }),
      () => setListItemsDone(db, { item_ids: [item], actor_id: "writer", resolution: invalid }),
    ]) {
      expect(write).toThrowError(expect.objectContaining({ code: "INVALID_JSON_NUMBER" }));
      expect(state()).toEqual(before);
    }
  });

  it("retains safe integer boundaries, finite fractions and explicit JSON nulls", () => {
    const data = { maximum: Number.MAX_SAFE_INTEGER, minimum: Number.MIN_VALUE, negative: -Number.MAX_SAFE_INTEGER, fraction: 1.5, empty: null };
    const added = addListItem(db, { list_id: list, content: "finite", actor_id: "writer", data });
    setListItemsDone(db, { item_ids: [added.item_id], actor_id: "writer", resolution: data });
    expect(getListItem(db, { item_id: added.item_id }).item).toMatchObject({ data, resolution: data });
  });

  it.each([Number.MAX_VALUE, -Number.MAX_VALUE])("rejects unsafe integer-valued number %s without writing", measurement => {
    const before = state();
    expect(() => addListItem(db, { list_id: list, content: "unsafe", actor_id: "writer", data: { measurement } }))
      .toThrowError(expect.objectContaining({ code: "UNSAFE_JSON_INTEGER", field: "data" }));
    expect(state()).toEqual(before);
  });
});
