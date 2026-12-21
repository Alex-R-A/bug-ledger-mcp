import { afterEach, describe, expect, it } from "vitest";
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dedupeLocationAnchors,
  dedupeLocations,
  detectDrift,
  getCurrentFileHash,
  resolveAndCapture,
  SOURCE_FILE_LIMIT_BYTES,
  makeDriftCache,
  toProjectRelative,
  type FileReadCache,
  type LocationAnchorInput,
} from "../src/locations.js";
import { LedgerError, MAX_FIELD_CHARS } from "../src/util.js";
import { openDb } from "../src/db.js";
import { createLedger } from "../src/ops.js";

const workDirs: string[] = [];

function makeProject(content: string): { project: string; source: string } {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-locations-")));
  workDirs.push(work);
  const project = join(work, "project");
  const source = join(project, "src/source.ts");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(source, content);
  return { project, source };
}

function readsSource(path: unknown, source: string): boolean {
  if (typeof path !== "number") return false;
  const actual = fs.fstatSync(path, { bigint: true }), expected = fs.statSync(source, { bigint: true });
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

afterEach(() => {
  for (const work of workDirs.splice(0)) rmSync(work, { recursive: true, force: true });
});

describe("location capture cache", () => {
  it("preserves distinct hard-link paths when the shared file is unchanged", () => {
    const { project, source } = makeProject("first\nsecond\n");
    linkSync(source, join(project, "src/hard.ts"));
    const cache: FileReadCache = new Map();
    const first = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }, cache);
    const second = resolveAndCapture(project, { path: "src/hard.ts", start_line: 2 }, cache);
    expect(first.path).toBe("src/source.ts"); expect(second.path).toBe("src/hard.ts");
    expect(first.excerpt).toBe("first"); expect(second.excerpt).toBe("second");
    expect(first.file_hash).toBe(second.file_hash);
  });

  it("rejects changed hard links and changed paths after cache eviction", () => {
    const { project, source } = makeProject("old first\nold second\n");
    const alias = join(project, "src/hard.ts"), unrelated = join(project, "src/unrelated.ts");
    linkSync(source, alias); writeFileSync(unrelated, "other\n");
    const hardLinkCache: FileReadCache = new Map();
    resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }, hardLinkCache);
    writeFileSync(source, "new first\nnew second\n");
    expect(() => resolveAndCapture(project, { path: "src/hard.ts", start_line: 2 }, hardLinkCache))
      .toThrowError(expect.objectContaining({ code: "LOCATION_CHANGED_DURING_CAPTURE" }));
    const samePathCache: FileReadCache = new Map();
    resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }, samePathCache);
    resolveAndCapture(project, { path: "src/unrelated.ts", start_line: 1 }, samePathCache);
    writeFileSync(source, "later first\nlater second\n");
    expect(() => resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }, samePathCache))
      .toThrowError(expect.objectContaining({ code: "LOCATION_CHANGED_DURING_CAPTURE" }));
  });

  it("rejects a hard-link rewrite between captures through the compiled MCP without filing", () => {
    const { project, source } = makeProject("old first\nold second\n");
    linkSync(source, join(project, "src/hard.ts"));
    const database = join(project, "fixture.db"), db = openDb(database);
    const ledger_id = createLedger(db, { project_key: "capture", repo_path: project, name: "capture fixture" }).ledger_id;
    db.close();
    const hook = join(project, "capture-hook.mjs");
    writeFileSync(hook, `import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const path = process.env.LEDGER_TEST_CAPTURE_PATH;
      const expected = fs.statSync(path, { bigint: true });
      const original = fs.fstatSync;
      let observed = 0;
      fs.fstatSync = (...args) => {
        const result = Reflect.apply(original, fs, args);
        if (result.dev === expected.dev && result.ino === expected.ino && ++observed === 2) {
          fs.writeFileSync(path, "new first\\nnew second\\n");
        }
        return result;
      };
      syncBuiltinESMExports();`);
    const args = { ledger_id, request_id: "capture-race", title: "Hard-link race",
      location: { path: "src/source.ts", start_line: 1 }, additional_locations: [{ path: "src/hard.ts", start_line: 2 }],
      code_path: "fixture", invariant: "one version", failure: "changed source", evidence: "fixture",
      reproduction: { steps: ["Read the file."], observed: "changed", expected: "unchanged" },
      smallest_safe_fix: "Re-read the file.", severity: "low", confidence: "high", categories: ["logic_bug"],
      actor_id: "fixture", model: "synthetic/capture/1" };
    const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/mcp-call.mjs"), "report_bug", JSON.stringify(args)], {
      env: { ...process.env, HOME: project, LEDGER_DB: database, LEDGER_REQUIRE_EXISTING_DB: "1",
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(hook)}`, LEDGER_TEST_CAPTURE_PATH: source }, encoding: "utf8", timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ code: "LOCATION_CHANGED_DURING_CAPTURE" });
    expect(readFileSync(source, "utf8")).toBe("new first\nnew second\n");
    const verify = openDb(database, { initialize: false });
    try {
      for (const table of ["bugs", "bug_locations", "bug_events", "operation_receipts"]) {
        expect(verify.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
      }
    } finally { verify.close(); }
  });

  it("reuses one loaded physical file across submitted aliases", () => {
    const { project, source } = makeProject("header\nalpha\nbeta\ntail");
    const physical = realpathSync(source);
    symlinkSync(source, join(project, "src/alias.ts"));
    const cache: FileReadCache = new Map();
    const originalRead = fs.readSync;
    let reads = 0;
    fs.readSync = ((...args: unknown[]) => {
      if (args[4] === 0) reads++;
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();

    try {
      const first = resolveAndCapture(project, { path: "src/alias.ts", snippet: "alpha\nbeta" }, cache);
      const loaded = cache.get("src/alias.ts");
      expect(first).toMatchObject({ path: "src/source.ts", start_line: 2, end_line: 3 });
      expect(loaded?.lines).toEqual(["header", "alpha", "beta", "tail"]);
      expect(loaded?.matchLineStarts).toEqual([0, 7, 13, 18]);
      expect(cache.get(physical)).toBe(loaded);

      const second = resolveAndCapture(project, { path: "src/source.ts", snippet: "alpha\nbeta" }, cache);
      expect(second).toEqual(first);
      expect(cache.get("src/source.ts")).toBe(loaded);
      expect(reads).toBe(1);
    } finally {
      fs.readSync = originalRead;
      syncBuiltinESMExports();
    }
  });

  it("keeps multiline coordinates when a snippet ends with a newline", () => {
    const { project } = makeProject("zero\nalpha\nbeta\nomega\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", snippet: "alpha\nbeta\n" }, new Map());
    expect(captured).toMatchObject({ start_line: 2, end_line: 3, excerpt: "alpha\nbeta" });
  });

  it("anchors an LF multiline snippet inside a CRLF source file", () => {
    const { project } = makeProject("zero\r\nalpha\r\nbeta\r\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", snippet: "alpha\nbeta" });
    expect(captured).toMatchObject({ start_line: 2, end_line: 3, excerpt: "alpha\r\nbeta\r" });
  });

  it("rejects a line after a terminal newline but retains the empty-file anchor", () => {
    const { project, source } = makeProject("alpha\nbeta\n");
    expect(() => resolveAndCapture(project, { path: "src/source.ts", start_line: 3 }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_RANGE_INVALID",
        message: expect.stringContaining("Line range 3-3 is out of bounds for \"src/source.ts\""),
        extra: { current_line_count: 2 },
      }));

    writeFileSync(source, "");
    expect(resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }))
      .toMatchObject({ start_line: 1, end_line: 1, excerpt: "" });
  });

  it("caps the displayed excerpt while retaining the full-range hash", () => {
    const marker = `\n[truncated: excerpt capped at ${MAX_FIELD_CHARS} characters]`;
    const cut = MAX_FIELD_CHARS - marker.length;
    const fullLine = `${"x".repeat(cut - 1)}\u{1F600}${"y".repeat(100)}`;
    const { project } = makeProject(`${fullLine}\n`);
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    expect(captured.truncated).toBe(true);
    expect(captured.excerpt.endsWith(`x${marker}`)).toBe(true);
    expect(captured.excerpt.length).toBeLessThanOrEqual(MAX_FIELD_CHARS);
    expect(captured.content_hash).toBe(createHash("sha256").update(fullLine).digest("hex"));
  });

  it("does not backtrack truncation cut for non-surrogate-pair boundaries", () => {
    const marker = `\n[truncated: excerpt capped at ${MAX_FIELD_CHARS} characters]`;
    const cut = MAX_FIELD_CHARS - marker.length;
    const fullLine = `${"x".repeat(cut - 1)}\uD83Dy${"z".repeat(100)}`;
    const fixtureText = `${"x".repeat(10)}\n`;
    const { project } = makeProject(fixtureText);
    const originalToString = Buffer.prototype.toString;
    let decoded = 0;
    Buffer.prototype.toString = function (...args: Parameters<Buffer["toString"]>) {
      const text = Reflect.apply(originalToString, this, args);
      if (args[0] === "utf8" && text === fixtureText) { decoded++; return fullLine + "\n"; }
      return text;
    };

    try {
      const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
      const kept = captured.excerpt.slice(0, captured.excerpt.length - marker.length);
      expect(captured.truncated).toBe(true);
      expect(kept.charCodeAt(kept.length - 1)).toBe(0xd83d);
      expect(captured.excerpt.endsWith(marker)).toBe(true);
      expect(decoded).toBe(1);
    } finally {
      Buffer.prototype.toString = originalToString;
    }
  });

  it("rejects a source file before reading beyond the byte limit", () => {
    const { project, source } = makeProject("x");
    truncateSync(source, SOURCE_FILE_LIMIT_BYTES + 1);
    const originalRead = fs.readSync;
    fs.readSync = ((...args: unknown[]) => {
      if (readsSource(args[0], source)) throw new Error("oversized source was read");
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      expect(() => resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }))
        .toThrowError(expect.objectContaining({
          code: "LOCATION_SOURCE_TOO_LARGE",
          message: expect.stringContaining("Source file \"src/source.ts\" is"),
        }));
    } finally {
      fs.readSync = originalRead;
      syncBuiltinESMExports();
    }
  });
});

describe("whole-file checksums", () => {
  it("reads a legacy absolute anchor from the recorded file, not a prefixed lookalike", () => {
    const { project, source } = makeProject("first\nsecond\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1, end_line: 2 });
    const absolute = { ...captured, path: source };
    expect(detectDrift(project, absolute)).toBe("unchanged");
    expect(getCurrentFileHash(project, source)).toBe(captured.file_hash);
    const decoy = join(project, project, "src/source.ts");
    mkdirSync(join(project, project, "src"), { recursive: true });
    writeFileSync(decoy, "different\ncontent\n");
    expect(detectDrift(project, absolute)).toBe("unchanged");
    expect(getCurrentFileHash(project, source)).toBe(captured.file_hash);
    const outside = join(project, "..", "outside.ts");
    writeFileSync(outside, "first\nsecond\n");
    expect(detectDrift(project, { ...captured, path: outside })).toBe("unavailable");
  });
  it("captures raw bytes including CRLF and bytes outside the recorded range", () => {
    const bytes = Buffer.from([0x61, 0x0d, 0x0a, 0xff, 0x62, 0x0a]);
    const { project, source } = makeProject("");
    writeFileSync(source, bytes);
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    expect(captured.excerpt).toBe("a\r");
    expect(captured.file_hash).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(captured.file_hash).not.toBe(captured.content_hash);
    expect(getCurrentFileHash(project, "src/source.ts")).toBe(captured.file_hash);
  });

  it("distinguishes a whole-file change from unchanged captured lines", () => {
    const { project, source } = makeProject("anchor\nold tail\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    writeFileSync(source, "anchor\nnew tail\n");
    const cache = makeDriftCache();
    expect(detectDrift(project, captured, cache)).toBe("unchanged");
    expect(getCurrentFileHash(project, captured.path, cache)).not.toBe(captured.file_hash);
  });

  it("shares the first-read bytes between current digest and range drift", () => {
    const { project, source } = makeProject("anchor\ntail\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    const originalRead = fs.readSync;
    let reads = 0;
    fs.readSync = ((...args: unknown[]) => {
      if (args[4] === 0 && readsSource(args[0], source)) reads++;
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      const cache = makeDriftCache();
      expect(getCurrentFileHash(project, captured.path, cache)).toBe(captured.file_hash);
      writeFileSync(source, "changed anchor\ntail\n");
      expect(detectDrift(project, captured, cache)).toBe("unchanged");
      expect(getCurrentFileHash(project, captured.path, cache)).toBe(captured.file_hash);
      expect(reads).toBe(1);
      expect(getCurrentFileHash(project, captured.path, makeDriftCache())).not.toBe(captured.file_hash);
      expect(reads).toBe(2);
    } finally {
      fs.readSync = originalRead;
      syncBuiltinESMExports();
    }
  });

  it("captures the digest of an empty file and returns null for unavailable files", () => {
    const { project, source } = makeProject("");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    expect(captured.file_hash).toBe(createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
    rmSync(source);
    expect(getCurrentFileHash(project, captured.path)).toBeNull();
    expect(getCurrentFileHash(project, "src")).toBeNull();
    writeFileSync(source, "x");
    truncateSync(source, SOURCE_FILE_LIMIT_BYTES + 1);
    expect(getCurrentFileHash(project, captured.path)).toBeNull();
  });

  it("rejects capture and current digests if a file grows past the limit during its read", () => {
    const { project, source } = makeProject("short\n");
    const originalRead = fs.readSync;
    let supplied = 0;
    fs.readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      if (!readsSource(fd, source)) return originalRead(fd, buffer, offset, length, position);
      const count = Math.min(length, SOURCE_FILE_LIMIT_BYTES + 1 - position);
      buffer.fill(0x61, offset, offset + count);
      supplied += count;
      return count;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      expect(() => resolveAndCapture(project, { path: "src/source.ts", start_line: 1 }))
        .toThrowError(expect.objectContaining({ code: "LOCATION_SOURCE_TOO_LARGE" }));
      expect(getCurrentFileHash(project, "src/source.ts")).toBeNull();
      expect(supplied).toBe(2 * (SOURCE_FILE_LIMIT_BYTES + 1));
    } finally {
      fs.readSync = originalRead;
      syncBuiltinESMExports();
    }
  });
});

describe("source line endings and legacy range hashes", () => {
  it.each(["\n", "\r\n", "\r", "\u2028", "\u2029"])("matches Node line numbers and preserves excerpt bytes for separator %j", separator => {
    const statements = ["const first = 1;", "const second = 2;", 'throw new Error("fixture");'];
    const { project } = makeProject("unused\n"), source = join(project, "src", "script.cjs");
    const body = statements.join(separator) + separator; writeFileSync(source, body);
    const execution = spawnSync(process.execPath, [source], { encoding: "utf8" });
    expect(execution.status).not.toBe(0);
    expect(execution.stderr).toContain(`${source}:3`);
    const numeric = resolveAndCapture(project, { path: "src/script.cjs", start_line: 3 });
    const snippet = resolveAndCapture(project, { path: "src/script.cjs", snippet: statements[2] });
    expect(snippet).toEqual(numeric);
    expect(numeric).toMatchObject({ start_line: 3, end_line: 3 });
    const span = resolveAndCapture(project, { path: "src/script.cjs", start_line: 2, end_line: 3 });
    const terminal = separator === "\n" ? "" : separator === "\r\n" ? "\r" : separator;
    expect(span.excerpt).toBe(`${statements[1]}${separator}${statements[2]}${terminal}`);
    expect(detectDrift(project, numeric)).toBe("unchanged");
    writeFileSync(source, ["const first = 99;", ...statements.slice(1)].join(separator) + separator);
    expect(detectDrift(project, numeric)).toBe("unchanged");
    expect(getCurrentFileHash(project, "src/script.cjs")).not.toBe(numeric.file_hash);
  });

  it("recognizes unchanged legacy hashes and reports ambiguity after a file change", () => {
    const body = "first\nsecond\rthird\nlast", { project, source } = makeProject(body);
    const legacy = { path: "src/source.ts", start_line: 2, end_line: 2,
      content_hash: createHash("sha256").update("second\rthird").digest("hex"),
      file_hash: createHash("sha256").update(body).digest("hex") };
    expect(detectDrift(project, legacy)).toBe("unchanged");
    writeFileSync(source, "changed\nsecond\rthird\nlast");
    expect(detectDrift(project, legacy)).toBe("unavailable");
    writeFileSync(source, "changed\nsecond\raltered\nlast");
    expect(detectDrift(project, legacy)).toBe("drifted");
  });

  it("does not claim a legacy anchor is unchanged after an earlier line gains a bare CR", () => {
    const { project, source } = makeProject("first\nsecond\nlast");
    const legacy = resolveAndCapture(project, { path: "src/source.ts", start_line: 2 });
    writeFileSync(source, "first\rinserted\nsecond\nlast");
    expect(detectDrift(project, legacy)).toBe("unavailable");
  });

  it("keeps a new extended-line hash valid when other line endings become ordinary", () => {
    const { project, source } = makeProject("first\rsecond\nlast");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 3 });
    writeFileSync(source, "first\nsecond\nlast");
    expect(detectDrift(project, captured)).toBe("unchanged");
  });

  it.each(["\r", "\u2028", "\u2029"])("does not use the single-line fallback for a multiline snippet with %j", separator => {
    const { project } = makeProject("alpha beta\n");
    expect(() => resolveAndCapture(project, { path: "src/source.ts", snippet: `alpha${separator}beta` }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_SNIPPET_NOT_FOUND" }));
  });

  it("keeps real terminal blank lines and does not split Unicode separators in text files", () => {
    const { project, source } = makeProject("alpha\rbeta\n\n");
    expect(resolveAndCapture(project, { path: "src/source.ts", start_line: 3 }).excerpt).toBe("");
    expect(() => resolveAndCapture(project, { path: "src/source.ts", start_line: 4 }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_RANGE_INVALID" }));
    const plain = join(project, "src", "plain.txt"); writeFileSync(plain, "alpha\u2028beta");
    expect(resolveAndCapture(project, { path: "src/plain.txt", start_line: 1 }).excerpt).toBe("alpha\u2028beta");
    expect(() => resolveAndCapture(project, { path: "src/plain.txt", start_line: 2 }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_RANGE_INVALID" }));
    expect(readFileSync(source, "utf8")).toBe("alpha\rbeta\n\n");
  });

  it("preserves mixed separators across a multi-line captured range", () => {
    const body = "alpha\r\nbeta\rgamma\u2028delta\nlast", { project, source } = makeProject(body);
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1, end_line: 5 });
    expect(captured.excerpt).toBe(body);
    expect(detectDrift(project, captured)).toBe("unchanged");
    writeFileSync(source, body.replace("gamma", "changed"));
    expect(detectDrift(project, captured)).toBe("drifted");
  });
});

describe("exact snippet matching", () => {
  it.each([
    { content: "foo    + bar; foo    + bar;", snippet: "foo + bar", candidates: [1, 1] },
    { content: "foo    + bar;\nfoo    + bar;", snippet: "foo + bar", candidates: [1, 2] },
    { content: "a   a   a", snippet: "a a", candidates: [1, 1] },
  ])("rejects each repeated whitespace-normalized occurrence: %j", ({ content, snippet, candidates }) => {
    const { project } = makeProject(content);
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet });
      expect.unreachable("ambiguous normalized snippet must fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).toPayload()).toMatchObject({ code: "LOCATION_SNIPPET_AMBIGUOUS", candidate_lines: candidates });
    }
  });

  it("caps repeated normalized candidate lines while counting every occurrence", () => {
    const { project } = makeProject(Array(12).fill("foo    + bar").join("; "));
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet: "foo + bar" });
      expect.unreachable("ambiguous normalized snippet must fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).toPayload()).toMatchObject({ code: "LOCATION_SNIPPET_AMBIGUOUS", candidate_lines: Array(10).fill(1) });
      expect((error as Error).message).toContain("matched 12 locations");
    }
    const unique = makeProject("foo    + bar;\nother\n");
    expect(resolveAndCapture(unique.project, { path: "src/source.ts", snippet: "foo + bar" })).toMatchObject({ start_line: 1, end_line: 1 });
  });

  it("rejects an empty snippet anchor", () => {
    const { project } = makeProject("alpha\n");
    expect(() => resolveAndCapture(project, { path: "src/source.ts", snippet: "" }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_SNIPPET_EMPTY",
        message: "location.snippet must be non-empty.",
      }));
  });

  it("rejects overlapping occurrences as ambiguous", () => {
    const { project } = makeProject("aaaa");
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet: "aaa" });
      expect.unreachable("overlapping matches must be ambiguous");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      const payload = (error as LedgerError).toPayload();
      expect(payload.code).toBe("LOCATION_SNIPPET_AMBIGUOUS");
      expect(payload.error).toMatch(/matched 2 locations/);
      expect(payload.candidate_lines).toEqual([1, 1]);
    }
  });

  it("recommends nearby lines when a snippet is not found", () => {
    const { project } = makeProject("const a = 1;\nconst b = 2;\n");
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet: "const value" });
      expect.unreachable("non-matching snippet should fail and report candidates");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      const payload = (error as LedgerError).toPayload();
      expect(payload.code).toBe("LOCATION_SNIPPET_NOT_FOUND");
      expect(payload).toMatchObject({ candidate_lines: [1, 2] });
    }
  });

  it("suggests no nearest candidates for whitespace-only snippets", () => {
    const { project } = makeProject("alpha\nbeta\n");
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet: "   \n   " });
      expect.unreachable("whitespace-only snippets should not match");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).toPayload()).toMatchObject({
        code: "LOCATION_SNIPPET_NOT_FOUND",
        candidate_lines: [],
      });
    }
  });

  it("ranks nearest fallback candidates by overlap then line number and caps at 5", () => {
    const lines = [
      "alpha beta code",
      "alpha beta core",
      "code alpha beta",
      "alpha beta delta",
      "alpha beta epsilon",
      "alpha gamma",
      "beta gamma",
      "alpha beta tail",
    ];
    const { project } = makeProject(lines.join("\n"));
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet: " alpha  beta \n" });
      expect.unreachable("non-matching multiline snippet should report nearest candidates");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      const payload = (error as LedgerError).toPayload() as { candidate_lines: number[] };
      expect(payload).toMatchObject({
        code: "LOCATION_SNIPPET_NOT_FOUND",
        candidate_lines: [1, 2, 3, 4, 5],
      });
      expect(payload.candidate_lines).toHaveLength(5);
    }
  });

  it("caps ambiguous snippet candidates at 10 positions", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i} contains the target token`).concat("target token");
    const { project } = makeProject(lines.join("\n"));
    try {
      resolveAndCapture(project, { path: "src/source.ts", snippet: "target token" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      const payload = (error as LedgerError).toPayload();
      expect(payload).toMatchObject({
        code: "LOCATION_SNIPPET_AMBIGUOUS",
        candidate_lines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      });
      expect(payload.candidate_lines).toHaveLength(10);
    }
  });

  it("treats a line-ending-only rewrite as drift", () => {
    const { project, source } = makeProject("alpha\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    writeFileSync(source, "alpha\r\n");
    expect(detectDrift(project, captured)).toBe("drifted");
  });

  it("avoids splitting surrogate pairs when capping a long excerpt", () => {
    const marker = `\n[truncated: excerpt capped at ${MAX_FIELD_CHARS} characters]`;
    const cut = MAX_FIELD_CHARS - marker.length;
    const repeatedLine = `${"x".repeat(cut - 1)}\u{D83D}\u{DE00}${"x".repeat(100)}`;
    const { project } = makeProject(`${repeatedLine}\n`);
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 1 });
    const kept = captured.excerpt.slice(0, captured.excerpt.length - marker.length);
    expect(captured.truncated).toBe(true);
    expect(kept.charCodeAt(kept.length - 1)).not.toBe(0xd83d);
    expect(kept.endsWith("x")).toBe(true);
    expect(captured.excerpt.endsWith(marker)).toBe(true);
  });

  it("reports drifted for line-range truncation after file shrink", () => {
    const { project, source } = makeProject("alpha\nbeta\n");
    const captured = resolveAndCapture(project, { path: "src/source.ts", start_line: 2, end_line: 2 });
    writeFileSync(source, "alpha\n");
    expect(detectDrift(project, captured)).toBe("drifted");
  });

  it("treats drift as unavailable when content_hash is absent", () => {
    const { project } = makeProject("alpha\n");
    expect(detectDrift(project, {
      path: "src/source.ts",
      start_line: 1,
      end_line: 1,
      content_hash: null,
    })).toBe("unavailable");
  });

  it("marks missing drift as unavailable when source is above the size limit", () => {
    const { project, source } = makeProject("alpha\n");
    truncateSync(source, SOURCE_FILE_LIMIT_BYTES + 1);

    expect(detectDrift(
      project,
      {
        path: "src/source.ts",
        start_line: 1,
        end_line: 1,
        content_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
      makeDriftCache(),
    )).toBe("unavailable");
  });

  it("returns unavailable when drift resolution hits a filesystem error", () => {
    const { project } = makeProject("alpha\n");
    mkdirSync(join(project, "src/broken.ts"), { recursive: true });

    expect(detectDrift(
      project,
      {
        path: "src/broken.ts",
        start_line: 1,
        end_line: 1,
        content_hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      makeDriftCache(),
    )).toBe("unavailable");
  });

  it("returns unavailable when path normalization throws while resolving drift lines", () => {
    const { project } = makeProject("alpha\n");
    const realpathNative = fs.realpathSync.native;
    try {
      fs.realpathSync.native = ((path: string) => {
        if (path === join(project, "src/source.ts")) {
          const error = new Error("boom") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        return realpathNative(path);
      }) as typeof realpathNative;

      expect(detectDrift(
        project,
        {
          path: "src/source.ts",
          start_line: 1,
          end_line: 1,
          content_hash: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        },
        makeDriftCache(),
      )).toBe("unavailable");
    } finally {
      fs.realpathSync.native = realpathNative;
    }
  });
});

describe("submitted anchor deduplication", () => {
  it("preserves first occurrences and treats an omitted single-line end as explicit", () => {
    const line = { path: "src/source.ts", start_line: 2 };
    const snippet = { path: "src/source.ts", snippet: "alpha" };
    const anchors: LocationAnchorInput[] = [
      line,
      { path: "src/source.ts", start_line: 2, end_line: 2 },
      snippet,
      { ...snippet },
      { path: "src/source.ts", start_line: 2, end_line: 3 },
    ];

    expect(dedupeLocationAnchors(anchors)).toEqual([
      line,
      snippet,
      { path: "src/source.ts", start_line: 2, end_line: 3 },
    ]);
  });
});

describe("stored-location deduplication", () => {
  it("deduplicates duplicate path/line ranges and preserves the first instance", () => {
    const locs = [
      { path: "src/source.ts", start_line: 2, end_line: 3 },
      { path: "src/source.ts", start_line: 2, end_line: 3 },
      { path: "src/source.ts", start_line: 1, end_line: 1 },
      { path: "src/source.ts", start_line: 1, end_line: 1 },
    ];
    expect(dedupeLocations(locs)).toEqual([
      { path: "src/source.ts", start_line: 2, end_line: 3 },
      { path: "src/source.ts", start_line: 1, end_line: 1 },
    ]);
  });
});

describe("physical project-relative identity", () => {
  it("maps an existing in-project symlink to the physical file", () => {
    const { project, source } = makeProject("alpha\n");
    symlinkSync(source, join(project, "src/alias.ts"));

    expect(toProjectRelative(project, "src/alias.ts", { mustExistAsFile: true }))
      .toBe("src/source.ts");
    expect(toProjectRelative(project, "src/alias.ts"))
      .toBe("src/source.ts");
  });

  it("uses the on-disk spelling when the volume accepts a case alias", () => {
    const { project } = makeProject("alpha\n");
    const alias = join(project, "SRC/SOURCE.TS");
    if (!existsSync(alias)) return;

    expect(toProjectRelative(project, alias)).toBe("src/source.ts");
  });

  it("rejects a lexical in-project path whose physical target escapes", () => {
    const { project } = makeProject("alpha\n");
    const outside = join(project, "..", "outside.ts");
    writeFileSync(outside, "outside\n");
    symlinkSync(outside, join(project, "src/escape.ts"));

    expect(() => toProjectRelative(project, "src/escape.ts"))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_OUTSIDE_PROJECT",
        extra: { repo_path: project },
        example: { path: "src/example.ts" },
      }));
  });

  it("accepts an existing outside alias when its physical target is inside", () => {
    const { project, source } = makeProject("alpha\n");
    const inbound = join(project, "..", "inbound.ts");
    symlinkSync(source, inbound);

    expect(toProjectRelative(project, inbound)).toBe("src/source.ts");
  });

  it("keeps only the exact normalized spelling after a file is deleted", () => {
    const { project, source } = makeProject("alpha\n");
    expect(toProjectRelative(project, "src/./source.ts")).toBe("src/source.ts");

    rmSync(source);
    expect(toProjectRelative(project, "src/./source.ts")).toBe("src/source.ts");
    expect(toProjectRelative(project, "SRC/SOURCE.TS")).toBe("SRC/SOURCE.TS");
    expect(() => toProjectRelative(project, "src/source.ts", { mustExistAsFile: true }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_FILE_MISSING",
        message: expect.stringContaining("File does not exist under the project:"),
      }));
  });

  it("rejects directories when a file is required", () => {
    const { project } = makeProject("alpha\n");
    expect(() => toProjectRelative(project, "src", { mustExistAsFile: true }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_NOT_FILE",
        message: expect.stringContaining("Path is not a file:"),
      }));
  });

  it("requires allowProjectRoot for root paths", () => {
    const { project } = makeProject("alpha\n");
    expect(() => toProjectRelative(project, project)).toThrowError(expect.objectContaining({
      code: "LOCATION_OUTSIDE_PROJECT",
      message: expect.stringMatching(/Path (resolves outside the project root|is not a file under the project root)/),
    }));
    expect(toProjectRelative(project, project, { allowProjectRoot: true })).toBe("");
  });

  it("treats a deleted root as an outside-project path when allowProjectRoot is false", () => {
    const { project } = makeProject("alpha\n");
    rmSync(project, { recursive: true, force: true });
    expect(() => toProjectRelative(project, project)).toThrowError(expect.objectContaining({
      code: "LOCATION_OUTSIDE_PROJECT",
      message: expect.stringMatching(/Path (resolves outside the project root|is not a file under the project root)/),
    }));
    expect(toProjectRelative(project, project, { allowProjectRoot: true })).toBe("");
  });

  it("returns lexical spelling for missing non-root paths when existence is not required", () => {
    const { project } = makeProject("alpha\n");
    expect(toProjectRelative(project, "src/ghost.ts")).toBe("src/ghost.ts");
    expect(toProjectRelative(project, "./src/ghost.ts")).toBe("src/ghost.ts");
    expect(toProjectRelative(project, join(project, "src/ghost.ts"))).toBe("src/ghost.ts");
  });

  it("rejects missing paths that are lexically outside the project root", () => {
    const { project } = makeProject("alpha\n");
    expect(() => toProjectRelative(project, "../outside.ts")).toThrowError(expect.objectContaining({
      code: "LOCATION_OUTSIDE_PROJECT",
      message: expect.stringMatching(/Path (resolves outside the project root|is not a file under the project root)/),
    }));
    expect(() => toProjectRelative(project, join(project, "..", "outside.ts"))).toThrowError(
      expect.objectContaining({
        code: "LOCATION_OUTSIDE_PROJECT",
        message: expect.stringMatching(/Path (resolves outside the project root|is not a file under the project root)/),
      }),
    );
  });

  it("reports unavailable drift for directory paths", () => {
    const { project } = makeProject("alpha\n");
    expect(detectDrift(project, {
      path: "src",
      start_line: 1,
      end_line: 1,
      content_hash: "00000000000000000000000000000000000000000000000000000000000000000000",
    })).toBe("unavailable");
  });
});
