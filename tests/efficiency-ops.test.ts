import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { moveBug } from "../src/extended-ops.js";
import { addAttachment, addBug, addListItem, addScanTargets, appendBugNote, createLedger, createList,
  findCrossLedgerDuplicates, findDuplicateCandidates, findSimilarBugs, getBugsBatch, getListTree,
  listAttachments, listBugChanges, listBugs, listLists, listScanTargets, moveListItem,
  remainingWork, removeListItem, searchBugs } from "../src/ops.js";

let db: Db, work: string, project: string, ledger: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-efficient-ops-")); project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "first\nsecond\nthird\n"); writeFileSync(join(project, "other.ts"), "other\n");
  db = openDb(join(work, "fixture.db"));
  ledger = createLedger(db, { project_key: "fixture", repo_path: project, name: "audit", bug_prefix: "EFF" }).ledger_id;
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(work, { recursive: true, force: true }); });
function list(name = "tasks") { return createList(db, { ledger_id: ledger, name, actor_id: "fixture" }).list_id; }
function task(id: string) { return addListItem(db, { list_id: id, content: "task", actor_id: "fixture" }).item_id; }
function positions(id: string) { return db.prepare("SELECT id,list_id,position FROM list_items WHERE list_id=? ORDER BY position,id").all(id); }
function bug(owner = ledger, title = "sharedtoken secondtoken thirdtoken") {
  return addBug(db, { ledger_id: owner, title, location: { path: "app.ts", start_line: 1, end_line: 2 },
    code_path: "fixture flow", invariant: "fixture invariant", failure: "fixture failure", evidence: "fixture evidence",
    reproduction: { steps: ["fixture step"], observed: "bad", expected: "good" }, smallest_safe_fix: "fixture fix",
    severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "fixture", model: "fixture-model" }).bug_id;
}
function trace() {
  const calls: { sql: string; args: unknown[] }[] = [], original = db.prepare;
  db.prepare = ((sql: string) => {
    const statement = Reflect.apply(original, db, [sql]) as ReturnType<Db["prepare"]>;
    for (const method of ["get", "all", "iterate", "run"] as const) {
      const invoke = statement[method];
      Object.defineProperty(statement, method, { configurable: true, value: (...args: unknown[]) => {
        calls.push({ sql, args }); return Reflect.apply(invoke, statement, args);
      } });
    }
    return statement;
  }) as Db["prepare"];
  return { calls, restore: () => { db.prepare = original; } };
}
function writes(calls: { sql: string }[]) { return calls.filter(call => call.sql.startsWith("UPDATE list_items SET list_id=")); }
function fingerprint(rows: unknown[][]) {
  const hash = createHash("sha256"); for (const row of rows) hash.update(JSON.stringify(row)).update("\n"); return hash.digest("hex");
}
function cursorHash(cursor: string | null) { expect(cursor).not.toBeNull(); return JSON.parse(Buffer.from(cursor!, "base64url").toString()).fingerprint; }

