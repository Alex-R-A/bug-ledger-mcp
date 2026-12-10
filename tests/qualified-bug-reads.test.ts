import { duplicateEditArgs } from "./duplicate-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, appendBugNote, closeBug, closeLedger, createLedger, editBug, getBug, getBugsByReference } from "../src/ops.js";
import { moveBug } from "../src/extended-ops.js";

let work: string, database: string, projectA: string, projectB: string, db: Db, writer: Db | undefined;
let a: string, b: string, prefixed: string;
type Reference = { ledger_id: string; bug_id: string };
type Args = Parameters<typeof getBugsByReference>[1];
type RecordData = { bug_id: string; ledger_id: string; locations: { drift: string; current_file_sha256: string | null; reported_file_sha256: string | null; file_changed: boolean | null; [key: string]: unknown }[]; [key: string]: unknown };
const ref = (ledger_id: string, bug_id = "B-001"): Reference => ({ ledger_id, bug_id });

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-qualified-read-"))); projectA = join(work, "repo-a"); projectB = join(work, "repo-b");
  mkdirSync(projectA); mkdirSync(projectB); writeFileSync(join(projectA, "app.ts"), "A first\nA second\n"); writeFileSync(join(projectB, "app.ts"), "B first\nB second\n");
  database = join(work, "ledger.db"); db = openDb(database);
  a = createLedger(db, { project_key: "qualified", repo_path: projectA, name: "A" }).ledger_id;
  b = createLedger(db, { project_key: "qualified", repo_path: projectB, name: "B" }).ledger_id;
  prefixed = createLedger(db, { project_key: "qualified", repo_path: projectA, name: "prefixed", bug_prefix: "AUDIT" }).ledger_id;
  bug(a, "A finding"); bug(b, "B finding");
});
afterEach(() => { vi.restoreAllMocks(); writer?.close(); writer = undefined; db.close(); rmSync(work, { recursive: true, force: true }); });
function bug(ledger_id: string, title: string) {
  return addBug(db, { ledger_id, title, location: { path: "app.ts", start_line: 1 }, additional_locations: [{ path: "app.ts", start_line: 2 }],
    code_path: "fixture", invariant: "zero", failure: "one", evidence: `Evidence for ${title}`, reproduction: { steps: ["Read."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Change.", severity: "low", confidence: "high", categories: ["logic_bug"], tags: ["Pipeline"], actor_id: "finder", model: "synthetic/qualified-read/1",
    false_positive_risk: "Reviewed alternatives.", possible_duplicate_note: "Checked candidates." }).bug_id;
}
function state() { return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[])
  .map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all() })); }
function full(reference: Reference, include_history = true) { return getBug(db, { ...reference, include_history, check_files: false }); }
function watchFiles() {
  const calls: { method: string; path: string; position?: unknown }[] = [], originals: [object, string, PropertyDescriptor][] = [];
  const fstat = fs.fstatSync;
  const sources = [join(projectA, "app.ts"), join(projectB, "app.ts")]
    .filter(path => fs.existsSync(path)).map(path => ({ path, stat: fs.statSync(path, { bigint: true }) }));
  function wrap(target: object, key: string) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)!, original = descriptor.value as (...args: unknown[]) => unknown;
    const wrapped = Object.assign((...params: unknown[]) => {
      let path = params[0];
      if ((key === "readFileSync" || key === "readSync") && typeof path === "number") {
        const actual = fstat(path, { bigint: true });
        path = sources.find(({ stat }) => stat.dev === actual.dev && stat.ino === actual.ino)?.path;
      }
      if (typeof path === "string" && [projectA, projectB].some(root => path === root || path.startsWith(`${root}/`))) {
        calls.push({ method: key, path, ...(key === "readSync" ? { position: params[4] } : {}) });
        expect(db.inTransaction).toBe(false);
      }
      return Reflect.apply(original, target, params);
    }, original);
    originals.push([target, key, descriptor]); Object.defineProperty(target, key, { ...descriptor, value: wrapped });
  }
  for (const key of ["existsSync", "statSync", "lstatSync", "readFileSync", "readSync", "realpathSync", "openSync", "accessSync", "readlinkSync"]) wrap(fs, key);
  wrap(fs.realpathSync, "native"); syncBuiltinESMExports();
  return { calls, restore() { for (const [target, key, descriptor] of originals.reverse()) Object.defineProperty(target, key, descriptor); syncBuiltinESMExports(); } };
}

