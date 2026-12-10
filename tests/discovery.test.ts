import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { findSimilarToBug, searchAttachments, type SearchAttachmentsArgs, type SimilarToBugArgs } from "../src/discovery.js";
import { addAttachment, addBug, addListItem, closeLedger, createLedger, createList, editBug, findCrossLedgerDuplicates, findDuplicateCandidates, findSimilarBugs, removeListItem } from "../src/ops.js";
import { duplicateEditArgs } from "./duplicate-test-helpers.js";

let db: Db, work: string, project: string, otherProject: string;
let a: string, b: string, unselected: string, prefixed: string;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-discovery-")));
  project = join(work, "project"); otherProject = join(work, "other");
  for (const directory of [project, otherProject]) {
    mkdirSync(directory); writeFileSync(join(directory, "app.ts"), "first\nsecond\nthird\nfourth\nfifth\n");
  }
  db = openDb(join(work, "fixture.db"));
  a = createLedger(db, { project_key: "discovery", repo_path: project, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "discovery", repo_path: project, name: "B" }).ledger_id;
  unselected = createLedger(db, { project_key: "discovery", repo_path: otherProject, name: "unselected" }).ledger_id;
  prefixed = createLedger(db, { project_key: "discovery", repo_path: project, name: "prefixed", bug_prefix: "SEARCH" }).ledger_id;
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(work, { recursive: true, force: true }); });

function bug(ledger_id: string, title = "shared pager skips records", start_line = 1, end_line = start_line) {
  return addBug(db, { ledger_id, title, location: { path: "app.ts", start_line, end_line },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "synthetic evidence",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" }, smallest_safe_fix: "Change fixture.",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture" });
}
function attachment(ledger_id: string, name: string, owner: { bug_id?: string; item_id?: string } = {}) {
  return addAttachment(db, { ledger_id, name, content: "private attachment body", actor_id: "fixture", ...owner });
}
function similar(args: Partial<SimilarToBugArgs> = {}) {
  return findSimilarToBug(db, { ledger_id: a, bug_id: "B-001", ledger_ids: [a, b], ...args });
}
function search(args: Partial<SearchAttachmentsArgs> = {}) {
  return searchAttachments(db, { ledger_ids: [a, b], query: "proof", ...args });
}

