import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { openDb, SCHEMA_VERSION } from "../src/db.js";

// Drives the one-shot CLI end to end: it spawns dist/index.js itself, so these are
// integration tests that require a current build. Each test uses its own temporary
// absolute LEDGER_DB and never touches a live database.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repoRoot, "scripts/mcp-call.mjs");

let work: string;
let dbPath: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-mcp-call-"));
  dbPath = join(work, "ledger.db");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCliArgv(argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...argv], {
      env: { ...process.env, HOME: work, LEDGER_DB: dbPath, LEDGER_MCP_SERVER: join(repoRoot, "dist/index.js"), ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function runCli(tool: string, args?: unknown): Promise<CliResult> {
  return runCliArgv(args === undefined ? [tool] : [tool, JSON.stringify(args)]);
}

describe("mcp-call.mjs process exit codes", () => {
  it("rejects lossy task edits, batched data and final results before writing", async () => {
    const actor_id = "cli";
    async function call(tool: string, args: object) {
      const result = await runCli(tool, args);
      expect(result.code, result.stderr + result.stdout).toBe(0);
      return JSON.parse(result.stdout);
    }
    const { ledger_id } = await call("create_ledger", { project_key: "decimal", repo_path: work, name: "measurements" });
    const { list_id } = await call("create_list", { ledger_id, name: "tasks", actor_id });
    const { item_id } = await call("add_list_item", { actor_id, list_id, content: "Original" });
    const { list_revision } = await call("get_list_item", { item_id });
    const { queue: { queue_id } } = await call("create_queue", { ledger_id, actor_id, name: "results", mode: "fifo" });
    const value = { readings: ["literal"] };
    const edit = { list_id, item_id, actor_id, expected_list_revision: list_revision, content: "Edited", data: value };
    const batch = { queue_id, actor_id, request_id: "add", items: [{ content: "First" }, { content: "Second", data: value }] };
    async function reject(tool: string, args: object, number: string) {
      const result = await runCliArgv([tool, JSON.stringify(args).replace('"literal"', number)]);
      expect(result.code, result.stderr + result.stdout).toBe(1);
      expect(result.stdout).toContain("exact decimal value");
    }
    await reject("edit_task", edit, "0.10000000000000001");
    expect(await call("get_list_item", { item_id })).toMatchObject({ list_revision, item: { content: "Original" } });
    await reject("enqueue_queue_item", batch, "1e-400");
    expect(await call("list_queue_items", { queue_id })).toMatchObject({ items: [] });
    expect(await call("enqueue_queue_item", batch)).toMatchObject({ created: true });
    const held = await call("take_queue_item", { queue_id, actor_id, request_id: "take" });
    const finish = { queue_id, actor_id, item_id: held.item.item_id, reservation_token: held.claim.reservation_token };
    await reject("finish_queue_item", { ...finish, result: value }, "0.10000000000000001");
    const exact = { readings: ["0.10000000000000001", 0.1, "1e-400"] };
    expect(await call("finish_queue_item", { ...finish, result: exact })).toMatchObject({ changed: true, item: { result: exact } });
  });

  it("preserves numeric input literals for the server to reject before writing", async () => {
    const created = await runCli("create_ledger", { project_key: "cli-numbers", repo_path: work, name: "numeric evidence" });
    expect(created.code, created.stderr).toBe(0);
    const { ledger_id } = JSON.parse(created.stdout);
    const list = await runCli("create_list", { ledger_id, name: "tasks", actor_id: "cli" });
    expect(list.code, list.stderr).toBe(0);
    const { list_id } = JSON.parse(list.stdout);
    const raw = (number: string) => `{\n"list_id":${JSON.stringify(list_id)},"content":"line\\nkept","actor_id":"cli","data":{"n":${number}}\n}`;
    const rejected = await runCliArgv(["add_list_item", raw("1e-400")]);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toContain("exact decimal value");
    const empty = await runCli("list_items", { list_id });
    expect(JSON.parse(empty.stdout)).toMatchObject({ total: 0 });
    const accepted = await runCliArgv(["add_list_item", raw("0.10")]);
    expect(accepted.code, accepted.stderr).toBe(0);
    const read = await runCli("get_list_item", { item_id: JSON.parse(accepted.stdout).item_id });
    expect(JSON.parse(read.stdout)).toMatchObject({ item: { content: "line\nkept", data: { n: 0.1 } } });
  });

  it("uploads to the physically selected database when its path uses a symlink and parent traversal", async () => {
    const physical = realpathSync.native(work), lexical = join(physical, "lexical");
    mkdirSync(lexical); mkdirSync(join(physical, "child"));
    symlinkSync(join(physical, "child"), join(lexical, "alias"));
    openDb(join(lexical, "ledger.db")).close();
    const created = await runCli("create_ledger", { project_key: "cli-fixture", repo_path: physical, name: "upload target" });
    expect(created.code, created.stderr).toBe(0);
    const { ledger_id } = JSON.parse(created.stdout);
    const evidence = join(physical, "proof.txt"); writeFileSync(evidence, "Fixture proof.\n");
    const added = await runCliArgv(["add_attachment", JSON.stringify({ ledger_id, name: "proof", actor_id: "cli", request_id: "upload" }),
      "--content-file", evidence], { LEDGER_DB: `${lexical}/alias/../ledger.db` });
    expect(added.code, added.stdout + added.stderr).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ ledger_id, name: "proof" });
    const decoy = openDb(join(lexical, "ledger.db"), { initialize: false });
    try { expect(decoy.prepare("SELECT COUNT(*) FROM attachments").pluck().get()).toBe(0); }
    finally { decoy.close(); }
  });

  it("uploads and retries 16 MiB of UTF-8 through the CLI even when JSON escaping expands it", async () => {
    const path = join(work, "evidence.txt");
    const bytes = Buffer.alloc(16 * 1024 * 1024, "line\n");
    bytes.write("\ufeffFixture-only proof.\n\u00e9\n");
    const hash = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path, bytes);
    const base = ["add_attachment", JSON.stringify({ ledger_id: "L-missing", name: "evidence", actor_id: "cli", request_id: "same-upload" }), "--content-file", path];
    const noDatabase = await runCliArgv(base);
    expect(noDatabase.code).toBe(2);
    expect(existsSync(dbPath)).toBe(false);
    const create = await runCli("create_ledger", { project_key: "cli-fixture", repo_path: work, name: "upload" });
    expect(create.code, create.stderr).toBe(0);
    const { ledger_id } = JSON.parse(create.stdout);
    base[1] = JSON.stringify({ ledger_id, name: "evidence", actor_id: "cli", request_id: "same-upload" });
    const mismatch = await runCliArgv([...base, "--expect-sha256", "0".repeat(64)]);
    expect(mismatch.code).toBe(2);
    expect(mismatch.stderr).toContain("does not match --expect-sha256");
    const argv = [...base, "--expect-sha256", hash, "--expect-bytes", String(bytes.length)];
    const added = await runCliArgv(argv);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stdout).not.toContain("Fixture-only proof.");
    const result = JSON.parse(added.stdout);
    expect(result).toMatchObject({ ledger_id, byte_length: bytes.length, hash });
    const retried = await runCliArgv(argv);
    expect(retried.code, retried.stderr).toBe(0);
    expect(JSON.parse(retried.stdout)).toEqual(result);
    const list = await runCli("list_attachments", { ledger_id });
    expect(JSON.parse(list.stdout)).toMatchObject({ total: 1, attachments: [result] });
  }, 15_000);

  it("starts on a fresh schema-versioned default in an empty directory", async () => {
    const home = join(work, "home");
    const ledgerDirectory = join(home, ".ledger");
    mkdirSync(ledgerDirectory, { recursive: true });
    const { LEDGER_DB: _ignored, ...baseEnv } = process.env;

    const res = await new Promise<CliResult>((resolve, reject) => {
      const child = spawn(process.execPath, [script, "server_info"], {
        env: { ...baseEnv, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => { stdout += c.toString(); });
      child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

    expect(res.code, res.stderr).toBe(0);
    const body = JSON.parse(res.stdout.trim());
    const versionedName = `ledger-v${SCHEMA_VERSION}.db`;
    expect(body.db_path).toBe(join(realpathSync(home), ".ledger", versionedName));
    expect(existsSync(join(ledgerDirectory, versionedName))).toBe(true);
  });

  it("exits 0 and prints structuredContent for a successful tool result", async () => {
    const res = await runCli("server_info");
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout.trim());
    expect(body.name).toBe("ledger");
    expect(body.db_path).toBe(join(realpathSync(work), "ledger.db"));
  });

  it("runs the compiled server using the current Node executable when PATH is empty", async () => {
    const emptyPath = join(work, "empty-path"); mkdirSync(emptyPath);
    const res = await runCliArgv(["server_info"], { PATH: emptyPath });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ name: "ledger", db_path: join(realpathSync(work), "ledger.db") });
  });

  it("exits nonzero for a valid tool that returns a domain error", async () => {
    const res = await runCli("ledger_summary", { ledger_id: "L-does-not-exist" });
    expect(res.code).not.toBe(0);
    // Domain errors still print their structured payload for the caller to read.
    const body = JSON.parse(res.stdout.trim());
    expect(body.code).toBe("LEDGER_NOT_FOUND");
  });

  it("exits nonzero for an unknown tool and prints a readable text error", async () => {
    const res = await runCli("no_such_tool", {});
    expect(res.code).toBe(1);
    // The installed SDK reports an unknown tool as an isError result with plain-text
    // content ("Tool <name> not found"), not JSON, so assert nonblank text through the
    // script's text-content fallback rather than JSON-parsing stdout.
    const out = res.stdout.trim();
    expect(out).toBe("MCP error -32602: Tool no_such_tool not found");
  });

  it("prints one-shot help without initializing Ledger", async () => {
    for (const args of [["-h"], ["--help"], ["add_attachment", "--help"]]) {
      const res = await runCliArgv(args);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("--content-file");
      expect(res.stderr).toBe("");
    }
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(join(work, ".ledger"))).toBe(false);
  });

  it("rejects malformed arguments before spawning a server or creating a database", async () => {
    for (const value of ["{", "null", "true", "[]", '""', "0", "", "DO_NOT_PRINT_THIS"]) {
      const res = await runCliArgv(["server_info", value]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("JSON object");
      expect(res.stderr).not.toContain("DO_NOT_PRINT_THIS");
    }
    const repeated = await runCliArgv(["add_attachment", "{}", "--content-file", "first", "--content-file=second"]);
    expect(repeated.code).toBe(2);
    expect(repeated.stderr).toContain("only once");
    expect(existsSync(dbPath)).toBe(false);
  });
});
