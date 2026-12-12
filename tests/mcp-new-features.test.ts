import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The SDK client validates every successful reply against the tool's advertised
// output schema, so each success below also proves that schema accepts it.
let work: string, repo: string, client: Client, ledger: string, list: string;
const source = Array.from({ length: 12 }, (_, index) => `export const value${index} = compute(${index});`);

beforeAll(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-wire-"))); repo = join(work, "repo"); mkdirSync(join(repo, "src"), { recursive: true });
  for (const name of ["a.ts", "b.ts"]) writeFileSync(join(repo, "src", name), source.join("\n") + "\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q"); git("add", "-A"); writeFileSync(join(repo, "src", "untracked.ts"), "1\n");
  client = new Client({ name: "wire", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: join(work, "l.db") } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport); await client.listTools();
  ledger = (await ok("create_ledger", { project_key: "wire", repo_path: repo, name: "audit" })).ledger_id as string;
  list = (await ok("create_list", { ledger_id: ledger, name: "tasks", actor_id: "a" })).list_id as string;
});
afterAll(async () => { await client?.close(); rmSync(work, { recursive: true, force: true }); });

type Reply = Record<string, unknown>;
async function ok(name: string, args: Reply): Promise<Reply> {
  const reply = await client.callTool({ name, arguments: args });
  expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
  return reply.structuredContent as Reply;
}
async function refused(name: string, args: Reply): Promise<string> {
  const reply = await client.callTool({ name, arguments: args });
  expect(reply.isError, `${name} accepted ${JSON.stringify(args)}`).toBe(true);
  return (reply.content as { text: string }[])[0].text;
}
let count = 0;
const report = (patch: Reply = {}): Reply => ({ ledger_id: ledger, title: `Failure ${++count}`, location: { path: "src/a.ts", start_line: 2, end_line: 4 },
  code_path: "c", invariant: "i", failure: "f", reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x",
  severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/wire/1", ...patch });
const file = async (patch: Reply = {}) => (await ok("report_bug", report(patch))).bug_id as string;

describe("new features through a running server", () => {
  it("adds several queue entries at once and returns a finished entry's result", async () => {
    const queue = (await ok("create_queue", { ledger_id: ledger, name: "jobs", mode: "fifo", actor_id: "boss" })).queue as Reply, queue_id = queue.queue_id;
    const base = { queue_id, request_id: "batch", actor_id: "boss" };
    const added = await ok("enqueue_queue_item", { ...base, items: [{ content: "one", data: { n: 1 } }, { content: "two" }] });
    expect(added).toMatchObject({ created: true, items: [{ sequence: 1 }, { sequence: 2 }] });
    expect(await ok("enqueue_queue_item", { ...base, items: [{ content: "one", data: { n: 1 } }, { content: "two" }] })).toEqual({ ...added, created: false });
    expect(await ok("enqueue_queue_item", { ...base, request_id: "single", content: "three" })).toMatchObject({ created: true, item: { content: "three", sequence: 3 } });
    expect(await refused("enqueue_queue_item", { ...base, request_id: "x", content: "c", items: [{ content: "d" }] })).toContain("Pass either items, or one entry");
    expect(await refused("enqueue_queue_item", { ...base, request_id: "x", data: 1, items: [{ content: "d" }] })).toContain("Pass either items, or one entry");
    expect(await refused("enqueue_queue_item", { ...base, request_id: "x" })).toContain("Provide content or reference");
    expect(await refused("enqueue_queue_item", { ...base, request_id: "x", items: [{ data: 1 }] })).toContain("Provide content or reference");
    await refused("enqueue_queue_item", { ...base, request_id: "x", items: [] });
    await refused("enqueue_queue_item", { ...base, request_id: "x", items: Array.from({ length: 201 }, () => ({ content: "c" })) });
    const taken = await ok("take_queue_item", { queue_id, request_id: "t", actor_id: "w" });
    const held = { queue_id, item_id: (taken.item as Reply).item_id, reservation_token: (taken.claim as Reply).reservation_token, actor_id: "w" };
    expect(await ok("finish_queue_item", { ...held, result: { bugs: ["B-001"] } })).toMatchObject({ changed: true, item: { result: { bugs: ["B-001"] } } });
    expect(await refused("finish_queue_item", { ...held, result: "other" })).toContain("RESULT_ALREADY_FINAL");
    expect(((await ok("list_queue_items", { queue_id })).items as Reply[]).map(entry => [entry.state, entry.result])).toEqual([["done", { bugs: ["B-001"] }], ["waiting", undefined], ["waiting", undefined]]);
  });

  it("edits a pending task and refuses an edit that names no change", async () => {
    const { item_id } = await ok("add_list_item", { list_id: list, content: "old", data: { step: 1 }, actor_id: "a" });
    const revision = async () => (await ok("get_list_item", { item_id })).list_revision;
    const task = { item_id, list_id: list, actor_id: "a" };
    expect(await ok("edit_task", { ...task, expected_list_revision: await revision(), content: "new" })).toMatchObject({ changed: ["content"] });
    expect(await ok("edit_task", { ...task, expected_list_revision: await revision(), data: null })).toMatchObject({ changed: ["data"] });
    expect((await ok("get_list_item", { item_id })).item).toMatchObject({ content: "new", data: null });
    expect(await refused("edit_task", { ...task, expected_list_revision: await revision() })).toContain("Pass content, data or both.");
    await refused("edit_task", { ...task, expected_list_revision: await revision(), content: "  " });
  });

  it("adds the files Git tracks, and explains conflicting or incomplete selections", async () => {
    expect(await ok("add_files", { actor_id: "a", ledger_id: ledger, all_tracked: true, dir: "src" })).toMatchObject({ added: 2 });
    const paths = ((await ok("list_files", { ledger_id: ledger })).files as Reply[]).map(entry => entry.path); expect(paths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(await refused("add_files", { actor_id: "a", ledger_id: ledger })).toContain("Pass either paths or all_tracked=true.");
    expect(await refused("add_files", { actor_id: "a", ledger_id: ledger, paths: ["src/a.ts"], all_tracked: true })).toContain("Pass either paths or all_tracked=true.");
    expect(await refused("add_files", { actor_id: "a", ledger_id: ledger, paths: ["src/a.ts"], dir: "src" })).toContain("dir requires all_tracked=true.");
    expect(await refused("add_files", { actor_id: "a", ledger_id: ledger, all_tracked: true, dir: ".." })).toContain("LOCATION_OUTSIDE_PROJECT");
  });

  it("searches several terms, filters by change time, and refuses contradictory searches", async () => {
    const first = await file({ title: "Zebra crossing fails" }), second = await file({ title: "Okapi leaks memory" });
    const found = await ok("search_bugs", { ledger_ids: [ledger], queries: ["zebra", "okapi", "absent"] });
    expect(found).toMatchObject({ total: 2, query_totals: [{ query: "zebra", total: 1 }, { query: "okapi", total: 1 }, { query: "absent", total: 0 }] });
    expect((found.bugs as Reply[]).map(entry => [entry.bug_id, entry.matched_queries])).toEqual(expect.arrayContaining([[first, ["zebra"]], [second, ["okapi"]]]));
    const past = await ok("search_bugs", { ledger_ids: [ledger], query: "zebra", changed_since: "2020-01-01T00:00:00Z" });
    expect(past.bugs).toMatchObject([{ bug_id: first, changes: ["filed"], last_changed_at: expect.any(String) as string }]);
    expect(await ok("search_bugs", { ledger_ids: [ledger], changed_since: "2100-01-01T00:00:00Z" })).toMatchObject({ total: 0 });
    expect(await refused("search_bugs", { query: "a", queries: ["b"] })).toContain("Pass either query or queries, not both.");
    expect(await refused("search_bugs", { whole_word: true })).toContain("whole_word=true requires query or queries.");
    expect(await refused("search_bugs", { max_bytes: 5000 })).toContain("max_bytes requires view=compact.");
    await refused("search_bugs", { queries: [] }); await refused("search_bugs", { queries: Array.from({ length: 51 }, (_, index) => `t${index}`) });
    await refused("search_bugs", { changed_since: "yesterday" });
  });

  it("shows a heatmap, finds moved code and points the bug at it", async () => {
    const bug_id = await file({ title: "Moves later", location: { path: "src/b.ts", start_line: 5, end_line: 6 } });
    const heat = await ok("hotspots", { project_key: "wire", group_by: "dir", actionable_only: false });
    expect(heat).toMatchObject({ ledgers: 1, top: expect.arrayContaining([expect.objectContaining({ dir: join(repo, "src") })]) as unknown });
    await refused("hotspots", { group_by: "file" });
    writeFileSync(join(repo, "src", "b.ts"), ["// one", "// two", "// three", ...source].join("\n") + "\n");
    const bugs = (await ok("get_bugs", { ledger_id: ledger, bug_ids: [bug_id] })).bugs as { revision: number; locations: Reply[] }[];
    expect(bugs[0].locations[0]).toMatchObject({ moved_to: { start_line: 8, end_line: 9 } });
    const target = { ledger_id: ledger, bug_id, actor_id: "a", expected_revision: bugs[0].revision, replace_primary: true };
    await refused("append_bug_locations", { ...target, locations: [{ path: "src/b.ts", start_line: 8 }, { path: "src/b.ts", start_line: 9 }] });
    expect(await ok("append_bug_locations", { ...target, locations: [{ path: "src/b.ts", start_line: 8, end_line: 9 }] })).toMatchObject({ previous_primary: { start_line: 5, end_line: 6 }, total_locations: 1 });
  });
});

describe("argument checks that only the server makes", () => {
  it("tells a caller which prose field arrived blank and how long the others were", async () => {
    const text = await refused("report_bug", report({ smallest_safe_fix: " ", evidence: "12345" }));
    expect(text).toContain("smallest_safe_fix arrived blank"); expect(text).toContain("evidence=5 chars"); expect(text).not.toContain("evidence arrived blank");
    const bug_id = await file();
    expect(await refused("verify_bug", { ledger_id: ledger, bug_id, verdict: "confirmed", rationale: "because", counter_evidence: "", actor_id: "r", expected_revision: 1 })).toContain("counter_evidence arrived blank (received lengths: rationale=7 chars, counter_evidence=0 chars)");
  });

  it("requires a complete opening verdict or none, naming what is missing", async () => {
    const text = await refused("report_bug", report({ verdict: "confirmed", counter_evidence: "c" }));
    expect(text).toContain("Supplied: verdict, counter_evidence. Missing: verdict_rationale.");
    expect(await ok("report_bug", report({ verdict: "CONFIRMED", verdict_rationale: "r", counter_evidence: "c" }))).toHaveProperty("bug_id");
  });

  it("keeps commit hashes and reasons with the outcomes they describe", async () => {
    const bug_id = await file(), base = { ledger_id: ledger, bug_id, actor_id: "a", expected_revision: 1 };
    expect(await refused("resolve_bug", { ...base, resolution: "wont_fix", resolution_reason: "r", commit_hash: "abc1234" })).toContain("commit_hash is not accepted when resolution is wont_fix.");
    expect(await refused("resolve_bug", { ...base, resolution: "fixed", commit_hash: "abc1234", resolution_reason: "r" })).toContain("resolution_reason is not accepted when resolution is fixed.");
    expect(await refused("resolve_bug", { ...base, resolution: "wont_fix" })).toContain("wont_fix requires resolution_reason.");
    expect((await ok("list_bugs", { ledger_id: ledger })).bugs).toEqual(expect.arrayContaining([expect.objectContaining({ bug_id, revision: 1 })]));
  });

  it("asks for the argument that the chosen duplicate search needs", async () => {
    expect(await refused("find_similar_to_draft", { mode: "title", ledger_id: ledger })).toContain("Title mode requires title.");
    expect(await refused("find_similar_to_draft", { mode: "location", ledger_id: ledger })).toContain("Location mode requires resolved line locations.");
  });

  it("names the right parameter when a wrong one is sent", async () => {
    expect(await refused("search_bugs", { ledger_id: ledger })).toContain('"ledger_id": use ledger_ids.');
    expect(await refused("report_bug", { ...report(), observed: "o" })).toContain("belongs inside reproduction.");
  });
});
