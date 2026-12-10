import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let work: string, project: string, a: string, b: string;
let writer: Database.Database | undefined, client: Client | undefined;
type Bug = { ledger_id: string; bug_id: string; seq: number };
type Counts = { total: number; done: number; remaining: number };
type AttachmentPage = { total: number; returned: number; next_cursor: string | null; attachments: { attachment_id: string; subject_id: string }[] };
type PairPage = { total: number; pairs: { left: Pick<Bug, "ledger_id" | "bug_id">; right: Pick<Bug, "ledger_id" | "bug_id">; similarity: number; files: string[] }[] };
const privateFragment = "PRIVATE_AUDIT_JSON_FRAGMENT";
const malformed = `{"${privateFragment}":`;

async function success<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

async function failure(name: string, args: Record<string, unknown>) {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected a JSON domain error");
  const error = JSON.parse(result.content[0].text) as Record<string, unknown>;
  expect(error).toHaveProperty("code");
  expect(JSON.stringify(error)).not.toContain(privateFragment);
  return error;
}

async function report(ledger: string, additional = false): Promise<Bug> {
  const result = await success<{ bug_id: string }>("report_bug", {
    ledger_id: ledger, title: "synthetic audit overlap finding",
    location: { path: "app.ts", start_line: 2, end_line: 3 },
    ...(additional ? { additional_locations: [{ path: "app.ts", start_line: 5, end_line: 6 }] } : {}),
    code_path: "fixture read", invariant: "fixture returns zero", failure: "fixture returns one",
    reproduction: { steps: ["Read the fixture."], observed: "one", expected: "zero" },
    evidence: "Synthetic evidence.", smallest_safe_fix: "Return zero.",
    severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["pipeline"],
    actor_id: "audit-fixture", model: "synthetic/audit-regression/1",
  });
  const suffix = /-(\d+)$/.exec(result.bug_id);
  if (!suffix) throw new Error("Expected a numeric bug suffix");
  return { ledger_id: ledger, bug_id: result.bug_id, seq: Number(suffix[1]) };
}

function state() {
  return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "scan_targets", "lists", "list_items", "work_events", "attachments", "bug_events", "ledger_notes", "record_links", "bug_move_aliases"]
    .map(table => writer!.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
}

function version() { return writer!.pragma("data_version", { simple: true }); }
function unchanged(before: ReturnType<typeof state>, dataVersion: unknown) {
  expect(state()).toEqual(before);
  expect(version()).toBe(dataVersion);
}

function rewriteCursor(cursor: string, changes: Record<string, unknown>) {
  const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
  return Buffer.from(JSON.stringify({ ...decoded, ...changes })).toString("base64url");
}

async function attachment(owner: Record<string, unknown>, name = "synthetic evidence") {
  return (await success<{ attachment_id: string }>("add_attachment", {
    ledger_id: a, ...owner, name, content: "Preserved attachment content.", actor_id: "audit-fixture",
  })).attachment_id;
}

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-audit-legacy-reads-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"));
  const database = join(work, "ledger.db");
  client = new Client({ name: "audit-legacy-reads", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      HOME: work, LEDGER_DB: database,
    },
  });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  // Install the real output validators before exercising broader legacy values.
  await client.listTools();
  a = (await success<{ ledger_id: string }>("create_ledger", {
    project_key: "audit-a", repo_path: project, name: "A", bug_prefix: "READ-A", tags: ["pipeline"],
  })).ledger_id;
  b = (await success<{ ledger_id: string }>("create_ledger", {
    project_key: "audit-b", repo_path: project, name: "B", bug_prefix: "READ-B", tags: ["pipeline"],
  })).ledger_id;
  writer = new Database(database, { fileMustExist: true });
});

afterEach(async () => {
  try { await client?.close(); }
  finally {
    client = undefined;
    if (writer?.open) writer.close(); writer = undefined;
    rmSync(work, { recursive: true, force: true });
  }
});

