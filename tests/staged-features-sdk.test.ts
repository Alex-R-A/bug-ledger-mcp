import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, SCHEMA_VERSION, type Db } from "../src/db.js";
import type { ReadBugFieldsResult } from "../src/bug-fields.js";
import type { createProject, getProject, linkChildProject } from "../src/projects.js";
import { reportMcpFeedback, listMcpFeedback, triageMcpFeedback, type ListMcpFeedbackArgs, type McpFeedbackAcknowledgement, type McpFeedbackDetail, type McpFeedbackPage, type ReportMcpFeedbackArgs, type TriageMcpFeedbackArgs } from "../src/product-feedback.js";
import type { addAttachment, summarizeLedgers } from "../src/ops.js";
import type { createQueue, enqueueQueueItem, listQueueItems, parkQueueItem, takeQueueItem } from "../src/queues.js";

type Address = { ledger_id: string; bug_id: string };
type Report = Address & { revision: number };
type Project = ReturnType<typeof createProject>;
let work: string, repo: string, ledger: string, db: Db, client: Client | undefined;
const actor = "staged-sdk", model = "synthetic/staged-sdk/1";
const reviewed = { verdict: "confirmed", verdict_rationale: "The fixture value was inspected.", counter_evidence: "The expected value was checked." };

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-staged-sdk-")));
  repo = join(work, "project"); mkdirSync(repo);
  writeFileSync(join(repo, "app.ts"), "first line\nsecond line\nthird line\n");
  const database = join(work, "ledger.db"); db = openDb(database);
  client = new Client({ name: "staged-features-sdk", version: "test" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport); await client.listTools();
  ledger = (await call<{ ledger_id: string }>("create_ledger", { project_key: "staged-sdk", repo_path: repo, name: "fixture" })).ledger_id;
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
async function failure(name: string, args: Record<string, unknown>, expected: string): Promise<void> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.stringify(result.content)).toContain(expected);
}
function reportArgs(title: string, extra: Record<string, unknown> = {}) {
  return { ledger_id: ledger, title, location: { path: "app.ts", start_line: 1 },
    code_path: "Read the fixture.", invariant: "The fixture value must be preserved.", failure: "The value is lost.",
    reproduction: { steps: ["Inspect the fixture."], observed: "Missing value", expected: "Preserved value" },
    evidence: "Synthetic stored evidence.", smallest_safe_fix: "Preserve the value.", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: actor, model, ...extra };
}
function report(title: string, extra: Record<string, unknown> = {}) { return call<Report>("report_bug", reportArgs(title, extra)); }
function address(bug: Address): Address { return { ledger_id: bug.ledger_id, bug_id: bug.bug_id }; }
async function project(project_id: string) { return call<ReturnType<typeof getProject>>("get_project", { project_id }); }

