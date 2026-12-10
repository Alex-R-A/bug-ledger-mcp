import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import { addBug, appendBugNote, closeBug, closeLedger, createLedger, getBug, getBugsBatch, listAttachments } from "../src/ops.js";
import { correctBug, verifyBug } from "../src/workflow.js";
import { moveBug, searchTasks } from "../src/extended-ops.js";
import { LedgerError } from "../src/util.js";

let work: string, project: string, database: string, db: Db, client: Client | undefined;
let owner: string, other: string, bugId: string;
const missing = "L-does-not-exist";
type Result = Awaited<ReturnType<Client["callTool"]>>;

function reportArgs(ledger_id = owner) {
  return {
    ledger_id, title: "ledger precedence fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "fixture", model: "synthetic/ledger-precedence/1",
  };
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-error-precedence-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  database = join(work, "ledger.db"); db = openDb(database);
  owner = createLedger(db, { project_key: "precedence", repo_path: project, name: "owner", bug_prefix: "KNOWN" }).ledger_id;
  other = createLedger(db, { project_key: "precedence", repo_path: project, name: "other", bug_prefix: "OTHER" }).ledger_id;
  bugId = addBug(db, reportArgs()).bug_id;
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; vi.restoreAllMocks(); if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function state() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all());
}

function verify(ledger_id: string, bug_id: string, expected_revision = 1) {
  return verifyBug(db, { ledger_id, bug_id, expected_revision, actor_id: "fixture", verdict: "confirmed",
    rationale: "fixture", counter_evidence: "fixture" });
}

function attempts(ledger_id: string, bug_id: string) {
  return [
    () => getBug(db, { ledger_id, bug_id }),
    () => getBugsBatch(db, { ledger_id, bug_ids: [bug_id] }),
    () => verify(ledger_id, bug_id),
    () => correctBug(db, { ledger_id, bug_id, expected_revision: 1, actor_id: "fixture", override_reason: "fixture", changes: { title: "must not persist" } }),
    () => appendBugNote(db, { ledger_id, bug_id, actor_id: "fixture", text: "must not append" }),
    () => listAttachments(db, { ledger_id, bug_id }),
    () => closeBug(db, { ledger_id, bug_id, actor_id: "fixture", resolution: "fixed" }),
  ];
}

