import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";
import { appendNoteIntent, getBugs } from "../src/workflow.js";
import { LedgerError } from "../src/util.js";

let work: string;
let dbPath: string;
let reader: Db;
let writer: Db;
let source: string;
let target: string;
let firstBug: string;
let secondBug: string;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-move-read-races-")));
  const project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  dbPath = join(work, "ledger.db");
  reader = openDb(dbPath);
  writer = openDb(dbPath);
  source = createLedger(reader, { project_key: "move-races", repo_path: project, name: "source" }).ledger_id;
  target = createLedger(reader, { project_key: "move-races", repo_path: project, name: "target" }).ledger_id;
  const report = (ledger_id: string, title: string) => addBug(reader, {
    ledger_id, title, location: { path: "app.ts", start_line: 1 }, actor_id: "finder", model: "synthetic/test-model/1",
    code_path: "read fixture value", invariant: "fixture value should be zero", failure: "fixture value is one",
    evidence: "The temporary fixture exports one.", smallest_safe_fix: "Change the fixture value.",
    reproduction: { steps: ["Read the fixture."], observed: "one", expected: "zero" },
    severity: "low", confidence: "high", categories: ["logic_bug"],
  }).bug_id as string;
  firstBug = report(source, "first source finding");
  secondBug = report(source, "second source finding");
  report(target, "occupied target sequence");
});

afterEach(() => {
  vi.restoreAllMocks();
  if (reader.open) reader.close();
  if (writer.open) writer.close();
  rmSync(work, { recursive: true, force: true });
});

function moveFirst() {
  return moveBug(writer, {
    ledger_id: source, bug_id: firstBug, target_ledger_id: target, expected_revision: 1, actor_id: "mover",
  });
}

function errorPayload(operation: () => unknown): Record<string, unknown> {
  try { operation(); }
  catch (error) {
    expect(error).toBeInstanceOf(LedgerError);
    if (!(error instanceof LedgerError)) throw error;
    return error.toPayload();
  }
  throw new Error("Expected a moved-address error.");
}

describe("bug address resolution across concurrent moves", () => {
  it.each(["single", "batch", "note"] as const)(
    "returns BUG_MOVED when a move commits before the %s operation starts its transaction", (operation) => {
      const original = reader.transaction.bind(reader);
      let relocated: ReturnType<typeof moveFirst> | undefined;
      const transaction = vi.spyOn(reader, "transaction").mockImplementationOnce((fn) => {
        expect(reader.inTransaction).toBe(false);
        relocated = moveFirst();
        return original(fn);
      });
      const call = operation === "note"
        ? () => appendNoteIntent(reader, { ledger_id: source, bug_id: firstBug, actor_id: "reviewer", text: "race note" })
        : () => getBugs(reader, { ledger_id: source, bug_ids: operation === "batch" ? [firstBug, secondBug] : [firstBug] });

      const error = errorPayload(call);
      expect(transaction).toHaveBeenCalledOnce();
      expect(relocated).toMatchObject({ moved: true, ledger_id: target, revision: 2 });
      expect(error).toMatchObject({
        code: "BUG_MOVED", field: "bug_id", retry: "after_refresh",
        current_ledger_id: target, current_bug_id: relocated!.bug_id, suggested_tools: ["get_bugs"],
      });
      expect(errorPayload(call)).toMatchObject({ code: "BUG_MOVED", current_ledger_id: target });
      expect(reader.prepare("SELECT COUNT(*) AS count FROM bug_notes WHERE text='race note'").get()).toEqual({ count: 0 });
      expect(getBugs(reader, { ledger_id: target, bug_ids: [relocated!.bug_id] }).bugs[0])
        .toMatchObject({ ledger_id: target, bug_id: relocated!.bug_id, revision: 2, title: "first source finding" });
    },
  );

  it("finishes an already-pinned read snapshot consistently when a WAL writer moves the bug", () => {
    reader.close();
    let identityRead = false;
    let relocated: ReturnType<typeof moveFirst> | undefined;
    reader = new Database(dbPath, {
      readonly: true, fileMustExist: true,
      verbose: (message) => {
        if (typeof message !== "string") return;
        if (message.startsWith("SELECT seq,public_id FROM bugs WHERE ledger_id=")) identityRead = true;
        if (!relocated && message.startsWith("SELECT * FROM bugs WHERE ledger_id =")) {
          expect(identityRead).toBe(true);
          expect(reader.inTransaction).toBe(true);
          relocated = moveFirst();
        }
      },
    });

    const result = getBugs(reader, { ledger_id: source, bug_ids: [firstBug] });
    expect(relocated).toMatchObject({ moved: true, ledger_id: target, revision: 2 });
    expect(result.bugs[0]).toMatchObject({
      ledger_id: source, bug_id: firstBug, revision: 1, title: "first source finding",
    });
    expect(errorPayload(() => getBugs(reader, { ledger_id: source, bug_ids: [firstBug] })))
      .toMatchObject({ code: "BUG_MOVED", current_ledger_id: target });
  });

  it("resolves note addresses only after acquiring the immediate write transaction", () => {
    reader.close();
    let transactionMode = "";
    let identityReads = 0;
    reader = new Database(dbPath, {
      fileMustExist: true,
      verbose: (message) => {
        if (typeof message !== "string") return;
        if (message.startsWith("BEGIN")) transactionMode = message;
        if (message.startsWith("SELECT seq,public_id FROM bugs WHERE ledger_id=")) {
          identityReads += 1;
          expect(reader.inTransaction).toBe(true);
          expect(transactionMode).toBe("BEGIN IMMEDIATE");
        }
      },
    });

    expect(appendNoteIntent(reader, {
      ledger_id: source, bug_id: firstBug, actor_id: "reviewer", text: "locked note",
    })).toMatchObject({ bug_id: firstBug, noted: true });
    expect(identityReads).toBe(1);
    expect(reader.inTransaction).toBe(false);
    expect(writer.prepare("SELECT actor,text FROM bug_notes WHERE text='locked note'").all())
      .toEqual([{ actor: "reviewer", text: "locked note" }]);
  });
});
