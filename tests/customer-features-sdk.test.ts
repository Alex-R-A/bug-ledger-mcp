import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { ATTACHMENT_LIMIT_BYTES, createLedger, type AttachmentMetadata } from "../src/ops.js";
import { addLegacyColumn } from "./support/legacy-columns.js";

type Address = { ledger_id: string; bug_id: string };
type Report = Address & { revision: number; status: string; self_verified: boolean };
type Field = { value: string; value_type: string; length: number; hash: string; offset: number; next_offset: number | null; note_count?: number; note_index?: number };
type Search = { total: number; returned: number; bugs: (Address & Record<string, unknown>)[]; next_cursor: string | null };
type Reference = { reference_id: string; source: Address & { title: string }; target: Address & { title: string }; actor_id: string; created_at: string };
let work: string, repo: string, database: string, ledger: string, db: Db;
let client: Client | undefined;
const actor = "sdk-customer-finder", model = "synthetic/customer-sdk/1";

async function connectClient(attachmentDirectory?: string) {
  await client?.close();
  client = new Client({ name: "customer-features-sdk", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env.LEDGER_ATTACHMENT_DIR;
  if (attachmentDirectory !== undefined) env.LEDGER_ATTACHMENT_DIR = attachmentDirectory;
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...env, HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-customer-sdk-")));
  repo = join(work, "project"); mkdirSync(join(repo, "nested"), { recursive: true });
  writeFileSync(join(repo, "app.ts"), "first line\nsecond line\nthird line\nfourth line\n");
  writeFileSync(join(repo, "nested", "added.ts"), "other first\nother second\nother third\n");
  database = join(work, "ledger.db"); db = openDb(database);
  await connectClient();
  ledger = (await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "current" })).ledger_id;
});
afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    if (db?.open) db.close();
    rmSync(work, { recursive: true, force: true });
  }
});

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
async function failure(name: string, args: Record<string, unknown>, code: string, fields?: Record<string, unknown>) {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain(code);
  if (fields) {
    const body = Array.isArray(result.content) ? result.content[0] : undefined;
    if (body?.type !== "text" || typeof body.text !== "string") throw new Error("Expected a structured error in the text response.");
    expect(JSON.parse(body.text)).toMatchObject({ code, ...fields });
  }
}
function reportArguments(title: string, options: Record<string, unknown> = {}) {
  return { ledger_id: ledger, title, location: { path: "app.ts", start_line: 1 },
    code_path: "Read the stored fixture value.", invariant: "The stored value must be correct.", failure: "The fixture value is wrong.",
    reproduction: { steps: ["Inspect the fixture value."], observed: "Wrong value", expected: "Correct value" }, evidence: "Synthetic fixture evidence.",
    smallest_safe_fix: "Preserve the original value.", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: actor, model, ...options };
}
function report(title: string, options: Record<string, unknown> = {}) {
  return call<Report>("report_bug", reportArguments(title, options));
}
const initialVerdict = { verdict: "confirmed", verdict_rationale: "The fixture is verified.", counter_evidence: "The expected value was checked." };
function address(bug: Address): Address { return { ledger_id: bug.ledger_id, bug_id: bug.bug_id }; }
function archivedRows(ledgerId: string) {
  return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "bug_events"]
    .map(table => ({ table, rows: db.prepare(`SELECT * FROM ${table} WHERE ${table === "ledgers" ? "id" : "ledger_id"}=? ORDER BY rowid`).all(ledgerId) }));
}

async function stageFileAttachment(evidence: Buffer) {
  const directory = join(work, "staged-evidence");
  mkdirSync(directory);
  const path = "evidence.txt";
  writeFileSync(join(directory, path), evidence);
  await connectClient(directory);
  const upload = {
    ledger_id: ledger, actor_id: actor, name: path, path, request_id: "file-upload-1",
    expected_sha256: createHash("sha256").update(evidence).digest("hex"), expected_bytes: evidence.length,
    expected_context: { kind: "ledger", ledger_id: ledger, record_id: ledger },
  };
  return { directory, upload };
}

