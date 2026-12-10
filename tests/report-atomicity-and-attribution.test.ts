import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { closeBug, createLedger } from "../src/ops.js";
import { reportBug, resolveBug } from "../src/workflow.js";

let work: string, project: string, database: string, db: Db, ledgerId: string, client: Client | undefined;
const require = createRequire(import.meta.url);

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-report-atomicity-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  database = join(work, "ledger.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "atomic-report", repo_path: project, name: "fixture", bug_prefix: "ATOMIC" }).ledger_id;
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; vi.restoreAllMocks(); vi.useRealTimers(); if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});
function reportArgs() {
  return {
    ledger_id: ledgerId, title: "atomic report fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/atomic-report/1", verdict: "confirmed" as const,
    verdict_rationale: "Read the expression.", counter_evidence: "No alternate behavior found.",
  };
}
function state() {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all() }));
}
function attribution() {
  return db.prepare("SELECT resolver_actor,resolved_at,resolution,commit_hash,resolution_reason,revision FROM bugs WHERE ledger_id=? AND seq=1")
    .get(ledgerId) as { resolver_actor: string | null; resolved_at: string | null; resolution: string; commit_hash: string | null; resolution_reason: string | null; revision: number };
}
function resolveArgs(actor_id: string, expected_revision: number) {
  return { ledger_id: ledgerId, bug_id: "B-ATOMIC-001", actor_id, expected_revision, resolution: "already_fixed" as const };
}

describe("report transaction covers database-dependent response construction", () => {
  it.each(["hint-page", "hint-total", "new-public-id", "hint-public-id"])("rolls back an inserted report when %s fails, then safely accepts a complete retry", site => {
    reportBug(db, reportArgs()); const before = state();
    const prepare = db.prepare.bind(db); let matchingIdReads = 0, injections = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
      const hintPage = /SELECT DISTINCT b\.seq, b\.title/.test(sql);
      const hintTotal = /SELECT COUNT\(\*\) AS c FROM \(\s+SELECT DISTINCT b\.seq/.test(sql);
      const publicId = sql === "SELECT public_id FROM bugs WHERE ledger_id=? AND seq=?";
      if (publicId) matchingIdReads++;
      if ((site === "hint-page" && hintPage) || (site === "hint-total" && hintTotal)
        || (site === "new-public-id" && publicId && matchingIdReads === 1)
        || (site === "hint-public-id" && publicId && matchingIdReads === 2)) {
        injections++; expect(db.inTransaction).toBe(true);
        expect(prepare("SELECT COUNT(*) AS n FROM bugs").get()).toEqual({ n: 2 });
        throw new Database.SqliteError("controlled response-read failure", "SQLITE_BUSY");
      }
      return prepare(sql);
    });
    expect(() => reportBug(db, reportArgs())).toThrowError(expect.objectContaining({ code: "SQLITE_BUSY" }));
    expect(injections).toBe(1); spy.mockRestore(); expect(state()).toEqual(before); expect(db.inTransaction).toBe(false);
    expect(reportBug(db, reportArgs())).toMatchObject({
      bug_id: "B-ATOMIC-002", revision: 1,
      existing_bugs_on_same_file: [{ bug_id: "B-ATOMIC-001", verdict: "confirmed", resolution: "open" }],
      existing_bugs_on_same_file_total: 1,
    });
    expect(db.prepare("SELECT seq FROM bugs ORDER BY seq").all()).toEqual([{ seq: 1 }, { seq: 2 }]);
  });

  it("keeps every SQL statement after insertion inside the transaction and retains IDs and hints", () => {
    reportBug(db, reportArgs()); const prepare = db.prepare.bind(db); let inserted = false, responseReads = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("INSERT INTO bugs")) inserted = true;
      if (inserted) { expect(db.inTransaction).toBe(true); if (/\bSELECT\b/.test(sql)) responseReads++; }
      return prepare(sql);
    });
    const result = reportBug(db, reportArgs()); spy.mockRestore();
    expect(responseReads).toBeGreaterThanOrEqual(4); expect(result.bug_id).toBe("B-ATOMIC-002");
    expect(result.existing_bugs_on_same_file).toEqual([{ bug_id: "B-ATOMIC-001", title: reportArgs().title, verdict: "confirmed", resolution: "open" }]);
    expect(db.inTransaction).toBe(false);
  });
});

