import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, createLedger } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";

type Row = Record<string, unknown>;
type Data = { outcomes?: Row[]; bugs?: Row[]; matches?: Row[]; attachments?: Row[]; max_bytes?: number; next_cursor?: string | null; [key: string]: unknown };
let work: string, project: string, database: string, db: Db, a: string, b: string, prefixed: string, client: Client | undefined;
const ref = (ledger_id: string, bug_id = "B-001") => ({ ledger_id, bug_id });
const attachmentBody = "PRIVATE attachment body \u6f22";
function finding(ledger_id: string, title: string) {
  return addBug(db, { ledger_id, title, location: { path: "app.ts", start_line: 1 }, code_path: "fixture", invariant: "zero", failure: "one", evidence: "PRIVATE bug evidence",
    reproduction: { steps: ["Read."], observed: "one", expected: "zero" }, smallest_safe_fix: "Change.", severity: "low", confidence: "high", categories: ["logic_bug"],
    tags: ["Pipeline"], actor_id: "finder" }).bug_id;
}
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-sdk-compact-"))); project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "synthetic fixture\n"); database = join(work, "ledger.db"); db = openDb(database);
  a = createLedger(db, { project_key: "sdk-compact", repo_path: project, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "sdk-compact", repo_path: project, name: "B" }).ledger_id;
  prefixed = createLedger(db, { project_key: "sdk-compact", repo_path: project, name: "prefixed", bug_prefix: "SDK" }).ledger_id;
  finding(a, "token parser fails"); finding(b, "token parser fails"); finding(prefixed, "prefix context bug");
  addAttachment(db, { ledger_id: a, bug_id: "B-001", name: "trace PLAN", content: attachmentBody, actor_id: "fixture" });
  addAttachment(db, { ledger_id: b, name: "plan continuation", content: "second body", actor_id: "fixture" });
  addAttachment(db, { ledger_id: b, name: "other name", content: "PLAN in body only", actor_id: "fixture" });
});
afterEach(async () => { try { await client?.close(); } finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); } });

async function connect(preload?: string) {
  client = new Client({ name: "discovery-compact-contract", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [...(preload ? ["--import", preload] : []), resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport);
  return client.listTools();
}
async function call(name: string, args: Record<string, unknown>): Promise<Data> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true); expect(result.structuredContent).toBeDefined();
  const data = result.structuredContent as Data; expect(result.content).toEqual([{ type: "text", text: JSON.stringify(data) }]);
  if (typeof data.max_bytes === "number") { expect(data.budget_scope).toBe("result_data"); expect(Buffer.byteLength(JSON.stringify(data), "utf8")).toBeLessThanOrEqual(data.max_bytes); }
  return data;
}
async function error(name: string, args: Record<string, unknown>): Promise<Row> {
  const result = await client!.callTool({ name, arguments: args }); expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected text error.");
  try { return JSON.parse(result.content[0].text) as Row; } catch { return { text: result.content[0].text }; }
}