describe("qualified bug reads", () => {
  it("returns full fields for identically numbered bugs in different ledgers, in first request order", () => {
    for (const ledger_id of [a, b]) {
      appendBugNote(db, { ledger_id, bug_id: "B-001", actor_id: "reader", text: "Additional behavior." });
      editBug(db, { ledger_id, bug_id: "B-001", actor_id: "reviewer", verdict: "confirmed", verdict_rationale: "Read source.", counter_evidence: "None found." });
      closeBug(db, { ledger_id, bug_id: "B-001", actor_id: "resolver", resolution: "already_fixed", commit_hash: "known-hash", resolution_reason: "Repaired earlier." });
      db.prepare("UPDATE bugs SET assigned_to='owner',work_state='review',blocking_reason='another task',original_severity='high' WHERE ledger_id=?").run(ledger_id);
    }
    const expected = [full(ref(b)), full(ref(a))], before = state();
    const result = getBugsByReference(db, { references: [ref(b), ref(a)], include_history: true, check_files: false });
    expect(result).toEqual({ bugs: expected, errors: [], omitted: [] }); expect(state()).toEqual(before);
    expect(result.bugs.map(row => [row.ledger_id, row.bug_id])).toEqual([[b, "B-001"], [a, "B-001"]]);
    expect(result.bugs[0]).toMatchObject({ reporter: { model: "synthetic/qualified-read/1" }, resolver: { actor_id: "resolver" }, original_severity: "high", assigned_to: "owner", tags: ["pipeline"], notes: [{ text: "Additional behavior." }], history: expect.any(Array) });
  });

  it("deduplicates found aliases by ledger and sequence while retaining both legacy B-001 findings", () => {
    bug(prefixed, "Prefixed finding");
    const result = getBugsByReference(db, { references: [ref(b, "b1"), ref(a, "001"), ref(b), ref(prefixed, " b-audit-1 "), ref(a, "1"), ref(prefixed, "B-AUDIT-001")], check_files: false });
    expect(result.errors).toEqual([]); expect(result.omitted).toEqual([]);
    expect(result.bugs.map(row => [row.ledger_id, row.bug_id])).toEqual([[b, "B-001"], [a, "B-001"], [prefixed, "B-AUDIT-001"]]);
  });

  it("reads closed ledgers, duplicate classifications, and optional projections without changing stored rows", () => {
    const duplicate = bug(a, "Duplicate finding"); editBug(db, { ledger_id: a, bug_id: duplicate, actor_id: "reviewer", ...duplicateEditArgs(db, a, duplicate, "B-001") });
    closeBug(db, { ledger_id: a, bug_id: "B-001", actor_id: "resolver", resolution: "already_fixed" });
    closeLedger(db, { ledger_id: a }); const before = state();
    const result = getBugsByReference(db, { references: [ref(a, duplicate), ref(b)], include_excerpts: false, include_notes: false, include_history: false, check_files: false });
    expect(result.bugs[0]).toMatchObject({ duplicate_of: { ledger_id: a, bug_id: "B-001" } }); expect(result.errors).toEqual([]);
    for (const row of result.bugs as RecordData[]) { expect(row).not.toHaveProperty("notes"); expect(row).not.toHaveProperty("history"); for (const location of row.locations) expect(location).not.toHaveProperty("excerpt"); }
    expect(state()).toEqual(before);
  });

  it("reports original missing, moved and wrong-ledger references explicitly without redirecting", () => {
    const moved = bug(prefixed, "Moving finding"); moveBug(db, { ledger_id: prefixed, bug_id: moved, target_ledger_id: a, expected_revision: 1, actor_id: "mover" });
    const missingLedger = ref("L-does-not-exist"), missingBug = ref(a, "B-999"), old = ref(prefixed, moved), wrong = ref(b, moved);
    const references = [missingLedger, ref(b), missingBug, old, wrong, missingLedger, missingBug, old, ref(a, moved)]; const before = state();
    const result = getBugsByReference(db, { references, check_files: false });
    expect(result.bugs.map(row => [row.ledger_id, row.bug_id])).toEqual([[b, "B-001"], [a, moved]]);
    expect(result.errors).toMatchObject([
      { ...missingLedger, code: "LEDGER_NOT_FOUND", field: "ledger_id", retry: "after_refresh", error: expect.any(String) },
      { ...missingBug, code: "BUG_NOT_FOUND", field: "bug_id", retry: "after_refresh", error: expect.any(String) },
      { ...old, code: "BUG_MOVED", field: "bug_id", retry: "after_refresh", current_ledger_id: a, current_bug_id: moved },
      { ...wrong, code: "BUG_WRONG_LEDGER", field: "ledger_id", retry: "after_refresh", current_ledger_id: a, current_bug_id: moved },
    ]); expect(result.errors).toHaveLength(4); expect(result.omitted).toEqual([]); expect(state()).toEqual(before);
  });

  it("deduplicates only identical failing input tuples and can return errors without valid bugs", () => {
    const result = getBugsByReference(db, { references: [ref(a, "B-999"), ref(a, "b999"), ref(a, "B-999"), ref("L-missing", "B-999"), ref("L-missing", "B-998")] });
    expect(result.bugs).toEqual([]); expect(result.omitted).toEqual([]);
    expect(result.errors.map(row => [row.ledger_id, row.bug_id])).toEqual([[a, "B-999"], [a, "b999"], ["L-missing", "B-999"], ["L-missing", "B-998"]]);
  });

  it("does not copy undeclared reference properties into a lookup error", () => {
    const input = { ...ref("L-missing"), private_marker: "must stay out of the DTO" };
    const result = getBugsByReference(db, { references: [input] }); expect(result.errors[0]).not.toHaveProperty("private_marker");
  });

  it("keeps one shared soft record budget and still returns lookup errors from the omitted tail", () => {
    bug(a, "A second finding"); bug(b, "B second finding");
    const references = [ref("L-missing"), ref(b, "b1"), ref(a, "b2"), ref(a, "B-999"), ref(b, "B-002"), ref(a), ref(a, "2")];
    const result = getBugsByReference(db, { references, max_chars: 1, check_files: false });
    expect(result.bugs.map(row => [row.ledger_id, row.bug_id])).toEqual([[b, "B-001"]]);
    expect(result.omitted).toEqual([ref(a, "B-002"), ref(b, "B-002"), ref(a)]);
    expect(result.errors.map(row => row.code)).toEqual(["LEDGER_NOT_FOUND", "BUG_NOT_FOUND"]); expect(JSON.stringify(result.bugs[0]).length).toBeGreaterThan(1);
  });

  it("uses the 40000 default across ledgers rather than once for each ledger", () => {
    for (const ledger_id of [a, b]) db.prepare("UPDATE bugs SET evidence=? WHERE ledger_id=?").run("x".repeat(22_000), ledger_id);
    const result = getBugsByReference(db, { references: [ref(a), ref(b)], check_files: false });
    expect(result.bugs).toHaveLength(1); expect(result.omitted).toEqual([ref(b)]); expect(JSON.stringify(result.bugs[0]).length).toBeLessThan(40_000);
  });

  it("uses rendered sizes after the lower bound and preserves canonical qualified omitted addresses", () => {
    const first = getBug(db, ref(a)), second = getBug(db, ref(b));
    const result = getBugsByReference(db, { references: [ref(a), ref(b, " b1 "), ref(a, "B-999")], max_chars: JSON.stringify(first).length + JSON.stringify(second).length - 1 });
    expect(result.bugs).toEqual([first]); expect(result.omitted).toEqual([ref(b)]); expect(result.errors).toMatchObject([{ code: "BUG_NOT_FOUND" }]);
  });

  it("does not load related payloads in the tail once the minimum record size cannot fit", () => {
    bug(a, "A second finding"); bug(b, "B second finding"); const prepare = db.prepare.bind(db), related: unknown[][] = [];
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (/FROM (bug_locations|bug_notes|edit_log) WHERE ledger_id = \? AND bug_seq = \?/.test(sql)) {
        const all = statement.all;
        statement.all = ((...params: unknown[]) => { related.push(params); return Reflect.apply(all, statement, params); }) as typeof statement.all;
      }
      return statement;
    });
    const result = getBugsByReference(db, { references: [ref(a), ref(b), ref(a, "B-002"), ref(b, "B-002")], max_chars: 1, include_history: true, check_files: false });
    expect(result.omitted).toEqual([ref(b), ref(a, "B-002"), ref(b, "B-002")]);
    expect(related).toContainEqual([a, 1]); expect(related).toContainEqual([b, 1]); expect(related.some(params => params[1] === 2)).toBe(false);
  });

  it("projects only identity and validated core JSON once the omitted tail is established", () => {
    const third = bug(a, "Wide omitted finding");
    db.prepare("UPDATE bugs SET title=?,evidence=?,code_path=?,invariant=?,failure=?,smallest_safe_fix=? WHERE ledger_id=? AND seq=2")
      .run(...Array.from({ length: 6 }, () => "x".repeat(40_000)), a);
    const prepare = db.prepare.bind(db), fullReads: unknown[][] = [], tailReads: { sql: string; params: unknown[] }[] = [];
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql), get = statement.get;
      if (sql === "SELECT * FROM bugs WHERE ledger_id = ? AND seq = ?" || sql.startsWith("SELECT seq,public_id,reproduction,categories,tags FROM bugs")) {
        statement.get = ((...params: unknown[]) => {
          if (sql.startsWith("SELECT *")) fullReads.push(params); else tailReads.push({ sql, params });
          return Reflect.apply(get, statement, params);
        }) as typeof statement.get;
      }
      return statement;
    });
    const result = getBugsByReference(db, { references: [ref(a), ref(b), ref(a, third), ref(a, third), ref(a, "B-999")], max_chars: 1, check_files: false });
    expect(result.bugs).toEqual([full(ref(a), false)]);
    expect(result.omitted).toEqual([ref(b), ref(a, third)]);
    expect(result.errors).toMatchObject([{ code: "BUG_NOT_FOUND", bug_id: "B-999" }]);
    expect(fullReads.filter(params => params[1] === 2)).toEqual([]);
    expect(tailReads).toContainEqual({ sql: "SELECT seq,public_id,reproduction,categories,tags FROM bugs WHERE ledger_id = ? AND seq = ?", params: [a, 2] });
  });

  it("reuses one prepared related-row reader per ledger within one database snapshot", () => {
    bug(a, "A second finding"); const prepare = vi.spyOn(db, "prepare");
    expect(getBugsByReference(db, { references: [ref(a), ref(a, "B-002"), ref(b)], check_files: false }).bugs).toHaveLength(3);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("FROM bug_locations WHERE"))).toHaveLength(2);
    expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT * FROM ledgers WHERE id = ?")).toHaveLength(2);
  });
});

