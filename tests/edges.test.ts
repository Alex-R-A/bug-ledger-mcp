import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger, findLedgers, getBug } from "../src/ops.js";
import { canonicalTags, normalizeEnum, parseBugId, LedgerError } from "../src/util.js";
import { detectDrift, EXCERPT_LINE_LIMIT, makeDriftCache, resolveAndCapture, validateAndCapture } from "../src/locations.js";

let db: Db;
let work: string;
let project: string;

const BUG_FIELDS = {
  title: "t", code_path: "c", invariant: "inv", failure: "f", evidence: "e",
  reproduction: { steps: ["s"], observed: "o", expected: "x" }, smallest_safe_fix: "fix",
  severity: "medium", confidence: "high", categories: ["logic_bug"], actor_id: "finder",
};

function makeLedger(): string {
  return createLedger(db, { project_key: "test_project", repo_path: project, name: "run" }).ledger_id as string;
}

function addAt(ledgerId: string, start: number, end?: number, file = "src/app.ts") {
  return addBug(db, { ledger_id: ledgerId, location: { path: file, start_line: start, end_line: end }, ...BUG_FIELDS });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-edge-"));
  project = join(work, "proj");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"));
  db = openDb(join(work, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("bug id parsing", () => {
  it("rejects malformed ids with an example in the error", () => {
    for (const bad of ["B--1", "x9", "", "B-", "B-1a", "1.5", "0", "-7"]) {
      try {
        parseBugId(bad);
        expect.unreachable(`should have rejected "${bad}"`);
      } catch (e) {
        expect(e).toBeInstanceOf(LedgerError);
        expect((e as LedgerError).example).toEqual({ bug_id: "B-007" });
      }
    }
  });

  it("accepts lenient forms", () => {
    expect(parseBugId("B-7")).toBe(7);
    expect(parseBugId("b7")).toBe(7);
    expect(parseBugId(" 0007 ")).toBe(7);
    expect(parseBugId("7")).toBe(7);
  });

  it("rejects ids above Number.MAX_SAFE_INTEGER instead of aliasing them", () => {
    expect(() => parseBugId("B-9007199254740993")).toThrowError(expect.objectContaining({
      code: "INVALID_BUG_ID",
      message: expect.stringContaining("Bug id is outside the supported safe-integer range"),
    }));
  });
});

describe("tag canonicalization", () => {
  it("rejects empty-normalized labels that filtering them out would silently hide", () => {
    for (const invalid of ["   ", "'", "\u2019"]) {
      expect(() => canonicalTags(["audit", invalid])).toThrowError(expect.objectContaining({
        code: "INVALID_TAG",
        message: expect.stringContaining("Invalid tag at index 1:"),
        field: "tags",
      }));
    }
  });

  it("preserves normalized sorting and deduplication for valid labels", () => {
    expect(canonicalTags(["Zebra", "alpha", "ALPHA", "beta-gamma"]))
      .toEqual(["alpha", "beta_gamma", "zebra"]);
  });
});

describe("enum normalization edges", () => {
  it("strips curly and straight apostrophes and mixes of separators", () => {
    expect(normalizeEnum("WON’T FIX")).toBe("wont_fix");
    expect(normalizeEnum("WON'T FIX")).toBe("wont_fix");
    expect(normalizeEnum("Super-High")).toBe("super_high");
    expect(normalizeEnum("  already   FIXED ")).toBe("already_fixed");
    expect(normalizeEnum("logic - bug")).toBe("logic_bug");
  });
});

describe("required-field shape rules", () => {
  it("rejects whitespace-only required claim fields, each named", () => {
    const l = makeLedger();
    for (const field of ["title", "code_path", "invariant", "failure", "evidence", "smallest_safe_fix"] as const) {
      expect(() => addBug(db, {
        ledger_id: l, location: { path: "src/app.ts", start_line: 1 },
        ...BUG_FIELDS, [field]: "   ",
      })).toThrowError(expect.objectContaining({
        code: "LEDGER_ERROR",
        message: `${field} is required and must be non-empty.`,
      }));
    }
  });

  it("deduplicates repeated categories case-insensitively", () => {
    const l = makeLedger();
    const id = addBug(db, {
      ledger_id: l, location: { path: "src/app.ts", start_line: 1 },
      ...BUG_FIELDS, categories: ["security", "Security", "SECURITY", "logic bug"],
    }).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { categories: string[] };
    // Stored in canonical (sorted) order so reordering the same set is not a spurious change.
    expect(bug.categories).toEqual(["logic_bug", "security"]);
  });
});

describe("error payload key precedence", () => {
  it("canonical keys win over a colliding extra, non-colliding extra survives", () => {
    const err = new LedgerError("boom", {
      code: "REAL_CODE",
      retry: "after_refresh",
      extra: { code: "SHOULD_NOT_WIN", current_revision: 7 },
    });
    const payload = err.toPayload();
    // extra is spread first, so a stray extra.code cannot overwrite the canonical code.
    expect(payload.code).toBe("REAL_CODE");
    expect(payload.error).toBe("boom");
    expect(payload.retry).toBe("after_refresh");
    expect(payload.current_revision).toBe(7);
  });
});

describe("snippet anchoring tolerance", () => {
  beforeEach(() => {
    // Both arithmetic lines use double spacing, so a single-space snippet
    // misses on exact match and exercises the normalized fallback.
    writeFileSync(join(project, "src/code.ts"), [
      "function compute(a, b) {",
      "    return a.price  *  b.qty;",
      "}",
      "const total = a.price  *  b.qty;",
    ].join("\n"));
  });

  it("anchors an exact snippet match unchanged", () => {
    const cap = resolveAndCapture(project, { path: "src/code.ts", snippet: "function compute(a, b) {" });
    expect(cap).toMatchObject({ path: "src/code.ts", start_line: 1, end_line: 1 });
  });

  it("anchors a snippet ending in a newline to its own line, not the next", () => {
    // A finder copying a line with its trailing line break must not have the
    // finding's end_line or excerpt pushed onto the following line.
    const cap = resolveAndCapture(project, { path: "src/code.ts", snippet: "function compute(a, b) {\n" });
    expect(cap).toMatchObject({ start_line: 1, end_line: 1 });
    expect(cap.excerpt).toBe("function compute(a, b) {");
  });

  it("spans a multi-line snippet by content lines, ignoring a trailing newline", () => {
    // L1 + L2 + trailing "\n": the newline terminates line 2, it does not extend to line 3.
    const cap = resolveAndCapture(project, {
      path: "src/code.ts",
      snippet: "function compute(a, b) {\n    return a.price  *  b.qty;\n",
    });
    expect(cap).toMatchObject({ start_line: 1, end_line: 2 });
  });

  it("spans a multi-line snippet without a trailing newline", () => {
    const cap = resolveAndCapture(project, {
      path: "src/code.ts",
      snippet: "function compute(a, b) {\n    return a.price  *  b.qty;",
    });
    expect(cap).toMatchObject({ start_line: 1, end_line: 2 });
  });

  it("anchors a single-line snippet despite whitespace differences", () => {
    // Finder wrote single spaces; exact indexOf misses, normalized hits line 2 only.
    const cap = resolveAndCapture(project, { path: "src/code.ts", snippet: "return a.price * b.qty;" });
    expect(cap).toMatchObject({ start_line: 2, end_line: 2 });
  });

  it("reports ambiguity when a normalized snippet matches several lines", () => {
    // Single-space "a.price * b.qty" matches neither line exactly but both after
    // whitespace normalization (lines 2 and 4).
    try {
      resolveAndCapture(project, { path: "src/code.ts", snippet: "a.price * b.qty" });
      expect.unreachable();
    } catch (error) {
      const payload = (error as LedgerError).toPayload();
      expect(payload.code).toBe("LOCATION_SNIPPET_AMBIGUOUS");
      expect(payload.candidate_lines).toEqual([2, 4]);
    }
  });

  it("returns nearest candidate lines when nothing matches", () => {
    try {
      resolveAndCapture(project, { path: "src/code.ts", snippet: "return a.cost times b.count" });
      expect.unreachable();
    } catch (error) {
      const payload = (error as LedgerError).toPayload() as { code: string; candidate_lines: number[] };
      expect(payload.code).toBe("LOCATION_SNIPPET_NOT_FOUND");
      // Lines sharing "return"/"a"/"b" rank ahead of the brace-only line.
      expect(payload.candidate_lines.length).toBeGreaterThan(0);
      expect(payload.candidate_lines).toContain(2);
    }
  });
});

describe("drift detection on truncated locations", () => {
  // A range wider than EXCERPT_LINE_LIMIT shows only its first 50 lines, but drift
  // hashes the FULL captured range, so a change or deletion anywhere past the
  // displayed head is detected instead of reading as unchanged.
  function captured() {
    const cap = validateAndCapture(project, { path: "src/app.ts", start_line: 1, end_line: 100 });
    expect(cap.truncated).toBe(true);
    return { path: cap.path, start_line: cap.start_line, end_line: cap.end_line, content_hash: cap.content_hash };
  }

  it("reports drifted when the tail of a truncated range is deleted but the head survives", () => {
    const loc = captured();
    expect(detectDrift(project, loc)).toBe("unchanged");
    // Shrink to 60 lines: the capped slice end (50) still fits, but end_line (100) no longer does.
    writeFileSync(join(project, "src/app.ts"), Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n"));
    expect(detectDrift(project, loc)).toBe("drifted");
  });

  it("still reports drifted when the file shrinks below the slice end", () => {
    const loc = captured();
    writeFileSync(join(project, "src/app.ts"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"));
    expect(detectDrift(project, loc)).toBe("drifted");
  });

  it("does not over-report when the full captured range survives a file growth", () => {
    const loc = captured();
    writeFileSync(join(project, "src/app.ts"), Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n"));
    expect(detectDrift(project, loc)).toBe("unchanged");
  });

  it("reports drifted when a truncated range's tail content changes while head and length survive", () => {
    const loc = captured();
    expect(detectDrift(project, loc)).toBe("unchanged");
    // Change line 75 (past the 50-line displayed head) but keep the file at 100 lines:
    // the full-range hash catches it where the head-only excerpt would have missed it.
    writeFileSync(join(project, "src/app.ts"),
      Array.from({ length: 100 }, (_, i) => (i === 74 ? "CHANGED" : `line ${i + 1}`)).join("\n"));
    expect(detectDrift(project, loc)).toBe("drifted");
  });
});

describe("UTF-8 source capture and drift", () => {
  it.each([
    ["isolated continuation byte", [0x41, 0x80, 0x42]],
    ["incomplete multibyte sequence", [0x41, 0xc3]],
    ["overlong sequence", [0xc0, 0xaf]],
  ])("captures %s but marks drift unavailable", (_name, bytes) => {
    writeFileSync(join(project, "src/app.ts"), Buffer.from(bytes));
    const captured = validateAndCapture(project, { path: "src/app.ts", start_line: 1 });
    expect(captured.excerpt).toContain("\ufffd");
    expect(detectDrift(project, captured)).toBe("unavailable");
    expect(validateAndCapture(project, { path: "src/app.ts", start_line: 1, metadata_only: true }))
      .toMatchObject({ path: "src/app.ts", start_line: 1, metadata_only: true });
  });

  it("preserves BOM and valid replacement characters when the full file is unchanged", () => {
    writeFileSync(join(project, "src/app.ts"), "\ufeffA\ufffdB\nsecond\n");
    const captured = validateAndCapture(project, { path: "src/app.ts", start_line: 1 });
    expect(captured.excerpt).toBe("\ufeffA\ufffdB");
    expect(detectDrift(project, captured)).toBe("unchanged");
    writeFileSync(join(project, "src/app.ts"), "\ufeffA\ufffdB\nchanged second\n");
    expect(detectDrift(project, captured)).toBe("unavailable");
    writeFileSync(join(project, "src/app.ts"), "\ufeffchanged\nsecond\n");
    expect(detectDrift(project, captured)).toBe("drifted");
  });
});

describe("drift cache", () => {
  function loc(start: number, end: number) {
    const c = validateAndCapture(project, { path: "src/app.ts", start_line: start, end_line: end });
    return { path: c.path, start_line: c.start_line, end_line: c.end_line, content_hash: c.content_hash };
  }

  it("a shared cache yields identical verdicts to per-call resolution", () => {
    const head = loc(1, 3);
    const tail = loc(90, 95);
    const cache = makeDriftCache();
    expect(detectDrift(project, head, cache)).toBe(detectDrift(project, head));
    expect(detectDrift(project, tail, cache)).toBe(detectDrift(project, tail));
    // Shrink the file below tail's range; a fresh cache must still agree with uncached.
    writeFileSync(join(project, "src/app.ts"), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"));
    const fresh = makeDriftCache();
    expect(detectDrift(project, tail, fresh)).toBe("drifted");
    expect(detectDrift(project, tail, fresh)).toBe("drifted"); // second call hits the cache, same verdict
    expect(detectDrift(project, head, fresh)).toBe(detectDrift(project, head));
  });

  it("caches a missing file", () => {
    const head = loc(1, 2);
    rmSync(join(project, "src/app.ts"));
    const cache = makeDriftCache();
    expect(detectDrift(project, head, cache)).toBe("file_missing");
    expect(detectDrift(project, head, cache)).toBe("file_missing");
  });
});

describe("addBug accepts pre-captured locations", () => {
  it("trusts a captured location without re-reading the file", () => {
    const l = makeLedger();
    const captured = validateAndCapture(project, { path: "src/app.ts", start_line: 3, end_line: 5 });
    rmSync(join(project, "src/app.ts")); // a raw location would now fail with FILE_MISSING
    const id = addBug(db, { ledger_id: l, location: captured, ...BUG_FIELDS }).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { excerpt: string; start_line: number }[] };
    expect(bug.locations[0].start_line).toBe(3);
    expect(bug.locations[0].excerpt).toBe("line 3\nline 4\nline 5");
  });
});

describe("location range edges", () => {
  it("rejects start greater than end and start zero", () => {
    const l = makeLedger();
    expect(() => addAt(l, 5, 3))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_RANGE_INVALID",
        field: "location",
        message: expect.stringContaining("end_line 3 precedes start_line 5"),
        retry: "after_refresh",
        extra: { current_line_count: 100 },
      }));
    expect(() => addAt(l, 0, 3))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_RANGE_INVALID",
        field: "location",
        message: expect.stringContaining("Line range 0-3 is out of bounds"),
      }));
  });

  it("accepts a range ending exactly at the file's last line", () => {
    const l = makeLedger();
    const id = addAt(l, 99, 100).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { excerpt: string }[] };
    expect(bug.locations[0].excerpt).toBe("line 99\nline 100");
  });

  it("stores the exact excerpt content for in-bounds ranges", () => {
    const l = makeLedger();
    const id = addAt(l, 3, 5).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { excerpt: string; truncated: boolean }[] };
    expect(bug.locations[0].excerpt).toBe("line 3\nline 4\nline 5");
    expect(bug.locations[0].truncated).toBe(false);
  });

  it("truncates at exactly the limit boundary: 50 lines whole, 51 truncated", () => {
    const l = makeLedger();
    const whole = addAt(l, 1, EXCERPT_LINE_LIMIT).bug_id as string;
    const over = addAt(l, 1, EXCERPT_LINE_LIMIT + 1).bug_id as string;
    const w = getBug(db, { ledger_id: l, bug_id: whole }) as { locations: { truncated: boolean; excerpt: string }[] };
    const o = getBug(db, { ledger_id: l, bug_id: over }) as { locations: { truncated: boolean; excerpt: string }[] };
    expect(w.locations[0].truncated).toBe(false);
    expect(w.locations[0].excerpt.endsWith("line 50")).toBe(true);
    expect(o.locations[0].truncated).toBe(true);
    expect(o.locations[0].excerpt).toMatch(/\[truncated: showing 50 of 51 lines\]/);
  });

  it("rejects absolute paths escaping the project via a sibling prefix", () => {
    const evil = join(work, "proj-evil");
    mkdirSync(evil, { recursive: true });
    writeFileSync(join(evil, "x.ts"), "a\nb");
    const l = makeLedger();
    expect(() => addBug(db, {
      ledger_id: l, location: { path: join(evil, "x.ts"), start_line: 1 }, ...BUG_FIELDS,
    })).toThrowError(expect.objectContaining({
      code: "LOCATION_OUTSIDE_PROJECT",
      message: expect.stringContaining("Path resolves outside the project root"),
    }));
  });

  it("rejects a project symlink whose target is outside the project", () => {
    const outside = join(work, "outside-secret.txt");
    writeFileSync(outside, "secret\n");
    symlinkSync(outside, join(project, "src/external-link.ts"));
    const l = makeLedger();
    expect(() => addBug(db, {
      ledger_id: l, location: { path: "src/external-link.ts", start_line: 1 }, ...BUG_FIELDS,
    })).toThrowError(expect.objectContaining({
      code: "LOCATION_OUTSIDE_PROJECT",
      message: expect.stringContaining("Path resolves outside the project root"),
    }));
  });

  it("canonicalizes an in-project symlink to the underlying file", () => {
    symlinkSync(join(project, "src/app.ts"), join(project, "src/app-link.ts"));
    const l = makeLedger();
    const id = addBug(db, {
      ledger_id: l, location: { path: "src/app-link.ts", start_line: 1 }, ...BUG_FIELDS,
    }).bug_id as string;
    const bug = getBug(db, { ledger_id: l, bug_id: id }) as { locations: { path: string }[] };
    expect(bug.locations[0].path).toBe("src/app.ts");
  });
});

