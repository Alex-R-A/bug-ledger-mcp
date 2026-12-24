import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getCompactBugs } from "../src/compact-reads.js";
import { openDb, type Db } from "../src/db.js";
import { resolveBugSeq } from "../src/identity.js";
import { appendBugNote } from "../src/ops.js";
import { closeLedgerIntent, correctBug, createLedgerIntent, markDuplicate, reportBug, resolveBug, verifyBug } from "../src/workflow.js";

let db: Db;
let directory: string;
let ledgerId: string;

const judged = { verdict: "confirmed" as const, verdict_rationale: "Read the caller; it passes null.", counter_evidence: "Looked for a guard in both callers." };

function report(verdict?: "confirmed" | "refuted") {
  return reportBug(db, {
    ledger_id: ledgerId, title: "Null reaches the parser", location: { path: "app.ts", start_line: 1 },
    code_path: "read", invariant: "not null", failure: "throws", evidence: "read the source",
    reproduction: { steps: ["Call it."], observed: "throws", expected: "returns" },
    smallest_safe_fix: "Guard it.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/resolve-with-verdict/1",
    ...(verdict ? { verdict, verdict_rationale: "Traced it.", counter_evidence: "Checked both paths." } : {}),
  }).bug_id;
}

const args = (bug_id: string, expected_revision = 1, actor_id = "resolver") =>
  ({ ledger_id: ledgerId, bug_id, expected_revision, actor_id, resolution: "fixed" as const });

// Every table, so a refusal that leaves half a write behind cannot pass.
function state() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all() }));
}

function refused(run: () => unknown, error: Record<string, unknown>) {
  const before = state();
  expect(run).toThrowError(expect.objectContaining(error));
  expect(state()).toEqual(before);
}

