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
    expect(await ok("search_bugs", { ledger_ids: [ledger], file: "src/a.ts", query: "zebra", fields: [] }))
      .toMatchObject({ view: "compact", total: 1, bugs: [{ bug_id: first }] });
    expect(await ok("search_bugs", { ledger_ids: [ledger], dir: "src", query: "zebra" })).toMatchObject({ total: 1 });
    expect(await refused("search_bugs", { file: "src/a.ts" })).toContain("absolute path");
    await refused("search_bugs", { ledger_ids: [ledger, "another"], dir: "src" });
    await refused("search_bugs", { ledger_ids: [ledger], file: "../outside.ts" });
    expect(await refused("search_bugs", { view: "summary", fields: [] })).toContain("fields requires view=compact.");
    expect(await refused("search_bugs", { view: "summary", max_bytes: 5000 })).toContain("max_bytes requires view=compact.");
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

  it("gives usable corrections for field selections, resolution filters and budget units", async () => {
    const ledger_id = ledger, bug_id = await file({ title: "Wire correction" });
    const fields = await refused("read_bug_fields", { ledger_id, bug_id, fields: ["title"] });
    expect(fields).toContain('"selections":[{"field_path":["title"]}]');
    expect(await ok("read_bug_fields", { ledger_id, bug_id, selections: [{ field_path: ["title"] }] }))
      .toMatchObject({ outcomes: [{ kind: "field", value: "Wire correction" }] });
    const resolution = await refused("search_bugs", { resolution: "fixed" });
    expect(resolution).toContain("status accepts open, closed or all");
    expect(resolution).toContain("list_bugs");
    expect(await ok("list_bugs", { ledger_id, resolution: "fixed", actionable_only: false })).toHaveProperty("bugs");
    expect(await refused("list_mcp_feedback", { resolution: "fixed" })).not.toContain("use status.");
    expect(await refused("list_ledger_notes", { ledger_id, max_bytes: 1000 })).toContain("cannot enforce a byte limit");
    expect(await refused("search_tasks", { max_chars: 1000 })).toContain("max_bytes in UTF-8 bytes");
    expect(await refused("get_list_tree", { ledger_id, list_id: list })).toContain("use root_list_id");
    expect(await refused("list_bug_notes", { ledger_id, bug_id, per_note_chars: 100 })).toContain("use max_chars_per_note");
    const reportHint = await refused("report_bug", { ...report(), file: "src/a.ts", expected_behavior: "ok", actual_behavior: "fail" });
    for (const field of ["location.path", "reproduction.expected", "reproduction.observed"]) expect(reportHint).toContain(field);
    for (const field of ["parent_id", "child_id"]) {
      expect(JSON.parse(await refused("find_projects", { [field]: "missing" }))).toMatchObject({ code: "PROJECT_NOT_FOUND", field });
    }
  });

  it("names the right parameter when a wrong one is sent", async () => {
    expect(await refused("search_bugs", { ledger_id: ledger })).toContain('"ledger_id": use ledger_ids.');
    expect(await refused("report_bug", { ...report(), observed: "o" })).toContain("belongs inside reproduction.");
    expect(await refused("list_mcp_feedback", { reply_query: "follow-up" })).toContain("use note_query.");
    expect(await refused("mark_files_done", { ledger_id: ledger, paths: ["src/a.ts"], actor_id: "worker", previous_assigned_to: "worker" }))
      .toContain("use expected_assigned_to.");
    const hint = await refused("remaining_work", { ledger_id: ledger, expected_assigned_to: "other", constructor: "wrong" });
    expect(hint).toContain('"expected_assigned_to" is not accepted.');
    expect(hint).not.toContain("use assigned_to.");
    expect(hint).toContain('"constructor" is not accepted.');
  });
});

