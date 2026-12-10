import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, createLedger, editBug, getBug, getBugsBatch } from "../src/ops.js";
import { getBugs } from "../src/workflow.js";

let work: string, project: string, database: string, db: Db, ledgerId: string, ids: string[], client: Client | undefined;
type RecordData = { bug_id: string; locations: { drift: string; current_file_sha256: string | null; file_changed: boolean | null; reported_file_sha256: string | null; excerpt?: string; [key: string]: unknown }[]; [key: string]: unknown };

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-stored-bug-read-"))); project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "first line\nsecond line\n"); writeFileSync(join(project, "other.ts"), "other first\nother second\n");
  database = join(work, "ledger.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "stored-reads", repo_path: project, name: "fixture", bug_prefix: "READ" }).ledger_id;
  ids = Array.from({ length: 2 }, (_, index) => addBug(db, {
    ledger_id: ledgerId, title: `stored read ${index}`, location: { path: "app.ts", start_line: 1 }, additional_locations: [{ path: "other.ts", start_line: 2 }],
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "stored evidence", reproduction: { steps: ["Read."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Change.", severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["stored"],
    actor_id: "finder", model: "synthetic/stored-read/1", false_positive_risk: "Reviewed.", possible_duplicate_note: "None.",
  }).bug_id);
  for (const id of ids) {
    appendBugNote(db, { ledger_id: ledgerId, bug_id: id, actor_id: "reader", text: "stored note" });
    editBug(db, { ledger_id: ledgerId, bug_id: id, actor_id: "reader", evidence: "revised stored evidence" });
  }
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; vi.restoreAllMocks(); if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});
function storedOnly(record: RecordData) {
  return { ...record, locations: record.locations.map(location => ({ ...location, drift: "unavailable", current_file_sha256: null, file_changed: null })) };
}
function watchCurrentFiles() {
  const calls: string[] = [], originals: [object, string, PropertyDescriptor][] = [];
  const fstat = fs.fstatSync;
  const sources = [join(project, "app.ts"), join(project, "other.ts")]
    .filter(path => fs.existsSync(path)).map(path => ({ path, stat: fs.statSync(path, { bigint: true }) }));
  function wrap(target: object, key: string) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
    const original = descriptor.value as (...args: unknown[]) => unknown;
    const wrapped = Object.assign((...params: unknown[]) => {
      let path = params[0];
      if ((key === "readFileSync" || key === "readSync") && typeof path === "number") {
        const actual = fstat(path, { bigint: true });
        path = sources.find(({ stat }) => stat.dev === actual.dev && stat.ino === actual.ino)?.path;
      }
      if (typeof path === "string" && (path === project || path.startsWith(`${project}/`))) calls.push(key);
      return Reflect.apply(original, target, params);
    }, original);
    originals.push([target, key, descriptor]); Object.defineProperty(target, key, { ...descriptor, value: wrapped });
  }
  for (const key of ["existsSync", "statSync", "lstatSync", "readFileSync", "readSync", "realpathSync", "openSync", "accessSync", "readlinkSync"]) wrap(fs, key);
  wrap(fs.realpathSync, "native"); syncBuiltinESMExports();
  return { calls, restore() { for (const [target, key, descriptor] of originals.reverse()) Object.defineProperty(target, key, descriptor); syncBuiltinESMExports(); } };
}
function rows() { return ["bugs", "bug_locations", "bug_notes", "edit_log"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()); }