describe("seed-scoped bug similarity", () => {
  it("scores equal short titles without equating distinct short titles across discovery tools", () => {
    const first = bug(a, "DB IO"), same = bug(a, "db io"), different = bug(a, "DB OS"), cross = bug(b, "DB IO");
    expect(similar({ ledger_ids: [b], threshold: 1 })).toMatchObject({ total: 1, matches: [{ bug_id: cross.bug_id, score: 1 }] });
    const local = findSimilarBugs(db, { ledger_id: a, min_title_similarity: 1 });
    expect(local.total_pairs).toBe(1);
    expect(local.pairs[0].bugs.map(row => row.bug_id)).toEqual([first.bug_id, same.bug_id]);
    expect(local.pairs[0].bugs.some(row => row.bug_id === different.bug_id)).toBe(false);
    expect(findDuplicateCandidates(db, { ledger_id: a }).clusters[0].title_similarity).toBe(1);
    expect(findCrossLedgerDuplicates(db, { ledger_ids: [a, b], mode: "title", min_similarity: 1 })).toMatchObject({ total: 2 });
  });

  it("does not read corrupt candidates after a byte-budget cutoff", () => {
    bug(a); for (let index = 0; index < 3; index++) bug(b);
    const full = similar({ ledger_ids: [b], threshold: 1, limit: 3, max_bytes: 12000 });
    let budget = 1000;
    for (let index = 0; index < 3; index++) budget = size({ ...full, max_bytes: budget, returned: 1, truncated: true, matches: [full.matches[0]] });
    const valid = similar({ ledger_ids: [b], threshold: 1, limit: 3, max_bytes: budget });
    expect(valid).toMatchObject({ total: 3, returned: 1, matches: [{ bug_id: "B-001" }] });
    db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=? AND seq=3").run(b);
    expect(similar({ ledger_ids: [b], threshold: 1, limit: 3, max_bytes: budget })).toEqual(valid);
    expect(() => similar({ ledger_ids: [b], threshold: 1, limit: 3, max_bytes: 12000 }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "revision" }));
  });

  it("compares only the qualified seed to selected candidates, including identical local numbers and closed states", () => {
    bug(a); bug(a); bug(b); bug(unselected);
    const duplicate = bug(b);
    editBug(db, { ledger_id: b, bug_id: duplicate.bug_id, actor_id: "fixture", ...duplicateEditArgs(db, b, duplicate.bug_id, "B-001") });
    db.prepare("UPDATE bugs SET verdict='refuted',resolution='already_fixed',revision=7 WHERE ledger_id=? AND seq=1").run(b);
    closeLedger(db, { ledger_id: b });
    const prepare = vi.spyOn(db, "prepare");
    const result = similar();
    expect(result).toMatchObject({ seed: { ledger_id: a, bug_id: "B-001", revision: 1 }, total: 3, returned: 3, truncated: false,
      budget_scope: "result_data", max_bytes: 16384 });
    expect(result.matches.map(row => [row.ledger_id, row.bug_id])).toEqual(
      [[a, "B-002"], [b, "B-001"], [b, "B-002"]].sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1].localeCompare(right[1])));
    expect(result.matches.find(row => row.ledger_id === b && row.bug_id === "B-001"))
      .toMatchObject({ revision: 7, verdict: "refuted", resolution: "already_fixed", score: 1, canonical_ref: { ledger_id: b, bug_id: "B-001" } });
    expect(result.matches.find(row => row.ledger_id === b && row.bug_id === "B-002"))
      .toMatchObject({ duplicate_of: { ledger_id: b, bug_id: "B-001" }, canonical_ref: { ledger_id: b, bug_id: "B-001" } });
    expect(prepare.mock.calls.map(([sql]) => sql).some(sql => /JOIN bugs [az]/.test(sql))).toBe(false);
    expect(similar({ include_resolved: false }).matches.some(row => row.ledger_id === b && row.bug_id === "B-001")).toBe(false);
  });

  it("excludes only the seed address when rows have null UIDs", () => {
    bug(a); bug(a); bug(b);
    db.prepare("UPDATE bug_events SET bug_uid=NULL WHERE ledger_id IN (?,?)").run(a, b);
    db.prepare("UPDATE bugs SET uid=NULL WHERE ledger_id IN (?,?)").run(a, b);
    const result = similar();
    expect(result.total).toBe(2);
    expect(result.matches.map(row => [row.ledger_id, row.bug_id])).toEqual(
      [[a, "B-002"], [b, "B-001"]].sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1].localeCompare(right[1])));
  });

  it("allows a closed seed outside candidate selection and projects prefixed candidates", () => {
    bug(a); bug(prefixed);
    db.prepare("UPDATE bugs SET resolution='already_fixed' WHERE ledger_id=?").run(a);
    closeLedger(db, { ledger_id: a });
    const result = similar({ ledger_ids: [prefixed] });
    expect(result.matches).toMatchObject([{ ledger_id: prefixed, bug_id: "B-SEARCH-001", revision: 1,
      canonical_ref: { ledger_id: prefixed, bug_id: "B-SEARCH-001" } }]);
    expect(result.seed).toEqual({ ledger_id: a, bug_id: "B-001", revision: 1 });
  });

  it("reuses Unicode title Jaccard, ranks raw scores, and returns only the strongest bounded candidates", () => {
    bug(a, "alpha beta gamma delta");
    bug(b, "alpha beta gamma"); bug(b, "alpha beta"); bug(b, "unrelated words elsewhere");
    expect(similar({ ledger_ids: [b], threshold: 0, limit: 1 })).toMatchObject({ total: 3, returned: 1, truncated: true,
      matches: [{ bug_id: "B-001", score: 0.75, why: { kind: "title_token_jaccard", overlap_tokens: ["alpha", "beta", "gamma"] } }] });
    const seed = bug(a, "\u65e5\u672c\u8a9e\u306e\u984c\u540d"); bug(prefixed, "\u65e5\u672c\u8a9e\u306e\u984c\u540d");
    expect(similar({ bug_id: seed.bug_id, ledger_ids: [prefixed], threshold: 1 }).matches).toMatchObject([{ score: 1 }]);
  });

  it("uses inclusive location overlap across primary/additional anchors and excludes unrelated repositories", () => {
    bug(a, "seed", 2, 3); bug(b, "overlaps endpoint", 3, 4); bug(b, "disjoint", 4, 5); bug(unselected, "different repository", 2, 3);
    const sameLedger = bug(a, "same ledger", 1);
    db.prepare(`INSERT INTO bug_locations (ledger_id,bug_seq,idx,path,start_line,end_line,content_hash,excerpt)
      SELECT ledger_id,seq,1,'app.ts',2,2,'','' FROM bugs WHERE ledger_id=? AND seq=2`).run(a);
    const result = similar({ ledger_ids: [unselected, b, a], mode: "location" });
    expect(result.total).toBe(2);
    expect(result.matches.map(row => [row.ledger_id, row.bug_id])).toEqual(
      [[a, sameLedger.bug_id], [b, "B-001"]].sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1].localeCompare(right[1])));
    for (const match of result.matches) expect(match).toMatchObject({ score: 1, why: { kind: "location_overlap", overlap_paths: [join(project, "app.ts")] } });
    expect(similar({ ledger_ids: [b], mode: "location", threshold: 0 }).total).toBe(1);
  });

  it("bounds the entire UTF-8 result and uses complete identity stubs for oversized records", () => {
    bug(a); bug(prefixed, "shared pager skips records " + "\u00e9".repeat(18000));
    const result = similar({ ledger_ids: [prefixed], threshold: 0, max_bytes: 700 });
    expect(size(result)).toBeLessThanOrEqual(700);
    expect(result).toMatchObject({ returned: 1, truncated: true, matches: [{ ledger_id: prefixed, bug_id: "B-SEARCH-001", revision: 1,
      canonical_ref: { ledger_id: prefixed, bug_id: "B-SEARCH-001" }, truncated: true }] });
    expect(result.matches[0]).not.toHaveProperty("title");
    expect(() => similar({ max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    expect(similar({ ledger_ids: [prefixed], threshold: 0, max_bytes: 2000000 }).max_bytes).toBe(1048576);
  });

  it("finds location candidates in one query without reading every candidate title", () => {
    bug(a, "seed", 2, 3);
    for (let index = 0; index < 40; index++) bug(b, `candidate ${index}`, index % 2 ? 4 : 3);
    const prepare = db.prepare.bind(db), locationReads: unknown[][] = [];
    const sqlQueries: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      sqlQueries.push(sql);
      const statement = prepare(sql);
      if (sql.startsWith("SELECT") && sql.includes("FROM bug_locations loc JOIN ledgers l")) {
        const iterate = statement.iterate;
        statement.iterate = ((...params: unknown[]) => {
          locationReads.push(params);
          return Reflect.apply(iterate, statement, params);
        }) as typeof statement.iterate;
      }
      return statement;
    });
    const result = similar({ ledger_ids: [b], mode: "location", limit: 2 });
    expect(result.total).toBe(20);
    expect(result.matches.map(row => row.bug_id)).toEqual(["B-001", "B-003"]);
    expect(locationReads).toHaveLength(2);
    expect(sqlQueries.filter(sql => sql.includes("FROM bugs b")).every(sql => !sql.includes("b.title"))).toBe(true);
  });

  it("skips the candidate scan for a location seed without valid anchors after validating scope", () => {
    bug(a); bug(b);
    db.prepare("UPDATE bug_locations SET start_line=0 WHERE ledger_id=?").run(a);
    const prepare = vi.spyOn(db, "prepare");
    expect(similar({ ledger_ids: [b], mode: "location" })).toMatchObject({ total: 0, returned: 0, matches: [] });
    expect(prepare.mock.calls.some(([sql]) => sql.includes("FROM bugs b"))).toBe(false);
    expect(() => similar({ ledger_ids: ["L-missing"], mode: "location" }))
      .toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND" }));
  });

  it("preserves inclusive overlap across nested, separated and safe-integer boundary seed ranges", () => {
    bug(a);
    const maximum = Number.MAX_SAFE_INTEGER;
    const ranges = [[2, 10], [3, 5], [12, 15], [100, 120], [maximum - 1, maximum]];
    db.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=?").run(...ranges[0], a);
    const insert = db.prepare(`INSERT INTO bug_locations (ledger_id,bug_seq,idx,path,start_line,end_line,content_hash,excerpt)
      VALUES (?,1,?,'app.ts',?,?,'fixture','fixture')`);
    for (let index = 1; index < ranges.length; index++) insert.run(a, index, ...ranges[index]);
    const candidates = [[1, 1], [2, 2], [10, 11], [11, 11], [12, 12], [15, 16], [16, 99], [99, 100],
      [120, 120], [121, 140], [maximum, maximum], [0, 0]];
    const expected: string[] = [];
    for (const [index, [start, end]] of candidates.entries()) {
      const finding = bug(b);
      db.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=?").run(start, end, b, index + 1);
      if (start > 0 && ranges.some(([first, last]) => first <= end && start <= last)) expected.push(finding.bug_id);
    }
    const result = similar({ ledger_ids: [b], mode: "location" });
    expect(result.total).toBe(expected.length);
    expect(result.matches.map(row => row.bug_id)).toEqual(expected);
    for (const row of result.matches) expect(row.why).toEqual({ kind: "location_overlap", overlap_paths: [join(project, "app.ts")] });
  });

  it("validates explicit scope, current seed identity, filters, and limits", () => {
    bug(a); bug(prefixed);
    for (const ledger_ids of [undefined, [], Array(501).fill(a), [" "]]) {
      expect(() => similar({ ledger_ids } as Partial<SimilarToBugArgs>)).toThrowError(expect.objectContaining({ code: "INVALID_LEDGER_SELECTION" }));
    }
    expect(() => similar({ ledger_ids: ["L-missing"] })).toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND", field: "ledger_ids" }));
    expect(() => similar({ bug_id: "B-999" })).toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND" }));
    expect(() => similar({ ledger_id: prefixed, bug_id: "B-001" })).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID" }));
    for (const threshold of [-1, 2, NaN]) expect(() => similar({ threshold })).toThrowError(expect.objectContaining({ field: "threshold" }));
    expect(() => similar({ limit: 101 })).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT" }));
    expect(() => similar({ include_resolved: "false" as unknown as boolean })).toThrowError(expect.objectContaining({ field: "include_resolved" }));
  });

  it.each(["dangling", "cycle", "revision", "public_id"])("rejects retained candidate corruption for the whole call: %s", corruption => {
    bug(a); bug(b); bug(b);
    if (corruption === "dangling") {
      db.pragma("foreign_keys=OFF");
      try { db.prepare("UPDATE bugs SET duplicate_of_uid='missing-uid' WHERE ledger_id=? AND seq=2").run(b); }
      finally { db.pragma("foreign_keys=ON"); }
    }
    if (corruption === "cycle") db.prepare(`UPDATE bugs AS child SET duplicate_of_uid=(
      SELECT target.uid FROM bugs target WHERE target.ledger_id=child.ledger_id AND target.seq=3-child.seq) WHERE ledger_id=?`).run(b);
    if (corruption === "revision") db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=? AND seq=2").run(b);
    if (corruption === "public_id") db.prepare("UPDATE bugs SET public_id='b-corrupt-002' WHERE ledger_id=? AND seq=2").run(b);
    expect(() => similar({ ledger_ids: [b], max_bytes: 700 })).toThrowError(expect.objectContaining(
      corruption === "dangling" || corruption === "cycle" ? { code: "DUPLICATE_GRAPH_INVALID" } : { code: "INVALID_STORED_DATA", field: corruption }));
  });

  it.each(["revision", "duplicate_of", "title"])("validates selected seed metadata: %s", field => {
    bug(a); bug(b);
    if (field === "revision") db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=?").run(a);
    if (field === "duplicate_of") {
      db.pragma("foreign_keys=OFF");
      try { db.prepare("UPDATE bugs SET duplicate_of_uid='missing-uid' WHERE ledger_id=?").run(a); }
      finally { db.pragma("foreign_keys=ON"); }
    }
    if (field === "title") db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run(Buffer.from([255]), a);
    expect(() => similar()).toThrowError(expect.objectContaining(field === "duplicate_of" ? { code: "DUPLICATE_GRAPH_INVALID" } : { code: "INVALID_STORED_DATA", field }));
  });

  it("validates scanned title types without reading unselected metadata fields", () => {
    bug(a); bug(b, "unrelated candidate");
    db.prepare("UPDATE bugs SET blocking_reason=? WHERE ledger_id IN (?,?)").run(Buffer.from([255]), a, b);
    db.prepare("UPDATE bugs SET revision=0 WHERE ledger_id=?").run(b);
    expect(similar({ ledger_ids: [b] }).total).toBe(0);
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run(Buffer.from([255]), b);
    expect(() => similar({ ledger_ids: [b] })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "title" }));
  });

  it("projects terminal duplicate roots and keeps seed and candidates in one snapshot", () => {
    bug(a); bug(b); bug(b); bug(b);
    db.prepare(`UPDATE bugs AS child SET duplicate_of_uid=(
      SELECT target.uid FROM bugs target WHERE target.ledger_id=child.ledger_id AND target.seq=child.seq-1) WHERE ledger_id=? AND seq>1`).run(b);
    const writer = openDb(join(work, "fixture.db")), prepare = db.prepare.bind(db);
    let changed = false;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT seq, public_id, revision,") && sql.includes("FROM bugs WHERE ledger_id=? AND seq=?")) {
        const get = statement.get;
        statement.get = ((...params: unknown[]) => {
          const row = Reflect.apply(get, statement, params);
          if (!changed) { changed = true; writer.prepare("UPDATE bugs SET title='unrelated replacement' WHERE ledger_id=?").run(b); }
          return row;
        }) as typeof statement.get;
      }
      return statement;
    });
    try {
      const result = similar({ ledger_ids: [b] });
      expect(changed).toBe(true); expect(result.total).toBe(3);
      expect(result.matches.find(row => row.bug_id === "B-003")).toMatchObject({ title: "shared pager skips records",
        duplicate_of: { ledger_id: b, bug_id: "B-001" }, canonical_ref: { ledger_id: b, bug_id: "B-001" } });
      expect(writer.prepare("SELECT title FROM bugs WHERE ledger_id=? AND seq=1").get(b)).toEqual({ title: "unrelated replacement" });
    } finally { writer.close(); }
  });
});