describe("legacy category summaries through the SDK", () => {
  it("reports prototype property names as severity and confidence labels", async () => {
    const bug = await report(a);
    writer!.pragma("ignore_check_constraints = ON");
    writer!.prepare("UPDATE bugs SET severity='__proto__', confidence='constructor' WHERE ledger_id=? AND seq=?").run(a, bug.seq);
    writer!.pragma("ignore_check_constraints = OFF");
    const result = await success<{ total_bugs: number; severity_counts: Record<string, number>; confidence_counts: Record<string, number> }>("ledger_summary", { ledger_id: a });
    expect(result.total_bugs).toBe(1);
    expect(Object.hasOwn(result.severity_counts, "__proto__")).toBe(true);
    expect(result.severity_counts["__proto__"]).toBe(1);
    expect(result.confidence_counts.constructor).toBe(1);
  });
  it("counts prototype property names as ordinary categories and preserves the original JSON", async () => {
    const first = await report(a), second = await report(a);
    writer!.prepare("UPDATE bugs SET categories=? WHERE ledger_id=? AND seq=?")
      .run('["constructor","toString","__proto__","legacy_custom","logic_bug"]', a, first.seq);
    writer!.prepare("UPDATE bugs SET categories=? WHERE ledger_id=? AND seq=?")
      .run(' [ "constructor", "legacy_custom" ] ', a, second.seq);
    const before = state(), dataVersion = version();
    const result = await success<{ total_bugs: number; category_counts: Record<string, number> }>("ledger_summary", { ledger_id: a });
    expect(result.total_bugs).toBe(2);
    expect(Object.keys(result.category_counts).sort()).toEqual(["constructor", "toString", "__proto__", "legacy_custom", "logic_bug"].sort());
    expect(result.category_counts).toEqual(JSON.parse('{"constructor":2,"toString":1,"__proto__":1,"legacy_custom":2,"logic_bug":1}'));
    for (const label of ["constructor", "toString", "__proto__"]) expect(Object.hasOwn(result.category_counts, label)).toBe(true);
    unchanged(before, dataVersion);
  });
});

describe("relationship output validation through the SDK", () => {
  it("rolls back keyed and unkeyed links when an endpoint title is not text", async () => {
    const first = await report(a), second = await report(b);
    writer!.prepare("UPDATE bugs SET title=? WHERE ledger_id=? AND seq=?").run(Buffer.from("invalid title"), b, second.seq);
    const before = state();
    const refsBefore = writer!.prepare("SELECT COUNT(*) AS count FROM bug_references").get();
    const source = { ledger_id: a, bug_id: first.bug_id }, target = { ledger_id: b, bug_id: second.bug_id };
    const left = { kind: "bug", ledger_id: a, record_id: first.bug_id };
    const right = { kind: "bug", ledger_id: b, record_id: second.bug_id };
    for (const request_id of [undefined, "reference-test"]) {
      expect(await failure("add_bug_reference", { source, target, actor_id: "fixture", ...(request_id ? { request_id } : {}) }))
        .toMatchObject({ code: "INVALID_STORED_DATA", field: "title" });
      expect(await failure("add_related_link", { left, right, actor_id: "fixture", ...(request_id ? { request_id } : {}) }))
        .toMatchObject({ code: "INVALID_STORED_DATA", field: "title" });
      expect(state()).toEqual(before);
      expect(writer!.prepare("SELECT COUNT(*) AS count FROM bug_references").get()).toEqual(refsBefore);
    }
    writer!.prepare("UPDATE bugs SET title='valid title' WHERE ledger_id=? AND seq=?").run(b, second.seq);
    expect(await success("add_bug_reference", { source, target, actor_id: "fixture" })).toMatchObject({ created: true });
    expect(await success("add_related_link", { left, right, actor_id: "fixture" })).toMatchObject({ created: true });
    expect(await success<{ total: number }>("list_bug_references", source)).toMatchObject({ total: 1 });
    expect(await success<{ total: number }>("list_related_links", left)).toMatchObject({ total: 1 });
  });
});

