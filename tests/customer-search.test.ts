import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addListItem, appendBugNote, createList, findLedgers, listBugs, searchBugs } from "../src/ops.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { searchAttachments } from "../src/discovery.js";
import { searchTasks } from "../src/extended-ops.js";
import { createProject, findProjects } from "../src/projects.js";
import { listMcpFeedback, reportMcpFeedback } from "../src/product-feedback.js";
import { textMatcher } from "../src/text-search.js";
import { reportBug } from "../src/workflow.js";

let db: Db, work: string, sequence: number;
const ledgerId = "L-customer-search";
const at = "2026-10-27T12:00:00.000Z";

beforeEach(() => {
  sequence = 0;
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-customer-search-")));
  writeFileSync(join(work, "app.ts"), "export const value = 1;\n");
  db = openDb(join(work, "ledger.db"));
  db.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)")
    .run(ledgerId, "customer-search", work, "search", at);
});
afterEach(() => {
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function finding(title: string, options: { evidence?: string; reproduction?: string; actor?: string; created_at?: string } = {}) {
  const seq = ++sequence;
  db.prepare(`INSERT INTO bugs
    (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
    VALUES(?,?,?,'fixture','fixture','fixture',?,?,'fixture','low','high','[]',?,?)`)
    .run(ledgerId, seq, title, options.evidence ?? "fixture", options.reproduction ?? '{"steps":["fixture"],"observed":"fixture","expected":"fixture"}', options.actor ?? "finder", options.created_at ?? at);
  return `B-${String(seq).padStart(3, "0")}`;
}
const readers = [
  ["summary", (query: string, whole_word: boolean) => searchBugs(db, { ledger_ids: [ledgerId], query, whole_word }).bugs.map(bug => bug.bug_id)],
  ["compact", (query: string, whole_word: boolean) => searchCompactBugs(db, { ledger_ids: [ledgerId], query, whole_word, fields: [] }).bugs.map(bug => bug.bug_id)],
] as const;

describe("file URL search", () => {
  it("recognizes every case of the file scheme for files and directories", () => {
    const bug_id = finding("file URL fixture");
    db.prepare("INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt) VALUES(?,1,0,'app.ts',1,1,'fixture')").run(ledgerId);
    const file = pathToFileURL(join(work, "app.ts")).href, dir = pathToFileURL(work + "/").href;
    for (const prefix of ["file:", "FILE:", "FiLe:"]) {
      const fileUrl = file.replace(/^file:/, prefix), dirUrl = dir.replace(/^file:/, prefix);
      expect(searchBugs(db, { ledger_ids: [ledgerId], file: fileUrl }).bugs.map(bug => bug.bug_id)).toEqual([bug_id]);
      expect(searchCompactBugs(db, { ledger_ids: [ledgerId], file: fileUrl, fields: [] }).bugs.map(bug => bug.bug_id)).toEqual([bug_id]);
      expect(searchBugs(db, { ledger_ids: [ledgerId], dir: dirUrl }).bugs.map(bug => bug.bug_id)).toEqual([bug_id]);
    }
    expect(() => searchBugs(db, { ledger_ids: [ledgerId], file: "https://example.com/app.ts" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_PATH", field: "file" }));
  });
});

describe("whole-word bug search", () => {
  it("matches Unicode lowercase and sigma forms across every case-insensitive discovery surface", () => {
    db.prepare("UPDATE ledgers SET name=? WHERE id=?").run("CAF\u00c9 \u039f\u03a3\u0391", ledgerId);
    const first = finding("CAF\u00c9 \u039f\u03a3\u0391"), second = finding("CAF\u00c9 \u039f\u03a3!");
    const list = createList(db, { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" });
    addListItem(db, { list_id: list.list_id, content: "CAF\u00c9 \u039f\u03a3\u0391", actor_id: "fixture" });
    addAttachment(db, { ledger_id: ledgerId, name: "CAF\u00c9 \u039f\u03a3\u0391", content: "body", actor_id: "fixture" });
    createProject(db, { project_key: "unicode", name: "CAF\u00c9 \u039f\u03a3\u0391", actor_id: "fixture" });
    reportMcpFeedback(db, { actor_id: "fixture", model: "fixture/model", request_id: "unicode", kind: "bug",
      title: "CAF\u00c9 \u039f\u03a3\u0391", description: "A test report" }, () => ({ version: "test", schema: 20 }));
    for (const query of ["\u039f\u03a3", "\u03bf\u03c3", "\u03bf\u03c2", "caf\u00e9", "cafe\u0301"]) {
      expect(findLedgers(db, { name_fragment: query }).total).toBe(1);
      expect(listBugs(db, { ledger_id: ledgerId, title_fragment: query }).total).toBe(2);
      expect(searchBugs(db, { ledger_ids: [ledgerId], query }).bugs.map(bug => bug.bug_id)).toEqual([first, second]);
      expect(searchCompactBugs(db, { ledger_ids: [ledgerId], query, fields: [] }).bugs.map(bug => bug.bug_id)).toEqual([first, second]);
      expect(searchTasks(db, { ledger_ids: [ledgerId], query }).total).toBe(1);
      expect(searchAttachments(db, { ledger_ids: [ledgerId], query }).total).toBe(1);
      expect(findProjects(db, { name_fragment: query }).total).toBe(1);
      expect(listMcpFeedback(db, { query }).feedback).toHaveLength(1);
    }
    expect(searchBugs(db, { ledger_ids: [ledgerId], query: "\u039f\u03a3", whole_word: true }).bugs.map(bug => bug.bug_id)).toEqual([second]);
    const page = searchBugs(db, { ledger_ids: [ledgerId], query: "\u039f\u03a3", limit: 1 });
    expect(searchBugs(db, { ledger_ids: [ledgerId], query: "\u039f\u03a3", limit: 1, cursor: page.next_cursor! }).bugs.map(bug => bug.bug_id)).toEqual([second]);
  });

  it("matches mixed composition in both directions while retaining literal and whole-word matches", () => {
    const mixed = "caf\u00e9 cafe\u0301", reversed = "cafe\u0301 caf\u00e9";
    expect(textMatcher(mixed, true)(reversed)).toBe(true);
    expect(textMatcher(mixed, true)("x" + reversed)).toBe(false);
    expect(textMatcher("\u0301")(mixed)).toBe(true);
    expect(textMatcher("cafe")("caf\u00e9")).toBe(false);
    expect(textMatcher("\u00e9")("e")).toBe(false);
    const id = finding(mixed);
    const ledger_ids = [ledgerId];
    for (const query of [reversed, mixed.normalize("NFC"), mixed.normalize("NFD")]) {
      expect(searchBugs(db, { ledger_ids, queries: [query, "\u00e9"], whole_word: false }).bugs.map(b => b.bug_id)).toEqual([id]);
      expect(searchCompactBugs(db, { ledger_ids, query, whole_word: true, fields: [] }).total).toBe(1);
    }
  });

  it("preserves lowercase expansions and word boundaries without building an unbounded regex", () => {
    expect(textMatcher("i\u0307")("\u0130")).toBe(true);
    expect(textMatcher("\u0130")("i\u0307")).toBe(true);
    expect(textMatcher("ss")("\u00df")).toBe(false);
    const match = textMatcher("currency", true);
    for (const text of ["\u{10400}currency", "currency\u{10400}", "currency\u0301", "currency_"]) expect(match(text)).toBe(false);
    expect(match("currency! ")).toBe(true);
    const long = "a".repeat(39999) + "\u03a3";
    expect(textMatcher(long)(long + "\u0391")).toBe(true);
    expect(textMatcher(long, true)(long + "!")).toBe(true);
    expect(textMatcher(long, true)(long + "\u0391")).toBe(false);
  });

  it.each(readers)("keeps substring behavior and finds only complete literal words in %s reads", (_name, read) => {
    for (const title of ["concurrency", "currencyCode", "currency_code", "5currency", "currency5"]) finding(title);
    const standalone = finding("CURRENCY"), later = finding("concurrency currency"), hyphenated = finding("currency-code");
    expect(read("currency", false)).toHaveLength(8);
    expect(read("currency", true)).toEqual([standalone, later, hyphenated]);
  });

  it.each(readers)("matches prose, parsed reproduction and notes in %s reads", (_name, read) => {
    const evidence = finding("first", { evidence: "The currency is wrong." });
    const reproduction = finding("second", { reproduction: JSON.stringify({ steps: ["Read currency."], observed: "one", expected: "two" }) });
    const malformed = finding("third", { reproduction: "legacy currency evidence {" });
    const note = finding("fourth");
    appendBugNote(db, { ledger_id: ledgerId, bug_id: note, actor_id: "reviewer", text: "Additional currency evidence." });
    finding("fifth", { evidence: "The concurrency count is wrong." });
    expect(read("currency", true)).toEqual([evidence, reproduction, malformed, note]);
  });

  it.each(readers)("searches decoded values and skips keys in deeply nested stored reproductions in %s", (_name, read) => {
    const nested = "[".repeat(12000) + '{"propertyOnly":"decoded\\u0056alue"}' + "]".repeat(12000);
    const id = finding("deep", { reproduction: nested });
    expect(read("decodedValue", false)).toEqual([id]);
    expect(read("propertyOnly", false)).toEqual([]);
  });

  it.each(readers)("uses Unicode word boundaries and escapes regex characters in %s reads", (_name, read) => {
    for (const title of ["\u{10400}currency", "currency\u{10400}", "currency\u0301", "currency\u203f"]) finding(title);
    const word = finding("currency"), literal = finding("Use c++ here.");
    finding("xc++x"); finding("Use c+ + here.");
    expect(read("currency", true)).toEqual([word]);
    expect(read("c++", true)).toEqual([literal]);
  });

  it("keeps omitted and explicit false cursor scopes compatible", () => {
    finding("currency one"); finding("currency two");
    const args = { ledger_ids: [ledgerId], query: "currency", limit: 1 };
    const summary = searchBugs(db, args), explicitSummary = searchBugs(db, { ...args, whole_word: false });
    expect(explicitSummary.next_cursor).toBe(summary.next_cursor);
    expect(searchBugs(db, { ...args, whole_word: false, cursor: summary.next_cursor! }).returned).toBe(1);
    const compact = searchCompactBugs(db, { ...args, fields: [] });
    const explicitCompact = searchCompactBugs(db, { ...args, fields: [], whole_word: false });
    expect(explicitCompact.next_cursor).toBe(compact.next_cursor);
    expect(searchCompactBugs(db, { ...args, fields: [], whole_word: false, cursor: compact.next_cursor! }).returned).toBe(1);
  });

  it("rejects stale cursors when appended note text changes whole-word membership", () => {
    finding("currency first"); finding("currency second"); const third = finding("unrelated");
    const args = { ledger_ids: [ledgerId], query: "currency", whole_word: true, limit: 1 };
    const summary = searchBugs(db, args), compact = searchCompactBugs(db, { ...args, fields: [] });
    appendBugNote(db, { ledger_id: ledgerId, bug_id: third, actor_id: "reviewer", text: "currency" });
    expect(() => searchBugs(db, { ...args, cursor: summary.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(() => searchCompactBugs(db, { ...args, fields: [], cursor: compact.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("requires a query for whole-word matching and validates the filter type", () => {
    expect(() => searchBugs(db, { whole_word: true })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => searchCompactBugs(db, { whole_word: true })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => searchBugs(db, { query: "currency", whole_word: "yes" as unknown as boolean })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
  });
});

describe("reporter-specific compact metadata", () => {
  it("preserves exact actor labels and projects reporter/time only when requested", () => {
    const exact = finding("one", { actor: "finder" });
    finding("two", { actor: "Finder" }); finding("three", { actor: " finder " });
    expect(searchBugs(db, { ledger_ids: [ledgerId], reporter_actor: "finder" }).bugs.map(bug => bug.bug_id)).toEqual([exact]);
    const compact = searchCompactBugs(db, { ledger_ids: [ledgerId], reporter_actor: " finder ", fields: ["reporter_actor", "created_at"] });
    expect(compact.bugs).toEqual([{ kind: "record", ledger_id: ledgerId, bug_id: "B-003", revision: 1, reporter_actor: " finder ", created_at: at }]);
    const defaults = searchCompactBugs(db, { ledger_ids: [ledgerId], reporter_actor: "finder" });
    expect(defaults.bugs[0]).not.toHaveProperty("reporter_actor"); expect(defaults.bugs[0]).not.toHaveProperty("created_at");
    expect(() => searchBugs(db, { reporter_actor: " \t" })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
  });

  it("binds reporter selection to continuation scope", () => {
    finding("one", { actor: "finder" }); finding("two", { actor: "finder" }); finding("three", { actor: "other" });
    const first = searchBugs(db, { ledger_ids: [ledgerId], reporter_actor: "finder", limit: 1 });
    expect(() => searchBugs(db, { ledger_ids: [ledgerId], reporter_actor: "other", limit: 1, cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
  });
});

describe("immediate filing attribution", () => {
  it.each([
    [undefined, "pending", false], ["confirmed", "confirmed", true], ["refuted", "refuted", true], ["Confirmed", "confirmed", true],
  ] as const)("returns canonical status and self-verification for %s", (verdict, status, self_verified) => {
    const result = reportBug(db, {
      ledger_id: ledgerId, title: "Incorrect value", location: { path: "app.ts", start_line: 1 },
      code_path: "Read app.ts.", invariant: "The value must be two.", failure: "The value is one.",
      evidence: "The fixture contains one.", reproduction: { steps: ["Read app.ts."], observed: "one", expected: "two" },
      smallest_safe_fix: "Correct the value.", severity: "low", confidence: "high", categories: ["logic_bug"],
      actor_id: "finder", model: "synthetic/customer-search/1",
      ...(verdict === undefined ? {} : { verdict: verdict as "confirmed" | "refuted", verdict_rationale: "Inspected fixture.", counter_evidence: "No counterexample in fixture." }),
    });
    expect(result).toMatchObject({ status, self_verified });
    expect(db.prepare("SELECT reporter_actor,verifier_actor,verdict FROM bugs WHERE ledger_id=? AND seq=1").get(ledgerId))
      .toEqual({ reporter_actor: "finder", verifier_actor: self_verified ? "finder" : null, verdict: status });
  });
});