describe("metadata-only attachment name discovery", () => {
  it.each([
    ["char_length", 9007199254740992, "char_length"], ["byte_length", 9007199254740992, "byte_length"], ["content_hash", "g".repeat(64), "hash"],
  ] as const)("reports selected malformed %s metadata before SDK serialization", (column, value, field) => {
    const row = attachment(a, "proof malformed");
    db.prepare(`UPDATE attachments SET ${column}=? WHERE id=?`).run(value, row.attachment_id);
    expect(() => search({ ledger_ids: [a] })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field }));
  });

  it("rejects a nonexistent bug owner without inventing a usable reference", () => {
    const row = attachment(a, "proof orphan");
    db.prepare("UPDATE attachments SET subject_kind='bug',subject_id='B-999' WHERE id=?").run(row.attachment_id);
    expect(() => search({ ledger_ids: [a] })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "subject_id" }));
  });

  it("defers malformed later IDs until projection and still prioritizes a stale cursor", () => {
    const healthy = [attachment(a, `proof ${"x".repeat(1000)}`), attachment(a, `proof ${"y".repeat(1000)}`)];
    const malformed = attachment(a, "proof malformed");
    db.prepare("UPDATE attachments SET id=? WHERE id=?").run(Buffer.from([255]), malformed.attachment_id);
    const first = search({ ledger_ids: [a], limit: 100, max_bytes: 2000 });
    expect(first.attachments.map(row => row.attachment_id)).toEqual(healthy.map(row => row.attachment_id).sort().slice(0, 1));
    expect(first.next_cursor).not.toBeNull();
    expect(size(first)).toBeLessThanOrEqual(2000);
    db.prepare("UPDATE attachments SET name='proof changed' WHERE id=?").run(Buffer.from([255]));
    expect(() => search({ ledger_ids: [a], limit: 100, max_bytes: 2000, cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("does not lose a malformed null identity during bounded hydration", () => {
    const row = attachment(a, "proof null identity");
    db.prepare("UPDATE attachments SET id=NULL WHERE id=?").run(row.attachment_id);
    expect(() => search({ ledger_ids: [a] }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "attachment_id" }));
  });

  it("finds every owner kind across selected ledgers and retains removed-item evidence", () => {
    bug(prefixed);
    const list = createList(db, { ledger_id: a, name: "tasks", actor_id: "fixture" });
    const item = addListItem(db, { list_id: list.list_id, content: "temporary item", actor_id: "fixture" });
    const generic = attachment(a, "Proof ledger"), removed = attachment(a, "Proof item", { item_id: item.item_id });
    const owned = attachment(prefixed, "Proof bug", { bug_id: "B-SEARCH-001" }); attachment(unselected, "Proof excluded");
    removeListItem(db, { item_id: item.item_id, actor_id: "fixture" });
    const result = search({ ledger_ids: [prefixed, a] });
    expect(result.total).toBe(3);
    expect(result.attachments.map(row => row.attachment_id)).toEqual([generic.attachment_id, removed.attachment_id, owned.attachment_id].sort());
    expect(result.attachments.find(row => row.attachment_id === owned.attachment_id)).toMatchObject({ ledger_id: prefixed, subject_kind: "bug", subject_id: "B-SEARCH-001" });
    expect(search({ ledger_ids: [a], owner: { ledger_id: a, kind: "item", record_id: item.item_id } }).attachments)
      .toMatchObject([{ attachment_id: removed.attachment_id, subject_id: item.item_id }]);
    expect(search({ ledger_ids: [a], owner: { ledger_id: a, kind: "ledger" } }).attachments).toMatchObject([{ attachment_id: generic.attachment_id }]);
  });

  it("uses literal Unicode case-insensitive substrings and never selects content or joins live items", () => {
    attachment(a, "\u00c9VIDENCE %_ proof"); attachment(a, "ordinary proof");
    const prepare = vi.spyOn(db, "prepare");
    expect(search({ ledger_ids: [a], query: "\u00e9vidence %_" }).total).toBe(1);
    expect(search({ ledger_ids: [a], query: "%_" }).total).toBe(1);
    expect(search({ ledger_ids: [a], query: "private attachment body" }).total).toBe(0);
    const sql = prepare.mock.calls.map(([value]) => value).join("\n");
    expect(sql).not.toMatch(/\ba\.content\b|\bSELECT\s+\*|JOIN (?:list_items|bugs)/i);
    expect(sql).toContain("a.content_hash AS hash");
  });

  it("scans campaign metadata once and hydrates only continuation page IDs", () => {
    const ids = Array.from({ length: 40 }, (_, index) => attachment(a, `proof ${index}`).attachment_id).sort();
    const first = search({ ledger_ids: [a], limit: 2 });
    const prepare = db.prepare.bind(db);
    let campaignPasses = 0, campaignRows = 0, hydratedRows = 0;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes("FROM attachments a")) {
        const campaign = sql.includes("a.ledger_id IN"), iterate = statement.iterate;
        statement.iterate = ((...params: unknown[]) => {
          if (campaign) campaignPasses++;
          const rows = Reflect.apply(iterate, statement, params);
          return (function* () {
            for (const row of rows) {
              if (campaign) campaignRows++; else hydratedRows++;
              yield row;
            }
          })();
        }) as typeof statement.iterate;
      }
      return statement;
    });
    const next = search({ ledger_ids: [a], limit: 2, cursor: first.next_cursor! });
    expect(next.attachments.map(row => row.attachment_id)).toEqual(ids.slice(2, 4));
    expect(next).toMatchObject({ total: 40, returned: 2, truncated: true });
    expect(campaignPasses).toBe(1);
    expect(campaignRows).toBe(40);
    expect(hydratedRows).toBe(2);
  });

  it("validates actual bug ownership while allowing missing item owners to return no matches", () => {
    bug(prefixed); attachment(prefixed, "proof", { bug_id: "B-SEARCH-001" });
    expect(search({ ledger_ids: [prefixed], owner: { ledger_id: prefixed, kind: "bug", record_id: "B-SEARCH-001" } }).total).toBe(1);
    expect(() => search({ ledger_ids: [prefixed], owner: { ledger_id: prefixed, kind: "bug", record_id: "B-001" } })).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID", field: "owner.record_id" }));
    expect(() => search({ owner: { ledger_id: a, kind: "bug", record_id: "B-999" } })).toThrowError(expect.objectContaining({ code: "BUG_NOT_FOUND", field: "owner.record_id" }));
    expect(() => search({ owner: { ledger_id: unselected, kind: "ledger" } })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_OWNER_MISMATCH" }));
    expect(search({ owner: { ledger_id: a, kind: "item", record_id: "I-removed" } }).total).toBe(0);
    expect(() => search({ owner: { ledger_id: a, kind: "item" } })).toThrowError(expect.objectContaining({ code: "INVALID_ATTACHMENT_OWNER" }));
  });

  it("paginates stable IDs with a bounded cursor across reordered equivalent selections", () => {
    const ids = [attachment(a, "proof A").attachment_id, attachment(b, "proof B").attachment_id, attachment(a, "proof C").attachment_id].sort();
    const first = search({ ledger_ids: [b, a, b], limit: 1 });
    expect(first.attachments.map(row => row.attachment_id)).toEqual(ids.slice(0, 1));
    expect(first.next_cursor!.length).toBeLessThanOrEqual(512);
    const second = search({ ledger_ids: [a, b], query: "PROOF", cursor: first.next_cursor!, limit: 1 });
    expect(second.attachments.map(row => row.attachment_id)).toEqual(ids.slice(1, 2));
    const last = search({ cursor: second.next_cursor! });
    expect(last.attachments.map(row => row.attachment_id)).toEqual(ids.slice(2)); expect(last.next_cursor).toBeNull();
    expect(() => search({ ledger_ids: [a], cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  });

  it("rejects same-count membership replacement and metadata edits as stale", () => {
    const ids = [attachment(a, "proof A").attachment_id, attachment(a, "proof B").attachment_id].sort();
    const first = search({ ledger_ids: [a], limit: 1 });
    db.prepare("DELETE FROM attachments WHERE id=?").run(ids[1]); attachment(a, "proof replacement");
    expect(() => search({ ledger_ids: [a], cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const fresh = search({ ledger_ids: [a], limit: 1 });
    db.prepare("UPDATE attachments SET created_by='another actor' WHERE id=?").run(ids[0]);
    expect(() => search({ ledger_ids: [a], cursor: fresh.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("enforces a whole UTF-8 budget, advances stubs, and never embeds long legacy IDs in cursors", () => {
    const first = attachment(a, "proof " + "\u00e9".repeat(15000));
    const second = attachment(a, "proof second");
    db.prepare("UPDATE attachments SET id=? WHERE id=?").run("A-" + "q".repeat(1200), second.attachment_id);
    const result = search({ ledger_ids: [a], max_bytes: 850, limit: 1 });
    expect(size(result)).toBeLessThanOrEqual(850); expect(result.returned).toBe(1);
    expect(result.next_cursor!.length).toBeLessThanOrEqual(512);
    expect(result.attachments[0]).toMatchObject({ attachment_id: first.attachment_id, truncated: true });
    expect(() => search({ ledger_ids: [a], cursor: result.next_cursor!, max_bytes: 850 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    expect(() => search({ max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("defers a complete record to the next page when it fits a fresh page", () => {
    attachment(a, "proof " + "a".repeat(800)); attachment(a, "proof " + "b".repeat(800));
    const large = search({ ledger_ids: [a], limit: 1, max_bytes: 1048576 });
    const max_bytes = size(large);
    const first = search({ ledger_ids: [a], max_bytes });
    expect(first.returned).toBe(1); expect(first.next_cursor).not.toBeNull();
    expect(first.attachments[0]).not.toHaveProperty("truncated"); expect(size(first)).toBeLessThanOrEqual(max_bytes);
    const last = search({ ledger_ids: [a], max_bytes, cursor: first.next_cursor! });
    expect(last.returned).toBe(1); expect(last.next_cursor).toBeNull(); expect(last.attachments[0]).not.toHaveProperty("truncated");
    expect(last.attachments[0].attachment_id).not.toBe(first.attachments[0].attachment_id);
  });

  it.each([0, 1])("fits a final attachment stub at its exact byte boundary after %s earlier rows", earlier => {
    const records = Array.from({ length: earlier + 1 }, () => attachment(a, "proof " + "\u00e9\"\\\n".repeat(1000)))
      .sort((left, right) => left.attachment_id < right.attachment_id ? -1 : 1);
    const first = search({ ledger_ids: [a], limit: 1, max_bytes: 1048576 });
    const cursor = earlier === 0 ? undefined : first.next_cursor!;
    const saved = records[earlier];
    const expected = { total: records.length, returned: 1, next_cursor: null, truncated: true,
      budget_scope: "result_data", max_bytes: 400, attachments: [{
        attachment_id: saved.attachment_id, ledger_id: a, subject_kind: "ledger", subject_id: a,
        hash: saved.hash, char_length: saved.char_length, byte_length: saved.byte_length, truncated: true,
      }] };
    expected.max_bytes = size(expected);
    expect(size(expected)).toBe(expected.max_bytes);
    const result = search({ ledger_ids: [a], cursor, max_bytes: expected.max_bytes });
    expect(result).toEqual(expected);
    expect(size(result)).toBe(expected.max_bytes);
    expect(() => search({ ledger_ids: [a], cursor, max_bytes: expected.max_bytes - 1 }))
      .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("fits a terminal page of stubs without ignoring the requested row limit", () => {
    const records = [attachment(a, "proof " + "a".repeat(2000)), attachment(a, "proof " + "b".repeat(2000))]
      .sort((left, right) => left.attachment_id < right.attachment_id ? -1 : 1);
    const stubs = records.map(saved => ({ attachment_id: saved.attachment_id, ledger_id: a,
      subject_kind: "ledger", subject_id: a, hash: saved.hash,
      char_length: saved.char_length, byte_length: saved.byte_length, truncated: true }));
    const expected = { total: 2, returned: 2, next_cursor: null, truncated: true,
      budget_scope: "result_data", max_bytes: 600, attachments: stubs };
    expected.max_bytes = size(expected);
    expect(size(expected)).toBe(expected.max_bytes);
    const prefix = search({ ledger_ids: [a], limit: 1, max_bytes: 1048576 });
    expect(size({ ...prefix, max_bytes: expected.max_bytes, attachments: [stubs[0]], truncated: true })).toBeGreaterThan(expected.max_bytes);
    expect(search({ ledger_ids: [a], limit: 2, max_bytes: expected.max_bytes })).toEqual(expected);
    expect(() => search({ ledger_ids: [a], limit: 1, max_bytes: expected.max_bytes }))
      .toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it.each([0, 1])("fits a complete terminal page when an intermediate cursor exceeds the cap after %s earlier rows", earlier => {
    const ledgerId = "L";
    db.transaction(() => {
      db.pragma("defer_foreign_keys=ON");
      db.prepare("UPDATE ledgers SET id=? WHERE id=?").run(ledgerId, b);
      db.prepare("UPDATE project_ledgers SET ledger_id=? WHERE ledger_id=?").run(ledgerId, b);
    })();
    for (let index = 0; index < 2 + earlier; index++) {
      const row = addAttachment(db, { ledger_id: ledgerId, name: "proof", content: "", actor_id: "a" });
      db.prepare("UPDATE attachments SET id=?,created_at='t' WHERE id=?").run(String(index), row.attachment_id);
    }
    const initial = search({ ledger_ids: [ledgerId], limit: 1, max_bytes: 1048576 });
    const cursor = earlier === 0 ? undefined : initial.next_cursor!;
    const full = search({ ledger_ids: [ledgerId], cursor, limit: 2, max_bytes: 1048576 });
    const prefix = search({ ledger_ids: [ledgerId], cursor, limit: 1, max_bytes: 1048576 });
    const max_bytes = size(full);
    expect(size({ ...prefix, max_bytes })).toBeGreaterThan(max_bytes);
    const result = search({ ledger_ids: [ledgerId], cursor, limit: 2, max_bytes });
    expect(size(result)).toBeLessThanOrEqual(max_bytes);
    expect(result).toMatchObject({ returned: 2, next_cursor: null, truncated: false });
    expect(result.attachments).toEqual(full.attachments);
  });

  it("holds one snapshot across metadata fingerprinting and page projection", () => {
    const owned = attachment(a, "proof original");
    const writer = openDb(join(work, "fixture.db")), prepare = db.prepare.bind(db);
    let iterations = 0;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes("FROM attachments a")) {
        const iterate = statement.iterate;
        statement.iterate = (function* (...params: unknown[]) {
          yield* Reflect.apply(iterate, statement, params) as IterableIterator<unknown>;
          if (++iterations === 1) writer.prepare("UPDATE attachments SET name='proof replacement' WHERE id=?").run(owned.attachment_id);
        }) as typeof statement.iterate;
      }
      return statement;
    });
    try {
      expect(search({ ledger_ids: [a] }).attachments).toMatchObject([{ attachment_id: owned.attachment_id, name: "proof original" }]);
      expect(iterations).toBe(2);
      expect(writer.prepare("SELECT name FROM attachments WHERE id=?").get(owned.attachment_id)).toEqual({ name: "proof replacement" });
    } finally { writer.close(); }
  });

  it("rejects malformed cursors, missing scopes, blank queries, and invalid limits", () => {
    for (const cursor of ["!", "x".repeat(513), Buffer.from("{}").toString("base64url")]) {
      expect(() => search({ cursor })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    }
    expect(() => search({ ledger_ids: undefined } as Partial<SearchAttachmentsArgs>)).toThrowError(expect.objectContaining({ code: "INVALID_LEDGER_SELECTION" }));
    expect(() => search({ ledger_ids: ["L-missing"] })).toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND" }));
    expect(() => search({ query: " \n" })).toThrowError(expect.objectContaining({ field: "query" }));
    expect(() => search({ limit: 501 })).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT" }));
  });
});