describe("unknown bug resolutions through the SDK", () => {
  it("rejects unsafe counts and closure without changing the ledger", async () => {
    const bug = await report(a);
    writer!.pragma("ignore_check_constraints = ON");
    writer!.prepare("UPDATE bugs SET resolution='investigating' WHERE ledger_id=? AND seq=?").run(a, bug.seq);
    writer!.pragma("ignore_check_constraints = OFF");
    const before = state();
    for (const [tool, args] of [
      ["ledger_summary", { ledger_id: a }],
      ["remaining_work", { ledger_id: a }],
      ["summarize_ledgers", { ledger_ids: [a] }],
      ["close_ledger", { ledger_id: a }],
    ] as const) {
      expect(await failure(tool, args)).toMatchObject({ code: "INVALID_STORED_DATA", field: "resolution", ledger_id: a, bug_id: bug.bug_id });
      expect(state()).toEqual(before);
    }
    expect(await success("summarize_ledgers", { ledger_ids: [b] })).toMatchObject({ counts: { total: 0 } });
  });
});

describe("legacy unfinished tasks through the SDK", () => {
  it("finds and reports a null-status task as unfinished", async () => {
    const list = await success<{ list_id: string }>("create_list", { ledger_id: a, name: "legacy task", actor_id: "fixture" });
    const item = await success<{ item_id: string }>("add_list_item", { list_id: list.list_id, content: "unfinished", tags: ["legacy"], actor_id: "fixture" });
    writer!.prepare("UPDATE list_items SET status=NULL WHERE id=?").run(item.item_id);
    expect(await success("list_items", { list_id: list.list_id, status: "pending" }))
      .toMatchObject({ total: 1, items: [{ item_id: item.item_id, status: null, done: false }] });
    expect(await success("search_tasks", { ledger_ids: [a], status: "pending" }))
      .toMatchObject({ total: 1, tasks: [{ item_id: item.item_id, status: "pending" }] });
    expect(await success("search_tasks", { ledger_ids: [a], status: "all" }))
      .toMatchObject({ total: 1, tasks: [{ item_id: item.item_id, status: "pending" }] });
    expect(await success("tag_cloud", { ledger_ids: [a], kind: "task", status: "open" }))
      .toMatchObject({ tags: [{ tag: "legacy", task_count: 1 }] });
  });
});

describe("legacy absolute location identity", () => {
  it("groups and hints on one file when stored paths use both forms", async () => {
    const first = await report(a, true), second = await report(a);
    const absolute = join(project, "app.ts");
    writer!.prepare("UPDATE bug_locations SET path=? WHERE ledger_id=? AND bug_seq=? AND idx=0").run(absolute, a, first.seq);
    expect(await success("search_bugs", { ledger_ids: [a], file: absolute })).toMatchObject({ total: 2 });
    expect(await success("hotspots", { ledger_id: a, group_by: "file" })).toMatchObject({ top: [{ file: "app.ts", bug_count: 2 }] });
    expect(await success("hotspots", { ledger_id: a, group_by: "file", include_additional: true })).toMatchObject({ top: [{ file: "app.ts", bug_count: 2 }] });
    expect(await success("hotspots", { ledger_id: a, group_by: "dir" })).toMatchObject({ top: [{ dir: ".", bug_count: 2 }] });
    const clusters = await success<{ clusters: { file: string; bugs: { bug_id: string }[] }[] }>("find_duplicate_candidates", { ledger_id: a });
    expect(clusters.clusters).toHaveLength(1);
    expect(clusters.clusters[0].file).toBe("app.ts");
    expect(clusters.clusters[0].bugs.map(bug => bug.bug_id)).toEqual([first.bug_id, second.bug_id]);
    const third = await success<{ existing_bugs_on_same_file_total: number; existing_bugs_on_same_file: { bug_id: string }[] }>("report_bug", {
      ledger_id: a, title: "another synthetic audit finding", location: { path: "app.ts", start_line: 2 },
      code_path: "fixture", invariant: "fixture", failure: "fixture", evidence: "fixture",
      reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" }, smallest_safe_fix: "fix",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture", model: "fixture/model",
    });
    expect(third.existing_bugs_on_same_file_total).toBe(2);
    expect(third.existing_bugs_on_same_file.map(bug => bug.bug_id)).toEqual([first.bug_id, second.bug_id]);
  });
});