it("scans keys and hydrates only page metadata across ledgers, continuations and moved prefixed bugs", () => {
  const other = createLedger(db, { project_key: "fixture", repo_path: project, name: "other" }).ledger_id;
  const legacy = bug(other), moved = bug(), staying = bug();
  moveBug(db, { ledger_id: ledger, bug_id: moved, target_ledger_id: other, expected_revision: 1, actor_id: "mover" });
  const expected = db.prepare("SELECT ledger_id,COALESCE(public_id,'B-'||printf('%03d',seq)) AS bug_id FROM bugs ORDER BY ledger_id,seq").all();
  const found: { ledger_id: string; bug_id: string }[] = [];
  let cursor: string | undefined;
  do {
    const tracked = trace();
    const page = searchBugs(db, { ledger_ids: [ledger, other], limit: 2, cursor }); tracked.restore();
    expect(page.total).toBe(3);
    const scan = tracked.calls.find(call => /^SELECT b\.ledger_id, b\.seq(?:, [^\n]+ AS is_after_cursor)?\s+FROM bugs/.test(call.sql));
    expect(scan).toBeDefined(); expect(scan!.sql).not.toMatch(/b\.(title|tags|public_id|reporter_model|assigned_to|work_state|blocking_reason)/);
    const hydration = tracked.calls.filter(call => call.sql.startsWith("SELECT b.ledger_id,b.seq,b.public_id,b.title"));
    expect(hydration).toHaveLength(new Set(page.bugs.map(row => row.ledger_id)).size);
    expect(hydration.reduce((count, call) => count + call.args.length - 1, 0)).toBe(page.returned);
    found.push(...page.bugs.map(row => ({ ledger_id: row.ledger_id, bug_id: row.bug_id })));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  expect(found).toEqual(expected);
  expect(found).toContainEqual({ ledger_id: other, bug_id: moved });
  expect(new Set(found.map(row => row.bug_id))).toEqual(new Set([legacy, moved, staying]));
});

it("rejects a stale search cursor before issuing page-identity queries", () => {
  bug(); bug(); const page = searchBugs(db, { ledger_ids: [ledger], limit: 1 }); bug();
  const tracked = trace();
  try {
    expect(() => searchBugs(db, { ledger_ids: [ledger], limit: 1, cursor: page.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE", field: "cursor" }));
  } finally { tracked.restore(); }
  expect(tracked.calls.filter(call => call.sql.startsWith("SELECT b.ledger_id,b.seq,b.public_id,b.title"))).toHaveLength(0);
});

it("reads note bodies only for candidates with notes that still need a text match", () => {
  const hit = bug(ledger, "title match"), noted = bug();
  for (let i = 0; i < 12; i++) bug();
  for (const bug_id of [hit, noted]) appendBugNote(db, { ledger_id: ledger, bug_id, actor_id: "writer", text: "note match" });
  const tracked = trace();
  const page = searchBugs(db, { query: "match" });
  tracked.restore();
  expect(page.bugs.map(row => row.bug_id)).toEqual([hit, noted]);
  expect(tracked.calls.filter(call => call.sql.startsWith("SELECT note_id,text FROM bug_notes")).map(call => call.args))
    .toEqual([[ledger, 2]]);
});

it("does not hydrate identities when a search returns no records", () => {
  bug(); const tracked = trace(); const result = searchBugs(db, { query: "absent-needle" }); tracked.restore();
  expect(result).toMatchObject({ total: 0, returned: 0, bugs: [], next_cursor: null });
  expect(tracked.calls.filter(call => call.sql.startsWith("SELECT b.ledger_id,b.seq,b.public_id,b.title"))).toHaveLength(0);
});

it.each(["list", "details", "omitted", "search", "clusters", "similar", "cross-title", "cross-location"] as const)("reuses selected public IDs for %s", kind => {
  const ids = [bug(), bug()], other = createLedger(db, { project_key: "fixture", repo_path: project, name: "other" }).ledger_id, legacy = bug(other);
  const tracked = trace(); let result: unknown;
  if (kind === "list") result = listBugs(db, { ledger_id: ledger });
  if (kind === "details" || kind === "omitted") result = getBugsBatch(db, { ledger_id: ledger, bug_ids: ids, ...(kind === "omitted" ? { max_chars: 1 } : {}), check_files: false });
  if (kind === "search") result = searchBugs(db, { ledger_ids: [ledger, other] });
  if (kind === "clusters") result = findDuplicateCandidates(db, { ledger_id: ledger });
  if (kind === "similar") result = findSimilarBugs(db, { ledger_id: ledger });
  if (kind === "cross-title" || kind === "cross-location") result = findCrossLedgerDuplicates(db, { ledger_ids: [ledger, other], mode: kind === "cross-title" ? "title" : "location" });
  tracked.restore(); expect(tracked.calls.filter(call => call.sql === "SELECT public_id FROM bugs WHERE ledger_id=? AND seq=?")).toHaveLength(0);
  const text = JSON.stringify(result); expect(text).toContain(ids[0]); if (kind === "search" || kind.startsWith("cross")) expect(text).toContain(legacy);
  if (kind === "omitted") expect(result).toMatchObject({ omitted: [ids[1]] });
});
it("lists attachments without repeated owner lookups or recounting", () => {
  const owner = bug(); for (let i = 0; i < 3; i++) addAttachment(db, { ledger_id: ledger, bug_id: owner, name: `evidence-${i}`, content: "fixture", actor_id: "fixture" });
  const tracked = trace(), page = listAttachments(db, { ledger_id: ledger, bug_id: owner, limit: 2 }); tracked.restore();
  expect(page.total).toBe(3); expect(page.attachments.map(value => value.subject_id)).toEqual([owner, owner]);
  expect(tracked.calls.filter(call => call.sql === "SELECT public_id FROM bugs WHERE ledger_id=? AND seq=?")).toHaveLength(0);
  expect(tracked.calls.some(call => call.sql.startsWith("SELECT COUNT(*) AS n FROM attachments WHERE"))).toBe(false);
  expect(listAttachments(db, { ledger_id: ledger, bug_id: owner, cursor: page.next_cursor! }).returned).toBe(1);
});
it("hydrates each current change-feed UID once", () => {
  bug(); bug(); db.exec("INSERT INTO bug_events (ledger_id,bug_seq,bug_uid,event_type,at,actor_id,old_resolution,new_resolution) SELECT ledger_id,seq,uid,'resolved',created_at,'fixture','open','already_fixed' FROM bugs");
  const tracked = trace(), changes = listBugChanges(db, {}); tracked.restore(); expect(changes.returned).toBe(4);
  expect(tracked.calls.filter(call => call.sql === "SELECT ledger_id,seq,public_id FROM bugs WHERE uid=?")).toHaveLength(2);
  expect(changes.changes.map(value => value.current_bug_id)).toEqual(["B-EFF-001", "B-EFF-002", "B-EFF-001", "B-EFF-002"]);
});
it("reads only the requested cross-ledger pairs from SQLite while counting all matches", () => {
  const other = createLedger(db, { project_key: "fixture", repo_path: project, name: "other" }).ledger_id;
  for (const owner of [ledger, other]) for (let i = 0; i < 3; i++) bug(owner);
  const args = { ledger_ids: [ledger, other] };
  const all = findCrossLedgerDuplicates(db, args);
  const tracked = trace();
  const page = findCrossLedgerDuplicates(db, { ...args, limit: 2 });
  tracked.restore();
  expect(page).toEqual({ total: 9, returned: 2, truncated: true, next_cursor: expect.any(String), pairs: all.pairs.slice(0, 2) });
  const query = tracked.calls.find(call => call.sql.includes("FROM bug_locations"))!;
  expect(db.prepare(query.sql).all(...query.args)).toHaveLength(2);
});
it("skips cross-ledger reads after validating a single distinct ledger", () => {
  bug(); bug();
  for (const mode of ["location", "title"] as const) {
    const tracked = trace();
    const page = findCrossLedgerDuplicates(db, { ledger_ids: [ledger, ledger], mode });
    tracked.restore();
    expect(page).toEqual({ total: 0, returned: 0, truncated: false, pairs: [] });
    expect(tracked.calls.some(call => /\b(bugs|bug_locations)\b/.test(call.sql))).toBe(false);
    expect(() => findCrossLedgerDuplicates(db, { ledger_ids: ["absent"], mode }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND" }));
  }
});
it("skips tokenization for a single populated ledger", () => {
  bug(); bug(); const lower = String.prototype.toLowerCase; let calls = 0;
  vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string) {
    if (String(this).includes("sharedtoken")) calls++; return Reflect.apply(lower, this, []);
  });
  expect(findCrossLedgerDuplicates(db, { mode: "title", min_similarity: 0 })).toEqual({ total: 0, returned: 0, truncated: false, pairs: [] }); expect(calls).toBe(0);
});
it("stops checking disjoint titles once the threshold is unreachable", () => {
  const other = createLedger(db, { project_key: "fixture", repo_path: project, name: "other" }).ledger_id;
  const title = (prefix: string) => Array.from({ length: 40 }, (_, index) => "topic" + prefix + index).join(" ");
  bug(ledger, title("a")); bug(ledger, title("b")); bug(other, title("c"));
  const has = Set.prototype.has;
  let comparisons = 0;
  vi.spyOn(Set.prototype, "has").mockImplementation(function (this: Set<unknown>, value: unknown) {
    if (typeof value === "string" && value.startsWith("topic")) comparisons++;
    return Reflect.apply(has, this, [value]);
  });
  expect(findSimilarBugs(db, { ledger_id: ledger, min_title_similarity: 1 }).total_pairs).toBe(0);
  expect(comparisons).toBe(1);
  comparisons = 0;
  expect(findCrossLedgerDuplicates(db, { mode: "title", min_similarity: 1 }).total).toBe(0);
  expect(comparisons).toBe(2);
});
it("keeps a score at the cutoff even when multiplying the threshold would round up", () => {
  const words = Array.from({ length: 100 }, (_, i) => "word" + i);
  bug(ledger, words.join(" ")); bug(ledger, words.slice(0, 14).join(" "));
  const find = (min_title_similarity: number) => findSimilarBugs(db, { ledger_id: ledger, min_title_similarity });
  expect(find(0.14)).toMatchObject({ total_pairs: 1, pairs: [{ title_similarity: 0.14 }] });
  expect(find(0.14 + Number.EPSILON).total_pairs).toBe(0);
});
it("stops maximum cluster scoring at one without losing members", () => {
  for (let i = 0; i < 12; i++) bug(); const has = Set.prototype.has; let comparisons = 0;
  vi.spyOn(Set.prototype, "has").mockImplementation(function (this: Set<unknown>, value: unknown) {
    if (value === "sharedtoken") comparisons++; return Reflect.apply(has, this, [value]);
  });
  const result = findDuplicateCandidates(db, { ledger_id: ledger });
  expect(result.clusters[0]).toMatchObject({ title_similarity: 1, members_total: 12 }); expect(result.clusters[0].bugs).toHaveLength(12); expect(comparisons).toBe(1);
});
it("scans narrow titles before hydrating a Unicode search page", () => {
  bug(ledger, "ordinary"); bug(ledger, "CAF\u00c9 finding"); const latest = bug(ledger, "caf\u00e9 latest"), tracked = trace();
  const page = listBugs(db, { ledger_id: ledger, title_fragment: "CAF\u00c9", limit: 1 }); tracked.restore();
  expect(page.total).toBe(2); expect(page.bugs.map(value => value.bug_id)).toEqual([latest]);
  expect(tracked.calls.some(call => call.sql.startsWith("SELECT seq,title FROM bugs WHERE"))).toBe(true);
  expect(listBugs(db, { ledger_id: ledger, title_fragment: "CAF\u00c9", limit: 1, cursor: page.next_cursor! }).returned).toBe(1);
});

it("keeps exact work totals and fingerprint bytes without a second count", () => {
  const id = list(); task(id); task(id); const tracked = trace(), page = remainingWork(db, { ledger_id: ledger, limit: 1 }); tracked.restore();
  const rows = db.prepare("SELECT id FROM list_items ORDER BY id").all() as { id: string }[];
  expect(page.total).toBe(2); expect(page.returned).toBe(1); expect(cursorHash(page.next_cursor)).toBe(fingerprint(rows.map(row => [ledger, "task", row.id])));
  expect(tracked.calls.some(call => /SELECT COUNT\(\*\) AS c FROM work WHERE/.test(call.sql))).toBe(false);
});
it("keeps file coverage separate from filtered membership counts", () => {
  writeFileSync(join(project, "finished.ts"), "finished\n");
  addScanTargets(db, { ledger_id: ledger, paths: ["app.ts", "other.ts", "finished.ts"], actor_id: "fixture" });
  db.prepare("UPDATE scan_targets SET done_at='2026-01-01T00:00:00.000Z',done_by='fixture' WHERE path='finished.ts'").run();
  const tracked = trace(), page = listScanTargets(db, { ledger_id: ledger, limit: 1 }); tracked.restore();
  const keys = db.prepare("SELECT path,done_at,done_by,assigned_to FROM scan_targets WHERE ledger_id=? AND done_at IS NULL ORDER BY path").raw().all(ledger) as unknown[][];
  expect(page.total).toBe(2); expect(page.counts).toEqual({ total: 3, done: 1, remaining: 2 }); expect(cursorHash(page.next_cursor)).toBe(fingerprint(keys));
  expect(tracked.calls.some(call => call.sql.startsWith("SELECT COUNT(*) AS c FROM scan_targets WHERE"))).toBe(false);
  const follow = trace(), next = listScanTargets(db, { ledger_id: ledger, cursor: page.next_cursor! }); follow.restore();
  expect(next.files.map(file => file.path)).toEqual(["other.ts"]);
  expect(next.counts).toEqual(page.counts);
  const reads = follow.calls.filter(call => call.sql.includes("FROM scan_targets"));
  expect(reads).toHaveLength(1);
  expect(reads[0].sql).toContain("LIMIT");
});
it("keeps list fingerprint bytes and totals without recounting", () => {
  list(); list("second"); const tracked = trace(), page = listLists(db, { ledger_id: ledger, limit: 1 }); tracked.restore();
  const keys = db.prepare("SELECT created_at,id FROM lists WHERE ledger_id=? ORDER BY created_at,id").raw().all(ledger) as unknown[][];
  expect(page.total).toBe(2); expect(cursorHash(page.next_cursor)).toBe(fingerprint(keys));
  expect(tracked.calls.some(call => call.sql.startsWith("SELECT COUNT(*) AS c FROM lists WHERE ledger_id=?"))).toBe(false);
});
it("counts each scoped subtree once while retaining exact tree counts", () => {
  const root = list(); task(root);
  const child = addListItem(db, { list_id: root, kind: "list", content: "child", actor_id: "fixture" }).child_list_id!; task(child);
  const grandchild = addListItem(db, { list_id: child, kind: "list", content: "grandchild", actor_id: "fixture" }).child_list_id!; task(grandchild);
  const tracked = trace(), tree = getListTree(db, { ledger_id: ledger, root_list_id: root }); tracked.restore();
  const queries = tracked.calls.filter(call => call.sql.startsWith("WITH RECURSIVE subtree(id,path,cycle,wrong_ledger) AS"));
  expect(queries).toHaveLength(3); expect(new Set(queries.map(call => call.args[0])).size).toBe(3);
  expect(tree.entries.filter(entry => entry.entry_kind === "list").map(entry => entry.list.counts))
    .toEqual([3, 2, 1].map(total => ({ total, done: 0, remaining: total })));
});

it("moves a wide subtree without variadic depth arguments and retains cycle and depth guards", () => {
  const source = list(), target = list("target"), branch = addListItem(db, { list_id: source, kind: "list", content: "branch", actor_id: "fixture" });
  const children = Array.from({ length: 64 }, (_, index) => addListItem(db, { list_id: branch.child_list_id!, kind: "list", content: `child-${index}`, actor_id: "fixture" }).child_list_id!);
  const maximum = Math.max;
  // A small simulated argument ceiling catches the same call-arity failure as
  // a real 140,000-wide tree without making the ordinary suite build that tree.
  vi.spyOn(Math, "max").mockImplementation((...values: number[]) => {
    if (values.length > 32) throw new RangeError("synthetic argument ceiling");
    return maximum(...values);
  });
  const revision = (id: string) => (db.prepare("SELECT revision FROM lists WHERE id=?").get(id) as { revision: number }).revision;
  const request = (source_list_id: string, target_list_id: string) => ({ item_id: branch.item_id, source_list_id, target_list_id,
    expected_source_revision: revision(source_list_id), expected_target_revision: revision(target_list_id), actor_id: "fixture" });
  expect(moveListItem(db, request(source, target))).toEqual({ moved: true, list_id: target });
  expect(db.prepare("SELECT list_id FROM list_items WHERE id=?").get(branch.item_id)).toEqual({ list_id: target });
  expect(db.prepare("SELECT COUNT(*) AS n FROM list_items WHERE list_id=? AND kind='list'").get(branch.child_list_id)).toEqual({ n: 64 });
  expect(() => moveListItem(db, request(target, children[63]))).toThrowError(expect.objectContaining({ code: "LIST_CYCLE" }));
  let deep = list("deep");
  for (let depth = 1; depth < 31; depth++) deep = addListItem(db, { list_id: deep, kind: "list", content: "next", actor_id: "fixture" }).child_list_id!;
  expect(() => moveListItem(db, request(target, deep))).toThrowError(expect.objectContaining({ code: "LIST_DEPTH_EXCEEDED" }));
  expect(db.prepare("SELECT list_id FROM list_items WHERE id=?").get(branch.item_id)).toEqual({ list_id: target });
});

it("appends without rewriting canonical rows and preserves positions, revision and history", () => {
  const id = list(), first = task(id), second = task(id), tracked = trace(), added = task(id); tracked.restore();
  expect(writes(tracked.calls)).toHaveLength(0);
  expect(positions(id)).toEqual([first, second, added].map((value, i) => ({ id: value, list_id: id, position: (i + 1) * 1000 })));
  expect(db.prepare("SELECT revision FROM lists WHERE id=?").get(id)).toEqual({ revision: 4 });
  const events = db.prepare("SELECT new_value_json FROM work_events WHERE subject_id=? AND event_type='created'").all(added) as { new_value_json: string }[];
  expect(events).toHaveLength(1); expect(JSON.parse(events[0].new_value_json)).toMatchObject({ content: "task", position: 3000 });
});
it("normalizes irregular legacy positions during append", () => {
  const id = list(), first = task(id), second = task(id);
  db.prepare("UPDATE list_items SET position=-7 WHERE id=?").run(first); db.prepare("UPDATE list_items SET position=42 WHERE id=?").run(second);
  const tracked = trace(), added = task(id); tracked.restore(); expect(writes(tracked.calls)).toHaveLength(2);
  expect(positions(id)).toEqual([first, second, added].map((value, i) => ({ id: value, list_id: id, position: (i + 1) * 1000 })));
});
it("changes owner when a move keeps the same numeric position", () => {
  const source = list(), target = list("target"), moved = task(source), tracked = trace();
  expect(moveListItem(db, { item_id: moved, source_list_id: source, target_list_id: target, expected_source_revision: 2, expected_target_revision: 1, actor_id: "fixture" }).moved).toBe(true);
  tracked.restore(); expect(writes(tracked.calls)).toHaveLength(1); expect(positions(source)).toEqual([]);
  expect(positions(target)).toEqual([{ id: moved, list_id: target, position: 1000 }]);
});
it("updates only the shifted suffix after removing an item", () => {
  const id = list(), first = task(id), middle = task(id), last = task(id), tracked = trace();
  removeListItem(db, { item_id: middle, actor_id: "fixture" }); tracked.restore(); expect(writes(tracked.calls)).toHaveLength(1);
  expect(positions(id)).toEqual([{ id: first, list_id: id, position: 1000 }, { id: last, list_id: id, position: 2000 }]);
});
it("rolls back shifted positions, insertion and revision when history insertion fails", () => {
  const id = list(), first = task(id); task(id); const before = positions(id);
  db.exec("CREATE TEMP TRIGGER reject_event BEFORE INSERT ON work_events BEGIN SELECT RAISE(ABORT,'injected event failure'); END");
  expect(() => addListItem(db, { list_id: id, content: "head", before_item_id: first, actor_id: "fixture" })).toThrow("injected event failure");
  expect(positions(id)).toEqual(before); expect(db.prepare("SELECT revision FROM lists WHERE id=?").get(id)).toEqual({ revision: 3 });
});
