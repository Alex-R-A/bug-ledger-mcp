import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { openDb } from "../src/db.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Real server over stdio: the schemas, not only the functions, must accept project_key.
let work: string, client: Client, first: string, second: string, other: string;
type Prior = { project_key?: string; ledger_ids?: string[]; ledger_count?: number; closed_ledger_ids: string[]; total: number;
  results: { ledger_id: string; record_id: string }[]; next_cursor: string | null };
type Tasks = { total: number; tasks: { ledger_id: string; content: string }[]; next_cursor: string | null };

async function raw(name: string, args: Record<string, unknown>) {
  return await client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
}
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await raw(name, args);
  expect(result.isError, result.content[0].text).not.toBe(true);
  return result.structuredContent as T;
}
async function refused(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await raw(name, args);
  expect(result.isError).toBe(true);
  return result.content[0].text;
}
async function ledger(project_key: string, name: string) {
  const { ledger_id } = await call<{ ledger_id: string }>("create_ledger", { project_key, repo_path: join(work, "repo"), name });
  await call("report_bug", { ledger_id, actor_id: "a", model: "m", title: `receipt lost in ${name}`, code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "s", severity: "low", confidence: "high",
    categories: ["logic_bug"], location: { path: "a.ts", start_line: 1 } });
  const { list_id } = await call<{ list_id: string }>("create_list", { ledger_id, name: "work", actor_id: "a" });
  await call("add_list_item", { list_id, actor_id: "a", content: `receipt task in ${name}` });
  return ledger_id;
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-project-scope-")));
  mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "one\n");
  client = new Client({ name: "project-scope", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: work, LEDGER_DB: join(work, "l.db") } }));
  first = await ledger("shop", "first"); second = await ledger("shop", "second"); other = await ledger("bank", "other");
  // Closing through the tool requires finished work, which would change what the searches must find.
  const db = openDb(join(work, "l.db")); db.prepare("UPDATE ledgers SET status='closed' WHERE id=?").run(second); db.close();
});
afterEach(async () => { await client.close(); rmSync(work, { recursive: true, force: true }); });

it("search_prior_work by project_key finds exactly what the project's ledger_ids find, closed ledgers included", async () => {
  const byKey = await call<Prior>("search_prior_work", { project_key: "shop", questions: ["receipt"] });
  const byIds = await call<Prior>("search_prior_work", { ledger_ids: [first, second], questions: ["receipt"] });
  expect(byKey.total).toBe(4);
  expect(byKey.results).toEqual(byIds.results);
  expect(byKey.results.map(r => r.ledger_id)).not.toContain(other);
  expect(byKey.closed_ledger_ids).toEqual([second]);
  // The ID list is what a caller avoids by naming the project, so it must not come back.
  expect(byKey).toMatchObject({ project_key: "shop", ledger_count: 2 });
  expect(byKey).not.toHaveProperty("ledger_ids");
  expect(byIds.ledger_ids).toEqual([first, second].sort());
});

it("pages a project search without losing or repeating a record, and keeps max_bytes", async () => {
  const seen: string[] = []; let cursor: string | null = null;
  do {
    const page: Prior = await call<Prior>("search_prior_work", { project_key: "shop", questions: ["receipt"], limit: 1, max_bytes: 6000, ...(cursor ? { cursor } : {}) });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(6000);
    seen.push(...page.results.map(r => `${r.ledger_id}/${r.record_id}`)); cursor = page.next_cursor;
  } while (cursor && seen.length < 10);
  expect(seen).toHaveLength(4); expect(new Set(seen).size).toBe(4);
});

it("continues a project search after an unrelated ledger joins the project", async () => {
  const page = await call<Prior>("search_prior_work", { project_key: "shop", questions: ["receipt"], limit: 1 });
  await call("create_ledger", { project_key: "shop", repo_path: join(work, "repo"), name: "empty" });
  const next = await call<Prior>("search_prior_work", { project_key: "shop", questions: ["receipt"], limit: 1, cursor: page.next_cursor });
  expect(next.results[0].record_id).not.toBe(page.results[0].record_id);
  expect(next.ledger_count).toBe(3);
});

it("a cursor from one project is refused for another", async () => {
  const page = await call<Prior>("search_prior_work", { project_key: "shop", questions: ["receipt"], limit: 1 });
  expect(await refused("search_prior_work", { project_key: "bank", questions: ["receipt"], limit: 1, cursor: page.next_cursor })).toContain("CURSOR_MISMATCH");
  const tasks = await call<Tasks>("search_tasks", { project_key: "shop", limit: 1 });
  expect(await refused("search_tasks", { project_key: "bank", limit: 1, cursor: tasks.next_cursor })).toContain("CURSOR_MISMATCH");
});

it("refuses an unknown project and a double selection by name", async () => {
  for (const name of ["search_prior_work", "search_tasks"]) {
    const extra = name === "search_prior_work" ? { questions: ["receipt"] } : {};
    const text = await refused(name, { project_key: "missing", ...extra });
    expect(text).toContain("PROJECT_NOT_FOUND"); expect(text).toContain("missing");
  }
  expect(await refused("search_prior_work", { project_key: "shop", ledger_ids: [first], questions: ["receipt"] })).toContain("not both");
});

it("search_tasks by project_key counts that project's tasks and combines with ledger_ids", async () => {
  const contents = async (args: Record<string, unknown>) => (await call<Tasks>("search_tasks", args)).tasks.map(t => t.content);
  expect(await contents({ project_key: "shop" })).toEqual(["receipt task in first", "receipt task in second"]);
  expect(await contents({ project_key: "shop", query: "receipt", max_bytes: 5000 })).toEqual(["receipt task in first", "receipt task in second"]);
  expect(await contents({ project_key: "shop", ledger_ids: [second, other] })).toEqual(["receipt task in second"]);
  expect(await contents({ project_key: "shop", ledger_ids: [other] })).toEqual([]);
});
