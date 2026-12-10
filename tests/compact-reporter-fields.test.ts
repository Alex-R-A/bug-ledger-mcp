import { createHash } from "node:crypto";
import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger } from "../src/ops.js";
import { getCompactBugs, validateCompactFields } from "../src/compact-reads.js";

let work: string, db: Db, ledger: string;
const originalDefaults = ["title", "severity", "verdict", "resolution", "duplicate_of", "assigned_to", "work_state", "blocking_reason", "commit_hash", "locations"] as const;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-compact-reporters-")));
  writeFileSync(join(work, "app.ts"), "const fixture = 1;\n");
  db = openDb(join(work, "ledger.db"));
  ledger = createLedger(db, { project_key: "reporter-fields", repo_path: work, name: "fixture" }).ledger_id;
  for (let index = 1; index <= 3; index++) {
    addBug(db, { ledger_id: ledger, title: `Finding ${index}`, location: { path: "app.ts", start_line: 1 },
      code_path: "fixture", invariant: "fixture", failure: "fixture", evidence: "fixture",
      reproduction: { steps: ["Inspect."], observed: "one", expected: "two" }, smallest_safe_fix: "Change fixture.",
      severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: " Reporter A ", model: "synthetic/test/1" });
  }
  db.prepare("UPDATE bugs SET created_at='2020-01-01T00:00:00-01:00'").run();
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (db?.open) db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("opt-in compact reporter metadata", () => {
  it("preserves the original default fields, property order and cursor scope", () => {
    const references = [1, 2, 3].map(index => ({ ledger_id: ledger, bug_id: `B-00${index}` }));
    expect(validateCompactFields(undefined)).toEqual(originalDefaults);
    const implicit = getCompactBugs(db, { references, max_bytes: 800 });
    const explicit = getCompactBugs(db, { references, fields: [...originalDefaults], max_bytes: 800 });
    expect(implicit).toEqual(explicit);
    expect(implicit.next_cursor).not.toBeNull();
    const cursor = JSON.parse(Buffer.from(implicit.next_cursor!, "base64url").toString("utf8"));
    expect(cursor.scope).toBe(createHash("sha256").update(JSON.stringify({ references, fields: originalDefaults })).digest("hex"));
    for (const row of implicit.outcomes) {
      expect(row.kind).toBe("record");
      expect(Object.keys(row)).toEqual(["kind", "input_index", "ledger_id", "bug_id", "revision", ...originalDefaults]);
      expect(row).not.toHaveProperty("reporter_actor"); expect(row).not.toHaveProperty("created_at");
    }
    expect(bytes(implicit)).toBeLessThanOrEqual(800);
  });

  it("returns literal attribution and original timestamp only when requested", () => {
    const record = getCompactBugs(db, { references: [{ ledger_id: ledger, bug_id: "B-001" }], fields: ["created_at", "reporter_actor"] }).outcomes[0];
    expect(record).toEqual({ kind: "record", input_index: 0, ledger_id: ledger, bug_id: "B-001", revision: 1,
      reporter_actor: " Reporter A ", created_at: "2020-01-01T00:00:00-01:00" });
    expect(getCompactBugs(db, { references: [{ ledger_id: ledger, bug_id: "B-001" }], fields: ["created_at"] }).outcomes[0])
      .not.toHaveProperty("reporter_actor");
  });

  it("selects only the requested metadata and performs no filesystem access", () => {
    db.prepare("UPDATE bugs SET reproduction='{',categories='{',tags='{'").run();
    const prepare = vi.spyOn(db, "prepare");
    const spies = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "realpathSync"), vi.spyOn(fs, "openSync"), vi.spyOn(fs, "accessSync"), vi.spyOn(fs.realpathSync, "native")];
    syncBuiltinESMExports();
    fs.statSync(work); expect(spies[2]).toHaveBeenCalled(); spies.forEach(spy => spy.mockClear());
    const result = getCompactBugs(db, { references: [{ ledger_id: ledger, bug_id: "B-001" }], fields: ["reporter_actor", "created_at"] });
    expect(result.outcomes[0]).toMatchObject({ kind: "record", reporter_actor: " Reporter A " });
    spies.forEach(spy => expect(spy).not.toHaveBeenCalled());
    const sql = prepare.mock.calls.map(([statement]) => statement).join("\n");
    expect(sql).toContain("SELECT seq, public_id, revision, reporter_actor, created_at FROM bugs");
    expect(sql).not.toMatch(/SELECT\s+\*|\b(?:reproduction|evidence|excerpt|content|file_hash|content_hash|bug_notes|edit_log|attachments|categories|tags|blocking_reason)\b/i);
  });

  it("counts opt-in metadata toward the strict byte budget and retains a discoverable identity", () => {
    db.prepare("UPDATE bugs SET reporter_actor=? WHERE ledger_id=?").run("a".repeat(40000), ledger);
    const references = [{ ledger_id: ledger, bug_id: "B-001" }];
    const implicit = getCompactBugs(db, { references, max_bytes: 800 });
    expect(implicit.outcomes[0].kind).toBe("record");
    const requested = getCompactBugs(db, { references, fields: ["reporter_actor", "created_at"], max_bytes: 800 });
    expect(requested.outcomes).toEqual([{ kind: "truncated", input_index: 0, ledger_id: ledger, bug_id: "B-001", revision: 1 }]);
    expect(bytes(requested)).toBeLessThanOrEqual(800);
  });
});