describe("source ledger error precedence", () => {
  it.each(["known", "absent-prefixed", "legacy"])("rejects an unknown ledger before resolving a %s reference", kind => {
    const reference = kind === "known" ? bugId : kind === "legacy" ? "B-999" : "B-ABSENT-999";
    const before = state(), version = db.pragma("data_version", { simple: true });
    for (const attempt of attempts(missing, reference)) expect(attempt).toThrowError(expect.objectContaining({
      code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh",
    }));
    expect(state()).toEqual(before); expect(db.pragma("data_version", { simple: true })).toBe(version);
  });

  it.each(["missing", "truncated"])("provides complete-ID recovery for a %s task-search ledger", kind => {
    const ledgerId = kind === "missing" ? missing : owner.slice(0, -1);
    const before = state();
    let caught: unknown;
    try { searchTasks(db, { ledger_ids: [ledgerId] }); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(LedgerError);
    expect((caught as LedgerError).toPayload()).toEqual({
      code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh",
      error: "Ledger not found. Use find_ledgers to recover and copy the complete ledger_id.",
    });
    expect(state()).toEqual(before); expect(db.inTransaction).toBe(false);
  });

  it.each(["canonical", "lowercase"])("retains wrong-ledger and missing-bug recovery for a %s prefixed ID", kind => {
    const before = state();
    const reference = kind === "canonical" ? bugId : bugId.toLowerCase();
    for (const attempt of attempts(other, reference)) {
      let caught: unknown;
      try { attempt(); }
      catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(LedgerError);
      expect((caught as LedgerError).toPayload()).toEqual({
        code: "BUG_WRONG_LEDGER", field: "ledger_id", retry: "after_refresh",
        error: "The prefixed bug id belongs to a different ledger. Check the returned current_ledger_id and current_bug_id, then refresh the record before deciding whether to retry.",
        current_ledger_id: owner, current_bug_id: bugId,
      });
      expect(state()).toEqual(before); expect(db.inTransaction).toBe(false);
    }
    for (const attempt of attempts(owner, "B-ABSENT-999")) expect(attempt).toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND" }));
    expect(state()).toEqual(before);
  });

  it("retains moved-address recovery even when the old source ledger is closed", () => {
    moveBug(db, { ledger_id: owner, bug_id: bugId, target_ledger_id: other, expected_revision: 1, actor_id: "fixture" });
    closeLedger(db, { ledger_id: owner });
    const before = state();
    for (const attempt of attempts(owner, bugId)) expect(attempt).toThrowError(expect.objectContaining({
      code: "BUG_MOVED", extra: expect.objectContaining({ current_ledger_id: other }),
    }));
    expect(state()).toEqual(before);
  });

  it("preserves closed-ledger rejection and forced administrative correction", () => {
    verifyBug(db, { ledger_id: owner, bug_id: bugId, expected_revision: 1, actor_id: "fixture", verdict: "refuted", rationale: "fixture", counter_evidence: "fixture" });
    closeLedger(db, { ledger_id: owner }); const before = state();
    expect(() => verify(owner, bugId, 2)).toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(() => appendBugNote(db, { ledger_id: owner, bug_id: bugId, actor_id: "fixture", text: "must not append" }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(() => closeBug(db, { ledger_id: owner, bug_id: bugId, actor_id: "fixture", resolution: "fixed" }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_CLOSED" }));
    expect(state()).toEqual(before);
    expect(correctBug(db, { ledger_id: owner, bug_id: bugId, expected_revision: 2, actor_id: "fixture", override_reason: "administrative correction",
      changes: { title: "corrected while closed" } })).toMatchObject({ revision: 3, changed: ["title"] });
    expect(getBug(db, { ledger_id: owner, bug_id: bugId })).toMatchObject({ title: "corrected while closed" });
  });

  it.each([
    { kind: "prefixed", seal: false }, { kind: "prefixed", seal: true },
    { kind: "legacy", seal: false }, { kind: "legacy", seal: true },
  ])("resolves a $kind close address after an intervening move, old ledger sealed=$seal", ({ kind, seal }) => {
    const source = kind === "prefixed" ? owner
      : createLedger(db, { project_key: "precedence", repo_path: project, name: "legacy source" }).ledger_id;
    const reference = kind === "prefixed" ? bugId : addBug(db, reportArgs(source)).bug_id;
    const bystander = addBug(db, reportArgs(other)).bug_id;
    const writer = openDb(database);
    try {
      const realTransaction = db.transaction.bind(db);
      let boundaries = 0, afterMove: ReturnType<typeof state> | undefined, movedId: string | undefined;
      vi.spyOn(db, "transaction").mockImplementation(fn => {
        const transaction = realTransaction(fn);
        return Object.assign((...params: unknown[]) => Reflect.apply(transaction, db, params), {
          default: transaction.default, deferred: transaction.deferred, exclusive: transaction.exclusive,
          immediate: (...params: unknown[]) => {
            expect(db.inTransaction).toBe(false);
            expect(writer.inTransaction).toBe(false);
            expect(boundaries++).toBe(0);
            // Interleave a real commit immediately before the reader's real
            // BEGIN IMMEDIATE; the old close path resolved its ID before here.
            movedId = moveBug(writer, { ledger_id: source, bug_id: reference, target_ledger_id: other,
              expected_revision: 1, actor_id: "mover" }).bug_id;
            if (seal) closeLedger(writer, { ledger_id: source });
            expect(writer.inTransaction).toBe(false);
            afterMove = state();
            return Reflect.apply(transaction.immediate, transaction, params);
          },
        });
      });
      expect(() => closeBug(db, { ledger_id: source, bug_id: reference, actor_id: "closer", resolution: "fixed", commit_hash: "must not persist" }))
        .toThrowError(expect.objectContaining({ code: "BUG_MOVED", field: "bug_id", retry: "after_refresh",
          extra: expect.objectContaining({ current_ledger_id: other }) }));
      expect(boundaries).toBe(1); expect(afterMove).toBeDefined(); expect(movedId).toBeDefined();
      expect(state()).toEqual(afterMove);
      expect(db.inTransaction).toBe(false);
      for (const currentId of [bystander, movedId!]) expect(getBug(db, { ledger_id: other, bug_id: currentId, check_files: false }))
        .toMatchObject({ resolution: "open", commit_hash: null, resolver: null });
    } finally { writer.close(); }
  });

  it("closes the requested current bug while leaving another ledger's record untouched", () => {
    const bystander = addBug(db, reportArgs(other)).bug_id;
    const original = getBug(db, { ledger_id: other, bug_id: bystander, check_files: false });
    expect(closeBug(db, { ledger_id: owner, bug_id: bugId, actor_id: "closer", resolution: "fixed", commit_hash: "verified-fix" }))
      .toEqual({ bug_id: bugId, resolution: "fixed", commit_hash: "verified-fix" });
    expect(getBug(db, { ledger_id: owner, bug_id: bugId, check_files: false }))
      .toMatchObject({ resolution: "fixed", commit_hash: "verified-fix", resolver: { actor_id: "closer" } });
    expect(getBug(db, { ledger_id: other, bug_id: bystander, check_files: false })).toEqual(original);
    expect(db.inTransaction).toBe(false);
  });

  it("validates the ledger once for a full 100-ID batch", () => {
    const ids = [bugId, ...Array.from({ length: 99 }, () => addBug(db, reportArgs()).bug_id)];
    const before = state(), prepare = vi.spyOn(db, "prepare");
    const result = getBugsBatch(db, { ledger_id: owner, bug_ids: ids, max_chars: 1, include_excerpts: false, include_notes: false });
    expect(result.bugs.map(bug => bug.bug_id)).toEqual([ids[0]]); expect(result.omitted).toEqual(ids.slice(1));
    expect(prepare.mock.calls.filter(([sql]) => /\bFROM\s+ledgers\b/i.test(sql))).toHaveLength(1);
    prepare.mockRestore(); expect(state()).toEqual(before);
  });
});

async function connect() {
  client = new Client({ name: "ledger-precedence-contract", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport); await client.listTools();
}

function error(result: Result) {
  expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined(); expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text);
}

function publicCalls(ledger_id: string, bug_id: string): { name: string; arguments: Record<string, unknown> }[] {
  const base = { ledger_id, bug_id, expected_revision: 1, actor_id: "fixture" };
  return [
    { name: "get_bugs", arguments: { ledger_id, bug_ids: [bug_id] } },
    { name: "verify_bug", arguments: { ...base, verdict: "confirmed", rationale: "fixture", counter_evidence: "fixture" } },
    { name: "append_bug_note", arguments: { ledger_id, bug_id, actor_id: "fixture", text: "must not append" } },
    { name: "list_attachments", arguments: { ledger_id, bug_id } },
    { name: "correct_bug", arguments: { ...base, override_reason: "fixture", changes: { title: "must not persist" } } },
    { name: "set_bug_work", arguments: { ...base, work_state: "must not persist" } },
    { name: "resolve_bug", arguments: { ...base, resolution: "wont_fix", resolution_reason: "fixture" } },
    { name: "reopen_bug", arguments: { ...base, reason: "fixture" } },
    { name: "mark_duplicate", arguments: { ...base, canonical_bug_ref: { ledger_id: owner, bug_id: bugId }, expected_target_revision: 1 } },
  ];
}

describe("SDK ledger error precedence", () => {
  it.each(["legacy", "prefixed"])("provides executable missing-%s-ID recovery that includes hidden refuted findings", async kind => {
    const ledgerId = kind === "legacy"
      ? createLedger(db, { project_key: "precedence", repo_path: project, name: "legacy" }).ledger_id
      : owner;
    const existingId = kind === "legacy" ? addBug(db, reportArgs(ledgerId)).bug_id : bugId;
    verifyBug(db, { ledger_id: ledgerId, bug_id: existingId, expected_revision: 1, actor_id: "reviewer",
      verdict: "refuted", rationale: "fixture", counter_evidence: "fixture" });
    await connect();
    const before = state();
    const filtered = await client!.callTool({ name: "list_bugs", arguments: { ledger_id: ledgerId } });
    expect(filtered.structuredContent).toMatchObject({ total: 0, bugs: [] });
    const payload = error(await client!.callTool({ name: "get_bugs", arguments: {
      ledger_id: ledgerId, bug_ids: [kind === "legacy" ? "B-999" : "B-ABSENT-999"], check_files: false,
    } }));
    expect(payload).toMatchObject({ code: "BUG_NOT_FOUND", field: "bug_id", retry: "after_refresh",
      suggested_tools: ["list_bugs"], example: { tool: "list_bugs", arguments: { ledger_id: ledgerId, actionable_only: false } } });
    const recovered = await client!.callTool({ name: payload.example.tool, arguments: payload.example.arguments });
    expect(recovered.isError).not.toBe(true);
    expect(recovered.structuredContent).toMatchObject({ total: 1, bugs: [expect.objectContaining({ bug_id: existingId, verdict: "refuted" })] });
    expect(state()).toEqual(before);
  });

  it.each(["known", "absent-prefixed", "legacy"])("returns a structured unknown-ledger error for a %s reference", async kind => {
    await connect(); const reference = kind === "known" ? bugId : kind === "legacy" ? "B-999" : "B-ABSENT-999";
    const before = state(), version = db.pragma("data_version", { simple: true });
    for (const call of publicCalls(missing, reference)) expect(error(await client!.callTool(call))).toMatchObject({
      code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh", suggested_tools: ["create_ledger", "find_ledgers"],
    });
    expect(state()).toEqual(before); expect(db.pragma("data_version", { simple: true })).toBe(version);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });
});
