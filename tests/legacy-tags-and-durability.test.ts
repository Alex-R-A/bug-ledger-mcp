import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ADDITIONS_13_TO_14, APPLICATION_ID, SCHEMA_VERSION, openDb, type Db } from "../src/db.js";
import { addBug, addListItem, createLedger, createList, findLedgers, listBugs, searchBugs } from "../src/ops.js";
import { searchTasks } from "../src/extended-ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work: string, project: string, database: string, db: Db, ledgerId: string, bugId: string, itemId: string;
let client: Client | undefined;
const legacyTags = ' [ " Security   Sweep ", "WON\'T-FIX", "Operator\u2019s API", "\u00c9TUDES", "PIPELINE" ] ';

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-tags-")));
  project = join(work, "project"); mkdirSync(project); writeFileSync(join(project, "app.ts"), "return 1;\n");
  database = join(work, "ledger.db"); db = openDb(database);
  ledgerId = createLedger(db, { project_key: "legacy-tags", repo_path: project, name: "selected", tags: ["pipeline"] }).ledger_id;
  const outside = createLedger(db, { project_key: "outside-tags", repo_path: project, name: "outside", tags: ["pipeline"] }).ledger_id;
  bugId = bug(ledgerId); bug(outside);
  const listId = createList(db, { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" }).list_id;
  itemId = addListItem(db, { list_id: listId, content: "selected task", actor_id: "fixture", tags: ["pipeline"] }).item_id;
  const otherList = createList(db, { ledger_id: outside, name: "tasks", actor_id: "fixture" }).list_id;
  addListItem(db, { list_id: otherList, content: "outside task", actor_id: "fixture", tags: ["pipeline"] });
  db.prepare("UPDATE ledgers SET tags=? WHERE id=?").run(legacyTags, ledgerId);
  db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=?").run(legacyTags, ledgerId);
  db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(legacyTags, itemId);
});

afterEach(async () => {
  try { await client?.close(); }
  finally { client = undefined; if (db?.open) db.close(); rmSync(work, { recursive: true, force: true }); }
});

function bug(owner: string, tags = ["pipeline"]) {
  return addBug(db, {
    ledger_id: owner, title: "synthetic tag fixture", location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture evidence",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" }, smallest_safe_fix: "zero",
    severity: "low", confidence: "high", categories: ["logic_bug"], tags, actor_id: "fixture", model: "synthetic/tags",
  }).bug_id;
}

function identities(tag: string) {
  return [
    findLedgers(db, { project_key: "legacy-tags", tags: [tag] }).ledgers.map(row => row.ledger_id),
    listBugs(db, { ledger_id: ledgerId, tag }).bugs.map(row => row.bug_id),
    searchBugs(db, { ledger_ids: [ledgerId], tags: [tag] }).bugs.map(row => row.bug_id),
    searchTasks(db, { ledger_ids: [ledgerId], tags: [tag] }).tasks.map(row => row.item_id),
  ];
}

function identity() {
  return {
    application: db.pragma("application_id", { simple: true }),
    version: db.pragma("user_version", { simple: true }),
    schema: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all(),
  };
}

