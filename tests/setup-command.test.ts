import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";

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
  { env: { PATH: `${dirname(node)}:/usr/bin:/bin`, HOME: home, NODE_OPTIONS: process.env.NODE_OPTIONS, VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME, ...options.env }, encoding: "utf8", timeout: 25000 });
const claude = () => (JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as { mcpServers: { ledger: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.ledger;
const opencode = () => (JSON.parse(readFileSync(join(home, ".config/opencode/opencode.jsonc"), "utf8")) as { mcp: { ledger: { command: string[]; environment: Record<string, string> } } }).mcp.ledger;
const ok = (result: ReturnType<typeof run>) => { expect(result.status, result.stderr).toBe(0); return result.stdout; };
const refused = (result: ReturnType<typeof run>) => { expect(result.status, result.stdout).toBe(2); expect(result.stderr).not.toMatch(/\n\s+at /); return result.stderr; };
const defaultDatabase = () => join(home, ".ledger", "ledger-v20.db");

describe("bug-ledger-mcp setup", () => {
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

  it("explains how to register again after the registered Node or Ledger was removed", () => {
    const oldNode = join(home, "old-node", "bin", "node"); mkdirSync(dirname(oldNode), { recursive: true }); copyFileSync(node, oldNode);
    const env = process.platform === "darwin" ? { DYLD_LIBRARY_PATH: join(dirname(node), "..", "lib") } : {}; ok(run(["setup", "claude"], { with: oldNode, env })); expect(claude().command).toBe(oldNode);
    rmSync(join(home, "old-node"), { recursive: true }); const settings = readFileSync(join(home, ".claude.json"), "utf8");
    for (const client of ["claude", "opencode"]) {
      const message = refused(run(["setup", client]));
      expect(message).toContain(`Node at ${oldNode}, which no longer exists`); expect(message).toContain("claude mcp remove ledger --scope user"); expect(message).toContain(`bug-ledger-mcp setup claude --database ${defaultDatabase()}`);
    }
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(settings);
    writeFileSync(join(home, ".claude.json"), "{}"); ok(run(["setup", "claude"])); const second = copyPackage("second"); rmSync(join(home, "first"), { recursive: true });
    expect(refused(run(["setup", "claude"], { from: second }))).toContain(`a Ledger server at ${join(home, "first")}`);
  });

  it("says when a client still uses another installed copy instead of calling it installed", () => {
    ok(run(["setup", "opencode"])); const second = copyPackage("second"), message = refused(run(["setup", "opencode"], { from: second }));
    expect(message).toContain(join(pkg, "dist", "index.js")); expect(message).toContain(join(second, "dist", "index.js")); expect(message).toContain(`delete the "ledger" entry under "mcp" in ${join(home, ".config/opencode/opencode.jsonc")}`);
    expect(refused(run(["setup", "claude"], { from: second }))).toMatch(/opencode uses server .*To replace this registration:/s); expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  it("lists every client to register again, since one left over would block the rest", () => {
    ok(run(["setup", "claude"])); ok(run(["setup", "opencode"])); const second = copyPackage("second");
    for (const prepare of [() => undefined, () => rmSync(join(home, "first"), { recursive: true })]) {
      prepare(); const message = refused(run(["setup", "claude"], { from: second }));
      expect(message).toContain("claude: run: claude mcp remove ledger --scope user"); expect(message).toContain('opencode: delete the "ledger" entry'); for (const client of ["claude", "opencode"]) expect(message).toContain(`bug-ledger-mcp setup ${client} --database ${defaultDatabase()}`);
    }
    writeFileSync(join(home, ".claude.json"), "{}"); writeFileSync(join(home, ".config/opencode/opencode.jsonc"), "{}"); for (const client of ["claude", "opencode"]) ok(run(["setup", client, "--database", defaultDatabase()], { from: second })); expect(claude().args).toEqual([join(second, "dist", "index.js")]);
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
    for (const args of [["setup", "claude"], []]) expect(refused(run(args, { env }))).toContain(`Node.js 22.14 or newer is required. This is v${version}`);
    const direct = spawnSync(node, [join(pkg, "dist", "index.js")], { env: { PATH: process.env.PATH, HOME: home, VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME, ...env }, encoding: "utf8", timeout: 20000 });
    expect(direct.status).toBe(1); expect(direct.signal).toBeNull(); expect(direct.stderr).toContain("Ledger needs Node.js 22.14 or newer");
  });

  it("refuses an unknown client or option without creating anything", () => {
    for (const args of [["setup"], ["setup", "emacs"], ["setup", "claude", "--db", "x"], ["setup", "claude", "codex"], ["install"]]) expect(refused(run(args))).toContain("Usage:"); expect(readdirSync(home)).toEqual(["first"]);
  });
});

it("opens databases through the module that fits the system", () => { const db = openDb(join(home, "x.db")); expect(db.prepare("SELECT 1").pluck().get()).toBe(1); db.close(); });
