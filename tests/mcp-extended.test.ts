import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb } from "../src/db.js";
import { createLedger } from "../src/ops.js";

let work: string;
let project: string;
let database: string;
let client: Client | undefined;
const actor = "mcp-extended-test";
const model = "test-provider/test-model/1";
const originalSource = "export function identity(value) {\n  return value + 1;\n}\n";
type Ledger = { ledger_id: string; bug_prefix: string | null };
type Bug = { bug_id: string; ledger_id: string; revision: number };
type Item = { list_revision: number; ledger_id: string; item: { item_id: string; list_id: string; tags: string[]; data?: unknown; status: string | null } };
type Link = { link_id: string; created?: boolean; left: { ledger_id: string; record_id: string }; right: { ledger_id: string; record_id: string } };

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-mcp-extended-")));
  project = join(work, "project"); database = join(work, "ledger.db");
  mkdirSync(project);
  writeFileSync(join(project, "sample.js"), originalSource);
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; rmSync(work, { recursive: true, force: true }); }
});

async function connect(): Promise<Client> {
  client = new Client({ name: "extended-tests", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  // The real SDK now enforces the server's advertised success output schemas.
  await client.listTools();
  return client;
}

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}
async function rawError(name: string, args: Record<string, unknown>) {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content)) throw new Error("Expected text content");
  const text = result.content[0];
  expect(text.type).toBe("text");
  if (text.type !== "text") throw new Error("Expected a JSON text error");
  return JSON.parse(text.text);
}
async function ledger(name: string, bug_prefix?: string): Promise<Ledger> {
  return call("create_ledger", { project_key: "extended-tests", repo_path: project, name, ...(bug_prefix ? { bug_prefix } : {}) });
}
async function report(ledgerId: string): Promise<Bug> {
  return call("report_bug", {
    ledger_id: ledgerId, actor_id: actor, model, title: "Synthetic identity arithmetic",
    location: { path: "sample.js", start_line: 2, end_line: 2 },
    code_path: "identity(4) reaches return value + 1", invariant: "the fixture contract returns its input",
    failure: "identity(4) returns 5", evidence: "The temporary fixture adds one.",
    reproduction: { steps: ["Inspect the temporary identity fixture"], observed: "adds one", expected: "returns input" },
    smallest_safe_fix: "return value", severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["API", "pipeline"],
    verdict: "confirmed", verdict_rationale: "Confirmed against the deliberately incorrect fixture.", counter_evidence: "Synthetic fixture only, not a production finding.",
  });
}

