import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, bugSearchMatches, createLedger, findCrossLedgerDuplicates, normalizeBugSearch, searchBugs } from "../src/ops.js";
import { registerLocationPath } from "../src/locations.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { compactScope, validateCompactFields, type CompactBugField } from "../src/compact-reads.js";

let db: Db, work: string, a: string, b: string;
function finding(ledger_id: string, title: string) {
  return addBug(db, { ledger_id, title, location: { path: "app.ts", start_line: 1 }, code_path: "fixture", invariant: "zero", failure: "one", evidence: "Synthetic evidence.",
    reproduction: { steps: ["Read."], observed: "one", expected: "zero" }, smallest_safe_fix: "Change.", severity: "low", confidence: "high", categories: ["logic_bug"],
    tags: ["Pipeline", "Triage"], actor_id: "finder" }).bug_id;
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-compact-search-"))); writeFileSync(join(work, "app.ts"), "synthetic\n"); db = openDb(join(work, "ledger.db"));
  a = createLedger(db, { project_key: "compact-search", repo_path: work, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "compact-search", repo_path: work, name: "B" }).ledger_id;
  finding(a, "member first"); finding(a, "member second"); finding(a, "outside third"); finding(b, "member other ledger");
});
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); db.close(); rmSync(work, { recursive: true, force: true }); });

