import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs, { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { addBug, createLedger } from "../src/ops.js";
import { reportBug } from "../src/workflow.js";
import { clearDriftFileBodies, detectDrift, getCurrentFileHash, makeDriftCache, resolveAndCapture, validateAndCapture, type FileReadCache } from "../src/locations.js";

let work: string, project: string, db: Db, ledgerId: string;
let client: Client | undefined;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-audit-location-cache-")));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "first\nsecond\nthird\n");
  db = openDb(join(work, "ledger.db"));
  ledgerId = createLedger(db, { project_key: "cache-audit", repo_path: project, name: "fixture" }).ledger_id;
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; db.close(); rmSync(work, { recursive: true, force: true }); }
});

function reportArgs(ledger_id: string) {
  return {
    ledger_id, title: "bounded source fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "bounded source bodies", failure: "retained file bodies", evidence: "fixture",
    reproduction: { steps: ["Read the files."], observed: "retained bodies", expected: "bounded retention" },
    smallest_safe_fix: "Release unused bodies.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "fixture", model: "synthetic/cache-audit/1",
  };
}

async function sdkCall<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const response = await client!.callTool({ name, arguments: args }, undefined, { timeout: 20_000 });
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  expect(response.structuredContent).toBeDefined();
  return response.structuredContent as T;
}

describe("direct location coordinates", () => {
  it.each([
    { start_line: 1.5, end_line: 2 }, { start_line: 1, end_line: 2.5 },
    { start_line: Number.NaN }, { start_line: Number.POSITIVE_INFINITY },
    { start_line: 0 }, { start_line: -1 }, { start_line: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects invalid coordinates before storing a report: %j", location => {
    const before = ["bugs", "bug_locations", "bug_events", "edit_log"]
      .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    expect(() => addBug(db, {
      ledger_id: ledgerId, title: "coordinate fixture", location: { path: "app.ts", ...location },
      code_path: "fixture", invariant: "integer anchors", failure: "fractional anchor", evidence: "fixture",
      reproduction: { steps: ["Read the file."], observed: "invalid anchor", expected: "rejection" },
      smallest_safe_fix: "Reject invalid coordinates.", severity: "low", confidence: "high",
      categories: ["logic_bug"], actor_id: "fixture", model: "synthetic/cache-audit/1",
    })).toThrowError(expect.objectContaining({ code: "LOCATION_RANGE_INVALID", field: "location" }));
    expect(["bugs", "bug_locations", "bug_events", "edit_log"]
      .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())).toEqual(before);
  });

  it("keeps valid first/last integer lines", () => {
    expect(validateAndCapture(project, { path: "app.ts", start_line: 1, end_line: 3 }))
      .toMatchObject({ start_line: 1, end_line: 3, excerpt: "first\nsecond\nthird" });
    expect(validateAndCapture(project, { path: "app.ts", start_line: 3 }))
      .toMatchObject({ start_line: 3, end_line: 3, excerpt: "third" });
  });
});

describe("absent captured range hashes", () => {
  it.each(["", null])("cannot establish drift with hash %j", content_hash => {
    const anchor = { path: "app.ts", start_line: 1, end_line: 1, content_hash };
    expect(detectDrift(project, anchor)).toBe("unavailable");
    writeFileSync(join(project, "app.ts"), "changed\nsecond\nthird\n");
    expect(detectDrift(project, anchor)).toBe("unavailable");
  });

  it("still distinguishes unchanged and changed files when a real hash exists", () => {
    const anchor = resolveAndCapture(project, { path: "app.ts", start_line: 1 });
    expect(detectDrift(project, anchor)).toBe("unchanged");
    writeFileSync(join(project, "app.ts"), "changed\nsecond\nthird\n");
    expect(detectDrift(project, anchor)).toBe("drifted");
  });
});

