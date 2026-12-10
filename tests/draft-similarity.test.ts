import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, ADDITIONS_19_TO_20, SCHEMA_VERSION, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb, type Db } from "../src/db.js";
import { findSimilarToDraft, searchAttachments, type SimilarToDraftArgs } from "../src/discovery.js";
import { addBug, closeLedger, createLedger, editBug, searchBugs } from "../src/ops.js";
import { linkProjectLedger } from "../src/projects.js";
import { duplicateEditArgs } from "./duplicate-test-helpers.js";

let work: string, project: string, otherProject: string, db: Db;
let context: string, sameRepo: string, otherRepo: string, otherProjectLedger: string;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-draft-similarity-")));
  project = join(work, "project"); otherProject = join(work, "other-repository");
  for (const root of [project, otherProject]) {
    mkdirSync(join(root, "nested"), { recursive: true });
    writeFileSync(join(root, "app.ts"), "first\nsecond\nthird\nfourth\nfifth\n");
    writeFileSync(join(root, "nested", "app.ts"), "first\nsecond\nthird\nfourth\nfifth\n");
  }
  db = openDb(join(work, "fixture.db"));
  context = createLedger(db, { project_key: "draft-review", repo_path: project, name: "context" }).ledger_id;
  sameRepo = createLedger(db, { project_key: "draft-review", repo_path: project, name: "another audit" }).ledger_id;
  otherRepo = createLedger(db, { project_key: "draft-review", repo_path: otherProject, name: "other repository" }).ledger_id;
  otherProjectLedger = createLedger(db, { project_key: "unrelated-project", repo_path: project, name: "other project" }).ledger_id;
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

function bug(ledger_id: string, title = "shared request currency rounding", location = { path: "app.ts", start_line: 2, end_line: 3 }, connection = db) {
  return addBug(connection, { ledger_id, title, location, code_path: "Shared setter applies currency conversion.",
    invariant: "The intended unit is preserved.", failure: "Rounding differs for one client.", evidence: "Synthetic source review.",
    reproduction: { steps: ["Inspect the fixture."], observed: "one", expected: "two" }, smallest_safe_fix: "Change the affected call.",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "finder", model: "synthetic/test/1" });
}
function draft(args: Partial<SimilarToDraftArgs> = {}) {
  return findSimilarToDraft(db, { ledger_id: context, title: "shared request currency rounding", ...args });
}