const seqOf = (bugId: string) => resolveBugSeq(db, ledgerId, bugId);
const rowsOf = (table: "edit_log" | "bug_events", bugId: string, drop: string[]) =>
  (db.prepare(`SELECT * FROM ${table} WHERE ledger_id=? AND bug_seq=? ORDER BY rowid`).all(ledgerId, seqOf(bugId)) as Record<string, unknown>[])
    .map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !drop.includes(key))));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-resolve-verdict-"));
  writeFileSync(join(directory, "app.ts"), "export const result = 1;\n");
  db = openDb(join(directory, "ledger.db"));
  ledgerId = createLedgerIntent(db, { project_key: "resolve-verdict", repo_path: directory, name: "temporary fixture" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

describe("resolve_bug with a verdict", () => {
  it("stores what verify_bug followed by resolve_bug stores, in the same order, under one revision", () => {
    const twoCalls = report(), oneCall = report();
    verifyBug(db, { ledger_id: ledgerId, bug_id: twoCalls, expected_revision: 1, actor_id: "resolver",
      verdict: judged.verdict, rationale: judged.verdict_rationale, counter_evidence: judged.counter_evidence });
    expect(resolveBug(db, { ...args(twoCalls, 2), commit_hash: "abc" }).revision).toBe(3);
    expect(resolveBug(db, { ...args(oneCall), ...judged, commit_hash: "abc" }))
      .toEqual({ bug_id: oneCall, revision: 2, verdict: "confirmed", resolution: "fixed", commit_hash: "abc" });

    const row = (id: string) => {
      const { uid, seq, revision, created_at, verified_at, resolved_at, ...rest } =
        db.prepare("SELECT * FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seqOf(id)) as Record<string, unknown>;
      expect([uid, seq, revision, created_at, verified_at, resolved_at].every(value => value != null)).toBe(true);
      expect(String(verified_at) <= String(resolved_at)).toBe(true);
      return rest;
    };
    expect(row(oneCall)).toEqual(row(twoCalls));
    const log = rowsOf("edit_log", oneCall, ["bug_seq", "at", "id"]);
    expect(log).toEqual(rowsOf("edit_log", twoCalls, ["bug_seq", "at", "id"]));
    expect(log.map(entry => entry.field)).toEqual(["verdict", "resolution", "commit_hash"]);
    const clock = ["id", "bug_seq", "at", "created_at", "occurred_at", "bug_uid", "uid"];
    const events = rowsOf("bug_events", oneCall, clock);
    expect(events).toEqual(rowsOf("bug_events", twoCalls, clock));
    expect(events.map(event => event.event_type).slice(-2)).toEqual(["filed", "resolved"]);
  });

  it.each([["finder", true], ["resolver", false]])("a verdict by %s gives self_verified=%s", (actor, self_verified) => {
    const bug = report();
    resolveBug(db, { ...args(bug, 1, actor), ...judged, verdict: "partial" });
    const read = getCompactBugs(db, { references: [{ ledger_id: ledgerId, bug_id: bug }], fields: ["verdict", "resolution", "self_verified"] });
    expect(read.outcomes).toEqual([expect.objectContaining({ revision: 2, verdict: "partial", resolution: "fixed", self_verified })]);
  });

  it("refuses a bug that already has a verdict and says how to close it", () => {
    const bug = report("confirmed");
    refused(() => resolveBug(db, { ...args(bug), ...judged }), {
      code: "VERDICT_ALREADY_SET", field: "verdict", message: expect.stringMatching(/set by finder at .*repeat resolve_bug without verdict/),
    });
    expect(resolveBug(db, args(bug))).toEqual({ bug_id: bug, revision: 2, resolution: "fixed", commit_hash: null });
  });

  it("never closes a refuted report, whether refuted before or by this call", () => {
    const refuted = report("refuted"), pending = report();
    refused(() => resolveBug(db, { ...args(refuted), ...judged }), { code: "BUG_NOT_VERIFIED" });
    refused(() => resolveBug(db, { ...args(pending), ...judged, verdict: "refuted" as never }), { code: "INVALID_ENUM", field: "verdict" });
  });

  it("requires the reasons that verify_bug requires", () => {
    const bug = report();
    refused(() => resolveBug(db, { ...args(bug), verdict: "confirmed", verdict_rationale: "Read it." }), { code: "INVALID_VERDICT" });
    refused(() => resolveBug(db, { ...args(bug), ...judged, counter_evidence: "  " }), { code: "INVALID_VERDICT" });
    refused(() => resolveBug(db, { ...args(bug), verdict_rationale: "Read it.", counter_evidence: "Looked." }), { code: "INVALID_VERDICT_METADATA" });
    refused(() => resolveBug(db, args(bug)), { code: "BUG_NOT_VERIFIED", message: expect.stringContaining("add verdict (confirmed or partial), verdict_rationale and counter_evidence") });
  });

  it("keeps no verdict when the closure fails", () => {
    const bug = report(), root = report();
    refused(() => resolveBug(db, { ...args(bug), ...judged, resolution: "wont_fix", resolution_reason: " " }), {});
    refused(() => resolveBug(db, { ...args(bug), ...judged, work_patch: {} }), { code: "EMPTY_CHANGE_SET" });
    refused(() => resolveBug(db, { ...args(bug, 2), ...judged }), { code: "REVISION_CONFLICT" });
    const expected_evidence_counts = { notes: 0, attachments: 0 };
    appendBugNote(db, { ledger_id: ledgerId, bug_id: bug, text: "This was seen again.", actor_id: "other" });
    refused(() => resolveBug(db, { ...args(bug), ...judged, expected_evidence_counts }), { code: "EVIDENCE_CHANGED" });
    markDuplicate(db, { ledger_id: ledgerId, bug_id: bug, canonical_bug_ref: { ledger_id: ledgerId, bug_id: root }, expected_revision: 1, expected_target_revision: 1, actor_id: "x" });
    refused(() => resolveBug(db, { ...args(bug, 2), ...judged }), { code: "FORCE_REQUIRED" });
    // An audited correction can leave a pending bug in a closed ledger.
    resolveBug(db, { ...args(root), ...judged });
    closeLedgerIntent(db, { ledger_id: ledgerId });
    correctBug(db, { ledger_id: ledgerId, bug_id: root, actor_id: "editor", override_reason: "Judge it again", expected_revision: 2, changes: { verdict: "pending", resolution: "open" } });
    refused(() => resolveBug(db, { ...args(root, 3), ...judged }), { code: "LEDGER_CLOSED" });
  });

  it("does not repeat the verdict when a lost reply is retried", () => {
    const bug = report(), call = { ...args(bug), ...judged };
    resolveBug(db, call);
    refused(() => resolveBug(db, call), { code: "REVISION_CONFLICT" });
  });

  it("advances the revision when only the verdict is new", () => {
    // correct_bug can take the verdict off a closed bug.
    const bug = report("confirmed");
    resolveBug(db, args(bug));
    correctBug(db, { ledger_id: ledgerId, bug_id: bug, actor_id: "editor", override_reason: "Judge it again", expected_revision: 2, changes: { verdict: "pending" } });
    expect(resolveBug(db, { ...args(bug, 3), ...judged })).toMatchObject({ revision: 4, verdict: "confirmed", resolution: "fixed" });
  });
});

it("offers the fields over MCP and explains an incomplete or misnamed group", async () => {
  const bug = report();
  db.close();
  const client = new Client({ name: "resolve-with-verdict", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: directory, LEDGER_DB: join(directory, "ledger.db") } }));
  try {
    const call = async (extra: Record<string, unknown>) =>
      await client.callTool({ name: "resolve_bug", arguments: { ...args(bug), ...extra } }) as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
    const { counter_evidence, ...partial } = judged;
    const missing = await call(partial);
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("Missing: counter_evidence.");
    expect(missing.content[0].text).toContain("if the bug already has a verdict");
    const misnamed = await call({ verdict: "confirmed", rationale: "Read it.", counter_evidence });
    expect(misnamed.content[0].text).toContain('"rationale": use verdict_rationale.');
    expect((await call({ ...judged, counter_evidence: " " })).content[0].text).toContain("counter_evidence arrived blank");
    const refuted = await call({ ...judged, verdict: "refuted" });
    expect(refuted.isError).toBe(true);
    const done = await call(judged);
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ bug_id: bug, revision: 2, verdict: "confirmed", resolution: "fixed" });
  } finally {
    await client.close();
    db = openDb(join(directory, "ledger.db"));
  }
}, 30_000);
