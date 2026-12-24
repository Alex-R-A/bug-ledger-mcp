import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SEARCH_PROSE_FIELDS } from "../src/ops.js";

let work: string, client: Client, ledger_id: string;
type Cut = { field: string; length: number; next_offset: number; hash: string };
type Row = Record<string, unknown> & { kind: string; bug_id: string; note_count?: number; cut_fields?: Cut[] };
type Chunk = { value: string; length: number; hash: string; offset: number; next_offset: number | null };
const raw = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<{ isError?: boolean; structuredContent?: unknown; content: { text: string }[] }>;
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await raw(name, args);
  expect(result.isError, result.content[0].text).not.toBe(true);
  return result.structuredContent as T;
}
async function refusal(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await raw(name, args);
  expect(result.isError).toBe(true);
  return result.content[0].text;
}
const report = async (title: string, extra: Record<string, unknown> = {}) => (await call<{ bug_id: string }>("report_bug", { ledger_id, actor_id: "a", model: "m", title,
  code_path: `path of ${title}`, invariant: `rule of ${title}`, failure: `failure of ${title}`, reproduction: { steps: [`step of ${title}`], observed: "o", expected: "e" },
  evidence: `evidence of ${title}`, smallest_safe_fix: `fix of ${title}`, severity: "low", confidence: "high", categories: ["logic_bug"],
  location: { path: "a.ts", start_line: 1 }, ...extra })).bug_id;
const refs = (...ids: string[]) => ids.map(bug_id => ({ ledger_id, bug_id }));
const compact = async (ids: string[], extra: Record<string, unknown>) => (await call<{ outcomes: Row[]; next_cursor: string | null }>("get_compact_bugs", { references: refs(...ids), ...extra }));
const field = (bug_id: string, name: string, extra = {}) => call<Chunk>("read_bug_field", { ledger_id, bug_id, field_path: [name], ...extra });

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-compact-text-")));
  mkdirSync(join(work, "repo")); writeFileSync(join(work, "repo", "a.ts"), "one\n");
  client = new Client({ name: "compact-text", version: "test" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env: { ...env, HOME: work, LEDGER_DB: join(work, "l.db") } }));
  ledger_id = (await call<{ ledger_id: string }>("create_ledger", { project_key: "p", repo_path: join(work, "repo"), name: "n" })).ledger_id;
});
afterEach(async () => { await client.close(); rmSync(work, { recursive: true, force: true }); });

it("returns the same text of several bugs in one call, from both compact readers", async () => {
  const [first, second] = [await report("one"), await report("two")];
  const expected = [["one", first], ["two", second]].map(([title, bug_id]) => ({ kind: "record", ledger_id, bug_id, revision: 1, title, failure: `failure of ${title}`, note_count: 0 }));
  const known = await compact([second, first], { fields: ["title", "failure"] });
  expect(known.outcomes).toEqual([{ ...expected[1], input_index: 0 }, { ...expected[0], input_index: 1 }]);
  expect(await call("search_bugs", { ledger_ids: [ledger_id], fields: ["failure", "title"] })).toMatchObject({ view: "compact", total: 2, bugs: expected });
});

it("returns every report text exactly as read_bug_field does", async () => {
  // Accents, an astral character and quotes: a wrong value or hash rule shows here.
  const text = 'a "quoted" \u00e9 \u{1F600} line\nnext';
  const bug = await report("all", { code_path: text, invariant: text, failure: text, evidence: text, smallest_safe_fix: text,
    false_positive_risk: text, possible_duplicate_note: text, reproduction: { steps: [text], observed: text, expected: "e" } });
  await call("verify_bug", { ledger_id, bug_id: bug, expected_revision: 1, actor_id: "v", verdict: "confirmed", rationale: text, counter_evidence: text });
  const [whole] = (await compact([bug], { fields: [...SEARCH_PROSE_FIELDS], max_chars_per_field: 40000 })).outcomes;
  const [cut] = (await compact([bug], { fields: [...SEARCH_PROSE_FIELDS], max_chars_per_field: 2 })).outcomes;
  expect(whole.cut_fields).toBeUndefined();
  for (const name of SEARCH_PROSE_FIELDS) {
    const stored = await field(bug, name);
    if (name === "resolution_reason") {
      expect(whole[name]).toBeNull(); expect(cut[name]).toBeNull(); expect(stored.value).toBe("null");
      continue;
    }
    expect(whole[name], name).toBe(stored.value);
    expect(cut.cut_fields!.find(entry => entry.field === name), name).toEqual({ field: name, length: stored.length, next_offset: 2, hash: stored.hash });
  }
  expect(cut.cut_fields).toHaveLength(SEARCH_PROSE_FIELDS.length - 1);
});

