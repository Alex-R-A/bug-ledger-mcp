import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger } from "../src/ops.js";

type Ref = { ledger_id: string; bug_id: string };
type History = { field: string; old_value: string | null; new_value: string | null; legacy_reference?: true; [key: string]: unknown };
type Bug = Ref & { revision: number; duplicate_of: Ref | null; history?: History[] };
type Marked = { bug_id: string; revision: number; canonical_bug_ref: Ref };
let work: string, project: string, database: string, db: Db, client: Client | undefined;
let source: Ref, target: Ref;
const actor = "sdk-duplicate-reviewer";

function ledger(name: string, bug_prefix?: string): string {
  return createLedger(db, { project_key: "sdk-global-duplicates", repo_path: project, name, ...(bug_prefix ? { bug_prefix } : {}) }).ledger_id;
}
function finding(ledger_id: string): Ref {
  const { bug_id } = addBug(db, { ledger_id, title: "Synthetic arithmetic defect", location: { path: "app.ts", start_line: 1 },
    actor_id: "finder", code_path: "return input + 1", invariant: "return input", failure: "increments input", evidence: "adds one",
    reproduction: { steps: ["evaluate input 1"], observed: "2", expected: "1" }, smallest_safe_fix: "remove increment",
    severity: "high", confidence: "high", categories: ["logic_bug"], verdict: "confirmed", verdict_rationale: "read expression", counter_evidence: "no alternate branch" });
  return { ledger_id, bug_id };
}
function uid(reference: Ref): string {
  return (db.prepare("SELECT uid FROM bugs WHERE ledger_id=? AND (public_id=? OR (public_id IS NULL AND seq=?))")
    .get(reference.ledger_id, reference.bug_id, Number(reference.bug_id.split("-").at(-1))) as { uid: string }).uid;
}
beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-sdk-global-duplicates-"))); project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "return input + 1;\n"); database = join(work, "ledger.db"); db = openDb(database);
  source = finding(ledger("source")); target = finding(ledger("target"));
  client = new Client({ name: "global-duplicates-contract", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
  transport.stderr?.on("data", () => {}); await client.connect(transport);
  await client.listTools();
});
afterEach(async () => { try { await client?.close(); } finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); } });

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client!.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true); expect(result.structuredContent).toBeDefined();
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]); return result.structuredContent as T;
}
async function error(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await client!.callTool({ name, arguments: args }); expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined();
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Expected text error.");
  try { return JSON.parse(result.content[0].text) as Record<string, unknown>; } catch { return { text: result.content[0].text }; }
}
function mark(from: Ref, to: Ref, expected_revision = 1, expected_target_revision = 1) {
  return call<Marked>("mark_duplicate", { ...from, canonical_bug_ref: to, expected_revision, expected_target_revision, actor_id: actor });
}
async function get(reference: Ref, include_history = false): Promise<Bug> {
  return (await call<{ bugs: Bug[] }>("get_bugs", { ledger_id: reference.ledger_id, bug_ids: [reference.bug_id], check_files: false, include_history })).bugs[0];
}

