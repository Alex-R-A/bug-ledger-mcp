import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { createLedger } from "../src/ops.js";
import { reportBug } from "../src/workflow.js";

const PEER = "Peer title that a blind reviewer must not see";
let directory: string, db: Db, ledger: string;
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-blind-review-")));
  writeFileSync(join(directory, "app.ts"), "one\ntwo\nthree\n");
  db = openDb(join(directory, "ledger.db"));
  ledger = createLedger(db, { project_key: "p", repo_path: directory, name: "one" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const args = (title: string, extra: { blind_review?: boolean; request_id?: string } = {}) => ({
  ledger_id: ledger, title, location: { path: "app.ts", start_line: 1 }, code_path: "c", invariant: "i", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "s", severity: "low", confidence: "high",
  categories: ["logic_bug"], actor_id: "finder", model: "synthetic/blind-review/1", ...extra,
});
type Reply = { bug_id: string; existing_bugs_on_same_file: { title: string }[]; existing_bugs_on_same_file_total: number };
const file = (title: string, extra: Parameters<typeof args>[1] = {}) => reportBug(db, args(title, extra)) as Reply;

// One path returns the reply at once, the other saves it for a retry first.
it.each([undefined, "key-1"])("keeps peers' reports out of the reply and gives their number (request_id %s)", request_id => {
  file(PEER); file("Second peer");
  const reply = file("Mine", { blind_review: true, request_id });
  expect(reply).toMatchObject({ existing_bugs_on_same_file: [], existing_bugs_on_same_file_total: 2 });
  expect(JSON.stringify(reply)).not.toContain("eer");
  // Control: the next caller, without the flag, sees all three.
  expect(file("Next").existing_bugs_on_same_file.map(bug => bug.title)).toEqual([PEER, "Second peer", "Mine"]);
});

it("stores the same report as without the flag", () => {
  const row = (reply: Reply) => {
    const seq = Number(reply.bug_id.match(/\d+$/)![0]);
    const { uid: _uid, bug_seq: _bugSeq, seq: _seq, created_at: _created, public_id: _public, ...rest } =
      db.prepare("SELECT * FROM bugs WHERE ledger_id=? AND seq=?").get(ledger, seq) as Record<string, unknown>;
    return rest;
  };
  const plain = row(file("Same")), blind = row(file("Same", { blind_review: true }));
  expect(Object.keys(plain).filter(key => plain[key] !== blind[key])).toEqual([]);
});

it("does not hand out the list on a retry, with or without the flag", () => {
  file(PEER);
  const first = file("Mine", { blind_review: true, request_id: "key-1" });
  expect(file("Mine", { blind_review: true, request_id: "key-1" })).toEqual(first);
  let error: unknown;
  try { file("Mine", { request_id: "key-1" }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ code: "REQUEST_ID_CONFLICT" });
  expect(JSON.stringify(error) + String(error)).not.toContain(PEER);
});

it("treats false as omitted, in the reply and in the saved request", () => {
  file(PEER);
  const first = file("Mine", { request_id: "key-1" });
  expect(first.existing_bugs_on_same_file.map(bug => bug.title)).toEqual([PEER]);
  expect(file("Mine", { blind_review: false, request_id: "key-1" })).toEqual(first);
});

it("is offered over MCP, and no part of the answer names a peer's report", async () => {
  file(PEER);
  db.close();
  const client = new Client({ name: "blind-review", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: directory, LEDGER_DB: join(directory, "ledger.db") } }));
  try {
    const reply = await client.callTool({ name: "report_bug", arguments: args("Mine", { blind_review: true }) });
    expect(reply.isError).toBeFalsy();
    expect(reply.structuredContent).toMatchObject({ existing_bugs_on_same_file: [], existing_bugs_on_same_file_total: 1 });
    expect(JSON.stringify(reply)).not.toContain(PEER);
    expect(JSON.stringify(await client.callTool({ name: "report_bug", arguments: args("Next") }))).toContain(PEER);
  } finally {
    await client.close();
    db = openDb(join(directory, "ledger.db"));
  }
}, 30_000);
