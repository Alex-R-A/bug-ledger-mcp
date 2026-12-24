import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string, client: Client, list_id: string;
async function add(data: unknown): Promise<{ isError?: boolean; content: { text: string }[] }> {
  return await client.callTool({ name: "add_list_item", arguments: { list_id, actor_id: "a", content: "c", data } }) as { isError?: boolean; content: { text: string }[] };
}
beforeAll(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-json-refusals-"))); mkdirSync(join(work, "repo"));
  client = new Client({ name: "json-refusals", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: work, LEDGER_DB: join(work, "l.db") } }));
  const made = await client.callTool({ name: "create_ledger", arguments: { project_key: "p", repo_path: join(work, "repo"), name: "n" } }) as unknown as { structuredContent: { ledger_id: string } };
  const list = await client.callTool({ name: "create_list", arguments: { ledger_id: made.structuredContent.ledger_id, name: "w", actor_id: "a" } }) as unknown as { structuredContent: { list_id: string } };
  list_id = list.structuredContent.list_id;
});
afterAll(async () => { await client.close(); rmSync(work, { recursive: true, force: true }); });

// {"a":"..."} adds 8 characters around the text.
const sized = (length: number) => ({ a: "y".repeat(length - 8) });
let nested: unknown = 1;
for (let i = 0; i < 257; i++) nested = [nested];

it("gives the actual size and the limit, and accepts exactly the limit", async () => {
  expect(JSON.stringify(sized(40_000))).toHaveLength(40_000);
  expect((await add(sized(40_000))).isError).not.toBe(true);
  const { isError, content: [{ text }] } = await add(sized(40_001));
  expect(isError).toBe(true);
  expect(text).toContain("40001"); expect(text).toContain("limit is 40000"); expect(text).toContain("add_attachment");
});

it.each([["nesting", nested, /256 levels/], ["an unsafe integer", { n: 2 ** 60 }, /number that cannot be stored exactly/]])("names %s and no other rule", async (_name, data, rule) => {
  const { isError, content: [{ text }] } = await add(data);
  expect(isError).toBe(true); expect(text).toMatch(rule); expect(text).toContain("at data");
  expect([/256 levels/, /cannot be stored exactly/, /serialized/i].filter(other => other.test(text))).toHaveLength(1);
});