describe("unfiled project duplicate candidates", () => {
  it("does not expand the original project-key scope for an explicitly linked ledger", () => {
    const projectRow = db.prepare("SELECT id,revision FROM projects WHERE project_key='draft_review'").get() as { id: string; revision: number };
    linkProjectLedger(db, { project_id: projectRow.id, ledger_id: otherProjectLedger, expected_revision: projectRow.revision, actor_id: "fixture" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM project_ledgers WHERE project_id=? AND ledger_id=?").get(projectRow.id, otherProjectLedger)).toEqual({ n: 1 });
    const linked = bug(otherProjectLedger);
    expect(draft({ threshold: 1 })).toMatchObject({ project_key: "draft_review", total: 0, matches: [] });
    expect(searchBugs(db, { ledger_ids: [otherProjectLedger], query: "shared request currency rounding" }).bugs)
      .toEqual(expect.arrayContaining([expect.objectContaining({ ledger_id: otherProjectLedger, bug_id: linked.bug_id })]));
  });

  it("needs no seed bug, includes the whole project and archived classifications, and makes no writes", () => {
    const first = bug(sameRepo), duplicate = bug(sameRepo), crossRepo = bug(otherRepo); bug(otherProjectLedger);
    editBug(db, { ledger_id: sameRepo, bug_id: duplicate.bug_id, actor_id: "reviewer", ...duplicateEditArgs(db, sameRepo, duplicate.bug_id, first.bug_id) });
    db.prepare("UPDATE bugs SET verdict='refuted',resolution='already_fixed' WHERE ledger_id=? AND seq=1").run(sameRepo);
    closeLedger(db, { ledger_id: sameRepo });
    const before = db.serialize();
    const result = draft();
    expect(result).toMatchObject({ context_ledger_id: context, project_key: "draft_review", mode: "title", total: 3, returned: 3, truncated: false,
      budget_scope: "result_data", max_bytes: 16384 });
    expect(result).not.toHaveProperty("seed");
    expect(result.matches.map(row => [row.ledger_id, row.bug_id])).toEqual(expect.arrayContaining([
      [sameRepo, first.bug_id], [sameRepo, duplicate.bug_id], [otherRepo, crossRepo.bug_id],
    ]));
    expect(result.matches.find(row => row.ledger_id === sameRepo && row.bug_id === first.bug_id))
      .toMatchObject({ verdict: "refuted", resolution: "already_fixed", score: 1 });
    expect(result.matches.find(row => row.ledger_id === sameRepo && row.bug_id === duplicate.bug_id))
      .toMatchObject({ canonical_ref: { ledger_id: sameRepo, bug_id: first.bug_id } });
    expect(result.matches.every(row => row.why?.kind === "title_token_jaccard" && row.preview?.failure === "Rounding differs for one client.")).toBe(true);
    expect(db.serialize()).toEqual(before);
    expect(draft({ include_resolved: false }).total).toBe(2);
  });

  it("ranks only draft-to-candidate title scores and keeps a bounded top result", () => {
    const best = bug(sameRepo, "alpha beta gamma"), second = bug(sameRepo, "alpha beta"), third = bug(sameRepo, "unrelated words");
    const result = draft({ title: "alpha beta gamma delta", threshold: 0, limit: 1 });
    expect(result).toMatchObject({ total: 3, returned: 1, truncated: true,
      matches: [{ bug_id: best.bug_id, score: 0.75, why: { overlap_tokens: ["alpha", "beta", "gamma"] } }] });
    expect(result.matches.some(row => row.bug_id === second.bug_id || row.bug_id === third.bug_id)).toBe(false);
    expect(draft({ title: "API GUI", threshold: 1 }).total).toBe(0);
  });

  it("matches inclusive absolute location identity across nested roots, without conflating other repositories", () => {
    const nested = createLedger(db, { project_key: "draft-review", repo_path: join(project, "nested"), name: "nested root" }).ledger_id;
    const outer = bug(sameRepo, "First cause", { path: "nested/app.ts", start_line: 2, end_line: 3 });
    const inner = bug(nested, "Different cause and independent fix", { path: "app.ts", start_line: 3, end_line: 4 });
    bug(otherRepo, "Same filename, different repository", { path: "nested/app.ts", start_line: 2, end_line: 3 });
    bug(otherProjectLedger, "Same file, different project", { path: "nested/app.ts", start_line: 2, end_line: 3 });
    const result = draft({ mode: "location", locations: [{ path: join(project, "nested", "app.ts"), start_line: 3 }] });
    expect(result.total).toBe(2);
    expect(result.matches.map(row => [row.ledger_id, row.bug_id])).toEqual(expect.arrayContaining([[sameRepo, outer.bug_id], [nested, inner.bug_id]]));
    for (const row of result.matches) {
      expect(row).toMatchObject({ score: 1, why: { kind: "location_overlap", overlap_paths: [join(project, "nested", "app.ts")] } });
      expect(row).not.toHaveProperty("is_duplicate");
      expect(row.canonical_ref).toEqual({ ledger_id: row.ledger_id, bug_id: row.bug_id });
    }
  });

  it("canonicalizes symlink aliases and permits remembered line anchors after a file disappears", () => {
    const original = bug(sameRepo);
    symlinkSync(join(project, "app.ts"), join(project, "alias.ts"));
    expect(draft({ mode: "location", locations: [{ path: "alias.ts", start_line: 2 }] }).matches[0].bug_id).toBe(original.bug_id);
    rmSync(join(project, "app.ts"));
    expect(draft({ mode: "location", locations: [{ path: "app.ts", start_line: 3 }] }).total).toBe(1);
    expect(() => draft({ mode: "location", locations: [{ path: join(otherProject, "app.ts"), start_line: 2 }] }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_OUTSIDE_PROJECT" }));
  });

  it("counts a report once despite multiple overlapping anchors and skips invalid stored line ranges", () => {
    const first = bug(sameRepo), invalid = bug(sameRepo);
    db.prepare("INSERT INTO bug_locations (ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,content_hash) VALUES (?,1,1,'app.ts',1,5,'fixture','fixture')").run(sameRepo);
    db.prepare("UPDATE bug_locations SET start_line=0 WHERE ledger_id=? AND bug_seq=2").run(sameRepo);
    const result = draft({ mode: "location", locations: [{ path: "app.ts", start_line: 3 }, { path: "app.ts", start_line: 1, end_line: 4 }] });
    expect(result.total).toBe(1); expect(result.matches.map(row => row.bug_id)).toEqual([first.bug_id]);
    expect(result.matches.some(row => row.bug_id === invalid.bug_id)).toBe(false);
  });

  it("uses no filesystem operations for title ranking and no file-content reads for location ranking", () => {
    bug(sameRepo);
    const reads = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "openSync"), vi.spyOn(fs, "readSync")];
    const metadata = [vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "realpathSync"), vi.spyOn(fs.realpathSync, "native")];
    syncBuiltinESMExports();
    fs.readFileSync(join(project, "app.ts"), "utf8"); expect(reads[0]).toHaveBeenCalled();
    for (const spy of [...reads, ...metadata]) spy.mockClear();
    expect(draft().returned).toBe(1);
    for (const spy of [...reads, ...metadata]) expect(spy).not.toHaveBeenCalled();
    expect(draft({ mode: "location", locations: [{ path: "app.ts", start_line: 2 }] }).returned).toBe(1);
    for (const spy of reads) expect(spy).not.toHaveBeenCalled();
    expect(metadata.some(spy => spy.mock.calls.length > 0)).toBe(true);
  });

  it("bounds complete UTF-8 results and drops previews before replacing metadata with a stub", () => {
    const finding = bug(sameRepo);
    db.prepare("UPDATE bugs SET code_path=?,failure=? WHERE ledger_id=?").run("cause ".repeat(300), "failure ".repeat(300), sameRepo);
    const withPreview = draft(); expect(withPreview.matches[0].preview?.code_path.length).toBe(400);
    const withoutPreview = draft({ max_bytes: 900 });
    expect(bytes(withoutPreview)).toBeLessThanOrEqual(900);
    expect(withoutPreview.matches[0]).toMatchObject({ bug_id: finding.bug_id, title: "shared request currency rounding" });
    expect(withoutPreview.matches[0]).not.toHaveProperty("preview");
    db.prepare("UPDATE bugs SET title=? WHERE ledger_id=?").run("shared request currency rounding " + "\u00e9".repeat(18000), sameRepo);
    const stub = draft({ threshold: 0, max_bytes: 700 });
    expect(bytes(stub)).toBeLessThanOrEqual(700);
    expect(stub.matches).toMatchObject([{ ledger_id: sameRepo, bug_id: finding.bug_id, revision: 1, truncated: true }]);
    expect(stub.matches[0]).not.toHaveProperty("title"); expect(stub.matches[0]).not.toHaveProperty("preview");
    expect(() => draft({ max_bytes: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
  });

  it("only reads preview fields for the retained top candidates and never scans every report body", () => {
    for (let index = 0; index < 15; index++) bug(sameRepo, index < 2 ? "alpha beta gamma" : "alpha different");
    const queries: string[] = [], previewReads: unknown[][] = [], original = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      queries.push(sql);
      const statement = original(sql);
      if (sql.includes("CAST(code_path AS BLOB)")) {
        const get = statement.get;
        statement.get = ((...params: unknown[]) => {
          previewReads.push(params);
          return Reflect.apply(get, statement, params);
        }) as typeof statement.get;
      }
      return statement;
    });
    const result = draft({ title: "alpha beta gamma", limit: 2, threshold: 0 });
    expect(result.returned).toBe(2);
    expect(previewReads).toEqual([[sameRepo, 1], [sameRepo, 2]]);
    const scans = queries.filter(query => query.includes("FROM bugs b"));
    expect(scans.length).toBeGreaterThan(0);
    expect(scans.every(query => !/b\.(?:failure|code_path|evidence|reproduction)/.test(query))).toBe(true);
  });

  it("rejects malformed or mode-incomplete drafts before querying candidates", () => {
    const inputs: Partial<SimilarToDraftArgs>[] = [
      { ledger_id: "" }, { title: " " }, { mode: "other" as "title" }, { mode: null as unknown as "title" },
      { threshold: NaN }, { threshold: -1 }, { threshold: null as unknown as number }, { limit: 0 }, { limit: 101 },
      { mode: "location" }, { mode: "location", locations: [] }, { mode: "location", locations: [{ path: "app.ts", start_line: 0 }] },
      { mode: "location", locations: [{ path: "app.ts", start_line: 2, end_line: 1 }] },
      { mode: "location", locations: [{ path: "app.ts", start_line: 1.5 }] },
      { include_resolved: "false" as unknown as boolean },
    ];
    for (const input of inputs) expect(() => draft(input)).toThrowError();
    expect(() => draft({ ledger_id: "L-missing" })).toThrowError(expect.objectContaining({ code: "LEDGER_NOT_FOUND" }));
    expect(() => draft({ mode: "location", locations: [{ path: "app.ts", snippet: "first" } as unknown as { path: string; start_line: number }] }))
      .toThrowError(expect.objectContaining({ code: "INVALID_LOCATIONS" }));
  });
});

describe("bounded draft previews preserve stored text", () => {
  it.each(["UTF-8", "UTF-16le", "UTF-16be"] as const)("preserves NUL, BOM and surrogate boundaries with %s encoding", encoding => {
    const path = join(work, `preview-${encoding}.db`), legacy = new Database(path);
    try {
      legacy.pragma(`encoding='${encoding}'`);
      legacy.exec(fs.readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      legacy.exec(ADDITIONS_13_TO_14); legacy.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(legacy);
      legacy.exec(ADDITIONS_16_TO_17); legacy.exec(ADDITIONS_17_TO_18);
      legacy.pragma("foreign_keys=OFF");
      migrateQueueItemsToParking(legacy); legacy.exec(ADDITIONS_18_TO_19); legacy.exec(ADDITIONS_19_TO_20);
      legacy.pragma("foreign_keys=ON");
      legacy.pragma(`user_version=${SCHEMA_VERSION}`);
    } finally { legacy.close(); }
    const connection = openDb(path, { initialize: false });
    try {
      expect(connection.pragma("encoding", { simple: true })).toBe(encoding);
      const ledger = createLedger(connection, { project_key: "previews", repo_path: project, name: "encoded preview" }).ledger_id;
      bug(ledger, undefined, undefined, connection);
      const extractedBytes: number[] = [], originalPrepare = connection.prepare.bind(connection);
      vi.spyOn(connection, "prepare").mockImplementation(sql => {
        const statement = originalPrepare(sql);
        if (sql.includes("CAST(code_path AS BLOB)")) {
          const get = statement.get;
          statement.get = ((...params: unknown[]) => {
            const row = Reflect.apply(get, statement, params) as { code_path: Buffer; failure: Buffer };
            extractedBytes.push(row.code_path.length, row.failure.length);
            return row;
          }) as typeof statement.get;
        }
        return statement;
      });
      const emoji = String.fromCodePoint(0x1f600);
      const values = ["\0leading evidence", "before\0after", "\ufeff\0BOM remains", "x".repeat(399) + emoji + "tail",
        "x".repeat(398) + emoji + "tail", emoji.repeat(210), "\0\u20ac" + emoji + "x".repeat(524288)];
      const prefix = (value: string) => {
        let result = "";
        for (const character of value) {
          if (result.length + character.length > 400) break;
          result += character;
        }
        return result;
      };
      for (const value of values) {
        connection.prepare("UPDATE bugs SET code_path=?,failure=? WHERE ledger_id=?").run(value, value, ledger);
        const result = findSimilarToDraft(connection, { ledger_id: ledger, title: "shared request currency rounding" });
        expect(result.matches[0].preview).toEqual({ code_path: prefix(value), failure: prefix(value) });
      }
      const stored = connection.prepare("SELECT code_path,failure FROM bugs WHERE ledger_id=?").get(ledger);
      expect(stored).toEqual({ code_path: values.at(-1), failure: values.at(-1) });
      expect(extractedBytes).toHaveLength(values.length * 2);
      expect(extractedBytes.every(length => length <= (encoding === "UTF-8" ? 1204 : 802))).toBe(true);
    } finally { connection.close(); }
  });

  it("rejects non-text preview storage rather than interpreting a BLOB as prose", () => {
    bug(sameRepo);
    db.prepare("UPDATE bugs SET code_path=? WHERE ledger_id=?").run(Buffer.from("not text"), sameRepo);
    expect(() => draft()).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "code_path" }));
  });
});

describe("retained attachment evidence with blank legacy item owners", () => {
  it.each(["", " \t"])("searches the exact preserved owner %j without accepting a blank bug address", owner => {
    const content = "legacy evidence", hash = createHash("sha256").update(content).digest("hex");
    db.prepare(`INSERT INTO attachments (id,ledger_id,subject_kind,subject_id,name,content,char_length,byte_length,content_hash,created_at,created_by)
      VALUES ('A-legacy',?,'item',?,'proof',?,?,?,?,'2020-01-01T00:00:00.000Z','fixture')`)
      .run(context, owner, content, content.length, Buffer.byteLength(content), hash);
    const result = searchAttachments(db, { ledger_ids: [context], query: "proof", owner: { kind: "item", ledger_id: context, record_id: owner } });
    expect(result.total).toBe(1); expect(result.attachments[0]).toMatchObject({ subject_kind: "item", subject_id: owner });
    expect(() => searchAttachments(db, { ledger_ids: [context], query: "proof", owner: { kind: "bug", ledger_id: context, record_id: "" } }))
      .toThrowError(expect.objectContaining({ code: "INVALID_ATTACHMENT_OWNER" }));
  });
});
