import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { createLedger, addAttachment } from "../src/ops.js";

// Runs the published command against a private home, as after npm install -g.
let home: string, pkg: string;
const node = process.execPath;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "ledger-setup-"))); pkg = copyPackage("first"); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** A second copy stands for an installation under another Node version. */
function copyPackage(name: string): string {
  const root = join(home, name, "node_modules", "bug-ledger-mcp"); mkdirSync(root, { recursive: true });
  for (const path of ["dist", "scripts", "package.json"]) cpSync(resolve(path), join(root, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules")); return root;
}
const run = (args: string[], options: { from?: string; with?: string; env?: NodeJS.ProcessEnv } = {}) => spawnSync(options.with ?? node, [join(options.from ?? pkg, "scripts", "cli.mjs"), ...args],
  { cwd: home, env: { PATH: `${dirname(node)}:/usr/bin:/bin`, HOME: home, NODE_OPTIONS: process.env.NODE_OPTIONS, VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME, ...options.env }, encoding: "utf8", timeout: 25000 });
const claude = () => (JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as { mcpServers: { ledger: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.ledger;
const opencode = () => (JSON.parse(readFileSync(join(home, ".config/opencode/opencode.jsonc"), "utf8")) as { mcp: { ledger: { command: string[]; environment: Record<string, string> } } }).mcp.ledger;
const ok = (result: ReturnType<typeof run>) => { expect(result.status, result.stderr).toBe(0); return result.stdout; };
const refused = (result: ReturnType<typeof run>) => { expect(result.status, result.stdout).toBe(2); expect(result.stderr).not.toMatch(/\n\s+at /); return result.stderr; };
const defaultDatabase = () => join(home, ".ledger", "ledger-v20.db");

describe("switch-database", () => {
  const paths = () => [claude().env.LEDGER_DB, opencode().environment.LEDGER_DB];
  function pair() {
    const from = join(home, "current.db"), to = join(home, "verified copy.db");
    ok(run(["setup", "claude", "--database", from]));
    ok(run(["setup", "opencode"]));
    const db = openDb(from);
    try { createLedger(db, { name: "original", project_key: "sample", repo_path: home }); }
    finally { db.close(); }
    copyFileSync(from, to);
    return { from, to, args: ["switch-database", "--from", from, "--database", to] };
  }

  it("previews, requires closed clients and changes both profiles only after backup and probe", () => {
    const { from, to, args } = pair();
    const before = readFileSync(from);
    expect(ok(run(args))).toContain("Preview only");
    expect(paths()).toEqual([from, from]);
    expect(existsSync(join(home, ".ledger/backups"))).toBe(false);
    const copy = join(home, ".ledger/backups/snapshot.db");
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(from, copy);
    expect(refused(run([...args.slice(0, -1), copy]))).toContain("Keep backup files untouched");
    const apply = [...args, "--confirm-writers-paused"];
    const held = openDb(from);
    try { expect(refused(run(apply))).toMatch(/busy|Close clients/); }
    finally { held.close(); }
    expect(paths()).toEqual([from, from]);
    expect(ok(run(apply))).toContain("Verified Ledger backup:");
    expect(paths()).toEqual([to, to]);
    expect(JSON.parse(ok(run(["doctor"]))).database).toBe(to);
    expect(readFileSync(from)).toEqual(before);
    expect(readFileSync(to)).toEqual(before);
  }, 30000);

  it.each(["from", "to"] as const)("rejects equal counts with a changed row in %s, including the WAL", side => {
    const data = pair();
    const db = new Database(data[side]);
    try {
      db.pragma("journal_mode = WAL");
      db.prepare("UPDATE ledgers SET name='divergent'").run();
      expect(refused(run([...data.args, "--confirm-writers-paused"]))).toMatch(/row changed/);
      expect(paths()).toEqual([data.from, data.from]);
      expect(db.prepare("SELECT name FROM ledgers").pluck().get()).toBe("divergent");
    } finally { db.close(); }
  });

  it.skipIf(process.getuid?.() === 0)("undoes a failed second settings edit and can finish a verified partial switch", () => {
    const { from, to, args } = pair(), second = join(home, ".config/opencode");
    const apply = [...args, "--confirm-writers-paused"];
    chmodSync(second, 0o500);
    try { expect(refused(run(apply))).toContain("Restored prior settings for claude"); }
    finally { chmodSync(second, 0o700); }
    expect(paths()).toEqual([from, from]);
    const file = join(home, ".claude.json");
    writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
    expect(paths()).toEqual([to, from]);
    ok(run(apply));
    expect(paths()).toEqual([to, to]);
  }, 30000);

  it("requires the verified checksum for a schema upgrade and preserves the original", async () => {
    const source = join(home, "legacy.db"), destination = join(home, "current.db");
    const db = new Database(source);
    db.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    db.close();
    const before = readFileSync(source);
    const server = join(pkg, "dist/index.js");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { ledger: {
      command: node, args: [server], env: { LEDGER_DB: source, OTHER: "preserved" },
    } } }));
    const { copy_sha256 } = await copyUpgradeDb({ source, destination, writers_paused: true });
    const args = ["switch-database", "--from", source, "--database", destination, "--server", server, "--confirm-writers-paused"];
    expect(refused(run(args))).toContain("--copy-sha256");
    expect(refused(run([...args, "--copy-sha256", "0".repeat(64)]))).toContain("copy changed");
    expect(claude().env.LEDGER_DB).toBe(source);
    expect(ok(run([...args, "--copy-sha256", copy_sha256]))).toContain("Switched 1");
    expect(claude().env).toEqual({ LEDGER_DB: destination, OTHER: "preserved", LEDGER_REQUIRE_EXISTING_DB: "1" });
    expect(readFileSync(source)).toEqual(before);
  }, 30000);
});

describe("bug-ledger-mcp setup", () => {
  it("reports the selected installation's commit independently of its version and any database", () => {
    const stamp = join(pkg, "dist/build-info.json");
    const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
    writeFileSync(stamp, JSON.stringify({ version, commit: "abc1234-dirty" }));
    expect(ok(run(["--version"]))).toBe(version + "\n");
    expect(ok(run(["-v"]))).toBe(version + "\n");
    expect(ok(run(["--commit"]))).toBe("abc1234-dirty\n");
    expect(ok(run(["--help"]))).toContain("--commit");
    refused(run(["--commit", "extra"]));
    for (const flag of ["--version", "-v", "build-native"]) expect(refused(run([flag, "extra"]))).toContain("takes no arguments");
    for (const value of ["{}", "{", JSON.stringify({ version, commit: " " })]) {
      writeFileSync(stamp, value);
      expect(refused(run(["--commit"]))).toContain("build identity");
    }
    rmSync(stamp);
    expect(refused(run(["--commit"]))).toMatch(/build-info\.json.*npm run build/);
    expect(readdirSync(home)).toEqual(["first"]);
  });

  it("refuses the retired Gemini CLI, leaves its settings alone and still registers Antigravity beside them", () => {
    const retired = join(home, ".gemini/settings.json"), settings = join(home, ".gemini/config/mcp_config.json");
    // An entry left by an older release, and invalid JSON after it: nothing may read or edit this file.
    const left = '{ "mcpServers": { "ledger": { "command": "node", "args": ["/old/dist/index.js"] } } } trailing';
    mkdirSync(dirname(retired));
    writeFileSync(retired, left);
    expect(ok(run(["setup", "--help"]))).toContain("with <client>: claude, codex, antigravity, opencode.");
    expect(refused(run(["setup", "gemini"]))).toContain("choose a client: claude, codex, antigravity, opencode.");
    expect(existsSync(defaultDatabase())).toBe(false);
    ok(run(["setup", "antigravity"]));
    expect(JSON.parse(readFileSync(settings, "utf8")).mcpServers.ledger).toMatchObject({
      args: [join(pkg, "dist/index.js")], env: { LEDGER_DB: defaultDatabase() },
    });
    expect(JSON.parse(ok(run(["doctor"]))).clients).toEqual(["antigravity"]);
    const next = join(copyPackage("next"), "dist/index.js");
    ok(run(["upgrade", "--server", next]));
    expect(JSON.parse(readFileSync(settings, "utf8")).mcpServers.ledger.args).toEqual([next]);
    expect(readFileSync(retired, "utf8")).toBe(left);
  });

  it("uses the active Claude and Antigravity profiles throughout setup, inspection and release switches", () => {
    const env = { CLAUDE_CONFIG_DIR: join(home, "claude work"), LEDGER_AGY_CONFIG: join(home, "agy work/mcp_config.json") };
    const files = [join(env.CLAUDE_CONFIG_DIR, ".claude.json"), env.LEDGER_AGY_CONFIG];
    const defaults = [join(home, ".claude.json"), join(home, ".gemini/config/mcp_config.json")];
    for (const path of [...files, ...defaults]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{"keep":true}');
    }
    const database = join(home, "chosen.db");
    ok(run(["setup", "claude", "--database", database], { env }));
    ok(run(["setup", "antigravity"], { env }));
    expect(JSON.parse(ok(run(["doctor"], { env })))).toMatchObject({ clients: ["claude", "antigravity"], database });
    expect(refused(run(["doctor"]))).toMatch(/No registered.*profile switch/);
    expect(ok(run(["backup"], { env }))).toContain("Verified Ledger backup");
    const other = copyPackage("second");
    for (const [action, release] of [["upgrade", other], ["rollback", pkg]]) {
      const server = join(release, "dist/index.js");
      ok(run([action, "--server", server], { env }));
      for (const path of files) expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
        keep: true, mcpServers: { ledger: { args: [server], env: { LEDGER_DB: database } } },
      });
      for (const path of defaults) expect(readFileSync(path, "utf8")).toBe('{"keep":true}');
    }
  });

  it.each([
    ["claude", ".claude.json", "CLAUDE_CONFIG_DIR", "second"],
    ["opencode", ".config/opencode/opencode.jsonc", "XDG_CONFIG_HOME", "second"],
    ["opencode", ".config/opencode/opencode.jsonc", "LEDGER_OPENCODE_CONFIG", "second/custom.json"],
    ["antigravity", ".gemini/config/mcp_config.json", "LEDGER_AGY_CONFIG", "second/custom.json"],
  ])("keeps the previous %s registration at %s visible when %s changes", (client, name, key, selected) => {
    const database = join(home, "shared.db");
    ok(run(["setup", client, "--database", database]));
    const prior = join(home, name);
    const before = readFileSync(prior);
    const env = { [key]: join(home, selected) };
    const message = refused(run(["setup", client], { env }));
    expect(message).toContain(prior);
    expect(message).toContain("--database");
    expect(existsSync(defaultDatabase())).toBe(false);
    expect(existsSync(join(home, "second"))).toBe(false);
    ok(run(["setup", client, "--database", database], { env }));
    expect(JSON.parse(ok(run(["doctor"], { env }))).database).toBe(database);
    expect(readFileSync(prior)).toEqual(before);
  });

  it("checks inactive Codex settings on a copy and ignores an unrelated profile", () => {
    const prior = join(home, ".codex/config.toml"), source = '[mcp_servers.ledger]\ncommand = "node"\n';
    mkdirSync(dirname(prior));
    writeFileSync(prior, source);
    const env = { CODEX_HOME: join(home, "second"), PATH: home };
    const unavailable = refused(run(["setup", "claude"], { env }));
    expect(unavailable).toContain("codex CLI");
    expect(unavailable).toContain("--database");
    expect(existsSync(defaultDatabase())).toBe(false);
    const command = join(home, "codex");
    writeFileSync(command, `#!${node}
      const fs = require('node:fs'), { join } = require('node:path');
      if (process.argv.slice(2).join(' ') !== 'mcp get ledger --json') process.exit(9);
      const file = join(process.env.CODEX_HOME, 'config.toml');
      if (file === ${JSON.stringify(prior)}) process.exit(10);
      if (fs.readFileSync(file, 'utf8') !== ${JSON.stringify(source)}) {
        console.error("Error: No MCP server named 'ledger' found.");
        process.exit(1);
      }
      console.log(JSON.stringify({name: 'ledger', transport: {command: 'node'}}));
    `, { mode: 0o700 });
    const message = refused(run(["setup", "claude"], { env }));
    expect(message).toContain("registered in an inactive profile at " + prior);
    expect(readFileSync(prior, "utf8")).toBe(source);
    expect(existsSync(defaultDatabase())).toBe(false);
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
    writeFileSync(prior, '[mcp_servers.other]\ncommand = "node"\n');
    ok(run(["setup", "claude"], { env }));
  });

  it.each(["symlink before ..", "relative PATH", "literal TOML path"])("keeps the Codex registration through setup and upgrade with a %s", scenario => {
    const profile = join(home, "real/work");
    mkdirSync(profile, { recursive: true });
    mkdirSync(join(home, "real/child"));
    symlinkSync(join(home, "real/child"), join(home, "alias"));
    const env = {
      CODEX_HOME: scenario === "symlink before .." ? home + "/alias/../work" : profile,
      PATH: scenario === "relative PATH" ? "./bin" : join(home, "bin"),
    };
    const database = join(home, "existing.db");
    openDb(database).close();
    const literal = scenario === "literal TOML path";
    const from = literal ? copyPackage('release "one"') : pkg;
    const original = join(from, "dist/index.js");
    const token = literal ? "'" + original + "'" : JSON.stringify(original);
    const config = join(profile, "config.toml");
    const source = `[mcp_servers.ledger]
command = ${JSON.stringify(node)}
args = [${token}] # keep
[mcp_servers.ledger.env]
LEDGER_DB = ${JSON.stringify(database)}
LEDGER_REQUIRE_EXISTING_DB = "1"
`;
    writeFileSync(config, source);
    mkdirSync(join(home, "bin"));
    // Read the active or staged file in the child, as codex mcp get does.
    writeFileSync(join(home, "bin/codex"), `#!${node}
      if (process.argv.slice(2).join(" ") !== "mcp get ledger --json") process.exit(9);
      const text = require("node:fs").readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
      const arg = text.match(/^args = \\[([^\\n]+)\\] # keep$/m)[1];
      const server = arg.startsWith("'") ? arg.slice(1, -1) : JSON.parse(arg);
      console.log(JSON.stringify({name: "ledger", transport: {command: process.execPath, args: [server],
        env: {LEDGER_DB: ${JSON.stringify(database)}, LEDGER_REQUIRE_EXISTING_DB: "1"}}}));
    `, { mode: 0o700 });
    ok(run(["setup", "claude"], { from, env }));
    expect(claude().env.LEDGER_DB).toBe(database);
    expect(existsSync(defaultDatabase())).toBe(false);
    expect(JSON.parse(ok(run(["doctor"], { from, env })))).toMatchObject({ clients: ["codex", "claude"], database });
    const target = join(copyPackage("next"), "dist/index.js");
    if (literal) {
      const ambiguous = source + "# " + JSON.stringify(original) + "\n";
      writeFileSync(config, ambiguous);
      refused(run(["upgrade", "--server", target], { from, env }));
      expect(readFileSync(config, "utf8")).toBe(ambiguous);
      expect(claude().args).toEqual([original]);
      writeFileSync(config, source);
    }
    ok(run(["upgrade", "--server", target], { from, env }));
    expect(readFileSync(config, "utf8")).toBe(source.replace(token, JSON.stringify(target)));
    expect(claude().args).toEqual([target]);
    expect(existsSync(join(home, "work"))).toBe(false);
  });

  it("prepares a new Codex profile and identifies the database if registration fails", () => {
    const database = join(home, "my work.db"), env = { PATH: home, CODEX_HOME: join(home, "new profile/codex") };
    writeFileSync(join(home, "codex"), `#!${node}
      if (!require("node:fs").existsSync(process.env.CODEX_HOME)) process.exit(8);
      if (process.argv[3] === "get") {
        console.error("Error: No MCP server named 'ledger' found.");
        process.exit(1);
      }
      console.error("private client diagnostic");
      process.exit(process.argv[3] === "add" ? 3 : 9);
    `, { mode: 0o700 });
    const message = refused(run(["setup", "codex", "--database", database], { env }));
    expect(message).toContain("codex mcp add failed (exit 3)");
    expect(statSync(env.CODEX_HOME).mode & 0o777).toBe(0o700);
    expect(existsSync(join(home, ".codex"))).toBe(false);
    expect(message).not.toContain("private client diagnostic");
    expect(message).toContain(database);
    expect(message).toContain("--database");
    openDb(database, { initialize: false }).close();
    ok(run(["setup", "claude", "--database", database], { env }));
    expect(claude().env.LEDGER_DB).toBe(database);
    expect(existsSync(defaultDatabase())).toBe(false);
  });

  it("allows explicit recovery when the old inactive profile cannot be parsed", () => {
    const env = { LEDGER_AGY_CONFIG: join(home, "selected/mcp_config.json") };
    const prior = join(home, ".gemini/config/mcp_config.json");
    mkdirSync(dirname(prior), { recursive: true });
    writeFileSync(prior, "incomplete");
    const message = refused(run(["setup", "antigravity"], { env }));
    expect(message).toContain("inactive profile");
    expect(message).toContain("--database");
    expect(existsSync(defaultDatabase())).toBe(false);
    const database = join(home, "existing.sqlite");
    openDb(database).close();
    ok(run(["setup", "antigravity", "--database", database], { env }));
    expect(JSON.parse(ok(run(["doctor"], { env }))).database).toBe(database);
    expect(readFileSync(prior, "utf8")).toBe("incomplete");
  });

  it("uses Claude's existing .config.json before .claude.json and preserves the inactive file", () => {
    const legacy = join(home, ".claude/.config.json"), inactive = join(home, ".claude.json");
    mkdirSync(dirname(legacy));
    writeFileSync(legacy, "{}");
    writeFileSync(inactive, '{"keep":true}');
    ok(run(["setup", "claude"]));
    expect(JSON.parse(readFileSync(legacy, "utf8")).mcpServers.ledger.env.LEDGER_DB).toBe(defaultDatabase());
    expect(readFileSync(inactive, "utf8")).toBe('{"keep":true}');
    expect(JSON.parse(ok(run(["doctor"]))).clients).toEqual(["claude"]);
  });

  it("leaves a new path available for retry when the native lock helper cannot load", () => {
    const helper = join(pkg, "dist/native-capture.node"), path = join(home, "work.db");
    const args = ["setup", "claude", "--database", path];
    rmSync(helper);
    expect(refused(run(args))).toContain(join(pkg, "scripts/cli.mjs"));
    expect(existsSync(path)).toBe(false);
    writeFileSync(helper, "incompatible fixture");
    const error = refused(run(args));
    expect(error).toContain("database locks");
    expect(error).toContain(helper);
    expect(error).toContain("build-native using the full path");
    expect(error).not.toContain("a file now exists");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
    copyFileSync(resolve("dist/native-capture.node"), helper);
    ok(run(args));
    expect(JSON.parse(ok(run(["doctor"]))).database).toBe(path);
  });

  it("reports the retained database and failed helper so first setup can retry the same path", () => {
    const helper = join(pkg, "dist/db-file-helper"), path = join(home, "retry.db");
    const args = ["setup", "claude", "--database", path];
    writeFileSync(helper, "#!/bin/sh\nexit 13\n");
    const error = refused(run(args));
    expect(error).toContain("a file now exists at " + path);
    expect(error).toContain("status 13");
    expect(error).toContain(helper);
    expect(error).toContain("build-native");
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
    const before = statSync(path, { bigint: true });
    copyFileSync(resolve("dist/db-file-helper"), helper);
    ok(run(args));
    expect(claude().env.LEDGER_DB).toBe(path);
    expect(statSync(path, { bigint: true }).ino).toBe(before.ino);
  });

  it.each(process.getuid?.() === 0 ? [0o755] : [0o755, 0o500])("can retry first setup after fixing guard directory mode %i", mode => {
    const env = { VITEST_ACCOUNT_HOME: join(home, "account") };
    const guard = join(env.VITEST_ACCOUNT_HOME, ".ledger/inode-guards");
    mkdirSync(guard, { recursive: true });
    chmodSync(guard, mode);
    try {
      expect(refused(run(["setup", "claude"], { env }))).toContain(guard);
      expect(existsSync(defaultDatabase())).toBe(false);
      expect(existsSync(join(home, ".claude.json"))).toBe(false);
    } finally { chmodSync(guard, 0o700); }
    ok(run(["setup", "claude"], { env }));
    expect(JSON.parse(ok(run(["doctor"], { env }))).database).toBe(defaultDatabase());
  });

  it("rejects ambiguous existing-only settings before setup or direct startup can create a database", () => {
    const path = join(home, "missing.db");
    for (const value of ["true", "false", "", " 1", "2"]) {
      const env = { LEDGER_DB: path, LEDGER_REQUIRE_EXISTING_DB: value };
      expect(refused(run(["setup", "claude"], { env }))).toContain("LEDGER_REQUIRE_EXISTING_DB");
      const direct = run([], { env });
      expect(direct.status).toBe(1);
      expect(direct.stderr).toContain("LEDGER_REQUIRE_EXISTING_DB");
      expect(existsSync(path)).toBe(false);
      expect(existsSync(join(home, ".claude.json"))).toBe(false);
    }
    const env = { LEDGER_DB: path, LEDGER_REQUIRE_EXISTING_DB: "1" };
    expect(refused(run(["setup", "claude"], { env }))).toContain("requires an existing database");
    expect(existsSync(path)).toBe(false);
    ok(run(["setup", "claude"], { env: { ...env, LEDGER_REQUIRE_EXISTING_DB: "0" } }));
    expect(claude().env).toMatchObject(env);
    expect(refused(run(["setup", "claude"], { env: { ...env, LEDGER_REQUIRE_EXISTING_DB: "yes" } }))).toContain("LEDGER_REQUIRE_EXISTING_DB");
    ok(run(["setup", "claude"], { env }));
  });

  it("uses the default client directories for empty directory overrides", () => {
    const env = { XDG_CONFIG_HOME: "", CODEX_HOME: "", CLAUDE_CONFIG_DIR: "" };
    ok(run(["setup", "opencode"], { env }));
    expect(opencode().environment.LEDGER_DB).toBe(defaultDatabase());
    expect(JSON.parse(ok(run(["doctor"], { env }))).clients).toEqual(["opencode"]);
    expect(JSON.parse(ok(run(["doctor"]))).clients).toEqual(["opencode"]);
  });

  it("keeps help, invalid database arguments and settings paths free of side effects", () => {
    expect(ok(run(["setup", "claude", "--database", "--help"]))).toContain("Usage:");
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "LEDGER_AGY_CONFIG", "LEDGER_OPENCODE_CONFIG"]) {
      expect(refused(run(["setup", "claude"], { env: { [key]: "relative" } }))).toContain(key);
    }
    for (const key of ["LEDGER_AGY_CONFIG", "LEDGER_OPENCODE_CONFIG"]) {
      expect(refused(run(["setup", "claude"], { env: { [key]: "" } }))).toContain(key);
    }
    for (const value of ["--server", "", "  ", "missing/", "missing/.", "~/ledger.db"]) refused(run(["setup", "claude", "--database", value]));
    expect(refused(run(["setup", "claude"], { env: { LEDGER_DB: "~/ledger.db" } }))).toContain("$HOME");
    for (const path of [".claude.json", ".claude/.config.json", ".codex/config.toml", ".claude.json/data.db", ".codex",
      ".config/opencode/opencode.json", ".config/opencode/opencode.jsonc"]) {
      expect(refused(run(["setup", "claude", "--database", join(home, path)]))).toContain("settings file");
    }
    expect(refused(run(["setup", "codex"], { env: { PATH: home } }))).toMatch(/codex CLI.*PATH/);
    expect(readdirSync(home)).toEqual(["first"]);
  });

  it("explains how to build an unbuilt upgrade target without touching the active install", () => {
    ok(run(["setup", "claude"]));
    const before = claude(), checkout = copyPackage("source checkout");
    mkdirSync(join(checkout, "src"));
    rmSync(join(checkout, "dist"), { recursive: true });
    expect(refused(run(["upgrade"], { from: checkout }))).toMatch(/Missing dist\/index.js.*npm run build.*upgrade --server/);
    expect(claude()).toEqual(before);
    expect(existsSync(join(home, ".ledger/backups"))).toBe(false);
  });

  it("reports invalid maintenance syntax before suggesting first setup", () => {
    for (const args of [["doctor", "--running-commit", " "], ["backup", "--typo"], ["upgrade", "--server", "relative"], ["rollback"]]) {
      const error = refused(run(args));
      expect(error).toContain(args[0]);
      expect(error).not.toContain("No registered");
    }
    expect(refused(run(["doctor"]))).toContain("setup <client>");
    rmSync(join(pkg, "dist/index.js"));
    expect(refused(run(["setup", "claude"]))).toContain("npm run build");
    expect(refused(run([]))).toContain("npm run build");
    const call = spawnSync(node, [join(pkg, "scripts/mcp-call.mjs"), "server_info"], { cwd: home, env: { HOME: home }, encoding: "utf8" });
    expect(refused(call)).toContain("npm run build");
    expect(readdirSync(home)).toEqual(["first"]);
  });

  it("refuses malformed release metadata for doctor and updates without changing settings", () => {
    ok(run(["setup", "claude"]));
    const file = join(pkg, "dist/build-info.json"), settings = join(home, ".claude.json");
    const before = readFileSync(settings, "utf8");
    for (const value of ["{", "null", '{"commit":[],"version":"1"}', '{"commit":"x","version":{}}']) {
      writeFileSync(file, value);
      for (const command of ["--commit", "doctor", "upgrade"]) expect(refused(run([command]))).toContain("build identity");
    }
    expect(readFileSync(settings, "utf8")).toBe(before);
    expect(existsSync(join(home, ".ledger/backups"))).toBe(false);
    expect(ok(run(["backup"]))).toContain("Verified Ledger backup");
  });

  it("keeps the two newest verified backups and never touches other files in the backup folder", () => {
    ok(run(["setup", "claude"]));
    const base = join(home, ".ledger/backups");
    const made = () => readdirSync(base).filter(name => /^ledger-\d{13}-[A-Za-z0-9]{6}$/.test(name)).sort();
    ok(run(["backup"]));
    ok(run(["backup"]));
    expect(made()).toHaveLength(2);
    const [oldest, second] = made();
    // Things this command did not make, or did not finish, stay whatever their age.
    mkdirSync(join(base, "manual-before-upgrade"));
    writeFileSync(join(base, "manual-before-upgrade/ledger.db"), "kept by a person");
    writeFileSync(join(base, "copy.db"), "kept by a person");
    mkdirSync(join(base, "ledger-1000000000000-unfini"));
    writeFileSync(join(base, "ledger-1000000000000-unfini/ledger.partial"), "");
    const third = ok(run(["backup"]));
    expect(third).toContain("Verified Ledger backup");
    const after = made();
    expect(after).toHaveLength(3);   // two finished plus the unfinished one
    expect(after).not.toContain(oldest);
    expect(after).toContain(second);
    expect(existsSync(join(base, "manual-before-upgrade/ledger.db"))).toBe(true);
    expect(existsSync(join(base, "copy.db"))).toBe(true);
    expect(existsSync(join(base, "ledger-1000000000000-unfini/ledger.partial"))).toBe(true);
    const finished = after.filter(name => existsSync(join(base, name, "ledger.db")));
    expect(finished).toHaveLength(2);
  });

  it("shows both paths and avoids suggesting rollback to an incomplete release", () => {
    ok(run(["setup", "claude"]));
    const from = copyPackage("replacement"), oldServer = join(pkg, "dist/index.js");
    const stamp = join(pkg, "dist/build-info.json"), original = readFileSync(stamp);
    rmSync(stamp);
    const error = refused(run(["doctor"], { from }));
    expect(error).toContain(join(from, "dist/index.js"));
    expect(error).toContain(oldServer);
    expect(error).toContain("Cannot read Ledger build identity");
    const upgrade = run(["upgrade"], { from });
    expect(ok(upgrade)).not.toContain("rollback --server");
    expect(upgrade.stderr).toContain("Repair that installation before switching back");
    expect(claude().args[0]).toBe(join(from, "dist/index.js"));
    const back = ["rollback", "--server", oldServer];
    expect(refused(run(back, { from }))).toContain("Cannot read Ledger build identity");
    writeFileSync(stamp, original);
    ok(run(back, { from }));
    expect(claude().args[0]).toBe(oldServer);
  });

  it("warns when matching commit labels cannot distinguish local builds and identifies an unstamped rollback", () => {
    ok(run(["setup", "claude"]));
    const file = join(pkg, "dist/build-info.json"), info = JSON.parse(readFileSync(file, "utf8"));
    for (const commit of ["abc1234", "abc1234-dirty", "abc1234-status-unknown", "unknown"]) {
      writeFileSync(file, JSON.stringify({ ...info, commit }));
      const check = run(["doctor", "--running-commit", commit]);
      expect(JSON.parse(ok(check))).toMatchObject({ configured_commit: commit, running_commit: commit });
      if (commit === "abc1234") expect(check.stderr).not.toContain("unverified");
      else expect(check.stderr).toMatch(/unverified.*built_at/);
    }
    expect(refused(run(["doctor", "--running-commit", "abc1234"]))).toContain("differs");
    const other = copyPackage("next"), target = join(pkg, "dist/index.js");
    ok(run(["upgrade"], { from: other }));
    expect(ok(run(["rollback", "--server", target], { from: other }))).toContain(JSON.stringify(target) + " (commit unknown)");
    expect(claude().args[0]).toBe(target);
  });

  it("blocks creation inside npm packages and warns without blocking legacy backups", () => {
    const database = join(pkg, "operator.db"), alias = join(home, "package");
    symlinkSync(pkg, alias);
    expect(refused(run(["setup", "claude", "--database", join(alias, "operator.db")]))).toContain("node_modules");
    expect(existsSync(database)).toBe(false);
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
    writeFileSync(database, "");
    const direct = run([], { env: { LEDGER_DB: database } });
    expect(direct.status).toBe(1);
    expect(direct.stderr).toContain("node_modules");
    expect(statSync(database).size).toBe(0);
    const prior = join(home, "prior.db");
    openDb(prior).close();
    copyFileSync(prior, database);
    ok(run(["setup", "claude", "--database", database]));
    const doctor = run(["doctor"]);
    expect(JSON.parse(ok(doctor)).database).toBe(database);
    expect(doctor.stderr).toContain("inside node_modules");
    expect(ok(run(["backup"]))).toContain("Verified Ledger backup");
  });

  it("resolves relative database arguments through existing symlinks before parent traversal", () => {
    const directory = join(home, "actual", "nested");
    mkdirSync(directory, { recursive: true });
    symlinkSync(directory, join(home, "link"));
    const relative = "link/../selected.db";
    ok(run(["setup", "claude", "--database", relative]));
    ok(run(["setup", "opencode"], { env: { LEDGER_DB: relative } }));
    const actual = join(home, "actual", "selected.db");
    expect(claude().env.LEDGER_DB).toBe(actual);
    expect(opencode().environment.LEDGER_DB).toBe(actual);
    expect(existsSync(actual)).toBe(true);
    expect(existsSync(join(home, "selected.db"))).toBe(false);
  });

  it("keeps new databases out of reserved paths without blocking a backup copy", () => {
    const account = join(home, "account");
    const env = { VITEST_ACCOUNT_HOME: account };
    for (const path of [".ledger", ".ledger/backups", ".LEDGER/BACKUPS", ".ledger/logs", ".ledger/logs/ledger-2039-07.jsonl",
      "account/.ledger/inode-guards", "account/.ledger/inode-guards/gate-0"]) {
      const result = run(["setup", "claude", "--database", path], { env });
      expect(refused(result)).toContain("reserved");
      expect(readdirSync(home)).toEqual(["first"]);
    }
    const copy = join(home, ".ledger/backups/copy.db");
    ok(run(["setup", "claude", "--database", copy], { env }));
    expect(claude().env.LEDGER_DB).toBe(copy);
    expect(ok(run(["backup"], { env }))).toContain("Verified Ledger backup");
  });

  it("refuses direct startup on an empty monthly log before SQLite initializes it", () => {
    const file = join(home, ".ledger/logs/ledger-2039-07.jsonl");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "", { mode: 0o600 });
    const result = run([], { env: { LEDGER_DB: file } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reserved");
    expect(statSync(file).size).toBe(0);
  });

  it("allows recovery of an existing database in a reserved log directory", () => {
    const original = join(home, "source.db"), saved = join(home, ".ledger/logs/ledger-2039-07.jsonl");
    openDb(original).close();
    mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
    copyFileSync(original, saved);
    ok(run(["setup", "claude", "--database", saved]));
    expect(claude().env.LEDGER_DB).toBe(saved);
    expect(ok(run(["backup", "--deep"]))).toContain("Verified Ledger backup");
  });

  it("refuses a release containing the real database even if a temporary probe would succeed", () => {
    const other = copyPackage("second"), target = join(other, "dist/index.js");
    const database = join(other, "dist/active.db"), alias = join(home, "candidate.js");
    symlinkSync(target, alias);
    // Reproduce a legacy placement without creating a new database under node_modules.
    const originalDb = join(home, "prior.db");
    openDb(originalDb).close();
    copyFileSync(originalDb, database);
    ok(run(["setup", "claude", "--database", database]));
    const config = join(home, ".claude.json"), original = readFileSync(config, "utf8");
    for (const command of ["upgrade", "rollback"]) {
      expect(refused(run([command, "--server", alias]))).toContain("dist directory");
      expect(readFileSync(config, "utf8")).toBe(original);
      expect(existsSync(join(home, ".ledger/backups"))).toBe(false);
    }
    const broken = original.replace(claude().args[0], alias);
    writeFileSync(config, broken);
    expect(refused(run(["doctor", "--probe"]))).toContain("dist directory");
    expect(readFileSync(config, "utf8")).toBe(broken);
    expect(ok(run(["backup"]))).toContain("Verified Ledger backup");
    ok(run(["rollback", "--server", join(pkg, "dist/index.js")]));
    expect(JSON.parse(ok(run(["doctor", "--probe"])))).toMatchObject({ database, startup_probe: "passed" });
  });

  it("refuses uneditable or ambiguous settings before initializing the database", () => {
    const config = join(home, ".config/opencode/opencode.jsonc");
    mkdirSync(dirname(config), { recursive: true });
    for (const body of ["", "// local servers", '{"mcp":{"ledger":{"enabled":false,"enabled":true}}}',
      '{"mcp":{"ledger":{"disabled":true,"disabled":false}}}']) {
      writeFileSync(config, body);
      const result = run(["setup", "opencode"]);
      expect(refused(result)).toContain(body.startsWith("{") ? "duplicate Ledger" : "unsupported structure");
      expect(result.stdout).not.toContain("Creating");
      expect(readFileSync(config, "utf8")).toBe(body);
      expect(existsSync(defaultDatabase())).toBe(false);
    }
  });

  it("rejects a saved Node file without execute permission on repeat setup", () => {
    ok(run(["setup", "claude"]));
    const command = join(home, "node");
    writeFileSync(command, "fixture", { mode: 0o600 });
    const source = JSON.stringify({ mcpServers: { ledger: { ...claude(), command } } });
    const config = join(home, ".claude.json");
    writeFileSync(config, source);
    expect(refused(run(["setup", "claude"]))).toContain("not executable");
    expect(readFileSync(config, "utf8")).toBe(source);
  });

  it("reports unusable saved upload directories without failing a healthy startup or editing settings", () => {
    ok(run(["setup", "claude"]));
    ok(run(["setup", "opencode"]));
    const claudePath = join(home, ".claude.json"), openPath = join(home, ".config/opencode/opencode.jsonc");
    const entries = { claude: claude(), opencode: opencode() };
    const save = () => {
      writeFileSync(claudePath, JSON.stringify({ mcpServers: { ledger: entries.claude } }));
      writeFileSync(openPath, JSON.stringify({ mcp: { ledger: entries.opencode } }));
    };
    const missing = join(home, "missing");
    entries.claude.env.LEDGER_ATTACHMENT_DIR = "relative";
    entries.opencode.environment.LEDGER_ATTACHMENT_DIR = missing;
    save();
    const report = run(["doctor", "--probe"], { env: { LEDGER_ATTACHMENT_DIR: home } });
    expect(JSON.parse(ok(report)).startup_probe).toBe("passed");
    for (const client of ["claude", "opencode"]) expect(report.stderr).toContain(client + " cannot use its saved LEDGER_ATTACHMENT_DIR");
    expect({ claude: claude(), opencode: opencode() }).toEqual(entries);
    expect(existsSync(missing)).toBe(false);
    mkdirSync(missing);
    entries.claude.env.LEDGER_ATTACHMENT_DIR = claudePath;
    save();
    const file = run(["doctor"]);
    ok(file);
    expect(file.stderr).toContain("claude cannot use");
    expect(file.stderr).not.toContain("opencode cannot use");
    entries.claude.env.LEDGER_ATTACHMENT_DIR = missing;
    save();
    const valid = run(["doctor"], { env: { LEDGER_ATTACHMENT_DIR: "relative" } });
    ok(valid);
    expect(valid.stderr).not.toContain("LEDGER_ATTACHMENT_DIR");
  });

  it("probes the configured release only on request and cleans up its disposable database", () => {
    ok(run(["setup", "claude"]));
    const other = copyPackage("diagnostics"), settings = claude(), before = readFileSync(defaultDatabase());
    const env = { TMPDIR: home };
    const doctor = (...args: string[]) => run(["doctor", ...args], { from: other, env });
    const saved = JSON.parse(ok(doctor()));
    expect(saved.startup_probe).toBe("skipped");
    const marker = join(home, "path"), hook = join(home, "probe.mjs");
    writeFileSync(hook, `
      import { writeFileSync } from "node:fs";
      if (process.argv[1] === ${JSON.stringify(settings.args[0])}) writeFileSync(${JSON.stringify(marker)}, process.env.LEDGER_DB);
    `);
    const result = run(["doctor", "--probe", "--running-commit", saved.configured_commit], {
      from: other, env: { ...env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(hook)}` },
    });
    expect(JSON.parse(ok(result))).toMatchObject({ startup_probe: "passed", running_commit: saved.configured_commit });
    const path = readFileSync(marker, "utf8");
    expect(path).not.toBe(defaultDatabase());
    expect(existsSync(dirname(path))).toBe(false);
    rmSync(join(pkg, "dist/stdio-precision.js"));
    expect(JSON.parse(ok(doctor("--running-commit", saved.configured_commit))).startup_probe).toBe("skipped");
    expect(refused(doctor("--running-commit", saved.configured_commit, "--probe"))).toContain("Server startup probe failed");
    for (const args of [["--probe", "--probe"], ["--running-commit", "--probe"], ["--probe", "extra"]]) {
      expect(refused(doctor(...args))).toContain("Expected doctor");
    }
    expect(readdirSync(home).filter(name => name.startsWith("ledger-probe-"))).toEqual([]);
    expect(claude()).toEqual(settings);
    expect(readFileSync(defaultDatabase())).toEqual(before);
  });

  it("reports disabled clients without enabling them or preventing backup and setup elsewhere", () => {
    ok(run(["setup", "opencode"]));
    const config = join(home, ".config/opencode/opencode.jsonc");
    const before = JSON.stringify({ mcp: { ledger: { ...opencode(), enabled: false } } });
    writeFileSync(config, before);
    expect(refused(run(["setup", "opencode"]))).toContain("disabled");
    ok(run(["setup", "claude"]));
    for (const client of ["claude", "opencode"]) {
      const invalid = spawnSync(node, [join(pkg, "scripts/install-mcp.mjs"), client, "--server", ""],
        { env: { HOME: home }, encoding: "utf8", timeout: 5000 });
      expect(refused(invalid)).toContain("--server must be an explicit absolute path");
    }
    const result = run(["doctor"]);
    expect(refused(result)).toContain("disabled");
    expect(JSON.parse(result.stdout).disabled_clients).toEqual(["opencode"]);
    expect(ok(run(["backup"]))).toContain("Verified Ledger backup");
    expect(readFileSync(config, "utf8")).toBe(before);
    const next = copyPackage("next");
    const output = ok(run(["upgrade"], { from: next }));
    expect(output).toContain("Restart claude and check server_info");
    expect(readFileSync(config, "utf8")).toBe(before.replace(pkg, next));
  });

  it("preserves each client's server alias during a guard-only upgrade", () => {
    ok(run(["setup", "claude"]));
    ok(run(["setup", "opencode"]));
    const server = claude().args[0];
    for (const name of [".claude.json", ".config/opencode/opencode.jsonc"]) {
      const path = join(home, name), alias = path + ".server";
      symlinkSync(server, alias);
      writeFileSync(path, readFileSync(path, "utf8").replace(server, alias).replace("LEDGER_REQUIRE_EXISTING_DB", "PRESERVE_ME"));
    }
    expect(ok(run(["upgrade", "--server", server]))).toContain("Repaired");
    expect(claude().args[0]).toBe(join(home, ".claude.json.server"));
    expect(opencode().command[1]).toBe(join(home, ".config/opencode/opencode.jsonc.server"));
    for (const env of [claude().env, opencode().environment]) {
      expect(env).toMatchObject({ PRESERVE_ME: "1", LEDGER_REQUIRE_EXISTING_DB: "1" });
    }
  });

  it("reports the guard repair and stale running build even with a disabled client", () => {
    ok(run(["setup", "opencode"]));
    ok(run(["setup", "claude"]));
    const config = join(home, ".claude.json"), entry = claude();
    delete entry.env.LEDGER_REQUIRE_EXISTING_DB;
    const saved = JSON.stringify({ mcpServers: { ledger: entry } });
    writeFileSync(config, saved);
    const other = join(home, ".config/opencode/opencode.jsonc");
    const disabled = JSON.stringify({ mcp: { ledger: { ...opencode(), enabled: false } } });
    writeFileSync(other, disabled);
    const result = run(["doctor", "--running-commit", "different"]);
    const error = refused(result);
    expect(JSON.parse(result.stdout)).toMatchObject({
      disabled_clients: ["opencode"], missing_existing_db_guard: ["claude"], running_commit: "different",
    });
    expect(error).toContain("missing database guard for claude");
    expect(error).toContain("upgrade --server '" + join(pkg, "dist/index.js") + "'");
    expect(error).toContain("Running build differs");
    expect(error).toContain("disabled in opencode");
    expect(readFileSync(config, "utf8")).toBe(saved);
    expect(readFileSync(other, "utf8")).toBe(disabled);
  });

  it("detects and repairs only the missing guard, then refuses a missing database", () => {
    ok(run(["setup", "claude"]));
    const config = join(home, ".claude.json"), entry = claude();
    delete entry.env.LEDGER_REQUIRE_EXISTING_DB;
    const before = JSON.stringify({ mcpServers: { ledger: entry }, other: "keep" });
    writeFileSync(config, before);
    expect(refused(run(["doctor"]))).toContain("guard");
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(ok(run(["setup", "claude"]))).toContain("repaired");
    expect(claude().env.LEDGER_REQUIRE_EXISTING_DB).toBe("1");
    expect(JSON.parse(readFileSync(config, "utf8")).other).toBe("keep");
    expect(refused(run(["doctor", "--running-commit", "different"]))).toContain("Restart");
    rmSync(defaultDatabase());
    for (const args of [["doctor"], ["backup"], ["upgrade"], ["setup", "antigravity"]]) {
      const error = refused(run(args));
      expect(error).toContain(defaultDatabase());
      expect(error).toContain(config);
      expect(error).toContain("stop writers");
    }
    const result = spawnSync(node, claude().args, { input: "", encoding: "utf8", timeout: 5000,
      env: { HOME: home, ...claude().env, NODE_OPTIONS: process.env.NODE_OPTIONS, VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME } });
    expect(result.stderr).toContain("does not exist");
    expect(existsSync(defaultDatabase())).toBe(false);
  });

  it("backs up a read-only source without relaxing setup or sidecar restrictions", () => {
    ok(run(["setup", "claude"]));
    const path = defaultDatabase(), db = openDb(path);
    try {
      const { ledger_id } = createLedger(db, { project_key: "readonly", name: "original", repo_path: home });
      addAttachment(db, { ledger_id, actor_id: "test", name: "detail", content: "preserved" });
    } finally { db.close(); }
    const before = readFileSync(path);
    chmodSync(path, 0o400);
    const result = run(["backup", "--deep"]);
    const file = ok(result).trim().split("Verified Ledger backup: ")[1];
    expect(result.stderr).toContain("Verified attachment contents: 1");
    const copy = new Database(file, { readonly: true, fileMustExist: true });
    try { expect(copy.prepare("SELECT content FROM attachments").pluck().get()).toBe("preserved"); }
    finally { copy.close(); }
    if (process.getuid?.() !== 0) expect(refused(run(["setup", "claude"]))).toContain("writable");
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readFileSync(path)).toEqual(before);
    const alias = join(home, "other.db-wal"), config = join(home, ".claude.json");
    symlinkSync(path, alias);
    writeFileSync(config, readFileSync(config, "utf8").replace(path, alias));
    expect(refused(run(["backup"]))).toContain("sidecar");
  });

  it("names an unusable backup directory before changing clients", () => {
    ok(run(["setup", "claude"]));
    const before = claude(), base = join(home, ".ledger/backups");
    writeFileSync(base, "existing file");
    for (const args of [["backup"], ["upgrade", "--server", join(copyPackage("next"), "dist/index.js")]]) {
      const error = refused(run(args));
      expect(error).toContain(base);
      expect(error).toContain("No clients changed");
      expect(readFileSync(base, "utf8")).toBe("existing file");
      expect(claude()).toEqual(before);
    }
  });

  it("retains the copy without claiming success if the backup directory cannot be synced", () => {
    ok(run(["setup", "claude"]));
    const hook = join(home, "sync.mjs");
    writeFileSync(hook, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync, sync = fs.fsyncSync;
      let published = false;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (from.endsWith("ledger.partial")) published = true;
      };
      fs.fsyncSync = fd => {
        if (published && fs.fstatSync(fd).isDirectory()) throw Error("fixture sync failure");
        sync(fd);
      };
      syncBuiltinESMExports();
    `);
    const result = run(["backup"], { env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(hook)}` } });
    expect(refused(result)).toContain("Durability is unconfirmed. fixture sync failure");
    expect(result.stdout).not.toContain("Verified Ledger backup");
    const base = join(home, ".ledger/backups");
    const file = join(base, readdirSync(base)[0], "ledger.db");
    expect(result.stderr).toContain(file);
    expect(existsSync(file)).toBe(true);
  });

  it("allows WAL checkpoints on the source while checking snapshot attachments", () => {
    ok(run(["setup", "claude"]));
    const db = openDb(defaultDatabase());
    try {
      db.exec("CREATE TABLE checkpoint_probe(id INTEGER PRIMARY KEY)");
      db.pragma("wal_checkpoint(TRUNCATE)");
      // Write after the copy is complete, at the real verification query.
      const hook = join(pkg, "checkpoint.mjs");
      writeFileSync(hook, `
        import Database from "better-sqlite3";
        import { connectSqlite } from "./dist/db.js";
        const prepare = Database.prototype.prepare;
        Database.prototype.prepare = function(sql, ...args) {
          if (this.name.endsWith("ledger.partial") && sql.includes("FROM attachments")) {
            const writer = connectSqlite(${JSON.stringify(defaultDatabase())}, { fileMustExist: true });
            try {
              writer.exec("INSERT INTO checkpoint_probe VALUES(1)");
              const { log, checkpointed } = writer.pragma("wal_checkpoint(PASSIVE)")[0];
              if (log > 0 && checkpointed === log) console.error("Source checkpoint complete");
            } finally { writer.close(); }
          }
          return prepare.call(this, sql, ...args);
        };
      `);
      const backup = run(["backup", "--deep"], { env: { NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? "") + " --import=" + JSON.stringify(hook)).trim() } });
      const path = ok(backup).trim().split("Verified Ledger backup: ")[1];
      expect(backup.stderr).toContain("Source checkpoint complete");
      expect(db.prepare("SELECT count(*) FROM checkpoint_probe").pluck().get()).toBe(1);
      const snapshot = new Database(path, { fileMustExist: true, readonly: true });
      try { expect(snapshot.prepare("SELECT count(*) FROM checkpoint_probe").pluck().get()).toBe(0); }
      finally { snapshot.close(); }
    } finally { db.close(); }
  });

  it("checks attachment bytes on the backup only when requested and retains a failing snapshot", () => {
    ok(run(["setup", "claude"]));
    const db = openDb(defaultDatabase());
    try {
      const { ledger_id } = createLedger(db, { project_key: "backup", name: "sample", repo_path: home });
      const { attachment_id } = addAttachment(db, { ledger_id, actor_id: "tester", name: "trace", content: "trace-1" });
      const deep = run(["backup", "--deep"]);
      expect(ok(deep)).toContain("Verified Ledger backup");
      expect(deep.stderr).toContain("Verified attachment contents: 1");
      db.prepare("UPDATE attachments SET content='trace-2' WHERE id=?").run(attachment_id);
      expect(ok(run(["backup"]))).toContain("Verified Ledger backup");
      const bad = run(["backup", "--deep"]);
      const message = refused(bad);
      expect(message).toContain(attachment_id);
      expect(message).not.toContain("trace-2");
      expect(bad.stdout).not.toContain("Verified Ledger backup");
      const partial = message.trim().split("Incomplete snapshot at ")[1];
      expect(partial).toMatch(/ledger\.partial$/);
      expect(existsSync(partial)).toBe(true);
      expect(existsSync(join(dirname(partial), "ledger.db"))).toBe(false);
      expect(db.prepare("SELECT content FROM attachments WHERE id=?").pluck().get(attachment_id)).toBe("trace-2");
      refused(run(["backup", "--deep", "--deep"]));
    } finally { db.close(); }
  });

  it("backs up committed WAL rows and switches both ways without undoing later writes", () => {
    ok(run(["setup", "claude"])); ok(run(["setup", "opencode"]));
    const other = copyPackage("next"), db = openDb(defaultDatabase());
    try {
      for (const [root, commit] of [[pkg, "aa12345"], [other, "bb54321"]]) {
        const stamp = join(root, "dist/build-info.json");
        writeFileSync(stamp, JSON.stringify({ ...JSON.parse(readFileSync(stamp, "utf8")), commit }));
      }
      db.exec("CREATE TABLE example(id INTEGER); INSERT INTO example VALUES(7)");
      expect(existsSync(defaultDatabase() + "-wal")).toBe(true);
      const backup = run(["backup"]);
      const path = ok(backup).trim().split("Verified Ledger backup: ")[1];
      expect(backup.stderr).toContain(`Backed up ${defaultDatabase()} (schema 20, 0 ledgers)`);
      expect(backup.stderr).toContain(`Snapshot size is ${statSync(path).size} bytes. Kept the 2 newest verified backups.`);
      expect(backup.stdout.trim()).toBe("Verified Ledger backup: " + path);
      const copy = new Database(path, { fileMustExist: true, readonly: true });
      try { expect(copy.prepare("SELECT id FROM example").pluck().get()).toBe(7); }
      finally { copy.close(); }
      const switching = run(["upgrade"], { from: other });
      expect(ok(switching)).toContain("rollback --server '" + join(pkg, "dist/index.js") + "'");
      expect(switching.stderr).toMatch(/Clients use .* @ aa12345.*Upgrade targets .* @ bb54321.*older build/);
      expect(opencode().command[1]).toBe(join(other, "dist/index.js"));
      expect(claude().args[0]).toBe(opencode().command[1]);
      const stale = run(["doctor"]);
      expect(JSON.parse(ok(stale)).server).toBe(join(other, "dist/index.js"));
      expect(stale.stderr).toMatch(/this CLI uses .* @ aa12345.*clients use .* @ bb54321/);
      expect(stale.stderr).toContain("This copy may be older");
      const matching = run(["doctor"], { from: other });
      ok(matching);
      expect(matching.stderr).not.toContain("This copy may be older");
      const localStamp = join(pkg, "dist/build-info.json"), stamp = readFileSync(localStamp);
      rmSync(localStamp);
      const incomplete = run(["doctor"]);
      ok(incomplete);
      expect(incomplete.stderr).toMatch(/build unknown.*clients use .* @ bb54321/);
      writeFileSync(localStamp, stamp);
      db.exec("INSERT INTO example VALUES(9)");
      ok(run(["rollback", "--server", join(pkg, "dist/index.js")], { from: other }));
      expect(claude().args[0]).toBe(join(pkg, "dist/index.js"));
      expect(opencode().command[1]).toBe(claude().args[0]);
      expect(claude().env.LEDGER_DB).toBe(defaultDatabase());
      expect(db.prepare("SELECT id FROM example ORDER BY id").pluck().all()).toEqual([7,9]);
    } finally { db.close(); }
  });

  it("rejects a successful startup against the wrong file or a replaced file", () => {
    const selected = join(home, "selected.db"), other = join(home, "other.db");
    openDb(selected).close();
    openDb(other).close();
    const hook = join(home, "redirect.mjs");
    writeFileSync(hook, `
      import { renameSync } from "node:fs";
      if (process.argv[1] === ${JSON.stringify(join(pkg, "dist/index.js"))}) {
        if (process.env.REPLACE_DB) renameSync(${JSON.stringify(other)}, process.env.LEDGER_DB);
        else process.env.LEDGER_DB = ${JSON.stringify(other)};
      }
    `);
    const env = { NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? "") + " --import=" + hook).trim() };
    const args = ["setup", "claude", "--database", selected];
    expect(refused(run(args, { env }))).toContain("did not confirm the selected database");
    expect(refused(run(args, { env: { ...env, REPLACE_DB: "1" } }))).toContain("Database replaced during setup");
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  it("rechecks each client's database alias after probing a release", () => {
    ok(run(["setup", "claude"]));
    ok(run(["setup", "opencode"]));
    const config = join(home, ".claude.json"), alias = join(home, "active.db"), other = join(home, "other.db");
    openDb(other).close();
    symlinkSync(defaultDatabase(), alias);
    const before = readFileSync(config, "utf8").replace(defaultDatabase(), alias);
    writeFileSync(config, before);
    const candidate = join(copyPackage("next"), "dist/index.js");
    const hook = join(home, "retarget.mjs");
    writeFileSync(hook, `
      import { unlinkSync, symlinkSync } from "node:fs";
      if (process.argv[1] === ${JSON.stringify(candidate)}) {
        unlinkSync(${JSON.stringify(alias)});
        symlinkSync(${JSON.stringify(other)}, ${JSON.stringify(alias)});
      }
    `);
    const result = run(["upgrade", "--server", candidate], {
      env: { NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? "") + " --import=" + hook).trim() },
    });
    expect(realpathSync(alias)).toBe(other);
    expect(refused(result)).toContain("claude: registered database path changed");
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(opencode().command[1]).toBe(join(pkg, "dist/index.js"));
  });

  it("leaves settings intact if the candidate fails its startup probe", () => {
    ok(run(["setup", "claude"]));
    const other = copyPackage("bad"), before = claude();
    writeFileSync(join(other, "dist/index.js"), "process.exit(1)");
    expect(refused(run(["upgrade", "--server", join(other, "dist/index.js")]))).toContain("No clients changed");
    expect(claude()).toEqual(before);
  });

  it("reports a missing package in an incomplete release instead of a Node stack frame", () => {
    ok(run(["setup", "claude"]));
    const other = copyPackage("incomplete"), before = claude();
    rmSync(join(other, "node_modules"));
    const error = refused(run(["upgrade", "--server", join(other, "dist/index.js")]));
    expect(error).toContain("Cannot find package");
    expect(error).toContain("No clients changed");
    expect(claude()).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0)("names the settings directory that prevented a release switch", () => {
    ok(run(["setup", "claude"]));
    ok(run(["setup", "antigravity"]));
    const directory = join(home, ".gemini/config"), before = claude();
    const original = readFileSync(join(directory, "mcp_config.json"));
    chmodSync(directory, 0o500);
    try {
      const error = refused(run(["upgrade", "--server", join(copyPackage("next"), "dist/index.js")]));
      expect(error).toContain(directory);
      expect(error).toContain("write access");
      expect(error).toContain("Restored prior settings for claude");
      expect(claude()).toEqual(before);
      expect(readFileSync(join(directory, "mcp_config.json"))).toEqual(original);
    } finally { chmodSync(directory, 0o700); }
  });

  it("restores the first client when publishing the second fails, and recovers a split rollout", () => {
    ok(run(["setup", "claude"])); ok(run(["setup", "opencode"]));
    const old = claude(), next = copyPackage("next");
    const hook = join(home, "fail-second.mjs");
    writeFileSync(hook, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const link = fs.linkSync, sync = fs.fsyncSync;
      let published = false, failed = false;
      fs.linkSync = (source, dest) => {
        if (source.includes(".ledger-install-") && dest.endsWith("opencode.jsonc")) {
          if (!process.env.AFTER_PUBLICATION) { failed = true; throw Error("simulated full disk"); }
          published = true;
        }
        if (failed && process.env.FAIL_RESTORE && source.includes(".ledger-install-") && dest.endsWith(".claude.json")) {
          throw Error("simulated recovery failure");
        }
        return link(source, dest);
      };
      fs.fsyncSync = fd => {
        if (published && !failed) { failed = true; throw Error("simulated directory sync failure"); }
        return sync(fd);
      };
      syncBuiltinESMExports();
    `);
    const NODE_OPTIONS = ((process.env.NODE_OPTIONS ?? "") + " --import=" + hook).trim();
    const copies = () => readdirSync(home).filter(name => name.startsWith("..claude.json.ledger-backup-"))
      .map(name => join(home, name, "config"));
    const restored = run(["upgrade"], { from: next, env: { NODE_OPTIONS } });
    expect(refused(restored)).toContain("opencode: configuration write failed");
    expect(copies()).toHaveLength(2);
    for (const path of copies()) expect(restored.stdout + restored.stderr).toContain(path);
    expect(claude()).toEqual(old);
    expect(opencode().command[1]).toBe(old.args[0]);
    expect(refused(run(["upgrade"], { from: next, env: { NODE_OPTIONS, AFTER_PUBLICATION: "1" } })))
      .toContain("Restored prior settings for opencode, claude");
    expect(claude()).toEqual(old);
    expect(opencode().command[1]).toBe(old.args[0]);
    const previous = copies();
    const partial = run(["upgrade"], { from: next, env: { NODE_OPTIONS, FAIL_RESTORE: "1" } });
    expect(refused(partial)).toContain("Clients may point to different releases. Inspect retained settings for claude. Run doctor");
    const retained = copies().filter(path => !previous.includes(path));
    expect(retained).toHaveLength(2);
    for (const path of retained) expect(partial.stdout + partial.stderr).toContain(path);
    expect(claude().args[0]).toBe(join(next, "dist/index.js"));
    expect(opencode().command[1]).toBe(old.args[0]);
    const disagreement = refused(run(["doctor"]));
    expect(disagreement).toContain("rollback --server");
    expect(disagreement).toContain(old.args[0]);
    expect(disagreement).toContain(join(next, "dist/index.js"));
    expect(ok(run(["backup"]))).toContain("Verified Ledger backup");
    ok(run(["rollback", "--server", old.args[0]]));
    expect(claude()).toEqual(old);
    expect(opencode().command[1]).toBe(old.args[0]);
  });

  it("reports a third client's different database before suggesting a release switch", () => {
    for (const client of ["claude", "antigravity", "opencode"]) ok(run(["setup", client]));
    const other = join(home, "other.db"), target = claude().args[0];
    openDb(other).close();
    const first = join(home, ".claude.json"), last = join(home, ".config/opencode/opencode.jsonc");
    writeFileSync(first, readFileSync(first, "utf8").replace(target, join(copyPackage("next"), "dist/index.js")));
    writeFileSync(last, readFileSync(last, "utf8").replace(defaultDatabase(), other));
    for (const args of [["doctor"], ["backup"], ["rollback", "--server", target]]) {
      const error = refused(run(args));
      expect(error).toContain(defaultDatabase());
      expect(error).toContain(other);
      expect(error).toContain("LEDGER_DB");
      expect(error).not.toMatch(/rollback --server|undefined/);
    }
    expect(opencode().environment.LEDGER_DB).toBe(other);
    expect(existsSync(join(home, ".ledger/backups"))).toBe(false);
  });

  it.each(["ledger-v20-current-20261120.db", "work.sqlite", "prior.SQLITE3"])("does not silently create a default alongside %s", name => {
    const dated = join(home, ".ledger", name);
    mkdirSync(dirname(dated));
    openDb(dated).close();
    expect(refused(run(["setup", "claude"]))).toContain("--database");
    expect(existsSync(defaultDatabase())).toBe(false);
    ok(run(["setup", "claude", "--database", dated]));
    expect(claude().env.LEDGER_DB).toBe(dated);
  });

  it("creates one database and shares it between clients", () => {
    expect(ok(run(["setup", "claude"]))).toContain(`Creating the Ledger database at ${defaultDatabase()}`);
    expect(ok(run(["setup", "opencode"]))).not.toContain("Creating");
    expect(claude()).toMatchObject({ command: node, args: [join(pkg, "dist", "index.js")], env: { LEDGER_DB: defaultDatabase() } }); expect(opencode().environment.LEDGER_DB).toBe(defaultDatabase());
    expect(ok(run(["setup", "claude"]))).toContain("already installed");
  });

  it("uses the database other clients share when none is given, and creates no second one", () => {
    const database = join(home, "mine.db"), other = join(home, "other.db"); ok(run(["setup", "claude", "--database", database]));
    for (const result of [run(["setup", "opencode", "--database", other]), run(["setup", "opencode"], { env: { LEDGER_DB: other } })]) expect(refused(result)).toContain(`other clients already use the database at ${database}`);
    expect(existsSync(other)).toBe(false); symlinkSync(database, join(home, "alias.db")); ok(run(["setup", "opencode", "--database", join(home, "alias.db")]));
    expect(opencode().environment.LEDGER_DB).toBe(database); expect(existsSync(join(home, ".ledger", "ledger-v20.db"))).toBe(false);
  });

  it("changes no client when this copy cannot use the database", () => {
    const old = join(home, "old.db"), db = new Database(old); db.exec("CREATE TABLE t(x)"); db.pragma("application_id = 1279543122"); db.pragma("user_version = 13"); db.close();
    expect(refused(run(["setup", "claude", "--database", old]))).toMatch(/could not open the database.*No client was changed/s); expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  it("previews and repairs only missing Node commands, preserving the registration and unrelated settings", () => {
    ok(run(["setup", "claude"]));
    ok(run(["setup", "opencode"]));
    const paths = [join(home, ".claude.json"), join(home, ".config/opencode/opencode.jsonc")];
    const missing = join(home, "removed", "node"), replacement = join(home, "new runtime", "node");
    mkdirSync(dirname(replacement)); symlinkSync(node, replacement);
    const files = () => paths.map(path => readFileSync(path, "utf8"));
    const original = files();
    const saved = original.map((source, i) => (i ? "// shared " + missing + "\n" : "") + source.replace(node, missing));
    paths.forEach((path, i) => writeFileSync(path, saved[i]));
    const args = ["repair-node", "--node", replacement];
    expect(refused(run(["doctor"]))).toContain("repair-node");
    const preview = ok(run(args));
    for (const expected of ["Preview only", ...paths, missing, replacement, defaultDatabase()]) expect(preview).toContain(expected);
    expect(files()).toEqual(saved);
    expect(existsSync(join(home, ".ledger/backups"))).toBe(false);
    const result = ok(run([...args, "--client", "claude", "--apply"]));
    expect(result).toContain("Verified Ledger backup");
    expect(result).toContain("claude: previous settings retained at");
    expect(files()).toEqual([original[0].replace(node, replacement), saved[1]]);
    expect(refused(run([...args, "--client", "claude", "--apply"]))).toContain("No matching missing");
    ok(run(["repair-node", "--node", node, "--apply"]));
    expect(files()).toEqual([original[0].replace(node, replacement), "// shared " + missing + "\n" + original[1]]);
    ok(run(["doctor", "--probe"]));
  });

  it("rejects unverified Node repairs before changing any client settings", () => {
    ok(run(["setup", "claude"]));
    const file = join(home, ".claude.json"), missing = join(home, "gone", "node");
    const entry = claude(); entry.command = missing;
    delete entry.env.LEDGER_REQUIRE_EXISTING_DB;
    const original = JSON.stringify({ mcpServers: { ledger: entry, other: { command: missing } } });
    writeFileSync(file, original);
    const broken = join(home, "node"); writeFileSync(broken, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    for (const options of [[], ["--node", "node"], ["--node", node, "--node", node], ["--node", node, "--client", "unknown"], ["--node", node, "--apply", "--apply"]]) {
      refused(run(["repair-node", ...options]));
    }
    expect(refused(run(["repair-node", "--node", broken, "--apply"]))).toContain("failed to open the backup copy");
    expect(readFileSync(file, "utf8")).toBe(original);
    ok(run(["repair-node", "--node", node, "--apply"]));
    expect(readFileSync(file, "utf8")).toBe(original.replace(missing, node));
  });

  it("explains how to register again after the registered Node or Ledger was removed", () => {
    const oldNode = join(home, "old-node", "bin", "node"); mkdirSync(dirname(oldNode), { recursive: true }); copyFileSync(node, oldNode);
    const env = process.platform === "darwin" ? { DYLD_LIBRARY_PATH: join(dirname(node), "..", "lib") } : {}; ok(run(["setup", "claude"], { with: oldNode, env })); expect(claude().command).toBe(oldNode);
    rmSync(join(home, "old-node"), { recursive: true }); const settings = readFileSync(join(home, ".claude.json"), "utf8");
    for (const client of ["claude", "opencode"]) {
      const message = refused(run(["setup", client]));
      expect(message).toContain(`Node at ${oldNode}, which no longer exists`);
      expect(message).toContain("Restore Node");
      expect(message).toContain(defaultDatabase());
    }
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(settings);
    writeFileSync(join(home, ".claude.json"), "{}"); ok(run(["setup", "claude"])); const second = copyPackage("second"); rmSync(join(home, "first"), { recursive: true });
    expect(refused(run(["setup", "claude"], { from: second }))).toContain(`a Ledger server at ${join(home, "first")}`);
  });

  it("reports every missing Node command before recommending rollback", () => {
    ok(run(["setup", "claude"]));
    ok(run(["setup", "opencode"]));
    const from = copyPackage("next");
    const files = [join(home, ".claude.json"), join(home, ".config/opencode/opencode.jsonc")];
    const originals = files.map(file => readFileSync(file, "utf8"));
    const nodes = [join(home, "one/node"), join(home, "two/node")];
    files.forEach((file, i) => writeFileSync(file, originals[i].replace(node, nodes[i])));
    rmSync(join(pkg, "dist/index.js"));
    const message = refused(run(["doctor"], { from }));
    for (const path of [...files, ...nodes, defaultDatabase()]) expect(message).toContain(path);
    expect(message).toContain("mcpServers.ledger.command in " + files[0]);
    expect(message).toContain("mcp.ledger.command[0] in " + files[1]);
    expect(message).not.toContain("rollback --server");
    expect(ok(run(["backup"], { from }))).toContain("Verified Ledger backup");
    writeFileSync(files[0], originals[0]);
    const partial = refused(run(["doctor"], { from }));
    expect(partial).toContain(nodes[1]);
    expect(partial).not.toContain("rollback --server");
    writeFileSync(files[1], originals[1]);
    expect(refused(run(["doctor"], { from }))).toContain("rollback --server");
  });

  it("quotes the guard repair command for the shell", () => {
    const from = copyPackage("release $HOME's copy");
    ok(run(["setup", "claude"], { from }));
    const entry = claude();
    delete entry.env.LEDGER_REQUIRE_EXISTING_DB;
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { ledger: entry } }));
    const error = refused(run(["doctor"], { from }));
    const hint = error.match(/upgrade --server .+/)?.[0];
    expect(hint).toBeDefined();
    const parsed = spawnSync("/bin/sh", ["-c", 'set -- ' + hint + '\n[ "$#" = 3 ] && printf %s "$3"'], { env: { HOME: home }, encoding: "utf8" });
    expect(parsed.status, parsed.stderr).toBe(0);
    expect(parsed.stdout).toBe(join(from, "dist/index.js"));
  });

  it("points schema refusals at the registered CLI without switching clients or files", () => {
    ok(run(["setup", "claude"]));
    const from = copyPackage("second"), config = join(home, ".claude.json"), file = defaultDatabase();
    const db = new Database(file);
    db.pragma("user_version = 19");
    db.close();
    const settings = readFileSync(config), original = readFileSync(file);
    for (const args of [["doctor"], ["upgrade"], ["rollback", "--server", join(pkg, "dist/index.js")]]) {
      const error = refused(run(args, { from }));
      expect(error).toContain("older schema");
      expect(error).toContain(join(pkg, "scripts/cli.mjs"));
      expect(error).not.toContain(join(from, "scripts/cli.mjs"));
    }
    expect(refused(run(["doctor"]))).not.toContain("registered CLI");
    // Backup reads just the saved database path. The executable may be missing.
    rmSync(pkg, { recursive: true });
    expect(refused(run(["backup"], { from }))).toContain("older schema");
    expect(readFileSync(config)).toEqual(settings);
    expect(readFileSync(file)).toEqual(original);
    expect(existsSync(join(home, ".ledger", "backups"))).toBe(false);
  });

  it("says when a client still uses another installed copy instead of calling it installed", () => {
    ok(run(["setup", "opencode"])); const second = copyPackage("second"), message = refused(run(["setup", "opencode"], { from: second }));
    expect(message).toContain(join(pkg, "dist", "index.js")); expect(message).toContain(join(second, "dist", "index.js"));
    expect(message).toContain("run setup from the registered release");
    expect(message).toContain(join(pkg, "scripts", "cli.mjs"));
    expect(message).toContain("may be older");
    expect(message).toContain("upgrade --server"); expect(message).not.toContain("delete");
    expect(refused(run(["setup", "claude"], { from: second }))).toMatch(/opencode uses server .*No database was opened/s); expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  it("repairs a removed release across clients without deleting registrations", () => {
    ok(run(["setup", "claude"])); ok(run(["setup", "opencode"])); const second = copyPackage("second");
    const config = join(home, ".claude.json");
    const before = JSON.stringify({ mcpServers: { ledger: { ...claude(), timeout: 12345 } }, other: "keep" });
    writeFileSync(config, before);
    expect(refused(run(["setup", "claude"], { from: second }))).toContain("claude, opencode");
    rmSync(join(home, "first"), { recursive: true });
    const message = refused(run(["setup", "claude"], { from: second }));
    expect(message).toContain("claude, opencode");
    expect(message).toContain("rollback --server");
    expect(message).toContain(defaultDatabase());
    expect(ok(run(["backup"], { from: second }))).toContain("Verified Ledger backup");
    const replacement = join(second, "dist/index.js");
    expect(ok(run(["--help"], { from: second }))).toContain("use rollback even for a newer release");
    const upgrade = refused(run(["upgrade", "--server", replacement], { from: second }));
    expect(upgrade).toContain("rollback --server");
    expect(upgrade).toContain("newer compatible release");
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(ok(run(["rollback", "--server", replacement], { from: second }))).toContain("Verified Ledger backup");
    expect(readFileSync(config, "utf8")).toBe(before.replace(pkg, second));
    expect(opencode().command[1]).toBe(replacement);
    expect(JSON.parse(ok(run(["doctor"], { from: second }))).database).toBe(defaultDatabase());
  });

  it.skipIf(process.getuid?.() === 0)("says to use sudo when helpers are built in a folder that only root can change", () => {
    chmodSync(join(pkg, "dist"), 0o500);
    try { const result = run(["build-native"]); expect(result.status).toBe(1); expect(result.stderr).toContain("sudo bug-ledger-mcp build-native"); expect(result.stderr).not.toContain("node:fs"); } finally { chmodSync(join(pkg, "dist"), 0o700); }
  });

  it("registers Homebrew's lasting Node path, not the version folder an upgrade deletes", () => {
    const cellar = join(home, "brew", "Cellar", "node@22", "22.99.0"), binary = join(cellar, "bin", "node"); mkdirSync(dirname(binary), { recursive: true }); copyFileSync(node, binary);
    mkdirSync(join(home, "brew", "opt")); symlinkSync(cellar, join(home, "brew", "opt", "node@22")); ok(run(["setup", "claude"], { with: binary }));
    expect(claude().command).toBe(join(home, "brew", "opt", "node@22", "bin", "node"));
  });

  it.each([["20.19.0", "9"], ["22.13.1", "9"], ["23.5.0", "9"]])("names the required Node version on %s instead of crashing", (version, napi) => {
    const hook = join(home, "old.mjs"); writeFileSync(hook, `const versions = { ...process.versions, node: "${version}", napi: "${napi}" }; Object.defineProperty(process, "versions", { value: versions }); Object.defineProperty(process, "version", { value: "v${version}" });`);
    const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(hook)}` };
    for (const args of [["setup", "claude"], []]) expect(refused(run(args, { env }))).toContain(`Node.js 22.14 or newer is required (23.6 or newer on Node 23). This is v${version}`);
    const installer = spawnSync(node, [join(pkg, "scripts/install-mcp.mjs"), "doctor"], { env: { HOME: home, ...env }, encoding: "utf8" });
    expect(installer.status).toBe(2);
    expect(installer.stderr).toContain("23.6 or newer on Node 23");
    const direct = spawnSync(node, [join(pkg, "dist", "index.js")], { env: { PATH: process.env.PATH, HOME: home, VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME, ...env }, encoding: "utf8", timeout: 20000 });
    expect(direct.status).toBe(1); expect(direct.signal).toBeNull(); expect(direct.stderr).toContain("Ledger needs Node.js 22.14 or newer (23.6 or newer on Node 23)");
  });

  it("refuses an unknown client or option without creating anything", () => {
    for (const args of [["setup"], ["setup", "emacs"], ["setup", "claude", "--db", "x"], ["setup", "claude", "codex"], ["install"]]) expect(refused(run(args))).toContain("Usage:"); expect(readdirSync(home)).toEqual(["first"]);
  });
});

it("opens databases through the module that fits the system", () => { const db = openDb(join(home, "x.db")); expect(db.prepare("SELECT 1").pluck().get()).toBe(1); db.close(); });