describe("project path normalization", () => {
  it("reports public path field names and examples", () => {
    for (const [run, field] of [
      [() => createLedger(db, { project_key: "test_project", repo_path: "relative/project", name: "x" }), "repo_path"],
      [() => findLedgers(db, { dir: "relative/project" }), "dir"],
    ] as const) {
      try {
        run();
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(LedgerError);
        const payload = (error as LedgerError).toPayload() as { field: string; example: Record<string, string> };
        expect(payload.field).toBe(field);
        expect(Object.keys(payload.example)).toEqual([field]);
        expect((error as Error).message).toContain(`${field} must be absolute`);
      }
    }
  });

  it("trailing slashes are stripped at creation and discovery still matches", () => {
    const rec = createLedger(db, { project_key: "test_project", repo_path: project + "/", name: "x" }) as { project_key: string; repo_path: string };
    expect(rec.repo_path).toBe(realpathSync.native(project));
    expect((findLedgers(db, { dir: project + "/" }) as { total: number }).total).toBe(1);
  });

  it("dir '/' matches every project beneath root", () => {
    createLedger(db, { project_key: "test_project", repo_path: project, name: "rooted" });
    expect((findLedgers(db, { dir: "/" }) as { total: number }).total).toBe(1);
  });

  it("stores and discovers the physical project root through a symlink alias", () => {
    const alias = join(work, "project-alias");
    symlinkSync(project, alias);
    const created = createLedger(db, { project_key: "test_project", repo_path: alias, name: "aliased" }) as { project_key: string; repo_path: string };

    expect(created.repo_path).toBe(realpathSync.native(project));
    expect((findLedgers(db, { dir: alias }) as { total: number }).total).toBe(1);
    expect(() => createLedger(db, { project_key: "test_project", repo_path: project, name: "aliased" }))
      .toThrowError(expect.objectContaining({
        code: "LEDGER_NAME_TAKEN",
        message: expect.stringContaining("A ledger named \"aliased\" already exists for project"),
      }));
  });
});