describe("cross-ledger legacy line intervals", () => {
  it.each([[0, 3], [-2, 3], [3, 2], [1.5, 3], [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1]])(
    "excludes the invalid interval %s..%s while leaving title comparison available", async (start, end) => {
      const left = await report(a), right = await report(b);
      writer!.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=?").run(start, end, a, left.seq);
      if (start > Number.MAX_SAFE_INTEGER) {
        writer!.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=?").run(start, end, b, right.seq);
      }
      const before = state(), dataVersion = version();
      const result = await success<PairPage>("find_cross_ledger_duplicates", { ledger_ids: [a, b], mode: "location" });
      expect(result).toMatchObject({ total: 0, returned: 0, pairs: [] });
      const title = await success<PairPage>("find_cross_ledger_duplicates", { ledger_ids: [a, b], mode: "title", min_similarity: 1 });
      expect(title.total).toBe(1);
      expect([title.pairs[0].left.bug_id, title.pairs[0].right.bug_id].sort()).toEqual([left.bug_id, right.bug_id].sort());
      unchanged(before, dataVersion);
    },
  );

  it("uses valid additional locations when a legacy primary anchor is invalid", async () => {
    const left = await report(a, true), right = await report(b);
    writer!.prepare("UPDATE bug_locations SET start_line=0,end_line=0 WHERE ledger_id=? AND bug_seq=? AND idx=0").run(a, left.seq);
    writer!.prepare("UPDATE bug_locations SET start_line=5,end_line=6 WHERE ledger_id=? AND bug_seq=?").run(b, right.seq);
    const before = state(), dataVersion = version();
    const result = await success<PairPage>("find_cross_ledger_duplicates", { ledger_ids: [a, b], mode: "location" });
    expect(result.total).toBe(1);
    expect(result.pairs[0]).toMatchObject({ similarity: 1, files: [join(project, "app.ts")] });
    expect([result.pairs[0].left.bug_id, result.pairs[0].right.bug_id].sort()).toEqual([left.bug_id, right.bug_id].sort());
    unchanged(before, dataVersion);
  });
});

describe("subtree cycle isolation", () => {
  it("reads a clean subtree in a ledger containing an unrelated cycle and rejects the cyclic scope", async () => {
    const root = (await success<{ list_id: string }>("create_list", { ledger_id: a, name: "healthy", actor_id: "fixture" })).list_id;
    await success("add_list_item", { list_id: root, content: "root task", actor_id: "fixture" });
    const child = (await success<{ child_list_id: string }>("add_list_item", {
      list_id: root, kind: "list", content: "healthy child", actor_id: "fixture",
    })).child_list_id;
    await success("add_list_item", { list_id: child, content: "child task", actor_id: "fixture" });
    writer!.prepare("INSERT INTO lists (id,ledger_id,name,created_by,parent_item_id,created_at) VALUES ('legacy-cycle',?,'cycle','fixture','legacy-loop','2026-01-01T00:00:00.000Z')").run(a);
    writer!.prepare("INSERT INTO list_items (id,list_id,kind,content,position,created_by,created_at,child_list_id) VALUES ('legacy-loop','legacy-cycle','list','loop',1000,'fixture','2026-01-01T00:00:00.000Z','legacy-cycle')").run();
    expect(writer!.pragma("foreign_key_check")).toEqual([]);
    const before = state(), dataVersion = version();
    const tree = await success<{ truncated: boolean; entries: { entry_kind: string; list?: { list_id: string; counts: Counts }; item?: { child_list_id: string | null; child_counts: Counts | null } }[] }>("get_list_tree", { ledger_id: a, root_list_id: root });
    expect(tree.truncated).toBe(false);
    expect(tree.entries.find(entry => entry.list?.list_id === root)?.list?.counts).toEqual({ total: 2, done: 0, remaining: 2 });
    expect(tree.entries.find(entry => entry.list?.list_id === child)?.list?.counts).toEqual({ total: 1, done: 0, remaining: 1 });
    expect(tree.entries.find(entry => entry.item?.child_list_id === child)?.item?.child_counts).toEqual({ total: 1, done: 0, remaining: 1 });
    expect(await failure("get_list_tree", { ledger_id: a, root_list_id: "legacy-cycle" })).toMatchObject({ code: "LIST_CYCLE" });
    expect(await failure("get_list_tree", { ledger_id: a })).toMatchObject({ code: "LIST_CYCLE" });
    expect(await failure("list_lists", { ledger_id: a })).toMatchObject({ code: "LIST_CYCLE" });
    expect(await success<{ counts: Counts }>("list_items", { list_id: root })).toMatchObject({ counts: { total: 2, done: 0, remaining: 2 } });
    unchanged(before, dataVersion);
  });
});

