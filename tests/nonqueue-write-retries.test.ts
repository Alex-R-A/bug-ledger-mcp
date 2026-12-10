import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, appendBugNote, createLedger } from "../src/ops.js";
import { appendLedgerNote, moveBug } from "../src/extended-ops.js";
import { appendNoteIntent, reportBug } from "../src/workflow.js";
import * as nativeCapture from "../src/native-capture.js";

type Operation = "report_bug" | "append_bug_note" | "append_ledger_note" | "add_attachment";
type OperationArgs = Record<string, unknown> & { ledger_id: string; actor_id: string };
const operations: Operation[] = ["report_bug", "append_bug_note", "append_ledger_note", "add_attachment"];
const tableFor: Record<Operation, string> = { report_bug: "bugs", append_bug_note: "bug_notes", append_ledger_note: "ledger_notes", add_attachment: "attachments" };
const methodFor: Record<Operation, string> = { report_bug: "reportBug", append_bug_note: "appendBugNote", append_ledger_note: "appendLedgerNote", add_attachment: "addAttachment" };
let work: string, project: string, database: string, ledgerId: string, seedBugId: string, db: Db;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-nonqueue-retries-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  database = join(work, "synthetic.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "retry-fixture", repo_path: project, name: "source", bug_prefix: "RETRY" }).ledger_id;
  seedBugId = reportBug(db, reportArgs("seed")).bug_id;
});
afterEach(() => { vi.restoreAllMocks(); if (db.open) db.close(); rmSync(work, { recursive: true, force: true }); });

function reportArgs(title = "keyed finding") {
  return { ledger_id: ledgerId, title, location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture evidence",
    reproduction: { steps: ["Read source."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "retry-writer", model: "synthetic/nonqueue-retry/1" };
}
function argsFor(operation: Operation, request_id?: string): OperationArgs {
  const common = { ledger_id: ledgerId, actor_id: "retry-writer", ...(request_id === undefined ? {} : { request_id }) };
  if (operation === "report_bug") return { ...reportArgs(), ...common };
  if (operation === "append_bug_note") return { ...common, bug_id: seedBugId, text: "attributed observation" };
  if (operation === "append_ledger_note") return { ...common, text: "ledger purpose" };
  return { ...common, bug_id: seedBugId, name: "source evidence", content: "retained evidence" };
}
function invoke(operation: Operation, args: OperationArgs): object {
  if (operation === "report_bug") return reportBug(db, args as Parameters<typeof reportBug>[1]);
  if (operation === "append_bug_note") return appendBugNote(db, args as unknown as Parameters<typeof appendBugNote>[1]);
  if (operation === "append_ledger_note") return appendLedgerNote(db, args as Parameters<typeof appendLedgerNote>[1]);
  return addAttachment(db, args as unknown as Parameters<typeof addAttachment>[1]);
}
function count(table: string): number { return db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number; }
function snapshot() {
  return (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers().all() }));
}

