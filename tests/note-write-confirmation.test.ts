import { afterEach, beforeEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb } from "../src/db.js";

let work: string, client: Client, ledger_id: string, bug_id: string;
type Noted = { note_id: string; length: number; hash: string; noted: true };
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  expect(result.isError, result.content[0].text).not.toBe(true);
  return result.structuredContent as T;
}
const direct = <T>(fn: (db: ReturnType<typeof openDb>) => T): T => { const db = openDb(join(work, "l.db")); try { return fn(db); } finally { db.close(); } };

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-note-confirm-")));
  mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "one\n");
  client = new Client({ name: "note-confirm", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: work, LEDGER_DB: join(work, "l.db") } }));
  ledger_id = (await call<{ ledger_id: string }>("create_ledger", { project_key: "p", repo_path: join(work, "repo"), name: "n" })).ledger_id;
  bug_id = (await call<{ bug_id: string }>("report_bug", { ledger_id, actor_id: "a", model: "m", title: "t", code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "s", severity: "low", confidence: "high",
    categories: ["logic_bug"], location: { path: "a.ts", start_line: 1 } })).bug_id;
});
afterEach(async () => { await client.close(); rmSync(work, { recursive: true, force: true }); });

it.each([["plain", "seen again"], ["escaped", 'say "no"\n\tC:\\tmp'], ["outside the BMP", "caf\u00e9 \ud83d\ude00"]])("append_bug_note confirms %s text with the reader's own length and hash", async (_name, text) => {
  const noted = await call<Noted>("append_bug_note", { ledger_id, bug_id, actor_id: "a", text });
  // An independent digest of the documented form, then the reader that callers used for this check.
  expect(noted.hash).toBe(createHash("sha256").update(JSON.stringify(text), "utf8").digest("hex"));
  expect(noted.length).toBe(text.length);
  expect(await call("read_bug_note", { note_id: noted.note_id, max_chars: 2 })).toMatchObject({ length: noted.length, hash: noted.hash });
});

it("reports what the database holds, not what the caller sent", async () => {
  // A trigger stands in for any difference between the argument and the stored row.
  direct(db => db.exec("CREATE TRIGGER shorten AFTER INSERT ON bug_notes BEGIN UPDATE bug_notes SET text='cut' WHERE note_id=NEW.note_id; END"));
  const noted = await call<Noted>("append_bug_note", { ledger_id, bug_id, actor_id: "a", text: "the whole text" });
  expect(noted.length).toBe(3);
});

it("an exact retry confirms the same note once, and the saved receipt keeps its shape", async () => {
  const args = { ledger_id, bug_id, actor_id: "a", text: "retry me", request_id: "r-1" };
  const noted = await call<Noted>("append_bug_note", args);
  expect(await call<Noted>("append_bug_note", args)).toEqual(noted);
  direct(db => {
    expect(db.prepare("SELECT count(*) AS n FROM bug_notes").get()).toEqual({ n: 1 });
    const saved = JSON.parse((db.prepare("SELECT result_json FROM operation_receipts WHERE operation='append_bug_note'").get() as { result_json: string }).result_json);
    expect(Object.keys(saved).sort()).toEqual(["bug_id", "ledger_id", "note_id", "noted"]);
  });
});