describe("cross-session searches through the MCP client", () => {
  it("discovers outstanding cross-ledger work after a second fix and follows the bug across a move", async () => {
    const actor_id = "coord", bug_id = await file({ verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    const target = { ledger_id: ledger, bug_id, actor_id };
    const owner = (await ok("create_ledger", { name: "dispatch", project_key: "wire", repo_path: repo })).ledger_id;
    const queue_id = ((await ok("create_queue", { ledger_id: owner, name: "dispatch", mode: "fifo", actor_id })).queue as Reply).queue_id;
    const reference = { kind: "bug", ledger_id: ledger, record_id: bug_id };
    const added = await ok("enqueue_queue_item", { queue_id, actor_id, request_id: "dispatch", items: [
      { reference }, { reference, content: "review" }, { content: "unrelated" },
    ] });
    const item_id = (added.items as Reply[])[1].item_id;
    const find = (args: Reply) => ok("find_queue_items", args);
    const matches = await find({ reference, limit: 1 });
    expect(matches).toMatchObject({ total: 2, returned: 1, items: [{ ledger_id: owner, sequence: 1, state: "waiting" }] });
    expect(await find({ reference, ledger_ids: [ledger] })).toMatchObject({ total: 0 });
    expect(await find({ reference, cursor: matches.next_cursor })).toMatchObject({ items: [{ item_id, sequence: 2 }], next_cursor: null });
    expect(await refused("find_queue_items", { state: "reserved", cursor: matches.next_cursor })).toContain("CURSOR_MISMATCH");
    await ok("park_queue_item", { queue_id, item_id, expected_queue_revision: (matches.items as Reply[])[0].queue_revision,
      reason: "await fix", actor_id });
    expect(await refused("find_queue_items", { reference, cursor: matches.next_cursor })).toContain("CURSOR_STALE");
    const taken = await ok("take_queue_item", { queue_id, actor_id, request_id: "pick" });
    expect(await find({ reserved_by: actor_id })).toMatchObject({ total: 1, items: [{ state: "reserved", reserved_by: actor_id }] });
    expect(await find({ reserved_by: "COORD" })).toMatchObject({ total: 0 });
    const outstanding = { ledger_ids: [owner], unfinished_with_resolved_bug: true };
    expect(await find(outstanding)).toMatchObject({ total: 0 });
    const fix = { ...target, resolution: "fixed", verify_commit: false };
    await ok("resolve_bug", { ...fix, commit_hash: "old-fix", expected_revision: 1 });
    await ok("reopen_bug", { ...target, reason: "regression", expected_revision: 2 });
    await ok("resolve_bug", { ...fix, commit_hash: "new-fix", expected_revision: 3 });
    await ok("append_bug_note", { ...target, text: "rechecked" });
    const moved = await ok("move_bug", { ...target, target_ledger_id: owner, expected_revision: 4 });
    const filters = { ledger_ids: [owner], commit_hash: "old-fix", include_commit_history: true, evidence_after_resolution: true };
    for (const view of ["summary", "compact"]) {
      expect(await ok("search_bugs", { view, ...filters })).toMatchObject({ total: 1, bugs: [{
        bug_id: moved.bug_id, commit_matches: ["previous"], post_resolution_evidence: { attachments: 0 },
      }] });
    }
    expect(await find(outstanding)).toMatchObject({ total: 2, items: [{ state: "reserved" }, { state: "parked", parked_reason: "await fix" }] });
    await ok("finish_queue_item", { queue_id, actor_id, item_id: (taken.item as Reply).item_id,
      reservation_token: (taken.claim as Reply).reservation_token, result: { outcome: "verified" } });
    expect(await find({ reserved_by: actor_id })).toMatchObject({ total: 0 });
    const current = { kind: "bug", record_id: moved.bug_id, ledger_id: owner };
    expect(await find({ ...outstanding, reference: current })).toMatchObject({ total: 1,
      items: [{ item_id, state: "parked", reference: { ...current, resolution: "fixed" } }] });
    const done = (await find({ reference: current, state: "done" })).items as Reply[];
    expect(done).toHaveLength(1);
    expect(done[0]).not.toHaveProperty("result");
    expect(await ok("get_queue_item", { queue_id: done[0].queue_id, item_id: done[0].item_id }))
      .toMatchObject({ item: { result: { outcome: "verified" } } });
    expect(await refused("find_queue_items", { ...outstanding, state: "done" })).toContain("INVALID_FILTER");
  });

  it("matches only the selected task data value and distinguishes missing keys, types and array indexes", async () => {
    const ledger_id = (await ok("create_ledger", { name: "filters", project_key: "wire", repo_path: repo })).ledger_id;
    const actor_id = "dispatcher", list_id = (await ok("create_list", { name: "items", ledger_id, actor_id })).list_id;
    const ids = [];
    for (const data of [{ priority: "P1" }, { priority: "P10" }, { other: "P1" }, { priority: null },
      { priority: true }, { priority: 1 }, { priority: "1" }, { priority: "P1", nested: [{ "a.b": false }] }, {}]) {
      ids.push((await ok("add_list_item", { list_id, actor_id, content: "check", data })).item_id);
    }
    const search = (equals: unknown, path = ["priority"], extra = {}) => ok("search_tasks", {
      ledger_ids: [ledger_id], status: "pending", data_filter: { path, equals }, max_bytes: 4096, ...extra,
    });
    const head = await search("P1", undefined, { limit: 1 });
    expect(head).toMatchObject({ total: 2, returned: 1, next_cursor: expect.any(String) });
    expect((head.tasks as Reply[])[0]).not.toHaveProperty("data");
    const tail = await search("P1", undefined, { cursor: head.next_cursor });
    expect([head, tail].map(page => (page.tasks as Reply[])[0].item_id).sort()).toEqual([ids[0], ids[7]].sort());
    expect(await refused("search_tasks", { ledger_ids: [ledger_id], status: "pending", cursor: head.next_cursor,
      data_filter: { path: ["other"], equals: "P1" } })).toContain("CURSOR_MISMATCH");
    for (const [i, value] of [null, true, 1, "1"].entries()) {
      expect(await search(value)).toMatchObject({ total: 1, tasks: [{ item_id: ids[i + 3] }] });
    }
    expect(await search(false, ["nested", "0", "a.b"])).toMatchObject({ total: 1, tasks: [{ item_id: ids[7] }] });
    expect(await search(1, ["nested", "length"])).toMatchObject({ total: 0 });
    expect(await search(false, ["nested", "00", "a.b"])).toMatchObject({ total: 0 });
    expect(await search("p1")).toMatchObject({ total: 0 });
    expect(await refused("search_tasks", { data_filter: { path: [], equals: null } })).toContain("path");
    const queue_id = ((await ok("create_queue", { ledger_id: ledger, actor_id, mode: "fifo", name: "handoff" })).queue as Reply).queue_id;
    const reference = { ledger_id, kind: "item", record_id: ids[0] };
    await ok("enqueue_queue_item", { queue_id, actor_id, reference, request_id: "task" });
    expect(await ok("find_queue_items", { reference })).toMatchObject({ total: 1, items: [{ queue_id, reference }] });
  });
});