describe("stored-data-only bug reads", () => {
  it.each(["single-operation", "batch-operation", "single-workflow", "batch-workflow"])("%s returns all requested stored fields without any current-file I/O", mode => {
    const expected = ids.map(bug_id => storedOnly(getBug(db, { ledger_id: ledgerId, bug_id, include_history: true }) as RecordData));
    const before = rows(), watch = watchCurrentFiles();
    try {
      const options = { ledger_id: ledgerId, include_history: true, check_files: false };
      const actual = mode === "single-operation" ? [getBug(db, { ...options, bug_id: ids[0] })]
        : mode === "batch-operation" ? getBugsBatch(db, { ...options, bug_ids: ids }).bugs
          : getBugs(db, { ...options, bug_ids: mode === "single-workflow" ? [ids[0]] : ids }).bugs;
      expect(actual).toEqual(mode.startsWith("single") ? [expected[0]] : expected); expect(watch.calls).toEqual([]); expect(rows()).toEqual(before);
      // A normal read must reach these same hooks, otherwise the zero-call claim is not tested.
      expect(getBug(db, { ledger_id: ledgerId, bug_id: ids[0] })).toMatchObject({ locations: [{ drift: "unchanged", file_changed: false }, { drift: "unchanged", file_changed: false }] });
      expect(watch.calls).toContain("existsSync"); expect(watch.calls).toContain("statSync"); expect(watch.calls).toContain("readSync");
    } finally { watch.restore(); }
  });

  it.each([true, false])("keeps excerpt projection independent of current-file checks: include_excerpts=%s", include_excerpts => {
    rmSync(project, { recursive: true }); const watch = watchCurrentFiles();
    try {
      const result = getBugs(db, { ledger_id: ledgerId, bug_ids: ids, include_excerpts, include_notes: false, include_history: true, check_files: false });
      expect(result.bugs).toHaveLength(2); expect(watch.calls).toEqual([]);
      for (const record of result.bugs as RecordData[]) {
        expect(record).not.toHaveProperty("notes"); expect(record.history).toEqual([expect.objectContaining({ field: "evidence" })]);
        for (const location of record.locations) {
          expect(location).toMatchObject({ drift: "unavailable", current_file_sha256: null, file_changed: null, reported_file_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
          expect(Object.hasOwn(location, "excerpt")).toBe(include_excerpts);
        }
      }
    } finally { watch.restore(); }
  });

  it("retains budget and order behavior without accessing files, including minimum-size calculations", () => {
    const watch = watchCurrentFiles();
    try {
      const result = getBugsBatch(db, { ledger_id: ledgerId, bug_ids: [ids[1], ids[0]], max_chars: 1, check_files: false });
      expect(result.bugs.map(record => record.bug_id)).toEqual([ids[1]]); expect(result.omitted).toEqual([ids[0]]); expect(watch.calls).toEqual([]);
    } finally { watch.restore(); }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid direct batch max_chars=%s before any file reads", max_chars => {
    const before = rows(), watch = watchCurrentFiles();
    try {
      expect(() => getBugsBatch(db, { ledger_id: ledgerId, bug_ids: ids, max_chars, check_files: false }))
        .toThrowError(expect.objectContaining({ code: "INVALID_MAX_CHARS", field: "max_chars" }));
      expect(watch.calls).toEqual([]); expect(rows()).toEqual(before);
    } finally { watch.restore(); }
  });

  it.each([undefined, true])("continues checking current files with check_files=%s", check_files => {
    const changed = "changed first line\nsecond line\n"; writeFileSync(join(project, "app.ts"), changed);
    const result = getBugs(db, { ledger_id: ledgerId, bug_ids: ids, check_files });
    for (const record of result.bugs as RecordData[]) expect(record.locations[0]).toMatchObject({ drift: "drifted", current_file_sha256: createHash("sha256").update(changed).digest("hex"), file_changed: true });
  });
});

async function connect(preload: string) {
  client = new Client({ name: "stored-bug-read-contract", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", preload, resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport); return client.listTools();
}
describe("SDK stored-data-only reads", () => {
  it("advertises the flag and reads single/batch stored data while current-file I/O is forbidden", async () => {
    const marker = join(work, "guard-active"), log = join(work, "current-file-calls.jsonl"), preload = join(work, "forbid-file-access.mjs");
    writeFileSync(log, ""); writeFileSync(preload, `import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const root=${JSON.stringify(project)}, marker=${JSON.stringify(marker)}, log=${JSON.stringify(log)};
const exists=fs.existsSync, append=fs.appendFileSync;
function wrap(target,key) {
 const original=target[key];
 target[key]=Object.assign(function(...args) {
  const path=args[0];
  if(typeof path==="string" && (path===root || path.startsWith(root+"/")) && exists(marker)) {
   append(log,JSON.stringify({method:key,path})+"\\n");
   throw Object.assign(new Error("current-file access forbidden by temporary test fixture"),{code:"EACCES"});
  }
  return Reflect.apply(original,target,args);
 },original);
}
for(const key of ["existsSync","statSync","lstatSync","readFileSync","realpathSync","openSync","accessSync","readlinkSync"]) wrap(fs,key);
wrap(fs.realpathSync,"native"); syncBuiltinESMExports();
`);
    const expected = ids.map(bug_id => storedOnly(getBug(db, { ledger_id: ledgerId, bug_id, include_history: true }) as RecordData));
    const tools = await connect(preload), tool = tools.tools.find(entry => entry.name === "get_bugs")!;
    expect(tool.inputSchema.properties?.check_files).toMatchObject({ type: "boolean", description: expect.stringContaining("Default true") });
    expect(tool.inputSchema.required).not.toContain("check_files");
    writeFileSync(marker, "guard"); const before = rows();
    for (const bug_ids of [[ids[0]], ids]) {
      const response = await client!.callTool({ name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids, check_files: false, include_history: true, max_chars: 100_000 } });
      expect(response.isError).not.toBe(true); expect(response.structuredContent).toEqual({ bugs: bug_ids.length === 1 ? [expected[0]] : expected, omitted: [] });
    }
    const projected = await client!.callTool({ name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids: ids, check_files: false, include_excerpts: false, include_notes: false } });
    expect(projected.isError).not.toBe(true);
    for (const record of (projected.structuredContent as { bugs: RecordData[] }).bugs) { expect(record).not.toHaveProperty("notes"); for (const location of record.locations) expect(location).not.toHaveProperty("excerpt"); }
    expect(fs.readFileSync(log, "utf8")).toBe(""); expect(rows()).toEqual(before);
    rmSync(marker); writeFileSync(join(project, "app.ts"), "changed first line\nsecond line\n");
    const normal = await client!.callTool({ name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids: [ids[0]] } });
    expect(normal.isError).not.toBe(true); expect((normal.structuredContent as { bugs: RecordData[] }).bugs[0].locations[0]).toMatchObject({ drift: "drifted", file_changed: true });
  });
});
