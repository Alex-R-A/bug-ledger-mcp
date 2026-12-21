import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb } from "../src/db.js";

let work: string, project: string, database: string;
let first: Client, second: Client;

async function connect(name: string): Promise<Client> {
  const client = new Client({ name, version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
      HOME: work, LEDGER_DB: database, LEDGER_REQUIRE_EXISTING_DB: "1" } });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  return client;
}

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(JSON.stringify(result.content));
  return result.structuredContent as T;
}

async function error(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  if (!Array.isArray(result.content)) throw new Error("Expected text error content.");
  const firstContent = result.content[0] as { type?: unknown; text?: unknown } | undefined;
  if (!firstContent || firstContent.type !== "text" || typeof firstContent.text !== "string") throw new Error("Expected a text error.");
  return JSON.parse(firstContent.text) as Record<string, unknown>;
}

async function ledger(name: string): Promise<string> {
  return (await call<{ ledger_id: string }>(first, "create_ledger", { project_key: "guard-test", repo_path: project, name })).ledger_id;
}

async function list(ledger_id: string, name: string): Promise<string> {
  return (await call<{ list_id: string }>(first, "create_list", { ledger_id, name, actor_id: "first" })).list_id;
}

async function task(list_id: string, content: string, kind = "task") {
  return call<{ item_id: string; child_list_id: string | null }>(first, "add_list_item", { list_id, content, kind, actor_id: "first" });
}

async function item(item_id: string) {
  return call<{ ledger_id: string; list_revision: number; item: { list_id: string; status: string | null; assigned_to: string | null } }>(
    first, "get_list_item", { item_id, include_data: false });
}

async function report(ledger_id: string, title: string): Promise<string> {
  return (await call<{ bug_id: string }>(first, "report_bug", { ledger_id, title, location: { path: "app.js", start_line: 1 },
    code_path: "example", invariant: "example", failure: "example", evidence: "example",
    reproduction: { steps: ["inspect"], observed: "bad", expected: "good" }, smallest_safe_fix: "fix",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "first", model: "fixture" })).bug_id;
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-guard-sdk-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.js"), "const value = 1;\n");
  database = join(work, "ledger.db"); openDb(database).close();
  first = await connect("guard-first"); second = await connect("guard-second");
});
afterEach(async () => {
  try { await first?.close(); await second?.close(); } finally { rmSync(work, { recursive: true, force: true }); }
});