describe("legacy attachment continuation", () => {
  it("pages current, historical, and Unicode IDs in SQLite order without rewriting them", async () => {
    const current = await attachment({});
    for (const historical of ["A-original", "A-\uE000", "A-\u{10000}"]) {
      const created = await attachment({});
      writer!.prepare("UPDATE attachments SET id=? WHERE id=?").run(historical, created);
    }
    const before = state(), dataVersion = version(), ids: string[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
      const page = await success<AttachmentPage>("list_attachments", { ledger_id: a, limit: 1, ...(cursor ? { cursor } : {}) });
      expect(page.total).toBe(4); expect(page.returned).toBe(1);
      ids.push(page.attachments[0].attachment_id);
      expect(page.attachments[0].subject_id).toBe(a);
      if (pageIndex < 3) { expect(page.next_cursor).not.toBeNull(); cursor = page.next_cursor!; }
      else expect(page.next_cursor).toBeNull();
    }
    expect(ids).toEqual([current, "A-original", "A-\uE000", "A-\u{10000}"]);
    unchanged(before, dataVersion);
  });

  it("retains cursor scope, anchor and membership checks with stale membership taking precedence", async () => {
    await attachment({}); await attachment({});
    const first = await success<AttachmentPage>("list_attachments", { ledger_id: a, limit: 1 });
    expect(first.next_cursor).not.toBeNull();
    const cursor = first.next_cursor!;
    const before = state(), dataVersion = version();
    for (const invalid of ["not-json", rewriteCursor(cursor, { after: 7 }), rewriteCursor(cursor, { after: "absent-id" }), rewriteCursor(cursor, { fingerprint: undefined })]) {
      expect(await failure("list_attachments", { ledger_id: a, cursor: invalid })).toMatchObject({ code: "INVALID_CURSOR", field: "cursor" });
    }
    expect(await failure("list_attachments", { ledger_id: b, cursor })).toMatchObject({ code: "CURSOR_MISMATCH", field: "cursor" });
    expect(await failure("list_attachments", { ledger_id: a, cursor: rewriteCursor(cursor, { after: "absent-id", fingerprint: "0".repeat(64) }) }))
      .toMatchObject({ code: "CURSOR_STALE", field: "cursor" });
    unchanged(before, dataVersion);
    await attachment({});
    const changed = state(), changedVersion = version();
    expect(await failure("list_attachments", { ledger_id: a, cursor: rewriteCursor(cursor, { after: "absent-id" }) }))
      .toMatchObject({ code: "CURSOR_STALE", field: "cursor" });
    unchanged(changed, changedVersion);
  });

  it("keeps legacy attachment evidence discoverable and readable after its item is removed", async () => {
    const root = (await success<{ list_id: string }>("create_list", { ledger_id: a, name: "tasks", actor_id: "fixture" })).list_id;
    const item = (await success<{ item_id: string }>("add_list_item", { list_id: root, content: "task", actor_id: "fixture" })).item_id;
    for (const legacy of ["A-original-1", "A-original-2"]) {
      const created = await attachment({ item_id: item });
      writer!.prepare("UPDATE attachments SET id=? WHERE id=?").run(legacy, created);
    }
    await success("remove_list_item", { item_id: item, actor_id: "fixture" });
    expect(await failure("get_list_item", { item_id: item })).toMatchObject({ code: "ITEM_NOT_FOUND" });
    const before = state(), dataVersion = version();
    const first = await success<AttachmentPage>("list_attachments", { ledger_id: a, item_id: item, limit: 1 });
    expect(first.attachments.map(row => row.attachment_id)).toEqual(["A-original-1"]);
    expect(first.next_cursor).not.toBeNull();
    const second = await success<AttachmentPage>("list_attachments", { ledger_id: a, item_id: item, limit: 1, cursor: first.next_cursor! });
    expect(second.attachments.map(row => row.attachment_id)).toEqual(["A-original-2"]);
    expect(second.next_cursor).toBeNull();
    expect(await success("read_attachment", { attachment_id: "A-original-1" })).toMatchObject({ value: "Preserved attachment content." });
    unchanged(before, dataVersion);
  });
});

