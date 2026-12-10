import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { openDb, type Db } from "../src/db.js";
import { closeLedgerIntent, createLedgerIntent, reportBug } from "../src/workflow.js";
import { addAttachmentFromFile, resolveAttachmentDirectory } from "../src/attachment-files.js";

let db: Db;
let work: string;
let project: string;
let dbPath: string;

const workflowUrl = pathToFileURL(join(process.cwd(), "dist", "workflow.js")).href;
const dbUrl = pathToFileURL(join(process.cwd(), "dist", "db.js")).href;

interface ChildOutcome {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code?: string; message: string };
}

interface Child {
  ready: Promise<void>;
  outcome: Promise<ChildOutcome>;
  go: () => void;
}

// Spawn a child process that opens its own connection, signals READY, waits
// for GO on stdin (the barrier), then runs one workflow mutation against the
// shared database file and prints the outcome as JSON.
function spawnMutation(fn: string, args: Record<string, unknown>): Child {
  const code = `
    const wf = await import(${JSON.stringify(workflowUrl)});
    const dbm = await import(${JSON.stringify(dbUrl)});
    const db = dbm.openDb(${JSON.stringify(dbPath)});
    process.stdout.write("READY\\n");
    await new Promise((res) => process.stdin.once("data", res));
    let outcome;
    try {
      outcome = { ok: true, result: wf[${JSON.stringify(fn)}](db, ${JSON.stringify(args)}) };
    } catch (e) {
      outcome = { ok: false, error: { code: e.code, message: e.message } };
    }
    db.close();
    process.stdout.write("RESULT " + JSON.stringify(outcome) + "\\n");
  `;
  const proc = spawn("node", ["--input-type=module", "-e", code], { stdio: ["pipe", "pipe", "inherit"] });
  let buffer = "";
  let signalReady = () => {};
  const ready = new Promise<void>((resolveReady, reject) => {
    signalReady = resolveReady;
    proc.on("error", reject);
    setTimeout(() => reject(new Error("child never became ready")), 10000);
  });
  const outcome = new Promise<ChildOutcome>((resolveOutcome, reject) => {
    proc.stdout!.on("data", (d: Buffer) => {
      buffer += d.toString();
      if (buffer.includes("READY")) signalReady();
      const line = buffer.split("\n").find((l) => l.startsWith("RESULT "));
      if (line) resolveOutcome(JSON.parse(line.slice("RESULT ".length)) as ChildOutcome);
    });
    proc.on("exit", (exitCode) => {
      if (exitCode !== 0) reject(new Error(`child exited with code ${exitCode}`));
    });
  });
  return { ready, outcome, go: () => proc.stdin!.write("GO\n") };
}

// Barrier: release both children only after both hold open connections.
async function race(a: Child, b: Child): Promise<[ChildOutcome, ChildOutcome]> {
  await Promise.all([a.ready, b.ready]);
  a.go();
  b.go();
  return Promise.all([a.outcome, b.outcome]);
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-wf-conc-"));
  project = join(work, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), Array.from({ length: 5 }, (_, i) => `line ${i + 1}`).join("\n"));
  dbPath = join(work, "ledger.db");
  db = openDb(dbPath);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function makeLedger(): string {
  return createLedgerIntent(db, {
    project_key: "test_project",
    repo_path: project,
    name: "concurrency",
  }).ledger_id as string;
}

function afterFirstReceiptMiss(action: () => void) {
  const prepare = db.prepare.bind(db); let injected = false;
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("FROM operation_receipts WHERE")) return statement;
    return new Proxy(statement, { get(target, property) {
      if (property === "get") return (...params: unknown[]) => {
        const result = target.get(...params);
        if (!injected && result === undefined) { injected = true; action(); }
        return result;
      };
      return Reflect.get(target, property, target);
    } });
  }) as typeof db.prepare);
}

function reportAt(ledgerId: string, line: number): string {
  return reportBug(db, {
    ledger_id: ledgerId,
    title: `bug at line ${line}`,
    location: { path: "src/app.ts", start_line: line },
    code_path: "path",
    invariant: "invariant",
    failure: "failure",
    reproduction: { steps: ["step"], observed: "bad", expected: "good" },
    evidence: "evidence",
    smallest_safe_fix: "fix",
    severity: "medium",
    confidence: "high",
    categories: ["logic_bug"],
    actor_id: "finder",
  }).bug_id as string;
}

function count(sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { count: number }).count;
}