describe("actual nonqueue operation retries", () => {
  it.each(["public", "direct"] as const)("replays the winner when %s report capture loses to a same-key commit and source deletion", loser => {
    const args = { ...reportArgs("capture race"), request_id: "capture-interleaving" };
    const competitor = openDb(database, { initialize: false }), realOpen = nativeCapture.openCapturedSource;
    let injected = false, realOpenFailures = 0;
    let winner: ReturnType<typeof reportBug> | undefined, afterWinner: ReturnType<typeof snapshot> | undefined;
    const open = vi.spyOn(nativeCapture, "openCapturedSource").mockImplementation((...input) => {
      expect(db.inTransaction).toBe(false); expect(competitor.inTransaction).toBe(false);
      if (!injected) {
        injected = true;
        winner = reportBug(competitor, args);
        expect(competitor.inTransaction).toBe(false);
        afterWinner = snapshot();
        rmSync(join(project, "app.ts"));
      }
      try { return realOpen(...input); }
      catch (error) { realOpenFailures++; throw error; }
    });
    try {
      let result: object | undefined, failure: unknown;
      try { result = loser === "public" ? reportBug(db, args) : addBug(db, args); }
      catch (error) { failure = error; }
      expect(injected).toBe(true); expect(open).toHaveBeenCalledTimes(2); expect(realOpenFailures).toBe(1);
      expect(winner).toMatchObject({ bug_id: "B-RETRY-002", revision: 1 });
      expect(count("bugs")).toBe(2); expect(count("operation_receipts")).toBe(1);
      expect(snapshot()).toEqual(afterWinner);
      expect(db.inTransaction).toBe(false); expect(competitor.inTransaction).toBe(false);
      expect(failure).toBeUndefined();
      const expected = loser === "public" ? winner : { bug_id: winner!.bug_id, ledger_id: winner!.ledger_id,
        existing_bugs_on_same_file: winner!.existing_bugs_on_same_file, existing_bugs_on_same_file_total: winner!.existing_bugs_on_same_file_total };
      expect(result).toEqual(expected);
    } finally { open.mockRestore(); competitor.close(); }
  });

  it.each(["deleted", "changed"] as const)("replays a report without recapturing a %s source file", condition => {
    const args = argsFor("report_bug", "report-source");
    const result = invoke("report_bug", args);
    const originalLocations = db.prepare("SELECT * FROM bug_locations ORDER BY bug_seq,idx").all();
    if (condition === "deleted") rmSync(join(project, "app.ts"));
    else writeFileSync(join(project, "app.ts"), "changed source without the original line\n");
    expect(invoke("report_bug", args)).toEqual(result);
    expect(db.prepare("SELECT * FROM bug_locations ORDER BY bug_seq,idx").all()).toEqual(originalLocations);
    expect(count("bugs")).toBe(2); expect(count("operation_receipts")).toBe(1);
  });

  it.each([false, true].flatMap(keyed => (["primary", "additional"] as const).map(slot => ({ keyed, slot }))))(
    "rejects a malformed $slot path before storing a keyed=$keyed report", ({ keyed, slot }) => {
      writeFileSync(join(project, "\uFFFD.ts"), "replacement-name source\n");
      const malformed = { path: "\uD800.ts", start_line: 1 };
      const args = { ...reportArgs(), ...(keyed ? { request_id: "invalid-path" } : {}),
        ...(slot === "primary" ? { location: malformed } : { additional_locations: [malformed] }) };
      const before = snapshot();
      expect(() => reportBug(db, args)).toThrowError(expect.objectContaining({ code: "INVALID_TEXT" }));
      expect(snapshot()).toEqual(before);
    },
  );

  it.each(operations)("replays %s after restart and ledger closure", operation => {
    const args = argsFor(operation, "restart");
    const result = invoke(operation, args), affected = count(tableFor[operation]);
    db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(ledgerId);
    db.close(); db = openDb(database, { initialize: false });
    expect(invoke(operation, args)).toEqual(result);
    expect(count(tableFor[operation])).toBe(affected); expect(count("operation_receipts")).toBe(1);
  });

  it.each(["report_bug", "append_bug_note", "add_attachment"] as const)("returns the historical %s address after its bug moves and both ledgers close", operation => {
    const args = argsFor(operation, "moved-bug"), result = invoke(operation, args);
    const bug_id = operation === "report_bug" ? (result as { bug_id: string }).bug_id : seedBugId;
    const target = createLedger(db, { project_key: "retry-fixture", repo_path: project, name: "destination", bug_prefix: "DESTINATION" }).ledger_id;
    moveBug(db, { ledger_id: ledgerId, bug_id, target_ledger_id: target, expected_revision: 1, actor_id: "move-fixture" });
    db.prepare("UPDATE ledgers SET status='closed' WHERE id IN (?,?)").run(ledgerId, target);
    rmSync(join(project, "app.ts"));
    const before = snapshot();
    expect(invoke(operation, args)).toEqual(result);
    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT ledger_id FROM operation_receipts").get()).toEqual({ ledger_id: ledgerId });
    if (operation === "add_attachment") {
      expect(result).toMatchObject({ ledger_id: ledgerId, subject_id: seedBugId });
      expect(db.prepare("SELECT ledger_id FROM attachments").get()).toEqual({ ledger_id: target });
    }
  });

  it.each(operations)("rejects changed %s payloads or actors without another mutation", operation => {
    const args = argsFor(operation, "conflicting"), result = invoke(operation, args), before = snapshot();
    const changedField = operation === "report_bug" ? "title" : operation === "add_attachment" ? "content" : "text";
    for (const changed of [{ ...args, [changedField]: "changed intent" }, { ...args, actor_id: "different-writer" }]) {
      expect(() => invoke(operation, changed)).toThrowError(expect.objectContaining({ code: "REQUEST_ID_CONFLICT", field: "request_id" }));
      expect(snapshot()).toEqual(before);
    }
    expect(invoke(operation, args)).toEqual(result);
  });

  it.each(operations)("rolls back the complete %s write if receipt insertion fails", operation => {
    const args = argsFor(operation, "receipt-fault");
    db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON operation_receipts BEGIN SELECT RAISE(ABORT, 'controlled receipt failure'); END");
    const before = snapshot(), initialCount = count(tableFor[operation]);
    expect(() => invoke(operation, args)).toThrow("controlled receipt failure");
    expect(snapshot()).toEqual(before); expect(db.inTransaction).toBe(false);
    db.exec("DROP TRIGGER reject_receipt");
    const result = invoke(operation, args);
    expect(invoke(operation, args)).toEqual(result);
    expect(count(tableFor[operation])).toBe(initialCount + 1); expect(count("operation_receipts")).toBe(1);
  });

  it.each(operations)("retains additive %s behavior when request_id is absent", operation => {
    const args = argsFor(operation), initial = count(tableFor[operation]);
    invoke(operation, args); invoke(operation, args);
    expect(count(tableFor[operation])).toBe(initial + 2); expect(count("operation_receipts")).toBe(0);
  });

  it.each(operations)("rejects malformed keyed %s text without storing a mutation or receipt", operation => {
    const field = operation === "report_bug" ? "title" : operation === "add_attachment" ? "content" : "text";
    const before = snapshot();
    expect(() => invoke(operation, { ...argsFor(operation, "invalid-text"), [field]: "\uD800" })).toThrowError(expect.objectContaining({
      code: operation === "add_attachment" ? "INVALID_ATTACHMENT_CONTENT" : "INVALID_TEXT",
    }));
    expect(snapshot()).toEqual(before);
  });

  it("replays appendNoteIntent using the same bug-note receipt", () => {
    const args = { ledger_id: ledgerId, bug_id: seedBugId, actor_id: "retry-writer", text: "intent observation", request_id: "intent-note" };
    const result = appendNoteIntent(db, args);
    db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(ledgerId);
    expect(appendNoteIntent(db, args)).toEqual(result);
    expect(appendBugNote(db, args)).toEqual(result);
    expect(count("bug_notes")).toBe(1); expect(count("operation_receipts")).toBe(1);
  });

  it("keeps the direct addBug result shape while replaying after source deletion", () => {
    const args = { ...reportArgs("direct keyed report"), request_id: "direct-bug" };
    const result = addBug(db, args);
    expect(Object.keys(result).sort()).toEqual(["bug_id", "ledger_id", "existing_bugs_on_same_file", "existing_bugs_on_same_file_total"].sort());
    rmSync(join(project, "app.ts"));
    expect(addBug(db, args)).toEqual(result);
    expect(count("bugs")).toBe(2); expect(count("operation_receipts")).toBe(1);
  });

  it.each(["direct", "public"] as const)("shares one report receipt when the %s writer files first", first => {
    const args = { ...reportArgs(), request_id: "shared-report-contract" };
    const expectedBase = { bug_id: "B-RETRY-002", ledger_id: ledgerId,
      existing_bugs_on_same_file: [{ bug_id: seedBugId, title: "seed", verdict: "pending", resolution: "open" }], existing_bugs_on_same_file_total: 1 };
    const expectedPublic = { ...expectedBase, revision: 1, status: "pending", self_verified: false,
      locations: [{ primary: true, path: "app.ts", start_line: 1, end_line: 1, truncated: false }] };
    if (first === "direct") expect(addBug(db, args)).toEqual(expectedBase);
    else expect(reportBug(db, args)).toEqual(expectedPublic);
    rmSync(join(project, "app.ts"));
    expect(addBug(db, args)).toEqual(expectedBase);
    expect(reportBug(db, args)).toEqual(expectedPublic);
    expect(count("bugs")).toBe(2); expect(count("operation_receipts")).toBe(1);
  });

  it("files and replays a keyed report whose legacy same-file hint title exceeds 40000 characters", () => {
    const title = "legacy title".repeat(4000);
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=? AND seq=1").run(title, ledgerId);
    const args = argsFor("report_bug", "large-legacy-hint");
    const result = invoke("report_bug", args);
    expect(result).toMatchObject({ existing_bugs_on_same_file: [{ bug_id: seedBugId, title }], existing_bugs_on_same_file_total: 1 });
    expect(invoke("report_bug", args)).toEqual(result);
    expect(count("bugs")).toBe(2); expect(count("operation_receipts")).toBe(1);
  });

  it("treats attachment metadata object key order as equal, keeps array order significant, and replays stale declarations", () => {
    const firstRef = addAttachment(db, { ledger_id: ledgerId, actor_id: "fixture", name: "first", content: "first" });
    const secondRef = addAttachment(db, { ledger_id: ledgerId, actor_id: "fixture", name: "second", content: "second" });
    const refs = [firstRef, secondRef].map(attachment => ({ ledger_id: ledgerId, kind: "attachment" as const, record_id: attachment.attachment_id }));
    const args = { ...argsFor("add_attachment", "metadata-key-order"), metadata: { role: "evidence", input_refs: refs } };
    const result = invoke("add_attachment", args);
    const reordered = { ...args, metadata: { input_refs: refs.map(ref => ({ record_id: ref.record_id, kind: ref.kind, ledger_id: ref.ledger_id })), role: "evidence" } };
    expect(invoke("add_attachment", reordered)).toEqual(result);
    const before = snapshot();
    expect(() => invoke("add_attachment", { ...args, metadata: { role: "evidence", input_refs: [...refs].reverse() } }))
      .toThrowError(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
    expect(snapshot()).toEqual(before);
    db.prepare("DELETE FROM attachments WHERE id=?").run(firstRef.attachment_id);
    expect(invoke("add_attachment", reordered)).toEqual(result);
    expect(count("attachments")).toBe(2); expect(count("operation_receipts")).toBe(1);
  });
});

interface ProcessOutcome { ok: boolean; result?: object; error?: { code?: string; message: string } }
async function racingProcesses(operation: Operation, args: OperationArgs): Promise<ProcessOutcome[]> {
  const children: ChildProcess[] = [], closed: Promise<void>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const program = `
    const fixture = JSON.parse(process.env.LEDGER_NONQUEUE_RETRY_FIXTURE);
    const { openDb } = await import(fixture.dbModule);
    const methods = await import(fixture.operationModule);
    const db = openDb(fixture.database, { initialize: false });
    try {
      const previous = db.prepare("SELECT 1 FROM operation_receipts WHERE ledger_id=? AND operation=? AND request_id=?")
        .get(fixture.args.ledger_id, fixture.operation, fixture.args.request_id);
      if (previous) throw new Error("Expected initial receipt miss");
      process.send({ type: "ready" });
      await new Promise(resolve => process.once("message", resolve));
      let outcome;
      try { outcome = { ok: true, result: methods[fixture.method](db, fixture.args) }; }
      catch (error) { outcome = { ok: false, error: { code: error.code, message: error.message } }; }
      process.send({ type: "outcome", outcome });
    } finally { db.close(); process.disconnect(); }
  `;
  try {
    return await new Promise<ProcessOutcome[]>((resolve, reject) => {
      const ready = new Set<number>(), outcomes = new Map<number, ProcessOutcome>(); let exited = 0;
      timer = setTimeout(() => reject(new Error("Nonqueue retry processes did not finish before fixture timeout")), 15000);
      for (let index = 0; index < 2; index++) {
        const module = operation === "report_bug" ? "workflow" : operation === "append_ledger_note" ? "extended-ops" : "ops";
        const fixture = { database, operation, method: methodFor[operation], args,
          dbModule: pathToFileURL(join(process.cwd(), "dist/db.js")).href,
          operationModule: pathToFileURL(join(process.cwd(), `dist/${module}.js`)).href };
        const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
          env: { ...process.env, LEDGER_NONQUEUE_RETRY_FIXTURE: JSON.stringify(fixture) }, stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        children.push(child); closed.push(new Promise(resolveClosed => child.once("close", () => resolveClosed())));
        let diagnostic = ""; child.stderr!.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
        child.on("message", (message: { type: string; outcome: ProcessOutcome }) => {
          if (message.type === "ready") { ready.add(index); if (ready.size === 2) children.forEach(writer => writer.send("start")); }
          else if (message.type === "outcome") outcomes.set(index, message.outcome);
        });
        child.once("error", reject);
        child.once("close", code => {
          if (code !== 0 || !outcomes.has(index)) { reject(new Error(`Nonqueue retry process ${index} exited ${code}: ${diagnostic}`)); return; }
          exited++; if (exited === 2) resolve([outcomes.get(0)!, outcomes.get(1)!]);
        });
      }
    });
  } finally {
    clearTimeout(timer);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(closed);
  }
}

it.each(operations)("serializes simultaneous same-key %s calls from independent processes", async operation => {
  const args = argsFor(operation, "simultaneous"), initial = count(tableFor[operation]);
  const outcomes = await racingProcesses(operation, args);
  expect(outcomes.map(outcome => outcome.ok), JSON.stringify(outcomes)).toEqual([true, true]);
  expect(outcomes[0].result).toEqual(outcomes[1].result);
  expect(invoke(operation, args)).toEqual(outcomes[0].result);
  expect(count(tableFor[operation])).toBe(initial + 1); expect(count("operation_receipts")).toBe(1);
}, 20000);