describe("customer workflow features through the compiled MCP SDK", () => {
  it("finds a tag by its original spelling when lowercasing enables Unicode composition", async () => {
    const input = "J\u030c", composed = "\u01f0", tags = [input];
    const { ledger_id } = await call<{ ledger_id: string }>("create_ledger", { project_key: "tag-check", repo_path: repo, name: "Tagged", tags });
    const { list_id } = await call<{ list_id: string }>("create_list", { ledger_id, actor_id: actor, name: "Tagged" });
    const task = { list_id, actor_id: actor, content: "Check tag", tags, expected_ledger_id: ledger_id, request_id: "tagged" };
    const saved = await call("add_list_item", task);
    await report("Tagged finding", { ledger_id, tags });
    const scope = { ledger_ids: [ledger_id] };
    expect(await call("find_ledgers", { tags })).toMatchObject({ total: 1, ledgers: [{ ledger_id, tags: [composed] }] });
    // A previous writer stored the lowercase letter and combining mark separately.
    const original = JSON.stringify(["j\u030c"]);
    db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=?").run(original, ledger_id);
    for (const tag of [input, composed]) {
      const filter = { ...scope, tags: [tag] };
      expect(await call("list_bugs", { ledger_id, tag })).toMatchObject({ total: 1 });
      expect(await call("search_bugs", filter)).toMatchObject({ total: 1 });
      expect(await call("search_tasks", filter)).toMatchObject({ total: 1 });
      expect(await call("search_prior_work", filter)).toMatchObject({ total: 2 });
    }
    expect(await call("tag_cloud", scope)).toMatchObject({ total_tags: 1, tags: [{ tag: composed, total: 2 }] });
    expect(await call("add_list_item", task)).toEqual(saved);
    expect(db.prepare("SELECT tags FROM bugs WHERE ledger_id=?").pluck().get(ledger_id)).toBe(original);
  });

  it("identifies a list and its owning ledger when their IDs are swapped", async () => {
    const { list_id } = await call("create_list", { ledger_id: ledger, name: "Plan", actor_id: actor });
    await failure("ledger_summary", { ledger_id: list_id }, "LEDGER_NOT_FOUND", { field: "ledger_id", current_ledger_id: ledger,
      error: expect.stringContaining("list_id") });
    await failure("list_items", { list_id: ledger }, "LIST_NOT_FOUND", { field: "list_id", suggested_tools: ["list_lists"],
      error: expect.stringContaining("ledger_id") });
  });

  it("chains guarded inserts without changing the stored reply or refreshing it on replay", async () => {
    const { list_id } = await call("create_list", { ledger_id: ledger, name: "Plan", actor_id: actor });
    const task = { list_id, actor_id: actor, content: "First" };
    const first = await call("add_list_item", task);
    expect(first.list_revision).toBe(2);
    const guarded = { ...task, content: "Second", expected_list_revision: first.list_revision, expected_ledger_id: ledger, request_id: "one" };
    const second = await call("add_list_item", guarded);
    expect(second.list_revision).toBe(3);
    const saved = db.prepare("SELECT result_json FROM operation_receipts WHERE operation='add_list_item'").pluck().get() as string;
    expect(JSON.parse(saved)).toEqual({ item_id: second.item_id, child_list_id: null });
    const next = { ...task, content: "Third", expected_list_revision: second.list_revision };
    expect(await call("add_list_item", next)).toMatchObject({ list_revision: 4 });
    expect(await call("add_list_item", guarded)).toEqual(second);
    await failure("add_list_item", next, "REVISION_CONFLICT", { current_revision: 4 });
    const noGuard = { ...task, content: "Last", expected_ledger_id: ledger, request_id: "two" };
    const last = await call("add_list_item", noGuard);
    expect(last).not.toHaveProperty("list_revision");
    expect(await call("add_list_item", noGuard)).toEqual(last);
  });

  it("recovers only the matching root list after an uncertain creation", async () => {
    const args = { ledger_id: ledger, name: "plan", actor_id: actor };
    const other = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "other plan" });
    await call("create_list", { ...args, ledger_id: other.ledger_id });
    const parent = await call<{ list_id: string }>("create_list", { ...args, name: "Plan" });
    await call("add_list_item", { ...parent, kind: "list", content: args.name, actor_id: actor });
    const root = await call<{ list_id: string }>("create_list", { ...args, name: " plan " });
    await failure("create_list", { ...args, actor_id: "another worker" }, "LIST_NAME_TAKEN", {
      existing_list_id: root.list_id, field: "name", suggested_tools: expect.arrayContaining(["list_items"]),
    });
    expect(await call("list_items", root)).toMatchObject({ list: { name: "plan", created_by: actor, parent_item_id: null }, total: 0 });
  });

  it("pages budgeted searches across large task payloads without losing entries", async () => {
    const list = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "large task data", actor_id: actor });
    const ids: string[] = [];
    for (let index = 0; index < 8; index++) {
      const task = await call<{ item_id: string }>("add_list_item", { list_id: list.list_id, content: `task ${index}`, actor_id: actor, data: { payload: "x".repeat(5000) } });
      ids.push(task.item_id);
      db.prepare("UPDATE list_items SET created_at=? WHERE id=?").run(`2026-11-01T00:00:0${index}.000Z`, task.item_id);
    }
    const seen: string[] = []; let cursor: string | undefined;
    for (let index = 0; index < ids.length; index++) {
      const page = await call<{ total: number; tasks: Array<{ item_id: string; truncated?: boolean }>; next_cursor: string | null }>("search_tasks", {
        ledger_ids: [ledger], include_data: true, include_resolution: false, limit: 8, max_bytes: 1000, ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.total).toBe(8); expect(page.tasks.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(1000);
      expect(page.tasks.every(task => task.truncated === true)).toBe(true);
      seen.push(...page.tasks.map(task => task.item_id));
      if (page.next_cursor === null) { cursor = undefined; break; }
      cursor = page.next_cursor;
    }
    expect(cursor).toBeUndefined(); expect(seen).toEqual(ids);
  });
  it("identifies when a closed-ledger correction requires reopening for normal work", async () => {
    const bug = await report("Closed correction", initialVerdict);
    const resolved = await call<{ revision: number }>("resolve_bug", { ...address(bug), expected_revision: bug.revision, actor_id: actor, resolution: "fixed" });
    const close = { ledger_id: ledger, actor_id: actor, request_id: "first-close" };
    const sealed = await call("close_ledger", close);
    const title = await call<{ revision: number; reopen_ledger_required?: boolean }>("correct_bug", { ...address(bug), expected_revision: resolved.revision,
      actor_id: actor, override_reason: "clarify", changes: { title: "Clarified closed finding" } });
    expect(title).not.toHaveProperty("reopen_ledger_required");
    expect(await call("ledger_summary", { ledger_id: ledger })).toMatchObject({ status: "closed", suggested_action: null });
    expect(await call("close_ledger", { ledger_id: ledger })).toMatchObject({ note: "already closed" });
    const correction = await call<{ revision: number }>("correct_bug", { ...address(bug), expected_revision: title.revision,
      actor_id: actor, override_reason: "still reproducible", changes: { resolution: "open" } });
    expect(correction).toMatchObject({ reopen_ledger_required: true, suggested_tools: ["reopen_ledger"] });
    expect(await call("ledger_summary", { ledger_id: ledger })).toMatchObject({
      status: "closed", buckets: { actionable_open: 1 }, suggested_action: expect.stringContaining("reopen_ledger"),
    });
    expect(await call("close_ledger", { ledger_id: ledger })).toMatchObject({ status: "closed", note: expect.stringContaining("reopen_ledger") });
    expect(await call("close_ledger", close)).toEqual(sealed);
    await failure("resolve_bug", { ...address(bug), expected_revision: correction.revision, actor_id: actor, resolution: "fixed" }, "LEDGER_CLOSED");
    await call("reopen_ledger", { ledger_id: ledger });
    expect(await call("resolve_bug", { ...address(bug), expected_revision: correction.revision, actor_id: actor, resolution: "fixed" }))
      .toMatchObject({ resolution: "fixed" });
  });
  it("ranks exact duplicate clusters ahead of rounded near matches", async () => {
    const tool = (await client!.listTools()).tools.find(entry => entry.name === "find_overlapping_bugs");
    expect(JSON.stringify(tool?.outputSchema)).toContain("Ranking uses the unrounded score");
    writeFileSync(join(repo, "aaa.js"), "near\n"); writeFileSync(join(repo, "zzz.js"), "exact\n");
    const words = Array.from({ length: 200 }, (_, index) => `word${index}`).join(" ");
    await report(words, { location: { path: "aaa.js", start_line: 1 } });
    await report(`${words} extra`, { location: { path: "aaa.js", start_line: 1 } });
    await report("red green blue", { location: { path: "zzz.js", start_line: 1 } });
    await report("red green blue", { location: { path: "zzz.js", start_line: 1 } });
    const all = await call<{ clusters: { file: string; title_similarity: number }[] }>("find_overlapping_bugs", { ledger_id: ledger, top: 2 });
    expect(all.clusters).toMatchObject([{ file: "zzz.js", title_similarity: 1 }, { file: "aaa.js", title_similarity: 1 }]);
    expect(await call("find_overlapping_bugs", { ledger_id: ledger, top: 1 }))
      .toMatchObject({ clusters: [{ file: "zzz.js", title_similarity: 1 }] });
  });

  it("warns when score 1 can hide different short numbers in titles", async () => {
    const { tools } = await client!.listTools();
    for (const name of ["find_similar_to_draft", "find_similar_to_bug", "find_similar_titles"]) {
      expect(tools.find(tool => tool.name === name)?.description).toMatch(/short numbers can differ/i);
    }
    const saved = await report("Handler 1 drops values");
    expect(await call("find_similar_to_draft", { ledger_id: ledger, title: "Handler 2 drops values", threshold: 1 }))
      .toMatchObject({ matches: [{ bug_id: saved.bug_id, score: 1, why: { overlap_tokens: ["drops", "handler", "values"] } }] });
    expect(await call("find_similar_to_draft", { ledger_id: ledger, title: "Unrelated issue", threshold: 0 }))
      .toMatchObject({ matches: [{ bug_id: saved.bug_id, score: 0 }] });
  });

  it("finds exact short titles and canonically equivalent Unicode titles", async () => {
    const tools = (await client!.listTools()).tools;
    for (const name of ["find_similar_to_draft", "find_similar_to_bug"]) {
      expect(tools.find(tool => tool.name === name)?.description).toContain("identical normalized titles score 1");
    }
    const short = await report("DB IO"), different = await report("DB OS");
    const draft = await call<{ matches: { bug_id: string; score: number; why: { overlap_tokens: string[] } }[] }>("find_similar_to_draft", {
      ledger_id: ledger, title: "DB IO", threshold: 1,
    });
    expect(draft.matches).toMatchObject([{ bug_id: short.bug_id, score: 1, why: { overlap_tokens: ["db io"] } }]);
    expect(draft.matches.some(match => match.bug_id === different.bug_id)).toBe(false);
    const chinese = "\u6b7b\u9501", chineseBug = await report(chinese);
    expect(await call("find_similar_to_draft", { ledger_id: ledger, title: chinese, threshold: 1 }))
      .toMatchObject({ matches: [{ bug_id: chineseBug.bug_id, score: 1 }] });
    const composed = "R\u00e9sum\u00e9 d\u00e9synchronis\u00e9", decomposed = composed.normalize("NFD");
    const original = await report(composed);
    expect(await call("find_similar_to_draft", { ledger_id: ledger, title: decomposed, threshold: 1 }))
      .toMatchObject({ matches: [{ bug_id: original.bug_id, score: 1 }] });
    const second = await report(decomposed);
    expect(await call("find_similar_to_bug", { ...address(second), ledger_ids: [ledger], threshold: 1 }))
      .toMatchObject({ matches: [{ bug_id: original.bug_id, title: composed, score: 1 }] });
    const similar = await call<{ pairs: { title_similarity: number; bugs: { bug_id: string }[] }[] }>("find_similar_titles", {
      ledger_id: ledger, min_title_similarity: 1,
    });
    expect(similar.pairs).toContainEqual(expect.objectContaining({ title_similarity: 1,
      bugs: expect.arrayContaining([expect.objectContaining({ bug_id: original.bug_id }), expect.objectContaining({ bug_id: second.bug_id })]) }));
    expect(db.prepare("SELECT title FROM bugs WHERE ledger_id=? AND seq=4").get(ledger)).toEqual({ title: composed });
  });

  it("rejects repeated normalized snippets without filing a bug", async () => {
    writeFileSync(join(repo, "repeated.ts"), "foo    + bar; foo    + bar;\nunique   value\n");
    const args = reportArguments("Repeated snippet", { location: { path: "repeated.ts", snippet: "foo + bar" } });
    await failure("report_bug", args, "LOCATION_SNIPPET_AMBIGUOUS", { candidate_lines: [1, 1] });
    expect(db.prepare("SELECT COUNT(*) AS count FROM bugs WHERE ledger_id=?").get(ledger)).toEqual({ count: 0 });
    const unique = await report("Unique snippet", { location: { path: "repeated.ts", snippet: "unique value" } });
    expect(unique.revision).toBe(1);
  });

  it("captures JavaScript runtime line numbers and stable range drift across line endings", async () => {
    for (const [index, separator] of ["\n", "\r\n", "\r", "\u2028", "\u2029"].entries()) {
      const name = `line-ending-${index}.cjs`, path = join(repo, name);
      const statements = ["const first = 1;", "const second = 2;", 'throw new Error("fixture");'];
      writeFileSync(path, statements.join(separator) + separator);
      const execution = spawnSync(process.execPath, [path], { encoding: "utf8" });
      expect(execution.status).not.toBe(0); expect(execution.stderr).toContain(`${path}:3`);
      const numeric = await report(`Numbered line ${index}`, { location: { path: name, start_line: 3 } });
      const snippet = await report(`Snippet line ${index}`, { location: { path: name, snippet: statements[2] } });
      writeFileSync(path, ["const first = 99;", ...statements.slice(1)].join(separator) + separator);
      const read = await call<{ bugs: { locations: { start_line: number; end_line: number; drift: string; file_changed: boolean }[] }[] }>("get_bugs", {
        ledger_id: ledger, bug_ids: [numeric.bug_id, snippet.bug_id],
      });
      expect(read.bugs).toHaveLength(2);
      for (const bug of read.bugs) expect(bug.locations[0]).toMatchObject({ start_line: 3, end_line: 3, drift: "unchanged", file_changed: true });
    }
  });

  it("rejects exhausted audit history without committing any of its affected writes", async () => {
    const bug = await report("Exhausted history fixture"), target = await report("Reference target");
    const destination = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "history destination" });
    addLegacyColumn(db, "edit_log", "rowid TEXT");
    db.prepare(`INSERT INTO edit_log(_rowid_,ledger_id,bug_seq,at,actor,field) VALUES(?,?,1,?,'fixture','evidence')`)
      .run(9223372036854775807n, ledger, "2026-01-01T00:00:00Z");
    const cursor = (await call<{ change_cursor: string }>("summarize_ledgers", { ledger_ids: [ledger] })).change_cursor;
    const calls: [string, Record<string, unknown>][] = [
      ["verify_bug", { ...address(bug), expected_revision: 1, actor_id: actor, verdict: "refuted", rationale: "Checked", counter_evidence: "Checked" }],
      ["correct_bug", { ...address(bug), expected_revision: 1, actor_id: actor, override_reason: "Checked", changes: { code_path: "changed" } }],
      ["set_bug_work", { ...address(bug), expected_revision: 1, actor_id: actor, work_state: "in progress" }],
      ["append_bug_locations", { ...address(bug), expected_revision: 1, actor_id: actor, locations: [{ path: "nested/added.ts", start_line: 1 }] }],
      ["add_bug_reference", { source: address(bug), target: address(target), actor_id: actor }],
      ["move_bug", { ...address(bug), target_ledger_id: destination.ledger_id, expected_revision: 1, actor_id: actor }],
    ];
    for (const [tool, args] of calls) await failure(tool, args, "HISTORY_SEQUENCE_EXHAUSTED");
    expect(db.prepare("SELECT revision,verdict,code_path,work_state FROM bugs WHERE ledger_id=? AND seq=1").get(ledger))
      .toEqual({ revision: 1, verdict: "pending", code_path: "Read the stored fixture value.", work_state: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bug_locations WHERE ledger_id=? AND bug_seq=1").get(ledger)).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bug_references").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bug_move_aliases").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM edit_log").get()).toEqual({ n: 1 });
    expect(await call("list_bug_changes", { ledger_ids: [ledger], cursor })).toMatchObject({ triage_changes: [] });
  });

  it("delivers a refutation at the last available audit IDs before rejecting further writes", async () => {
    const bug = await report("Last history IDs fixture");
    db.prepare(`INSERT INTO edit_log(rowid,ledger_id,bug_seq,at,actor,field) VALUES(?,?,1,?,'fixture','evidence')`)
      .run(9223372036854775806n, ledger, "2026-01-01T00:00:00Z");
    const cursor = (await call<{ change_cursor: string }>("summarize_ledgers", { ledger_ids: [ledger] })).change_cursor;
    await failure("correct_bug", { ...address(bug), expected_revision: 1, actor_id: actor, override_reason: "Checked",
      changes: { code_path: "changed", failure: "changed" } }, "HISTORY_SEQUENCE_EXHAUSTED");
    expect(db.prepare("SELECT revision,code_path,failure FROM bugs WHERE ledger_id=? AND seq=1").get(ledger))
      .toEqual({ revision: 1, code_path: "Read the stored fixture value.", failure: "The fixture value is wrong." });
    expect(db.prepare("SELECT COUNT(*) AS n FROM edit_log").get()).toEqual({ n: 1 });
    await call("verify_bug", { ...address(bug), expected_revision: 1, actor_id: actor, verdict: "refuted", rationale: "Checked", counter_evidence: "Checked" });
    expect(await call("list_bug_changes", { ledger_ids: [ledger], cursor }))
      .toMatchObject({ triage_changes: [{ event_id: "9223372036854775807", event_type: "refuted", current_bug_id: bug.bug_id }] });
    await failure("set_bug_work", { ...address(bug), expected_revision: 2, actor_id: actor, work_state: "in progress" }, "HISTORY_SEQUENCE_EXHAUSTED");
    expect(db.prepare("SELECT revision,verdict,work_state FROM bugs WHERE ledger_id=? AND seq=1").get(ledger))
      .toEqual({ revision: 2, verdict: "refuted", work_state: null });
  });

  it("distinguishes work labels and blockers on unassigned bugs without copying the text into work pages", async () => {
    const one = await report("Has a state"), two = await report("Has a reason"), three = await report("Unmarked");
    const edit = { actor_id: actor, expected_revision: 1 };
    await call("set_bug_work", { ...edit, ...address(one), work_state: "waiting" });
    await call("set_bug_work", { ...edit, ...address(two), blocking_reason: "x".repeat(40_000) });
    const { list_id } = await call("create_list", { ledger_id: ledger, actor_id: actor, name: "tasks" });
    await call("add_list_item", { list_id, actor_id: actor, content: "Review" });
    for (const scope of [{ ledger_id: ledger }, { project_key: "customer-sdk", max_bytes: 4096 }]) {
      const page = await call<{ records: Record<string, unknown>[] }>("remaining_work", { ...scope, assigned_to: null });
      expect(page.records).toMatchObject([
        { record_id: one.bug_id, revision: 2, has_work_state: true, has_blocker: false },
        { record_id: two.bug_id, revision: 2, has_work_state: false, has_blocker: true },
        { record_id: three.bug_id, has_work_state: false, has_blocker: false },
        { kind: "task" },
      ]);
      expect(page.records[3]).not.toHaveProperty("has_blocker");
      expect(page.records[3]).not.toHaveProperty("has_work_state");
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
    }
  });

  it("uses a search summary for a guarded edit and rejects a stale assignment", async () => {
    const bug = await report("Claim this work");
    const filter = { ledger_ids: [ledger], bug_id: bug.bug_id };
    const [hit] = (await call<Search>("search_bugs", filter)).bugs;
    expect(hit).toMatchObject({ ...address(bug), revision: bug.revision });
    const edit = { ...address(hit), actor_id: actor, expected_revision: hit.revision };
    await call("set_bug_work", { ...edit, assigned_to: "owner" });
    await failure("set_bug_work", { ...edit, assigned_to: "other" }, "REVISION_CONFLICT");
    for (const view of ["summary", "compact"]) {
      expect(await call("search_bugs", { ...filter, view })).toMatchObject({ bugs: [{ ...address(bug), revision: 2 }] });
    }
    db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=?").run(ledger);
    await failure("search_bugs", filter, "INVALID_STORED_DATA", { field: "revision", ...address(bug) });
  });

  it("identifies a malformed note that prevents complete cross-ledger text search", async () => {
    const healthy = await report("amberneedle fixture");
    const valid = await report("Valid note fixture");
    await call("append_bug_note", { ...address(valid), actor_id: actor, text: "Unique healthy evidence marker." });
    const other = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "damaged note owner" });
    const damaged = await report("Unrelated fixture", { ledger_id: other.ledger_id });
    const note = await call<{ note_id: string }>("append_bug_note", { ...address(damaged), actor_id: actor, text: "replace this text" });
    db.prepare("UPDATE bug_notes SET text=? WHERE note_id=?").run(Buffer.from([0xff, 0x00]), note.note_id);
    const stored = db.prepare("SELECT typeof(text) AS kind,hex(text) AS bytes FROM bug_notes WHERE note_id=?").get(note.note_id);
    for (const view of ["summary", "compact"]) {
      await failure("search_bugs", { ledger_ids: [ledger, other.ledger_id], query: "amberneedle", view }, "INVALID_STORED_FIELD", {
        field: "text", ledger_id: other.ledger_id, bug_id: damaged.bug_id, note_id: note.note_id,
      });
      expect(await call("search_bugs", { ledger_ids: [ledger], query: "amberneedle", view }))
        .toMatchObject({ total: 1, bugs: [{ ...address(healthy) }] });
      expect(await call("search_bugs", { ledger_ids: [ledger], query: "healthy evidence marker", view }))
        .toMatchObject({ total: 1, bugs: [{ ...address(valid) }] });
    }
    expect(db.prepare("SELECT typeof(text) AS kind,hex(text) AS bytes FROM bug_notes WHERE note_id=?").get(note.note_id)).toEqual(stored);
  });

  it("returns moved-bug recovery for writes after the old ledger is sealed", async () => {
    const destination = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "move destination" });
    const bug = await report("Moved recovery fixture");
    const fileUpload = await stageFileAttachment(Buffer.from("fixture"));
    const attachment = { ...address(bug), actor_id: actor, name: "original evidence", content: "retained", request_id: "before-move" };
    const saved = await call("add_attachment", attachment);
    const moved = await call<Address & { revision: number }>("move_bug", { ...address(bug), target_ledger_id: destination.ledger_id,
      expected_revision: bug.revision, actor_id: actor });
    await call("close_ledger", { ledger_id: ledger });
    const recovery = { current_ledger_id: destination.ledger_id, current_bug_id: moved.bug_id };
    await failure("append_bug_locations", { ...address(bug), expected_revision: bug.revision, actor_id: actor,
      locations: [{ path: "missing.ts", start_line: 1 }] }, "BUG_MOVED", recovery);
    await failure("add_attachment", { ...attachment, request_id: "after-move" }, "BUG_MOVED", {
      ...recovery, error: expect.stringContaining("Switching ledgers starts a new write even with the same request_id"),
    });
    await failure("add_attachment_from_file", { ...fileUpload.upload, ...address(bug), path: "missing.txt", expected_context: undefined }, "BUG_MOVED", recovery);
    await failure("move_bug", { ...address(bug), target_ledger_id: destination.ledger_id,
      expected_revision: bug.revision, actor_id: actor }, "BUG_MOVED", recovery);
    expect(await call("add_attachment", attachment)).toEqual(saved);
    expect(await call("append_bug_locations", { ...address(moved), expected_revision: moved.revision, actor_id: actor,
      locations: [{ path: "nested/added.ts", start_line: 1 }] })).toMatchObject({ added_count: 1, revision: moved.revision + 1 });
    expect(await call("ledger_summary", { ledger_id: ledger })).toMatchObject({ status: "closed" });

    const missing = "L-does-not-exist";
    await failure("append_bug_locations", { ledger_id: missing, bug_id: bug.bug_id, expected_revision: 1, actor_id: actor,
      locations: [{ path: "app.ts", start_line: 1 }] }, "LEDGER_NOT_FOUND");
    await failure("add_attachment", { ledger_id: missing, bug_id: bug.bug_id, actor_id: actor, name: "missing", content: "none" }, "LEDGER_NOT_FOUND");
    await failure("move_bug", { ledger_id: missing, bug_id: bug.bug_id, target_ledger_id: destination.ledger_id,
      expected_revision: 1, actor_id: actor }, "LEDGER_NOT_FOUND");

    const archive = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "sealed current owner" });
    const current = await report("Closed owner fixture", { ledger_id: archive.ledger_id });
    const checked = await call<{ revision: number }>("verify_bug", { ...address(current), expected_revision: current.revision, actor_id: "reviewer",
      verdict: "refuted", rationale: "Fixture is not actionable.", counter_evidence: "Fixture was checked." });
    await call("close_ledger", { ledger_id: archive.ledger_id });
    await failure("append_bug_locations", { ...address(current), expected_revision: checked.revision, actor_id: actor,
      locations: [{ path: "app.ts", start_line: 1 }] }, "LEDGER_CLOSED");
    await failure("add_attachment", { ...address(current), actor_id: actor, name: "sealed", content: "none" }, "LEDGER_CLOSED");
    await failure("move_bug", { ...address(current), target_ledger_id: destination.ledger_id,
      expected_revision: checked.revision, actor_id: actor }, "LEDGER_CLOSED");
  });

  it("resolves directory aliases for heat maps and Git scans while retaining historical locations", async () => {
    const nested = join(repo, "nested"), alias = join(work, "workspace"), other = join(repo, "other");
    symlinkSync(repo, alias);
    symlinkSync(nested, join(repo, "shortcut"));
    mkdirSync(other);
    writeFileSync(join(other, "new.ts"), "other file\n");
    for (const args of [["init", "-q"], ["add", "app.ts", "nested", "other"]]) {
      expect(spawnSync("git", args, { cwd: repo }).status).toBe(0);
    }
    await report("Original", { location: { path: "nested/added.ts", start_line: 1 } });
    await report("Other", { location: { path: "other/new.ts", start_line: 1 } });
    const scan = { ledger_id: ledger, actor_id: actor, all_tracked: true };
    for (const dir of [join(alias, "nested"), "shortcut"]) {
      const scope = { ledger_id: ledger, dir };
      expect(await call("hotspots", { ...scope, group_by: "file" })).toMatchObject({ total_entries: 1, top: [{ file: "nested/added.ts" }] });
      expect(await call("hotspots", { ...scope, group_by: "dir" })).toMatchObject({ total_entries: 1, top: [{ dir: "nested" }] });
      expect(await call("add_files", { ...scan, dir })).toMatchObject({ remaining: 1, rejected: [] });
    }
    expect(await call("hotspots", { project_key: "customer-sdk", dir: join(alias, "nested"), group_by: "dir" }))
      .toMatchObject({ total_entries: 1, top: [{ dir: nested }] });
    expect(await call("hotspots", { ledger_id: ledger, dir: "nested/added.ts", group_by: "dir" }))
      .toMatchObject({ total_entries: 0, top: [] });
    expect(await call("list_files", { ledger_id: ledger })).toMatchObject({ files: [{ path: "nested/added.ts" }] });
    symlinkSync(work, join(repo, "outside"));
    await failure("add_files", { ...scan, dir: "outside" }, "LOCATION_OUTSIDE_PROJECT", { field: "dir" });
    renameSync(nested, join(repo, "former"));
    const history = { ledger_id: ledger, dir: "nested", group_by: "file" };
    expect(await call("hotspots", history)).toMatchObject({ top: [{ file: "nested/added.ts" }] });
    symlinkSync(other, nested);
    expect(await call("hotspots", history)).toMatchObject({ total_entries: 1, top: [{ file: "nested/added.ts" }] });
  });

  it("identifies a disconnected checkout without preventing stored reads or saved replies", async () => {
    const input = reportArguments("Stored", { request_id: "before-move" });
    const saved = await call<Report>("report_bug", input);
    const owner = { ledger_id: ledger }, scan = { ...owner, actor_id: actor };
    await call("add_files", { ...scan, paths: ["app.ts"] });
    const moved = join(work, "other");
    renameSync(repo, moved);
    const file = join(moved, "app.ts"), location = { path: file, start_line: 1 };
    const expected = { field: "repo_path", repo_path: repo, retry: "manual_decision" };
    for (const [name, args] of [
      ["list_bugs", { ...owner, file }],
      ["list_files", { ...owner, dir: moved }],
      ["find_similar_to_draft", { ...owner, mode: "location", locations: [location] }],
      ["append_bug_locations", { ...address(saved), expected_revision: 1, actor_id: actor, locations: [location] }],
      ["report_bug", reportArguments("Relative")],
      ["report_bug", reportArguments("Absolute", { location })],
      ["report_bug", reportArguments("Metadata", { location: { ...location, metadata_only: true } })],
      ["add_files", { ...scan, paths: ["app.ts"] }],
      ["add_files", { ...scan, all_tracked: true }],
      ["assign_files", { ...scan, paths: [file], assigned_to: "someone" }],
      ["mark_files_done", { ...scan, paths: [file] }],
    ] as const) await failure(name, args, "ENOENT", expected);
    expect(await call("report_bug", input)).toEqual(saved);
    expect(await call("list_bugs", { ...owner, file: "app.ts" })).toMatchObject({ total: 1, bugs: [{ bug_id: saved.bug_id }] });
    expect(await call("list_files", { ...owner, dir: "." })).toMatchObject({ total: 1, files: [{ path: "app.ts", assigned_to: null }] });
    writeFileSync(repo, "not a checkout");
    await failure("add_files", { ...scan, paths: ["app.ts"] }, "ENOTDIR", expected);
    await failure("report_bug", reportArguments("Replaced root"), "ENOTDIR", expected);
    rmSync(repo);
    renameSync(moved, repo);
    await failure("report_bug", reportArguments("Missing file", { location: { path: "gone.ts", start_line: 1 } }), "LOCATION_FILE_MISSING");
    expect(await call("list_bugs", owner)).toMatchObject({ total: 1 });
  });

  it("uses the recorded directory in each ledger before a redirected target", async () => {
    const from = join(repo, "original"), to = join(repo, "nested");
    mkdirSync(from);
    writeFileSync(join(from, "old.ts"), "original\n");
    const old = await report("Original", { location: { path: "original/old.ts", start_line: 1 } });
    const target = { location: { path: "nested/added.ts", start_line: 1 } };
    await report("Current", target);
    const sibling = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "sibling" });
    const only = await report("Sibling", { ...target, ledger_id: sibling.ledger_id });
    await call("add_files", { ledger_id: ledger, paths: ["original/old.ts", "nested/added.ts"], actor_id: actor });
    renameSync(from, join(repo, "former"));
    symlinkSync(to, from);
    symlinkSync(to, join(repo, "shortcut"));
    const ledger_ids = [ledger, sibling.ledger_id];
    for (const view of ["summary", "compact"]) {
      const page = await call<Search>("search_bugs", { ledger_ids, dir: from, view });
      expect(page.bugs).toHaveLength(2);
      expect(page.bugs.map(address)).toEqual(expect.arrayContaining([address(old), address(only)]));
      expect((await call<Search>("search_bugs", { ledger_ids, dir: from, view, file: join(to, "added.ts") })).bugs.map(address))
        .toEqual([address(only)]);
      const { next_cursor } = await call<Search>("search_bugs", { ledger_ids, dir: from, view, limit: 1 });
      expect(next_cursor).toBeTruthy();
      await failure("search_bugs", { ledger_ids, dir: to, view, limit: 1, cursor: next_cursor }, "CURSOR_MISMATCH");
    }
    for (const dir of ["original", from, pathToFileURL(from).href]) {
      expect(await call("list_files", { ledger_id: ledger, dir })).toMatchObject({ files: [{ path: "original/old.ts" }] });
    }
    expect(await call("list_files", { ledger_id: ledger, dir: "shortcut" })).toMatchObject({ files: [{ path: "nested/added.ts" }] });
    await call("mark_files_done", { ledger_id: ledger, paths: ["original/old.ts"], actor_id: actor });
    expect(await call("list_files", { ledger_id: ledger, dir: from })).toMatchObject({ total: 0, files: [] });
  });

  it("decodes local file URLs in read filters and identifies malformed ones", async () => {
    const folder = "source #1", path = folder + "/unit.ts";
    mkdirSync(join(repo, folder));
    writeFileSync(join(repo, path), "test\n");
    const original = await report("Encoded path", { location: { path, start_line: 1 } });
    await call("add_files", { ledger_id: ledger, paths: [path], actor_id: actor });
    const dir = pathToFileURL(join(repo, folder)).href.replace("file:", "FILE:");
    const owner = { ledger_id: ledger };
    expect(await call("hotspots", { project_key: "customer-sdk", dir, group_by: "file" })).toMatchObject({ top: [{ file: join(repo, path) }] });
    expect(await call("list_files", { ...owner, dir })).toMatchObject({ files: [{ path }] });
    expect(await call("list_bugs", { ...owner, file: dir + "/unit.ts" })).toMatchObject({ bugs: [{ bug_id: original.bug_id }] });
    const bad = "file:///bad%zz";
    await failure("hotspots", { ...owner, dir: bad, group_by: "file" }, "INVALID_PATH", { field: "dir" });
    await failure("list_files", { ...owner, dir: bad }, "INVALID_PATH", { field: "dir" });
    await failure("list_bugs", { ...owner, file: bad }, "INVALID_PATH", { field: "file" });
  });

  it("keeps recorded file identities after a symlink replacement or missing aliased leaf", async () => {
    const first = await report("Original file finding"), target = await report("Target file finding", { location: { path: "nested/added.ts", start_line: 1 } });
    const other = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "alias control" });
    const otherTarget = await report("Other ledger target", { ledger_id: other.ledger_id, location: { path: "nested/added.ts", start_line: 1 } });
    await call("add_files", { ledger_id: ledger, paths: ["app.ts", "nested/added.ts"], actor_id: actor });
    const original = join(repo, "app.ts"), destination = join(repo, "nested/added.ts"), alias = join(repo, "alias.ts");
    rmSync(original); symlinkSync(destination, original); symlinkSync(destination, alias);
    const search = async (file: string, view?: string) => call<Search>("search_bugs", { ledger_ids: [ledger, other.ledger_id], file, ...(view ? { view } : {}) });
    expect((await call<Search>("list_bugs", { ledger_id: ledger, file: original })).bugs.map(bug => bug.bug_id)).toEqual([first.bug_id]);
    expect((await search(original)).bugs.map(address).sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)))
      .toEqual([address(first), address(otherTarget)].sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)));
    expect((await search(original, "compact")).bugs.map(address).sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)))
      .toEqual([address(first), address(otherTarget)].sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)));
    expect((await search(alias)).bugs.map(address).sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)))
      .toEqual([address(target), address(otherTarget)].sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)));
    expect(await call("mark_files_done", { ledger_id: ledger, paths: [original], actor_id: actor })).toMatchObject({ marked_done: 1, remaining: 1 });
    expect(await call("list_files", { ledger_id: ledger, status: "done" })).toMatchObject({ files: [{ path: "app.ts" }] });
    expect(await call("reset_files", { ledger_id: ledger, paths: [original] })).toMatchObject({ reset: 1, remaining: 2 });
    rmSync(original);
    expect((await search(original)).bugs.map(address)).toEqual([address(first)]);

    const aliasDir = join(repo, "dir-alias"), aliasLeaf = join(aliasDir, "added.ts");
    symlinkSync(join(repo, "nested"), aliasDir);
    rmSync(destination);
    expect((await search(aliasLeaf)).bugs.map(address).sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)))
      .toEqual([address(target), address(otherTarget)].sort((a, b) => a.ledger_id.localeCompare(b.ledger_id)));
    expect((await call<Search>("list_bugs", { ledger_id: ledger, file: aliasLeaf })).bugs.map(bug => bug.bug_id)).toEqual([target.bug_id]);
    expect(await call("mark_files_done", { ledger_id: ledger, paths: [aliasLeaf], actor_id: actor })).toMatchObject({ marked_done: 1, remaining: 1 });
    expect(await call("list_files", { ledger_id: ledger, status: "done" })).toMatchObject({ files: [{ path: "nested/added.ts" }] });
  });

  it("returns a request_id input error for unsupported leading NUL keys without writing", async () => {
    const base = { ledger_id: ledger, actor_id: actor, text: "Retry-key fixture" };
    for (const request_id of ["\0retry", "  \0retry"]) {
      await failure("append_ledger_note", { ...base, request_id }, "INVALID_TEXT", { field: "request_id" });
    }
    expect(db.prepare("SELECT count(*) AS n FROM ledger_notes WHERE ledger_id=?").get(ledger)).toEqual({ n: 0 });
    const valid = { ...base, request_id: "retry\0later" };
    const saved = await call("append_ledger_note", valid);
    expect(await call("append_ledger_note", valid)).toEqual(saved);
    expect(db.prepare("SELECT count(*) AS n FROM ledger_notes WHERE ledger_id=?").get(ledger)).toEqual({ n: 1 });
  });

  it("points rejected replacements to fields accepted by correct_bug", async () => {
    const bug = await report("Recorded fix", initialVerdict);
    const base = { ...address(bug), actor_id: actor, verify_commit: false, resolution: "fixed" };
    const fixed = await call<{ revision: number }>("resolve_bug", { ...base, expected_revision: bug.revision, commit_hash: "external-1" });
    await failure("resolve_bug", { ...base, expected_revision: fixed.revision, commit_hash: "external-2" }, "FORCE_REQUIRED",
      { error: expect.stringMatching(/changes\.commit_hash.*correct_bug with override_reason/) });
    const correction = { actor_id: actor, override_reason: "Checked the replacement" };
    const updated = await call<{ revision: number }>("correct_bug", { ...address(bug), ...correction, expected_revision: fixed.revision, verify_commit: false,
      changes: { commit_hash: "external-2" } });
    const changeResolution = { ...address(bug), ...correction, expected_revision: updated.revision };
    await failure("correct_bug", { ...changeResolution, changes: { resolution: "wont_fix" } }, "LEDGER_ERROR",
      { field: "changes.resolution_reason", example: { changes: { resolution: "wont_fix", resolution_reason: expect.any(String) } } });
    await call("correct_bug", { ...changeResolution, changes: { resolution: "wont_fix", resolution_reason: "By design" } });

    const duplicate = await report("Duplicate"), original = await report("Original target"), replacement = await report("New target");
    const marked = await call<{ revision: number }>("mark_duplicate", { ...address(duplicate), actor_id: actor, expected_revision: duplicate.revision,
      canonical_bug_ref: address(original), expected_target_revision: original.revision });
    const change = { ...address(duplicate), expected_revision: marked.revision, expected_target_revision: replacement.revision };
    await failure("mark_duplicate", { ...change, actor_id: actor, canonical_bug_ref: address(replacement) }, "FORCE_REQUIRED",
      { canonical_bug_ref: address(original), error: expect.stringMatching(/changes\.duplicate_of.*expected_target_revision.*correct_bug with override_reason/) });
    await call("correct_bug", { ...change, ...correction, changes: { duplicate_of: address(replacement) } });
  });

  it("keeps a resolved report in its resolution bucket after correcting its verdict", async () => {
    const bug = await report("Review after closure"), target = await report("Related report");
    const who = { ...address(bug), actor_id: "reviewer" };
    const closed = await call<{ revision: number }>("correct_bug", { ...who, expected_revision: bug.revision,
      override_reason: "Found earlier repair", changes: { resolution: "already_fixed" } });
    const current = { ...who, expected_revision: closed.revision };
    await failure("mark_duplicate", { ...current, canonical_bug_ref: address(target), expected_target_revision: target.revision },
      "FORCE_REQUIRED", { error: expect.stringMatching(/changes\.duplicate_of.*expected_target_revision.*correct_bug/) });
    await failure("verify_bug", { ...current, verdict: "refuted", rationale: "By design", counter_evidence: "Reviewed" },
      "FORCE_REQUIRED", { error: expect.stringMatching(/changes\.verdict.*verdict_rationale.*counter_evidence.*correct_bug/) });
    await call("correct_bug", { ...current, override_reason: "Rechecked the behavior",
      changes: { verdict: "refuted", verdict_rationale: "By design", counter_evidence: "Reviewed" } });
    expect(await call("ledger_summary", { ledger_id: ledger })).toMatchObject({
      total_bugs: 2, buckets: { already_fixed: 1, refuted: 0 }, resolution_verdict_matrix: { already_fixed: { refuted: 1 } },
    });
  });

  it("gives canonical and refuted recovery guidance before suggesting verification", async () => {
    const target = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "canonical target" });
    const canonical = await report("Canonical resolution", { ...initialVerdict, ledger_id: target.ledger_id });
    const duplicate = await report("Pending duplicate");
    const marked = await call<{ revision: number }>("mark_duplicate", { ...address(duplicate), expected_revision: duplicate.revision,
      canonical_bug_ref: address(canonical), expected_target_revision: canonical.revision, actor_id: actor });
    await failure("resolve_bug", { ...address(duplicate), expected_revision: marked.revision, actor_id: actor, resolution: "fixed" },
      "FORCE_REQUIRED", { canonical_bug_ref: address(canonical), suggested_tools: ["resolve_bug", "correct_bug"] });
    const duplicateRead = await call<{ bugs: Array<Record<string, unknown>> }>("get_bugs", {
      ledger_id: duplicate.ledger_id, bug_ids: [duplicate.bug_id], include_excerpts: false, check_files: false,
    });
    expect(duplicateRead.bugs[0]).toMatchObject({ revision: marked.revision, verdict: "pending", resolution: "open" });
    expect(await call("resolve_bug", { ...address(canonical), expected_revision: canonical.revision, actor_id: actor, resolution: "fixed" }))
      .toMatchObject({ resolution: "fixed" });

    const refuted = await report("Refuted report", { verdict: "refuted", verdict_rationale: "Not a defect.", counter_evidence: "The behavior is expected." });
    await failure("resolve_bug", { ...address(refuted), expected_revision: refuted.revision, actor_id: actor, resolution: "fixed" },
      "BUG_NOT_VERIFIED", { current_verdict: "refuted", suggested_tools: ["append_bug_note", "correct_bug"] });
    const pending = await report("Ordinary pending report");
    await failure("resolve_bug", { ...address(pending), expected_revision: pending.revision, actor_id: actor, resolution: "fixed" },
      "BUG_NOT_VERIFIED", { current_verdict: "pending", suggested_tools: ["verify_bug"] });
  });

  it("uses enqueue revisions to park work and rejects a stale queue observation", async () => {
    const { queue } = await call<{ queue: { queue_id: string } }>("create_queue", { ledger_id: ledger, name: "Checks", mode: "fifo", actor_id: actor });
    const base = { queue_id: queue.queue_id, actor_id: actor };
    const input = { ...base, request_id: "job", content: "First" };
    const first = await call<{ queue_revision: number; item: { item_id: string } }>("enqueue_queue_item", input);
    expect(first.queue_revision).toBe(2);
    const park = { ...base, reason: "Review", expected_queue_revision: first.queue_revision };
    await call("park_queue_item", { ...park, item_id: first.item.item_id });
    const batch = { ...base, request_id: "batch", items: [{ content: "Second" }, { content: "Third" }] };
    const added = await call<{ queue_revision: number; items: { item_id: string }[] }>("enqueue_queue_item", batch);
    expect(added.queue_revision).toBe(4);
    const item_id = added.items[0].item_id;
    await failure("park_queue_item", { ...park, item_id }, "REVISION_CONFLICT", { current_revision: 4 });
    await call("park_queue_item", { ...park, item_id, expected_queue_revision: added.queue_revision });
    for (const request of [input, batch]) {
      expect(await call("enqueue_queue_item", request)).toMatchObject({ created: false, queue_revision: 5 });
    }
  });

  it("parks an unreadable queue payload without changing it and takes the next entry", async () => {
    const created = await call<{ queue: { queue_id: string } }>("create_queue", { ledger_id: ledger, name: "damaged payload", mode: "fifo", actor_id: actor });
    const queue_id = created.queue.queue_id;
    const first = await call<{ item: { item_id: string } }>("enqueue_queue_item", { queue_id, request_id: "first", actor_id: actor, content: "blocked", data: { value: 1 } });
    const second = await call<{ item: { item_id: string } }>("enqueue_queue_item", { queue_id, request_id: "second", actor_id: actor, content: "healthy", data: { value: 2 } });
    const malformed = '{"value":';
    db.prepare("UPDATE queue_items SET data_json=? WHERE id=?").run(malformed, first.item.item_id);
    const before = await call<{ queue: { revision: number } }>("list_queue_items", { queue_id, include_data: false });
    const take = { queue_id, request_id: "take-next", actor_id: actor };
    const park = { queue_id, item_id: first.item.item_id, expected_queue_revision: before.queue.revision, actor_id: actor, reason: "Unreadable payload" };
    await failure("take_queue_item", take, "INVALID_JSON");
    await failure("park_queue_item", park, "INVALID_JSON");
    const parked = await call<{ queue: { revision: number }; item: Record<string, unknown> }>("park_queue_item", { ...park, include_data: false });
    expect(parked).toMatchObject({ queue: { revision: before.queue.revision + 1 }, item: { item_id: first.item.item_id, state: "parked" } });
    expect(parked.item).not.toHaveProperty("data");
    expect(db.prepare("SELECT data_json FROM queue_items WHERE id=?").get(first.item.item_id)).toEqual({ data_json: malformed });
    expect(await call("list_queue_items", { queue_id, include_data: false })).toMatchObject({ counts: { waiting: 1, reserved: 0, parked: 1, done: 0, total: 2 } });
    expect(await call("take_queue_item", take)).toMatchObject({ item: { item_id: second.item.item_id, state: "reserved", data: { value: 2 } } });
  });

  it("reports invalid stored attachment encoding through the MCP after a cached read", async () => {
    const stored = await call<AttachmentMetadata>("add_attachment", { ledger_id: ledger, name: "encoded evidence", content: "\ufffd", actor_id: actor });
    expect(await call("read_attachment", { attachment_id: stored.attachment_id, expected_hash: stored.hash }))
      .toMatchObject({ value: "\ufffd", hash: stored.hash });
    db.prepare("UPDATE attachments SET content=CAST(x'FF' AS TEXT) WHERE id=?").run(stored.attachment_id);
    expect(db.prepare("SELECT hex(CAST(content AS BLOB)) AS bytes FROM attachments WHERE id=?").get(stored.attachment_id))
      .toEqual({ bytes: "FF" });
    await failure("read_attachment", { attachment_id: stored.attachment_id, expected_hash: stored.hash },
      "ATTACHMENT_INTEGRITY_ERROR", { field: "attachment_id" });
  });

  it("keeps direct file uploads opt-in and recovers from a misconfigured directory", async () => {
    const { tools } = await client!.listTools();
    expect(tools.some(tool => tool.name === "add_attachment_from_file")).toBe(false);
    const textUpload = tools.find(tool => tool.name === "add_attachment");
    expect(textUpload?.description).toContain("how_to_use_this_mcp(section=limits)");
    expect(textUpload?.description).not.toContain("add_attachment_from_file");
    expect((await call<{ guide: string }>("how_to_use_this_mcp", { section: "limits" })).guide).toContain("mcp-call.mjs add_attachment --content-file");
    await connectClient(join(work, "missing-staging"));
    expect((await client!.listTools()).tools.find(tool => tool.name === "add_attachment")?.description).toContain("use add_attachment_from_file");
    await failure("add_attachment_from_file", {
      ledger_id: ledger, actor_id: actor, name: "evidence.txt", path: "evidence.txt",
      expected_sha256: "0".repeat(64), request_id: "invalid-directory",
    }, "ATTACHMENT_DIRECTORY_UNAVAILABLE");
    expect(await call("add_attachment", { ledger_id: ledger, actor_id: actor, name: "text", content: "fallback" }))
      .toMatchObject({ ledger_id: ledger, byte_length: 8 });
  });

  it("publishes the staging directory and replays an exact verified upload after removing the file", async () => {
    const evidence = Buffer.alloc(2_984_343, 0x78);
    Buffer.from("\uFEFFevidence \u00e9\n").copy(evidence);
    const { directory, upload } = await stageFileAttachment(evidence);
    const tool = (await client!.listTools()).tools.find(candidate => candidate.name === "add_attachment_from_file")!;
    expect(tool.description).toContain(directory);
    expect(tool.inputSchema.required).toEqual(expect.arrayContaining(["path", "expected_sha256", "request_id"]));
    expect(tool.inputSchema.properties).not.toHaveProperty("content");
    const stored = await call<AttachmentMetadata>("add_attachment_from_file", upload);
    expect(stored).toMatchObject({ ledger_id: ledger, subject_kind: "ledger", subject_id: ledger,
      byte_length: evidence.length, hash: upload.expected_sha256 });
    expect(stored).not.toHaveProperty("content");
    const row = db.prepare("SELECT content FROM attachments WHERE id=?").get(stored.attachment_id) as { content: string };
    expect(Buffer.from(row.content, "utf8").equals(evidence)).toBe(true);
    rmSync(join(directory, upload.path));
    await call("close_ledger", { ledger_id: ledger });
    expect(await call("add_attachment_from_file", upload)).toEqual(stored);
    await failure("add_attachment_from_file", { ...upload, request_id: "fresh-key" }, "LEDGER_CLOSED");
    await failure("add_attachment_from_file", { ...upload, ledger_id: "L-missing", request_id: "unknown-ledger" }, "LEDGER_NOT_FOUND");
    await failure("add_attachment_from_file", { ...upload, expected_sha256: "0".repeat(64) }, "REQUEST_ID_CONFLICT");
    expect(db.prepare("SELECT count(*) AS count FROM attachments").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT operation FROM operation_receipts").all()).toEqual([{ operation: "add_attachment_from_file" }]);
  });

  it("rejects new keyed bug reports on a sealed ledger before source access while replaying saved reports", async () => {
    const args = reportArguments("Replayable sealed report", { request_id: "before-seal", verdict: "refuted",
      verdict_rationale: "The fixture is not a defect.", counter_evidence: "The behavior was checked." });
    const saved = await call<Report>("report_bug", args);
    await call("close_ledger", { ledger_id: ledger });
    rmSync(join(repo, "app.ts"));
    expect(await call("report_bug", args)).toEqual(saved);
    await failure("report_bug", { ...args, request_id: "fresh-key" }, "LEDGER_CLOSED");
    await failure("report_bug", { ...args, request_id: undefined }, "LEDGER_CLOSED");
    expect(db.prepare("SELECT COUNT(*) AS count FROM bugs WHERE ledger_id=?").get(ledger)).toEqual({ count: 1 });
  });

  it("rejects forged file identity, unsupported bytes and paths outside the approved directory", async () => {
    const evidence = Buffer.from("Fixture bytes.");
    const { directory, upload } = await stageFileAttachment(evidence);
    const reject = (overrides: Record<string, unknown>, code: string) =>
      failure("add_attachment_from_file", { ...upload, ...overrides }, code);
    await reject({ expected_sha256: "0".repeat(64) }, "ATTACHMENT_HASH_MISMATCH");
    await reject({ expected_bytes: evidence.length - 1 }, "ATTACHMENT_SIZE_MISMATCH");
    await reject({ expected_context: { kind: "ledger", ledger_id: "other", record_id: "other" } }, "ATTACHMENT_CONTEXT_MISMATCH");
    const outside = join(work, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, upload.path), evidence);
    symlinkSync(join(outside, upload.path), join(directory, "symlink.txt"));
    symlinkSync(outside, join(directory, "symlink-dir"));
    linkSync(join(directory, upload.path), join(directory, "hardlink.txt"));
    await reject({ path: "../outside/evidence.txt" }, "INVALID_ATTACHMENT_PATH");
    await reject({ path: join(outside, upload.path) }, "INVALID_ATTACHMENT_PATH");
    await reject({ path: "symlink.txt" }, "ATTACHMENT_FILE_UNAVAILABLE");
    await reject({ path: "symlink-dir/evidence.txt" }, "ATTACHMENT_FILE_UNAVAILABLE");
    await reject({ path: "hardlink.txt" }, "ATTACHMENT_FILE_UNAVAILABLE");
    const oversized = join(directory, "oversized.txt");
    writeFileSync(oversized, "");
    truncateSync(oversized, ATTACHMENT_LIMIT_BYTES + 1);
    await reject({ path: "oversized.txt", expected_bytes: undefined }, "ATTACHMENT_TOO_LARGE");
    const invalid = Buffer.from([0xff]);
    writeFileSync(join(directory, "invalid.txt"), invalid);
    await reject({ path: "invalid.txt", expected_bytes: 1,
      expected_sha256: createHash("sha256").update(invalid).digest("hex") }, "INVALID_ATTACHMENT_CONTENT");
    renameSync(directory, join(work, "prior-staging"));
    mkdirSync(directory);
    writeFileSync(join(directory, upload.path), evidence);
    await reject({}, "ATTACHMENT_FILE_UNAVAILABLE");
    expect(db.prepare("SELECT count(*) AS count FROM attachments").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT count(*) AS count FROM operation_receipts").get()).toEqual({ count: 0 });
  });

  it("rolls back a file attachment when its retry receipt cannot be recorded", async () => {
    const { upload } = await stageFileAttachment(Buffer.from("Atomic fixture."));
    db.exec("CREATE TRIGGER fail_file_receipt BEFORE INSERT ON operation_receipts WHEN NEW.operation='add_attachment_from_file' BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END");
    try {
      await failure("add_attachment_from_file", upload, "SQLITE_CONSTRAINT_TRIGGER",
        { error: expect.stringContaining("fixture receipt failure") });
      expect(db.prepare("SELECT count(*) AS count FROM attachments").get()).toEqual({ count: 0 });
      expect(db.prepare("SELECT count(*) AS count FROM operation_receipts").get()).toEqual({ count: 0 });
    } finally {
      db.exec("DROP TRIGGER fail_file_receipt");
    }
    expect(await call("add_attachment_from_file", upload)).toMatchObject({ hash: upload.expected_sha256 });
  });

  it("keeps current linked work separate from saved receipts and queue state", async () => {
    const source = address(await report("Source")), target = address(await report("Target")), root = address(await report("Root"));
    const create = { source, target, actor_id: actor, request_id: "reference" };
    const saved = await call<Reference>("add_bug_reference", create);
    const { list_id } = await call("create_list", { ledger_id: ledger, name: "Checks", actor_id: actor });
    const { item_id } = await call("add_list_item", { list_id, content: "Review", actor_id: actor });
    const left = { kind: "bug", ledger_id: ledger, record_id: target.bug_id };
    const right = { kind: "item", ledger_id: ledger, record_id: item_id };
    const link = { left, right, actor_id: actor, request_id: "link" };
    const linked = await call("add_related_link", link);
    const { queue } = await call<{ queue: { queue_id: string } }>("create_queue", {
      ledger_id: ledger, name: "Checks", mode: "fifo", actor_id: actor,
    });
    await call("enqueue_queue_item", { queue_id: queue.queue_id, reference: right, request_id: "job", actor_id: actor });
    await call("mark_duplicate", { ...target, canonical_bug_ref: root, expected_revision: 1, expected_target_revision: 1, actor_id: actor });
    await call("mark_list_items_done", { item_ids: [item_id], actor_id: actor });
    const bug = { resolution: "open", verdict: "pending", actionable: false, canonical_bug_ref: root };
    expect(await call("list_bug_references", source)).toMatchObject({ references: [{ source: { actionable: true }, target: bug }] });
    expect(await call("list_related_links", right)).toMatchObject({ links: [{ left: { ...left, ...bug }, right: { ...right, task_status: "done" } }] });
    for (const tool of ["find_queue_items", "list_queue_items"]) {
      expect(await call(tool, { queue_id: queue.queue_id })).toMatchObject({ items: [{ state: "waiting", reference: { ...right, task_status: "done" } }] });
    }
    await call("reopen_list_items", { item_ids: [item_id], actor_id: actor });
    expect(await call("get_queue_item", { queue_id: queue.queue_id, sequence: 1 }))
      .toMatchObject({ item: { state: "waiting", reference: { task_status: "pending" } } });
    expect(saved.target).not.toHaveProperty("actionable");
    expect(linked.right).not.toHaveProperty("task_status");
    expect(await call("add_bug_reference", create)).toEqual(saved);
    expect(await call("add_related_link", link)).toEqual(linked);
  });

  it("shows who verified confirmed results and where duplicate work belongs in search, queues and filing hints", async () => {
    const target = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "canonical owner" });
    const canonical = await report("Canonical", { ...initialVerdict, ledger_id: target.ledger_id });
    const duplicate = await report("Duplicate", initialVerdict);
    const assigned = await call<{ revision: number }>("set_bug_work", {
      ...address(duplicate), expected_revision: duplicate.revision, actor_id: actor, assigned_to: "worker", work_state: "in progress",
    });
    const marked = await call<{ revision: number }>("mark_duplicate", {
      ...address(duplicate), expected_revision: assigned.revision, canonical_bug_ref: address(canonical), expected_target_revision: canonical.revision, actor_id: actor,
    });
    const query = { ledger_ids: [ledger], bug_id: duplicate.bug_id };
    expect(await call("search_bugs", query)).toMatchObject({ bugs: [{ ...address(duplicate), resolution: "open", verdict: "confirmed",
      actionable: false, self_verified: true, canonical_bug_ref: address(canonical), assigned_to: "worker", work_state: "in progress" }] });
    expect(await call("search_bugs", { ...query, view: "compact" })).toMatchObject({ bugs: [{ actionable: false, self_verified: true, duplicate_of: address(canonical) }] });
    expect(await call("search_bugs", { ...query, actionable_only: true })).toMatchObject({ total: 0, bugs: [] });
    const pair = await call<{ queue: { queue_id: string } }>("create_queue", { ledger_id: ledger, name: "Follow-up queue", mode: "fifo", actor_id: actor });
    const queue_id = pair.queue.queue_id;
    await call("enqueue_queue_item", { queue_id, request_id: "duplicate-queue", actor_id: actor,
      reference: { kind: "bug", ledger_id: ledger, record_id: duplicate.bug_id } });
    await call("resolve_bug", { ...address(canonical), expected_revision: canonical.revision, actor_id: actor, resolution: "fixed" });
    expect(await call("list_queue_items", { queue_id, include_bug_resolution: true })).toMatchObject({ items: [{ state: "waiting", reference: {
      resolution: "open", verdict: "confirmed", actionable: false, canonical_bug_ref: address(canonical),
    } }] });
    expect(await call("find_queue_items", { queue_id, unfinished_with_resolved_bug: true })).toMatchObject({ total: 0 });
    const entries = await call<{ items: { reference: { canonical_bug_ref: Address } }[] }>("find_queue_items", { queue_id });
    const references = entries.items.map(item => item.reference.canonical_bug_ref);
    expect(await call("get_compact_bugs", { references, fields: ["resolution", "actionable"] }))
      .toMatchObject({ outcomes: [{ ...address(canonical), resolution: "fixed", actionable: false }] });
    expect(await call("remaining_work", { ledger_id: ledger })).toMatchObject({ total: 0, pending_queue_items: 1, records: [] });
    expect(await call("remaining_work", { project_key: "customer-sdk", kind: "task", assigned_to: "unrelated" }))
      .toMatchObject({ total: 0, pending_queue_items: 1 });
    expect(await call("ledger_summary", { ledger_id: ledger })).toMatchObject({ pending_queue_items: 1, suggested_action: null });
    await failure("close_ledger", { ledger_id: ledger }, "WORK_REMAINS", {
      pending_queue_items: 1, suggested_tools: expect.arrayContaining(["find_queue_items", "list_queues", "list_queue_items"]),
    });
    expect(await call("find_queue_items", { ledger_ids: [ledger], state: "waiting" }))
      .toMatchObject({ total: 1, items: [{ queue_id }] });

    const filing = { ...reportArguments("Another finding"), request_id: "triage-hint-retry" };
    const filingCounts = () => db.prepare(`SELECT (SELECT count(*) FROM bugs) AS bugs,
      (SELECT count(*) FROM bug_events) AS events, (SELECT count(*) FROM operation_receipts) AS receipts`).get();
    const beforeFiling = filingCounts();
    db.exec("CREATE TRIGGER fail_base_receipt BEFORE INSERT ON operation_receipts WHEN NEW.operation='report_bug' BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END");
    const failed = await client!.callTool({ name: "report_bug", arguments: filing });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("fixture receipt failure");
    expect(filingCounts()).toEqual(beforeFiling);
    db.exec("DROP TRIGGER fail_base_receipt");
    const first = await call("report_bug", filing);
    expect(first).toMatchObject({ existing_bugs_on_same_file: [{ bug_id: duplicate.bug_id, resolution: "open", actionable: false,
      canonical_bug_ref: address(canonical) }] });
    const legacyReceipt = db.prepare("SELECT result_json FROM operation_receipts WHERE operation='report_bug' AND request_id=?")
      .pluck().get(filing.request_id) as string;
    expect(Object.keys(JSON.parse(legacyReceipt).existing_bugs_on_same_file[0]).sort()).toEqual(["bug_id", "resolution", "title", "verdict"]);
    await call("correct_bug", { ...address(duplicate), expected_revision: marked.revision, actor_id: actor,
      override_reason: "Synthetic reclassification", changes: { duplicate_of: null } });
    expect(await call("report_bug", filing)).toEqual(first);
  });

  it.each([{ columns: [] as string[] }, { columns: ["rowid"] }, { columns: ["rowid", "_rowid_"] }])
  ("pages triage edits after a move with shadowed rowid columns $columns", async ({ columns }) => {
    for (const column of columns) addLegacyColumn(db, "edit_log", `"${column}" TEXT`);
    const target = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "Destination" });
    const canonical = await report("Canonical", initialVerdict);
    const duplicate = await report("Duplicate");
    const refuted = await report("To be refuted");
    const selected = { ledger_ids: [ledger] };
    const before = await call<{ change_cursor: string }>("summarize_ledgers", selected);
    const marked = await call<{ revision: number }>("mark_duplicate", { ...address(duplicate), canonical_bug_ref: address(canonical),
      expected_revision: duplicate.revision, expected_target_revision: canonical.revision, actor_id: actor });
    const checked = await call<{ revision: number }>("verify_bug", { ...address(refuted), expected_revision: refuted.revision, actor_id: "reviewer",
      verdict: "refuted", rationale: "Fixture disproves report", counter_evidence: "Reviewed both fixture paths" });
    expect(await call("summarize_ledgers", selected)).toMatchObject({ counts: { open: 3, actionable_open: 1 } });
    const moved = await call<Address>("move_bug", { ...address(duplicate), expected_revision: marked.revision, target_ledger_id: target.ledger_id, actor_id: actor });
    const first = await call<{ next_cursor: string }>("list_bug_changes", { ...selected, cursor: before.change_cursor, limit: 1 });
    expect(first).toMatchObject({ has_more: true, returned: 0, changes: [], triage_changes: [{ ledger_id: ledger,
      current_ledger_id: target.ledger_id, current_bug_id: moved.bug_id, event_type: "duplicate_marked" }] });
    const second = await call<{ next_cursor: string }>("list_bug_changes", { ...selected, cursor: first.next_cursor, limit: 1 });
    expect(second).toMatchObject({ has_more: true, returned: 0, changes: [], triage_changes: [{ ledger_id: ledger,
      current_ledger_id: ledger, current_bug_id: refuted.bug_id, event_type: "refuted" }] });
    // The move is reported to monitors of both ledgers, addressed to its destination.
    const third = await call<{ next_cursor: string }>("list_bug_changes", { ...selected, cursor: second.next_cursor, limit: 1 });
    const movedEvent = { ledger_id: target.ledger_id, from_ledger_id: ledger, current_ledger_id: target.ledger_id, current_bug_id: moved.bug_id, event_type: "moved" };
    expect(third).toMatchObject({ has_more: false, returned: 0, changes: [], triage_changes: [movedEvent] });
    expect(await call("list_bug_changes", { ledger_ids: [target.ledger_id] })).toMatchObject({ triage_changes: [movedEvent] });
    const { after_id } = JSON.parse(Buffer.from(before.change_cursor, "base64url").toString("utf8"));
    const legacy = Buffer.from(JSON.stringify({ version: 1, scope: [ledger], after_id })).toString("base64url");
    expect(await call("list_bug_changes", { ...selected, cursor: legacy })).toMatchObject({ returned: 0, triage_changes: [
      { event_type: "duplicate_marked" }, { event_type: "refuted" }, { event_type: "moved" },
    ] });
    await call("correct_bug", { ...address(refuted), expected_revision: checked.revision, actor_id: actor,
      override_reason: "Review refuted status", changes: { verdict: "pending" } });
    expect(await call("list_bug_changes", { ...selected, cursor: third.next_cursor })).toMatchObject({ triage_changes: [
      { current_bug_id: refuted.bug_id, event_type: "refutation_cleared" },
    ] });
  });

  it("reports an unsupported history layout instead of silently omitting triage changes", async () => {
    const bug = await report("History layout check");
    for (const column of ["rowid", "_rowid_", "oid"]) addLegacyColumn(db, "edit_log", `"${column}" TEXT`);
    await failure("list_bug_changes", { ledger_ids: [ledger] }, "UNSUPPORTED_HISTORY_LAYOUT");
    await failure("get_bugs", { ledger_id: ledger, bug_ids: [bug.bug_id], include_history: true,
      include_excerpts: false, check_files: false }, "UNSUPPORTED_HISTORY_LAYOUT");
  });

  it("lists project notes when the stored table has a custom column", async () => {
    const { project_id } = await call<{ project_id: string }>("create_project", { project_key: "custom-project", name: "Custom project", actor_id: actor });
    const { note_id } = await call<{ note_id: string }>("append_project_note", { project_id, actor_id: actor, text: "Retained note" });
    db.exec("ALTER TABLE project_notes ADD COLUMN custom_label TEXT");
    db.prepare("UPDATE project_notes SET custom_label='local metadata' WHERE id=?").run(note_id);
    const result = await call<{ notes: Record<string, unknown>[] }>("list_project_notes", { project_id });
    expect(result.notes).toEqual([{ note_id, project_id, actor_id: actor, text: "Retained note", model: null, created_at: expect.any(String) }]);
  });

  it("provides a small guide index, exact sections and compatible default output", async () => {
    const instructions = client!.getInstructions();
    expect(instructions).toContain('how_to_use_this_mcp(section="index")');
    expect(instructions).toMatch(/find_ledgers.*name_fragment.*without dir/);
    expect(instructions).toMatch(/request_id.*original call.*unchanged/);
    expect(instructions).toContain("Without request_id check current state first");
    const identity = await call<{ guide: string }>("how_to_use_this_mcp", { section: "identity" });
    expect(identity.guide).toMatch(/repo_path.*metadata_only/);
    const full = await call<{ guide: string }>("how_to_use_this_mcp", {});
    const { guide: index } = await call<{ guide: string }>("how_to_use_this_mcp", { section: "index" });
    const keys = index.split("\n").map(line => line.split(": ")[0]);
    expect(keys).toContain("recovery");
    expect(index.length).toBeLessThan(1000);
    for (const key of keys) {
      const part = await call<{ guide: string }>("how_to_use_this_mcp", { section: key });
      expect(part.guide).toContain("\n-");
      expect(full.guide).toContain(part.guide);
      expect(part.guide.length).toBeLessThan(full.guide.length);
      if (key === "reads") {
        expect(part.guide).toContain("list_bug_notes");
        expect(part.guide).toContain("read_bug_note");
      }
    }
    const limits = await call<{ guide: string }>("how_to_use_this_mcp", { section: "limits" });
    expect(await call("how_to_use_this_mcp", { section: " Limits " })).toEqual(limits);
    expect(await call("how_to_use_this_mcp", { section: "Work Lists" }))
      .toEqual(await call("how_to_use_this_mcp", { section: "work_lists" }));
    expect(limits.guide).toContain("list_bug_notes");
    expect(limits.guide).toContain("Get the metadata_only flag in full bug records from get_bugs");
    expect(limits.guide).not.toContain("RESULTS, CONFLICTS AND TRUST");
    await failure("how_to_use_this_mcp", { section: "made_up" }, "section");
  }, 15_000);

  it("reads twenty short notes by default and keeps explicit limits and continuations", async () => {
    const ref = address(await report("Handoff notes"));
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      const { note_id } = await call<{ note_id: string }>("append_bug_note", { ...ref, actor_id: actor, text: `Check ${i}` });
      ids.unshift(note_id);
    }
    type Page = { notes: { note_id: string }[]; next_cursor: string | null };
    const first = await call<Page>("list_bug_notes", ref);
    expect(first.notes.map(note => note.note_id)).toEqual(ids.slice(0, 20));
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(16_384);
    expect(await call("list_bug_notes", { ...ref, cursor: first.next_cursor }))
      .toMatchObject({ notes: [{ note_id: ids[20] }], next_cursor: null });
    expect(await call("list_bug_notes", { ...ref, limit: 1 })).toMatchObject({ notes: [{ note_id: ids[0] }] });
  });

  it("fits a cursor-free note page within the exact byte budget", async () => {
    const bug = await report("Exact note budget");
    const selection = { ...address(bug), include_text: false };
    const a = await call<{ note_id: string }>("append_bug_note", { ...address(bug), actor_id: actor, text: "One" });
    const b = await call<{ note_id: string }>("append_bug_note", { ...address(bug), actor_id: actor, text: "Two" });
    const result = await call("list_bug_notes", { ...selection, max_bytes: 999 });
    expect(result).toMatchObject({ notes: [{ note_id: b.note_id }, { note_id: a.note_id }], next_cursor: null });
    const exactBytes = Buffer.byteLength(JSON.stringify(result));
    const exact = await call("list_bug_notes", { ...selection, max_bytes: exactBytes });
    expect(exact).toEqual({ ...result, max_bytes: exactBytes });
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(exactBytes);
    await failure("list_bug_notes", { ...selection, max_bytes: exactBytes - 1 }, "BUDGET_TOO_SMALL");
    await failure("list_bug_notes", { ...selection, max_bytes: exactBytes, limit: 1 }, "BUDGET_TOO_SMALL");
    const firstPage = await call<{ next_cursor: string }>("list_bug_notes", { ...selection, max_bytes: 999, limit: 1 });
    expect(firstPage.next_cursor).toEqual(expect.any(String));
    expect(await call("list_bug_notes", { ...selection, max_bytes: exactBytes, cursor: firstPage.next_cursor }))
      .toMatchObject({ notes: [{ note_id: a.note_id }], next_cursor: null });
  });

  it("keeps a valid note page when terminal lookahead reaches malformed stored text", async () => {
    const ref = address(await report("Unreadable older note"));
    const seq = db.prepare("SELECT seq FROM bugs WHERE ledger_id=?").pluck().get(ref.ledger_id);
    const insert = db.prepare("INSERT INTO bug_notes(ledger_id,bug_seq,created_at,actor,text) VALUES(?,?,?,'a',?)");
    insert.run(ref.ledger_id, seq, "2000-01-01T00:00:01.000Z", Buffer.from([255]));
    insert.run(ref.ledger_id, seq, "2000-01-01T00:00:02.000Z", "x");
    insert.run(ref.ledger_id, seq, "2000-01-01T00:00:03.000Z", "y");
    const budget = { ...ref, max_bytes: 760 };
    const first = await call<{ next_cursor: string }>("list_bug_notes", budget);
    expect(first).toMatchObject({ total: 3, notes: [{ chunk: { value: "y" } }], next_cursor: expect.any(String) });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(budget.max_bytes);
    const second = await call<{ next_cursor: string }>("list_bug_notes", { ...budget, limit: 1, cursor: first.next_cursor });
    expect(second).toMatchObject({ notes: [{ chunk: { value: "x" } }], next_cursor: expect.any(String) });
    await failure("list_bug_notes", { ...budget, limit: 1, cursor: second.next_cursor }, "INVALID_STORED_FIELD", { field: "text" });
    expect(await call("list_bug_notes", { ...budget, include_text: false }))
      .toMatchObject({ notes: [{ note_index: 2 }, { note_index: 1 }, { note_index: 0 }], next_cursor: null });
  });

  it("returns a fitting note prefix when the next note has invalid stored text", async () => {
    const ref = address(await report("Unreadable second note"));
    const seq = db.prepare("SELECT seq FROM bugs WHERE ledger_id=?").pluck().get(ref.ledger_id);
    const insert = db.prepare("INSERT INTO bug_notes(ledger_id,bug_seq,created_at,actor,text) VALUES(?,?,?,'a',?)");
    insert.run(ref.ledger_id, seq, "2000-01-01T00:00:01.000Z", Buffer.from([255]));
    insert.run(ref.ledger_id, seq, "2000-01-01T00:00:02.000Z", "healthy recent note");
    const first = await call<{ notes: unknown[]; next_cursor: string }>("list_bug_notes", { ...ref, limit: 1, max_bytes: 1000 });
    expect(first.next_cursor).toEqual(expect.any(String));
    const budget = Buffer.byteLength(JSON.stringify(first));
    const page = await call<{ notes: unknown[]; next_cursor: string }>("list_bug_notes", { ...ref, limit: 2, max_bytes: budget });
    expect(page.notes).toMatchObject([{ chunk: { value: "healthy recent note" } }]);
    expect(page.next_cursor).toEqual(expect.any(String));
    await failure("list_bug_notes", { ...ref, cursor: page.next_cursor, max_bytes: budget }, "INVALID_STORED_FIELD", { field: "text" });
  });

  it("counts escaped data, omitted addresses and lookup errors against strict full-bug budgets", async () => {
    const small = address(await report("Small", { evidence: 'line "\u00e9"\n'.repeat(50) }));
    const big = address(await report("Large", { evidence: "\u00e9".repeat(9000) }));
    const last = address(await report("Tail"));
    for (let i = 0; i < 15; i++) await call("append_bug_note", { ...big, actor_id: actor, text: i + " " + "note".repeat(450) });
    const bytes = (result: unknown) => Buffer.byteLength(JSON.stringify(result));
    type Page = { bugs: (Address & { notes: unknown[] })[]; omitted: (string | Address)[]; read_hint?: string };
    for (const name of ["get_bugs", "get_bugs_across_ledgers"]) {
      const local = name === "get_bugs";
      const refs = (values: Address[]) => local ? values.map(ref => ref.bug_id) : values;
      const input = (...values: Address[]) => ({ check_files: false, ...(local ? { ledger_id: ledger, bug_ids: refs(values) } : { references: values }) });
      const legacy = await call<Page>(name, { ...input(big), max_chars: 1000 });
      expect(legacy.bugs[0].notes).toHaveLength(15);
      expect(bytes(legacy)).toBeGreaterThan(40000);
      expect(legacy).not.toHaveProperty("max_bytes");
      const large = await call<Page>(name, { ...input(big), max_bytes: 16384 });
      expect(large).toMatchObject({ bugs: [], omitted: refs([big]), first_record_omitted: true, budget_scope: "result_data", max_bytes: 16384 });
      for (const reader of ["get_compact_bugs", "read_bug_fields", "list_bug_notes"]) expect(large.read_hint).toContain(reader);
      expect(bytes(large)).toBeLessThanOrEqual(16384);
      const middle = await call<Page>(name, { ...input(small, big, big, last), include_notes: false, max_bytes: 16384 });
      expect(middle.bugs.map(address)).toEqual([small]);
      expect(middle.omitted).toEqual(refs([big, last]));
      expect(bytes(middle)).toBeLessThanOrEqual(16384);
      const expected = { ...await call<Page>(name, input(small, last)), budget_scope: "result_data", max_bytes: 1000 };
      const exact = bytes(expected);
      expect(exact).toBeLessThan(10000);
      expect(await call(name, { ...input(small, last), max_bytes: exact })).toEqual({ ...expected, max_bytes: exact });
      const short = await call<Page>(name, { ...input(small, last), max_bytes: exact - 1 });
      expect(short.omitted).toEqual(refs([last]));
      expect(bytes(short)).toBeLessThan(exact);
      await failure(name, { ...input(big), max_bytes: 1 }, "BUDGET_TOO_SMALL");
      await failure(name, { ...input(small), max_bytes: 16384, max_chars: 1000 }, "INVALID_MAX_BYTES");
    }
    const mixed = { references: [big, { ledger_id: "missing", bug_id: last.bug_id }, last], max_bytes: 1024 };
    const result = await call("get_bugs_across_ledgers", mixed);
    expect(result).toMatchObject({ errors: [{ code: "LEDGER_NOT_FOUND" }], bugs: [], omitted: [big, last], first_record_omitted: true });
    expect(bytes(result)).toBeLessThanOrEqual(1024);
    await failure("get_bugs_across_ledgers", { ...mixed, max_bytes: 100 }, "BUDGET_TOO_SMALL");
    await failure("get_bugs", { ledger_id: ledger, bug_ids: [big.bug_id, "B-999"], max_bytes: 1024 }, "BUG_NOT_FOUND");
  });

  it("preserves large task defaults and reaches every task in bounded pages", async () => {
    const { list_id } = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "budget", actor_id: actor });
    const expected = new Set<string>(), max_bytes = 16384;
    for (let i = 0; i < 35; i++) {
      const { item_id } = await call<{ item_id: string }>("add_list_item", { list_id, kind: "task", actor_id: actor,
        content: i + " " + "text".repeat(500), data: { value: "more".repeat(500) } });
      expected.add(item_id);
    }
    for (const [method, args, key, id] of [
      ["list_items", { list_id }, "items", "item_id"],
      ["search_tasks", { list_id }, "tasks", "item_id"],
      ["remaining_work", { ledger_id: ledger }, "records", "record_id"],
    ] as const) {
      const full = await call(method, args);
      expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(max_bytes);
      const seen: string[] = [];
      let cursor: string | null | undefined;
      do {
        const page = await call<{ next_cursor: string | null } & Record<typeof key, Record<string, string>[]>>(method, { ...args, max_bytes, cursor });
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(max_bytes);
        expect(page[key].length).toBeGreaterThan(0);
        seen.push(...page[key].map(row => row[id]));
        expect(seen.length).toBeLessThanOrEqual(35);
        cursor = page.next_cursor;
      } while (cursor);
      expect(new Set(seen)).toEqual(expected);
    }
  });

  it("reads recent notes with stable IDs, strict budgets and hash-pinned chunks", async () => {
    type Note = { note_id: string; note_index: number; actor: string; stored_bytes: number; chunk?: Omit<Field, "value_type">; text_omitted?: true };
    type NotePage = { total: number; notes: Note[]; next_cursor: string | null };
    const bug = await report("Recent note fixture");
    const ref = address(bug);
    const list = (args: Record<string, unknown> = {}) => call<NotePage>("list_bug_notes", { ...ref, ...args });
    expect(await list()).toMatchObject({ total: 0, notes: [], next_cursor: null });
    const first = await call<{ note_id: string }>("append_bug_note", { ...ref, actor_id: "first-reader", text: "First" });
    const text = `A\u{1f600} ${"x".repeat(1000)}`;
    const recipe = { ...ref, actor_id: "latest-reader", text, request_id: "newest-note-once" };
    const latest = await call<{ note_id: string }>("append_bug_note", recipe);
    expect(latest).toMatchObject({ ...ref, noted: true, note_id: expect.stringMatching(/^N-[a-f0-9]{32}$/) });
    expect(await call("append_bug_note", recipe)).toEqual(latest);
    const p = await list({ limit: 1, max_chars_per_note: 2 });
    const hash = createHash("sha256").update(JSON.stringify(text)).digest("hex");
    expect(p).toMatchObject({ total: 2, notes: [{
      note_id: latest.note_id, actor: "latest-reader", note_index: 1, stored_bytes: Buffer.byteLength(text), chunk: { value: "A", next_offset: 1, hash },
    }] });
    expect(p.next_cursor).not.toBeNull();
    const next = await list({ cursor: p.next_cursor, include_text: false });
    expect(next.notes).toMatchObject([{ note_id: first.note_id, note_index: 0 }]);
    expect(next.notes[0]).not.toHaveProperty("chunk");
    const bounded = await list({ limit: 1, max_bytes: 850 });
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(850);
    expect(bounded.notes).toMatchObject([{ note_id: latest.note_id, text_omitted: true }]);
    await failure("list_bug_notes", { ...ref, max_bytes: 1 }, "BUDGET_TOO_SMALL");
    expect(await call("read_bug_note", { note_id: latest.note_id, offset: 1, expected_hash: hash }))
      .toMatchObject({ ...ref, hash, value: text.slice(1), next_offset: null });
    await failure("read_bug_note", { note_id: latest.note_id, offset: 1 }, "EXPECTED_HASH_REQUIRED");
    await failure("read_bug_note", { note_id: latest.note_id, expected_hash: "0".repeat(64) }, "FIELD_CHANGED");
    await failure("read_bug_fields", { ...ref, selections: [{ field_path: ["notes"] }] }, "list_bug_notes");
    await call("append_bug_note", { ...ref, actor_id: actor, text: "New note changes membership" });
    await failure("list_bug_notes", { ...ref, cursor: p.next_cursor }, "CURSOR_STALE");
    const target = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "note move destination" });
    const moved = await call<Address>("move_bug", { ...ref, target_ledger_id: target.ledger_id, expected_revision: 1, actor_id: actor });
    expect(await call("read_bug_note", { note_id: latest.note_id })).toMatchObject({ ...address(moved), value: text, hash });
  }, 15_000);

  it("guides recovery when a project key is passed as an ID", async () => {
    const project_key = "customer_sdk";
    await failure("list_project_ledgers", { project_id: project_key }, "PROJECT_NOT_FOUND", {
      field: "project_id", retry: "after_refresh", error: expect.stringMatching(/find_projects.*project_id/),
    });
    const { projects } = await call<{ projects: { project_id: string }[] }>("find_projects", { project_key });
    expect(projects).toHaveLength(1);
    expect(await call("list_project_ledgers", { project_id: projects[0].project_id }))
      .toMatchObject({ total: 1, ledgers: [{ ledger_id: ledger }] });
  });

  it("distinguishes ledger names from IDs even when the name is unique in a project", async () => {
    await call("create_ledger", { project_key: "other", repo_path: repo, name: "current" });
    await failure("ledger_summary", { ledger_id: "current" }, "LEDGER_NOT_FOUND", {
      field: "ledger_id", retry: "after_refresh", error: expect.stringMatching(/find_ledgers.*name_fragment.*project_key.*repo_path.*ledger_id/),
    });
    expect(await call("find_ledgers", { name_fragment: "current" })).toMatchObject({ total: 2 });
    expect(await call("find_ledgers", { name_fragment: "current", project_key: "customer-sdk" }))
      .toMatchObject({ ledgers: [{ ledger_id: ledger, repo_path: repo }] });
  });

  it("guides recovery when a bug search includes a missing ledger ID", async () => {
    const missing = "L-0000000000000000";
    for (const view of ["summary", "compact"]) {
      await failure("search_bugs", { ledger_ids: [ledger, missing], view }, "LEDGER_NOT_FOUND", {
        field: "ledger_ids", retry: "after_refresh", missing_ledger_ids: [missing], error: expect.stringMatching(/find_ledgers.*ledger_ids/),
      });
    }
    const { ledgers } = await call<{ ledgers: { ledger_id: string }[] }>("find_ledgers", { project_key: "customer-sdk" });
    expect(ledgers).toMatchObject([{ ledger_id: ledger }]);
    expect(await call("search_bugs", { ledger_ids: [ledgers[0].ledger_id] })).toMatchObject({ total: 0, bugs: [] });
  });

  it("resolves exact legacy IDs across ledgers and adds linked resolution only when requested", async () => {
    const a = createLedger(db, { repo_path: repo, project_key: "customer-sdk", name: "legacy A" }).ledger_id;
    const b = createLedger(db, { repo_path: repo, project_key: "customer-sdk", name: "legacy B" }).ledger_id;
    const one = await report("First legacy", { ledger_id: a, ...initialVerdict });
    const two = await report("Second legacy", { ledger_id: b });
    const prefixed = await report("Prose mentions B-001, but this is a prefixed bug");
    expect(one.bug_id).toBe("B-001");
    expect(two.bug_id).toBe(one.bug_id);
    const exact = await call<Search>("search_bugs", { bug_id: one.bug_id, view: "compact", fields: ["title"], limit: 1 });
    expect(exact.total).toBe(2);
    const next = await call<Search>("search_bugs", { bug_id: one.bug_id, view: "compact", fields: ["title"], limit: 1, cursor: exact.next_cursor });
    expect([...exact.bugs, ...next.bugs].map(address).sort((x, y) => x.ledger_id.localeCompare(y.ledger_id)))
      .toEqual([address(one), address(two)].sort((x, y) => x.ledger_id.localeCompare(y.ledger_id)));
    expect(await call<Search>("search_bugs", { bug_id: prefixed.bug_id })).toMatchObject({ total: 1, bugs: [address(prefixed)] });
    const { queue } = await call<{ queue: { queue_id: string } }>("create_queue", { ledger_id: ledger, name: "Resolution check", mode: "fifo", actor_id: actor });
    const queue_id = queue.queue_id;
    await call("enqueue_queue_item", { queue_id, request_id: "linked-once", actor_id: actor,
      reference: { kind: "bug", ledger_id: one.ledger_id, record_id: one.bug_id } });
    await call("resolve_bug", { ...address(one), expected_revision: one.revision, resolution: "fixed", actor_id: "resolver" });
    const ordinary = await call<{ items: Array<{ reference: unknown }> }>("list_queue_items", { queue_id });
    expect(ordinary.items[0].reference).not.toHaveProperty("resolution");
    expect(await call("list_queue_items", { queue_id, include_bug_resolution: true }))
      .toMatchObject({ items: [{ state: "waiting", reference: { kind: "bug", record_id: one.bug_id, resolution: "fixed" } }] });
  }, 15_000);

  it("records a sanitized location without opening or later hashing large source files", async () => {
    const file = join(repo, "oversized.ts");
    writeFileSync(file, "private fixture source");
    truncateSync(file, 17 * 1024 * 1024);
    const location = { path: "oversized.ts", start_line: 100, end_line: 101, metadata_only: true };
    const reported = await report("Sanitized report", { location, request_id: "sanitized-once" });
    expect(reported).toMatchObject({ locations: [location] });
    expect(await report("Sanitized report", { location, request_id: "sanitized-once" })).toEqual(reported);
    const full = await call<{ bugs: Array<{ locations: Record<string, unknown>[] }> }>("get_bugs", { ledger_id: ledger, bug_ids: [reported.bug_id] });
    expect(full.bugs[0].locations[0]).toMatchObject({ ...location, drift: "unavailable", reported_file_sha256: null, current_file_sha256: null, file_changed: null });
    expect(full.bugs[0].locations[0]).not.toHaveProperty("excerpt");
    expect(db.prepare("SELECT excerpt,content_hash,file_hash,metadata_only FROM bug_locations").get())
      .toEqual({ excerpt: "", content_hash: "", file_hash: null, metadata_only: 1 });
    const appended = await call("append_bug_locations", { ...address(reported), expected_revision: 1, actor_id: actor,
      locations: [{ ...location, start_line: 102, end_line: 103 }] });
    expect(appended).toMatchObject({ added_count: 1, locations: [{ content_hash: null, reported_file_sha256: null, metadata_only: true }] });
  });

  it("does not claim unchanged drift for lossy historical source captures", async () => {
    const file = join(repo, "app.ts"), valid = Buffer.from("A\ufffdB\n", "utf8");
    const oldBytes = Buffer.from([0x41, 0x80, 0x42, 0x0a]);
    const differentBytes = Buffer.from([0x41, 0x81, 0x42, 0x0a]);
    writeFileSync(file, valid);
    const bug = await report("Historical source encoding");
    const read = () => call<{ bugs: Array<{ locations: Record<string, unknown>[] }> }>("get_bugs", { ledger_id: ledger, bug_ids: [bug.bug_id] });
    const literal = (await read()).bugs[0].locations[0];
    expect(literal).toMatchObject({ drift: "unchanged", file_changed: false });
    expect(literal).not.toHaveProperty("current_file_non_utf8");

    // Recreate an old lossy capture: its range hash matches the decoded valid
    // replacement character, but its original whole-file hash used invalid bytes.
    db.prepare("UPDATE bug_locations SET file_hash=? WHERE ledger_id=?").run(createHash("sha256").update(oldBytes).digest("hex"), ledger);
    writeFileSync(file, differentBytes);
    expect((await read()).bugs[0].locations[0]).toMatchObject({ drift: "unavailable", file_changed: true, current_file_non_utf8: true,
      current_file_sha256: createHash("sha256").update(differentBytes).digest("hex") });
    writeFileSync(file, valid);
    expect((await read()).bugs[0].locations[0]).toMatchObject({ drift: "unavailable", file_changed: true });
    db.prepare("UPDATE bug_locations SET file_hash=NULL WHERE ledger_id=?").run(ledger);
    expect((await read()).bugs[0].locations[0]).toMatchObject({ drift: "unavailable", file_changed: null });

    writeFileSync(file, oldBytes);
    const lossy = await report("Capture lossy source");
    const captured = await call<{ bugs: Array<{ locations: Record<string, unknown>[] }> }>("get_bugs", { ledger_id: ledger, bug_ids: [lossy.bug_id] });
    expect(captured.bugs[0].locations[0]).toMatchObject({ excerpt: "A\ufffdB", drift: "unavailable", file_changed: false, current_file_non_utf8: true,
      reported_file_sha256: createHash("sha256").update(oldBytes).digest("hex") });
    expect(db.prepare("SELECT count(*) AS n FROM bugs WHERE ledger_id=?").get(ledger)).toEqual({ n: 2 });
    const metadata = await report("Record without source capture", { location: { path: "app.ts", start_line: 1, metadata_only: true } });
    expect(metadata).toMatchObject({ locations: [{ path: "app.ts", metadata_only: true }] });
    const batch = (check_files: boolean) => call<typeof captured>("get_bugs", {
      ledger_id: ledger, bug_ids: [lossy.bug_id, metadata.bug_id], check_files, include_excerpts: false,
    });
    const checked = await batch(true);
    expect(checked.bugs[0].locations[0]).toMatchObject({ current_file_non_utf8: true, file_changed: false });
    expect(checked.bugs[1].locations[0]).not.toHaveProperty("current_file_non_utf8");
    expect((await batch(false)).bugs[0].locations[0]).not.toHaveProperty("current_file_non_utf8");
  });

  it("rejects mixed capture modes for aliased ranges before attempting source capture", async () => {
    const file = join(repo, "oversized.ts");
    writeFileSync(file, "synthetic private source");
    truncateSync(file, 17 * 1024 * 1024);
    symlinkSync("oversized.ts", join(repo, "alias.ts"));
    const captured = { path: file, start_line: 1 };
    const metadata = { path: "alias.ts", start_line: 1, metadata_only: true };
    const conflict = "LOCATION_CAPTURE_CONFLICT";
    const bug = await report("Original bug");
    const before = archivedRows(ledger);
    for (const [first, second] of [[captured, metadata], [metadata, captured]]) {
      await failure("report_bug", reportArguments("No evidence should be captured", {
        location: first, additional_locations: [second],
      }), conflict);
      await failure("append_bug_locations", {
        ...address(bug), expected_revision: 1, actor_id: actor, locations: [first, second],
      }, conflict, { field: "locations", location_index: 1 });
    }
    expect(archivedRows(ledger)).toEqual(before);
    const existing = { path: "app.ts", start_line: 1 };
    expect(await call("append_bug_locations", {
      ...address(bug), expected_revision: 1, actor_id: actor, locations: [existing, { ...existing, metadata_only: true }],
    })).toMatchObject({ added_count: 0, duplicate_count: 2, revision: 1 });
    expect(archivedRows(ledger)).toEqual(before);
  });

  it("keeps the original append index through alias validation and resolved snippet conflicts", async () => {
    const bug = await report("Indexed append errors");
    const before = archivedRows(ledger);
    const args = { ...address(bug), expected_revision: 1, actor_id: actor };
    const stored = { path: "app.ts", start_line: 1 };
    const metadata = { path: "app.ts", start_line: 2, metadata_only: true };
    const outside = join(work, "outside.ts");
    writeFileSync(outside, "synthetic fixture");
    await failure("append_bug_locations", {
      ...args, locations: [stored, metadata, { path: outside, start_line: 1 }],
    }, "LOCATION_OUTSIDE_PROJECT", { field: "locations", location_index: 2 });
    await failure("append_bug_locations", {
      ...args, locations: [stored, metadata, { path: "app.ts", snippet: "second line" }],
    }, "LOCATION_CAPTURE_CONFLICT", { field: "locations", location_index: 2 });
    expect(archivedRows(ledger)).toEqual(before);
  });

  it("publishes actionable constraints in the compiled tool descriptions and keeps their validation", async () => {
    const tools = (await client!.listTools()).tools;
    const tool = (name: string) => {
      const found = tools.find(candidate => candidate.name === name);
      expect(found, name).toBeDefined();
      return found!;
    };
    type Schema = { description?: string; maxLength?: number; minItems?: number; maxItems?: number; properties?: Record<string, Schema> };
    const input = (name: string) => tool(name).inputSchema as Schema;
    const filing = tool("report_bug").description!;
    expect(filing).toContain("location.metadata_only=true");
    for (const field of ["verdict", "verdict_rationale", "counter_evidence"]) expect(filing).toContain(field);
    expect(filing).toContain("all three together"); expect(filing).toContain("pending"); expect(filing).toContain("request_id");
    expect(input("correct_bug").properties!.changes.description).toContain("When verdict is omitted or pending, omit both");
    expect(input("search_bugs").properties!.fields.description).toContain("Implies view=compact");
    expect(input("search_bugs").properties!.max_bytes.description).toContain("Implies view=compact");
    for (const name of ["add_attachment", "append_bug_note", "append_ledger_note", "report_bug"]) {
      expect(input(name).properties!.request_id).toMatchObject({ maxLength: 128 });
      expect(input(name).properties!.request_id.description).toContain("128");
    }
    const metadata = input("add_attachment").properties!.metadata.properties!;
    for (const field of ["role", "language", "compatibility"]) {
      expect(metadata[field]).toMatchObject({ maxLength: 128 }); expect(metadata[field].description).toContain("128");
    }
    expect(tool("add_attachment").description).toContain("128");
    expect(filing).toContain("find_similar_to_draft");
    expect(filing).toContain("concurrency");
    expect(tool("search_bugs").description).toContain("fields or max_bytes implies compact output");
    expect(tool("search_bugs").description).toContain("absolute path");
    expect(tool("list_bug_changes").description).not.toContain("catch up on everything");
    expect(input("search_bugs").properties!.changed_since.description).toContain("direction=incoming");
    expect(input("find_queue_items").properties!.unfinished_with_resolved_bug.description).toContain("directly linked");
    expect(tool("get_queue_item").description).toContain("item_id=reference.record_id");
    expect(tool("list_files").description).toContain("New Git paths require add_files");
    for (const name of ["assign_files", "mark_files_done", "reset_files"]) {
      expect(tool(name).description).toMatch(/original.*list_files/);
    }
    expect(input("remaining_work").properties!.assigned_to.description).toContain("blocking_reason");
    expect(tool("create_list").description).toContain("existing_list_id");
    expect(tool("search_prior_work").description).toContain("exact IDs from find_ledgers");
    expect(tool("get_compact_bugs").description).toContain("fields=[]");
    expect(tool("get_compact_bugs").description).toContain("reporter_actor");
    expect(tool("read_bug_note").description).toContain("JSON.stringify(text)");
    for (const name of ["add_attachment", "read_attachment"]) expect(tool(name).description).toContain("full raw UTF-8 content");
    await failure("read_bug_note", { note_id: "B-001" }, "list_bug_notes");
    await failure("read_bug_note", { ledger_id: ledger, bug_id: "B-001" }, "list_bug_notes");
    expect(filing).toContain("original project_key");
    expect(tool("find_similar_to_draft").description).toContain("does not search ledgers that are linked only through a project_id");
    expect(tool("find_similar_to_draft").description).toContain("list_project_ledgers and pass them to search_bugs");
    expect(tool("get_bugs").description).toContain("check_files=false");
    expect(tool("get_bugs").description).toContain("bug_ids as an array, even for one bug");
    expect(tool("get_bugs").description).toContain("get_bugs_across_ledgers for mixed ledgers or per-ID errors");
    for (const name of ["get_bugs", "get_bugs_across_ledgers"]) {
      expect(input(name).properties!.include_notes.description).toContain('get_compact_bugs with fields=["evidence_counts"]');
    }
    for (const name of ["verify_bug", "resolve_bug"]) {
      expect(input(name).properties!.expected_evidence_counts.description).toContain("this bug only");
    }
    expect(input("search_prior_work").properties!.seed.description).toContain('search_bugs with fields=["duplicate_of"]');
    expect(tool("list_items").description).toContain("include_data=false");
    expect(tool("project_summary").description).toContain("list_project_ledgers");
    expect(input("list_items").properties!.list_id.description).toContain("create_list or list_lists");
    expect(tool("read_attachment").description).toContain("attachment_id alone");
    expect(input("read_attachment").properties).not.toHaveProperty("ledger_id");
    expect(input("search_tasks").properties).toHaveProperty("include_resolution");
    expect(input("search_tasks").properties!.max_bytes.description).toContain("independently");
    expect(tool("get_compact_bugs").description).toContain("1-100");
    expect(tool("get_compact_bugs").description).toContain("across one or more ledgers");
    for (const name of ["get_compact_bugs", "search_bugs"]) {
      expect(tool(name).description).toContain('fields=["resolution","actionable"]');
      expect(tool(name).description).toContain("read_bug_fields");
    }
    expect(input("get_compact_bugs").properties!.references).toMatchObject({ minItems: 1, maxItems: 100 });
    expect(input("get_compact_bugs").properties!.references.description).toContain("batches of at most 100");
    expect(input("get_compact_bugs").properties!.references.description).toContain("unchanged ordered references and fields");
    expect(tool("get_bugs_across_ledgers").description).toContain("For metadata such as resolution or assigned_to, use get_compact_bugs");
    const wrongList = await client!.callTool({ name: "list_items", arguments: { list_id: ledger } });
    expect(wrongList.isError).toBe(true);
    expect(JSON.stringify(wrongList.content)).toContain("LIST_NOT_FOUND"); expect(JSON.stringify(wrongList.content)).toContain("list_lists");
    expect(await call("search_bugs", { ledger_ids: [ledger], max_bytes: 4096 })).toMatchObject({ view: "compact", max_bytes: 4096 });
    await failure("search_bugs", { ledger_ids: [ledger], view: "summary", max_bytes: 4096 }, "max_bytes requires view=compact");
    const guide = (await call<{ guide: string }>("how_to_use_this_mcp", {})).guide;
    expect(guide).toContain("bug_ids array, even for one bug");
    expect(guide).toContain("include_resolution=false"); expect(guide).toContain("without a mode gate");
  }, 15000);

  it("accepts 100 mixed-ledger compact references but rejects 101 regardless of the byte budget", async () => {
    const first = await report("Compact first ledger");
    const secondLedger = await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "compact second ledger" });
    const second = await report("Compact second ledger", { ledger_id: secondLedger.ledger_id });
    const references = Array.from({ length: 100 }, (_, index) => address(index % 2 === 0 ? first : second));
    const fields = ["title", "verdict", "resolution", "duplicate_of", "assigned_to", "work_state", "blocking_reason"];
    const page = await call<{ outcomes: Record<string, unknown>[]; next_cursor: string | null }>("get_compact_bugs", { references, fields, max_bytes: 65536 });
    expect(page.outcomes).toHaveLength(100); expect(page.next_cursor).toBeNull();
    for (const [index, record] of page.outcomes.entries()) {
      expect(record).toMatchObject({ kind: "record", input_index: index, ...references[index], revision: 1, verdict: "pending", resolution: "open",
        duplicate_of: null, assigned_to: null, work_state: null, blocking_reason: null });
      expect(record).not.toHaveProperty("evidence"); expect(record).not.toHaveProperty("reproduction"); expect(record).not.toHaveProperty("notes");
    }
    const invalid = await client!.callTool({ name: "get_compact_bugs", arguments: { references: [...references, references[0]], fields, max_bytes: 1048576 } });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("references"); expect(JSON.stringify(invalid.content)).toContain("100");
    const bounded = await call<{ outcomes: Record<string, unknown>[]; next_cursor: string | null }>("get_compact_bugs", { references, fields, max_bytes: 4096 });
    expect(bounded.outcomes.length).toBeGreaterThan(0); expect(bounded.outcomes.length).toBeLessThan(100); expect(bounded.next_cursor).not.toBeNull();
    const next = await call<{ outcomes: Record<string, unknown>[] }>("get_compact_bugs", { references, fields, max_bytes: 65536, cursor: bounded.next_cursor });
    expect(next.outcomes[0].input_index).toBe(bounded.outcomes.length);
    expect([...bounded.outcomes, ...next.outcomes].map(record => record.input_index)).toEqual(Array.from({ length: 100 }, (_, index) => index));
  }, 15000);

  it("bounds task discovery independently of resolution and preserves the legacy result", async () => {
    const list = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "Discovery", actor_id: actor });
    const contents = ["Find first task", "Find " + "x".repeat(25000), "Find last task"];
    const ids: string[] = [];
    for (const [index, content] of contents.entries()) {
      const task = await call<{ item_id: string }>("add_list_item", { list_id: list.list_id, content, actor_id: actor, data: { marker: index } });
      ids.push(task.item_id);
      db.prepare("UPDATE list_items SET created_at=? WHERE id=?").run(`2026-11-01T00:00:0${index}.000Z`, task.item_id);
    }
    await call("mark_list_items_done", { item_ids: [ids[0]], actor_id: actor, resolution: { programme: "r".repeat(20583) } });
    type Page = { tasks: Record<string, unknown>[]; total: number; returned: number; next_cursor: string | null; max_bytes?: number; budget_scope?: string };
    const legacy = await call<Page>("search_tasks", { ledger_ids: [ledger], limit: 3 });
    expect(legacy.total).toBe(3); expect(legacy.tasks[0].resolution).toEqual({ programme: "r".repeat(20583) });
    expect(legacy).not.toHaveProperty("max_bytes"); expect(legacy).not.toHaveProperty("budget_scope");
    const dataOnly = await call<Page>("search_tasks", { ledger_ids: [ledger], limit: 1, include_resolution: false, include_data: true });
    expect(dataOnly.tasks[0]).toHaveProperty("data", { marker: 0 }); expect(dataOnly.tasks[0]).not.toHaveProperty("resolution");
    let cursor: string | undefined;
    const tasks: Record<string, unknown>[] = [];
    for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
      const page = await call<Page>("search_tasks", { ledger_ids: [ledger], limit: 1, include_resolution: false, max_bytes: 2048, ...(cursor === undefined ? {} : { cursor }) });
      expect(page).toMatchObject({ total: 3, returned: 1, budget_scope: "result_data", max_bytes: 2048 });
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(2048);
      tasks.push(...page.tasks);
      if (page.next_cursor === null) { cursor = undefined; break; }
      expect(page.next_cursor).not.toBe(cursor); cursor = page.next_cursor;
    }
    expect(cursor).toBeUndefined(); expect(tasks.map(task => task.item_id)).toEqual(ids);
    expect(tasks[1]).toEqual({ item_id: ids[1], list_id: list.list_id, ledger_id: ledger, truncated: true });
    for (const task of tasks) expect(task).not.toHaveProperty("resolution");
    const stored = await call<Field>("read_list_item_field", { item_id: ids[1], field_path: ["content"], max_chars: 10 });
    expect(stored.value).toBe(contents[1].slice(0, 10)); expect(stored.next_offset).toBe(10);
    const budgetOnly = await call<Page>("search_tasks", { ledger_ids: [ledger], limit: 3, max_bytes: 2048 });
    expect(Buffer.byteLength(JSON.stringify(budgetOnly), "utf8")).toBeLessThanOrEqual(2048);
    expect(budgetOnly.tasks[0]).toEqual({ item_id: ids[0], list_id: list.list_id, ledger_id: ledger, truncated: true });
    await failure("search_tasks", { ledger_ids: [ledger], max_bytes: 1 }, "BUDGET_TOO_SMALL");
    await failure("search_tasks", { ledger_ids: [ledger], max_bytes: 0 }, "max_bytes");
  }, 15000);

  it("exposes attribution, compact actor/time projections and direct count guidance", async () => {
    const pending = await report("Pending SDK report"), confirmed = await report("Confirmed SDK report", { ...initialVerdict, severity: "high" });
    expect(pending).toMatchObject({ status: "pending", self_verified: false });
    expect(confirmed).toMatchObject({ status: "confirmed", self_verified: true });
    const full = await call<{ bugs: (Address & { self_verified: boolean })[] }>("get_bugs", { ledger_id: ledger,
      bug_ids: [pending.bug_id, confirmed.bug_id], check_files: false, include_excerpts: false });
    expect(full.bugs.map(bug => bug.self_verified)).toEqual([false, true]);
    const summary = await call<{ severity_counts: Record<string, number> }>("ledger_summary", { ledger_id: ledger });
    expect(summary.severity_counts).toMatchObject({ low: 1, high: 1 });

    const refs = [address(pending), address(confirmed)];
    const defaults = await call<{ outcomes: Record<string, unknown>[] }>("get_compact_bugs", { references: refs });
    expect(defaults.outcomes).toHaveLength(2);
    for (const record of defaults.outcomes) {
      expect(record.kind).toBe("record");
      expect(record).not.toHaveProperty("reporter_actor"); expect(record).not.toHaveProperty("created_at"); expect(record).not.toHaveProperty("tags");
    }
    const selected = await call<{ outcomes: Record<string, unknown>[] }>("get_compact_bugs", { references: refs, fields: ["reporter_actor", "created_at"] });
    expect(selected.outcomes).toHaveLength(2);
    for (const [index, record] of selected.outcomes.entries()) {
      expect(record).toMatchObject({ kind: "record", input_index: index, ...refs[index], reporter_actor: actor });
      expect(record.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/); expect(record).not.toHaveProperty("title");
    }
    const container = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "Unit tickets", actor_id: actor });
    const task = await call<{ item_id: string }>("add_list_item", { list_id: container.list_id, content: "Complete one fixture ticket", actor_id: actor });
    await call("mark_list_items_done", { item_ids: [task.item_id], actor_id: actor });
    expect(await call("search_tasks", { ledger_ids: [ledger], completed_since: "2000-01-01T00:00:00Z" })).toMatchObject({ total: 1, returned: 1 });
    const guide = (await call<{ guide: string }>("how_to_use_this_mcp", {})).guide;
    expect(guide).toContain("severity_counts instead of fetching full reports");
    expect(guide).toContain("completed_since; the response's total field is the count");
    const tools = (await client!.listTools()).tools;
    expect(tools.find(tool => tool.name === "ledger_summary")?.description).toContain("severity_counts");
    expect(tools.find(tool => tool.name === "search_tasks")?.description).toContain("completed_since");
    for (const name of ["read_bug_field", "append_bug_locations", "find_similar_to_draft", "add_bug_reference", "list_bug_references", "remove_bug_reference"]) {
      expect(tools.some(tool => tool.name === name)).toBe(true);
    }
  }, 15000);

  it("reads bounded stored fields and selected notes with continuity hashes", async () => {
    const bug = await report("Bounded field SDK report");
    await call("append_bug_note", { ...address(bug), actor_id: "first-observer", text: "First note details" });
    await call("append_bug_note", { ...address(bug), actor_id: "second-observer", text: "Second note details" });
    const value = "Preserve the original value.", hash = createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
    let offset = 0, combined = "";
    do {
      const chunk = await call<Field>("read_bug_field", { ...address(bug), field_path: ["smallest_safe_fix"], offset, max_chars: 7,
        ...(offset === 0 ? {} : { expected_hash: hash }) });
      expect(chunk).toMatchObject({ value_type: "string", length: value.length, hash, offset });
      expect(chunk.value.length).toBeLessThanOrEqual(7); combined += chunk.value;
      if (chunk.next_offset === null) break;
      expect(chunk.next_offset).toBeGreaterThan(offset); expect(chunk.next_offset).toBeLessThanOrEqual(value.length); offset = chunk.next_offset;
    } while (offset <= value.length);
    expect(combined).toBe(value);
    expect(await call<Field>("read_bug_field", { ...address(bug), field_path: ["notes", "1", "text"] }))
      .toMatchObject({ value: "Second note details", note_count: 2, note_index: 1 });
    expect(await call<Field>("read_bug_field", { ...address(bug), field_path: ["notes", "1", "actor"] }))
      .toMatchObject({ value: "second-observer", note_count: 2, note_index: 1 });
    await failure("read_bug_field", { ...address(bug), field_path: ["smallest_safe_fix"], offset: 1 }, "expected_hash");
    await failure("read_bug_field", { ...address(bug), field_path: ["smallest_safe_fix"], offset: 1, expected_hash: "0".repeat(64) }, "FIELD_CHANGED");
    await failure("read_bug_field", { ...address(bug), field_path: ["notes"] }, "INVALID_FIELD_PATH");
    expect(db.prepare("SELECT smallest_safe_fix FROM bugs WHERE ledger_id=?").get(ledger)).toEqual({ smallest_safe_fix: value });
  }, 15000);

  it("appends locations without replacing evidence and makes them searchable with revision guards", async () => {
    const bug = await report("Additional affected file SDK report");
    const original = db.prepare("SELECT * FROM bug_locations WHERE ledger_id=? ORDER BY idx").all(ledger);
    const location = { path: "nested/added.ts", start_line: 2, end_line: 3 };
    const added = await call<{ revision: number; added_count: number; duplicate_count: number; total_locations: number; locations: Record<string, unknown>[] }>(
      "append_bug_locations", { ...address(bug), expected_revision: bug.revision, actor_id: "location-observer", locations: [location] });
    expect(added).toMatchObject({ revision: bug.revision + 1, added_count: 1, duplicate_count: 0, total_locations: 2,
      locations: [{ idx: 1, ...location, reported_file_sha256: createHash("sha256").update(readFileSync(join(repo, location.path))).digest("hex") }] });
    expect(added.locations[0]).not.toHaveProperty("excerpt");
    expect(db.prepare("SELECT * FROM bug_locations WHERE ledger_id=? AND idx=0").all(ledger)).toEqual(original);
    const file = join(repo, location.path);
    expect(await call<Search>("search_bugs", { ledger_ids: [ledger], file })).toMatchObject({ total: 1, bugs: [{ bug_id: bug.bug_id }] });
    expect(await call<Search>("search_bugs", { ledger_ids: [ledger], dir: join(repo, "nested") })).toMatchObject({ total: 1, bugs: [{ bug_id: bug.bug_id }] });
    const beforeStale = db.serialize();
    await failure("append_bug_locations", { ...address(bug), expected_revision: bug.revision, actor_id: actor,
      locations: [{ path: "app.ts", start_line: 2 }] }, "REVISION_CONFLICT");
    expect(db.serialize()).toEqual(beforeStale);
    expect(await call("append_bug_locations", { ...address(bug), expected_revision: added.revision, actor_id: actor, locations: [location] }))
      .toMatchObject({ revision: added.revision, added_count: 0, duplicate_count: 1, total_locations: 2, locations: [] });
    expect(db.prepare("SELECT * FROM bug_locations WHERE ledger_id=? AND idx=0").all(ledger)).toEqual(original);
  }, 15000);

  it("finds unfiled candidates in closed project audits and references an archived target without changing it", async () => {
    const archive = (await call<{ ledger_id: string }>("create_ledger", { project_key: "customer-sdk", repo_path: repo, name: "archived" })).ledger_id;
    const foreign = (await call<{ ledger_id: string }>("create_ledger", { project_key: "foreign-project", repo_path: repo, name: "unrelated" })).ledger_id;
    const title = "Shared rounding loses fractional units";
    const target = await report(title, { ledger_id: archive, ...initialVerdict });
    await report(title, { ledger_id: foreign });
    const source = await report("Reference owner SDK report");
    await call("resolve_bug", { ...address(target), expected_revision: target.revision, resolution: "fixed", actor_id: "archive-resolver" });
    await call("close_ledger", { ledger_id: archive });
    const archived = archivedRows(archive), beforeSearch = db.serialize();
    const draft = await call<{ total: number; returned: number; max_bytes: number; matches: (Address & { preview?: { code_path: string; failure: string } })[] }>(
      "find_similar_to_draft", { ledger_id: ledger, title, threshold: 1 });
    expect(draft).toMatchObject({ total: 1, returned: 1, matches: [{ ...address(target), preview: { failure: "The fixture value is wrong." } }] });
    expect(Buffer.byteLength(JSON.stringify(draft), "utf8")).toBeLessThanOrEqual(draft.max_bytes);
    expect(await call("find_similar_to_draft", { ledger_id: ledger, title, threshold: 1, include_resolved: false })).toMatchObject({ total: 0, matches: [] });
    expect(db.serialize()).toEqual(beforeSearch);
    const ref = await call<Reference & { created: boolean }>("add_bug_reference", { source: address(source), target: address(target), actor_id: "reference-reviewer" });
    expect(ref).toMatchObject({ created: true, source: { ...address(source), title: "Reference owner SDK report" }, target: { ...address(target), title } });
    expect(await call("add_bug_reference", { source: address(source), target: address(target), actor_id: "retry-reviewer" }))
      .toMatchObject({ reference_id: ref.reference_id, created: false, actor_id: "reference-reviewer" });
    expect(await call("list_bug_references", address(source))).toMatchObject({ direction: "outgoing", total: 1, returned: 1,
      references: [{ reference_id: ref.reference_id, source: address(source), target: address(target) }] });
    expect(await call("list_bug_references", { ...address(target), direction: "incoming" })).toMatchObject({ total: 1, references: [{ reference_id: ref.reference_id }] });
    expect(await call<Field>("read_bug_field", { ...address(target), field_path: ["title"] })).toMatchObject({ value: title });
    expect(archivedRows(archive)).toEqual(archived);
    expect(await call("remove_bug_reference", { source: address(source), reference_id: ref.reference_id, actor_id: "reference-reviewer" })).toEqual({ reference_id: ref.reference_id, removed: true });
    expect(await call("remove_bug_reference", { source: address(source), reference_id: ref.reference_id, actor_id: "reference-reviewer" })).toEqual({ reference_id: ref.reference_id, removed: false });
    expect(await call("list_bug_references", { ...address(target), direction: "incoming" })).toMatchObject({ total: 0, references: [] });
    expect(archivedRows(archive)).toEqual(archived);
  }, 15000);

  it("applies whole-word and literal reporter filters in summary and compact views", async () => {
    const literalReporter = "finder-A", spacedReporter = " finder-A ";
    const exact: Report[] = [];
    for (const title of ["currency", "Currency rounding", "concurrency", "currency_code", "currencyCode", "currency\u0301"]) {
      const bug = await report(title, { actor_id: literalReporter });
      if (exact.length < 2) exact.push(bug);
    }
    const noted = await report("Note-only matching report", { actor_id: "finder-B" });
    await call("append_bug_note", { ...address(noted), actor_id: "observer", text: "Currency mismatch recorded" });
    const spaced = await report("currency independent", { actor_id: spacedReporter });
    for (const view of ["summary", "compact"]) {
      const projection = view === "compact" ? { fields: ["reporter_actor", "created_at", "severity"] } : {};
      const common = { ledger_ids: [ledger], query: "currency", view, ...projection };
      expect(await call<Search>("search_bugs", common)).toMatchObject({ total: 8, returned: 8 });
      const whole = await call<Search>("search_bugs", { ...common, whole_word: true });
      expect(whole.total).toBe(4);
      expect(new Set(whole.bugs.map(bug => bug.bug_id))).toEqual(new Set([...exact, noted, spaced].map(bug => bug.bug_id)));
      const personal = await call<Search>("search_bugs", { ...common, whole_word: true, reporter_actor: literalReporter });
      expect(personal.total).toBe(2); expect(new Set(personal.bugs.map(bug => bug.bug_id))).toEqual(new Set(exact.map(bug => bug.bug_id)));
      expect(await call<Search>("search_bugs", { ...common, whole_word: true, reporter_actor: spacedReporter }))
        .toMatchObject({ total: 1, bugs: [{ bug_id: spaced.bug_id }] });
      expect(await call<Search>("search_bugs", { ...common, whole_word: true, reporter_actor: "FINDER-A" })).toMatchObject({ total: 0, bugs: [] });
      if (view === "compact") for (const record of personal.bugs) {
        expect(record).toMatchObject({ reporter_actor: literalReporter, severity: "low" }); expect(record.created_at).toMatch(/^\d{4}-/);
      }
    }
    await failure("search_bugs", { ledger_ids: [ledger], whole_word: true }, "query");
  }, 15000);
});
