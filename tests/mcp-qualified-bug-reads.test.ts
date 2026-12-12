import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, createLedger } from "../src/ops.js";
import { verifyBug } from "../src/workflow.js";
import { moveBug } from "../src/extended-ops.js";

type Reference = { ledger_id: string; bug_id: string };
type BugRecord = Reference & {
  title: string; revision: number; invariant: string; failure: string; evidence: string;
  counter_evidence: string; smallest_safe_fix: string;
  locations: { excerpt?: string; drift: string; current_file_sha256: string | null; file_changed: boolean | null; reported_file_sha256: string | null }[];
  notes?: { text: string }[]; history?: { field: string }[]; [key: string]: unknown;
};
type Batch = { bugs: BugRecord[]; omitted: Reference[]; errors: (Reference & { code: string; error: string; retry: string; field?: string; current_ledger_id?: string; current_bug_id?: string })[] };
type Result = Awaited<ReturnType<Client["callTool"]>>;

let work: string, project: string, database: string, db: Db, a: string, b: string;
let first: Reference, second: Reference, client: Client | undefined;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-qualified-reads-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "first fixture line\nsecond fixture line\n");
  database = join(work, "ledger.db"); db = openDb(database);
  // Direct creation deliberately retains legacy short IDs in both ledgers.
  a = createLedger(db, { project_key: "qualified-reads", repo_path: project, name: "first legacy ledger" }).ledger_id;
  b = createLedger(db, { project_key: "qualified-reads", repo_path: project, name: "second legacy ledger" }).ledger_id;
  first = finding(a, "first"); second = finding(b, "second");
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function finding(ledger_id: string, name: string): Reference {
  const { bug_id } = addBug(db, {
    ledger_id, title: `${name} concrete finding`, location: { path: "app.ts", start_line: 1, end_line: 2 },
    code_path: `${name} execution path`, invariant: `${name} invariant`, failure: `${name} failure`, evidence: `${name} evidence`,
    reproduction: { steps: [`Read ${name}.`], observed: `${name} observed`, expected: `${name} expected` },
    smallest_safe_fix: `${name} minimum fix`, severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/qualified-reads/1", tags: ["pipeline"],
  });
  verifyBug(db, { ledger_id, bug_id, expected_revision: 1, actor_id: "reviewer", verdict: "confirmed",
    rationale: `${name} verified source`, counter_evidence: `${name} counter evidence` });
  appendBugNote(db, { ledger_id, bug_id, actor_id: "reader", text: `${name} retained note` });
  return { ledger_id, bug_id };
}

async function connect(preload?: string) {
  client = new Client({ name: "qualified-bug-read-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [...(preload ? ["--import", preload] : []), resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database },
  });
  transport.stderr?.on("data", () => {}); await client.connect(transport);
  // Cache actual success schemas so omitted fields and output mismatches cannot pass.
  return client.listTools();
}

async function read(references: Reference[], options: Record<string, unknown> = {}): Promise<Batch> {
  const result = await client!.callTool({ name: "get_bugs_across_ledgers", arguments: { references, ...options } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  const batch = result.structuredContent as Batch;
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(batch) }]);
  return batch;
}

function failure(result: Result) {
  expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected JSON text error");
  return JSON.parse(result.content[0].text);
}

function reference(record: Reference): Reference { return { ledger_id: record.ledger_id, bug_id: record.bug_id }; }