describe("bounded source body retention", () => {
  it("reuses active physical aliases and rereads an unchanged evicted capture", () => {
    writeFileSync(join(project, "other.ts"), "other\n");
    symlinkSync(join(project, "app.ts"), join(project, "alias.ts"));
    const cache: FileReadCache = new Map();
    const first = resolveAndCapture(project, { path: "app.ts", start_line: 1 }, cache);
    const loaded = cache.get("app.ts");
    expect(resolveAndCapture(project, { path: "alias.ts", start_line: 1 }, cache)).toEqual(first);
    expect(cache.get("alias.ts")).toBe(loaded);
    resolveAndCapture(project, { path: "other.ts", start_line: 1 }, cache);
    expect(cache.has("app.ts")).toBe(false);
    expect(new Set(cache.values()).size).toBe(1);
    expect(resolveAndCapture(project, { path: "alias.ts", start_line: 1 }, cache)).toEqual(first);
  });

  it("rejects a changed capture reread before inserting any report rows", () => {
    const other = join(project, "other.ts");
    writeFileSync(other, "other\n");
    const otherStat = fs.statSync(other, { bigint: true });
    const originalRead = fs.readSync;
    fs.readSync = ((...args: unknown[]) => {
      const value = Reflect.apply(originalRead, fs, args);
      const actual = typeof args[0] === "number" ? fs.fstatSync(args[0], { bigint: true }) : undefined;
      if (args[4] === 0 && actual?.dev === otherStat.dev && actual?.ino === otherStat.ino) {
        writeFileSync(join(project, "app.ts"), "changed first\nchanged second\n");
      }
      return value;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      expect(() => reportBug(db, {
        ...reportArgs(ledgerId),
        additional_locations: [{ path: "other.ts", start_line: 1 }, { path: "app.ts", start_line: 2 }],
      })).toThrowError(expect.objectContaining({ code: "LOCATION_CHANGED_DURING_CAPTURE", retry: "after_refresh" }));
      for (const table of ["bugs", "bug_locations", "bug_events", "edit_log"]) {
        expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
    } finally { fs.readSync = originalRead; syncBuiltinESMExports(); }
  });

  it("keeps first-read hashes and marks changed evicted drift ranges unavailable", () => {
    writeFileSync(join(project, "other.ts"), "other\n");
    const first = resolveAndCapture(project, { path: "app.ts", start_line: 1 });
    const other = resolveAndCapture(project, { path: "other.ts", start_line: 1 });
    const cache = makeDriftCache();
    expect(detectDrift(project, first, cache)).toBe("unchanged");
    expect(detectDrift(project, other, cache)).toBe("unchanged");
    expect(cache.files.has(first.path)).toBe(false);
    expect(detectDrift(project, first, cache)).toBe("unchanged");
    expect(detectDrift(project, other, cache)).toBe("unchanged");
    writeFileSync(join(project, "app.ts"), "changed\nsecond\nthird\n");
    expect(detectDrift(project, first, cache)).toBe("unavailable");
    expect(getCurrentFileHash(project, first.path, cache)).toBe(first.file_hash);
    clearDriftFileBodies(cache);
    expect(cache.files.get(first.path)).toBe("unavailable");
    expect(cache.files.has(other.path)).toBe(false);
    expect(getCurrentFileHash(project, other.path, cache)).toBe(other.file_hash);
  });

  it("shares one physical drift body across aliases", () => {
    symlinkSync(join(project, "app.ts"), join(project, "alias.ts"));
    const first = resolveAndCapture(project, { path: "app.ts", start_line: 1 });
    const cache = makeDriftCache(), originalRead = fs.readSync;
    let reads = 0;
    fs.readSync = ((...args: unknown[]) => {
      if (args[4] === 0) reads++;
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      expect(detectDrift(project, { ...first, path: "alias.ts" }, cache)).toBe("unchanged");
      expect(detectDrift(project, first, cache)).toBe("unchanged");
      expect(reads).toBe(1);
      expect(cache.files.get("alias.ts")).toBe(cache.files.get("app.ts"));
    } finally { fs.readSync = originalRead; syncBuiltinESMExports(); }
  });

  it("reports and reads large multi-file and multi-repository findings on a bounded heap", async () => {
    const fileCount = 32, fileBytes = 4 * 1024 * 1024;
    const anchor = "anchor ".repeat(20), content = `${anchor}\n${"x".repeat(fileBytes - anchor.length - 1)}`;
    const paths = Array.from({ length: fileCount }, (_, index) => `large-${index}.ts`);
    for (const path of paths) writeFileSync(join(project, path), content);

    let stderr = "";
    client = new Client({ name: "bounded-source-memory", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: ["--max-old-space-size=96", resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        HOME: work, LEDGER_DB: join(work, "bounded-server.db") },
    });
    transport.stderr?.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-32_000); });
    await client.connect(transport);
    await client.listTools();
    const ledger = await sdkCall<{ ledger_id: string }>("create_ledger", { project_key: "bounded-source", repo_path: project, name: "many files" });
    const filed = await sdkCall<{ bug_id: string; locations: unknown[] }>("report_bug", {
      ...reportArgs(ledger.ledger_id), location: { path: paths[0], start_line: 1 },
      additional_locations: paths.slice(1).map(path => ({ path, start_line: 1 })),
    });
    expect(filed.locations, stderr).toHaveLength(fileCount);
    type ReadBug = { locations: { drift: string; file_changed: boolean; current_file_sha256: string; excerpt?: string }[] };
    const read = await sdkCall<{ bugs: ReadBug[] }>("get_bugs", { ledger_id: ledger.ledger_id, bug_ids: [filed.bug_id] });
    expect(read.bugs[0].locations, stderr).toHaveLength(fileCount);
    for (const location of read.bugs[0].locations) {
      expect(location).toMatchObject({ drift: "unchanged", file_changed: false, excerpt: anchor });
      expect(location.current_file_sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const references: { ledger_id: string; bug_id: string }[] = [];
    for (let index = 0; index < fileCount; index++) {
      const repo = join(work, `repo-${index}`); mkdirSync(repo);
      renameSync(join(project, paths[index]), join(repo, "app.ts"));
      const next = await sdkCall<{ ledger_id: string }>("create_ledger", { project_key: "bounded-source", repo_path: repo, name: "one file" });
      const bug = await sdkCall<{ bug_id: string }>("report_bug", reportArgs(next.ledger_id));
      references.push({ ledger_id: next.ledger_id, bug_id: bug.bug_id });
    }
    const qualified = await sdkCall<{ bugs: ReadBug[]; omitted: unknown[] }>("get_bugs_across_ledgers", { references, max_chars: 250_000 });
    expect(qualified.bugs, stderr).toHaveLength(fileCount);
    expect(qualified.omitted).toEqual([]);
    for (const bug of qualified.bugs) expect(bug.locations[0]).toMatchObject({ drift: "unchanged", file_changed: false });

    writeFileSync(join(project, "many.ts"), Array.from({ length: 1001 }, (_, index) => `line ${index + 1}`).join("\n"));
    const capacity = await sdkCall<{ bug_id: string; locations: unknown[] }>("report_bug", {
      ...reportArgs(ledger.ledger_id), location: { path: "many.ts", start_line: 1 },
      additional_locations: Array.from({ length: 1000 }, (_, index) => ({ path: "many.ts", start_line: index + 2 })),
    });
    expect(capacity.locations).toHaveLength(1001);
    const full = await sdkCall<{ bugs: ReadBug[] }>("get_bugs", { ledger_id: ledger.ledger_id, bug_ids: [capacity.bug_id], include_excerpts: false });
    expect(full.bugs[0].locations).toHaveLength(1001);
    expect(stderr).not.toMatch(/heap out of memory|FATAL ERROR/);
  }, 45_000);
});