describe("retry receipts and task owner guards", () => {
  it("deduplicates concurrent inserts and replays a receipt after its list moves", async () => {
    const a = await ledger("insert-source"), b = await ledger("insert-target");
    const source = await list(a, "source"), target = await list(b, "target");
    const insert = { list_id: source, content: "child", actor_id: "first", kind: "list", request_id: "child-once", expected_ledger_id: a };
    const [child, recovered] = await Promise.all([first, second].map(client =>
      call<{ item_id: string; child_list_id: string }>(client, "add_list_item", insert)));
    expect(child).toEqual(recovered);
    const read = (list_id: string) => call<{ list: { revision: number }; items: object[] }>(second, "list_items", { list_id });
    expect((await read(source)).items).toHaveLength(1);
    const write = { list_id: child.child_list_id, actor_id: "first", content: "Review", expected_ledger_id: a,
      expected_list_revision: (await read(child.child_list_id)).list.revision, request_id: "task-once" };
    const original = await call(first, "add_list_item", write);
    expect(await error(second, "add_list_item", { ...write, content: "Different" })).toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    expect(await error(second, "add_list_item", { ...write, request_id: "stale" })).toMatchObject({ code: "REVISION_CONFLICT" });
    await call(second, "move_item_across_ledgers", { item_id: child.item_id, source_list_id: source, target_list_id: target,
      expected_source_revision: (await read(source)).list.revision, expected_target_revision: (await read(target)).list.revision, actor_id: "second" });
    expect(await call(second, "add_list_item", write)).toEqual(original);
    expect(await error(first, "add_list_item", { ...write, request_id: "new" })).toMatchObject({ code: "LIST_MOVED", current_ledger_id: b });
    expect((await read(child.child_list_id)).items).toHaveLength(1);
    await call(second, "add_list_item", { ...write, request_id: "new", expected_ledger_id: b,
      expected_list_revision: (await read(child.child_list_id)).list.revision });
    expect((await read(child.child_list_id)).items).toHaveLength(2);
  });

  it("resumes history after the terminal event and follows completion and reopening without snapshots", async () => {
    const ledger_id = await ledger("monitor"), list_id = await list(ledger_id, "work");
    const { item_id } = await task(list_id, "inspect");
    type Page = { events: { event_id: string; event_type: string }[]; next_cursor: string | null };
    const history = (opts: object) => call<Page>(first, "list_work_history", { ledger_id, item_id, ...opts });
    const end = await history({});
    expect(end.next_cursor).toBeNull();
    const after_event_id = end.events.at(-1)!.event_id;
    expect((await history({ after_event_id })).events).toEqual([]);
    const batch = { item_ids: [item_id], actor_id: "second" };
    await call(second, "mark_list_items_done", { ...batch, resolution: { detail: "large".repeat(6000) } });
    await call(second, "reopen_list_items", batch);
    const head = await history({ after_event_id, limit: 1, include_values: false });
    expect(head.events).toMatchObject([{ event_type: "completed" }]);
    expect(head.events[0]).not.toHaveProperty("old_value");
    expect(head.events[0]).not.toHaveProperty("new_value");
    const tail = await history({ cursor: head.next_cursor, include_values: false });
    expect(tail).toMatchObject({ events: [{ event_type: "reopened" }], next_cursor: null });
    expect((await history({ after_event_id: tail.events[0].event_id })).events).toEqual([]);
    expect((await history({ after_event_id })).events[0]).toHaveProperty("new_value");
    for (const opts of [{ after_event_id, cursor: head.next_cursor }, { after_event_id: "9223372036854775808" }]) {
      expect(await error(first, "list_work_history", { ledger_id, ...opts })).toMatchObject({ code: "INVALID_FILTER" });
    }
  });

  it("rechecks all duplicate edges and indirect evidence atomically across ledgers", async () => {
    const ref = async (name: string) => {
      const ledger_id = await ledger(name);
      return { ledger_id, bug_id: await report(ledger_id, name) };
    };
    const root = await ref("root"), child = await ref("child"), leaf = await ref("leaf");
    const read = async () => (await call<{ outcomes: { duplicate_evidence: { token: string } }[] }>(first, "get_compact_bugs",
      { references: [root], fields: ["duplicate_evidence"] })).outcomes[0].duplicate_evidence;
    const initial = await read();
    const verify = { ...root, actor_id: "first", expected_revision: 1, verdict: "confirmed", rationale: "tested",
      counter_evidence: "checked alternate path", expected_duplicate_evidence_token: initial.token };
    await call(second, "mark_duplicate", { ...child, canonical_bug_ref: root, actor_id: "second", expected_revision: 1, expected_target_revision: 1 });
    expect(await error(first, "verify_bug", verify)).toMatchObject({ code: "EVIDENCE_CHANGED" });
    await call(second, "mark_duplicate", { ...leaf, canonical_bug_ref: child, actor_id: "second", expected_revision: 1, expected_target_revision: 2 });
    await call(first, "verify_bug", { ...verify, expected_duplicate_evidence_token: (await read()).token });
    const close = (token: string) => ({ ...root, expected_revision: 2, actor_id: "first", resolution: "fixed",
      expected_duplicate_evidence_token: token, expected_evidence_counts: { notes: 0, attachments: 0 } });
    const before = await read();
    expect(before).toMatchObject({ canonical_bug_ref: root, reports: 3, notes: 0, attachments: 0 });
    await call(second, "append_bug_note", { ...leaf, text: "New trace", actor_id: "second" });
    expect(await error(first, "resolve_bug", close(before.token))).toMatchObject({ code: "EVIDENCE_CHANGED" });
    const note = await read();
    await call(second, "add_attachment", { ...child, name: "trace", actor_id: "second", content: "late" });
    expect(await error(first, "resolve_bug", close(note.token))).toMatchObject({ code: "EVIDENCE_CHANGED" });
    const both = await read();
    expect(both).toMatchObject({ reports: 3, notes: 1, attachments: 1 });
    await call(second, "correct_bug", { ...leaf, expected_revision: 2, actor_id: "second",
      changes: { duplicate_of: root }, expected_target_revision: 2, override_reason: "Retarget to root" });
    // An equivalent canonical target is a retry. To change the direct edge,
    // unmark the leaf, then link it to the root with the new revision.
    expect(await read()).toEqual(both);
    await call(second, "correct_bug", { ...leaf, expected_revision: 2, actor_id: "second",
      changes: { duplicate_of: null }, override_reason: "Remove old assertion" });
    await call(second, "mark_duplicate", { ...leaf, expected_revision: 3, actor_id: "second",
      canonical_bug_ref: root, expected_target_revision: 2 });
    expect(await read()).toMatchObject({ reports: 3, notes: 1, attachments: 1 });
    expect(await error(first, "resolve_bug", close(both.token))).toMatchObject({ code: "EVIDENCE_CHANGED" });
    const latest = await read();
    expect(await call(first, "search_bugs", { ledger_ids: [leaf.ledger_id], fields: ["duplicate_evidence"] }))
      .toMatchObject({ bugs: [{ duplicate_evidence: latest }] });
    expect(await call(first, "resolve_bug", close(latest.token))).toMatchObject({ resolution: "fixed", revision: 3 });
  });

  it("guards verdicts and resolutions against another client's late evidence", async () => {
    const ledger_id = await ledger("evidence"), bug_id = await report(ledger_id, "late evidence");
    const address = { ledger_id, bug_id }, selected = { ledger_ids: [ledger_id] };
    const read = () => call(first, "get_compact_bugs", { references: [address], fields: ["evidence_counts", "verdict", "resolution", "assigned_to"] });
    const empty = { notes: 0, attachments: 0 }, noted = { notes: 1, attachments: 0 }, both = { notes: 1, attachments: 1 };
    expect(await read()).toMatchObject({ outcomes: [{ evidence_counts: empty, revision: 1 }] });
    const verify = { ...address, actor_id: "first", expected_revision: 1, verdict: "confirmed",
      rationale: "Observed the defect.", counter_evidence: "Checked callers.", expected_evidence_counts: empty };
    await call(second, "append_bug_note", { ...address, text: "Another case", actor_id: "second" });
    expect(await error(first, "verify_bug", verify)).toMatchObject({ code: "EVIDENCE_CHANGED", current_evidence_counts: noted });
    expect(await read()).toMatchObject({ outcomes: [{ verdict: "pending", revision: 1, evidence_counts: noted }] });
    expect(await call(first, "verify_bug", { ...verify, expected_evidence_counts: noted })).toMatchObject({ revision: 2 });
    const resolve = { ...address, actor_id: "first", expected_revision: 2, resolution: "fixed",
      work_patch: { assigned_to: "worker" }, expected_evidence_counts: noted };
    const evidence = await call<{ created_at: string; attachment_id: string }>(second, "add_attachment",
      { ...address, name: "trace", actor_id: "second", content: "raw trace" });
    expect(await error(first, "resolve_bug", resolve)).toMatchObject({ code: "EVIDENCE_CHANGED", current_evidence_counts: both });
    expect(await read()).toMatchObject({ outcomes: [{ revision: 2, resolution: "open", assigned_to: null, evidence_counts: both }] });
    const hits = await call<{ bugs: { changes: string[] }[] }>(first, "search_bugs",
      { ...selected, changed_since: evidence.created_at, view: "compact", fields: ["evidence_counts"] });
    expect(hits.bugs).toMatchObject([{ bug_id, evidence_counts: both }]);
    expect(hits.bugs[0].changes).toContain("attachment_added");
    for (const filter of [{ browse: true }, { created_since: evidence.created_at }, { created_by: "second" }]) {
      expect(await call(first, "search_attachments", { ...selected, ...filter }))
        .toMatchObject({ total: 1, attachments: [{ attachment_id: evidence.attachment_id }] });
    }
    expect(await call(first, "resolve_bug", { ...resolve, expected_evidence_counts: both })).toMatchObject({ revision: 3, resolution: "fixed" });
    const correction = { ...address, actor_id: "first", expected_revision: 3, override_reason: "External fix", changes: { commit_hash: "external" } };
    expect(await error(first, "correct_bug", { ...correction, verify_commit: true }))
      .toMatchObject({ code: "GIT_UNAVAILABLE", field: "changes.commit_hash" });
    expect(await call(first, "correct_bug", { ...correction, verify_commit: false })).toMatchObject({ revision: 4 });
    expect(await call(second, "search_bugs", { ...selected, commit_hash: "external", view: "compact", fields: ["commit_hash"] }))
      .toMatchObject({ total: 1, bugs: [{ bug_id, commit_hash: "external" }] });
  });

  it("reads a ledger handoff with and without the text", async () => {
    const ledger_id = await ledger("handoff");
    const note = await call<{ note_id: string }>(second, "append_ledger_note", { ledger_id, text: "Investigate", actor_id: "second" });
    const page = await call<{ notes: object[] }>(first, "list_ledger_notes", { ledger_id, order: "newest", limit: 1, include_text: false });
    expect(page.notes).toMatchObject([{ note_id: note.note_id, actor_id: "second" }]);
    expect(page.notes[0]).not.toHaveProperty("text");
    expect(await call(first, "list_ledger_notes", { ledger_id })).toMatchObject({ notes: [note] });
    for (const text of ["Other", "INVESTIGATE rounding"]) await call(second, "append_ledger_note", { ledger_id, text, actor_id: "second" });
    const filter = { ledger_id, query: "investigate", limit: 1, include_text: false };
    const hit = await call<{ next_cursor: string; notes: object[] }>(first, "list_ledger_notes", filter);
    expect(hit).toMatchObject({ total: 2, notes: [{ note_id: note.note_id }] });
    expect(hit.notes[0]).not.toHaveProperty("text");
    expect(await call(first, "list_ledger_notes", { ...filter, include_text: true, cursor: hit.next_cursor }))
      .toMatchObject({ notes: [{ text: "INVESTIGATE rounding" }], next_cursor: null });
    expect(await error(first, "list_ledger_notes", { ...filter, query: "other", cursor: hit.next_cursor })).toMatchObject({ code: "CURSOR_MISMATCH" });
    await call(second, "append_ledger_note", { ledger_id, text: "Investigate again", actor_id: "second" });
    expect(await error(first, "list_ledger_notes", { ...filter, cursor: hit.next_cursor })).toMatchObject({ code: "CURSOR_STALE" });
  });

  it("uses task search revisions for guarded batches and omits completion bodies on request", async () => {
    const ledger_id = await ledger("discover"), list_id = await list(ledger_id, "work");
    const { item_id } = await task(list_id, "x".repeat(3000));
    const selected = { ledger_ids: [ledger_id], include_list_revision: true };
    const read = () => call<{ tasks: { item_id: string; list_id: string; list_revision: number }[] }>(first, "search_tasks", selected);
    const guard = async () => {
      const [{ item_id, list_id, list_revision }] = (await read()).tasks;
      return { item_ids: [item_id], actor_id: "first", expected_items: [{ item_id, list_id, list_revision }] };
    };
    const stale = await guard();
    const truncated = await call(first, "search_tasks", { ...selected, max_bytes: 500 });
    expect(truncated).toMatchObject({ tasks: [{ ...stale.expected_items[0], truncated: true }] });
    await call(second, "assign_list_items", { item_ids: [item_id], assigned_to: "second", actor_id: "second" });
    expect(await error(first, "mark_list_items_done", stale)).toMatchObject({ code: "REVISION_CONFLICT" });
    expect(await call(first, "mark_list_items_done", { ...await guard(), resolution: { result: "found" } })).toMatchObject({ marked_done: 1 });
    const page = (opts: object) => call<{ items: object[] }>(first, "list_items", { list_id, ...opts });
    expect((await page({ include_data: false })).items[0]).toMatchObject({ resolution: { result: "found" } });
    const lean = (await page({ include_resolution: false })).items[0];
    expect(lean).not.toHaveProperty("resolution");
    expect(lean).toMatchObject({ item_id, status: "done", data: null });
  });

  it("replays a keyed file reset without erasing a later completion", async () => {
    const ledger_id = await ledger("reset-retry");
    await call(first, "add_files", { ledger_id, paths: ["app.js"], actor_id: "first" });
    await call(first, "mark_files_done", { ledger_id, paths: ["app.js"], actor_id: "first", capture_hashes: true });
    writeFileSync(join(project, "app.js"), "const value = 2;\n");
    expect(await call(second, "list_files", { ledger_id, status: "done", check_files: true }))
      .toMatchObject({ counts: { done: 1 }, files: [{ file_changed: true }] });
    const reset = { ledger_id, paths: ["app.js"], actor_id: "first", request_id: "reset-once" };
    const original = await call(first, "reset_files", reset);
    expect(original).toMatchObject({ reset: 1 });
    await call(second, "mark_files_done", { ledger_id, paths: ["app.js"], actor_id: "second", assigned_to: "second", request_id: "new-scan" });
    expect(await call(first, "reset_files", reset)).toEqual(original);
    expect(await error(first, "reset_files", { ...reset, actor_id: "other" })).toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    expect(await call(second, "list_files", { ledger_id, status: "all" }))
      .toMatchObject({ files: [{ done: true, done_by: "second", assigned_to: "second" }] });
    expect(await call(first, "reset_files", { ...reset, request_id: "new-reset" })).toMatchObject({ reset: 1 });
  });

  it("rejects stale list assignments after a cross-ledger move", async () => {
    const a = await ledger("assign-source"), b = await ledger("assign-target");
    const source = await list(a, "source"), target = await list(b, "target");
    const child = await task(source, "nested", "list");
    if (child.child_list_id === null) throw new Error("Expected a child list.");
    const childBefore = await call<{ list: { revision: number } }>(first, "list_items", { list_id: child.child_list_id });
    const assignment = { list_ids: [child.child_list_id], assigned_to: "source-worker", actor_id: "first",
      expected_lists: [{ list_id: child.child_list_id, ledger_id: a, list_revision: childBefore.list.revision }] };
    expect(await call(first, "assign_lists", assignment)).toMatchObject({ assigned: 1 });
    const sourceItem = await item(child.item_id);
    const targetList = await call<{ list: { revision: number } }>(second, "list_items", { list_id: target });
    await call(second, "move_item_across_ledgers", { item_id: child.item_id, source_list_id: source, target_list_id: target,
      expected_source_revision: sourceItem.list_revision, expected_target_revision: targetList.list.revision, actor_id: "second" });
    const moved = await call<{ list: { revision: number } }>(second, "list_items", { list_id: child.child_list_id });
    await call(second, "assign_lists", { list_ids: [child.child_list_id], assigned_to: "target-worker", actor_id: "second",
      expected_lists: [{ list_id: child.child_list_id, ledger_id: b, list_revision: moved.list.revision }] });
    expect(await error(first, "assign_lists", assignment)).toMatchObject({ code: "LIST_MOVED" });
    expect(await call(second, "list_items", { list_id: child.child_list_id })).toMatchObject({ list: { assigned_to: "target-worker" } });
    const current = await call<{ list: { revision: number } }>(second, "list_items", { list_id: child.child_list_id });
    const currentTarget = await call<{ list: { revision: number } }>(second, "list_items", { list_id: target });
    expect(await error(first, "assign_lists", { list_ids: [child.child_list_id, target], assigned_to: "stale-worker", actor_id: "first",
      expected_lists: [
        { list_id: child.child_list_id, ledger_id: b, list_revision: current.list.revision },
        { list_id: target, ledger_id: b, list_revision: currentTarget.list.revision + 1 },
      ] })).toMatchObject({ code: "REVISION_CONFLICT" });
    expect(await call(second, "list_items", { list_id: child.child_list_id })).toMatchObject({ list: { assigned_to: "target-worker" } });
  });
  it("replays a keyed scan completion without undoing a later reset", async () => {
    const ledger_id = await ledger("scan-retry");
    await call(first, "add_files", { ledger_id, paths: ["app.js"], actor_id: "first" });
    const original = { ledger_id, paths: ["app.js"], actor_id: "first", assigned_to: "worker", request_id: "scan-one" };
    const completed = await call(first, "mark_files_done", original);
    expect(completed).toMatchObject({ marked_done: 1, remaining: 0 });
    expect(await call(first, "mark_files_done", original)).toEqual(completed);
    await call(second, "reset_files", { ledger_id, paths: ["app.js"] });
    expect(await call(first, "mark_files_done", original)).toEqual(completed);
    expect(await call(first, "list_files", { ledger_id, status: "all" })).toMatchObject({ counts: { remaining: 1 }, files: [{ path: "app.js", done: false }] });
    expect(await error(first, "mark_files_done", { ...original, actor_id: "other" })).toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    expect(await call(first, "mark_files_done", { ...original, request_id: "scan-two" })).toMatchObject({ marked_done: 1, remaining: 0 });
  });

  it.each(["content", "bug-title", "item-title"] as const)("does not commit a queue reservation with malformed %s", async (kind) => {
    const ledger_id = await ledger("malformed-queue"), owner = await list(ledger_id, "tasks");
    const linkedItem = await task(owner, "linked item");
    const linkedBug = await report(ledger_id, "linked bug");
    const createdQueue = await call<{ queue: { queue_id: string } }>(first, "create_queue", {
      ledger_id, name: "queue", mode: "fifo", actor_id: "first",
    });
    const queue_id = createdQueue.queue.queue_id;
    const reference = kind === "bug-title" ? { kind: "bug", ledger_id, record_id: linkedBug }
      : kind === "item-title" ? { kind: "item", ledger_id, record_id: linkedItem.item_id } : undefined;
    const enqueued = await call<{ item: { item_id: string } }>(first, "enqueue_queue_item", {
      queue_id, request_id: "enqueue", content: "valid content", actor_id: "first", ...(reference ? { reference } : {}),
    });
    const fixture = openDb(database, { initialize: false });
    try {
      if (kind === "content") fixture.prepare("UPDATE queue_items SET content=? WHERE id=?").run(Buffer.from("invalid"), enqueued.item.item_id);
      else if (kind === "bug-title") fixture.prepare("UPDATE bugs SET title=? WHERE ledger_id=? AND seq=1").run(Buffer.from("invalid"), ledger_id);
      else fixture.prepare("UPDATE list_items SET content=? WHERE id=?").run(Buffer.from("invalid"), linkedItem.item_id);
      const before = fixture.prepare("SELECT revision FROM queues WHERE id=?").get(queue_id);
      const attempt = { queue_id, request_id: "take", actor_id: "first" };
      expect(await error(first, "take_queue_item", attempt)).toMatchObject({
        code: "INVALID_STORED_DATA", field: kind === "content" ? "content" : "reference.title", item_id: enqueued.item.item_id,
      });
      expect(fixture.prepare("SELECT state,active_claim_id FROM queue_items WHERE id=?").get(enqueued.item.item_id))
        .toEqual({ state: "waiting", active_claim_id: null });
      expect(fixture.prepare("SELECT COUNT(*) AS n FROM queue_claims WHERE queue_id=?").get(queue_id)).toEqual({ n: 0 });
      expect(fixture.prepare("SELECT revision FROM queues WHERE id=?").get(queue_id)).toEqual(before);
      if (kind === "content") fixture.prepare("UPDATE queue_items SET content='valid content' WHERE id=?").run(enqueued.item.item_id);
      else if (kind === "bug-title") fixture.prepare("UPDATE bugs SET title='linked bug' WHERE ledger_id=? AND seq=1").run(ledger_id);
      else fixture.prepare("UPDATE list_items SET content='linked item' WHERE id=?").run(linkedItem.item_id);
      expect(await call(first, "take_queue_item", attempt)).toMatchObject({ claim: { state: "reserved" }, item: { item_id: enqueued.item.item_id } });
    } finally { fixture.close(); }
  });

  it("keeps a legacy null-status task visible and blocks ledger closure", async () => {
    const ledger_id = await ledger("legacy-status"), owner = await list(ledger_id, "tasks");
    const created = await task(owner, "unclassified status");
    const fixture = openDb(database, { initialize: false });
    try { fixture.prepare("UPDATE list_items SET status=NULL WHERE id=?").run(created.item_id); }
    finally { fixture.close(); }
    expect(await call(first, "ledger_summary", { ledger_id })).toMatchObject({ task_counts: { total: 1, done: 0, remaining: 1, unassigned_remaining: 1 } });
    expect(await call(first, "remaining_work", { ledger_id, kind: "task" })).toMatchObject({ total: 1, records: [{ record_id: created.item_id }] });
    expect(await error(first, "close_ledger", { ledger_id })).toMatchObject({ code: "WORK_REMAINS" });
    expect(await call(first, "mark_list_items_done", { item_ids: [created.item_id], actor_id: "first" })).toMatchObject({ marked_done: 1 });
    expect(await call(first, "close_ledger", { ledger_id })).toMatchObject({ status: "closed" });
  });

  it("replays lifecycle outcomes without undoing a later opposite decision", async () => {
    const ledger_id = await ledger("lifecycle");
    const oldClose = { ledger_id, request_id: "close-1", actor_id: "first" };
    const closed = await call(first, "close_ledger", oldClose);
    expect(await call(first, "close_ledger", oldClose)).toEqual(closed);
    await call(second, "reopen_ledger", { ledger_id, request_id: "open-2", actor_id: "second" });
    expect(await call(first, "close_ledger", oldClose)).toEqual(closed);
    expect(await call(first, "ledger_summary", { ledger_id })).toMatchObject({ status: "open" });
    const oldOpen = { ledger_id, request_id: "open-1", actor_id: "first" };
    const opened = await call(first, "reopen_ledger", oldOpen);
    await call(second, "close_ledger", { ledger_id, request_id: "close-2", actor_id: "second" });
    expect(await call(first, "reopen_ledger", oldOpen)).toEqual(opened);
    expect(await call(first, "ledger_summary", { ledger_id })).toMatchObject({ status: "closed" });
    expect(await error(second, "close_ledger", { ...oldClose, actor_id: "other" })).toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    await call(first, "reopen_ledger", { ledger_id });
    expect(await call(first, "ledger_summary", { ledger_id })).toMatchObject({ status: "open" });
  });

  it("does not recreate removed directed or related links on a keyed retry", async () => {
    const ledger_id = await ledger("references"), x = await report(ledger_id, "first"), y = await report(ledger_id, "second");
    const source = { ledger_id, bug_id: x }, target = { ledger_id, bug_id: y };
    const args = { source, target, actor_id: "first", request_id: "directed-1" };
    const original = await call<{ reference_id: string; created: boolean }>(first, "add_bug_reference", args);
    expect(original.created).toBe(true);
    await call(second, "remove_bug_reference", { source, reference_id: original.reference_id, actor_id: "second" });
    expect(await call(first, "add_bug_reference", args)).toEqual(original);
    expect(await call(first, "list_bug_references", { ...source })).toMatchObject({ total: 0 });
    expect(await error(first, "add_bug_reference", { ...args, target: source })).toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    const left = { kind: "bug", ledger_id, record_id: x }, right = { kind: "bug", ledger_id, record_id: y };
    const link = { left, right, actor_id: "first", request_id: "related-1" };
    const originalLink = await call<{ link_id: string; created: boolean }>(first, "add_related_link", link);
    expect(originalLink.created).toBe(true);
    await call(second, "remove_related_link", { link_id: originalLink.link_id, actor_id: "second" });
    expect(await call(first, "add_related_link", link)).toEqual(originalLink);
    expect(await call(first, "list_related_links", left)).toMatchObject({ total: 0 });
    expect(await call(first, "add_related_link", { ...link, request_id: "related-2" })).toMatchObject({ created: true });
  });

  it("rolls back the lifecycle change if its receipt cannot be stored", async () => {
    const ledger_id = await ledger("receipt-rollback");
    const fixture = openDb(database, { initialize: false });
    try {
      fixture.exec("CREATE TRIGGER reject_test_receipt BEFORE INSERT ON operation_receipts WHEN NEW.operation='close_ledger' BEGIN SELECT RAISE(ABORT,'fixture'); END");
      expect((await error(first, "close_ledger", { ledger_id, request_id: "close", actor_id: "first" })).code).toBe("SQLITE_CONSTRAINT_TRIGGER");
      expect(await call(first, "ledger_summary", { ledger_id })).toMatchObject({ status: "open" });
      fixture.exec("DROP TRIGGER reject_test_receipt");
      expect(await call(first, "close_ledger", { ledger_id, request_id: "close", actor_id: "first" })).toMatchObject({ status: "closed" });
    } finally { fixture.close(); }
  });

  it("rejects stale task ownership and assignment decisions", async () => {
    const a = await ledger("source"), b = await ledger("target");
    const source = await list(a, "source"), target = await list(b, "target"), created = await task(source, "work");
    const before = await item(created.item_id);
    const destination = await call<{ list: { revision: number } }>(second, "list_items", { list_id: target });
    await call(second, "move_item_across_ledgers", { item_id: created.item_id, source_list_id: source, target_list_id: target,
      expected_source_revision: before.list_revision, expected_target_revision: destination.list.revision, actor_id: "second" });
    const expected_owner = { list_id: source, list_revision: before.list_revision };
    expect(await error(first, "remove_list_item", { item_id: created.item_id, actor_id: "first", expected_owner })).toMatchObject({ code: "ITEM_MOVED" });
    const expected_items = [{ item_id: created.item_id, ...expected_owner }];
    for (const [method, extra] of [["mark_list_items_done", {}], ["reopen_list_items", {}], ["assign_list_items", { assigned_to: "first" }]] as const) {
      expect(await error(first, method, { item_ids: [created.item_id], actor_id: "first", expected_items, ...extra })).toMatchObject({ code: "ITEM_MOVED" });
    }
    const moved = await item(created.item_id);
    await call(second, "assign_list_items", { item_ids: [created.item_id], actor_id: "second", assigned_to: "second" });
    expect(await error(first, "assign_list_items", { item_ids: [created.item_id], actor_id: "first", assigned_to: "first",
      expected_items: [{ item_id: created.item_id, list_id: moved.item.list_id, list_revision: moved.list_revision }] })).toMatchObject({ code: "REVISION_CONFLICT" });
    const current = await item(created.item_id);
    expect(current.item.assigned_to).toBe("second");
    expect(await call(first, "assign_list_items", { item_ids: [created.item_id], actor_id: "first", assigned_to: "first",
      expected_items: [{ item_id: created.item_id, list_id: current.item.list_id, list_revision: current.list_revision }] })).toMatchObject({ assigned: 1 });
    expect((await item(created.item_id)).item.assigned_to).toBe("first");
  });

  it("identifies every input whose resolution was skipped after another agent completed the task", async () => {
    const owner = await list(await ledger("task-handoff"), "tasks");
    const a = await task(owner, "already completed"), b = await task(owner, "pending");
    const earlier = await item(a.item_id);
    expect(await call(second, "mark_list_items_done", {
      item_ids: [a.item_id], actor_id: "second", resolution: { outcome: "first decision" },
    })).toEqual({ marked_done: 1, already_done: 0 });
    expect(await error(first, "mark_list_items_done", {
      item_ids: [a.item_id], actor_id: "first", resolution: false,
      expected_items: [{ item_id: a.item_id, list_id: owner, list_revision: earlier.list_revision }],
    })).toMatchObject({ code: "REVISION_CONFLICT" });
    const item_ids = [b.item_id, a.item_id, b.item_id, a.item_id];
    expect(await call(first, "mark_list_items_done", { item_ids, actor_id: "first", resolution: false }))
      .toEqual({ marked_done: 1, already_done: 1, resolution_skipped_indices: [1, 3] });
    expect(await item(a.item_id)).toMatchObject({ item: { completed_by: "second", resolution: { outcome: "first decision" } } });
    expect(await item(b.item_id)).toMatchObject({ item: { completed_by: "first", resolution: false } });
    expect(await call(first, "mark_list_items_done", { item_ids, actor_id: "first", resolution: null }))
      .toEqual({ marked_done: 0, already_done: 2, resolution_skipped_indices: [0, 1, 2, 3] });
    expect(await call(first, "mark_list_items_done", { item_ids, actor_id: "first" }))
      .toEqual({ marked_done: 0, already_done: 2 });
  });

  it("rejects delayed guarded completion and reopening after opposite decisions", async () => {
    const ledger_id = await ledger("task-transitions"), owner = await list(ledger_id, "tasks");
    const created = await task(owner, "work");
    const beforeComplete = await item(created.item_id);
    const completion = { item_ids: [created.item_id], actor_id: "first",
      expected_items: [{ item_id: created.item_id, list_id: owner, list_revision: beforeComplete.list_revision }] };
    expect(await call(first, "mark_list_items_done", completion)).toMatchObject({ marked_done: 1 });
    expect(await call(first, "mark_list_items_done", { item_ids: [created.item_id], actor_id: "first" })).toMatchObject({ already_done: 1 });
    await call(second, "reopen_list_items", { item_ids: [created.item_id], actor_id: "second" });
    expect(await error(first, "mark_list_items_done", completion)).toMatchObject({ code: "REVISION_CONFLICT" });
    expect((await item(created.item_id)).item.status).toBe("pending");

    await call(second, "mark_list_items_done", { item_ids: [created.item_id], actor_id: "second", resolution: { source: "before-reopen" } });
    const beforeReopen = await item(created.item_id);
    const reopening = { item_ids: [created.item_id], actor_id: "first",
      expected_items: [{ item_id: created.item_id, list_id: owner, list_revision: beforeReopen.list_revision }] };
    expect(await call(first, "reopen_list_items", reopening)).toMatchObject({ reopened: 1 });
    expect(await call(first, "reopen_list_items", { item_ids: [created.item_id], actor_id: "first" })).toMatchObject({ reopened: 0 });
    await call(second, "mark_list_items_done", { item_ids: [created.item_id], actor_id: "second", resolution: { source: "new-decision" } });
    expect(await error(first, "reopen_list_items", reopening)).toMatchObject({ code: "REVISION_CONFLICT" });
    const current = await call<{ item: { status: string; resolution: unknown } }>(first, "get_list_item", { item_id: created.item_id });
    expect(current.item).toMatchObject({ status: "done", resolution: { source: "new-decision" } });
  });

  it("rolls back the whole guarded batch when a later item moved", async () => {
    const a = await ledger("batch-source"), b = await ledger("batch-target");
    const one = await list(a, "one"), two = await list(a, "two"), target = await list(b, "target");
    const x = await task(one, "first"), y = await task(two, "second");
    const beforeX = await item(x.item_id), beforeY = await item(y.item_id);
    const destination = await call<{ list: { revision: number } }>(second, "list_items", { list_id: target });
    await call(second, "move_item_across_ledgers", { item_id: y.item_id, source_list_id: two, target_list_id: target,
      expected_source_revision: beforeY.list_revision, expected_target_revision: destination.list.revision, actor_id: "second" });
    const expected_items = [
      { item_id: x.item_id, list_id: one, list_revision: beforeX.list_revision },
      { item_id: y.item_id, list_id: two, list_revision: beforeY.list_revision },
    ];
    expect(await error(first, "mark_list_items_done", { item_ids: [x.item_id, y.item_id], actor_id: "first",
      expected_items: [expected_items[0]] })).toMatchObject({ code: "INVALID_EXPECTATION" });
    expect(await error(first, "mark_list_items_done", { item_ids: [x.item_id, y.item_id], actor_id: "first", expected_items })).toMatchObject({ code: "ITEM_MOVED" });
    expect((await item(x.item_id)).item.status).toBe("pending");
    expect(await call(first, "mark_list_items_done", { item_ids: [x.item_id], actor_id: "first", expected_items: [expected_items[0]] })).toMatchObject({ marked_done: 1 });
    expect((await item(x.item_id)).item.status).toBe("done");
  });

  it("rejects stale task mutations after its containing list moves across ledgers", async () => {
    const a = await ledger("subtree-source"), b = await ledger("subtree-target");
    const source = await list(a, "source"), target = await list(b, "target");
    const container = await task(source, "nested", "list");
    if (container.child_list_id === null) throw new Error("Expected a child list.");
    const nestedTask = await task(container.child_list_id, "inside");
    const before = await item(nestedTask.item_id), sourceItem = await item(container.item_id);
    const destination = await call<{ list: { revision: number } }>(second, "list_items", { list_id: target });
    await call(second, "move_item_across_ledgers", { item_id: container.item_id, source_list_id: source, target_list_id: target,
      expected_source_revision: sourceItem.list_revision, expected_target_revision: destination.list.revision, actor_id: "second" });
    expect(await error(first, "remove_list_item", { item_id: nestedTask.item_id, actor_id: "first",
      expected_owner: { list_id: before.item.list_id, list_revision: before.list_revision } })).toMatchObject({ code: "REVISION_CONFLICT" });
    expect(await error(first, "mark_list_items_done", { item_ids: [nestedTask.item_id], actor_id: "first",
      expected_items: [{ item_id: nestedTask.item_id, list_id: before.item.list_id, list_revision: before.list_revision }] }))
      .toMatchObject({ code: "REVISION_CONFLICT" });
    expect(await item(nestedTask.item_id)).toMatchObject({ ledger_id: b, item: { status: "pending" } });
  });

  it("rejects removal of an empty nested list after its parent moves", async () => {
    const a = await ledger("tree-source"), b = await ledger("tree-target");
    const source = await list(a, "source"), target = await list(b, "target"), child = await task(source, "nested", "list");
    const tree = await call<{ entries: Array<{ list: { revision: number; parent_list_id: string | null } }> }>(
      first, "get_list_tree", { ledger_id: a, root_list_id: child.child_list_id });
    const sourceItem = await item(child.item_id), targetList = await call<{ list: { revision: number } }>(second, "list_items", { list_id: target });
    await call(second, "move_item_across_ledgers", { item_id: child.item_id, source_list_id: source, target_list_id: target,
      expected_source_revision: sourceItem.list_revision, expected_target_revision: targetList.list.revision, actor_id: "second" });
    const expected_owner = { ledger_id: a, parent_list_id: tree.entries[0].list.parent_list_id, list_revision: tree.entries[0].list.revision };
    expect(await error(first, "remove_list", { list_id: child.child_list_id, actor_id: "first", expected_owner })).toMatchObject({ code: "LIST_MOVED" });
    expect((await item(child.item_id)).ledger_id).toBe(b);
    const current = await call<{ entries: Array<{ list: { revision: number; parent_list_id: string | null } }> }>(
      first, "get_list_tree", { ledger_id: b, root_list_id: child.child_list_id });
    expect(await call(first, "remove_list", { list_id: child.child_list_id, actor_id: "first",
      expected_owner: { ledger_id: b, parent_list_id: current.entries[0].list.parent_list_id, list_revision: current.entries[0].list.revision } })).toMatchObject({ removed: true });
  });
});