describe("qualified cross-ledger full bug reads through the real SDK", () => {
  it("returns two different B-001 records with full manager fields and a missing-reference error", async () => {
    expect(first.bug_id).toBe("B-001"); expect(second.bug_id).toBe("B-001");
    const tools = await connect(), tool = tools.tools.find(entry => entry.name === "get_bugs_across_ledgers");
    expect(tool).toBeDefined(); expect(tool!.outputSchema).toBeDefined();
    expect(tool!.inputSchema.properties).toHaveProperty("references");
    expect(tool!.inputSchema.properties).toHaveProperty("check_files");
    const unknown = { ledger_id: a, bug_id: "B-999" };
    const before = db.serialize(), dataVersion = db.pragma("data_version", { simple: true });
    const result = await read([second, unknown, first], { include_history: true });
    expect(result.bugs.map(reference)).toEqual([second, first]); expect(result.omitted).toEqual([]);
    expect(result.errors).toEqual([expect.objectContaining({ ...unknown, code: "BUG_NOT_FOUND", retry: "after_refresh", field: "bug_id" })]);
    for (const [index, name] of ["second", "first"].entries()) {
      expect(result.bugs[index]).toMatchObject({
        title: `${name} concrete finding`, invariant: `${name} invariant`, failure: `${name} failure`, evidence: `${name} evidence`,
        smallest_safe_fix: `${name} minimum fix`, counter_evidence: `${name} counter evidence`, revision: 2,
        code_path: `${name} execution path`, verdict: "confirmed", resolution: "open",
        reproduction: { steps: [`Read ${name}.`], observed: `${name} observed`, expected: `${name} expected` },
        reporter: { actor_id: "finder", model: "synthetic/qualified-reads/1" },
      });
      expect(result.bugs[index].notes).toEqual([expect.objectContaining({ text: `${name} retained note` })]);
      expect(result.bugs[index].history).toContainEqual(expect.objectContaining({ field: "verdict" }));
      expect(result.bugs[index].locations[0]).toMatchObject({ excerpt: "first fixture line\nsecond fixture line", drift: "unchanged", file_changed: false });
    }
    expect(db.serialize()).toEqual(before); expect(db.pragma("data_version", { simple: true })).toBe(dataVersion);
  });

  it("deduplicates normalized aliases in first-request order without merging equal short IDs across ledgers", async () => {
    await connect();
    const result = await read([second, first, { ledger_id: b, bug_id: "b1" }, first, second], { check_files: false });
    expect(result.bugs.map(reference)).toEqual([second, first]); expect(result.errors).toEqual([]); expect(result.omitted).toEqual([]);
    expect(result.bugs.map(record => record.title)).toEqual(["second concrete finding", "first concrete finding"]);
  });

  it("returns moved and wrong-ledger recovery as per-reference errors without redirecting either address", async () => {
    const prefixedLedger = createLedger(db, { project_key: "qualified-reads", repo_path: project, name: "prefixed", bug_prefix: "QUALIFIED-SDK" }).ledger_id;
    const prefixed = finding(prefixedLedger, "prefixed");
    const moved = moveBug(db, { ...first, target_ledger_id: b, expected_revision: 2, actor_id: "mover" });
    const current = { ledger_id: b, bug_id: moved.bug_id }, missingLedger = { ledger_id: "L-0000000000000000", bug_id: "B-001" };
    const wrong = { ledger_id: a, bug_id: prefixed.bug_id }, missingBug = { ledger_id: b, bug_id: "B-999" };
    await connect();
    const result = await read([first, second, missingLedger, wrong, current, missingBug], { check_files: false });
    expect(result.bugs.map(reference)).toEqual([second, current]); expect(result.omitted).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({ ...first, code: "BUG_MOVED", current_ledger_id: b, current_bug_id: current.bug_id, retry: "after_refresh" }),
      expect.objectContaining({ ...missingLedger, code: "LEDGER_NOT_FOUND" }),
      expect.objectContaining({ ...wrong, code: "BUG_WRONG_LEDGER", current_ledger_id: prefixedLedger, current_bug_id: prefixed.bug_id, retry: "after_refresh" }),
      expect.objectContaining({ ...missingBug, code: "BUG_NOT_FOUND" }),
    ]);
    expect(result.bugs[1]).toMatchObject({ title: "first concrete finding", revision: 3 });
  });

  it("shares one soft budget and retains qualified omissions plus errors after exhaustion", async () => {
    const third = finding(a, "third"), unknownBug = { ledger_id: a, bug_id: "B-999" };
    const firstMissing = { ledger_id: a, bug_id: "B-888" };
    const unknownLedger = { ledger_id: "L-0000000000000000", bug_id: "B-001" };
    await connect();
    const result = await read([firstMissing, second, first, unknownBug, third, unknownLedger], { max_chars: 1000, check_files: false, include_history: true });
    expect(result.bugs.map(reference)).toEqual([second]); expect(JSON.stringify(result.bugs[0]).length).toBeGreaterThan(1000);
    expect(result.omitted).toEqual([first, third]);
    expect(result.errors).toEqual([
      expect.objectContaining({ ...firstMissing, code: "BUG_NOT_FOUND" }),
      expect.objectContaining({ ...unknownBug, code: "BUG_NOT_FOUND" }), expect.objectContaining({ ...unknownLedger, code: "LEDGER_NOT_FOUND" }),
    ]);
    const resumed = await read(result.omitted, { check_files: false });
    expect(resumed.bugs.map(reference)).toEqual([first, third]); expect(resumed.omitted).toEqual([]); expect(resumed.errors).toEqual([]);
  });

  it("accepts 100 requested references and rejects malformed calls as whole-call errors", async () => {
    await connect();
    expect((await read(Array.from({ length: 100 }, () => first), { check_files: false })).bugs.map(reference)).toEqual([first]);
    for (const args of [
      { references: Array.from({ length: 101 }, () => first) }, { references: null },
      { references: [{ bug_id: "B-001" }] }, { references: [{ ledger_id: a, bug_id: "not-a-bug" }] },
      { references: [first], max_chars: 999 }, { references: [first], check_files: "false" },
    ]) {
      const result = await client!.callTool({ name: "get_bugs_across_ledgers", arguments: args });
      expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
    }
  });

  it("rejects corrupt stored JSON for the whole call instead of returning a partial success", async () => {
    await connect();
    db.prepare("UPDATE bugs SET reproduction=? WHERE ledger_id=? AND seq=1").run('{"PRIVATE_BROKEN_REPRODUCTION":', b);
    const before = db.serialize();
    const result = await client!.callTool({ name: "get_bugs_across_ledgers", arguments: { references: [first, second], check_files: false } });
    expect(failure(result)).toMatchObject({ code: "INVALID_JSON", field: "reproduction", ...second });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_BROKEN_REPRODUCTION"); expect(db.serialize()).toEqual(before);
  });

  it("rejects storage failures for the whole call rather than labelling them missing references", async () => {
    await connect();
    db.exec("DROP TABLE bug_notes");
    const before = db.serialize();
    const result = await client!.callTool({ name: "get_bugs_across_ledgers", arguments: { references: [first, second], check_files: false } });
    expect(failure(result)).toMatchObject({ code: "SQLITE_ERROR", retry: "never" });
    expect(db.serialize()).toEqual(before);
  });

  it("skips all current-file I/O when disabled while preserving requested stored fields and projections", async () => {
    const marker = join(work, "guard-active"), log = join(work, "current-file-calls.jsonl"), preload = join(work, "forbid-current-files.mjs");
    writeFileSync(log, "");
    writeFileSync(preload, `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const root=${JSON.stringify(project)}, marker=${JSON.stringify(marker)}, log=${JSON.stringify(log)};
const exists=fs.existsSync, append=fs.appendFileSync;
function wrap(target,key) {
 const original=target[key];
 target[key]=Object.assign(function(...args) {
  const path=args[0];
  if(typeof path==='string' && (path===root || path.startsWith(root+'/')) && exists(marker)) {
   append(log,JSON.stringify({method:key})+'\\n');
   throw Object.assign(new Error('current-file access forbidden by temporary fixture'),{code:'EACCES'});
  }
  return Reflect.apply(original,target,args);
 },original);
}
for(const key of ['existsSync','statSync','lstatSync','readFileSync','realpathSync','openSync','accessSync','readlinkSync']) wrap(fs,key);
wrap(fs.realpathSync,'native'); syncBuiltinESMExports();
`);
    await connect(preload); writeFileSync(marker, "active");
    const before = db.serialize();
    const result = await read([second, first], { check_files: false, include_history: true });
    expect(result.bugs.map(reference)).toEqual([second, first]);
    expect(result.bugs[0].notes).toEqual([expect.objectContaining({ text: "second retained note" })]);
    expect(result.bugs[0].history).toContainEqual(expect.objectContaining({ field: "verdict" }));
    for (const record of result.bugs) expect(record.locations[0]).toMatchObject({
      excerpt: "first fixture line\nsecond fixture line", drift: "unavailable", current_file_sha256: null, file_changed: null,
      reported_file_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const projected = await read([first, second], { check_files: false, include_notes: false, include_excerpts: false });
    for (const record of projected.bugs) {
      expect(record).not.toHaveProperty("notes"); expect(record).not.toHaveProperty("history");
      for (const location of record.locations) expect(location).not.toHaveProperty("excerpt");
    }
    expect(readFileSync(log, "utf8")).toBe(""); expect(db.serialize()).toEqual(before);
    // Positive control: the same hooks observe a default read, proving the guard is live.
    await client!.callTool({ name: "get_bugs_across_ledgers", arguments: { references: [first] } });
    expect(readFileSync(log, "utf8")).not.toBe("");
    rmSync(marker); writeFileSync(join(project, "app.ts"), "changed fixture line\nsecond fixture line\n");
    const checked = await read([first]);
    expect(checked.bugs[0].locations[0]).toMatchObject({ drift: "drifted", file_changed: true });
  });
});