describe("qualified duplicate assertions through the real SDK", () => {
  it("advertises qualified references and both endpoint preconditions without legacy aliases", async () => {
    const listing = await client!.listTools(), markSchema = listing.tools.find(tool => tool.name === "mark_duplicate")!;
    expect(markSchema.inputSchema.required).toEqual(expect.arrayContaining(["canonical_bug_ref", "expected_revision", "expected_target_revision"]));
    expect(markSchema.inputSchema.properties).not.toHaveProperty("canonical_bug_id");
    expect(markSchema.inputSchema.properties?.canonical_bug_ref).toMatchObject({ type: "object", additionalProperties: false, required: ["ledger_id", "bug_id"] });
    const summary = listing.tools.find(tool => tool.name === "list_bugs")!.outputSchema!;
    expect(JSON.stringify(summary)).toContain("canonical_bug_ref"); expect(JSON.stringify(summary)).not.toContain("canonical_bug_id");
    const full = listing.tools.find(tool => tool.name === "get_bugs")!.outputSchema!;
    expect(JSON.stringify(full)).toContain("legacy_reference");
    const pairs = listing.tools.find(tool => tool.name === "find_cross_ledger_duplicates")!.outputSchema!.properties?.pairs;
    expect(pairs).toMatchObject({ description: expect.stringContaining("canonical_bug_ref") });
    expect(JSON.stringify(pairs)).toContain("including across ledgers");
    expect(JSON.stringify(pairs)).not.toContain("same-ledger canonical target");
    const moveDescription = listing.tools.find(tool => tool.name === "move_bug")!.description;
    expect(moveDescription).toContain("Duplicate relationships follow moved sources and targets");
    expect(moveDescription).not.toContain("reconcile duplicate-chain participants first");
    await error("mark_duplicate", { ...source, canonical_bug_id: target.bug_id, expected_revision: 1, actor_id: actor });
    for (const canonical_bug_ref of [target.bug_id, { ledger_id: target.ledger_id }, { ...target, bug_id: "not a bug" }]) {
      await error("mark_duplicate", { ...source, canonical_bug_ref, expected_revision: 1, expected_target_revision: 1, actor_id: actor });
    }
    expect((await get(source)).duplicate_of).toBeNull();
  });
  it("pages past 500 tied pairs in both modes, even while marking duplicates", async () => {
    const method = "find_cross_ledger_duplicates", ledger_ids = [source.ledger_id, target.ledger_id];
    const expected = [source.bug_id];
    for (let i = 0; i < 500; i++) expected.push(finding(source.ledger_id).bug_id);
    type Page = { total: number; truncated: boolean; next_cursor?: string; pairs: { left: Ref; right: Ref }[] };
    const reads = [];
    for (const mode of ["title", "location"]) {
      const args = { mode, ledger_ids, limit: 500, include_resolved: false };
      const first = await call<Page>(method, args);
      expect(first).toMatchObject({ total: 501, returned: 500, truncated: true, next_cursor: expect.any(String) });
      reads.push({ first, args: { ...args, cursor: first.next_cursor } });
    }
    await mark(source, target);
    for (const { first, args } of reads) {
      const tail = await call<Page>(method, { ...args, limit: 2, ledger_ids: [...ledger_ids].reverse() });
      expect(tail).toMatchObject({ total: 501, returned: 1, truncated: false });
      expect(tail).not.toHaveProperty("next_cursor");
      expect([...first.pairs, ...tail.pairs].map(({ left, right }) => (left.ledger_id === source.ledger_id ? left : right).bug_id)).toEqual(expected);
      expect(await error(method, { ...args, include_resolved: true })).toMatchObject({ code: "CURSOR_MISMATCH" });
      expect(await error(method, { ...args, cursor: "invalid" })).toMatchObject({ code: "INVALID_CURSOR" });
    }
    finding(source.ledger_id);
    for (const { args } of reads) expect(await error(method, args)).toMatchObject({ code: "CURSOR_STALE" });
  });
  it("keeps title scores and tie order across page sizes", async () => {
    const method = "find_cross_ledger_duplicates";
    for (const word of ["extra", "other", ""]) {
      const ref = finding(source.ledger_id);
      if (word) db.prepare("UPDATE bugs SET title=title||? WHERE uid=?").run(" " + word, uid(ref));
    }
    type Page = { pairs: { similarity: number }[]; next_cursor?: string };
    const read = (limit: number, cursor?: string) => call<Page>(method, { mode: "title", limit, cursor });
    const all = await read(10), first = await read(1), second = await read(2, first.next_cursor), tail = await read(3, second.next_cursor);
    expect(all.pairs.map(pair => pair.similarity)).toEqual([1, 1, 0.75, 0.75]);
    expect([...first.pairs, ...second.pairs, ...tail.pairs]).toEqual(all.pairs);
  });
  it("returns both revision guards and identifies reconciled cross-ledger candidates in either mode", async () => {
    const local = finding(source.ledger_id);
    await call("correct_bug", { ...source, expected_revision: 1, actor_id: actor, override_reason: "update evidence", changes: { evidence: "confirmed" } });
    const localBugs = [{ bug_id: source.bug_id, revision: 2 }, { bug_id: local.bug_id, revision: 1 }];
    expect(await call("find_overlapping_bugs", { ledger_id: source.ledger_id })).toMatchObject({ clusters: [{ bugs: localBugs }] });
    expect(await call("find_similar_titles", { ledger_id: source.ledger_id })).toMatchObject({ pairs: [{ bugs: localBugs }] });
    type Side = Ref & { revision: number; canonical_bug_ref?: Ref };
    const candidates = async (mode: string) => {
      const { pairs } = await call<{ pairs: { left: Side; right: Side }[] }>("find_cross_ledger_duplicates", {
        ledger_ids: [source.ledger_id, target.ledger_id], mode, include_resolved: false,
      });
      expect(pairs).toHaveLength(2);
      return pairs.flatMap(pair => [pair.left, pair.right]);
    };
    const before = await candidates("title");
    expect(before.every(side => !side.canonical_bug_ref)).toBe(true);
    const from = before.find(side => side.ledger_id === source.ledger_id && side.bug_id === source.bug_id)!;
    const to = before.find(side => side.ledger_id === target.ledger_id)!;
    expect(await mark(source, target, from.revision, to.revision)).toMatchObject({ revision: 3 });
    for (const mode of ["location", "title"]) {
      const results = await candidates(mode);
      expect(results).toContainEqual(expect.objectContaining({ ...source, revision: 3, canonical_bug_ref: target }));
      expect(results.filter(side => side.canonical_bug_ref)).toHaveLength(1);
    }
  });
  it("disambiguates colliding B-001 records and excludes an external-root alias from selected work", async () => {
    expect(source.bug_id).toBe("B-001"); expect(target.bug_id).toBe("B-001");
    expect(await mark(source, target)).toEqual({ bug_id: "B-001", revision: 2, canonical_bug_ref: target });
    expect(await get(source)).toMatchObject({ revision: 2, duplicate_of: target }); expect(await get(target)).toMatchObject({ revision: 1, duplicate_of: null });
    const listed = await call<{ bugs: Record<string, unknown>[] }>("list_bugs", { ledger_id: source.ledger_id, actionable_only: false });
    expect(listed.bugs[0]).toMatchObject({ bug_id: source.bug_id, canonical_bug_ref: target }); expect(listed.bugs[0]).not.toHaveProperty("canonical_bug_id");
    expect(await call("list_bugs", { ledger_id: source.ledger_id })).toMatchObject({ total: 0, bugs: [] });
    expect(await call("ledger_summary", { ledger_id: source.ledger_id })).toMatchObject({ buckets: { actionable_open: 0, duplicate: 1 } });
    expect(await call("summarize_ledgers", { ledger_ids: [source.ledger_id] })).toMatchObject({ counts: { total: 1, actionable_open: 0 } });
    expect(await call("remaining_work", { ledger_id: source.ledger_id })).toMatchObject({ total: 0 });
    expect(await call("project_summary", { project_key: "sdk-global-duplicates" })).toMatchObject({ actionable_bugs: 1 });
    const batch = await call<{ bugs: Bug[] }>("get_bugs_across_ledgers", { references: [source, target], check_files: false });
    expect(batch.bugs.map(bug => bug.duplicate_of)).toEqual([target, null]);
  });
  it("checks current source and selected target revisions even for equivalent repeats", async () => {
    await call("correct_bug", { ...target, expected_revision: 1, actor_id: "admin", override_reason: "new title", changes: { title: "Updated target" } });
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: target, expected_revision: 1, expected_target_revision: 1, actor_id: actor }))
      .toMatchObject({ code: "REVISION_CONFLICT", field: "expected_target_revision", current_revision: 2, bug_ref: target });
    expect(await get(source)).toMatchObject({ revision: 1, duplicate_of: null });
    expect(await mark(source, target, 1, 2)).toMatchObject({ revision: 2 }); const before = (await get(source, true)).history;
    expect(await mark(source, target, 2, 2)).toMatchObject({ revision: 2 }); expect((await get(source, true)).history).toEqual(before);
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: target, expected_revision: 1, expected_target_revision: 2, actor_id: actor }))
      .toMatchObject({ code: "REVISION_CONFLICT", field: "expected_revision" });
    await call("correct_bug", { ...target, expected_revision: 2, actor_id: "admin", override_reason: "new evidence", changes: { evidence: "Revised evidence" } });
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: target, expected_revision: 2, expected_target_revision: 2, actor_id: actor }))
      .toMatchObject({ code: "REVISION_CONFLICT", field: "expected_target_revision", current_revision: 3 });
  });
  it("preserves the direct selected edge when another assertion has the same terminal root", async () => {
    const alias = finding(ledger("alias")), next = finding(ledger("next")); await mark(alias, target); await mark(source, alias, 1, 2);
    const sourceUid = uid(source), aliasUid = uid(alias), history = (await get(source, true)).history;
    expect(await mark(source, target, 2, 1)).toMatchObject({ revision: 2, canonical_bug_ref: target });
    expect(db.prepare("SELECT duplicate_of_uid FROM bugs WHERE uid=?").get(sourceUid)).toEqual({ duplicate_of_uid: aliasUid });
    expect((await get(source, true)).history).toEqual(history);
    await mark(target, next); expect(await get(source)).toMatchObject({ revision: 2, duplicate_of: next });
    await call("correct_bug", { ...target, expected_revision: 2, actor_id: "admin", override_reason: "clear root assertion", changes: { duplicate_of: null } });
    expect((await get(source)).duplicate_of).toEqual(target);
  });
  it("follows moved duplicate sources and targets while rejecting stale qualified addresses", async () => {
    await mark(source, target); const incoming = finding(ledger("incoming")); await mark(incoming, source, 1, 2);
    const destination = ledger("target destination");
    const moved = await call<Ref & { revision: number }>("move_bug", { ...target, target_ledger_id: destination, expected_revision: 1, actor_id: "mover" });
    const currentTarget = { ledger_id: moved.ledger_id, bug_id: moved.bug_id };
    expect((await get(source)).duplicate_of).toEqual(currentTarget); expect((await get(incoming)).duplicate_of).toEqual(currentTarget);
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: target, expected_revision: 2, expected_target_revision: 2, actor_id: actor }))
      .toMatchObject({ code: "BUG_MOVED", field: "canonical_bug_ref", bug_ref: target, current_ledger_id: destination, current_bug_id: currentTarget.bug_id });
    const movedSource = await call<Ref & { revision: number }>("move_bug", { ...source, target_ledger_id: target.ledger_id, expected_revision: 2, actor_id: "mover" });
    const currentSource = { ledger_id: movedSource.ledger_id, bug_id: movedSource.bug_id };
    expect(movedSource.revision).toBe(3); expect(currentSource.bug_id).toBe("B-002");
    expect((await get(currentSource)).duplicate_of).toEqual(currentTarget); expect((await get(incoming)).duplicate_of).toEqual(currentTarget);
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: currentTarget, expected_revision: 3, expected_target_revision: 2, actor_id: actor }))
      .toMatchObject({ code: "BUG_MOVED", field: "bug_id", current_ledger_id: currentSource.ledger_id, current_bug_id: currentSource.bug_id });
    expect(await mark(currentSource, currentTarget, 3, 2)).toMatchObject({ revision: 3, canonical_bug_ref: currentTarget });
  });
  it("requires target revisions only for non-null administrative targets and supports clearing", async () => {
    const next = finding(ledger("replacement")); await mark(source, target);
    for (const args of [
      { ...source, expected_revision: 2, changes: { duplicate_of: next } },
      { ...source, expected_revision: 2, expected_target_revision: 1, changes: { duplicate_of: null } },
      { ...source, expected_revision: 2, expected_target_revision: 1, changes: { title: "No target change" } },
    ]) expect(JSON.stringify(await error("correct_bug", { ...args, actor_id: "admin", override_reason: "schema validation" }))).toContain("expected_target_revision");
    await call("correct_bug", { ...source, expected_revision: 2, expected_target_revision: 1, actor_id: "admin", override_reason: "different root", changes: { duplicate_of: next } });
    expect(await get(source)).toMatchObject({ revision: 3, duplicate_of: next });
    await call("correct_bug", { ...source, expected_revision: 3, actor_id: "admin", override_reason: "not equivalent", changes: { duplicate_of: null } });
    expect(await get(source)).toMatchObject({ revision: 4, duplicate_of: null });
  });
  it("allows a closed target, rejects ordinary writes to a closed source, and returns qualified lifecycle errors", async () => {
    await call("resolve_bug", { ...target, expected_revision: 1, actor_id: "resolver", resolution: "already_fixed" });
    await call("close_ledger", { ledger_id: target.ledger_id }); expect(await mark(source, target, 1, 2)).toMatchObject({ revision: 2 });
    expect(await error("resolve_bug", { ...source, expected_revision: 2, actor_id: "resolver", resolution: "fixed" }))
      .toMatchObject({ code: "FORCE_REQUIRED", canonical_bug_ref: target });
    await call("close_ledger", { ledger_id: source.ledger_id });
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: target, expected_revision: 2, expected_target_revision: 2, actor_id: actor }))
      .toMatchObject({ code: "LEDGER_CLOSED" });
    await call("correct_bug", { ...source, expected_revision: 2, actor_id: "admin", override_reason: "clear stale classification", changes: { duplicate_of: null } });
    expect(await get(source)).toMatchObject({ revision: 3, duplicate_of: null });
  });
  it("rejects incomplete prefixed targets and forced cycles without changing either endpoint", async () => {
    const prefixed = finding(ledger("prefixed", "SDK-CROSS"));
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: { ...prefixed, bug_id: "B-001" }, expected_revision: 1, expected_target_revision: 1, actor_id: actor }))
      .toMatchObject({ code: "INVALID_BUG_ID", field: "canonical_bug_ref" });
    expect(await error("mark_duplicate", { ...source, canonical_bug_ref: { ledger_id: target.ledger_id, bug_id: prefixed.bug_id }, expected_revision: 1, expected_target_revision: 1, actor_id: actor }))
      .toMatchObject({ code: "BUG_WRONG_LEDGER", field: "canonical_bug_ref", current_ledger_id: prefixed.ledger_id });
    await mark(source, target);
    expect(await error("correct_bug", { ...target, expected_revision: 1, expected_target_revision: 2, actor_id: "admin", override_reason: "cannot force a cycle", changes: { duplicate_of: source } }))
      .toMatchObject({ code: "DUPLICATE_CYCLE", field: "changes.duplicate_of" });
    expect(await get(source)).toMatchObject({ revision: 2, duplicate_of: target }); expect(await get(target)).toMatchObject({ revision: 1, duplicate_of: null });
  });
  it("keeps raw numeric history and immutable UID/event-address JSON after both endpoints move", async () => {
    db.prepare("INSERT INTO edit_log(ledger_id,bug_seq,at,actor,field,old_value,new_value,forced,reason) VALUES(?,?,?,'old','duplicate_of','7','9',0,NULL)")
      .run(source.ledger_id, 1, "2000-01-01T00:00:00Z");
    const targetUid = uid(target); await mark(source, target); const before = (await get(source, true)).history!;
    expect(before).toContainEqual(expect.objectContaining({ field: "duplicate_of", old_value: "7", new_value: "9", legacy_reference: true }));
    const assertion = before.find(entry => entry.field === "duplicate_of_uid")!;
    expect(assertion.old_value).toBeNull(); expect(JSON.parse(assertion.new_value!)).toEqual({ uid: targetUid, bug_ref: target }); expect(assertion).not.toHaveProperty("legacy_reference");
    const targetDestination = ledger("history target destination"); finding(targetDestination);
    const movedTarget = await call<Ref>("move_bug", { ...target, target_ledger_id: targetDestination, expected_revision: 1, actor_id: "mover" });
    const sourceDestination = ledger("history source destination"); finding(sourceDestination);
    const movedSource = await call<Ref>("move_bug", { ...source, target_ledger_id: sourceDestination, expected_revision: 2, actor_id: "mover" });
    const currentSource = { ledger_id: movedSource.ledger_id, bug_id: movedSource.bug_id }, currentTarget = { ledger_id: movedTarget.ledger_id, bug_id: movedTarget.bug_id };
    const after = await get(currentSource, true); expect(after.duplicate_of).toEqual(currentTarget);
    expect(after.history).toContainEqual(expect.objectContaining({ field: "duplicate_of", old_value: "7", new_value: "9", legacy_reference: true }));
    expect(after.history!.find(entry => entry.field === "duplicate_of_uid")).toEqual(assertion);
    await call("correct_bug", { ...currentSource, expected_revision: 3, actor_id: "admin", override_reason: "classification corrected", changes: { duplicate_of: null } });
    const cleared = (await get(currentSource, true)).history!.filter(entry => entry.field === "duplicate_of_uid").find(entry => entry.new_value === null)!;
    expect(JSON.parse(cleared.old_value!)).toEqual({ uid: targetUid, bug_ref: currentTarget });
  });
});