describe("compact search membership and metadata", () => {
  function countResolutions() {
    registerLocationPath(db);
    const paths: string[] = [];
    db.function("ledger_absolute_location", { deterministic: true }, (root, path) => {
      if (typeof root !== "string" || typeof path !== "string") return null;
      paths.push(path);
      return resolve(root, path);
    });
    return paths;
  }

  it("checks an alias once per ledger and preserves recorded paths independently", () => {
    const file = join(work, "alias.ts");
    fs.symlinkSync(join(work, "app.ts"), file);
    for (let i = 0; i < 21; i++) finding(a, "extra " + i);
    db.prepare("UPDATE bug_locations SET path='unrelated.ts' WHERE ledger_id=?").run(b);
    const paths = countResolutions();
    for (const search of [searchBugs, searchCompactBugs]) {
      paths.length = 0;
      expect(search(db, { ledger_ids: [a], file, limit: 1 })).toMatchObject({ total: 24 });
      expect(paths).not.toContain("unrelated.ts");
      expect(paths.length).toBeLessThanOrEqual(24 * 4);
    }
    db.prepare("UPDATE bug_locations SET path='app.ts' WHERE ledger_id=?").run(b);
    db.prepare("UPDATE bug_locations SET path='alias.ts' WHERE ledger_id=? AND bug_seq=1").run(a);
    for (const search of [searchBugs, searchCompactBugs]) {
      const rows = search(db, { project_key: "compact-search", file }).bugs;
      expect(rows.map(row => [row.ledger_id, row.bug_id]).sort()).toEqual([[a, "B-001"], [b, "B-001"]].sort());
      expect(search(db, { ledger_ids: [a], file, bug_id: "B-002" }).total).toBe(0);
    }
  });

  it("resolves each cross-ledger location once even for a large overlap", () => {
    for (let i = 0; i < 12; i++) finding(a, "extra " + i);
    const paths = countResolutions();
    const page = findCrossLedgerDuplicates(db, { ledger_ids: [a, b], mode: "location", limit: 2 });
    expect(page).toMatchObject({ total: 15, returned: 2, truncated: true });
    expect(page.pairs[0].files).toEqual([join(work, "app.ts")]);
    expect(paths).toHaveLength(16);
  });

  it("returns replacement metadata with mandatory identity and preserves default summary reads", () => {
    const result = searchCompactBugs(db, { ledger_ids: [a], fields: ["title"], limit: 1 });
    expect(result).toMatchObject({ view: "compact", total: 3, returned: 1, budget_scope: "result_data", max_bytes: 16_384,
      bugs: [{ kind: "record", ledger_id: a, bug_id: "B-001", revision: 1, title: "member first" }] });
    expect(result.bugs[0]).not.toHaveProperty("severity"); expect(result.next_cursor).toEqual(expect.any(String));
    const summary = searchBugs(db, { ledger_ids: [a] });
    expect(summary).not.toHaveProperty("view"); expect(summary).not.toHaveProperty("max_bytes"); expect(summary.bugs[0]).toHaveProperty("created_at");
    expect(summary.bugs[0].locations[0]).toMatchObject({ path: "app.ts", absolute_path: join(work, "app.ts"), primary: true, start_line: 1, end_line: 1 });
  });
  it("combines severity, verdict and actionable filters", () => {
    db.prepare("UPDATE bugs SET severity='high',verdict='confirmed' WHERE ledger_id=?").run(a);
    db.prepare("UPDATE bugs AS child SET duplicate_of_uid=(SELECT uid FROM bugs WHERE ledger_id=child.ledger_id AND seq=1) WHERE ledger_id=? AND seq=2").run(a);
    db.prepare("UPDATE bugs SET verdict='refuted' WHERE ledger_id=? AND seq=3").run(a);
    expect(searchCompactBugs(db, { ledger_ids: [a], severity: "HIGH", verdict: "confirmed", actionable_only: true, fields: [] }).bugs)
      .toEqual([{ kind: "record", ledger_id: a, bug_id: "B-001", revision: 1 }]);
    expect(searchCompactBugs(db, { ledger_ids: [a], severity: "high", actionable_only: false, fields: [] }).total).toBe(3);
  });
  it("keeps prose and appended-note matching while excluding bodies from output", () => {
    appendBugNote(db, { ledger_id: a, bug_id: "B-003", actor_id: "reviewer", text: "needle note" });
    expect(searchCompactBugs(db, { ledger_ids: [a], query: "NEEDLE", fields: [] }).bugs).toEqual([{ kind: "record", ledger_id: a, bug_id: "B-003", revision: 1 }]);
    expect(searchCompactBugs(db, { ledger_ids: [a], query: "synthetic evidence", fields: [] }).total).toBe(3);
  });
  it("rejects a cursor after matching membership grows", () => {
    const args = { ledger_ids: [a], query: "member", fields: [] as [], limit: 1 }, first = searchCompactBugs(db, args);
    finding(a, "member newly added");
    expect(() => searchCompactBugs(db, { ...args, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });
  it("rejects same-count membership replacement and membership shrinking", () => {
    const args = { ledger_ids: [a], query: "member", fields: [] as [], limit: 1 }, first = searchCompactBugs(db, args);
    db.prepare("UPDATE bugs SET title='outside now' WHERE ledger_id=? AND seq=2").run(a);
    db.prepare("UPDATE bugs SET title='member replacement' WHERE ledger_id=? AND seq=3").run(a);
    expect(() => searchCompactBugs(db, { ...args, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    db.prepare("UPDATE bugs SET title='outside now' WHERE ledger_id=?").run(a);
    expect(() => searchCompactBugs(db, { ...args, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });
  it("allows metadata changes for unchanged membership and a changed continuation budget", () => {
    const args = { ledger_ids: [a], fields: ["title"] as ["title"], limit: 1 }, first = searchCompactBugs(db, { ...args, max_bytes: 800 });
    db.prepare("UPDATE bugs SET title='second updated',revision=2 WHERE ledger_id=? AND seq=2").run(a);
    const next = searchCompactBugs(db, { ...args, cursor: first.next_cursor!, max_bytes: 1200 });
    expect(next.bugs).toEqual([{ kind: "record", ledger_id: a, bug_id: "B-002", revision: 2, title: "second updated" }]); expect(bytes(next)).toBeLessThanOrEqual(1200);
  });
  it("normalizes ledger/tag sets while binding query, projection and triage filters", () => {
    const args = { ledger_ids: [a, b], tags: ["Pipeline", "Triage"], fields: [] as [], limit: 1 }, first = searchCompactBugs(db, args);
    const next = searchCompactBugs(db, { ...args, ledger_ids: [b, a, a], tags: ["triage", "PIPELINE"], cursor: first.next_cursor!, max_bytes: 1000 });
    expect(next.returned).toBe(1);
    for (const changes of [{ fields: ["title"] }, { query: "member" }, { actionable_only: true }, { severity: "high" }, { verdict: "pending" }]) {
      expect(() => searchCompactBugs(db, { ...args, ...changes, cursor: first.next_cursor! } as Parameters<typeof searchCompactBugs>[1])).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
  });
  it("binds cursors to effective output fields and rejects ambiguous older cursors", () => {
    const args = { ledger_ids: [a], limit: 1 };
    const ten = validateCompactFields(undefined), twelve: CompactBugField[] = [...ten, "actionable", "self_verified"];
    const firstDefault = searchCompactBugs(db, args), firstExplicit = searchCompactBugs(db, { ...args, fields: twelve });
    expect(firstDefault.bugs[0]).toHaveProperty("actionable");
    expect(firstDefault.bugs[0]).toHaveProperty("self_verified");
    expect(firstDefault.bugs).toEqual(firstExplicit.bugs);
    expect(searchCompactBugs(db, { ...args, fields: [...twelve].reverse(), cursor: firstDefault.next_cursor! }).bugs)
      .toEqual(searchCompactBugs(db, { ...args, cursor: firstExplicit.next_cursor! }).bugs);
    for (const [request, cursor] of [
      [{ ...args, fields: ten }, firstDefault.next_cursor],
      [args, searchCompactBugs(db, { ...args, fields: ten }).next_cursor],
      [{ ...args, fields: ["title"] }, firstDefault.next_cursor],
    ] as const) {
      expect(() => searchCompactBugs(db, { ...request, cursor: cursor! } as Parameters<typeof searchCompactBugs>[1]))
        .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
    const search = bugSearchMatches(db, normalizeBugSearch(args), true);
    const oldScope = compactScope({ filters: JSON.parse(search.scope), fields: ten });
    const oldToken = JSON.parse(Buffer.from(firstDefault.next_cursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    oldToken.scope = oldScope;
    const oldCursor = Buffer.from(JSON.stringify(oldToken)).toString("base64url");
    for (const fields of [undefined, ten, twelve]) {
      expect(() => searchCompactBugs(db, { ...args, fields, cursor: oldCursor }))
        .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
  });
  it("prepares compact metadata and location reads once per page across ledgers", () => {
    const prepare = vi.spyOn(db, "prepare");
    const page = searchCompactBugs(db, { ledger_ids: [a, b], fields: ["title", "locations"] });
    expect(page.bugs).toHaveLength(4);
    expect(page.bugs).toContainEqual(expect.objectContaining({ ledger_id: b, title: "member other ledger", locations: ["app.ts"] }));
    expect(prepare.mock.calls.filter(([sql]) => sql.startsWith("SELECT seq, public_id, revision"))).toHaveLength(1);
    expect(prepare.mock.calls.filter(([sql]) => sql.startsWith("SELECT path FROM bug_locations"))).toHaveLength(1);
  });
  it("never reads or hashes source files for metadata-only filters", () => {
    const prepare = vi.spyOn(db, "prepare"), transaction = vi.spyOn(db, "transaction");
    const fileSpies = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "lstatSync"), vi.spyOn(fs, "realpathSync"), vi.spyOn(fs, "openSync")]; syncBuiltinESMExports();
    expect(searchCompactBugs(db, { ledger_ids: [a], fields: [], severity: "low" }).returned).toBe(3);
    expect(transaction).toHaveBeenCalledTimes(1); for (const spy of fileSpies) expect(spy).not.toHaveBeenCalled();
    expect(prepare.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(/SELECT\s+\*|\b(?:evidence|reproduction|excerpt|content_hash|file_hash|bug_notes|attachments)\b/i);
  });
});

describe("compact search complete-result budget", () => {
  it("returns a complete two-record terminal page when the intermediate cursor cannot fit", () => {
    const expected = { view: "compact", total: 2, title_matches: 2, returned: 2, bugs: [
      { kind: "record", ledger_id: a, bug_id: "B-001", revision: 1 }, { kind: "record", ledger_id: a, bug_id: "B-002", revision: 1 },
    ], next_cursor: null, budget_scope: "result_data", max_bytes: 999 };
    const maximum = bytes(expected); expected.max_bytes = maximum;
    expect(searchCompactBugs(db, { ledger_ids: [a], query: "member", fields: [], max_bytes: maximum })).toEqual(expected);
  });
  it("uses exact Unicode and escaping byte boundaries", () => {
    const title = "\u00e9\u6f22\"\\\n".repeat(25); db.prepare("UPDATE bugs SET title=? WHERE ledger_id=? AND seq=1").run(title, a);
    const expected = { view: "compact", total: 1, title_matches: 1, returned: 1, bugs: [{ kind: "record", ledger_id: a, bug_id: "B-001", revision: 1, title }], next_cursor: null, budget_scope: "result_data", max_bytes: 999 };
    const maximum = bytes(expected); expected.max_bytes = maximum;
    const args = { ledger_ids: [a], query: "\u6f22", fields: ["title"] as ["title"] };
    expect(searchCompactBugs(db, { ...args, max_bytes: maximum })).toEqual(expected);
    const smaller = searchCompactBugs(db, { ...args, max_bytes: maximum - 1 });
    expect(smaller.bugs).toEqual([{ kind: "truncated", ledger_id: a, bug_id: "B-001", revision: 1 }]); expect(bytes(smaller)).toBeLessThanOrEqual(maximum - 1);
  });
  it("preserves records for fresh pages and stubs metadata too large for any page", () => {
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("x".repeat(150), a);
    const args = { ledger_ids: [a], fields: ["title"] as ["title"], max_bytes: 750 }, first = searchCompactBugs(db, args);
    expect(first.returned).toBe(1); expect(first.bugs[0]).toMatchObject({ kind: "record", bug_id: "B-001" }); expect(first.next_cursor).toEqual(expect.any(String));
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=? AND seq=2").run("x".repeat(20_000), a);
    const next = searchCompactBugs(db, { ...args, cursor: first.next_cursor! });
    expect(next.bugs[0]).toEqual({ kind: "truncated", ledger_id: a, bug_id: "B-002", revision: 1 }); expect(bytes(next)).toBeLessThanOrEqual(750);
    expect(() => searchCompactBugs(db, { ledger_ids: [a], fields: [], max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });
  it("does not parse unselected JSON and propagates selected corruption", () => {
    db.prepare("UPDATE bugs SET tags='bad',categories='bad',reproduction='bad' WHERE ledger_id=?").run(a);
    expect(searchCompactBugs(db, { ledger_ids: [a], fields: [] }).returned).toBe(3);
    expect(() => searchCompactBugs(db, { ledger_ids: [a], fields: ["tags"] })).toThrowError(expect.objectContaining({ code: "INVALID_JSON_ARRAY" }));
  });
  it.each(["b-audit-1", "B-001", "B-AUDIT-0001"])("fails the whole search for selected noncanonical identity %s", public_id => {
    db.prepare("UPDATE bugs SET public_id=? WHERE ledger_id=? AND seq=1").run(public_id, a);
    expect(() => searchCompactBugs(db, { ledger_ids: [a], fields: [] })).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "public_id" }));
  });
});
