import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { APPLICATION_ID, canonicalDbPath, openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import { addBug, addScanTargets, markFilesScanned, appendBugNote, editBug, createList, addListItem, addAttachment } from "../src/ops.js";
import { appendQueueItemNote } from "../src/queues.js";
import { createLedgerIntent } from "../src/workflow.js";
import { addRelatedLink, appendLedgerNote } from "../src/extended-ops.js";
import { addBugReference } from "../src/bug-references.js";
import { appendProjectNote, createProject, findProjects, linkChildProject } from "../src/projects.js";
import { reportMcpFeedback, triageMcpFeedback } from "../src/product-feedback.js";

let db: Db;
let work: string;
let project: string;
let dbPath: string;

const DATA_TABLES = ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "scan_targets", "lists", "list_items", "work_events", "attachments", "bug_events", "ledger_notes", "record_links", "bug_references", "bug_move_aliases", "queues", "queue_items", "queue_claims", "operation_receipts", "projects", "project_ledgers", "project_links", "project_notes", "mcp_feedback", "mcp_feedback_history"] as const;
const POPULATED_TABLE_COUNTS = {
  ledgers: 1,
  bugs: 2,
  bug_locations: 2,
  bug_notes: 1,
  edit_log: 2,
  scan_targets: 1,
  lists: 1,
  list_items: 1,
  work_events: 2,
  attachments: 1,
  bug_events: 2,
  ledger_notes: 1,
  record_links: 1,
  bug_references: 1,
  bug_move_aliases: 1,
  queues: 1,
  queue_items: 1,
  queue_claims: 1,
  operation_receipts: 1,
  projects: 2,
  project_ledgers: 1,
  project_links: 1,
  project_notes: 1,
  mcp_feedback: 1,
  mcp_feedback_history: 1,
} as const;

