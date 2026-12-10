import { afterEach, describe, expect, it } from "vitest";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAndCapture, validateAndCapture, type FileReadCache } from "../src/locations.js";

const workDirs: string[] = [];

function fixture(content: string): { project: string; source: string } {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-efficiency-location-test-")));
  workDirs.push(work);
  const project = join(work, "project");
  mkdirSync(project);
  const source = join(project, "source.ts");
  writeFileSync(source, content);
  return { project, source };
}

afterEach(() => {
  for (const work of workDirs.splice(0)) rmSync(work, { recursive: true, force: true });
});

describe("lazy snippet matching index", () => {
  it.each(["\n", "\r\n"])("does not normalize or index numeric anchors with separator %j", separator => {
    const content = ["header", "alpha", "beta", "tail", ""].join(separator);
    const { project } = fixture(content);
    const cache: FileReadCache = new Map();
    const first = validateAndCapture(project, { path: "source.ts", start_line: 2, end_line: 3 }, cache);
    const loaded = cache.get("source.ts")!;
    expect(loaded.matchLineStarts).toBeUndefined();
    expect(loaded.matchContent).toBe(content);
    expect(resolveAndCapture(project, { path: "source.ts", start_line: 2, end_line: 3 }, cache)).toEqual(first);
    expect(loaded.matchLineStarts).toBeUndefined();

    expect(resolveAndCapture(project, { path: "source.ts", snippet: "alpha\nbeta\n" }, cache)).toEqual(first);
    expect(loaded.matchContent).toBe("header\nalpha\nbeta\ntail\n");
    expect(loaded.matchLineStarts).toEqual([0, 7, 13, 18, 23]);
    const index = loaded.matchLineStarts;
    resolveAndCapture(project, { path: "source.ts", snippet: "tail\n" }, cache);
    expect(loaded.matchLineStarts).toBe(index);
    expect(validateAndCapture(project, { path: "source.ts", start_line: 2, end_line: 3 }, cache)).toEqual(first);
  });

  it.each([
    { content: "prefix\nalpha\nbeta", snippet: "alpha\nbeta", excerpt: "alpha\nbeta" },
    { content: "prefix\nalpha\nbeta\n", snippet: "alpha\nbeta\n", excerpt: "alpha\nbeta" },
    { content: "prefix\r\nalpha\r\nbeta", snippet: "alpha\nbeta", excerpt: "alpha\r\nbeta" },
    { content: "prefix\r\nalpha\r\nbeta\r\n", snippet: "alpha\r\nbeta\r\n", excerpt: "alpha\r\nbeta\r" },
  ])("preserves terminal-newline coordinates after a line capture: %j", ({ content, snippet, excerpt }) => {
    const { project } = fixture(content);
    const cache: FileReadCache = new Map();
    const first = validateAndCapture(project, { path: "source.ts", start_line: 2, end_line: 3 }, cache);
    expect(cache.get("source.ts")!.matchLineStarts).toBeUndefined();
    const captured = resolveAndCapture(project, { path: "source.ts", snippet }, cache);
    expect(captured).toEqual(first);
    expect(captured).toMatchObject({ start_line: 2, end_line: 3, excerpt });
  });

  it("shares lazy initialization across aliases without rereading a changed active file", () => {
    const { project, source } = fixture("header\r\nalpha\r\nbeta\r\n");
    symlinkSync(source, join(project, "alias.ts"));
    const cache: FileReadCache = new Map();
    const originalRead = fs.readSync;
    const sourceStat = fs.statSync(source, { bigint: true });
    let reads = 0;
    fs.readSync = ((...args: unknown[]) => {
      const actual = typeof args[0] === "number" ? fs.fstatSync(args[0], { bigint: true }) : undefined;
      if (args[4] === 0 && actual?.dev === sourceStat.dev && actual?.ino === sourceStat.ino) reads++;
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      const first = validateAndCapture(project, { path: "source.ts", start_line: 2, end_line: 3 }, cache);
      const loaded = cache.get("source.ts")!;
      expect(loaded.matchLineStarts).toBeUndefined();
      writeFileSync(source, "completely changed\n");
      expect(resolveAndCapture(project, { path: "alias.ts", snippet: "alpha\nbeta\n" }, cache)).toEqual(first);
      expect(cache.get("alias.ts")).toBe(loaded);
      expect(new Set(cache.values()).size).toBe(1);
      const index = loaded.matchLineStarts;
      expect(index).toBeDefined();
      expect(resolveAndCapture(project, { path: "source.ts", snippet: "alpha\nbeta" }, cache)).toEqual(first);
      expect(loaded.matchLineStarts).toBe(index);
      expect(reads).toBe(1);
    } finally {
      fs.readSync = originalRead;
      syncBuiltinESMExports();
    }
  });

  it("keeps an empty line-only file unindexed and preserves its snippet-not-found error", () => {
    const { project } = fixture("");
    const cache: FileReadCache = new Map();
    expect(validateAndCapture(project, { path: "source.ts", start_line: 1 }, cache).excerpt).toBe("");
    expect(cache.get("source.ts")!.matchLineStarts).toBeUndefined();
    expect(() => resolveAndCapture(project, { path: "source.ts", snippet: "missing" }, cache))
      .toThrowError(expect.objectContaining({ code: "LOCATION_SNIPPET_NOT_FOUND", extra: { candidate_lines: [] } }));
    expect(cache.get("source.ts")!.matchLineStarts).toEqual([0]);
  });
});

describe("nearest snippet candidate selection", () => {
  it.each([
    {
      name: "keeps the first five of more than five equal scores",
      lines: Array.from({ length: 9 }, () => "alpha"),
      snippet: "alpha\nmissing",
      candidates: [1, 2, 3, 4, 5],
    },
    {
      name: "counts repeated source tokens while deduplicating requested tokens",
      lines: ["alpha", "beta beta", "alpha beta", "alpha alpha alpha", "unrelated"],
      snippet: "alpha alpha alpha beta\nmissing",
      candidates: [4, 2, 3, 1],
    },
    {
      name: "replaces early candidates with higher scores near the end",
      lines: ["alpha", "alpha", "alpha", "alpha", "alpha", "alpha", "alpha beta gamma", "beta gamma", "alpha beta gamma delta"],
      snippet: "alpha beta gamma delta\nmissing",
      candidates: [9, 7, 8, 1, 2],
    },
    {
      name: "excludes every line when no requested token overlaps",
      lines: ["alpha", "beta beta", "gamma"],
      snippet: "absent\nmissing",
      candidates: [],
    },
  ])("$name", ({ lines, snippet, candidates }) => {
    const { project } = fixture(lines.join("\n"));
    expect(() => resolveAndCapture(project, { path: "source.ts", snippet }))
      .toThrowError(expect.objectContaining({
        code: "LOCATION_SNIPPET_NOT_FOUND",
        extra: { candidate_lines: candidates },
      }));
  });
});