describe("staged feature contracts through the compiled MCP SDK", () => {
  it("accepts returned normalized project keys and tags that grow beyond the write-input limit", async () => {
    const raw = "a".repeat(39999) + "\u0130", canonical = raw.toLowerCase();
    expect(raw).toHaveLength(40000); expect(canonical).toHaveLength(40001);
    const created = await call<{ ledger_id: string; project_key: string; tags: string[] }>("create_ledger", {
      project_key: raw, repo_path: repo, name: "long normalized identifiers", tags: [raw],
    });
    expect(created.project_key).toBe(canonical); expect(created.tags).toEqual([canonical]);
    expect(await call("find_ledgers", { project_key: canonical, tags: [canonical] })).toMatchObject({ total: 1, ledgers: [{ ledger_id: created.ledger_id }] });
    expect(await call("project_summary", { project_key: canonical })).toMatchObject({ project_key: canonical, ledger_counts: { total: 1 } });
    expect(await call("remaining_work", { project_key: canonical })).toMatchObject({ scope: { project_key: canonical } });
    const bug = await call<Report>("report_bug", reportArgs("long tag bug", { ledger_id: created.ledger_id, tags: [raw] }));
    expect(await call("list_bugs", { ledger_id: created.ledger_id, tag: canonical })).toMatchObject({ total: 1, bugs: [{ bug_id: bug.bug_id }] });
    expect(await call("search_bugs", { ledger_ids: [created.ledger_id], tags: [canonical] })).toMatchObject({ total: 1, bugs: [{ bug_id: bug.bug_id }] });
    const list = await call<{ list_id: string }>("create_list", { ledger_id: created.ledger_id, name: "legacy tags", actor_id: actor });
    const item = await call<{ item_id: string }>("add_list_item", { list_id: list.list_id, content: "legacy tag", actor_id: actor });
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(JSON.stringify([canonical]), item.item_id);
    const read = await call<{ list_revision: number }>("get_list_item", { item_id: item.item_id });
    expect(await call("search_tasks", { ledger_ids: [created.ledger_id], tags: [canonical] })).toMatchObject({ total: 1, tasks: [{ item_id: item.item_id }] });
    expect(await call("set_item_tags", { item_id: item.item_id, list_id: list.list_id, tags: [canonical], expected_list_revision: read.list_revision, actor_id: actor }))
      .toMatchObject({ changed: false, list_revision: read.list_revision });
    await failure("set_item_tags", { item_id: item.item_id, list_id: list.list_id, tags: [canonical + "x"], expected_list_revision: read.list_revision, actor_id: actor }, "INVALID_TAG");
    const expanding = "\u0130".repeat(40000), expanded = expanding.toLowerCase();
    expect(expanded).toHaveLength(80000);
    const maximum = await call<{ ledger_id: string }>("create_ledger", { project_key: expanding, tags: [expanding], repo_path: repo, name: "maximum expansion" });
    expect(await call("find_ledgers", { project_key: expanded, tags: [expanded] })).toMatchObject({ total: 1, ledgers: [{ ledger_id: maximum.ledger_id }] });
    await failure("create_ledger", { project_key: canonical, repo_path: repo, name: "too long" }, "40000");
    await failure("find_ledgers", { tags: ["a".repeat(120001)] }, "120000");
  });
  it("finds accented names and Greek sigma prefixes through the compiled MCP", async () => {
    const title = "CAF\u00c9 \u039f\u03a3\u0391";
    const bug = await report(title);
    const p = await call<Project>("create_project", { project_key: "unicode-search", name: title, actor_id: actor });
    const feedback = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", { request_id: "unicode-search", actor_id: actor, model, kind: "bug", title, description: "Test report." });
    await call("add_attachment", { ledger_id: ledger, name: title, content: "test", actor_id: actor });
    for (const query of ["caf\u00e9", "\u039f\u03a3"]) {
      expect(await call("find_projects", { name_fragment: query })).toMatchObject({ total: 1, projects: [{ project_id: p.project_id }] });
      expect(await call("search_bugs", { ledger_ids: [ledger], query })).toMatchObject({ total: 1, bugs: [{ bug_id: bug.bug_id }] });
      expect(await call("search_attachments", { ledger_ids: [ledger], query })).toMatchObject({ total: 1 });
      expect(await call("list_mcp_feedback", { query })).toMatchObject({ feedback: [{ feedback_id: feedback.feedback_id }] });
    }
  });
  it("pages project notes by their actual timestamp through the MCP", async () => {
    const p = await call<Project>("create_project", { project_key: "note-times", name: "note times", actor_id: actor });
    const first = await call<{ note_id: string }>("append_project_note", { project_id: p.project_id, text: "earlier", actor_id: actor });
    const second = await call<{ note_id: string }>("append_project_note", { project_id: p.project_id, text: "later", actor_id: actor });
    db.prepare("UPDATE project_notes SET created_at=? WHERE id=?").run("2000-01-01T02:10:00+02:00", first.note_id);
    db.prepare("UPDATE project_notes SET created_at=? WHERE id=?").run("2000-01-01T00:11:00Z", second.note_id);
    const page = await call<{ notes: Array<{ note_id: string; created_at: string }>; next_cursor: string }>("list_project_notes", { project_id: p.project_id, limit: 1 });
    expect(page.notes).toEqual([expect.objectContaining({ note_id: first.note_id, created_at: "2000-01-01T02:10:00+02:00" })]);
    expect(await call("list_project_notes", { project_id: p.project_id, limit: 1, cursor: page.next_cursor }))
      .toMatchObject({ notes: [{ note_id: second.note_id, created_at: "2000-01-01T00:11:00Z" }], next_cursor: null });
  });
  it("enforces new task tag limits without stranding older oversized sets", async () => {
    const list = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "tag boundaries", actor_id: actor });
    const atLimit = ["a".repeat(20000), "b".repeat(19993)], over = ["a".repeat(20000), "b".repeat(20000)];
    const item = await call<{ item_id: string }>("add_list_item", { list_id: list.list_id, content: "boundary", tags: atLimit, actor_id: actor });
    await failure("add_list_item", { list_id: list.list_id, content: "too many tags", tags: over, actor_id: actor }, "INVALID_TAG");
    const read = await call<{ list_revision: number }>("get_list_item", { item_id: item.item_id });
    expect(await call("set_item_tags", { item_id: item.item_id, list_id: list.list_id, tags: [...atLimit].reverse(), expected_list_revision: read.list_revision, actor_id: actor }))
      .toMatchObject({ changed: false, list_revision: read.list_revision });
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(JSON.stringify(over), item.item_id);
    expect(await call("set_item_tags", { item_id: item.item_id, list_id: list.list_id, tags: over, expected_list_revision: read.list_revision, actor_id: actor }))
      .toMatchObject({ changed: false, list_revision: read.list_revision });
    expect(await call("search_tasks", { ledger_ids: [ledger], tags: over })).toMatchObject({ total: 1, tasks: [{ item_id: item.item_id }] });
    await failure("set_item_tags", { item_id: item.item_id, list_id: list.list_id, tags: [over[0], "c".repeat(20000)], expected_list_revision: read.list_revision, actor_id: actor }, "INVALID_TAG");
  });
  it("accepts a year-zero summary start returned by a previous summary", async () => {
    const since = "0000-01-01T00:00:00+01:00";
    const first = await call<ReturnType<typeof summarizeLedgers>>("summarize_ledgers", { ledger_ids: [ledger], since });
    expect(first.interval?.since).toBe(since);
    const second = await call<ReturnType<typeof summarizeLedgers>>("summarize_ledgers", { ledger_ids: [ledger], since: first.interval!.since });
    expect(second.interval).toMatchObject({ since, filed: first.interval!.filed, closure_events: first.interval!.closure_events, reopening_events: first.interval!.reopening_events });
  });
  it("recovers an existing project after retrying a noncanonical project key", async () => {
    const args = { project_key: "Safety Audit", name: "Nightly", actor_id: actor };
    const created = await call<Project>("create_project", args);
    for (const project_key of ["Safety Audit", "safety_audit"]) {
      const response = await client!.callTool({ name: "create_project", arguments: { ...args, project_key } });
      expect(response.isError).toBe(true);
      if (!Array.isArray(response.content) || response.content[0]?.type !== "text") throw new Error("Expected structured error text");
      const error = JSON.parse(response.content[0].text) as { code: string; existing_project_id: string; suggested_tools: string[] };
      expect(error).toMatchObject({ code: "PROJECT_KEY_TAKEN", existing_project_id: created.project_id, suggested_tools: ["get_project"] });
      expect(error).toMatchObject({ error: expect.stringContaining("existing_project_id as project_id to get_project") });
      expect(await call("get_project", { project_id: error.existing_project_id })).toMatchObject({ project_id: created.project_id, project_key: "safety_audit" });
    }
  });
  it("advertises the new tools and conditional correction requirements", async () => {
    const tools = (await client!.listTools()).tools;
    const names = ["read_bug_fields", "park_queue_item", "resume_queue_item", "create_project", "find_projects", "get_project", "update_project", "append_project_note", "list_project_notes", "link_project_ledger", "unlink_project_ledger", "link_child_project", "unlink_child_project", "list_project_ledgers", "report_mcp_feedback", "list_mcp_feedback", "get_mcp_feedback", "triage_mcp_feedback"];
    for (const name of names) {
      const tool = tools.find(candidate => candidate.name === name);
      expect(tool?.description, name).toBeTruthy(); expect(tool?.outputSchema, name).toBeDefined();
    }
    const correction = tools.find(tool => tool.name === "correct_bug")!;
    const schema = JSON.stringify(correction.inputSchema);
    expect(schema).toContain("verdict_rationale"); expect(schema).toContain("counter_evidence"); expect(schema).toContain("pending");
    expect(schema).toMatch(/require|suppl/i);
    expect(JSON.stringify(correction.outputSchema)).toContain("logical");
    const getDescription = tools.find(tool => tool.name === "get_bugs")!.description!;
    expect(getDescription).toContain("include_excerpts=false"); expect(getDescription).toContain("check_files=false");
    const batchReader = tools.find(tool => tool.name === "read_bug_fields")!;
    expect(batchReader.description).toContain("next_offset equals offset");
    expect(batchReader.description).toContain("increase max_bytes or request fewer selections");
    expect(batchReader.description).toContain("at the maximum budget, use read_bug_field");
    expect(JSON.stringify(batchReader.outputSchema)).toContain("no text fitted");
    const guide = await call<{ guide: string }>("how_to_use_this_mcp", {});
    expect(guide.guide).toContain("instead of repeating unchanged");
    expect(guide.guide).toContain("at the maximum budget, use read_bug_field");
    for (const [name, field, minimum, maximum, range] of [
      ["list_queues", "max_chars", 1000, 40000, "1000..40000"],
      ["list_queue_items", "max_chars", 1000, 40000, "1000..40000"],
      ["list_ledger_notes", "max_chars", 1, 40000, "1..40000"],
      ["find_cross_ledger_duplicates", "limit", 1, 500, "1..500"],
    ] as const) {
      const schema = tools.find(tool => tool.name === name)!.inputSchema as { properties: Record<string, { minimum: number; maximum: number; description: string }> };
      expect(schema.properties[field]).toMatchObject({ minimum, maximum });
      expect(schema.properties[field].description).toContain(range);
    }
    const attachmentTools = ["add_attachment", "list_attachments", "read_attachment", "search_attachments"];
    const schemas = [tools.find(tool => tool.name === "add_attachment")!.inputSchema,
      tools.find(tool => tool.name === "search_attachments")!.inputSchema,
      ...attachmentTools.map(name => tools.find(tool => tool.name === name)!.outputSchema)];
    for (const schema of schemas) {
      const pending: unknown[] = [schema]; let descriptions = 0;
      while (pending.length) {
        const node = pending.pop();
        if (!node || typeof node !== "object") continue;
        const properties = (node as { properties?: Record<string, { description?: string }> }).properties;
        if (properties?.record_id) {
          descriptions++;
          expect(properties.record_id.description).toContain("matching the declared kind");
          expect(properties.record_id.description).toContain("Only kind=item permits");
          expect(properties.record_id.description).toContain("Supplied non-item IDs must be nonblank");
        }
        pending.push(...Object.values(node));
      }
      expect(descriptions).toBeGreaterThan(0);
    }
  });

  it("returns mixed field outcomes with typed hashes and a whole-result byte budget", async () => {
    const bug = await report("Batch field fixture"), ref = address(bug), evidence = "Synthetic stored evidence.";
    await call("append_bug_note", { ...ref, text: "An explicit note.", actor_id: actor });
    const hash = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
    const result = await call<ReadBugFieldsResult>("read_bug_fields", { ...ref, max_chars_per_field: 7, max_bytes: 4096,
      selections: [{ field_path: ["evidence"] }, { field_path: ["reproduction", "missing"] }, { field_path: ["notes", "0", "text"] },
        { field_path: ["evidence"], offset: evidence.length + 1, expected_hash: hash }, { field_path: ["evidence"], expected_hash: "0".repeat(64) }, { field_path: ["evidence"] }] });
    expect(result).toMatchObject({ ...ref, revision: 1, budget_scope: "result_data", max_bytes: 4096 });
    expect(result.outcomes).toMatchObject([
      { kind: "field", input_index: 0, value: evidence.slice(0, 7), hash, offset: 0, next_offset: 7 },
      { kind: "field_error", input_index: 1, code: "FIELD_NOT_FOUND" },
      { kind: "field", input_index: 2, value: "An expl", note_index: 0, note_count: 1 },
      { kind: "field_error", input_index: 3, code: "INVALID_OFFSET" },
      { kind: "field_error", input_index: 4, code: "FIELD_CHANGED", current_hash: hash },
      { kind: "field", input_index: 5, value: evidence.slice(0, 7), hash },
    ]);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(result.max_bytes);
    const tail = await call<ReadBugFieldsResult>("read_bug_fields", { ...ref, selections: [{ field_path: ["evidence"], offset: 7, expected_hash: hash }] });
    expect(tail.outcomes[0]).toMatchObject({ kind: "field", value: evidence.slice(7), next_offset: null });
    await failure("read_bug_fields", { ...ref, selections: [{ field_path: ["evidence"] }], max_bytes: 1 }, "BUDGET_TOO_SMALL");
    await failure("read_bug_fields", { ...ref, selections: [{ field_path: ["not_a_root"] }] }, "FIELD_NOT_FOUND");
    await failure("read_bug_fields", { ...ref, selections: [{ field_path: ["notes"] }] }, "INVALID_FIELD_PATH");
    await failure("read_bug_fields", { ...ref, selections: [{ field_path: ["evidence"], offset: 1 }] }, "expected_hash");
    await failure("read_bug_fields", { ...ref, selections: [] }, "selections");
  });

  it("commits resolution and advisory work together and distinguishes event counts from current cohorts", async () => {
    const fixed = await report("Fixed fixture", reviewed), already = await report("Already fixed fixture", reviewed), declined = await report("Won't fix fixture", reviewed);
    const resolved = await call<{ revision: number }>("resolve_bug", { ...address(fixed), expected_revision: 1, actor_id: actor, resolution: "fixed",
      work_patch: { assigned_to: "owner", work_state: "complete", blocking_reason: null } });
    expect(resolved.revision).toBe(2);
    expect(await call("get_bugs", { ledger_id: ledger, bug_ids: [fixed.bug_id], include_excerpts: false, check_files: false }))
      .toMatchObject({ bugs: [{ revision: 2, resolution: "fixed", assigned_to: "owner", work_state: "complete", blocking_reason: null }] });
    await failure("resolve_bug", { ...address(already), expected_revision: 1, actor_id: actor, resolution: "already_fixed", work_patch: {} }, "work_patch");
    await call("resolve_bug", { ...address(already), expected_revision: 1, actor_id: actor, resolution: "already_fixed" });
    await call("resolve_bug", { ...address(declined), expected_revision: 1, actor_id: actor, resolution: "wont_fix", resolution_reason: "Accepted fixture limitation." });
    await call("reopen_bug", { ...address(fixed), expected_revision: 2, actor_id: actor, reason: "The fixture recurred." });
    const summary = await call<ReturnType<typeof summarizeLedgers>>("summarize_ledgers", { ledger_ids: [ledger], since: "2000-01-01T00:00:00Z" });
    expect(summary.interval).toMatchObject({ closure_events: 3, reopening_events: 1, event_membership: "ledger_at_event", distinct_membership: "current_ledger",
      closure_events_by_resolution: { fixed: 1, already_fixed: 1, wont_fix: 1 },
      distinct_currently_closed: { total: 2, fixed: 0, already_fixed: 1, wont_fix: 1, counts_complete: true, missing_identity_events: 0, missing_current_identity: 0, missing_closure_history: 0 } });
    await failure("resolve_bug", { ...address(fixed), expected_revision: 2, actor_id: actor, resolution: "fixed", work_patch: { assigned_to: "stale" } }, "REVISION_CONFLICT");
    expect(await call("get_bugs", { ledger_id: ledger, bug_ids: [fixed.bug_id], include_excerpts: false, check_files: false }))
      .toMatchObject({ bugs: [{ revision: 3, resolution: "open", assigned_to: "owner" }] });
  });

  it("parks and resumes queue items with revision guards and retained attribution", async () => {
    const created = await call<ReturnType<typeof createQueue>>("create_queue", { ledger_id: ledger, name: "Fixture queue", mode: "fifo", actor_id: actor });
    const queue_id = created.queue.queue_id;
    const entry = await call<ReturnType<typeof enqueueQueueItem>>("enqueue_queue_item", { queue_id, request_id: "entry", actor_id: actor, content: "Deferred work" });
    expect(entry.item).toMatchObject({ state: "waiting", parked_reason: null, parked_by: null, parked_at: null });
    const page = await call<ReturnType<typeof listQueueItems>>("list_queue_items", { queue_id });
    const parked = await call<ReturnType<typeof parkQueueItem>>("park_queue_item", { queue_id, item_id: entry.item.item_id, expected_queue_revision: page.queue.revision, actor_id: actor, reason: "Waiting for evidence." });
    expect(parked).toMatchObject({ changed: true, item: { state: "parked", parked_reason: "Waiting for evidence.", parked_by: actor } });
    expect(parked.item.parked_at).toMatch(/^\d{4}-/);
    expect(await call("list_queue_items", { queue_id, state: "parked" })).toMatchObject({ counts: { total: 1, parked: 1, waiting: 0, reserved: 0, done: 0 }, total: 1 });
    expect(await call("take_queue_item", { queue_id, request_id: "empty", actor_id: actor })).toMatchObject({ item: null, claim: { state: "empty" } });
    await failure("resume_queue_item", { queue_id, item_id: entry.item.item_id, expected_queue_revision: page.queue.revision, actor_id: actor }, "REVISION_CONFLICT");
    const current = await call<ReturnType<typeof listQueueItems>>("list_queue_items", { queue_id });
    const resumed = await call<ReturnType<typeof parkQueueItem>>("resume_queue_item", { queue_id, item_id: entry.item.item_id, expected_queue_revision: current.queue.revision, actor_id: actor });
    expect(resumed.item).toMatchObject({ state: "waiting", parked_reason: parked.item.parked_reason, parked_by: parked.item.parked_by, parked_at: parked.item.parked_at });
    const taken = await call<ReturnType<typeof takeQueueItem>>("take_queue_item", { queue_id, request_id: "take", actor_id: actor });
    expect(taken.item?.item_id).toBe(entry.item.item_id); expect(taken.claim.state).toBe("reserved");
    const reserved = await call<ReturnType<typeof listQueueItems>>("list_queue_items", { queue_id });
    await failure("park_queue_item", { queue_id, item_id: entry.item.item_id, expected_queue_revision: reserved.queue.revision, actor_id: actor, reason: "Invalid while reserved." }, "QUEUE_ITEM_STATE_CONFLICT");
  });

  it("replays the original reference receipt after a move without restoring a removed link", async () => {
    const source = await report("Source"), target = await report("Target");
    const args = { source: address(source), target: address(target), actor_id: actor, request_id: "link" };
    const saved = await call("add_bug_reference", args);
    const destination = await call("create_ledger", { project_key: "staged-sdk", repo_path: repo, name: "destination" });
    const moved = await call<Address>("move_bug", { ...args.source, target_ledger_id: destination.ledger_id,
      expected_revision: source.revision, actor_id: actor });
    await call("remove_bug_reference", { source: address(moved), reference_id: saved.reference_id, actor_id: actor });
    expect(await call("add_bug_reference", args)).toEqual(saved);
    expect(await call("list_bug_references", address(moved))).toMatchObject({ total: 0 });
    expect(await call("add_bug_reference", { ...args, source: address(moved) })).toMatchObject({ created: true });
    expect(await call("list_bug_references", address(moved))).toMatchObject({ total: 1 });
  });

  it("replays additive writes exactly and searches attachment provenance without bodies", async () => {
    const bug = await report("Receipt fixture", { request_id: "report" });
    await call("correct_bug", { ...address(bug), expected_revision: 1, actor_id: actor, override_reason: "Clarify fixture title.", changes: { title: "Changed fixture" } });
    expect(await report("Receipt fixture", { request_id: "report" })).toEqual(bug);
    await failure("report_bug", reportArgs("Conflicting receipt fixture", { request_id: "report" }), "REQUEST_ID_CONFLICT");
    const noteArgs = { ...address(bug), request_id: "bug-note", actor_id: actor, text: "One receipt note." };
    const note = await call("append_bug_note", noteArgs); expect(await call("append_bug_note", noteArgs)).toEqual(note);
    expect(db.prepare("SELECT COUNT(*) AS n FROM bug_notes WHERE ledger_id=?").get(ledger)).toEqual({ n: 1 });
    const ledgerNoteArgs = { ledger_id: ledger, request_id: "ledger-note", actor_id: actor, text: "One ledger note." };
    const ledgerNote = await call("append_ledger_note", ledgerNoteArgs); expect(await call("append_ledger_note", ledgerNoteArgs)).toEqual(ledgerNote);
    const context = { kind: "ledger", ledger_id: ledger, record_id: ledger };
    const args = { ledger_id: ledger, request_id: "attachment", actor_id: actor, name: "fixture source", content: "Stored producer content.",
      metadata: { role: "entrypoint", language: "typescript", compatibility: "fixture-v1", context }, expected_context: context };
    const attachment = await call<ReturnType<typeof addAttachment>>("add_attachment", args);
    expect(await call("add_attachment", args)).toEqual(attachment);
    expect(attachment.metadata).toMatchObject({ role: "entrypoint", language: "typescript", context });
    await failure("add_attachment", { ...args, content: "Different content." }, "REQUEST_ID_CONFLICT");
    await failure("add_attachment", { ...args, request_id: "wrong-context", expected_context: { kind: "ledger", ledger_id: "other", record_id: "other" } }, "ATTACHMENT_CONTEXT_MISMATCH");
    for (const filter of [{ hash: attachment.hash }, { role: "entrypoint", language: "typescript" }]) {
      const search = await call<{ attachments: Record<string, unknown>[]; returned: number; max_bytes: number }>("search_attachments", { ledger_ids: [ledger], ...filter });
      expect(search).toMatchObject({ returned: 1, attachments: [{ attachment_id: attachment.attachment_id, hash: attachment.hash, metadata: { role: "entrypoint" } }] });
      expect(search.attachments[0]).not.toHaveProperty("content"); expect(search.attachments[0]).not.toHaveProperty("value");
      expect(Buffer.byteLength(JSON.stringify(search), "utf8")).toBeLessThanOrEqual(search.max_bytes);
    }
    await failure("search_attachments", { ledger_ids: [ledger], language: "typescript" }, "query");
    expect(await call("list_attachments", { ledger_id: ledger })).toMatchObject({ total: 1, attachments: [{ metadata: args.metadata }] });
    expect(await call("read_attachment", { attachment_id: attachment.attachment_id, max_chars: 2 })).toMatchObject({ value: "St", next_offset: 2, metadata: args.metadata });
  });

  it.each(["", " \t"])("preserves legacy item ID %j in attachment guards, metadata and feedback", async item_id => {
    const { list_id } = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "Legacy identities", actor_id: actor });
    const created = await call<{ item_id: string }>("add_list_item", { list_id, content: "Legacy fixture", actor_id: actor });
    db.prepare("UPDATE list_items SET id=? WHERE id=?").run(item_id, created.item_id);
    const context = { kind: "item", ledger_id: ledger, record_id: item_id };
    const entry_ref = { kind: "item", ledger_id: ledger, record_id: item_id };
    const metadata = { role: "legacy-id", context, entry_ref };
    const attached = await call<ReturnType<typeof addAttachment>>("add_attachment", { ledger_id: ledger, item_id,
      name: "Legacy evidence", content: "Retained fixture", actor_id: actor, expected_context: context, metadata });
    expect(attached).toMatchObject({ subject_kind: "item", subject_id: item_id, metadata });
    expect(await call("list_attachments", { ledger_id: ledger, item_id })).toMatchObject({ total: 1, attachments: [{ metadata }] });
    expect(await call("read_attachment", { attachment_id: attached.attachment_id })).toMatchObject({ metadata });
    expect(await call("search_attachments", { ledger_ids: [ledger], role: "legacy-id" })).toMatchObject({ attachments: [{ subject_id: item_id, metadata }] });
    const feedbackArgs = { request_id: "legacy-item", actor_id: actor, model, kind: "feature", title: "Legacy reference fixture",
      description: "Explicit synthetic report", context: { record_refs: [{ kind: "item", ledger_id: ledger, item_id }] } };
    const feedback = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", feedbackArgs);
    expect(await call("get_mcp_feedback", { feedback_id: feedback.feedback_id })).toMatchObject({ context: feedbackArgs.context });
    expect(await call("report_mcp_feedback", feedbackArgs)).toEqual(feedback);
    for (const kind of [" BUG ", " LEDGER "]) {
      await failure("add_attachment", { ledger_id: ledger, name: "Invalid context", content: "Fixture", actor_id: actor,
        expected_context: { kind, ledger_id: ledger, record_id: item_id } }, "Non-item record IDs must not be blank.");
    }
    await failure("add_attachment", { ledger_id: ledger, name: "Invalid attachment reference", content: "Fixture", actor_id: actor,
      metadata: { entry_ref: { kind: " ATTACHMENT ", ledger_id: ledger, record_id: item_id } } }, "Attachment record IDs must not be blank.");
    await failure("add_attachment", { ledger_id: ledger, name: "Wrong reference owner", content: "Fixture", actor_id: actor,
      metadata: { entry_ref: { ...entry_ref, ledger_id: "L-foreign" } } }, "ATTACHMENT_REFERENCE_MISMATCH");
    await call("remove_list_item", { item_id, actor_id: actor });
    const retained = await call<ReturnType<typeof addAttachment>>("add_attachment", { ledger_id: ledger,
      name: "Removed-item reference", content: "Fixture", actor_id: actor, metadata: { role: "removed-id", entry_ref } });
    expect(retained.metadata).toEqual({ role: "removed-id", entry_ref });
    expect(await call("read_attachment", { attachment_id: attached.attachment_id })).toMatchObject({ metadata });
    expect(await call("list_attachments", { ledger_id: ledger, item_id })).toMatchObject({ total: 1, attachments: [{ metadata }] });
    const removedFeedback = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", { ...feedbackArgs, request_id: "removed-item" });
    expect(await call("get_mcp_feedback", { feedback_id: removedFeedback.feedback_id })).toMatchObject({ context: feedbackArgs.context });
  });

  it("round-trips escaped JSON field keys in typed attachment references", async () => {
    const keys = ["\ud800", "\udc00", "", "__proto__"], value = "Selected fixture value";
    const { list_id } = await call<{ list_id: string }>("create_list", { ledger_id: ledger, name: "JSON paths", actor_id: actor });
    const { item_id } = await call<{ item_id: string }>("add_list_item", { list_id, content: "JSON fixture", actor_id: actor,
      data: Object.fromEntries(keys.map(key => [key, value])) });
    const input_refs = [];
    for (const key of keys) {
      const field_path = ["data", key];
      const selected = await call<{ value: string; hash: string }>("read_list_item_field", { item_id, field_path });
      expect(selected.value).toBe(value);
      input_refs.push({ kind: "item", ledger_id: ledger, record_id: item_id, field_path, hash: selected.hash, hash_kind: "item_field" });
    }
    const metadata = { role: "escaped-keys", entry_ref: input_refs[0], input_refs: input_refs.slice(1) };
    const args = { ledger_id: ledger, request_id: "escaped-paths", name: "JSON paths", content: "Fixture", actor_id: actor, metadata };
    const attached = await call<ReturnType<typeof addAttachment>>("add_attachment", args);
    expect(attached.metadata).toEqual(metadata);
    expect(await call("add_attachment", args)).toEqual(attached);
    expect(await call("read_attachment", { attachment_id: attached.attachment_id })).toMatchObject({ metadata });
    expect(await call("list_attachments", { ledger_id: ledger })).toMatchObject({ attachments: [{ metadata }] });
    expect(await call("search_attachments", { ledger_ids: [ledger], role: "escaped-keys" })).toMatchObject({ attachments: [{ metadata }] });
  });

  it("organizes first-class projects as a shared-child DAG without changing legacy grouping", async () => {
    const make = (project_key: string) => call<Project>("create_project", { project_key, name: project_key, actor_id: actor, model });
    const parent = await make("parent"), middle = await make("middle"), child = await make("child");
    expect(await call("find_projects", { project_key: "parent" })).toMatchObject({ total: 1, projects: [{ kind: "project", project_id: parent.project_id }] });
    const updated = await call<Project>("update_project", { project_id: parent.project_id, expected_revision: parent.revision, actor_id: actor, description: "Fixture parent" });
    expect(updated).toMatchObject({ revision: 2, description: "Fixture parent" });
    await failure("update_project", { project_id: parent.project_id, expected_revision: 1, actor_id: actor, name: "Stale" }, "REVISION_CONFLICT");
    await call("append_project_note", { project_id: parent.project_id, actor_id: actor, model, text: "Project context." });
    expect(await call("list_project_notes", { project_id: parent.project_id })).toMatchObject({ returned: 1, notes: [{ text: "Project context.", actor_id: actor, model }] });
    const linkLedger = async (project_id: string) => call("link_project_ledger", { project_id, ledger_id: ledger, expected_revision: (await project(project_id)).revision, actor_id: actor });
    await linkLedger(parent.project_id); await linkLedger(child.project_id);
    const link = async (parent_id: string, child_id: string) => call<ReturnType<typeof linkChildProject>>("link_child_project", { parent_id, child_id, expected_revision: (await project(parent_id)).revision, actor_id: actor });
    await link(parent.project_id, child.project_id); await link(parent.project_id, middle.project_id); await link(middle.project_id, child.project_id);
    expect(await call("find_projects", { parent_id: parent.project_id })).toMatchObject({ total: 2 });
    const parents = { child_id: child.project_id }, members = { ledger_id: ledger };
    type Page = { projects: { project_id: string }[]; total: number; next_cursor: string };
    const first = await call<Page>("find_projects", { ...parents, limit: 1 });
    expect(first.total).toBe(2);
    const second = await call<Page>("find_projects", { ...parents, cursor: first.next_cursor });
    expect([...first.projects, ...second.projects].map(p => p.project_id).sort()).toEqual([parent.project_id, middle.project_id].sort());
    expect(second.next_cursor).toBeNull();
    const linked = await call<Page>("find_projects", { ...members, limit: 1 });
    expect(linked.total).toBe(3); // Includes the original project, excludes the indirect middle project.
    expect(await call("find_projects", { ...parents, ...members })).toMatchObject({ total: 1, projects: [{ project_id: parent.project_id }] });
    expect(await call("find_projects", { ...parents, parent_id: parent.project_id })).toMatchObject({ total: 1, projects: [{ project_id: middle.project_id }] });
    await failure("find_projects", { ...members, cursor: first.next_cursor }, "CURSOR_MISMATCH");
    await failure("find_projects", { cursor: linked.next_cursor }, "CURSOR_MISMATCH");
    await failure("find_projects", { ledger_id: "missing" }, "LEDGER_NOT_FOUND");
    await failure("find_projects", { child_id: "missing" }, "PROJECT_NOT_FOUND");
    expect(await call("list_project_ledgers", { project_id: parent.project_id, include_descendants: true })).toMatchObject({ total: 1, returned: 1, ledgers: [{ kind: "ledger", ledger_id: ledger }] });
    await failure("link_child_project", { parent_id: child.project_id, child_id: parent.project_id, expected_revision: (await project(child.project_id)).revision, actor_id: actor }, "PROJECT_CYCLE");
    await call("unlink_project_ledger", { project_id: parent.project_id, ledger_id: ledger, expected_revision: (await project(parent.project_id)).revision, actor_id: actor });
    await failure("find_projects", { ...members, cursor: linked.next_cursor }, "CURSOR_STALE");
    expect(await call("find_projects", members)).toMatchObject({ total: 2 });
    expect(await call("list_project_ledgers", { project_id: parent.project_id })).toMatchObject({ total: 0 });
    await call("unlink_child_project", { parent_id: parent.project_id, child_id: child.project_id, expected_revision: (await project(parent.project_id)).revision, actor_id: actor });
    await failure("find_projects", { ...parents, cursor: first.next_cursor }, "CURSOR_STALE");
    expect(await call("find_projects", parents)).toMatchObject({ total: 1, projects: [{ project_id: middle.project_id }] });
    expect(await call("list_project_ledgers", { project_id: parent.project_id, include_descendants: true })).toMatchObject({ total: 1 });
    expect(await call("project_summary", { project_key: "staged-sdk" })).toMatchObject({ ledger_counts: { total: 1 } });
    for (const name of ["project_summary", "remaining_work", "hotspots", "search_bugs"]) {
      const result = await client!.callTool({ name, arguments: { project_key: "parent", ...(name === "hotspots" && { group_by: "file" }) } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected text error");
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        code: "PROJECT_NOT_FOUND", field: "project_key", retry: "after_refresh",
        error: expect.stringContaining('No ledgers have project_key "parent"'),
        suggested_tools: ["find_ledgers", "find_projects", "list_project_ledgers"],
      });
    }
    await call("create_ledger", { project_key: "parent", repo_path: repo, name: "direct" });
    expect(await call("project_summary", { project_key: "parent" })).toMatchObject({ ledger_counts: { total: 1 } });
    expect(await call("list_project_ledgers", { project_id: parent.project_id, include_descendants: true })).toMatchObject({ total: 2 });
    await failure("find_projects", { max_chars: 1 }, "BUDGET_TOO_SMALL");
  });

  it("discovers oversized legacy project keys through bounded stubs and recovers full metadata", async () => {
    const rawKey = "Legacy Project Key ".repeat(3000), at = "2000-01-01T00:00:00.000Z";
    const project_id = "P-00000000000000000000000000000000";
    db.prepare("INSERT INTO projects(id,project_key,name,description,created_by,creator_model,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1)")
      .run(project_id, rawKey, "Oversized legacy project", "Preserved full description", actor, model, at, at);
    type Discovery = { projects: Record<string, unknown>[]; max_chars: number; next_cursor: string | null };
    const first = await call<Discovery>("find_projects", { limit: 1, max_chars: 512 });
    expect(first.projects).toEqual([{ kind: "truncated", project_id, revision: 1,
      omitted_fields: ["project_key", "name", "created_by", "creator_model", "created_at", "updated_at"] }]);
    expect(first.projects.reduce((sum, record) => sum + JSON.stringify(record).length, 0)).toBeLessThanOrEqual(first.max_chars);
    expect(first.next_cursor).toBeTruthy();
    const second = await call<Discovery>("find_projects", { limit: 1, max_chars: 512, cursor: first.next_cursor });
    expect(second.projects).toHaveLength(1); expect(second.projects[0].project_id).not.toBe(project_id);
    expect(second.projects.reduce((sum, record) => sum + JSON.stringify(record).length, 0)).toBeLessThanOrEqual(second.max_chars);
    expect(await project(project_id)).toMatchObject({ project_id, project_key: rawKey, description: "Preserved full description" });
    expect(await call("find_projects", { project_key: rawKey, max_chars: 512 })).toMatchObject({ total: 1, projects: [{ kind: "truncated", project_id }] });
    db.prepare("UPDATE ledgers SET project_key=? WHERE id=?").run(rawKey, ledger);
    db.prepare("INSERT INTO project_ledgers(project_id,ledger_id,linked_by,linked_at) VALUES(?,?,?,?)").run(project_id, ledger, actor, at);
    const membership = await call<{ ledgers: Record<string, unknown>[]; max_chars: number }>("list_project_ledgers", { project_id, max_chars: 512 });
    expect(membership.ledgers).toEqual([{ kind: "truncated", ledger_id: ledger,
      omitted_fields: ["project_key", "repo_path", "name", "status", "bug_prefix", "creator_model", "created_at"] }]);
    expect(membership.ledgers.reduce((sum, record) => sum + JSON.stringify(record).length, 0)).toBeLessThanOrEqual(membership.max_chars);
  });

  it("normalizes feedback and attachment enum inputs while returning canonical values", async () => {
    const feedback = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", { request_id: "mixed-case", actor_id: actor, model,
      kind: " BuG ", title: "Mixed enum fixture", description: "Explicit fixture content.", context: { record_refs: [{ kind: " LeDgEr ", ledger_id: ledger }] } });
    expect(feedback.kind).toBe("bug");
    expect(await call("triage_mcp_feedback", { feedback_id: feedback.feedback_id, status: " Needs-Info ", expected_revision: 1, reason: "Request evidence.", actor_id: actor, model }))
      .toMatchObject({ status: "needs_info", revision: 2 });
    expect(await call("list_mcp_feedback", { kind: " BUG ", status: " NEEDS INFO " })).toMatchObject({ feedback: [{ kind: "bug", status: "needs_info" }] });
    expect(await call("get_mcp_feedback", { feedback_id: feedback.feedback_id })).toMatchObject({ context: { record_refs: [{ kind: "ledger", ledger_id: ledger }] } });
    const direct = reportMcpFeedback(db, { request_id: "direct-enum", actor_id: actor, model, kind: " FeAtUrE ", title: "Direct enum fixture", description: "Direct fixture content.",
      context: { record_refs: [{ kind: " LeDgEr ", ledger_id: ledger }] } } as unknown as ReportMcpFeedbackArgs, () => ({ version: "test", schema: SCHEMA_VERSION }));
    expect(direct.kind).toBe("feature");
    expect(triageMcpFeedback(db, { feedback_id: direct.feedback_id, status: " Needs Info ", reason: "Direct evidence request.", expected_revision: 1, actor_id: actor, model } as unknown as TriageMcpFeedbackArgs)).toMatchObject({ status: "needs_info" });
    expect(listMcpFeedback(db, { kind: " FEATURE ", status: " NEEDS-INFO " } as unknown as ListMcpFeedbackArgs).feedback).toMatchObject([{ feedback_id: direct.feedback_id, kind: "feature", status: "needs_info" }]);
    const base = await call<ReturnType<typeof addAttachment>>("add_attachment", { ledger_id: ledger, name: "Canonical producer", content: "Fixture content.", actor_id: actor });
    const context = { kind: " LeDgEr ", ledger_id: ledger, record_id: ledger };
    const attached = await call<ReturnType<typeof addAttachment>>("add_attachment", { ledger_id: ledger, name: "Mixed producer", content: "Derived fixture content.", actor_id: actor, expected_context: context,
      metadata: { context, entry_ref: { kind: " AtTaChMeNt ", ledger_id: ledger, record_id: base.attachment_id, hash: base.hash, hash_kind: " ATTACHMENT-CONTENT " } } });
    expect(attached.metadata).toMatchObject({ context: { kind: "ledger" }, entry_ref: { kind: "attachment", hash_kind: "attachment_content" } });
    expect(await call("read_attachment", { attachment_id: attached.attachment_id })).toMatchObject({ metadata: attached.metadata });
    db.prepare("UPDATE mcp_feedback SET context_json=? WHERE id=?").run(JSON.stringify({ record_refs: [{ kind: " LeDgEr ", ledger_id: ledger }] }), feedback.feedback_id);
    await failure("get_mcp_feedback", { feedback_id: feedback.feedback_id }, "INVALID_STORED_DATA");
  });

  it("keeps manual MCP feedback separate from project bugs and pages immutable triage history", async () => {
    const args = { request_id: "feedback", actor_id: actor, model, kind: "bug", title: "Suspected tool defect", description: "Explicit fixture report only.",
      tool_name: "read_bug_fields", observed: "Fixture outcome", expected: "Expected fixture outcome", reproduction_steps: ["Run the explicit fixture."], context: { record_refs: [{ kind: "ledger", ledger_id: ledger }] } };
    const feedback = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", args);
    expect(feedback).toMatchObject({ kind: "bug", status: "new", revision: 1, server_context: { schema: SCHEMA_VERSION } });
    expect(feedback.server_context).not.toHaveProperty("db_path");
    expect(await call("report_mcp_feedback", args)).toEqual(feedback);
    await failure("report_mcp_feedback", { ...args, description: "Different intent." }, "REQUEST_ID_CONFLICT");
    const missingModel = { ...args, request_id: "missing-model", model: undefined };
    await failure("report_mcp_feedback", missingModel, "model");
    await call("report_mcp_feedback", { request_id: "feature", actor_id: actor, model, kind: "feature", title: "Fixture feature request", description: "A requested product behavior." });
    const list = await call<McpFeedbackPage>("list_mcp_feedback", { limit: 1 });
    expect(list.feedback).toHaveLength(1); expect(list.next_cursor).toBeTruthy();
    expect(list.feedback[0]).not.toHaveProperty("description"); expect(list.feedback[0]).not.toHaveProperty("context");
    expect(Buffer.byteLength(JSON.stringify(list), "utf8")).toBeLessThanOrEqual(list.max_bytes);
    await failure("list_mcp_feedback", { max_bytes: 1 }, "BUDGET_TOO_SMALL");
    const triage = (status: string, expected_revision: number) => call("triage_mcp_feedback", { feedback_id: feedback.feedback_id, status, expected_revision, reason: `Manual ${status} reason.`, actor_id: actor, model });
    expect(await triage("accepted", 1)).toMatchObject({ revision: 2, changed: true });
    await failure("triage_mcp_feedback", { feedback_id: feedback.feedback_id, status: "resolved", expected_revision: 1, reason: "Stale decision.", actor_id: actor, model }, "REVISION_CONFLICT");
    expect(await triage("accepted", 2)).toMatchObject({ revision: 2, changed: false });
    await triage("deferred", 2);
    await failure("list_mcp_feedback", { limit: 1, cursor: list.next_cursor }, "CURSOR_STALE");
    const detail = await call<McpFeedbackDetail>("get_mcp_feedback", { feedback_id: feedback.feedback_id, history_limit: 1 });
    expect(detail).toMatchObject({ description: args.description, context: args.context, revision: 3, history: { through_revision: 3, events: [{ new_status: "accepted", revision_after: 2 }] } });
    expect(detail.history.next_cursor).toBeTruthy();
    await triage("resolved", 3);
    const tail = await call<McpFeedbackDetail>("get_mcp_feedback", { feedback_id: feedback.feedback_id, history_limit: 1, history_cursor: detail.history.next_cursor });
    expect(tail).toMatchObject({ revision: 4, history: { through_revision: 3, next_cursor: null, events: [{ new_status: "deferred", revision_after: 3 }] } });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bugs").get()).toEqual({ n: 0 });
  });

  it("lists acknowledged feedback beyond the safe integer boundary through the MCP", async () => {
    const args = { actor_id: actor, model, kind: "bug", title: "Boundary report", description: "Synthetic feedback." };
    const original = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", { ...args, request_id: "boundary-old" });
    db.prepare("UPDATE mcp_feedback SET rowid=? WHERE id=?").run(9007199254740991n, original.feedback_id);
    const second = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", { ...args, request_id: "boundary-next" });
    const third = await call<McpFeedbackAcknowledgement>("report_mcp_feedback", { ...args, request_id: "boundary-third" });
    expect(await call("get_mcp_feedback", { feedback_id: second.feedback_id })).toMatchObject({ feedback_id: second.feedback_id });
    expect(await call<McpFeedbackPage>("list_mcp_feedback", { kind: "feature" })).toMatchObject({ feedback: [], next_cursor: null });
    const seen: string[] = []; let cursor: string | null = null;
    do {
      const page: McpFeedbackPage = await call("list_mcp_feedback", { limit: 1, ...(cursor === null ? {} : { cursor }) });
      seen.push(...page.feedback.map(entry => entry.feedback_id)); cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual([third.feedback_id, second.feedback_id, original.feedback_id]);
  });
});