describe("legacy tag filters in source operations", () => {
  it.each(["SECURITY-SWEEP", " security\t sweep ", "Won't Fix", "operators-api", "Operator's API", "\u00e9tudes", "PiPeLiNe"])(
    "matches %j through all four scoped APIs without changing stored bytes or schema", tag => {
      const before = db.serialize(), schema = identity();
      expect(identities(tag)).toEqual([[ledgerId], [bugId], [bugId], [itemId]]);
      expect(db.serialize()).toEqual(before); expect(identity()).toEqual(schema);
    },
  );

  it("keeps multi-tag AND semantics and returns no match when one requested tag is absent", () => {
    const tags = ["Security-Sweep", "Operator's API", "\u00e9TUDES"];
    expect(findLedgers(db, { project_key: "legacy-tags", tags }).ledgers.map(row => row.ledger_id)).toEqual([ledgerId]);
    expect(searchBugs(db, { ledger_ids: [ledgerId], tags }).bugs.map(row => row.bug_id)).toEqual([bugId]);
    expect(searchTasks(db, { ledger_ids: [ledgerId], tags }).tasks.map(row => row.item_id)).toEqual([itemId]);
    const missing = [...tags, "not-present"];
    expect(findLedgers(db, { project_key: "legacy-tags", tags: missing }).total).toBe(0);
    expect(searchBugs(db, { ledger_ids: [ledgerId], tags: missing }).total).toBe(0);
    expect(searchTasks(db, { ledger_ids: [ledgerId], tags: missing }).total).toBe(0);
    expect(identities("not-present")).toEqual([[], [], [], []]);
  });

  it("retains canonical current writes and paginates matching legacy and current records", () => {
    const secondLedger = createLedger(db, { project_key: "legacy-tags", repo_path: project, name: "current", tags: ["Security Sweep"] }).ledger_id;
    const secondBug = bug(ledgerId, ["Security Sweep"]);
    const listId = createList(db, { ledger_id: ledgerId, name: "more tasks", actor_id: "fixture" }).list_id;
    const secondItem = addListItem(db, { list_id: listId, content: "current tags", actor_id: "fixture", tags: ["Security Sweep"] }).item_id;
    expect(db.prepare("SELECT tags FROM ledgers WHERE id=?").get(secondLedger)).toEqual({ tags: '["security_sweep"]' });
    expect(db.prepare("SELECT tags FROM bugs WHERE ledger_id=? AND seq=2").get(ledgerId)).toEqual({ tags: '["security_sweep"]' });
    expect(db.prepare("SELECT tags FROM list_items WHERE id=?").get(secondItem)).toEqual({ tags: '["security_sweep"]' });
    const before = db.serialize();
    const ledgers = findLedgers(db, { project_key: "legacy-tags", tags: ["SECURITY SWEEP"], limit: 1 });
    const moreLedgers = findLedgers(db, { project_key: "legacy-tags", tags: ["Security-Sweep"], limit: 1, cursor: ledgers.next_cursor! });
    expect(ledgers.total).toBe(2); expect(moreLedgers.next_cursor).toBeNull();
    expect(new Set([...ledgers.ledgers, ...moreLedgers.ledgers].map(row => row.ledger_id))).toEqual(new Set([ledgerId, secondLedger]));
    const bugs = listBugs(db, { ledger_id: ledgerId, tag: "Security-Sweep", limit: 1 });
    const moreBugs = listBugs(db, { ledger_id: ledgerId, tag: "SECURITY SWEEP", limit: 1, cursor: bugs.next_cursor! });
    expect(bugs.total).toBe(2); expect(moreBugs.next_cursor).toBeNull();
    expect(new Set([...bugs.bugs, ...moreBugs.bugs].map(row => row.bug_id))).toEqual(new Set([bugId, secondBug]));
    const found = searchBugs(db, { ledger_ids: [ledgerId], tags: ["Security-Sweep"], limit: 1 });
    const moreFound = searchBugs(db, { ledger_ids: [ledgerId], tags: ["SECURITY SWEEP"], limit: 1, cursor: found.next_cursor! });
    expect(found.total).toBe(2); expect(moreFound.next_cursor).toBeNull();
    expect(new Set([...found.bugs, ...moreFound.bugs].map(row => row.bug_id))).toEqual(new Set([bugId, secondBug]));
    const tasks = searchTasks(db, { ledger_ids: [ledgerId], tags: ["Security-Sweep"], limit: 1 });
    const moreTasks = searchTasks(db, { ledger_ids: [ledgerId], tags: ["SECURITY SWEEP"], limit: 1, cursor: tasks.next_cursor! });
    expect(tasks.total).toBe(2); expect(moreTasks.next_cursor).toBeNull();
    expect(new Set([...tasks.tasks, ...moreTasks.tasks].map(row => row.item_id))).toEqual(new Set([itemId, secondItem]));
    expect(db.serialize()).toEqual(before);
  });

  it.each([{ marker: "API" }, ["API"], 42, true, null])("does not coerce a non-string stored JSON tag into a matching label: %j", value => {
    const raw = JSON.stringify([value]), requested = typeof value === "string" ? value : JSON.stringify(value);
    db.prepare("UPDATE ledgers SET tags=? WHERE id=?").run(raw, ledgerId);
    db.prepare("UPDATE bugs SET tags=? WHERE ledger_id=?").run(raw, ledgerId);
    expect(findLedgers(db, { project_key: "legacy-tags", tags: [requested] }).total).toBe(0);
    expect(listBugs(db, { ledger_id: ledgerId, tag: requested }).total).toBe(0);
    expect(searchBugs(db, { ledger_ids: [ledgerId], tags: [requested] }).total).toBe(0);
    db.prepare("UPDATE list_items SET tags=? WHERE id=?").run(raw, itemId);
    const before = db.serialize();
    expect(() => searchTasks(db, { ledger_ids: [ledgerId], tags: [requested] }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_TAGS", field: "tags", extra: expect.objectContaining({ item_id: itemId, ledger_id: ledgerId }) }));
    expect(db.serialize()).toEqual(before);
  });
});

describe("FULL connection durability", () => {
  it("uses FULL for fresh, simultaneous and reopened connections without a schema change", () => {
    expect(db.pragma("synchronous", { simple: true })).toBe(2);
    const schema = identity(), bytes = db.serialize();
    const second = openDb(database, { initialize: false });
    try { expect(second.pragma("synchronous", { simple: true })).toBe(2); }
    finally { second.close(); }
    db.pragma("synchronous = NORMAL"); expect(db.pragma("synchronous", { simple: true })).toBe(1);
    db.close(); db = openDb(database, { initialize: false });
    expect(db.pragma("synchronous", { simple: true })).toBe(2);
    expect(identity()).toEqual(schema); expect(db.serialize()).toEqual(bytes);
    expect(identities("security-sweep")).toEqual([[ledgerId], [bugId], [bugId], [itemId]]);
  });
});

describe("legacy tag copy upgrades", () => {
  it.each([13, 14])("preserves noncanonical ledger and bug bytes from schema %i and makes them searchable", async version => {
    const source = join(work, `source-${version}.db`), destination = join(work, `upgraded-${version}.db`);
    const legacy = new Database(source);
    try {
      legacy.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
      if (version === 14) { legacy.exec(ADDITIONS_13_TO_14); legacy.pragma("user_version = 14"); }
      legacy.prepare("INSERT INTO ledgers (id,project_key,repo_path,name,tags,status,created_at) VALUES ('L-legacy','upgrade-tags',?,'legacy',?,'open','2026-01-01T00:00:00Z')")
        .run(project, legacyTags);
      legacy.prepare(`INSERT INTO bugs
        (ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,tags,reporter_actor,created_at)
        VALUES ('L-legacy',1,'legacy tag finding','fixture','zero','one','evidence','{"steps":["read"],"observed":"one","expected":"zero"}','zero','low','high','["logic_bug"]',?,'fixture','2026-01-01T00:00:00Z')`)
        .run(legacyTags);
    } finally { legacy.close(); }
    const sourceBytes = readFileSync(source);
    expect(await copyUpgradeDb({ source, destination, writers_paused: true })).toMatchObject({ source_version: version, schema_version: SCHEMA_VERSION });
    expect(readFileSync(source)).toEqual(sourceBytes);
    const upgraded = openDb(destination, { initialize: false });
    try {
      const before = upgraded.serialize();
      expect(upgraded.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
      expect(upgraded.pragma("synchronous", { simple: true })).toBe(2);
      expect(upgraded.prepare("SELECT tags FROM ledgers WHERE id='L-legacy'").get()).toEqual({ tags: legacyTags });
      expect(upgraded.prepare("SELECT tags FROM bugs WHERE ledger_id='L-legacy'").get()).toEqual({ tags: legacyTags });
      expect(findLedgers(upgraded, { tags: ["Security-Sweep", "\u00e9tudes"] }).total).toBe(1);
      expect(listBugs(upgraded, { ledger_id: "L-legacy", tag: "Security-Sweep" }).bugs.map(row => row.bug_id)).toEqual(["B-001"]);
      expect(searchBugs(upgraded, { ledger_ids: ["L-legacy"], tags: ["Security-Sweep", "\u00e9tudes"] }).bugs.map(row => row.bug_id)).toEqual(["B-001"]);
      expect(upgraded.serialize()).toEqual(before);
    } finally { upgraded.close(); }
  });
});

describe("legacy tag filters through the real MCP SDK", () => {
  it("validates all four successful result schemas and preserves stored values", async () => {
    client = new Client({ name: "legacy-tag-contract", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [resolve("dist/index.js")], stderr: "pipe",
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), HOME: work, LEDGER_DB: database },
    });
    transport.stderr?.on("data", () => {});
    await client.connect(transport); await client.listTools();
    const before = db.serialize(), schema = identity(), dataVersion = db.pragma("data_version", { simple: true });
    const requests = [
      ["find_ledgers", { project_key: "legacy-tags", tags: ["Security-Sweep", "Operator's API"] }, "ledgers", "ledger_id", ledgerId],
      ["list_bugs", { ledger_id: ledgerId, tag: "Security-Sweep" }, "bugs", "bug_id", bugId],
      ["search_bugs", { ledger_ids: [ledgerId], tags: ["Security-Sweep", "\u00e9tudes"] }, "bugs", "bug_id", bugId],
      ["search_tasks", { ledger_ids: [ledgerId], tags: ["Security-Sweep", "\u00e9tudes"] }, "tasks", "item_id", itemId],
    ] as const;
    for (const [name, args, collection, key, expected] of requests) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      expect(response.structuredContent).toBeDefined();
      const result = response.structuredContent as { total: number } & Record<typeof collection, Record<string, unknown>[]>;
      expect(result.total).toBe(1); expect(result[collection].map(row => row[key])).toEqual([expected]);
    }
    expect(db.pragma("data_version", { simple: true })).toBe(dataVersion);
    expect(db.serialize()).toEqual(before); expect(identity()).toEqual(schema);
  });
});