describe("paging while other clients write", () => {
  it("continues after the previous work key stops matching, including LIFO and mixed task timestamps", async () => {
    const ledger_id = await ledger("busy"), actor_id = "worker";
    const paths = ["a.js", "b.js", "c.js"];
    for (const path of paths) writeFileSync(join(project, path), "example");
    await call(first, "add_files", { ledger_id, paths, actor_id });
    type Page = { next_cursor: string | null; total: number } & Partial<Record<"files" | "records" | "items" | "tasks", Record<string, string>[]>>;
    async function traverse(method: string, scope: Record<string, unknown>, key: "files" | "records" | "items" | "tasks", id: string, finish: (id: string) => Promise<unknown>) {
      const args = { ...scope, limit: 1 }, live = { ...args, live: true };
      const original = (await call<Page>(first, method, scope))[key]!.map(row => row[id]);
      expect(original).toHaveLength(3);
      const strict = await call<Page>(first, method, args);
      let page = await call<Page>(first, method, live);
      expect(page.next_cursor).toEqual(expect.any(String));
      expect(await error(first, method, { ...args, cursor: page.next_cursor })).toMatchObject({ code: "CURSOR_MISMATCH" });
      expect(await error(first, method, { ...live, cursor: strict.next_cursor })).toMatchObject({ code: "CURSOR_MISMATCH" });
      for (const [index, value] of original.entries()) {
        expect(page.total).toEqual(original.length - index);
        expect(page[key]!.map(row => row[id])).toEqual([value]);
        await finish(value);
        if (index === 0) expect(await error(first, method, { ...args, cursor: strict.next_cursor })).toMatchObject({ code: "CURSOR_STALE" });
        if (index < 2) {
          expect(page.next_cursor).toEqual(expect.any(String));
          page = await call<Page>(first, method, { ...live, cursor: page.next_cursor });
        }
      }
      expect(page.next_cursor).toBeNull();
    }
    await traverse("list_files", { ledger_id }, "files", "path", path => call(second, "mark_files_done", { ledger_id, paths: [path], actor_id }));
    for (const mode of ["fifo", "lifo"]) {
      const { queue: { queue_id } } = await call<{ queue: { queue_id: string } }>(first, "create_queue", { name: mode, mode, ledger_id, actor_id });
      await call(first, "enqueue_queue_item", { queue_id, items: paths.map(content => ({ content })), actor_id, request_id: "add" });
      await traverse("list_queue_items", { queue_id, state: "waiting" }, "items", "item_id", request_id =>
        call(second, "take_queue_item", { queue_id, actor_id, request_id }));
    }
    const list_id = await list(ledger_id, "busy");
    const finish = (id: string) => call(second, "mark_list_items_done", { item_ids: [id], actor_id });
    for (const path of paths) await task(list_id, path);
    await traverse("remaining_work", { ledger_id, kind: "task", max_bytes: 4096 }, "records", "record_id", finish);
    for (const path of paths) await task(list_id, path);
    const db = openDb(database);
    try {
      db.prepare("UPDATE list_items SET created_at='2001-01-01T03:00:00+03:00' WHERE content='a.js'").run();
    } finally { db.close(); }
    await traverse("search_tasks", { list_id, status: "pending", query: ".js", max_bytes: 4096 }, "tasks", "item_id", finish);
  });

  it("finishes the original notes despite matching, backdated and unrelated appends", async () => {
    const ledger_id = await ledger("feeds"), bug_id = await report(ledger_id, "notes");
    const { project_id } = await call<{ project_id: string }>(first, "create_project", { project_key: "feed", name: "feed", actor_id: "first" });
    type Page = { notes: { note_id: string }[]; next_cursor: string | null; total: number; new_notes?: number };
    for (const [name, owner, filters] of [
      ["bug", { ledger_id, bug_id }, { max_bytes: 1024 }],
      ["ledger", { ledger_id }, { query: "match", order: "oldest" }],
      ["project", { project_id }, { query: "match", order: "newest" }],
    ] as const) {
      const append = (text: string) => call<{ note_id: string }>(second, "append_" + name + "_note", { ...owner, text, actor_id: "second" });
      const method = "list_" + name + "_notes", args = { ...owner, ...filters, include_text: false };
      const read = (extra: object) => call<Page>(first, method, { ...args, ...extra });
      for (const text of ["match one", "match two", "match three"]) await append(text);
      const original = (await read({})).notes, strict = await read({ limit: 1 });
      const page = await read({ snapshot: true, limit: 1 });
      expect(page).toMatchObject({ total: 3, new_notes: 0, next_cursor: expect.any(String) });
      const seen = [...page.notes];
      let cursor = page.next_cursor;
      for (let i = 1; i <= 2; i++) {
        const extra = await append("match new");
        if (name !== "bug") await append("unrelated");
        const db = openDb(database);
        try {
          db.prepare("UPDATE " + name + "_notes SET created_at=? WHERE " + (name === "bug" ? "note_id" : "id") + "=?")
            .run("1999-01-01T00:00:00.000Z", extra.note_id);
        } finally { db.close(); }
        const next = await read({ snapshot: true, cursor, limit: 1 });
        expect(next).toMatchObject({ total: 3, new_notes: i });
        if (name === "bug") expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(1024);
        seen.push(...next.notes);
        cursor = next.next_cursor;
      }
      expect(cursor).toBeNull();
      expect(seen).toEqual(original);
      expect((await read({})).total).toBe(5);
      expect(await error(first, method, { ...args, cursor: strict.next_cursor })).toMatchObject({ code: "CURSOR_STALE" });
      expect(await error(first, method, { ...args, cursor: page.next_cursor })).toMatchObject({ code: "CURSOR_MISMATCH" });
      expect(await error(first, method, { ...args, cursor: strict.next_cursor, snapshot: true })).toMatchObject({ code: "CURSOR_MISMATCH" });
    }
  });
});
