import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Names agents really sent, checked against the registered schemas: a renamed
// parameter must break these rather than leave a hint pointing at nothing.
let work: string, client: Client, accepted: Map<string, string[]>;
beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "ledger-guessed-names-"));
  client = new Client({ name: "guessed-names", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: work, LEDGER_DB: join(work, "l.db") } }));
  accepted = new Map((await client.listTools()).tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]));
});
afterAll(async () => { await client.close(); rmSync(work, { recursive: true, force: true }); });
async function refusal(name: string, key: string): Promise<string> {
  const result = await client.callTool({ name, arguments: { [key]: "x" } }) as { isError?: boolean; content: { text: string }[] };
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

it.each([
  ["verify_bug", "reason", "rationale"], ["resolve_bug", "reason", "resolution_reason"], ["correct_bug", "reason", "override_reason"],
  ["append_bug_note", "note", "text"], ["append_task_note", "note", "text"], ["search_bugs", "reporter", "reporter_actor"],
  ["hotspots", "limit", "top"], ["find_similar_titles", "limit", "top"], ["tag_cloud", "top", "limit"],
  ["list_bug_notes", "max_chars", "max_chars_per_note"], ["read_bug_fields", "max_chars", "max_chars_per_field"],
])("%s: %s points to %s, which the tool accepts", async (tool, guess, name) => {
  expect(await refusal(tool, guess)).toContain(`"${guess}": use ${name}.`);
  expect(accepted.get(tool)).toContain(name); expect(accepted.get(tool)).not.toContain(guess);
});

it.each(["get_compact_bugs", "get_bugs_across_ledgers"])("%s: bug_ids shows the shape of references", async tool => {
  expect(await refusal(tool, "bug_ids")).toContain('"references":[{"ledger_id":"L-...","bug_id":"B-..."}]');
});

it("does not offer that shape where references needs a kind", async () => {
  expect(await refusal("search_prior_work", "bug_ids")).not.toContain('"references":[{');
});

it("does not turn a note on a resolution into another field", async () => {
  // resolve_bug has no free note. Guessing resolution_reason would record something the caller did not mean.
  expect(await refusal("resolve_bug", "note")).toContain('"note" is not accepted.');
});
