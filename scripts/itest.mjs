#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
// Source of truth for the expected schema version: the freshly built dist that
// `npm run itest` compiles right before this script runs. Importing it keeps the
// assertions from drifting when SCHEMA_VERSION changes.
import { SCHEMA_VERSION } from "../dist/db.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const root = join(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "ledger-itest-"));
const project = join(work, "project");
const dbPath = join(work, "ledger.db");
const attachmentDirectory = process.env.LEDGER_ATTACHMENT_DIR === undefined ? undefined : join(work, "attachment-input");
// The fixture must not inherit another repository or a production Ledger.
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("GIT_") && !key.startsWith("LEDGER_")));
fixtureEnv.HOME = work;
fixtureEnv.XDG_CONFIG_HOME = join(work, "xdg");
fixtureEnv.GIT_CONFIG_NOSYSTEM = "1";
let server;
try {
  mkdirSync(join(project, "src"), { recursive: true });
  if (attachmentDirectory !== undefined) mkdirSync(attachmentDirectory, { mode: 0o700 });
  writeFileSync(join(project, "src/app.js"), [
    "export function price(item) {",
    "  return item.price * item.quantity;",
    "}",
  ].join("\n"));
  execFileSync("git", ["init", "-q"], { cwd: project, env: fixtureEnv });
  execFileSync("git", ["add", "-A"], { cwd: project, env: fixtureEnv });
  execFileSync("git", ["-c", "user.email=i@t", "-c", "user.name=itest", "commit", "-qm", "init"], { cwd: project, env: fixtureEnv });

  // The database guard uses the OS account home independently of HOME.
  const hook = new URL("../tests/support/account-home.mjs", import.meta.url);
  server = spawn(process.execPath, ["--import", hook.href, join(root, "dist/index.js")], {
    cwd: project,
    env: { ...fixtureEnv, VITEST_ACCOUNT_HOME: work, LEDGER_DB: dbPath,
      ...(attachmentDirectory === undefined ? {} : { LEDGER_ATTACHMENT_DIR: attachmentDirectory }) },
    stdio: ["pipe", "pipe", "inherit"],
  });
} catch (error) {
  rmSync(work, { recursive: true, force: true });
  console.error("Integration setup failed: " + error.message);
  process.exit(1);
}
let serverClosed = false;
const closed = new Promise(resolve => server.once("close", (code, signal) => {
  serverClosed = true;
  failPending(new Error(`Integration server closed before replying (${signal ?? code}).`));
  resolve();
}));
server.on("error", failPending);
server.stdin.on("error", failPending);
async function stopServer() {
  const wait = async () => {
    let timer;
    await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
    clearTimeout(timer);
  };
  if (!serverClosed) { server.stdin.end(); await wait(); }
  if (!serverClosed) { server.kill("SIGTERM"); await wait(); }
  if (!serverClosed) { server.kill("SIGKILL"); await wait(); }
  if (!serverClosed) throw new Error("The integration-test server did not stop.");
}

let nextId = 1;
let buffer = "";
const pending = new Map();
function failPending(error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}
server.stdout.setEncoding("utf8");
server.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); }
    catch { return failPending(new Error("Integration server returned invalid JSON.")); }
    const entry = pending.get(message?.id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(message.id);
      entry.resolve(message);
    }
  }
});

function rpc(method, params) {
  if (serverClosed) throw new Error("Integration server has already closed.");
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`timeout: ${method}`));
    }, 8000);
    pending.set(id, { resolve, reject, timer });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function call(name, args) {
  const message = await rpc("tools/call", { name, arguments: args });
  if (message.error) throw new Error(message.error.message);
  return message.result;
}

let passed = 0;
let failed = 0;
let skipped = 0;
let aborted = false;
function check(label, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
}

