import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { openDb, type Db } from "../src/db.js";
import { summarizeLedgers } from "../src/ops.js";
import { createLedgerIntent, reportBug, type markDuplicate } from "../src/workflow.js";

type MarkArgs = Parameters<typeof markDuplicate>[1];
type Outcome = {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code?: string; field?: string; message: string; extra?: Record<string, unknown> };
};
type StoredBug = Record<string, unknown> & {
  uid: string; ledger_id: string; revision: number; duplicate_of_uid: string | null;
};

it("serializes opposing cross-ledger duplicate assertions from independent processes", async () => {
  const work = mkdtempSync(join(tmpdir(), "ledger-duplicate-process-race-"));
  const database = join(work, "ledger.db");
  const children: ChildProcess[] = [];
  const closed: Promise<void>[] = [];
  let db: Db | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    writeFileSync(join(work, "app.ts"), "const result = input + 1;\n");
    db = openDb(database);
    const references = ["first", "second"].map(name => {
      const ledger_id = createLedgerIntent(db!, { project_key: "duplicate-race", repo_path: work, name }).ledger_id;
      const { bug_id } = reportBug(db!, {
        ledger_id, title: `${name} finding`, location: { path: "app.ts", start_line: 1 },
        code_path: "input + 1", invariant: "return input", failure: "increments input",
        reproduction: { steps: ["evaluate input 1"], observed: "2", expected: "1" },
        evidence: `${name} original evidence`, smallest_safe_fix: "remove increment",
        severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: `${name} reporter`,
      });
      return { ledger_id, bug_id };
    });
    expect(references.map(reference => reference.bug_id)).toEqual(["B-001", "B-001"]);
    expect(references[0].ledger_id).not.toBe(references[1].ledger_id);
    const args: MarkArgs[] = references.map((source, index) => ({
      ...source, canonical_bug_ref: references[1 - index], expected_revision: 1,
      expected_target_revision: 1, actor_id: `racing reviewer ${index}`,
    }));
    const before = db.prepare("SELECT * FROM bugs ORDER BY uid").all() as StoredBug[];
    expect(before.map(row => row.revision)).toEqual([1, 1]);
    expect(before.map(row => row.duplicate_of_uid)).toEqual([null, null]);

    const program = `
      const data = JSON.parse(process.env.LEDGER_RACE_DATA);
      const { openDb } = await import(data.dbModule);
      const { markDuplicate } = await import(data.workflowModule);
      const db = openDb(data.database, { initialize: false });
      try {
        process.send({ type: "ready" });
        await new Promise(resolve => process.once("message", resolve));
        let outcome;
        try { outcome = { ok: true, result: markDuplicate(db, data.args) }; }
        catch (error) {
          outcome = { ok: false, error: {
            code: error.code, field: error.field, message: error.message, extra: error.extra,
          } };
        }
        process.send({ type: "outcome", outcome });
      } finally { db.close(); process.disconnect(); }
    `;
    const outcomes = await new Promise<Outcome[]>((resolve, reject) => {
      const ready = new Set<number>();
      const results = new Map<number, Outcome>();
      let exited = 0;
      timer = setTimeout(() => reject(new Error("Duplicate processes did not finish before the fixture timeout.")), 10000);
      args.forEach((mutation, index) => {
        const data = {
          database, args: mutation,
          dbModule: pathToFileURL(join(process.cwd(), "dist", "db.js")).href,
          workflowModule: pathToFileURL(join(process.cwd(), "dist", "workflow.js")).href,
        };
        const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
          env: { ...process.env, HOME: work, LEDGER_DB: database, LEDGER_RACE_DATA: JSON.stringify(data) },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        children.push(child);
        closed.push(new Promise(resolveClosed => child.once("close", () => resolveClosed())));
        let diagnostic = "";
        child.stderr!.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
        child.on("message", (message: { type: string; outcome: Outcome }) => {
          if (message.type === "ready") {
            ready.add(index);
            // Both connections are open before either process may mutate.
            if (ready.size === args.length) children.forEach(writer => writer.send("start"));
          } else if (message.type === "outcome") results.set(index, message.outcome);
        });
        child.once("error", reject);
        child.once("close", code => {
          if (code !== 0 || !ready.has(index) || !results.has(index)) {
            reject(new Error(`Duplicate process ${index} exited ${code} without a complete outcome: ${diagnostic}`));
            return;
          }
          exited += 1;
          if (exited === args.length) resolve(args.map((_, resultIndex) => results.get(resultIndex)!));
        });
      });
    });
    expect(outcomes.filter(outcome => outcome.ok), JSON.stringify(outcomes)).toHaveLength(1);
    expect(outcomes.filter(outcome => !outcome.ok), JSON.stringify(outcomes)).toHaveLength(1);
    const winnerIndex = outcomes.findIndex(outcome => outcome.ok);
    const winner = args[winnerIndex], loser = outcomes[1 - winnerIndex];
    const target = before.find(row => row.ledger_id === winner.canonical_bug_ref.ledger_id)!;
    expect(outcomes[winnerIndex].result).toEqual({
      bug_id: "B-001", revision: 2, canonical_bug_ref: winner.canonical_bug_ref,
    });
    expect(loser.error).toMatchObject({
      code: "REVISION_CONFLICT", field: "expected_target_revision",
      extra: { expected_revision: 1, current_revision: 2, bug_ref: references[winnerIndex] },
    });
    const after = db.prepare("SELECT * FROM bugs ORDER BY uid").all() as StoredBug[];
    // Every original field, including evidence, creation and attribution, must
    // survive unchanged except the winning source's edge and revision.
    expect(after).toEqual(before.map(row => row.ledger_id === winner.ledger_id
      ? { ...row, revision: 2, duplicate_of_uid: target.uid } : row));
    expect(after.map(row => row.revision).sort()).toEqual([1, 2]);
    expect(after.filter(row => row.duplicate_of_uid !== null)).toHaveLength(1);
    expect(db.prepare("SELECT ledger_id,bug_seq,actor,field,old_value,new_value,forced,reason FROM edit_log").all()).toEqual([{
      ledger_id: winner.ledger_id, bug_seq: 1, actor: winner.actor_id,
      field: "duplicate_of_uid", old_value: null,
      new_value: JSON.stringify({ uid: target.uid, bug_ref: winner.canonical_bug_ref }), forced: 0, reason: null,
    }]);
    expect(summarizeLedgers(db, { ledger_ids: references.map(reference => reference.ledger_id) }).counts)
      .toMatchObject({ total: 2, open: 2, actionable_open: 1 });
  } finally {
    clearTimeout(timer);
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(closed);
    if (db?.open) db.close();
    rmSync(work, { recursive: true, force: true });
  }
}, 15000);
