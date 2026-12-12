import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { getBug, getBugsBatch, getBugsByReference } from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

type Attribution = { actor_id: string | null; at: string | null } | null;
type BugRead = { bug_id: string; verifier: Attribution; resolver: Attribution; self_verified: boolean;
  reporter: { actor_id: string; model: string | null } };
const oldTime = "2020-01-02T13:04:05.123+05:30", ledgerId = "L-legacy";
const cases = [
  { label: "both unknown", verifier: [null, null], resolver: [null, null], expectedVerifier: null, expectedResolver: null, self: false },
  { label: "actor only", verifier: ["finder", null], resolver: ["resolver", null],
    expectedVerifier: { actor_id: "finder", at: null }, expectedResolver: { actor_id: "resolver", at: null }, self: true },
  { label: "time only", verifier: [null, oldTime], resolver: [null, oldTime],
    expectedVerifier: { actor_id: null, at: oldTime }, expectedResolver: { actor_id: null, at: oldTime }, self: false },
  { label: "independent verifier and resolver components", verifier: ["finder", null], resolver: [null, oldTime],
    expectedVerifier: { actor_id: "finder", at: null }, expectedResolver: { actor_id: null, at: oldTime }, self: true },
  { label: "both complete", verifier: ["finder", oldTime], resolver: ["resolver", oldTime],
    expectedVerifier: { actor_id: "finder", at: oldTime }, expectedResolver: { actor_id: "resolver", at: oldTime }, self: true },
  { label: "empty actor only", verifier: ["", null], resolver: ["", null],
    expectedVerifier: { actor_id: "", at: null }, expectedResolver: { actor_id: "", at: null }, self: false },
  { label: "empty actor and known time", verifier: ["", oldTime], resolver: ["", oldTime],
    expectedVerifier: { actor_id: "", at: oldTime }, expectedResolver: { actor_id: "", at: oldTime }, self: false },
  { label: "whitespace actor", verifier: [" \t", oldTime], resolver: [" \t", oldTime],
    expectedVerifier: { actor_id: " \t", at: oldTime }, expectedResolver: { actor_id: " \t", at: oldTime }, self: false },
] as const;
let work: string, sourcePath: string, originalBytes: Buffer, database: string, db: Db;
let client: Client | undefined;
const bugId = (index: number) => `B-${String(index + 1).padStart(3, "0")}`;

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-partial-attribution-")));
  const repo = join(work, "project"); mkdirSync(repo);
  sourcePath = join(work, "source-v13.db"); database = join(work, "upgraded.db");
  const source = new Database(sourcePath);
  try {
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'legacy',?,'preserved attribution',?)")
      .run(ledgerId, repo, oldTime);
    const insert = source.prepare(`INSERT INTO bugs
      (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,
        reporter_actor,reporter_model,created_at,verdict,verifier_actor,verified_at,resolution,resolver_actor,resolved_at)
      VALUES(?,?,?,'path','invariant','failure','evidence',?,'fix','low','high','[]','finder','legacy-model',?,
        'confirmed',?,?,'fixed',?,?)`);
    for (const [index, entry] of cases.entries()) {
      insert.run(ledgerId, index + 1, entry.label, ' { "steps" : ["read"], "observed" : "bad", "expected" : "good" } ',
        oldTime, ...entry.verifier, ...entry.resolver);
      source.prepare(`INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt)
        VALUES(?,?,0,'fixture.ts',1,1,'original evidence')`).run(ledgerId, index + 1);
    }
  } finally { source.close(); }
  originalBytes = readFileSync(sourcePath);
  const copied = await copyUpgradeDb({ source: sourcePath, destination: database, writers_paused: true });
  expect(copied.source_version).toBe(13);
  expect(readFileSync(sourcePath)).toEqual(originalBytes);
  db = openDb(database, { initialize: false });
});
afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    if (db?.open) db.close();
    rmSync(work, { recursive: true, force: true });
  }
});
function stored() {
  return ["ledgers", "bugs", "bug_locations", "bug_events", "edit_log"].map(table => ({ table,
    rows: db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).raw().safeIntegers(true).all() }));
}
function check(record: BugRead, index: number) {
  const expected = cases[index];
  expect(record).toMatchObject({ bug_id: bugId(index), verifier: expected.expectedVerifier,
    resolver: expected.expectedResolver, self_verified: expected.self, reporter: { actor_id: "finder", model: "legacy-model" } });
}
async function connect() {
  client = new Client({ name: "partial-bug-attribution", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport);
}
async function call<T>(name: string, args: Record<string, unknown>) {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true); expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

describe("preserved partial bug attribution", () => {
  it.each(cases.map((entry, index) => [entry.label, index] as const))("source retains %s without guessing missing values", (_label, index) => {
    const before = stored();
    const record = getBug(db, { ledger_id: ledgerId, bug_id: bugId(index), check_files: false }) as unknown as BugRead;
    check(record, index);
    const selected = getBugsBatch(db, { ledger_id: ledgerId, bug_ids: [bugId(index)], check_files: false });
    check(selected.bugs[0] as unknown as BugRead, index);
    const qualified = getBugsByReference(db, { references: [{ ledger_id: ledgerId, bug_id: bugId(index) }], check_files: false });
    check(qualified.bugs[0] as unknown as BugRead, index);
    expect(stored()).toEqual(before); expect(readFileSync(sourcePath)).toEqual(originalBytes);
  });

  it("SDK reads every partial pair through full batch and qualified reads", async () => {
    await connect(); const before = stored();
    const result = await call<{ bugs: BugRead[]; omitted: string[] }>("get_bugs", {
      ledger_id: ledgerId, bug_ids: cases.map((_, index) => bugId(index)), check_files: false, include_excerpts: false });
    expect(result.bugs).toHaveLength(cases.length); expect(result.omitted).toEqual([]);
    result.bugs.forEach((record, index) => check(record, index));
    const qualified = await call<{ bugs: BugRead[]; errors: unknown[]; omitted: unknown[] }>("get_bugs_across_ledgers", {
      references: cases.map((_, index) => ({ ledger_id: ledgerId, bug_id: bugId(index) })), check_files: false, include_excerpts: false });
    expect(qualified.bugs).toHaveLength(cases.length); expect(qualified.errors).toEqual([]); expect(qualified.omitted).toEqual([]);
    qualified.bugs.forEach((record, index) => check(record, index));
    expect(stored()).toEqual(before); expect(readFileSync(sourcePath)).toEqual(originalBytes);
  });
});