try {
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "itest", version: "1" },
  });
  server.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method: "notifications/initialized",
  }) + "\n");

  console.log("[contract]");
  const tools = await rpc("tools/list", {});
  const names = tools.result.tools.map((tool) => tool.name);
  const expectedTools = [
    "how_to_use_this_mcp", "server_info", "create_ledger", "find_ledgers", "ledger_summary",
    "close_ledger", "reopen_ledger", "report_bug", "append_bug_locations", "list_bugs", "get_bugs", "read_bug_field", "read_bug_fields", "list_bug_notes", "read_bug_note", "get_bugs_across_ledgers", "get_compact_bugs", "verify_bug",
    "mark_duplicate", "resolve_bug", "reopen_bug", "correct_bug", "append_bug_note", "hotspots",
    "find_overlapping_bugs", "find_similar_titles", "add_files", "assign_files", "assign_bugs", "mark_files_done", "reset_files",
    "list_files", "create_list", "add_list_item", "move_list_item", "remove_list_item", "remove_list",
    "mark_list_items_done", "reopen_list_items", "list_items", "project_summary", "remaining_work",
    "create_project", "find_projects", "get_project", "update_project", "append_project_note", "list_project_notes",
    "link_project_ledger", "unlink_project_ledger", "link_child_project", "unlink_child_project", "list_project_ledgers",
    "report_mcp_feedback", "list_mcp_feedback", "get_mcp_feedback", "triage_mcp_feedback", "append_mcp_feedback_note",
    "assign_list_items", "assign_lists", "list_lists", "get_list_tree", "list_work_history",
    "get_list_item", "read_list_item_field", "append_task_note",
    "add_attachment", "list_attachments", "read_attachment", "set_bug_work", "list_bug_changes",
    "summarize_ledgers", "search_bugs", "find_cross_ledger_duplicates", "find_similar_to_bug", "find_similar_to_draft", "search_attachments",
    "move_bug", "move_item_across_ledgers", "add_bug_reference", "list_bug_references", "remove_bug_reference", "add_related_link", "list_related_links", "remove_related_link",
    "append_ledger_note", "list_ledger_notes", "set_item_tags", "edit_task", "search_tasks", "search_prior_work", "tag_cloud",
    "create_queue", "list_queues", "enqueue_queue_item", "take_queue_item", "finish_queue_item", "release_queue_item", "park_queue_item", "resume_queue_item", "list_queue_items", "find_queue_items", "get_queue_item", "append_queue_item_note", "read_follow_up_note",
  ];
  if (attachmentDirectory !== undefined) expectedTools.push("add_attachment_from_file");
  check("exact intent tool set listed",
    JSON.stringify([...names].sort()) === JSON.stringify([...expectedTools].sort()),
    { expected: expectedTools, actual: names });
  check("legacy generic mutations absent",
    !names.includes("add_bug") && !names.includes("edit_bug") && !names.includes("close_bug"), names);
  check("all tools publish output schemas", tools.result.tools.every((tool) => tool.outputSchema));
  const info = await call("server_info", {});
  check("server_info reports name, version, schema_version, and commit",
    info.structuredContent.name === "ledger" &&
    typeof info.structuredContent.version === "string" &&
    info.structuredContent.schema_version === SCHEMA_VERSION &&
    typeof info.structuredContent.commit === "string", info.structuredContent);
  // itest runs via `npm run build`, which stamps dist/build-info.json from git, so in a
  // git checkout server_info must report the real HEAD, not the 0.0.0-dev/unknown fallback.
  // Guards against the build step regressing to a bare tsc that leaves the stamp stale.
  let headShort = null;
  try {
    headShort = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root, env: fixtureEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch { /* not a git checkout; skip the stamp-currency assertion */ }
  if (headShort) {
    check("server_info commit matches git HEAD (stamp is fresh, not stale)",
      info.structuredContent.commit !== "unknown" && info.structuredContent.commit.startsWith(headShort),
      { commit: info.structuredContent.commit, headShort });
  } else {
    skipped++;
    console.log("  skip server_info commit matches git HEAD (not a git checkout)");
  }

  console.log("[create and report]");
  const created = await call("create_ledger", {
    project_key: "test_project",
    repo_path: project,
    name: "integration run",
    tags: ["itest"],
  });
  const ledgerId = created.structuredContent.ledger_id;
  check("create returns structured content", ledgerId.startsWith("L-"));
  check("successful results expose the same JSON through text and structured output",
    created.content?.length === 1 && created.content[0].type === "text" &&
    created.content[0].text === JSON.stringify(created.structuredContent), created.content);
  const dup = await call("create_ledger", {
    project_key: "test_project",
    repo_path: project,
    name: "integration run",
    tags: ["itest"],
  });
  const duplicateError = JSON.parse(dup.content[0].text);
  check("duplicate ledger name is rejected",
    dup.isError === true && duplicateError.code === "LEDGER_NAME_TAKEN", duplicateError);
  check("handled errors expose JSON text without a success-schema-incompatible structured payload",
    dup.content.length === 1 && dup.content[0].type === "text" &&
    dup.structuredContent === undefined, dup);

  const reported = await call("report_bug", {
    ledger_id: ledgerId,
    title: "price multiplied twice",
    location: { path: "src/app.js", snippet: "return item.price * item.quantity;" },
    code_path: "price(item) reads an already-totalled price and multiplies by quantity",
    invariant: "item.price is already the line total",
    failure: "quantity is applied a second time",
    reproduction: {
      steps: ["call price({price: 10, quantity: 2})"],
      observed: "returns 20",
      expected: "returns 10",
    },
    evidence: "the exact return expression performs the second multiplication",
    smallest_safe_fix: "return item.price",
    severity: "high",
    confidence: "super_high",
    categories: ["logic_bug"],
    actor_id: "finder-1",
    model: "test-model-1.0",
  });
  const bugId = reported.structuredContent.bug_id;
  check("report resolves snippet and returns revision 1",
    bugId === `B-${created.structuredContent.bug_prefix}-001` && reported.structuredContent.revision === 1, reported.structuredContent);
  check("report echoes the resolved snippet location",
    reported.structuredContent.locations[0].primary === true &&
    reported.structuredContent.locations[0].path === "src/app.js" &&
    reported.structuredContent.locations[0].start_line === 2,
    reported.structuredContent.locations);

  console.log("[verify, conflict, resolve, reopen]");
  const verified = await call("verify_bug", {
    ledger_id: ledgerId,
    bug_id: bugId,
    expected_revision: 1,
    actor_id: "verifier-1",
    verdict: "confirmed",
    rationale: "reproduced against the documented contract",
    counter_evidence: "checked whether price was a unit price",
  });
  check("verification increments revision", verified.structuredContent.revision === 2);

  const stale = await call("verify_bug", {
    ledger_id: ledgerId,
    bug_id: bugId,
    expected_revision: 1,
    actor_id: "verifier-2",
    verdict: "refuted",
    rationale: "stale",
    counter_evidence: "stale",
  });
  const staleError = JSON.parse(stale.content[0].text);
  check("stale write returns JSON REVISION_CONFLICT",
    stale.isError === true &&
    staleError.code === "REVISION_CONFLICT" &&
    staleError.current_revision === 2,
    staleError);

  const resolved = await call("resolve_bug", {
    ledger_id: ledgerId,
    bug_id: bugId,
    expected_revision: 2,
    actor_id: "fixer-1",
    resolution: "fixed",
    commit_hash: "HEAD",
  });
  const fixtureHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, env: fixtureEnv, encoding: "utf8" }).trim();
  check("resolution increments revision", resolved.structuredContent?.revision === 3 && resolved.structuredContent.commit_hash === fixtureHead, resolved);
  const reopened = await call("reopen_bug", {
    ledger_id: ledgerId,
    bug_id: bugId,
    expected_revision: 3,
    actor_id: "verifier-1",
    reason: "fix failed staging verification",
  });
  check("reopen increments revision", reopened.structuredContent.revision === 4);

  console.log("[reads]");
  const full = await call("get_bugs", {
    ledger_id: ledgerId, bug_ids: [bugId], include_history: true,
  });
  const bug = full.structuredContent.bugs[0];
  check("structured finding fields round-trip",
    bug.code_path.includes("price(item)") &&
    bug.reproduction.observed === "returns 20" &&
    bug.locations[0].start_line === 2,
    bug);
  check("reopen cleared failed resolution metadata",
    bug.resolution === "open" && bug.commit_hash === null && bug.resolver === null, bug);
  const listed = await call("list_bugs", { ledger_id: ledgerId });
  check("list returns structured cursor contract",
    listed.structuredContent.total === 1 && "next_cursor" in listed.structuredContent);

  console.log("[seal and reopen]");
  const premature = await call("close_ledger", { ledger_id: ledgerId });
  const remainingError = JSON.parse(premature.content[0].text);
  check("close_ledger rejects actionable work",
    premature.isError === true && remainingError.code === "WORK_REMAINS", remainingError);
  const finalized = await call("resolve_bug", {
    ledger_id: ledgerId,
    bug_id: bugId,
    expected_revision: 4,
    actor_id: "fixer-1",
    resolution: "fixed",
    commit_hash: fixtureHead,
  });
  check("resolution permits sealing", finalized.structuredContent.revision === 5);
  const sealed = await call("close_ledger", { ledger_id: ledgerId });
  check("close_ledger seals the ledger", sealed.structuredContent.status === "closed");
  const blocked = await call("append_bug_note", {
    ledger_id: ledgerId, bug_id: bugId, text: "should be blocked while sealed", actor_id: "x",
  });
  const closedError = JSON.parse(blocked.content[0].text);
  check("normal writes rejected while sealed",
    blocked.isError === true && closedError.code === "LEDGER_CLOSED", closedError);
  const unsealed = await call("reopen_ledger", { ledger_id: ledgerId });
  check("reopen_ledger unseals the ledger", unsealed.structuredContent.status === "open");
  const noteOk = await call("append_bug_note", {
    ledger_id: ledgerId, bug_id: bugId, text: "accepted after reopen", actor_id: "x",
  });
  check("normal writes accepted after reopen", noteOk.structuredContent.noted === true);

  await stopServer();

  console.log("[database]");
  const db = new Database(dbPath, { readonly: true });
  try {
    check("one ledger and one bug committed",
      db.prepare("SELECT COUNT(*) AS count FROM ledgers").get().count === 1 &&
      db.prepare("SELECT COUNT(*) AS count FROM bugs").get().count === 1);
    check(`schema version stamped at ${SCHEMA_VERSION}`, db.pragma("user_version", { simple: true }) === SCHEMA_VERSION);
    check("integrity check passes", db.pragma("integrity_check", { simple: true }) === "ok");
  } finally { db.close(); }
} catch (error) {
  failed++;
  aborted = true;
  console.error("FATAL:", error);
} finally {
  await stopServer();
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped${aborted ? ", run aborted" : ""}`);
process.exit(failed === 0 ? 0 : 1);
