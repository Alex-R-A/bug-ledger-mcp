import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, type Db } from "../src/db.js";
import { detectDrift, resolveAndCapture } from "../src/locations.js";
import { addBug, createLedger, findDuplicateCandidates, getBug } from "../src/ops.js";
import { parseBugId } from "../src/util.js";

let work: string, project: string, database: string, db: Db, ledgerId: string, client: Client | undefined;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-lines-")));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "alpha\nbeta\ngamma\n");
  database = join(work, "ledger.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "legacy-lines", repo_path: project, name: "temporary fixture" }).ledger_id;
});
afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

describe("legacy drift anchors", () => {
  it.each([
    [0, 1], [0, 3], [-1, 3], [1, 0], [3, 2],
    [1.5, 2], [1, 2.5], [NaN, 1], [1, Infinity], [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1],
  ])("returns unavailable for invalid stored range %s-%s before slicing", (start_line, end_line) => {
    const legacy = { path: "app.ts", start_line, end_line, content_hash: hash(["alpha", "beta", "gamma"].slice(start_line - 1, end_line).join("\n")) };
    expect(detectDrift(project, legacy)).toBe("unavailable");
    writeFileSync(join(project, "app.ts"), "changed\nbeta\ngamma\n");
    expect(detectDrift(project, legacy)).toBe("unavailable");
  });

  it("retains valid first/last line hashes and reports file shrink as drift", () => {
    const first = resolveAndCapture(project, { path: "app.ts", start_line: 1 });
    const last = resolveAndCapture(project, { path: "app.ts", start_line: 3 });
    expect(detectDrift(project, first)).toBe("unchanged");
    expect(detectDrift(project, last)).toBe("unchanged");
    writeFileSync(join(project, "app.ts"), "changed\nbeta\n");
    expect(detectDrift(project, first)).toBe("drifted");
    expect(detectDrift(project, last)).toBe("drifted");
    writeFileSync(join(project, "app.ts"), "");
    const empty = resolveAndCapture(project, { path: "app.ts", start_line: 1 });
    expect(detectDrift(project, empty)).toBe("unchanged");
  });
});

function bug(additional = false): string {
  return addBug(db, {
    ledger_id: ledgerId, title: "same reported issue", location: { path: "app.ts", start_line: 2 },
    ...(additional ? { additional_locations: [{ path: "app.ts", start_line: 1, end_line: 2 }] } : {}),
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture",
  }).bug_id;
}
function legacyFixture() {
  const valid = [bug(), bug()], zero = bug(true), negative = bug(), inverted = bug();
  for (const [id, start, end] of [[zero, 0, 2], [negative, -1, 2], [inverted, 3, 2]] as const) {
    db.prepare("UPDATE bug_locations SET start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=? AND idx=0")
      .run(start, end, ledgerId, parseBugId(id));
  }
  return { valid, zero, negative, inverted };
}

describe("legacy duplicate anchors", () => {
  it("excludes invalid anchors while retaining valid additional anchors and raw read coordinates", () => {
    const { valid, zero, negative, inverted } = legacyFixture();
    const before = db.prepare("SELECT * FROM bug_locations ORDER BY bug_seq,idx").all();
    const primary = findDuplicateCandidates(db, { ledger_id: ledgerId });
    expect(primary.total_clusters).toBe(1);
    expect(primary.clusters[0].line_span).toEqual({ start: 2, end: 2 });
    expect(primary.clusters[0].bugs.map(row => row.bug_id)).toEqual(valid);
    const all = findDuplicateCandidates(db, { ledger_id: ledgerId, include_additional: true });
    expect(all.clusters[0].bugs.map(row => row.bug_id)).toEqual([...valid, zero]);
    expect(all.clusters[0].bugs[2].ranges).toEqual([{ start_line: 1, end_line: 2 }]);
    for (const [id, start, end] of [[zero, 0, 2], [negative, -1, 2], [inverted, 3, 2]] as const) {
      expect(getBug(db, { ledger_id: ledgerId, bug_id: id }).locations).toEqual(expect.arrayContaining([
        expect.objectContaining({ primary: true, start_line: start, end_line: end, drift: "unavailable" }),
      ]));
    }
    expect(db.prepare("SELECT * FROM bug_locations ORDER BY bug_seq,idx").all()).toEqual(before);
  });

  it("SDK: returns valid candidate output with malformed legacy primary anchors", async () => {
    const { valid, zero, negative, inverted } = legacyFixture();
    const before = db.prepare("SELECT * FROM bug_locations ORDER BY bug_seq,idx").all();
    client = new Client({ name: "legacy-anchor-test", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database } });
    transport.stderr?.on("data", () => {}); await client.connect(transport);
    const inventory = await client.listTools();
    expect(inventory.tools.find(tool => tool.name === "find_duplicate_candidates")?.description).toContain("Invalid legacy line ranges are excluded");
    const result = await client.callTool({ name: "find_duplicate_candidates", arguments: { ledger_id: ledgerId, include_additional: true } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ total_clusters: 1, returned: 1, clusters: [{
      line_span: { start: 1, end: 2 }, members_total: 3, bugs: [...valid, zero].map(bug_id => ({ bug_id })),
    }] });
    const reads = await client.callTool({ name: "get_bugs", arguments: { ledger_id: ledgerId, bug_ids: [zero, negative, inverted] } });
    expect(reads.isError).not.toBe(true);
    expect(reads.structuredContent).toMatchObject({ bugs: [
      { bug_id: zero, locations: [expect.objectContaining({ primary: true, start_line: 0, end_line: 2, drift: "unavailable" }), expect.any(Object)] },
      { bug_id: negative, locations: [{ primary: true, start_line: -1, end_line: 2, drift: "unavailable" }] },
      { bug_id: inverted, locations: [{ primary: true, start_line: 3, end_line: 2, drift: "unavailable" }] },
    ] });
    expect(db.prepare("SELECT * FROM bug_locations ORDER BY bug_seq,idx").all()).toEqual(before);
  });
});
