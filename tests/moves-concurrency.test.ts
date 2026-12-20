import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { openDb, type Db } from "../src/db.js";
import {
  addAttachment, addBug, addListItem, appendBugNote, assignLists,
  createLedger, createList, getListItem, listWorkHistory, setListItemsDone,
} from "../src/ops.js";

let db: Db;
let work: string;
let database: string;
let project: string;
let a: string;
let b: string;
let c: string;
const children = new Set<ChildProcessWithoutNullStreams>();
const dbModule = pathToFileURL(join(process.cwd(), "dist", "db.js")).href;
const movesModule = pathToFileURL(join(process.cwd(), "dist", "extended-ops.js")).href;

interface Outcome {
  ok: boolean;
  result?: { ledger_id: string; list_id?: string; bug_id?: string; revision?: number };
  error?: { code?: string; message: string };
}
interface Writer {
  ready: Promise<void>;
  outcome: Promise<Outcome>;
  go: () => void;
}

function writer(method: "moveBug" | "moveTask", args: Record<string, unknown>): Writer {
  const code = `
    const { openDb } = await import(${JSON.stringify(dbModule)});
    const methods = await import(${JSON.stringify(movesModule)});
    const db = openDb(process.env.LEDGER_DB);
    process.stdout.write("READY\\n");
    await new Promise(resolve => process.stdin.once("data", resolve));
    let outcome;
    try { outcome = { ok: true, result: methods[${JSON.stringify(method)}](db, ${JSON.stringify(args)}) }; }
    catch (error) { outcome = { ok: false, error: { code: error.code, message: error.message } }; }
    finally { db.close(); }
    process.stdout.write("RESULT " + JSON.stringify(outcome) + "\\n");
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, HOME: join(work, "child-home"), LEDGER_DB: database },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(proc);
  let output = "", diagnostic = "", becameReady = false;
  let readyResolve = () => {};
  let readyReject: (error: Error) => void = () => {};
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    readyResolve = resolveReady; readyReject = rejectReady;
  });
  const timer = setTimeout(() => {
    readyReject(new Error("Move writer did not complete before the fixture timeout."));
    proc.kill("SIGKILL");
  }, 10000);
  proc.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (!becameReady && output.split("\n").includes("READY")) {
      becameReady = true; readyResolve();
    }
  });
  proc.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
  const outcome = new Promise<Outcome>((resolveOutcome, rejectOutcome) => {
    proc.once("error", (error) => { readyReject(error); rejectOutcome(error); });
    proc.once("close", (code) => {
      clearTimeout(timer); children.delete(proc);
      if (!becameReady) readyReject(new Error(`Move writer exited before READY: ${diagnostic}`));
      if (code !== 0) { rejectOutcome(new Error(`Move writer exited ${code}: ${diagnostic}`)); return; }
      const result = output.split("\n").find((line) => line.startsWith("RESULT "));
      if (!result) { rejectOutcome(new Error(`Move writer returned no result: ${output}`)); return; }
      try { resolveOutcome(JSON.parse(result.slice(7)) as Outcome); }
      catch (error) { rejectOutcome(error); }
    });
  });
  // Both failures remain observable by race(); these handlers prevent an early
  // child exit from becoming unhandled while the other child reaches READY.
  void ready.catch(() => {});
  void outcome.catch(() => {});
  return { ready, outcome, go: () => proc.stdin.end("GO\n") };
}

async function race(first: Writer, second: Writer): Promise<[Outcome, Outcome]> {
  await Promise.all([first.ready, second.ready]);
  first.go(); second.go();
  return Promise.all([first.outcome, second.outcome]);
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-move-processes-")));
  project = join(work, "project"); database = join(work, "fixture.db");
  mkdirSync(project); mkdirSync(join(work, "child-home"));
  writeFileSync(join(project, "app.ts"), "export function identity(value) {\n  return value + 1;\n}\n");
  db = openDb(database);
  const ledger = (name: string) => createLedger(db, { project_key: "process-fixture", repo_path: project, name }).ledger_id;
  a = ledger("A"); b = ledger("B"); c = ledger("C");
});

afterEach(async () => {
  await Promise.all([...children].map((proc) => new Promise<void>((resolveClosed) => {
    proc.once("close", () => resolveClosed()); proc.kill("SIGKILL");
  })));
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function bug(owner: string, title: string) {
  return addBug(db, { ledger_id: owner, title, location: { path: "app.ts", start_line: 2 },
    actor_id: "fixture", model: "test/model/1", code_path: "identity(4)", invariant: "return 4", failure: "returns 5",
    evidence: `evidence:${title}`, smallest_safe_fix: "return value", severity: "low", confidence: "high", categories: ["logic_bug"],
    reproduction: { steps: ["call identity(4)"], observed: "5", expected: "4" }, tags: ["pipeline"] });
}
function revision(listId: string): number {
  return (db.prepare("SELECT revision FROM lists WHERE id=?").get(listId) as { revision: number }).revision;
}
function count(table: string): number {
  return (db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
}

describe("cross-process move serialization", () => {
  it("allows only one stale-source bug move and preserves evidence and source numbering", async () => {
    const filed = bug(a, "same bug");
    appendBugNote(db, { ledger_id: a, bug_id: filed.bug_id, actor_id: "fixture", text: "retained note" });
    const attachment = addAttachment(db, { ledger_id: a, bug_id: filed.bug_id, actor_id: "fixture", name: "evidence", content: "retained attachment" });
    const original = db.prepare("SELECT rowid,uid FROM bugs WHERE ledger_id=? AND seq=1").get(a) as { rowid: number; uid: string };
    const location = db.prepare("SELECT rowid,idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash FROM bug_locations").get();
    const request = { ledger_id: a, bug_id: filed.bug_id, expected_revision: 1, actor_id: "move-fixture" };
    const results = await race(writer("moveBug", { ...request, target_ledger_id: b }), writer("moveBug", { ...request, target_ledger_id: c }));
    expect(results.filter((result) => result.ok), JSON.stringify(results)).toHaveLength(1);
    expect(results.find((result) => !result.ok)?.error?.code).toBe("BUG_MOVED");
    const winner = results.find((result) => result.ok)!.result!;
    const moved = db.prepare("SELECT rowid,uid,ledger_id,seq,revision,evidence FROM bugs").get();
    expect(moved).toMatchObject({ rowid: original.rowid, uid: original.uid, ledger_id: winner.ledger_id, seq: 1, revision: 2, evidence: "evidence:same bug" });
    expect(count("bugs")).toBe(1); expect(count("bug_locations")).toBe(1); expect(count("bug_notes")).toBe(1); expect(count("attachments")).toBe(1);
    expect(db.prepare("SELECT rowid,idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash FROM bug_locations").get()).toEqual(location);
    expect(db.prepare("SELECT text,ledger_id,bug_seq FROM bug_notes").get()).toEqual({ text: "retained note", ledger_id: winner.ledger_id, bug_seq: 1 });
    expect(db.prepare("SELECT id,ledger_id,subject_id,content FROM attachments").get()).toEqual({ id: attachment.attachment_id, ledger_id: winner.ledger_id, subject_id: "B-001", content: "retained attachment" });
    expect(db.prepare("SELECT event_type,ledger_id,bug_seq,bug_uid FROM bug_events").all()).toEqual([{ event_type: "filed", ledger_id: a, bug_seq: 1, bug_uid: original.uid }]);
    expect(db.prepare("SELECT source_ledger_id,source_seq,alias_id,bug_uid FROM bug_move_aliases").all()).toEqual([{ source_ledger_id: a, source_seq: 1, alias_id: "B-001", bug_uid: original.uid }]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(bug(a, "next source bug").bug_id).toBe("B-002");
  }, 15000);

  it("allocates different target numbers for concurrent moves of different bugs", async () => {
    const first = bug(a, "first"), second = bug(c, "second");
    appendBugNote(db, { ledger_id: a, bug_id: first.bug_id, actor_id: "fixture", text: "first note" });
    appendBugNote(db, { ledger_id: c, bug_id: second.bug_id, actor_id: "fixture", text: "second note" });
    addAttachment(db, { ledger_id: a, bug_id: first.bug_id, actor_id: "fixture", name: "first", content: "first body" });
    addAttachment(db, { ledger_id: c, bug_id: second.bug_id, actor_id: "fixture", name: "second", content: "second body" });
    const retainedBugs = () => (db.prepare("SELECT * FROM bugs ORDER BY uid").all() as Record<string, unknown>[])
      .map(({ ledger_id: _ledger, seq: _seq, revision: _revision, ...record }) => record);
    const before = retainedBugs();
    const locations = db.prepare("SELECT rowid,idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash FROM bug_locations ORDER BY rowid").all();
    const notes = db.prepare("SELECT rowid,created_at,actor,text FROM bug_notes ORDER BY rowid").all();
    const attachments = db.prepare("SELECT id,subject_kind,name,content,char_length,byte_length,content_hash,created_at,created_by FROM attachments ORDER BY id").all();
    const results = await race(
      writer("moveBug", { ledger_id: a, bug_id: first.bug_id, target_ledger_id: b, expected_revision: 1, actor_id: "first-mover" }),
      writer("moveBug", { ledger_id: c, bug_id: second.bug_id, target_ledger_id: b, expected_revision: 1, actor_id: "second-mover" }),
    );
    expect(results.every((result) => result.ok), JSON.stringify(results)).toBe(true);
    expect(db.prepare("SELECT ledger_id,seq,revision FROM bugs ORDER BY seq").all()).toEqual([
      { ledger_id: b, seq: 1, revision: 2 }, { ledger_id: b, seq: 2, revision: 2 },
    ]);
    expect(retainedBugs()).toEqual(before);
    expect(db.prepare("SELECT rowid,idx,path,start_line,end_line,excerpt,truncated,content_hash,file_hash FROM bug_locations ORDER BY rowid").all()).toEqual(locations);
    expect(db.prepare("SELECT rowid,created_at,actor,text FROM bug_notes ORDER BY rowid").all()).toEqual(notes);
    expect(db.prepare("SELECT id,subject_kind,name,content,char_length,byte_length,content_hash,created_at,created_by FROM attachments ORDER BY id").all()).toEqual(attachments);
    expect(db.prepare("SELECT subject_id FROM attachments ORDER BY subject_id").all()).toEqual([{ subject_id: "B-001" }, { subject_id: "B-002" }]);
    expect(db.prepare("SELECT ledger_id FROM attachments").all()).toEqual([{ ledger_id: b }, { ledger_id: b }]);
    expect(db.prepare("SELECT text FROM bug_notes ORDER BY text").all()).toEqual([{ text: "first note" }, { text: "second note" }]);
    expect(count("bug_locations")).toBe(2); expect(count("bug_move_aliases")).toBe(2); expect(count("bug_events")).toBe(2);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  }, 15000);

  it("rejects a second task transfer despite coincident owner revisions and preserves completion", async () => {
    const source = createList(db, { ledger_id: a, actor_id: "fixture", name: "source" }).list_id;
    const targetB = createList(db, { ledger_id: b, actor_id: "fixture", name: "target B" }).list_id;
    const targetC = createList(db, { ledger_id: c, actor_id: "fixture", name: "target C" }).list_id;
    const item = addListItem(db, { list_id: source, actor_id: "fixture", content: "completed transfer", data: { programme: "retained payload" }, tags: ["pipeline", "api"] }).item_id;
    setListItemsDone(db, { item_ids: [item], actor_id: "finisher", resolution: { retained: true } });
    assignLists(db, { list_ids: [targetB, targetC], assigned_to: "coordinator", actor_id: "fixture" });
    const attachment = addAttachment(db, { ledger_id: a, item_id: item, actor_id: "fixture", name: "task evidence", content: "task attachment" });
    const before = getListItem(db, { item_id: item }).item;
    expect(before).toMatchObject({ attachment_count: 1, note_count: 0 });
    expect(revision(source)).toBe(3); expect(revision(targetB)).toBe(2); expect(revision(targetC)).toBe(2);
    // A successful destination also reaches revision 3, matching the stale
    // source revision. The source-list identity, not its numeric value, fences it.
    const request = { item_id: item, source_list_id: source, expected_source_revision: 3, expected_target_revision: 2, actor_id: "task-mover" };
    const results = await race(writer("moveTask", { ...request, target_list_id: targetB }), writer("moveTask", { ...request, target_list_id: targetC }));
    expect(results.filter((result) => result.ok), JSON.stringify(results)).toHaveLength(1);
    expect(results.find((result) => !result.ok)?.error?.code).toBe("ITEM_MOVED");
    const winner = results.find((result) => result.ok)!.result!;
    const after = getListItem(db, { item_id: item });
    expect(after.ledger_id).toBe(winner.ledger_id); expect(after.item.list_id).toBe(winner.list_id);
    const { list_id: _oldList, ...oldFields } = before;
    const { list_id: _newList, ...newFields } = after.item;
    expect(newFields).toEqual(oldFields); expect(count("list_items")).toBe(1);
    expect(revision(source)).toBe(4); expect(revision(winner.list_id!)).toBe(3);
    expect(revision(winner.list_id === targetB ? targetC : targetB)).toBe(2);
    expect(db.prepare("SELECT id,ledger_id,subject_id,content FROM attachments").get()).toEqual({ id: attachment.attachment_id, ledger_id: winner.ledger_id, subject_id: item, content: "task attachment" });
    const history = listWorkHistory(db, { ledger_id: winner.ledger_id, item_id: item }).events;
    expect(history.map((event) => event.event_type)).toEqual(["created", "completed", "moved_out", "moved_in"]);
    expect(history.map((event) => event.ledger_id)).toEqual([a, a, a, winner.ledger_id]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  }, 15000);
});