function runEmpty(...args: string[]) {
  return spawnSync(process.execPath, ["scripts/empty-db.mjs", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
}

function tableCounts(connection: Db): Record<string, number> {
  return Object.fromEntries(DATA_TABLES.map((table) => [
    table,
    (connection.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
  ]));
}

function populateEveryTable(): void {
  const ledgerId = createLedgerIntent(db, {
    project_key: "test_project",
    repo_path: project, name: "old run",
  }).ledger_id as string;
  const addFixtureBug = (title: string) => addBug(db, {
    ledger_id: ledgerId,
    title,
    location: { path: "app.ts", start_line: 1 },
    code_path: "c",
    invariant: "inv",
    failure: "f",
    evidence: "e",
    reproduction: { steps: ["s"], observed: "o", expected: "x" },
    smallest_safe_fix: "fix",
    severity: "low",
    confidence: "high",
    categories: ["logic_bug"],
    actor_id: "f",
  }).bug_id as string;
  const bugId = addFixtureBug("old bug");
  const referencedBugId = addFixtureBug("related bug");
  editBug(db, {
    ledger_id: ledgerId,
    bug_id: bugId,
    actor_id: "v",
    verdict: "confirmed",
    verdict_rationale: "r",
    counter_evidence: "c",
  });
  appendBugNote(db, {
    ledger_id: ledgerId, bug_id: bugId, actor_id: "v", text: "note",
  });
  addAttachment(db, { ledger_id: ledgerId, bug_id: bugId, name: "evidence.txt", content: "retained evidence", actor_id: "v" });
  addScanTargets(db, {
    ledger_id: ledgerId, paths: ["app.ts"], actor_id: "scanner",
  });
  const listId=createList(db,{ledger_id:ledgerId,name:"work",actor_id:"planner"}).list_id as string;
  const item = addListItem(db,{list_id:listId,content:"task",actor_id:"planner"});
  appendLedgerNote(db, { ledger_id: ledgerId, actor_id: "planner", text: "Retained context", request_id: "context-note" });
  const parentProject = findProjects(db, { project_key: "test_project" }).projects[0];
  const childProject = createProject(db, { project_key: "child_project", name: "Child", actor_id: "planner" });
  linkChildProject(db, { parent_id: parentProject.project_id, child_id: childProject.project_id,
    expected_revision: parentProject.revision, actor_id: "planner" });
  appendProjectNote(db, { project_id: parentProject.project_id, text: "Project context", actor_id: "planner" });
  const feedback = reportMcpFeedback(db, { request_id: "feature", actor_id: "planner", model: "test-model",
    kind: "feature", title: "Product request", description: "Retained request" }, () => ({ version: "test", schema: SCHEMA_VERSION }));
  triageMcpFeedback(db, { feedback_id: feedback.feedback_id, expected_revision: feedback.revision,
    actor_id: "maintainer", model: "test-model", status: "accepted", reason: "Retained triage" });
  addRelatedLink(db, { left: { kind: "bug", ledger_id: ledgerId, record_id: bugId },
    right: { kind: "item", ledger_id: ledgerId, record_id: item.item_id }, actor_id: "planner" });
  addBugReference(db, { source: { ledger_id: ledgerId, bug_id: bugId },
    target: { ledger_id: ledgerId, bug_id: referencedBugId }, actor_id: "planner" });
  db.prepare(`INSERT INTO bug_move_aliases (source_ledger_id,alias_id,source_seq,bug_uid,created_at,actor_id)
    SELECT ledger_id,'B-003',3,uid,created_at,'planner' FROM bugs WHERE ledger_id=? AND seq=1`).run(ledgerId);
  db.transaction(() => {
    const at = "2026-01-01T00:00:00.000Z";
    db.prepare("INSERT INTO queues (id,ledger_id,name,mode,created_by,created_at) VALUES ('Q-kept',?,'queue','fifo','planner',?)")
      .run(ledgerId, at);
    db.prepare(`INSERT INTO queue_items
      (id,queue_id,seq,content,enqueued_by,created_at,enqueue_request_id,enqueue_payload)
      VALUES ('QI-kept','Q-kept',1,'queued work','planner',?,'enqueue-1','{}')`).run(at);
    db.prepare(`INSERT INTO queue_claims
      (id,queue_id,request_id,actor_id,item_id,state,reserved_at)
      VALUES ('QC-kept','Q-kept','take-1','worker','QI-kept','reserved',?)`).run(at);
    db.exec("UPDATE queue_items SET state='reserved',active_claim_id='QC-kept' WHERE id='QI-kept'");
  }).immediate();
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-admin-"));
  project = join(work, "project");
  dbPath = join(work, "ledger.db");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "line 1\n");
  db = openDb(dbPath);
});

afterEach(() => {
  if (db.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("db:empty task", () => {
  it.each(["ledger_record_notes", "ledger_project_note_receipts", "ledger_scan_fingerprints"])(
    "refuses before deleting any owners when %s has data", table => {
      populateEveryTable();
      const note = { request_id: "note", actor_id: "reviewer", text: "Keep this evidence" };
      if (table === "ledger_record_notes") appendQueueItemNote(db, { ...note, queue_id: "Q-kept", item_id: "QI-kept" });
      if (table === "ledger_project_note_receipts") {
        const { project_id } = findProjects(db, { project_key: "test_project" }).projects[0];
        appendProjectNote(db, { ...note, project_id });
      }
      if (table === "ledger_scan_fingerprints") {
        const ledger_id = db.prepare("SELECT id FROM ledgers").pluck().get() as string;
        markFilesScanned(db, { ledger_id, paths: ["app.ts"], actor_id: "scanner", capture_hashes: true });
      }
      const rows = () => db.prepare(`SELECT * FROM ${table}`).all();
      const before = tableCounts(db), retained = rows();
      expect(retained).toHaveLength(1);
      const result = runEmpty("--confirm-empty", dbPath);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Reset refused because " + table);
      expect(tableCounts(db)).toEqual(before);
      expect(rows()).toEqual(retained);
    },
  );

  it("requires an explicit confirmation and absolute existing path without deleting data", () => {
    populateEveryTable();
    const before = tableCounts(db);
    expect(before).toEqual(POPULATED_TABLE_COUNTS);

    const help = runEmpty("--build", "--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--confirm-empty");
    expect(help.stdout).not.toContain("stamped dist");
    expect(help.stderr).toBe("");
    for (const args of [
      [],
      [dbPath],
      ["--confirm-empty", "relative.db"],
      ["--confirm-empty", join(work, "missing.db")],
    ]) {
      const result = runEmpty(...args);
      expect(result.status, result.stderr).not.toBe(0);
    }
    expect(tableCounts(db)).toEqual(before);
  });

  it.each([
    ["empty", (path: string) => writeFileSync(path, "")],
    ["foreign", (path: string) => {
      const candidate = new Database(path);
      candidate.exec("CREATE TABLE foreign_data (value TEXT)");
      candidate.close();
    }],
    ["legacy", (path: string) => {
      const candidate = new Database(path);
      candidate.exec("CREATE TABLE sentinel (value TEXT)");
      candidate.pragma("user_version = 9");
      candidate.close();
    }],
    ["wrong-id", (path: string) => {
      const candidate = openDb(path);
      candidate.pragma(`application_id = ${APPLICATION_ID + 1}`);
      candidate.close();
    }],
  ])("rejects an %s database without changing its bytes or permissions", (_name, create) => {
    const path = join(work, `${_name}.db`);
    create(path);
    chmodSync(path, 0o640);
    const beforeBytes = readFileSync(path);
    const beforeMode = statSync(path).mode & 0o777;

    const result = runEmpty("--confirm-empty", path);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(/^db:empty: /);
    expect(result.stderr).not.toMatch(/\n\s+at /);
    expect(readFileSync(path)).toEqual(beforeBytes);
    expect(statSync(path).mode & 0o777).toBe(beforeMode);
  });

  it("removes every Ledger data table while preserving a usable initialized schema", () => {
    populateEveryTable();
    expect(tableCounts(db)).toEqual(POPULATED_TABLE_COUNTS);
    db.close();

    const result = runEmpty("--confirm-empty", dbPath);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      database: canonicalDbPath(dbPath),
      deleted_ledgers: 1,
      deleted_bugs: 2,
      status: "empty",
      checkpoint: "complete",
    });

    db = openDb(dbPath);
    expect(tableCounts(db)).toEqual(Object.fromEntries(DATA_TABLES.map((table) => [table, 0])));
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);

    const fresh = createLedgerIntent(db, {
      project_key: "test_project",
      repo_path: project, name: "fresh run",
    });
    expect(fresh.ledger_id).toMatch(/^L-/);
  });

  it("reports committed deletions when a reader keeps the WAL checkpoint busy", () => {
    populateEveryTable();
    db.exec("BEGIN");
    expect(tableCounts(db)).toEqual(POPULATED_TABLE_COUNTS);
    const result = runEmpty("--confirm-empty", dbPath);
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      database: canonicalDbPath(dbPath), deleted_ledgers: 1, deleted_bugs: 2, status: "empty", checkpoint: "pending",
      checkpoint_error: expect.stringContaining("busy"), checkpoint_recovery: expect.stringContaining("do not repeat the reset"),
    });
    expect(tableCounts(db)).toEqual(POPULATED_TABLE_COUNTS);
    db.exec("COMMIT");
    expect(tableCounts(db)).toEqual(Object.fromEntries(DATA_TABLES.map(table => [table, 0])));
  }, 15000);

  it("rolls back every deletion when a trigger keeps a row in a targeted table", () => {
    populateEveryTable();
    db.exec("CREATE TRIGGER protect_ledger BEFORE DELETE ON ledgers BEGIN SELECT RAISE(IGNORE); END");
    const before = tableCounts(db);
    const result = runEmpty("--confirm-empty", dbPath);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Ledger reset left rows in ledgers");
    expect(result.stdout).toBe("");
    expect(tableCounts(db)).toEqual(before);
  });
});
