import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger } from "../src/ops.js";
import { appendNoteIntent, correctBug, getBugs } from "../src/workflow.js";
import { isBugReference, normalizeBugPrefix, resolveBugSeq } from "../src/identity.js";

let work: string, project: string, database: string, db: Db, ledgerId: string, bugId: string, client: Client | undefined;
type Field = "tags" | "categories";
const rawTags = ' [ "Security Sweep", "API", "security-sweep" ]\n';
const rawCategories = ' [ "Security", "Logic-Bug", "security" ]\n';

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-set-edits-"))); project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n"); database = join(work, "ledger.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "legacy-set", repo_path: project, name: "fixture", bug_prefix: "REVIEW" }).ledger_id;
  bugId = addBug(db, { ledger_id: ledgerId, title: "legacy set fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture", reproduction: { steps: ["Read."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Change.", severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["audit"], actor_id: "finder" }).bug_id;
});
afterEach(async () => { try { await client?.close(); } finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); } });
function state() {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all() }));
}
function stored(field: Field, encoded: string) { db.prepare(`UPDATE bugs SET ${field}=? WHERE ledger_id=?`).run(encoded, ledgerId); }
function correction(changes: { tags?: string[]; categories?: string[] }, expected_revision = 1) {
  return { ledger_id: ledgerId, bug_id: bugId, expected_revision, actor_id: "editor", override_reason: "Repair classification metadata.", changes };
}
function cell(field: Field) { return (db.prepare(`SELECT ${field} FROM bugs WHERE ledger_id=?`).get(ledgerId) as Record<Field, string>)[field]; }

describe("legacy set edits", () => {
  it.each(["tags", "categories"] as const)("preserves exact legacy %s bytes, revision, audit and all other rows for equivalent valid sets", field => {
    const raw = field === "tags" ? rawTags : rawCategories;
    const input = field === "tags" ? ["api", "Security-Sweep", "API"] : ["logic_bug", "SECURITY", "Logic Bug"];
    stored(field, raw); const before = state();
    expect(correctBug(db, correction({ [field]: input }))).toMatchObject({ changed: [], revision: 1 });
    expect(cell(field)).toBe(raw); expect(state()).toEqual(before);
  });

  it("preserves an empty legacy tag set with noncanonical JSON formatting", () => {
    stored("tags", " [ ] \n"); const before = state();
    expect(correctBug(db, correction({ tags: [] }))).toMatchObject({ changed: [], revision: 1 }); expect(state()).toEqual(before);
  });

  it.each(["tags", "categories"] as const)("writes a changed %s set canonically, retains the raw old value in audit, and then recognizes a retry", field => {
    const raw = field === "tags" ? rawTags : rawCategories, next = field === "tags" ? ["Pipeline", "API", "pipeline"] : ["Memory", "Security", "memory"];
    const canonical = field === "tags" ? '["api","pipeline"]' : '["memory","security"]'; stored(field, raw);
    expect(correctBug(db, correction({ [field]: next }))).toMatchObject({ changed: [field], revision: 2 }); expect(cell(field)).toBe(canonical);
    expect(db.prepare("SELECT actor,field,old_value,new_value,forced,reason FROM edit_log").all()).toEqual([
      { actor: "editor", field, old_value: raw, new_value: canonical, forced: 1, reason: "Repair classification metadata." },
    ]);
    const before = state(); expect(correctBug(db, correction({ [field]: [...next].reverse() }, 2))).toMatchObject({ changed: [], revision: 2 }); expect(state()).toEqual(before);
  });

  for (const field of ["tags", "categories"] as const) {
    const invalidOld = ["not JSON", "null", "12", "{}", '["logic_bug",7]', '["logic_bug",null]', '["logic_bug",{}]', '[""]', '[" "]', ...(field === "categories" ? ['["unknown_category"]', '[]'] : [])];
    it.each(invalidOld)(`repairs invalid old ${field} cell %j with a validated replacement`, old => {
      stored(field, old); const next = field === "tags" ? ["Security Sweep"] : ["Logic Bug"];
      const canonical = field === "tags" ? '["security_sweep"]' : '["logic_bug"]';
      expect(correctBug(db, correction({ [field]: next }))).toMatchObject({ changed: [field], revision: 2 }); expect(cell(field)).toBe(canonical);
      expect(db.prepare("SELECT field,old_value,new_value FROM edit_log").get()).toEqual({ field, old_value: old, new_value: canonical });
    });
  }

  it.each(["tags", "categories"] as const)("still rejects invalid incoming %s instead of hiding validation in the old-value fallback", field => {
    stored(field, "not JSON"); const before = state();
    expect(() => correctBug(db, correction({ [field]: field === "tags" ? [" "] : ["unknown_category"] })))
      .toThrowError(expect.objectContaining({ code: field === "tags" ? "INVALID_TAG" : "INVALID_ENUM" })); expect(state()).toEqual(before);
  });

  it("does not hide a storage failure and rolls back a partial repair", () => {
    stored("tags", "not JSON"); stored("categories", "not JSON");
    db.exec("CREATE TRIGGER reject_category_repair BEFORE INSERT ON edit_log WHEN NEW.field='categories' BEGIN SELECT RAISE(ABORT,'injected classification audit failure'); END");
    const before = state(); expect(() => correctBug(db, correction({ tags: ["Pipeline"], categories: ["Memory"] }))).toThrow("injected classification audit failure"); expect(state()).toEqual(before);
  });
});