describe("extended MCP tools through the real SDK", () => {
  it("shows an empty child list's transfer in both ledger histories", async () => {
    await connect();
    const source = await ledger("history source"), target = await ledger("history destination");
    const from = await call<{ list_id: string }>("create_list", { ledger_id: source.ledger_id, name: "from", actor_id: actor });
    const to = await call<{ list_id: string }>("create_list", { ledger_id: target.ledger_id, name: "to", actor_id: actor });
    const nested = await call<{ item_id: string; child_list_id: string }>("add_list_item", { list_id: from.list_id, kind: "list", content: "empty child", actor_id: actor });
    const current = await call<Item>("get_list_item", { item_id: nested.item_id });
    const destination = await call<{ list: { revision: number } }>("list_items", { list_id: to.list_id });
    await call("move_item_across_ledgers", { item_id: nested.item_id, source_list_id: from.list_id, target_list_id: to.list_id,
      expected_source_revision: current.list_revision, expected_target_revision: destination.list.revision, actor_id: actor });
    for (const [ledger_id, event_type] of [[source.ledger_id, "moved_out"], [target.ledger_id, "moved_in"]] as const) {
      const history = await call<{ events: Record<string, unknown>[] }>("list_work_history", { ledger_id, list_id: nested.child_list_id });
      expect(history.events).toContainEqual(expect.objectContaining({ subject_kind: "list", subject_id: nested.child_list_id, list_id: nested.child_list_id,
        ledger_id, event_type, actor_id: actor, old_value: { ledger_id: source.ledger_id, list_id: nested.child_list_id },
        new_value: { ledger_id: target.ledger_id, list_id: nested.child_list_id } }));
    }
  });
  it("advertises the new tools and explains response wrappers, prefixes, identity, directories and nested lists", async () => {
    const c = await connect();
    const inventory = await c.listTools();
    const tools = new Map(inventory.tools.map(tool => [tool.name, tool]));
    for (const name of ["move_bug", "move_item_across_ledgers", "add_related_link", "list_related_links", "remove_related_link", "append_ledger_note", "list_ledger_notes", "set_item_tags", "search_tasks", "tag_cloud"]) expect(tools.has(name), name).toBe(true);
    expect(tools.get("how_to_use_this_mcp")!.description).toContain("structuredContent.guide");
    expect(tools.get("list_items")!.description).toMatch(/Default status=all.*hides nested-list/s);
    expect(JSON.stringify(tools.get("create_ledger")!.inputSchema)).toContain("bug-agnostic");
    expect(JSON.stringify(tools.get("append_bug_note")!.inputSchema)).toContain("Stable caller-chosen agent identity");
    expect(JSON.stringify(tools.get("find_ledgers")!.inputSchema)).toContain("ancestor or descendant");
    const result = await c.callTool({ name: "how_to_use_this_mcp", arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    expect((result.structuredContent as { guide: string }).guide).toContain("MOVES, RELATED RECORDS, LEDGER CONTEXT, AND TASK SEARCH");
  });

  it("preserves prefixed bug and task records, evidence and links across ledger moves", async () => {
    await connect();
    const source = await ledger("source", "REVIEW-OCT25"), target = await ledger("target");
    expect(source.bug_prefix).toBe("REVIEW-OCT25");
    expect(target.bug_prefix).toMatch(/^AUDIT-[A-F0-9]{16}$/);
    const bug = await report(source.ledger_id);
    expect(bug.bug_id).toBe("B-REVIEW-OCT25-001");
    await call("append_bug_note", { ledger_id: source.ledger_id, bug_id: bug.bug_id, actor_id: actor, text: "Preserve this evidence note" });
    const attachment = await call<{ attachment_id: string }>("add_attachment", { ledger_id: source.ledger_id, bug_id: bug.bug_id, actor_id: actor, name: "move evidence", content: "preserved attachment content" });
    const from = await call<{ list_id: string }>("create_list", { ledger_id: source.ledger_id, actor_id: actor, name: "source tasks" });
    const to = await call<{ list_id: string }>("create_list", { ledger_id: target.ledger_id, actor_id: actor, name: "target tasks" });
    const task = await call<{ item_id: string }>("add_list_item", { list_id: from.list_id, actor_id: actor, content: "Find searchable workflow marker", tags: ["API", "initial"], data: { programme: "preserve task payload" } });
    const current = await call<Item>("get_list_item", { item_id: task.item_id });
    expect(current.item.tags).toEqual(["api", "initial"]);
    const tagged = await call<{ list_revision: number }>("set_item_tags", { item_id: task.item_id, list_id: current.item.list_id, tags: ["API", "workflow"], expected_list_revision: current.list_revision, actor_id: actor });
    const link = await call<Link>("add_related_link", { left: { kind: "bug", ledger_id: source.ledger_id, record_id: bug.bug_id }, right: { kind: "item", ledger_id: source.ledger_id, record_id: task.item_id }, actor_id: actor });
    const repeated = await call<Link>("add_related_link", { left: { kind: "item", ledger_id: source.ledger_id, record_id: task.item_id }, right: { kind: "bug", ledger_id: source.ledger_id, record_id: bug.bug_id }, actor_id: actor });
    expect(repeated).toMatchObject({ link_id: link.link_id, created: false });
    const destination = await call<{ list: { revision: number } }>("list_items", { list_id: to.list_id });
    await call("move_item_across_ledgers", { item_id: task.item_id, source_list_id: from.list_id, target_list_id: to.list_id, expected_source_revision: tagged.list_revision, expected_target_revision: destination.list.revision, actor_id: actor });
    const movedTask = await call<Item>("get_list_item", { item_id: task.item_id });
    expect(movedTask).toMatchObject({ ledger_id: target.ledger_id, item: { item_id: task.item_id, tags: ["api", "workflow"], data: { programme: "preserve task payload" } } });
    const third = await call<{ list_id: string }>("create_list", { ledger_id: target.ledger_id, actor_id: actor, name: "unintended third list" });
    const staleMove = await rawError("move_item_across_ledgers", { item_id: task.item_id, source_list_id: from.list_id, target_list_id: third.list_id, expected_source_revision: movedTask.list_revision, expected_target_revision: 1, actor_id: actor });
    expect(staleMove).toMatchObject({ code: "ITEM_MOVED", current_list_id: to.list_id });
    const staleTags = await rawError("set_item_tags", { item_id: task.item_id, list_id: from.list_id, expected_list_revision: movedTask.list_revision, tags: ["must-not-apply"], actor_id: actor });
    expect(staleTags).toMatchObject({ code: "ITEM_MOVED", current_list_id: to.list_id });
    expect(await call<Item>("get_list_item", { item_id: task.item_id })).toMatchObject({ item: { list_id: to.list_id, tags: ["api", "workflow"] } });
    const across = await call<{ links: Link[] }>("list_related_links", { kind: "bug", ledger_id: source.ledger_id, record_id: bug.bug_id });
    expect([across.links[0].left.ledger_id, across.links[0].right.ledger_id].sort()).toEqual([source.ledger_id, target.ledger_id].sort());
    const moved = await call<Bug>("move_bug", { ledger_id: source.ledger_id, bug_id: bug.bug_id, target_ledger_id: target.ledger_id, expected_revision: bug.revision, actor_id: actor });
    expect(moved).toMatchObject({ ledger_id: target.ledger_id, bug_id: bug.bug_id, revision: 2 });
    const wrongAddress = await rawError("append_bug_note", { ledger_id: source.ledger_id, bug_id: bug.bug_id, actor_id: actor, text: "must not silently redirect" });
    expect(wrongAddress).toMatchObject({ code: "BUG_MOVED", current_ledger_id: target.ledger_id, current_bug_id: bug.bug_id });
    const saved = await call<{ bugs: { notes: { text: string }[]; locations: { absolute_path: string; reported_file_sha256: string | null; current_file_sha256: string | null; file_changed: boolean | null }[] }[] }>("get_bugs", { ledger_id: target.ledger_id, bug_ids: [bug.bug_id], include_history: true });
    expect(saved.bugs[0].notes.map(note => note.text)).toEqual(["Preserve this evidence note"]);
    expect(saved.bugs[0].locations[0]).toMatchObject({ absolute_path: join(project, "sample.js"), reported_file_sha256: createHash("sha256").update(originalSource).digest("hex"), file_changed: false });
    const attachments = await call<{ attachments: { attachment_id: string; subject_id: string }[] }>("list_attachments", { ledger_id: target.ledger_id, bug_id: bug.bug_id });
    expect(attachments.attachments).toEqual([expect.objectContaining({ attachment_id: attachment.attachment_id, subject_id: bug.bug_id })]);
    const text = await call<{ value: string }>("read_attachment", { attachment_id: attachment.attachment_id });
    expect(text.value).toBe("preserved attachment content");
    const search = await call<{ total: number; tasks: Record<string, unknown>[] }>("search_tasks", { ledger_ids: [source.ledger_id, target.ledger_id], query: "workflow marker", tags: ["API"], status: "pending" });
    expect(search.total).toBe(1); expect(search.tasks[0]).toMatchObject({ item_id: task.item_id, ledger_id: target.ledger_id });
    expect(search.tasks[0]).not.toHaveProperty("data");
    const cloud = await call<{ tags: { tag: string; bug_count: number; task_count: number; total: number }[] }>("tag_cloud", { ledger_ids: [source.ledger_id, target.ledger_id] });
    expect(cloud.tags).toContainEqual({ tag: "api", bug_count: 1, task_count: 1, total: 2 });
    const history = await call<{ events: { ledger_id: string; event_type: string }[] }>("list_work_history", { ledger_id: target.ledger_id, item_id: task.item_id });
    expect(history.events).toEqual(expect.arrayContaining([expect.objectContaining({ ledger_id: source.ledger_id, event_type: "created" }), expect.objectContaining({ ledger_id: target.ledger_id, event_type: "moved_in" })]));
    await call("append_ledger_note", { ledger_id: target.ledger_id, actor_id: actor, text: "Purpose and historical context survive as appended notes." });
    const notes = await call<{ total: number; notes: { text: string; actor_id: string }[] }>("list_ledger_notes", { ledger_id: target.ledger_id, limit: 1 });
    expect(notes).toMatchObject({ total: 1, notes: [{ text: "Purpose and historical context survive as appended notes.", actor_id: actor }] });
    expect(await call("remove_related_link", { link_id: link.link_id, actor_id: actor })).toMatchObject({ removed: true });
    expect(await call("list_related_links", { kind: "bug", ledger_id: target.ledger_id, record_id: bug.bug_id })).toMatchObject({ total: 0 });
  });

  it("reports whole-file changes outside the captured line range independently of range drift", async () => {
    await connect();
    const owner = await ledger("hash comparison", "HASH-REVIEW"), bug = await report(owner.ledger_id);
    const edited = originalSource + "// later edit outside the captured range\n";
    writeFileSync(join(project, "sample.js"), edited);
    const result = await call<{ bugs: { locations: Record<string, unknown>[] }[] }>("get_bugs", { ledger_id: owner.ledger_id, bug_ids: [bug.bug_id] });
    expect(result.bugs[0].locations[0]).toMatchObject({ drift: "unchanged", file_changed: true, reported_file_sha256: createHash("sha256").update(originalSource).digest("hex"), current_file_sha256: createHash("sha256").update(edited).digest("hex") });
  });

  it("keeps historical event addresses while exposing the moved closed bug's current location", async () => {
    await connect();
    const from = await ledger("event source", "EVENT-REVIEW"), to = await ledger("event target", "EVENT-DESTINATION"), bug = await report(from.ledger_id);
    const closed = await call<Bug>("resolve_bug", { ledger_id: from.ledger_id, bug_id: bug.bug_id, expected_revision: bug.revision, actor_id: actor, resolution: "wont_fix", resolution_reason: "Synthetic test" });
    await call("move_bug", { ledger_id: from.ledger_id, bug_id: bug.bug_id, target_ledger_id: to.ledger_id, expected_revision: closed.revision, actor_id: actor });
    const history = await call<{ changes: Record<string, unknown>[] }>("list_bug_changes", { ledger_ids: [from.ledger_id, to.ledger_id] });
    expect(history.changes).toHaveLength(2);
    for (const event of history.changes) expect(event).toMatchObject({ ledger_id: from.ledger_id, current_ledger_id: to.ledger_id, current_bug_id: bug.bug_id });
    const found = await call<{ total: number }>("search_bugs", { ledger_ids: [to.ledger_id], status: "closed", resolved_since: "2020-01-01T00:00:00.000Z" });
    expect(found.total).toBe(1);
  });

  it("continues to advertise a legacy ledger with a null prefix", async () => {
    const db = openDb(database);
    let old: { ledger_id: string };
    try { old = createLedger(db, { project_key: "legacy", repo_path: project, name: "legacy ledger" }); }
    finally { db.close(); }
    await connect();
    expect(await call("ledger_summary", { ledger_id: old.ledger_id })).toMatchObject({ bug_prefix: null });
    expect(await call("find_ledgers", { project_key: "legacy" })).toMatchObject({ total: 1, ledgers: [expect.objectContaining({ ledger_id: old.ledger_id, bug_prefix: null })] });
  });
});
