import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { tagCloud } from "../src/extended-ops.js";
import { addBug, addListItem, closeBug, createLedger, createList, setListItemsDone } from "../src/ops.js";

// Every expected count is worked out from these two plain lists, never from
// Ledger's own output. Paths are absolute, so one rule covers every ledger root.
interface KnownBug { ledger: string; id: string; tags: string[]; verdict: string; open: boolean; paths: string[] }
interface KnownTask { ledger: string; id: string; tags: string[]; open: boolean }
const FILES = ["src/a.ts", "src/ui/b.ts", "src/ui-old/c.ts", "top.ts"] as const;
const pick = <T,>(values: readonly T[], index: number) => values[index % values.length];
let work: string, db: Db, shopRoot: string, shopSrc: string, other: string;
const bugs: KnownBug[] = [], tasks: KnownTask[] = [];

beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-tag-cloud-filters-")));
  for (const file of FILES) { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n")); }
  db = openDb(join(work, "l.db"));
  // Two ledgers share a project but not a root, and a third project shares the first root.
  shopRoot = createLedger(db, { project_key: "shop", repo_path: work, name: "root" }).ledger_id;
  shopSrc = createLedger(db, { project_key: "shop", repo_path: join(work, "src"), name: "src" }).ledger_id;
  other = createLedger(db, { project_key: "other", repo_path: work, name: "other" }).ledger_id;
  for (let index = 0; index < 48; index++) {
    const ledger = pick([shopRoot, shopRoot, shopSrc, other], index), root = ledger === shopSrc ? join(work, "src") : work;
    const files = ledger === shopSrc ? FILES.filter(file => file.startsWith("src/")).map(file => file.slice(4)) : [...FILES];
    const first = pick(files, index + Math.floor(index / 4)), second = index % 5 === 0 ? pick(files, index + Math.floor(index / 4) + 2) : undefined;
    const verdict = pick(["pending", "confirmed", "refuted", "partial", "confirmed"], index), line = 1 + index % 50;
    const tags = index % 9 === 4 ? [] : [...new Set([pick(["ui", "api"], index), pick(["slow", "ui", "crash"], index)])];
    const id = addBug(db, { ledger_id: ledger, title: `bug ${index}`, location: { path: first, start_line: line, end_line: line },
      ...(second ? { additional_locations: [{ path: second, start_line: line, end_line: line }] } : {}), code_path: "c", invariant: "i", failure: "f",
      reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high",
      categories: ["logic_bug"], tags, actor_id: "finder", model: "synthetic/t/1",
      ...(verdict === "pending" ? {} : { verdict, verdict_rationale: "r", counter_evidence: "c" }) }).bug_id;
    const closed = verdict !== "refuted" && index % 6 === 1;
    if (closed) closeBug(db, { ledger_id: ledger, bug_id: id, actor_id: "m", resolution: "already_fixed" });
    bugs.push({ ledger, id, tags, verdict, open: !closed, paths: [first, ...(second ? [second] : [])].map(path => join(root, path)) });
  }
  const lists = Object.fromEntries([shopRoot, shopSrc, other].map(ledger => [ledger, createList(db, { ledger_id: ledger, name: "work", actor_id: "m" }).list_id]));
  for (let index = 0; index < 12; index++) {
    const ledger = pick([shopRoot, shopSrc, other], index), tags = [pick(["ui", "chore"], index), "task"];
    const id = addListItem(db, { list_id: lists[ledger], content: `task ${index}`, actor_id: "m", tags }).item_id;
    if (index % 4 === 0) setListItemsDone(db, { item_ids: [id], actor_id: "m" });
    tasks.push({ ledger, id, tags, open: index % 4 !== 0 });
  }
});
afterAll(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

// The documented order: most used first, then by tag name.
function expected(bugTest: ((bug: KnownBug) => boolean) | null, taskTest: ((task: KnownTask) => boolean) | null) {
  const counts = new Map<string, { tag: string; bug_count: number; task_count: number; total: number }>();
  const add = (tag: string, field: "bug_count" | "task_count") => {
    const entry = counts.get(tag) ?? { tag, bug_count: 0, task_count: 0, total: 0 };
    entry[field]++; entry.total++; counts.set(tag, entry);
  };
  if (bugTest) for (const bug of bugs.filter(bugTest)) for (const tag of bug.tags) add(tag, "bug_count");
  if (taskTest) for (const task of tasks.filter(taskTest)) for (const tag of task.tags) add(tag, "task_count");
  return [...counts.values()].sort((a, b) => b.total - a.total || (a.tag < b.tag ? -1 : 1));
}
const shop = (record: { ledger: string }) => record.ledger !== other;
const under = (dir: string) => (bug: KnownBug) => bug.paths.some(path => path.startsWith(dir + "/"));
const refuses = (args: Parameters<typeof tagCloud>[1], code: string, field: string) =>
  expect(() => tagCloud(db, args)).toThrowError(expect.objectContaining({ code, field }));

describe("tag_cloud filters", () => {
  it("has enough of every case for a wrong filter to change a count", () => {
    // Guards the fixture itself: an empty side would let a broken filter pass.
    for (const test of [shop, (bug: KnownBug) => !shop(bug), (bug: KnownBug) => bug.verdict === "confirmed" && shop(bug) && !bug.open,
      under(join(work, "src/ui")), under(join(work, "src/ui-old")), (bug: KnownBug) => bug.paths.length === 2 && bug.paths[1] === join(work, "src/ui/b.ts")]) {
      expect(bugs.filter(test).length).toBeGreaterThan(0);
    }
    expect(bugs.some(bug => bug.tags.length === 0)).toBe(true);
    expect(tasks.filter(shop).length).toBeGreaterThan(0); expect(tasks.filter(task => !shop(task)).length).toBeGreaterThan(0);
  });

  it("counts one project's bugs and tasks, alone or within chosen ledgers", () => {
    expect(tagCloud(db, { project_key: "shop" })).toMatchObject({ kind: "all", tags: expected(shop, shop) });
    // A stored key is found through the same normalization search_bugs uses.
    expect(tagCloud(db, { project_key: "Shop" }).tags).toEqual(expected(shop, shop));
    expect(tagCloud(db, { project_key: "other" }).tags).toEqual(expected(bug => !shop(bug), task => !shop(task)));
    expect(tagCloud(db, { project_key: "shop", kind: "task" }).tags).toEqual(expected(null, shop));
    expect(tagCloud(db, { project_key: "shop", kind: "bug", status: "closed" }).tags).toEqual(expected(bug => shop(bug) && !bug.open, null));
    expect(tagCloud(db, { project_key: "shop", status: "open" }).tags).toEqual(expected(bug => shop(bug) && bug.open, task => shop(task) && task.open));
    // Both selections must hold.
    const inRoot = (record: { ledger: string }) => record.ledger === shopRoot;
    expect(tagCloud(db, { project_key: "shop", ledger_ids: [shopRoot, other] }).tags).toEqual(expected(inRoot, inRoot));
    expect(tagCloud(db, { project_key: "other", ledger_ids: [shopRoot] }).tags).toEqual([]);
  });

  it("counts bugs by verdict and reports that only bugs were counted", () => {
    for (const verdict of ["pending", "confirmed", "partial", "refuted"]) {
      expect(tagCloud(db, { verdict })).toMatchObject({ kind: "bug", tags: expected(bug => bug.verdict === verdict, null) });
    }
    expect(tagCloud(db, { verdict: "Confirmed", kind: "bug", status: "open" }).tags).toEqual(expected(bug => bug.verdict === "confirmed" && bug.open, null));
    expect(tagCloud(db, { verdict: "confirmed", project_key: "shop", status: "closed" }).tags)
      .toEqual(expected(bug => bug.verdict === "confirmed" && shop(bug) && !bug.open, null));
  });

  it("counts bugs under a directory or on a file, across ledger roots", () => {
    const ui = join(work, "src/ui"), file = join(work, "src/ui/b.ts");
    // "src/ui" must not take in "src/ui-old".
    expect(tagCloud(db, { dir: ui })).toMatchObject({ kind: "bug", tags: expected(under(ui), null) });
    expect(tagCloud(db, { dir: join(work, "src"), project_key: "other" }).tags).toEqual(expected(bug => !shop(bug) && under(join(work, "src"))(bug), null));
    // A primary or an additional location matches.
    expect(tagCloud(db, { file }).tags).toEqual(expected(bug => bug.paths.includes(file), null));
    expect(tagCloud(db, { file: pathToFileURL(file).href, verdict: "confirmed" }).tags).toEqual(expected(bug => bug.paths.includes(file) && bug.verdict === "confirmed", null));
    // A relative path is read against the one chosen ledger.
    expect(tagCloud(db, { dir: "ui", ledger_ids: [shopSrc] }).tags).toEqual(expected(bug => bug.ledger === shopSrc && under(ui)(bug), null));
    expect(tagCloud(db, { file: "top.ts", ledger_ids: [shopRoot] }).tags).toEqual(expected(bug => bug.ledger === shopRoot && bug.paths.includes(join(work, "top.ts")), null));
    expect(tagCloud(db, { dir: join(work, "nowhere") })).toMatchObject({ kind: "bug", total_tags: 0, tags: [] });
  });

  it("applies the limit after filtering", () => {
    const all = expected(shop, shop);
    expect(tagCloud(db, { project_key: "shop", limit: 1 })).toEqual({ kind: "all", status: "all", total_tags: all.length, returned: 1, truncated: true, tags: all.slice(0, 1) });
  });

  it("leaves a call without the new filters as it was", () => {
    expect(tagCloud(db, {})).toMatchObject({ kind: "all", tags: expected(() => true, () => true) });
    expect(tagCloud(db, { kind: "bug", status: "open" }).tags).toEqual(expected(bug => bug.open, null));
    expect(tagCloud(db, { ledger_ids: [other], status: "closed" }).tags).toEqual(expected(bug => !shop(bug) && !bug.open, task => !shop(task) && !task.open));
  });

  it("refuses a bug-only filter on tasks and names the fix", () => {
    refuses({ verdict: "confirmed", kind: "task" }, "INVALID_FILTER", "verdict");
    refuses({ dir: work, kind: "all" }, "INVALID_FILTER", "dir");
    refuses({ file: join(work, "top.ts"), verdict: "confirmed", kind: "all" }, "INVALID_FILTER", "verdict");
    expect(() => tagCloud(db, { dir: work, file: join(work, "top.ts"), kind: "task" })).toThrowError(/dir, file filter bugs only\. Set kind to "bug" or omit kind\./);
    expect(() => tagCloud(db, { verdict: "confirmed", kind: "all" })).toThrowError(/verdict filters bugs only\./);
  });

  it("refuses unknown projects, verdicts and unscoped relative paths as search_bugs does", () => {
    for (const kind of ["bug", "task", "all"] as const) refuses({ project_key: "missing", kind }, "PROJECT_NOT_FOUND", "project_key");
    refuses({ project_key: "  " }, "INVALID_PROJECT_KEY", "project_key");
    refuses({ verdict: "maybe" }, "INVALID_ENUM", "verdict");
    refuses({ dir: "src" }, "INVALID_PATH", "dir");
    refuses({ file: "top.ts", ledger_ids: [shopRoot, other] }, "INVALID_PATH", "file");
    // The ledger selection is still checked first.
    refuses({ dir: "src", ledger_ids: [] }, "INVALID_LEDGER_SELECTION", "ledger_ids");
    refuses({ project_key: "shop", ledger_ids: ["L-none"] }, "LEDGER_NOT_FOUND", "ledger_id");
  });

  it("names a matched bug whose stored tags are damaged, and ignores one outside the filter", () => {
    const damaged = bugs.find(bug => !shop(bug) && bug.verdict === "confirmed")!;
    const before = db.prepare("SELECT tags FROM bugs WHERE ledger_id=? AND public_id IS ? OR (ledger_id=? AND public_id IS NULL AND 'B-'||printf('%03d',seq)=?)")
      .pluck().get(damaged.ledger, damaged.id, damaged.ledger, damaged.id) as string;
    const write = db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=? AND (public_id IS ? OR (public_id IS NULL AND 'B-'||printf('%03d',seq)=?))");
    expect(write.run('"ui"', damaged.ledger, damaged.id, damaged.id).changes).toBe(1);
    try {
      expect(tagCloud(db, { project_key: "shop" }).tags).toEqual(expected(shop, shop));
      for (const args of [{ project_key: "other" }, { verdict: "confirmed" }, { dir: work }]) {
        expect(() => tagCloud(db, args)).toThrowError(expect.objectContaining({ code: "INVALID_STORED_TAGS", extra: expect.objectContaining({ ledger_id: damaged.ledger, bug_id: damaged.id }) as unknown }));
      }
    } finally { write.run(before, damaged.ledger, damaged.id, damaged.id); }
    expect(tagCloud(db, { project_key: "other" }).tags).toEqual(expected(bug => !shop(bug), task => !shop(task)));
  });
});

// The tests above call the function. These go through the served tool, so a
// parameter that the schema names differently, or does not pass on, is caught.
describe("tag_cloud filters through the served tool", () => {
  let home: string, client: Client, project: string, shopLedger: string;
  const call = async (args: Record<string, unknown>) => {
    const reply = await client.callTool({ name: "tag_cloud", arguments: args });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    return reply.structuredContent as { kind: string; tags: { tag: string; bug_count: number; task_count: number }[] };
  };
  const names = async (args: Record<string, unknown>) => (await call(args)).tags.map(entry => `${entry.tag}:${entry.bug_count}/${entry.task_count}`).sort();
  const make = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    return reply.structuredContent as Record<string, string>;
  };
  const report = (ledger_id: string, path: string, tags: string[], patch: Record<string, unknown> = {}) => make("report_bug", { ledger_id, title: `bug in ${path}`,
    location: { path, start_line: 1 }, code_path: "c", invariant: "i", failure: "f", reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e",
    smallest_safe_fix: "x", severity: "low", confidence: "high", categories: ["logic_bug"], tags, actor_id: "finder", model: "synthetic/t/1", ...patch });

  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "ledger-tag-cloud-served-"))); project = join(home, "project");
    for (const file of ["src/a.ts", "b.ts"]) { mkdirSync(dirname(join(project, file)), { recursive: true }); writeFileSync(join(project, file), "export const value = 1;\n"); }
    client = new Client({ name: "tag-cloud-filters-test", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: home, LEDGER_DB: join(home, "ledger.db") } });
    transport.stderr?.on("data", () => {});
    await client.connect(transport);
    shopLedger = (await make("create_ledger", { project_key: "shop", repo_path: project, name: "shop" })).ledger_id;
    const otherLedger = (await make("create_ledger", { project_key: "other", repo_path: project, name: "other" })).ledger_id;
    await report(shopLedger, "src/a.ts", ["ui"], { verdict: "confirmed", verdict_rationale: "r", counter_evidence: "c" });
    await report(shopLedger, "b.ts", ["api"]);
    await report(otherLedger, "b.ts", ["db"]);
    for (const [ledger_id, tag] of [[shopLedger, "chore"], [otherLedger, "misc"]]) {
      const list_id = (await make("create_list", { ledger_id, name: "work", actor_id: "m" })).list_id;
      await make("add_list_item", { list_id, content: "task", tags: [tag], actor_id: "m" });
    }
  });
  afterAll(async () => { try { await client?.close(); } finally { rmSync(home, { recursive: true, force: true }); } });

  it("advertises the four filters and applies each one", async () => {
    const schema = (await client.listTools()).tools.find(tool => tool.name === "tag_cloud")!.inputSchema as { properties: Record<string, { enum?: string[] }> };
    expect(Object.keys(schema.properties).sort()).toEqual(["dir", "file", "kind", "ledger_ids", "limit", "project_key", "status", "verdict"]);
    expect(schema.properties.verdict.enum).toEqual(["pending", "confirmed", "partial", "refuted"]);
    expect(await names({})).toEqual(["api:1/0", "chore:0/1", "db:1/0", "misc:0/1", "ui:1/0"]);
    expect(await names({ project_key: "shop" })).toEqual(["api:1/0", "chore:0/1", "ui:1/0"]);
    expect(await call({ verdict: "confirmed" })).toMatchObject({ kind: "bug", tags: [{ tag: "ui", bug_count: 1, task_count: 0 }] });
    expect(await names({ dir: join(project, "src") })).toEqual(["ui:1/0"]);
    expect(await names({ file: join(project, "b.ts") })).toEqual(["api:1/0", "db:1/0"]);
    expect(await names({ file: "b.ts", ledger_ids: [shopLedger] })).toEqual(["api:1/0"]);
  });

  it("refuses a bug-only filter on tasks with text that names the fix", async () => {
    const reply = await client.callTool({ name: "tag_cloud", arguments: { verdict: "confirmed", kind: "task" } });
    expect(reply.isError).toBe(true);
    // The served error is JSON text: read it, so quotes are compared unescaped.
    expect(JSON.parse((reply.content as { text: string }[])[0].text)).toMatchObject({ code: "INVALID_FILTER", field: "verdict",
      error: expect.stringContaining('verdict filters bugs only. Set kind to "bug" or omit kind.') as unknown });
  });
});
