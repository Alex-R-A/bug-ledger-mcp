import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string, client: Client, ledger_id: string;
type Fields = { note_count: number; revision: number; max_bytes: number; outcomes: { kind: string; value?: string; note_count?: number }[] };
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  expect(result.isError, result.content[0].text).not.toBe(true);
  return result.structuredContent as T;
}
const report = async (title: string) => (await call<{ bug_id: string }>("report_bug", { ledger_id, actor_id: "a", model: "m", title, code_path: "c", invariant: "i", failure: "f",
  reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e".repeat(9000), smallest_safe_fix: "the first idea", severity: "low", confidence: "high",
  categories: ["logic_bug"], location: { path: "a.ts", start_line: 1 } })).bug_id;
const note = (bug_id: string, text: string) => call("append_bug_note", { ledger_id, bug_id, actor_id: "b", text });
const read = (bug_id: string, field_path: string[], extra = {}) => call<Fields>("read_bug_fields", { ledger_id, bug_id, selections: [{ field_path }], ...extra });

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-note-count-")));
  mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "one\n");
  client = new Client({ name: "note-count", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: work, LEDGER_DB: join(work, "l.db") } }));
  ledger_id = (await call<{ ledger_id: string }>("create_ledger", { project_key: "p", repo_path: join(work, "repo"), name: "n" })).ledger_id;
});
afterEach(async () => { await client.close(); rmSync(work, { recursive: true, force: true }); });

it("reports this bug's notes beside a field that a note corrects", async () => {
  const [first, second] = [await report("one"), await report("two")];
  const before = await read(first, ["smallest_safe_fix"]);
  expect(before.note_count).toBe(0);
  await note(first, "that fix is wrong"); await note(first, "use the lock"); await note(second, "unrelated");
  const after = await read(first, ["smallest_safe_fix"]);
  // Nothing else in the answer reveals the correction, which is why the count is there.
  expect(after).toEqual({ ...before, note_count: 2 });
  expect((await read(second, ["smallest_safe_fix"])).note_count).toBe(1);
});

it("counts notes when every selection fails, and agrees with a selected note", async () => {
  const bug_id = await report("one"); await note(bug_id, "n");
  const missing = await read(bug_id, ["reproduction", "absent"]);
  expect(missing.outcomes[0].kind).toBe("field_error"); expect(missing.note_count).toBe(1);
  const selected = await read(bug_id, ["notes", "0", "text"]);
  expect(selected.note_count).toBe(1); expect(selected.outcomes[0].note_count).toBe(1);
});

it("keeps the count inside the byte budget", async () => {
  const bug_id = await report("one"); await note(bug_id, "n");
  for (const max_bytes of [500, 501, 502, 600]) {
    const page = await read(bug_id, ["evidence"], { max_bytes });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(max_bytes);
    expect(page.outcomes[0].value!.length).toBeGreaterThan(0);
  }
});