describe("cross-process workflow mutations", () => {
  it("recovers a report committed and sealed after an initial receipt miss", () => {
    const ledgerId = makeLedger(), other = openDb(dbPath, { initialize: false });
    const args = { ledger_id: ledgerId, request_id: "raced-report", title: "fixture", location: { path: "src/app.ts", start_line: 1 },
      code_path: "path", invariant: "invariant", failure: "failure", reproduction: { steps: ["step"], observed: "bad", expected: "good" },
      evidence: "evidence", smallest_safe_fix: "fix", severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "finder",
      verdict: "refuted" as const, verdict_rationale: "Not a defect", counter_evidence: "Checked fixture" };
    let saved: ReturnType<typeof reportBug> | undefined;
    try {
      afterFirstReceiptMiss(() => {
        saved = reportBug(other, args);
        closeLedgerIntent(other, { ledger_id: ledgerId });
      });
      expect(reportBug(db, args)).toEqual(saved);
      expect(saved).toBeDefined();
      expect(count("SELECT COUNT(*) AS count FROM bugs")).toBe(1);
    } finally { other.close(); }
  });

  it("recovers a file upload committed and sealed after an initial receipt miss", () => {
    const ledgerId = makeLedger(), other = openDb(dbPath, { initialize: false });
    const staged = join(work, "staged"); mkdirSync(staged); writeFileSync(join(staged, "proof.txt"), "evidence");
    const directory = resolveAttachmentDirectory(staged);
    const args = { ledger_id: ledgerId, actor_id: "finder", name: "proof", path: "proof.txt", request_id: "raced-upload",
      expected_sha256: createHash("sha256").update("evidence").digest("hex") };
    let saved: ReturnType<typeof addAttachmentFromFile> | undefined;
    try {
      afterFirstReceiptMiss(() => {
        saved = addAttachmentFromFile(other, directory, args);
        closeLedgerIntent(other, { ledger_id: ledgerId });
        rmSync(join(staged, "proof.txt"));
      });
      expect(addAttachmentFromFile(db, directory, args)).toEqual(saved);
      expect(saved).toBeDefined();
      expect(count("SELECT COUNT(*) AS count FROM attachments")).toBe(1);
    } finally { other.close(); }
  });

  it("two processes appending the same note both store it (no write-time dedup)", async () => {
    const ledgerId = makeLedger();
    const bugId = reportAt(ledgerId, 1);
    const noteArgs = {
      ledger_id: ledgerId,
      bug_id: bugId,
      actor_id: "reviewer",
      text: "same note from two processes",
    };
    const [ra, rb] = await race(
      spawnMutation("appendNoteIntent", noteArgs),
      spawnMutation("appendNoteIntent", noteArgs),
    );
    expect(ra.ok, JSON.stringify(ra)).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    // No operation_id idempotency: both appends land. A retried note duplicates;
    // that is the accepted cost of dropping the key layer.
    expect(count("SELECT COUNT(*) AS count FROM bug_notes")).toBe(2);
  }, 15000);

  it("two processes writing the same expected revision admit exactly one writer", async () => {
    const ledgerId = makeLedger();
    const bugId = reportAt(ledgerId, 1);
    const verifyArgs = (actor: string, verdict: string) => ({
      ledger_id: ledgerId,
      bug_id: bugId,
      expected_revision: 1,
      actor_id: actor,
      verdict,
      rationale: "raced verdict",
      counter_evidence: "none",
    });
    const [ra, rb] = await race(
      spawnMutation("verifyBug", verifyArgs("verifier-a", "confirmed")),
      spawnMutation("verifyBug", verifyArgs("verifier-b", "partial")),
    );
    const winners = [ra, rb].filter((r) => r.ok);
    const losers = [ra, rb].filter((r) => !r.ok);
    expect(winners, JSON.stringify([ra, rb])).toHaveLength(1);
    expect(losers[0].error?.code).toBe("REVISION_CONFLICT");
    const row = db.prepare("SELECT revision, verdict FROM bugs WHERE ledger_id = ? AND seq = 1")
      .get(ledgerId) as { revision: number; verdict: string };
    expect(row.revision).toBe(2);
    expect(row.verdict).toBe(winners[0].result!.verdict);
  }, 15000);

  it("opposite duplicate markings leave no cycle", async () => {
    const ledgerId = makeLedger();
    const bugA = reportAt(ledgerId, 1);
    const bugB = reportAt(ledgerId, 2);
    const markArgs = (bugId: string, canonicalId: string) => ({
      ledger_id: ledgerId,
      bug_id: bugId,
      canonical_bug_ref: { ledger_id: ledgerId, bug_id: canonicalId },
      expected_revision: 1,
      expected_target_revision: 1,
      actor_id: "verifier",
    });
    const [ra, rb] = await race(
      spawnMutation("markDuplicate", markArgs(bugA, bugB)),
      spawnMutation("markDuplicate", markArgs(bugB, bugA)),
    );
    const winners = [ra, rb].filter((r) => r.ok);
    const losers = [ra, rb].filter((r) => !r.ok);
    expect(winners, JSON.stringify([ra, rb])).toHaveLength(1);
    expect(losers[0].error?.code).toBe("REVISION_CONFLICT");
    const rows = db.prepare("SELECT uid, duplicate_of_uid FROM bugs WHERE ledger_id = ? ORDER BY seq")
      .all(ledgerId) as { uid: string; duplicate_of_uid: string | null }[];
    const marked = rows.filter((r) => r.duplicate_of_uid != null);
    expect(marked).toHaveLength(1);
    // The canonical target of the single surviving mark is itself unmarked.
    const target = rows.find((r) => r.uid === marked[0].duplicate_of_uid)!;
    expect(target.duplicate_of_uid).toBeNull();
  }, 15000);
});