describe("bug reference errors identify the supplied field", () => {
  it.each(["B-\u00df-001", "B-\u0131-001", "B-\ufb01-001", "B-1REVIEW-001", "B-A--B-001", "B-A_B-001", `B-${"A".repeat(33)}-001`])("reports INVALID_BUG_ID for malformed reference %j without mutation", reference => {
    const before = state(); expect(isBugReference(reference)).toBe(false);
    for (const attempt of [
      () => resolveBugSeq(db, ledgerId, reference),
      () => getBugs(db, { ledger_id: ledgerId, bug_ids: [reference], check_files: false }),
      () => appendNoteIntent(db, { ledger_id: ledgerId, bug_id: reference, actor_id: "reader", text: "Must not append." }),
    ]) expect(attempt).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID", field: "bug_id", example: { bug_id: "B-REVIEW-OCT25-001" } }));
    expect(state()).toEqual(before);
  });

  it("retains prefix-creation errors and accepted ASCII and legacy reference leniency", () => {
    for (const prefix of ["\u00df", "\u0131", "\ufb01", "1REVIEW", "A--B", "A_B", "A".repeat(33)]) {
      expect(() => normalizeBugPrefix(prefix)).toThrowError(expect.objectContaining({ code: "INVALID_BUG_PREFIX", field: "bug_prefix", example: { bug_prefix: "REVIEW-OCT25" } }));
      expect(() => createLedger(db, { project_key: "legacy-set", repo_path: project, name: "invalid prefix", bug_prefix: prefix })).toThrowError(expect.objectContaining({ code: "INVALID_BUG_PREFIX", field: "bug_prefix" }));
    }
    for (const reference of ["B-REVIEW-001", " b-review-1 ", "B-REVIEW-0001"]) expect(resolveBugSeq(db, ledgerId, reference)).toBe(1);
    const legacy = createLedger(db, { project_key: "legacy-set", repo_path: project, name: "legacy" }).ledger_id;
    // Legacy parsing accepts these local addresses independently of row existence.
    for (const reference of ["B-007", "b7", "007", "7"]) expect(resolveBugSeq(db, legacy, reference)).toBe(7);
    expect(normalizeBugPrefix(" a-0-b9 ")).toBe("A-0-B9");
  });
});

describe("SDK legacy set corrections", () => {
  it("preserves equivalent legacy values and can repair malformed cells through correct_bug", async () => {
    stored("tags", rawTags); stored("categories", rawCategories);
    client = new Client({ name: "legacy-set-contract", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
    transport.stderr?.on("data", () => {}); await client.connect(transport); await client.listTools(); const before = state();
    const noop = await client.callTool({ name: "correct_bug", arguments: correction({ tags: ["security-sweep", "API"], categories: ["logic_bug", "security"] }) });
    expect(noop.isError).not.toBe(true); expect(noop.structuredContent).toMatchObject({ changed: [], revision: 1 }); expect(state()).toEqual(before);
    stored("tags", '["bad",7]'); stored("categories", '["unknown_category"]');
    const repaired = await client.callTool({ name: "correct_bug", arguments: correction({ tags: ["Pipeline"], categories: ["Memory"] }) });
    expect(repaired.isError).not.toBe(true); expect(repaired.structuredContent).toMatchObject({ changed: ["categories", "tags"], revision: 2 });
    expect(cell("tags")).toBe('["pipeline"]'); expect(cell("categories")).toBe('["memory"]');
  });
});