describe("qualified read validation and fault handling", () => {
  it.each([undefined, null, {}, [], [null], [1], [{}], [{ bug_id: "B-001" }], [{ ledger_id: 7, bug_id: "B-001" }], [{ ledger_id: " ", bug_id: "B-001" }], [{ ledger_id: "L-missing", bug_id: 1 }]])("rejects invalid reference shape %j before accessing the database", references => {
    const prepare = vi.spyOn(db, "prepare");
    expect(() => getBugsByReference(db, { references } as unknown as Args)).toThrowError(expect.objectContaining({ code: "INVALID_REFERENCES" })); expect(prepare).not.toHaveBeenCalled();
  });

  it.each(["", "not a bug", "B-0", "B-\u00df-001", "B-A--B-001", "B-REVIEW-9007199254740992"])("rejects malformed bug reference %j for the whole call, even after a valid ref or under an unknown ledger", bug_id => {
    const prepare = vi.spyOn(db, "prepare");
    expect(() => getBugsByReference(db, { references: [ref(a), ref("L-missing", bug_id)] })).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID", field: "bug_id" })); expect(prepare).not.toHaveBeenCalled();
  });

  it("enforces the 100-input cap before deduplication and accepts exactly 100 duplicate references", () => {
    expect(getBugsByReference(db, { references: Array.from({ length: 100 }, () => ref(a)), check_files: false }).bugs).toHaveLength(1);
    const prepare = vi.spyOn(db, "prepare"); expect(() => getBugsByReference(db, { references: Array.from({ length: 101 }, () => ref(a)) })).toThrowError(expect.objectContaining({ code: "INVALID_REFERENCES" })); expect(prepare).not.toHaveBeenCalled();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid max_chars=%s before database reads", max_chars => {
    const prepare = vi.spyOn(db, "prepare"); expect(() => getBugsByReference(db, { references: [ref(a)], max_chars })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_CHARS", field: "max_chars" })); expect(prepare).not.toHaveBeenCalled();
  });

  it.each(["include_history", "include_excerpts", "include_notes", "check_files"] as const)("rejects a nonboolean %s rather than silently applying another projection", field => {
    expect(() => getBugsByReference(db, { references: [ref(a)], [field]: "false" } as unknown as Args)).toThrowError(expect.objectContaining({ code: "INVALID_FIELD", field }));
  });

  it("fails the whole call for a legacy short address that omits an existing bug's required prefix", () => {
    bug(prefixed, "Prefixed finding"); expect(() => getBugsByReference(db, { references: [ref(a), ref(prefixed)] })).toThrowError(expect.objectContaining({ code: "INVALID_BUG_ID", field: "bug_id" }));
  });

  it.each(["reproduction", "categories", "tags"] as const)("propagates malformed stored %s instead of downgrading it to a lookup error, including an omitted tail", field => {
    const third = bug(a, "A second finding"); db.prepare(`UPDATE bugs SET ${field}='not JSON' WHERE ledger_id=? AND seq=2`).run(a); const before = state();
    for (const max_chars of [1, 100_000]) expect(() => getBugsByReference(db, { references: [ref(b), ref(a), ref(a, third)], max_chars, check_files: false }))
      .toThrowError(expect.objectContaining({ code: field === "reproduction" ? "INVALID_JSON" : "INVALID_JSON_ARRAY", field })); expect(state()).toEqual(before);
  });

  it("propagates a native SQLite read error rather than returning already-built records as partial success", () => {
    const prepare = db.prepare.bind(db), before = state();
    vi.spyOn(db, "prepare").mockImplementation(sql => { if (sql.includes("FROM bug_notes WHERE")) throw new Database.SqliteError("injected read failure", "SQLITE_IOERR"); return prepare(sql); });
    expect(() => getBugsByReference(db, { references: [ref("L-missing"), ref(a)] })).toThrowError(expect.objectContaining({ code: "SQLITE_IOERR" })); vi.restoreAllMocks(); expect(state()).toEqual(before);
  });
});

describe("qualified reads separate database and filesystem views", () => {
  it("keeps a global metadata snapshot across a real second-connection move", () => {
    appendBugNote(db, { ledger_id: a, bug_id: "B-001", actor_id: "reader", text: "Must survive in the source snapshot." });
    writer = openDb(database); const expected = full(ref(a)), prepare = db.prepare.bind(db); let moved = false;
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (/\bSELECT\b/.test(sql)) expect(db.inTransaction).toBe(true);
      const statement = prepare(sql);
      if (sql === "SELECT * FROM bugs WHERE ledger_id = ? AND seq = ?") {
        const get = statement.get;
        statement.get = ((...params: unknown[]) => {
          const row = Reflect.apply(get, statement, params);
          if (!moved && params[0] === a) { moved = true; moveBug(writer!, { ledger_id: a, bug_id: "B-001", target_ledger_id: prefixed, expected_revision: 1, actor_id: "concurrent-writer" }); }
          return row;
        }) as typeof statement.get;
      }
      return statement;
    });
    const result = getBugsByReference(db, { references: [ref(a), ref(prefixed), ref(b)], include_history: true, check_files: false });
    expect(moved).toBe(true); expect(result.bugs[0]).toEqual(expected); expect(result.bugs.map(row => row.ledger_id)).toEqual([a, b]);
    expect(result.errors).toMatchObject([{ ledger_id: prefixed, bug_id: "B-001", code: "BUG_NOT_FOUND" }]); vi.restoreAllMocks();
    expect(getBugsByReference(db, { references: [ref(a), ref(prefixed)], check_files: false })).toMatchObject({ bugs: [{ ledger_id: prefixed, bug_id: "B-001", revision: 2 }], errors: [{ ledger_id: a, code: "BUG_MOVED" }] });
  });

  it("checks files after the snapshot and never reuses an app.ts hash or range cache across repositories", () => {
    writeFileSync(join(projectA, "app.ts"), "A changed\nA second\n"); const watch = watchFiles();
    try {
      const result = getBugsByReference(db, { references: [ref(a), ref(b)] }); const records = result.bugs as RecordData[];
      expect(records[0].locations[0]).toMatchObject({ drift: "drifted", file_changed: true, current_file_sha256: createHash("sha256").update("A changed\nA second\n").digest("hex") });
      expect(records[1].locations[0]).toMatchObject({ drift: "unchanged", file_changed: false, current_file_sha256: createHash("sha256").update("B first\nB second\n").digest("hex") });
      expect(watch.calls.filter(row => row.method === "readSync" && row.position === 0).map(row => row.path))
        .toEqual([join(projectA, "app.ts"), join(projectB, "app.ts")]);
    } finally { watch.restore(); }
  });

  it("returns requested stored payloads with no current-file I/O when check_files=false, even after both repositories disappear", () => {
    const expected = [full(ref(a)), full(ref(b))]; rmSync(projectA, { recursive: true }); rmSync(projectB, { recursive: true }); const watch = watchFiles();
    try {
      expect(getBugsByReference(db, { references: [ref(a), ref(b)], include_history: true, check_files: false })).toEqual({ bugs: expected, errors: [], omitted: [] }); expect(watch.calls).toEqual([]);
    } finally { watch.restore(); }
  });
});