describe("resolution metadata retains original attribution", () => {
  it.each(["commit-hash", "reason", "both"])("preserves resolver and time on a %s addition by another actor without force", kind => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-01-01T10:00:00Z");
    reportBug(db, reportArgs()); resolveBug(db, resolveArgs("original-resolver", 1));
    const original = attribution(); expect(original).toMatchObject({ resolver_actor: "original-resolver", resolved_at: "2026-01-01T10:00:00.000Z", revision: 2, commit_hash: null });
    const previousEdits = (db.prepare("SELECT COUNT(*) AS n FROM edit_log").get() as { n: number }).n;
    vi.setSystemTime("2026-01-02T11:00:00Z");
    const metadata = { ...(kind !== "reason" ? { commit_hash: "later-discovered-hash" } : {}), ...(kind !== "commit-hash" ? { resolution_reason: "Already repaired before this audit." } : {}) };
    expect(resolveBug(db, { ...resolveArgs("metadata-editor", 2), ...metadata })).toMatchObject({ revision: 3 });
    expect(attribution()).toEqual({ ...original, ...metadata, revision: 3 });
    const changes = db.prepare("SELECT actor,field FROM edit_log ORDER BY rowid").all().slice(previousEdits);
    expect(changes).toEqual(Object.keys(metadata).map(field => ({ actor: "metadata-editor", field })));
    const before = state(); expect(resolveBug(db, { ...resolveArgs("third-actor", 3), ...metadata })).toMatchObject({ revision: 3 }); expect(state()).toEqual(before);
  });

  it("records the actor and time of a real disposition transition", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-01-01T10:00:00Z");
    reportBug(db, reportArgs()); closeBug(db, { ...resolveArgs("original-resolver", 1) });
    vi.setSystemTime("2026-01-02T11:00:00Z");
    closeBug(db, { ...resolveArgs("disposition-editor", 1), resolution: "wont_fix", resolution_reason: "Recorded product decision.", force: true, reason: "Administrative correction." });
    expect(attribution()).toMatchObject({ resolver_actor: "disposition-editor", resolved_at: "2026-01-02T11:00:00.000Z", resolution: "wont_fix" });
  });

  it("preserves missing legacy attribution rather than inventing a resolver on metadata edits", () => {
    reportBug(db, reportArgs()); resolveBug(db, resolveArgs("original-resolver", 1));
    db.prepare("UPDATE bugs SET resolver_actor=NULL,resolved_at=NULL WHERE ledger_id=?").run(ledgerId);
    resolveBug(db, { ...resolveArgs("metadata-editor", 2), commit_hash: "later-hash" });
    expect(attribution()).toMatchObject({ resolver_actor: null, resolved_at: null, commit_hash: "later-hash", revision: 3 });
  });
});

async function connect(preload?: string) {
  client = new Client({ name: "report-atomicity-contract", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [...(preload ? ["--import", preload] : []), resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport); await client.listTools();
}

describe("SDK report retry and attribution", () => {
  it.each([false, true])("files once and returns valid hints around a legacy BLOB title (keyed=%s)", async keyed => {
    reportBug(db, reportArgs());
    reportBug(db, { ...reportArgs(), title: "Valid prior hint" });
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=? AND seq=1").run(Buffer.from([0xff, 0x00]), ledgerId);
    await connect();
    const args = { ...reportArgs(), ...(keyed ? { request_id: "same-file-hint" } : {}) };
    const reply = await client!.callTool({ name: "report_bug", arguments: args });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(reply.structuredContent).toMatchObject({ bug_id: "B-ATOMIC-003", existing_bugs_on_same_file_total: 2,
      existing_bugs_on_same_file: [{ bug_id: "B-ATOMIC-002", title: "Valid prior hint" }] });
    if (keyed) expect((await client!.callTool({ name: "report_bug", arguments: args })).structuredContent).toEqual(reply.structuredContent);
    expect(db.prepare("SELECT seq FROM bugs ORDER BY seq").pluck().all()).toEqual([1, 2, 3]);
    expect(db.prepare("SELECT typeof(title) FROM bugs WHERE ledger_id=? AND seq=1").pluck().get(ledgerId)).toBe("blob");
  });

  it("returns a retryable error without saving a bug when a response hint read fails", async () => {
    const marker = join(work, "inject-next-hint"), preload = join(work, "inject-hint.mjs");
    writeFileSync(preload, `import {createRequire} from "node:module";
import {existsSync,rmSync} from "node:fs";
const require=createRequire(import.meta.url), Database=require(${JSON.stringify(require.resolve("better-sqlite3"))});
const original=Database.prototype.prepare, marker=${JSON.stringify(marker)};
Database.prototype.prepare=function(sql) {
  if (/SELECT DISTINCT b\\.seq, b\\.title/.test(sql) && existsSync(marker)) {
    rmSync(marker);
    throw new Database.SqliteError("controlled response-read failure","SQLITE_BUSY");
  }
  return Reflect.apply(original,this,[sql]);
};
`);
    await connect(preload); const before = state(); writeFileSync(marker, "inject");
    const result = await client!.callTool({ name: "report_bug", arguments: reportArgs() });
    expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
    if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "SQLITE_BUSY", retry: "after_delay" }); expect(state()).toEqual(before);
    const retry = await client!.callTool({ name: "report_bug", arguments: reportArgs() });
    expect(retry.isError).not.toBe(true); expect(retry.structuredContent).toMatchObject({ bug_id: "B-ATOMIC-001", revision: 1 });
    expect(db.prepare("SELECT seq FROM bugs").all()).toEqual([{ seq: 1 }]);
  });

  it("keeps the original resolver when the public resolve tool adds a missing commit hash", async () => {
    await connect();
    expect((await client!.callTool({ name: "report_bug", arguments: reportArgs() })).isError).not.toBe(true);
    expect((await client!.callTool({ name: "resolve_bug", arguments: resolveArgs("original-resolver", 1) })).isError).not.toBe(true);
    const original = attribution(); expect(original).toMatchObject({ resolver_actor: "original-resolver", commit_hash: null, revision: 2 }); expect(original.resolved_at).not.toBeNull();
    const result = await client!.callTool({ name: "resolve_bug", arguments: { ...resolveArgs("metadata-editor", 2), commit_hash: "later-discovered-hash" } });
    expect(result.isError).not.toBe(true); expect(result.structuredContent).toMatchObject({ revision: 3, commit_hash: "later-discovered-hash" });
    expect(attribution()).toEqual({ ...original, commit_hash: "later-discovered-hash", revision: 3 });
    expect(db.prepare("SELECT actor,field FROM edit_log ORDER BY rowid DESC LIMIT 1").get()).toEqual({ actor: "metadata-editor", field: "commit_hash" });
  });
});