describe("discovery and compact tool contracts through the real SDK", () => {
  it("returns the healthy draft-search prefix without reading a corrupt lower-ranked tail", async () => {
    const context = createLedger(db, { project_key: "tail-cutoff", repo_path: project, name: "bounded" }).ledger_id;
    for (let index = 0; index < 3; index++) finding(context, "release checkpoint");
    await connect();
    const args = { ledger_id: context, title: "release checkpoint", threshold: 1, limit: 3 };
    const full = await call("find_similar_to_draft", { ...args, max_bytes: 12000 });
    let budget = 1000;
    for (let index = 0; index < 3; index++) {
      budget = Buffer.byteLength(JSON.stringify({ ...full, max_bytes: budget, returned: 1, truncated: true, matches: [full.matches![0]] }), "utf8");
    }
    const valid = await call("find_similar_to_draft", { ...args, max_bytes: budget });
    expect(valid).toMatchObject({ total: 3, returned: 1, matches: [{ bug_id: "B-001" }] });
    db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=? AND seq=3").run(context);
    expect(await call("find_similar_to_draft", { ...args, max_bytes: budget })).toEqual(valid);
    expect(await error("find_similar_to_draft", { ...args, max_bytes: 12000 }))
      .toMatchObject({ code: "INVALID_STORED_DATA", field: "revision" });
  });

  it("advertises strict object output schemas and all new inputs", async () => {
    const listing = await connect();
    for (const name of ["get_compact_bugs", "find_similar_to_bug", "search_attachments", "search_bugs"]) {
      const tool = listing.tools.find(entry => entry.name === name)!; expect(tool).toBeDefined();
      expect(tool.outputSchema).toMatchObject({ type: "object", additionalProperties: false }); expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    const search = listing.tools.find(entry => entry.name === "search_bugs")!;
    for (const field of ["view", "fields", "max_bytes", "severity", "verdict", "actionable_only"]) expect(search.inputSchema.properties).toHaveProperty(field);
  });
  it("preserves repeated exact positions, qualified identity and contextual errors", async () => {
    await connect(); const before = db.serialize();
    const result = await call("get_compact_bugs", { references: [ref(b), ref(a), ref(b, " b1 "), ref("L-missing"), ref(prefixed)], fields: ["title"] });
    expect(result.outcomes).toEqual([
      { kind: "record", input_index: 0, ...ref(b), revision: 1, title: "token parser fails" },
      { kind: "record", input_index: 1, ...ref(a), revision: 1, title: "token parser fails" },
      { kind: "record", input_index: 2, ...ref(b), revision: 1, title: "token parser fails" },
      { kind: "lookup_error", input_index: 3, code: "LEDGER_NOT_FOUND" }, { kind: "lookup_error", input_index: 4, code: "INVALID_BUG_ID" },
    ]); expect(result.next_cursor).toBeNull(); expect(db.serialize()).toEqual(before);
  });
  it("validates compact search while preserving the default summary response", async () => {
    db.prepare("UPDATE bugs SET severity='high',verdict='confirmed',assigned_to='owner',work_state='review' WHERE ledger_id=?").run(a);
    db.prepare("UPDATE bugs SET verdict='refuted' WHERE ledger_id=?").run(b); await connect();
    const result = await call("search_bugs", { ledger_ids: [a, b], view: " COMPACT ", fields: ["title", "assigned_to"], severity: "HIGH", verdict: "confirmed", actionable_only: true });
    expect(result).toMatchObject({ view: "compact", total: 1, returned: 1, max_bytes: 16_384,
      bugs: [{ kind: "record", ...ref(a), revision: 1, title: "token parser fails", assigned_to: "owner" }] });
    expect(result.bugs![0]).not.toHaveProperty("evidence");
    const summary = await call("search_bugs", { ledger_ids: [a] });
    expect(summary).not.toHaveProperty("view"); expect(summary).not.toHaveProperty("max_bytes"); expect(summary.bugs![0]).not.toHaveProperty("kind");
    expect(summary.bugs![0]).toMatchObject({ ...ref(a), title: "token parser fails", severity: "high", verdict: "confirmed", tags: ["pipeline"],
      assigned_to: "owner", work_state: "review", locations: [{ path: "app.ts", absolute_path: join(project, "app.ts"), primary: true, start_line: 1, end_line: 1 }] });
    expect(await call("search_bugs", { ledger_ids: [a], view: "summary" })).toEqual(summary);
  });
  it("preserves the effective compact projection across real MCP cursor pages", async () => {
    finding(a, "second compact result"); await connect();
    const args = { ledger_ids: [a], view: "compact", limit: 1 };
    const ten = ["title", "severity", "verdict", "resolution", "duplicate_of", "assigned_to", "work_state", "blocking_reason", "commit_hash", "locations"];
    const first = await call("search_bugs", args);
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(first.bugs![0]).toHaveProperty("actionable"); expect(first.bugs![0]).toHaveProperty("self_verified");
    const next = await call("search_bugs", { ...args, fields: [...ten, "actionable", "self_verified"], cursor: first.next_cursor });
    expect(next.bugs![0]).toHaveProperty("actionable"); expect(next.bugs![0]).toHaveProperty("self_verified");
    expect(await error("search_bugs", { ...args, fields: ten, cursor: first.next_cursor })).toMatchObject({ code: "CURSOR_MISMATCH" });
    const tenFirst = await call("search_bugs", { ...args, fields: ten });
    expect(await error("search_bugs", { ...args, cursor: tenFirst.next_cursor })).toMatchObject({ code: "CURSOR_MISMATCH" });
  });
  it("returns ranked seed candidates and metadata-only attachment name matches", async () => {
    await connect();
    const similar = await call("find_similar_to_bug", { ...ref(a), ledger_ids: [b], threshold: 1 });
    expect(similar).toMatchObject({ seed: { ...ref(a), revision: 1 }, mode: "title", total: 1, returned: 1, truncated: false,
      matches: [{ ...ref(b), revision: 1, score: 1, canonical_ref: ref(b), title: "token parser fails", why: { kind: "title_token_jaccard" } }] });
    const location = await call("find_similar_to_bug", { ...ref(a), ledger_ids: [b], mode: "location", threshold: 1 });
    expect(location.matches![0]).toMatchObject({ score: 1, why: { kind: "location_overlap", overlap_paths: [join(project, "app.ts")] } });
    const attachments = await call("search_attachments", { ledger_ids: [a, b], query: "PLAN" });
    expect(attachments.total).toBe(2); expect(attachments.attachments!.map(row => row.name).sort()).toEqual(["plan continuation", "trace PLAN"]);
    expect(JSON.stringify(attachments)).not.toContain("PRIVATE attachment body"); expect(attachments.attachments![0]).not.toHaveProperty("content");
    const owned = await call("search_attachments", { ledger_ids: [b, a], query: "plan", owner: { ledger_id: a, kind: " BUG ", record_id: "b1" } });
    expect(owned.total).toBe(1); expect(owned.attachments![0]).toMatchObject({ ledger_id: a, subject_kind: "bug", subject_id: "B-001",
      hash: createHash("sha256").update(attachmentBody).digest("hex"), byte_length: Buffer.byteLength(attachmentBody, "utf8") });
  });
  it("projects cross-ledger terminal roots outside search scope and follows a moved root", async () => {
    await connect(); const root = ref(prefixed, "B-SDK-001");
    await call("mark_duplicate", { ...ref(a), canonical_bug_ref: root, expected_revision: 1, expected_target_revision: 1, actor_id: "reviewer" });
    await call("mark_duplicate", { ...ref(b), canonical_bug_ref: ref(a), expected_revision: 1, expected_target_revision: 2, actor_id: "reviewer" });
    const projected = async (canonical: { ledger_id: string; bug_id: string }) => {
      const exact = await call("get_compact_bugs", { references: [ref(b), ref(a)], fields: ["duplicate_of"] });
      expect(exact.outcomes).toEqual([
        { kind: "record", input_index: 0, ...ref(b), revision: 2, duplicate_of: canonical },
        { kind: "record", input_index: 1, ...ref(a), revision: 2, duplicate_of: canonical },
      ]);
      const searched = await call("search_bugs", { ledger_ids: [b], view: "compact", fields: ["duplicate_of"] });
      expect(searched).toMatchObject({ total: 1, bugs: [{ kind: "record", ...ref(b), revision: 2, duplicate_of: canonical }] });
      const similar = await call("find_similar_to_bug", { ...ref(a), ledger_ids: [b], threshold: 1 });
      expect(similar).toMatchObject({ seed: { ...ref(a), revision: 2 }, total: 1, matches: [{ ...ref(b), revision: 2, canonical_ref: canonical, duplicate_of: canonical }] });
    };
    await projected(root);
    const moved = await call("move_bug", { ...root, target_ledger_id: a, expected_revision: 1, actor_id: "mover" });
    expect(moved).toMatchObject({ ledger_id: a, bug_id: root.bug_id, revision: 2 });
    await projected({ ledger_id: a, bug_id: root.bug_id });
  });
  it("bounds long metadata and errors, emits stubs, and continues exact positions", async () => {
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("\u6f22\"\\".repeat(5000), a); await connect();
    const references = [ref(a), ref("L-missing"), ref(b), ref(prefixed)], indexes: number[] = []; let cursor: string | undefined;
    for (let count = 0; count < references.length; count++) {
      const page = await call("get_compact_bugs", { references, fields: ["title"], max_bytes: 500, cursor });
      if (count === 0) expect(page.outcomes![0]).toMatchObject({ kind: "truncated", input_index: 0 });
      indexes.push(...page.outcomes!.map(row => row.input_index as number));
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(indexes).toEqual([0, 1, 2, 3]);
    const search = await call("search_bugs", { ledger_ids: [a], view: "compact", fields: ["title"], max_bytes: 400 });
    expect(search.bugs).toEqual([{ kind: "truncated", ...ref(a), revision: 1 }]);
    expect(await error("get_compact_bugs", { references: [ref(a)], max_bytes: 1 })).toMatchObject({ code: "BUDGET_TOO_SMALL" });
  });
  it("validates similarity and attachment stubs against advertised schemas", async () => {
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("token parser fails ".repeat(1000), b);
    db.prepare("UPDATE attachments SET name=? WHERE ledger_id=? AND subject_kind='bug'").run(`plan ${"x".repeat(20_000)}`, a); await connect();
    const similar = await call("find_similar_to_bug", { ...ref(a), ledger_ids: [b], threshold: 1, max_bytes: 650 });
    expect(similar.matches![0]).toEqual({ ...ref(b), revision: 1, score: 1, canonical_ref: ref(b), truncated: true }); expect(similar.truncated).toBe(true);
    const attachments = await call("search_attachments", { ledger_ids: [a], query: "plan", max_bytes: 650 });
    expect(attachments.attachments![0]).toMatchObject({ truncated: true, ledger_id: a, subject_kind: "bug", subject_id: "B-001", hash: createHash("sha256").update(attachmentBody).digest("hex") });
    expect(attachments.attachments![0]).not.toHaveProperty("name");
  });
  it("reports moved locators and selected corruption as the correct error class", async () => {
    moveBug(db, { ...ref(prefixed, "B-SDK-001"), target_ledger_id: a, expected_revision: 1, actor_id: "mover" }); await connect();
    const moved = await call("get_compact_bugs", { references: [ref(prefixed, "B-SDK-001"), ref(b, "B-SDK-001")] });
    expect(moved.outcomes).toEqual([
      { kind: "lookup_error", input_index: 0, code: "BUG_MOVED", current_ledger_id: a, current_bug_id: "B-SDK-001" },
      { kind: "lookup_error", input_index: 1, code: "BUG_WRONG_LEDGER", current_ledger_id: a, current_bug_id: "B-SDK-001" },
    ]);
    db.prepare("UPDATE bugs SET tags='bad',reproduction='bad',categories='bad' WHERE ledger_id=? AND seq=1").run(a);
    expect((await call("get_compact_bugs", { references: [ref(a)], fields: [] })).outcomes![0]).toMatchObject({ kind: "record", revision: 1 });
    expect(await error("get_compact_bugs", { references: [ref(b), ref(a)], fields: ["tags"] })).toMatchObject({ code: "INVALID_JSON_ARRAY" });
  });
  it("rejects invalid SDK shapes and compact-only arguments in the summary view", async () => {
    await connect();
    expect(await call("search_bugs", { ledger_ids: [a], fields: [] })).toEqual(
      await call("search_bugs", { ledger_ids: [a], view: "compact", fields: [] }));
    for (const args of [{ ledger_ids: [a], view: "summary", fields: [] }, { ledger_ids: [a], view: "summary", max_bytes: 500 },
      { ledger_ids: [a], view: "compact", fields: ["evidence"] }, { ledger_ids: [a], view: "compact", max_bytes: 0 }]) await error("search_bugs", args);
    for (const args of [{ references: [ref(a)], max_bytes: 1048577 }, { references: [ref(a)], fields: ["notes"] },
      { references: [ref(a), ref("L-missing", "B-0")] }, { references: Array.from({ length: 101 }, () => ref(a)) }]) await error("get_compact_bugs", args);
    await error("find_similar_to_bug", { ...ref(a) }); await error("search_attachments", { query: "plan" });
    expect(await error("search_attachments", { ledger_ids: [b], query: "plan", owner: { ledger_id: a, kind: "bug", record_id: "B-001" } })).toMatchObject({ code: "ATTACHMENT_OWNER_MISMATCH" });
  });
  it("never accesses current source files during compact exact reads", async () => {
    const marker = join(work, "guard-active"), log = join(work, "source-calls.jsonl"), preload = join(work, "guard-source.mjs"); writeFileSync(log, "");
    writeFileSync(preload, `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const root=${JSON.stringify(project)},marker=${JSON.stringify(marker)},log=${JSON.stringify(log)};
const exists=fs.existsSync,append=fs.appendFileSync;
function wrap(target,key){const original=target[key];target[key]=Object.assign(function(...args){const path=args[0];if(typeof path==='string'&&(path===root||path.startsWith(root+'/'))&&exists(marker)){append(log,JSON.stringify({method:key})+'\\n');throw Object.assign(new Error('synthetic source guard'),{code:'EACCES'});}return Reflect.apply(original,target,args);},original);}
for(const key of ['existsSync','statSync','lstatSync','readFileSync','realpathSync','openSync','accessSync','readlinkSync'])wrap(fs,key);
wrap(fs.realpathSync,'native');syncBuiltinESMExports();
`);
    await connect(preload); writeFileSync(marker, "active");
    expect((await call("get_compact_bugs", { references: [ref(a), ref(b)] })).outcomes).toHaveLength(2); expect(readFileSync(log, "utf8")).toBe("");
    await client!.callTool({ name: "get_bugs", arguments: { ledger_id: a, bug_ids: ["B-001"] } });
    expect(readFileSync(log, "utf8")).not.toBe("");
  });
});