describe("stored JSON diagnostics identify the exact row", () => {
  it.each([malformed, '{"not":"an array"}', '["pipeline",42]'])("identifies malformed ledger tags: %s", async raw => {
    writer!.prepare("UPDATE ledgers SET tags=? WHERE id=?").run(raw, a);
    const before = state(), dataVersion = version();
    for (const args of [{ project_key: "audit-a", tags: ["pipeline"] }, { project_key: "audit-a" }]) {
      expect(await failure("find_ledgers", args)).toMatchObject({ code: "INVALID_JSON_ARRAY", field: "tags", ledger_id: a });
    }
    expect(await failure("ledger_summary", { ledger_id: a })).toMatchObject({ code: "INVALID_JSON_ARRAY", field: "tags", ledger_id: a });
    unchanged(before, dataVersion);
  });

  it.each([
    { field: "tags", raw: malformed }, { field: "tags", raw: '{"not":"an array"}' },
    { field: "categories", raw: malformed }, { field: "categories", raw: '["logic_bug",false]' },
  ])("identifies invalid bug $field in filtered and unfiltered reads", async ({ field, raw }) => {
    const bug = await report(a);
    writer!.prepare(`UPDATE bugs SET ${field === "tags" ? "tags" : "categories"}=? WHERE ledger_id=? AND seq=?`).run(raw, a, bug.seq);
    const before = state(), dataVersion = version();
    const expected = { code: "INVALID_JSON_ARRAY", field, ledger_id: a, bug_id: bug.bug_id };
    expect(await failure("list_bugs", { ledger_id: a, actionable_only: false })).toMatchObject(expected);
    expect(await failure("list_bugs", { ledger_id: a, ...(field === "tags" ? { tag: "pipeline" } : { category: "logic_bug" }) })).toMatchObject(expected);
    if (field === "tags") {
      expect(await failure("search_bugs", { ledger_ids: [a], tags: ["pipeline"] })).toMatchObject(expected);
      expect(await failure("search_bugs", { ledger_ids: [a] })).toMatchObject(expected);
    } else expect(await failure("ledger_summary", { ledger_id: a })).toMatchObject(expected);
    unchanged(before, dataVersion);
  });

  it("does not inspect malformed values outside the selected ledger and non-JSON status scope", async () => {
    const good = await report(a), other = await report(b), closed = await report(a);
    writer!.prepare("UPDATE bugs SET resolution='fixed',tags=?,categories=? WHERE (ledger_id=? AND seq=?) OR (ledger_id=? AND seq=?)")
      .run(malformed, malformed, b, other.seq, a, closed.seq);
    writer!.prepare("UPDATE ledgers SET status='closed',tags=? WHERE id=?").run(malformed, b);
    const before = state(), dataVersion = version();
    const ledger = await success<{ ledgers: { ledger_id: string }[] }>("find_ledgers", { status: "open", tags: ["pipeline"] });
    expect(ledger.ledgers.map(row => row.ledger_id)).toEqual([a]);
    const selected = await success<{ bugs: { bug_id: string }[] }>("list_bugs", { ledger_id: a, resolution: "open", category: "logic_bug", tag: "pipeline" });
    expect(selected.bugs.map(row => row.bug_id)).toEqual([good.bug_id]);
    const search = await success<{ bugs: { bug_id: string }[] }>("search_bugs", { status: "open", tags: ["pipeline"] });
    expect(search.bugs.map(row => row.bug_id)).toEqual([good.bug_id]);
    unchanged(before, dataVersion);
  });
});