it("cuts long text, says so, and read_bug_fields continues it", async () => {
  // The cut would fall inside the emoji, which must stay whole.
  const long = `${"x".repeat(999)}\u{1F600}${"y".repeat(500)}`;
  const bug = await report("long", { failure: long, evidence: "z".repeat(1000) });
  const [row] = (await compact([bug], { fields: ["failure", "evidence"] })).outcomes;
  expect(row.failure).toBe("x".repeat(999)); expect(row.evidence).toBe("z".repeat(1000));
  expect(row.cut_fields).toEqual([{ field: "failure", length: long.length, next_offset: 999, hash: (await field(bug, "failure")).hash }]);
  const [{ next_offset, hash }] = row.cut_fields!;
  const rest = await call<{ outcomes: Chunk[] }>("read_bug_fields", { ledger_id, bug_id: bug, selections: [{ field_path: ["failure"], offset: next_offset, expected_hash: hash }] });
  expect(`${row.failure}${rest.outcomes[0].value}`).toBe(long); expect(rest.outcomes[0].next_offset).toBeNull();
});

it("counts the notes that can correct a selected text, and only then", async () => {
  const [first, second] = [await report("one"), await report("two")];
  for (const text of ["that fix is wrong", "use the lock"]) await call("append_bug_note", { ledger_id, bug_id: first, actor_id: "b", text });
  expect((await compact([first, second], { fields: ["smallest_safe_fix"] })).outcomes.map(row => row.note_count)).toEqual([2, 0]);
  for (const extra of [{}, { fields: ["title"] }, { fields: [] }]) {
    const [row] = (await compact([first], extra)).outcomes;
    for (const name of ["note_count", "cut_fields", ...SEARCH_PROSE_FIELDS]) expect(row).not.toHaveProperty(name);
  }
});

it("turns a record that cannot fit into a stub, and a smaller cut on the same cursor continues", async () => {
  const ids = [await report("small"), await report("big", { failure: "f".repeat(20000) }), await report("big too", { failure: "g".repeat(20000) })];
  const args = { fields: ["failure"], max_bytes: 2000 };
  const first = await compact(ids, { ...args, max_chars_per_field: 20000 });
  expect(first.outcomes.map(row => row.kind)).toEqual(["record", "truncated", "truncated"]);
  const page = await compact(ids, { ...args, max_chars_per_field: 1000 });
  expect(page.outcomes.map(row => row.kind)).toEqual(["record", "record"]); expect(page.next_cursor).not.toBeNull();
  const rest = await compact(ids, { ...args, max_chars_per_field: 50, cursor: page.next_cursor });
  expect(rest.outcomes).toEqual([expect.objectContaining({ kind: "record", bug_id: ids[2], failure: "g".repeat(50), input_index: 2 })]);
  expect(rest.next_cursor).toBeNull();
});

it("refuses a cut length that nothing would use, instead of ignoring it", async () => {
  const bug = await report("one");
  for (const extra of [{}, { fields: ["title"] }]) {
    expect(await refusal("get_compact_bugs", { references: refs(bug), max_chars_per_field: 100, ...extra })).toContain("max_chars_per_field only cuts report text");
    expect(await refusal("search_bugs", { ledger_ids: [ledger_id], max_chars_per_field: 100, ...extra })).toContain("max_chars_per_field only cuts report text");
  }
  expect(await refusal("search_bugs", { ledger_ids: [ledger_id], view: "summary", max_chars_per_field: 100 })).toContain("max_chars_per_field requires view=compact");
  for (const max_chars_per_field of [1, 40001]) await refusal("get_compact_bugs", { references: refs(bug), fields: ["failure"], max_chars_per_field });
});
