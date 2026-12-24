import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";

const root = process.cwd();
const script = join(root, "scripts", "install-mcp.mjs");
const harnesses = ["codex", "claude", "antigravity", "opencode"] as const;
type Harness = typeof harnesses[number];
let work: string;
let home: string;
let bin: string;
let server: string;
let database: string;
let configs: Record<Harness, string>;
let env: NodeJS.ProcessEnv;

function write(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, { mode: 0o600 });
}
function statePath(): string { return join(work, "codex-state.json"); }
function callLog(): string { return join(work, "calls.jsonl"); }
function calls(): { command: string; args: string[] }[] {
  return existsSync(callLog()) ? readFileSync(callLog(), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
}
function fileSnapshot(path: string) {
  if (!existsSync(path)) return undefined;
  const stat = statSync(path);
  return { bytes: readFileSync(path), mode: stat.mode & 0o777, inode: stat.ino, mtime: stat.mtimeMs };
}
function configSnapshots() {
  return Object.fromEntries(harnesses.map((name) => [name, fileSnapshot(configs[name])]));
}
function databaseSnapshot(path = database) {
  return [path, `${path}-wal`, `${path}-shm`].map((entry) => fileSnapshot(entry));
}
function plainEntry(db = database) {
  return { command: process.execPath, args: [server], env: { LEDGER_DB: db } };
}
function openCodeEntry(db = database) {
  return { type: "local", command: [process.execPath, server], environment: { LEDGER_DB: db }, enabled: true };
}
function setEntry(harness: Harness, db = database): void {
  if (harness === "codex") {
    const entry = { name: "ledger", enabled: true, transport: { type: "stdio", ...plainEntry(db), env_vars: [], cwd: null } };
    write(statePath(), JSON.stringify(entry));
    write(configs.codex, `# preserve Codex settings\n[mcp_servers.ledger]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(server)}]\n[mcp_servers.ledger.env]\nLEDGER_DB = ${JSON.stringify(db)}\n`);
  } else {
    const config = JSON.parse(readFileSync(configs[harness], "utf8"));
    if (harness === "opencode") config.mcp.ledger = openCodeEntry(db);
    else config.mcpServers.ledger = plainEntry(db);
    write(configs[harness], `${JSON.stringify(config, null, 2)}\n`);
  }
}
function savedEntry(harness: Harness): Record<string, unknown> {
  if (harness === "codex") return JSON.parse(readFileSync(statePath(), "utf8")).transport;
  const text = readFileSync(configs[harness], "utf8");
  const config = harness === "opencode" ? ts.parseConfigFileTextToJson(configs[harness], text).config : JSON.parse(text);
  return harness === "opencode" ? config.mcp.ledger : config.mcpServers.ledger;
}
function install(args: string[], extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [script, ...args], { cwd: work, env: { ...env, ...extra }, encoding: "utf8", timeout: 15000 });
}
function newInstall(harness: Harness, db = database, file = server) {
  return install([harness, "--server", file, "--database", db]);
}
type InstallerFault = "file-fsync" | "directory-fsync" | "temporary-unlink" | "temporary-unlink-absent";
function faultModule(faults: InstallerFault[]): string {
  const path = join(work, `installer-fault-${faults.join("-")}.mjs`);
  write(path, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const faults = new Set(${JSON.stringify(faults)});
const originalFsync = fs.fsyncSync;
const originalUnlink = fs.unlinkSync;
const injected = (name) => { const error = new Error("injected " + name + " failure"); error.code = "EIO"; throw error; };
fs.fsyncSync = (descriptor) => {
  const directory = fs.fstatSync(descriptor).isDirectory();
  if (faults.has(directory ? "directory-fsync" : "file-fsync")) injected(directory ? "directory fsync" : "file fsync");
  return Reflect.apply(originalFsync, fs, [descriptor]);
};
fs.unlinkSync = (...args) => {
  if (faults.has("temporary-unlink") && String(args[0]).includes(".ledger-install-")) injected("temporary unlink");
  if (faults.has("temporary-unlink-absent") && String(args[0]).includes(".ledger-install-")) {
    Reflect.apply(originalUnlink, fs, args);
    const error = new Error("injected absent temporary"); error.code = "ENOENT"; throw error;
  }
  return Reflect.apply(originalUnlink, fs, args);
};
syncBuiltinESMExports();
`);
  return path;
}
function faultedInstall(harness: Harness, faults: InstallerFault[]) {
  return spawnSync(process.execPath, ["--import", faultModule(faults), script, harness, "--server", server, "--database", database], {
    cwd: work, env, encoding: "utf8", timeout: 15000,
  });
}
function installerTemporaries(harness: Harness): string[] {
  const target = configs[harness];
  const prefix = `.${basename(target)}.ledger-install-`;
  return readdirSync(dirname(target)).filter(name => name.startsWith(prefix)).map(name => join(dirname(target), name));
}
function installerBackups(harness: Harness): string[] {
  const target = configs[harness], prefix = `.${basename(target)}.ledger-backup-`;
  return readdirSync(dirname(target)).filter(name => name.startsWith(prefix)).map(name => join(dirname(target), name, "config"));
}
function racingInstall(mode: "before-capture" | "new-target" | "open-descriptor") {
  const module = join(work, `race-${mode}.mjs`);
  write(module, `import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const target = ${JSON.stringify(configs.claude)}, mode = ${JSON.stringify(mode)};
const rename = fs.renameSync, link = fs.linkSync;
let descriptor;
const edit = "const fs=require('node:fs'),p=process.argv[1]; const c=JSON.parse(fs.readFileSync(p,'utf8')); c.concurrent_setting='preserve me'; fs.writeFileSync(p,JSON.stringify(c));";
fs.renameSync = (from, to) => {
  if (String(from) === target && String(to).includes('.ledger-backup-')) {
    if (mode === 'before-capture') {
      const child = spawnSync(process.execPath, ['-e', edit, target]);
      if (child.status !== 0) throw new Error('concurrent writer failed');
    }
    if (mode === 'open-descriptor') descriptor = fs.openSync(target, 'r+');
  }
  return Reflect.apply(rename, fs, [from, to]);
};
fs.linkSync = (from, to) => {
  if (String(from).includes('.ledger-install-') && String(to) === target) {
    if (mode === 'new-target') fs.writeFileSync(target, JSON.stringify({ concurrent_setting: 'new file' }), { flag: 'wx' });
    if (mode === 'open-descriptor') {
      const contents = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
      contents.concurrent_setting = 'late descriptor';
      fs.ftruncateSync(descriptor, 0);
      fs.writeSync(descriptor, JSON.stringify(contents), 0, 'utf8');
      fs.closeSync(descriptor);
    }
  }
  return Reflect.apply(link, fs, [from, to]);
};
syncBuiltinESMExports();
`);
  return spawnSync(process.execPath, ["--import", module, script, "claude", "--server", server, "--database", database], {
    cwd: work, env, encoding: "utf8", timeout: 15000,
  });
}

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-mcp-install-")));
  home = join(work, "home"); bin = join(work, "bin");
  server = join(work, "installed-release", "dist", "index.js");
  database = join(work, "data", "shared.db");
  configs = {
    codex: join(home, ".codex", "config.toml"), claude: join(home, ".claude.json"),
    antigravity: join(home, ".gemini", "config", "mcp_config.json"),
    opencode: join(home, ".config", "opencode", "opencode.jsonc"),
  };
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "node"));
  write(server, "throw new Error('installer must not start Ledger');\n");
  openDb(database).close();
  write(configs.codex, "# preserve Codex settings\nmodel = \"fixture\"\n");
  for (const name of ["claude", "antigravity"] as const) {
    write(configs[name], `${JSON.stringify({ keep: name, mcpServers: { other: { url: "https://example.invalid/mcp" } } }, null, 2)}\n`);
  }
  write(configs.opencode, `${JSON.stringify({ keep: "opencode", mcp: { other: { type: "remote", url: "https://example.invalid/mcp" } } }, null, 2)}\n`);
  // Stateful command fixture. Native Codex persistence is checked separately.
  const shim = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const command = path.basename(process.argv[1]);
fs.appendFileSync(process.env.MCP_INSTALL_LOG, JSON.stringify({ command, args }) + '\\n');
if (command !== 'codex') { process.stderr.write('unexpected CLI mutation'); process.exit(91); }
if (args.join(' ') === 'mcp get ledger --json') {
  if (process.env.MCP_CODEX_PROBE_FAIL) { process.stderr.write('config parse failed'); process.exit(1); }
  if (fs.existsSync(process.env.MCP_CODEX_STATE)) process.stdout.write(fs.readFileSync(process.env.MCP_CODEX_STATE));
  else { process.stderr.write("Error: No MCP server named 'ledger' found."); process.exit(1); }
} else if (args[0] === 'mcp' && args[1] === 'add' && args[2] === 'ledger') {
  if (fs.existsSync(process.env.MCP_CODEX_STATE)) { process.stderr.write('already exists'); process.exit(1); }
  const split = args.indexOf('--');
  const envFlag = args.indexOf('--env');
  if (split < 0 || envFlag < 0 || !args[envFlag + 1].startsWith('LEDGER_DB=')) process.exit(92);
  const env = {};
  for (let i=envFlag; i<split; i+=2) {
    const value = args[i+1], separator = value.indexOf('=');
    if (args[i]!=='--env' || separator<1) process.exit(92);
    env[value.slice(0,separator)] = value.slice(separator+1);
  }
  const entry = {name:'ledger',enabled:true,transport:{type:'stdio',command:args[split+1],args:args.slice(split+2),env,env_vars:[],cwd:null}};
  fs.writeFileSync(process.env.MCP_CODEX_STATE, JSON.stringify(entry));
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.appendFileSync(path.join(process.env.CODEX_HOME,'config.toml'), '\\n[mcp_servers.ledger]\\ncommand = '+JSON.stringify(entry.transport.command)+'\\nargs = '+JSON.stringify(entry.transport.args)+'\\n[mcp_servers.ledger.env]\\n'+Object.entries(env).map(([key,value])=>key+' = '+JSON.stringify(value)).join('\\n')+'\\n');
} else { process.stderr.write('unexpected CLI arguments'); process.exit(93); }
`;
  for (const command of ["codex", "claude", "agy", "opencode"]) {
    const target = join(bin, command); write(target, shim); chmodSync(target, 0o700);
  }
  env = {
    HOME: home, CODEX_HOME: join(home, ".codex"), XDG_CONFIG_HOME: join(home, ".config"), PATH: bin,
    LEDGER_AGY_CONFIG: configs.antigravity, LEDGER_OPENCODE_CONFIG: configs.opencode,
    MCP_INSTALL_LOG: callLog(), MCP_CODEX_STATE: statePath(),
  };
});
afterEach(() => { rmSync(work, { recursive: true, force: true }); });

describe("configuration preservation and command wrappers", () => {
  it("inserts an OpenCode entry while preserving JSONC comments and trailing commas", () => {
    const source = '{\n  // keep root comment\n  "keep": "opencode",\n  "mcp": {\n    /* keep this other server */\n    "other": { "type": "remote", "url": "https://example.invalid/mcp", },\n  },\n}\n';
    write(configs.opencode, source);
    chmodSync(configs.opencode, 0o640);
    const before = configSnapshots();
    const result = newInstall("opencode");
    expect(result.status, result.stderr).toBe(0);
    const after = readFileSync(configs.opencode, "utf8");
    expect(after).toContain("// keep root comment");
    expect(after).toContain("/* keep this other server */");
    expect(after).toContain('"other": { "type": "remote", "url": "https://example.invalid/mcp", },');
    const parsed = ts.parseConfigFileTextToJson(configs.opencode, after);
    expect(parsed.error).toBeUndefined();
    expect(parsed.config.mcp.ledger).toMatchObject({ command: [process.execPath, server], environment: { LEDGER_DB: database } });
    expect(statSync(configs.opencode).mode & 0o777).toBe(0o640);
    for (const other of harnesses.filter((name) => name !== "opencode")) expect(fileSnapshot(configs[other])).toEqual(before[other]);
  });

  it.each([
    ["claude", '{\r\n  "keep": 1\r\n}\r\n'],
    ["opencode", '{\r\n  "mcp": {} // keep\r\n}\r\n'],
  ] as const)("preserves CRLF in new %s registration lines", (client, source) => {
    write(configs[client], source);
    const result = newInstall(client);
    expect(result.status, result.stderr).toBe(0);
    const after = readFileSync(configs[client], "utf8");
    expect(after).toContain("keep");
    expect(after).toContain('"ledger"');
    expect(after.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it.each(['{}\n', '{ /* retained */ "keep": true, }\n', '{"mcp": {}}\n'])("can insert into an OpenCode configuration lacking a Ledger entry: %s", (source) => {
    write(configs.opencode, source);
    const result = newInstall("opencode");
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("opencode")).toMatchObject({ command: [process.execPath, server], environment: { LEDGER_DB: database } });
    if (source.includes("retained")) expect(readFileSync(configs.opencode, "utf8")).toContain("/* retained */");
  });

  it("does not rewrite an existing Ledger entry inside commented JSONC", () => {
    const entry = { type: "local", command: [process.execPath, server], environment: { LEDGER_DB: database }, enabled: false };
    write(configs.opencode, `{\n // exact bytes\n "mcp": { "ledger": ${JSON.stringify(entry)}, },\n}\n`);
    const before = configSnapshots();
    expect(install(["opencode"]).status).toBe(0);
    expect(configSnapshots()).toEqual(before);
  });

  it("preserves a dangling configuration symlink", () => {
    rmSync(configs.antigravity);
    const missing = join(work, "missing", "mcp_config.json");
    symlinkSync(missing, configs.antigravity);
    const before = configSnapshots();
    expect(newInstall("antigravity").status).toBe(2);
    expect(lstatSync(configs.antigravity).isSymbolicLink()).toBe(true);
    expect(readlinkSync(configs.antigravity)).toBe(missing);
    expect(existsSync(missing)).toBe(false);
    expect(configSnapshots()).toEqual(before);
  });

  it("refuses selected and unselected harness configurations that alias the same file", () => {
    rmSync(configs.claude);
    symlinkSync(configs.antigravity, configs.claude);
    const before = configSnapshots();
    const dbBefore = databaseSnapshot();
    const result = newInstall("claude");
    expect(result.status).toBe(2);
    expect(configSnapshots()).toEqual(before);
    expect(databaseSnapshot()).toEqual(dbBefore);
    expect(lstatSync(configs.claude).isSymbolicLink()).toBe(true);
    expect(readlinkSync(configs.claude)).toBe(configs.antigravity);
  });

  it("detects configuration aliases through a symlinked parent directory", () => {
    const directory = join(work, "shared-config-directory");
    const alias = join(work, "shared-config-alias");
    const target = join(directory, "settings.json");
    write(target, '{ "mcpServers": {}, "mcp": {}, "keep": "shared" }\n');
    symlinkSync(directory, alias);
    const before = fileSnapshot(target);
    const globals = configSnapshots();
    const result = install(["antigravity", "--server", server, "--database", database], {
      LEDGER_AGY_CONFIG: join(alias, "settings.json"),
      LEDGER_OPENCODE_CONFIG: target,
    });
    expect(result.status).toBe(2);
    expect(fileSnapshot(target)).toEqual(before);
    expect(configSnapshots()).toEqual(globals);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
  });

  it("refuses a selected configuration that is also the requested server file", () => {
    write(configs.claude, "{}\n");
    const before = configSnapshots();
    const dbBefore = databaseSnapshot();
    const result = newInstall("claude", database, configs.claude);
    expect(result.status).toBe(2);
    expect(configSnapshots()).toEqual(before);
    expect(databaseSnapshot()).toEqual(dbBefore);
  });

  it("refuses an unreadable inventory instead of guessing that a Ledger registration is absent", () => {
    const before = configSnapshots();
    const result = install(["claude", "--server", server, "--database", database], { MCP_CODEX_PROBE_FAIL: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("CODEX_HOME");
    expect(result.stderr).toContain("codex mcp get ledger --json");
    expect(result.stderr).not.toContain("config parse failed");
    expect(configSnapshots()).toEqual(before);
    expect(calls().every((call) => call.args[1] === "get")).toBe(true);
  });

  it("refuses a present Codex config when its parser command is unavailable", () => {
    const emptyBin = join(work, "empty-bin");
    mkdirSync(emptyBin);
    const before = configSnapshots();
    const result = install(["claude", "--server", server, "--database", database], { PATH: emptyBin });
    expect(result.status).toBe(2);
    expect(configSnapshots()).toEqual(before);
  });

  it("does not disclose malformed configuration content", () => {
    write(configs.antigravity, '{ "private": "DO_NOT_PRINT_SECRET", broken }');
    const before = configSnapshots();
    const result = newInstall("claude");
    expect(result.status).toBe(2);
    expect(`${result.stdout}${result.stderr}`).not.toContain("DO_NOT_PRINT_SECRET");
    expect(configSnapshots()).toEqual(before);
  });

  it("inserts after an OpenCode entry without a trailing comma and keeps its line comment", () => {
    const source = '{\n  // keep root comment\n  "keep": "opencode", /* inline */\n  "mcp": {\n    "other": { "url": "https://example.invalid//mcp" } // last server\n  }\n}\n';
    write(configs.opencode, source);
    const result = newInstall("opencode");
    expect(result.status, result.stderr).toBe(0);
    const after = readFileSync(configs.opencode, "utf8");
    for (const kept of ["// keep root comment", "/* inline */", "// last server", '"https://example.invalid//mcp"']) expect(after).toContain(kept);
    // The comma joins the previous entry, and that entry's line comment stays on its line.
    expect(after).toContain('"other": { "url": "https://example.invalid//mcp" }, // last server\n    "ledger": {');
    const parsed = ts.parseConfigFileTextToJson(configs.opencode, after);
    expect(parsed.error).toBeUndefined();
    expect(parsed.config.mcp.ledger).toMatchObject(openCodeEntry());
  });

  it("reads a commented OpenCode registration when installing another harness", () => {
    const pathWithSlashes = database.replace(/\/shared\.db$/, "//shared.db");
    write(configs.opencode, `{\n  // comment\n  "mcp": { "ledger": ${JSON.stringify(openCodeEntry(pathWithSlashes))} /* tail */ }\n}\n`);
    const result = install(["claude", "--server", server]);
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
  });

  it("enforces the shared database against a commented OpenCode registration", () => {
    const other = join(work, "data", "other.db");
    openDb(other).close();
    write(configs.opencode, `{\n  // comment\n  "mcp": { "ledger": ${JSON.stringify(openCodeEntry(other))} }\n}\n`);
    const before = configSnapshots();
    const result = newInstall("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("must match existing global Ledger registrations");
    expect(configSnapshots()).toEqual(before);
  });

  it.each([
    ["a trailing object comma", '{ "keep": true, }\n'],
    ["a trailing array comma", '{ "keep": [1,] }\n'],
    ["a hexadecimal number", '{ "keep": 0x1 }\n'],
  ])("refuses an Antigravity settings file with %s, which is not valid JSON", (_name, source) => {
    write(configs.antigravity, source);
    const before = configSnapshots();
    const result = newInstall("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("antigravity: invalid global JSON configuration");
    expect(result.stderr).toContain(JSON.stringify(configs.antigravity));
    expect(result.stderr).not.toContain('"keep"');
    expect(configSnapshots()).toEqual(before);
  });

  it("keeps a byte-order mark when inserting into a configuration", () => {
    write(configs.claude, '﻿{\n  "keep": 1\n}\n');
    const result = newInstall("claude");
    expect(result.status, result.stderr).toBe(0);
    const after = readFileSync(configs.claude, "utf8");
    expect(after.startsWith('﻿{\n  "keep": 1,\n  "mcpServers": {')).toBe(true);
    expect(JSON.parse(after.slice(1)).mcpServers.ledger).toMatchObject(plainEntry());
  });

  it.each([
    ["claude", '\uFEFF{\r\n  "private-fixture":true,\r\n}', 3, 1],
    ["opencode", '{\n  /* first line\n  second */\n  "private-fixture": truX\n}', 4, 22],
    ["opencode", '{\n  // comment\n  "private-fixture":1,\n  "bad": ]\n}', 4, 10],
    ["antigravity", '{\n  // private-fixture\n  "keep":false\n}', 2, 3],
  ] as const)("locates invalid %s settings without quoting them", (harness, source, line, column) => {
    write(configs[harness], source);
    const before = configSnapshots();
    const result = newInstall("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(JSON.stringify(configs[harness]) + ` near line ${line}, column ${column}`);
    expect(result.stderr + result.stdout).not.toContain("private-fixture");
    expect(configSnapshots()).toEqual(before);
  });

  it("refuses an OpenCode number literal that JSONC does not allow", () => {
    write(configs.opencode, '{ "keep": 0x1 }\n');
    const before = configSnapshots();
    const result = newInstall("opencode");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("opencode: invalid global JSONC configuration");
    expect(result.stderr).toContain(JSON.stringify(configs.opencode));
    expect(configSnapshots()).toEqual(before);
  });

  it.each(["", "  \n", "// nothing yet\n"])("treats an empty OpenCode configuration %j as unregistered when installing another harness", (source) => {
    write(configs.opencode, source);
    const result = newInstall("claude");
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
    expect(readFileSync(configs.opencode, "utf8")).toBe(source);
  });

  it("refuses a commented Antigravity configuration, which Antigravity rejects", () => {
    write(configs.antigravity, '{\n  // comment\n  "mcpServers": {}\n}\n');
    const before = configSnapshots();
    const result = newInstall("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("antigravity: invalid global JSON configuration");
    expect(result.stderr).toContain(JSON.stringify(configs.antigravity));
    expect(configSnapshots()).toEqual(before);
  });

  it("runs the npm install wrapper without building the server", () => {
    const fixture = join(work, "checkout");
    const actualPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    write(join(fixture, "package.json"), JSON.stringify({ type: "module", scripts: {
      build: "node -e \"require('node:fs').writeFileSync('BUILD_RAN','bad'); process.exit(98)\"",
      "mcp:install": actualPackage.scripts["mcp:install"],
    } }));
    mkdirSync(join(fixture, "scripts"));
    copyFileSync(script, join(fixture, "scripts", "install-mcp.mjs"));
    symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"));
    write(join(fixture, "dist", "index.js"), "installed dist must remain unchanged\n");
    const before = fileSnapshot(join(fixture, "dist", "index.js"));
    const npm = realpathSync(join(dirname(process.execPath), "npm"));
    const result = spawnSync(process.execPath, [npm, "run", "mcp:install", "--", "claude", "--server", server, "--database", database], {
      cwd: fixture, env: { ...env, npm_config_script_shell: "/bin/sh" }, encoding: "utf8", timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(fixture, "BUILD_RAN"))).toBe(false);
    expect(fileSnapshot(join(fixture, "dist", "index.js"))).toEqual(before);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
  });
});

describe("configuration publication durability and cleanup failures", () => {
  const selected = "claude" as const;
  const prepare = (state: "new" | "existing") => {
    if (state === "new") rmSync(configs[selected]);
    else chmodSync(configs[selected], 0o640);
    return { configs: configSnapshots(), database: databaseSnapshot() };
  };
  const expectUnselectedUnchanged = (before: ReturnType<typeof configSnapshots>) => {
    for (const harness of harnesses.filter(name => name !== selected)) {
      expect(fileSnapshot(configs[harness])).toEqual(before[harness]);
    }
  };
  const expectPublished = (state: "new" | "existing", before: ReturnType<typeof configSnapshots>) => {
    expect(savedEntry(selected)).toMatchObject(plainEntry());
    const parsed = JSON.parse(readFileSync(configs[selected], "utf8"));
    if (state === "existing") {
      expect(parsed).toMatchObject({ keep: selected, mcpServers: { other: { url: "https://example.invalid/mcp" } } });
    }
    expect(statSync(configs[selected]).mode & 0o777).toBe(state === "new" ? 0o600 : 0o640);
    expectUnselectedUnchanged(before);
  };

  it.each(["new", "existing"] as const)("does not publish a %s configuration when file synchronization fails", state => {
    const before = prepare(state);
    const result = faultedInstall(selected, ["file-fsync"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("failed before this installer published its staged configuration");
    expect(fileSnapshot(configs[selected])).toEqual(before.configs[selected]);
    expectUnselectedUnchanged(before.configs);
    expect(installerTemporaries(selected)).toEqual([]);
    expect(databaseSnapshot()).toEqual(before.database);
  });

  it("reports a published new configuration when directory synchronization fails", () => {
    const state = "new", before = prepare(state);
    const result = faultedInstall(selected, ["directory-fsync"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`configuration was published at ${JSON.stringify(configs[selected])}`);
    expect(result.stderr).toContain("durability could not be confirmed");
    expect(result.stderr).toContain("was not rolled back");
    expectPublished(state, before.configs);
    expect(installerTemporaries(selected)).toEqual([]);
    expect(databaseSnapshot()).toEqual(before.database);
  });

  it("restores an existing configuration when recovery-copy synchronization fails", () => {
    const before = prepare("existing"), result = faultedInstall(selected, ["directory-fsync"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("failed before this installer published its staged configuration");
    expect(result.stderr).toContain("captured settings were restored");
    expect(result.stderr).toContain("durability could not be confirmed");
    expect(readFileSync(configs[selected])).toEqual(before.configs[selected]!.bytes);
    expectUnselectedUnchanged(before.configs);
    expect(readFileSync(installerBackups(selected)[0])).toEqual(before.configs[selected]!.bytes);
    expect(databaseSnapshot()).toEqual(before.database);
  });

  it.each(["new", "existing"] as const)("reports retained temporary data after a pre-publication %s cleanup failure", state => {
    const before = prepare(state);
    const result = faultedInstall(selected, ["file-fsync", "temporary-unlink"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("failed before this installer published its staged configuration");
    expect(result.stderr).toContain("Temporary-file cleanup failed");
    expect(fileSnapshot(configs[selected])).toEqual(before.configs[selected]);
    expectUnselectedUnchanged(before.configs);
    const temporaries = installerTemporaries(selected);
    expect(temporaries).toHaveLength(1);
    const temporary = temporaries[0];
    expect(result.stderr).toContain(temporary);
    expect(statSync(temporary).mode & 0o777).toBe(state === "new" ? 0o600 : 0o640);
    const staged = JSON.parse(readFileSync(temporary, "utf8"));
    expect(staged.mcpServers.ledger).toMatchObject(plainEntry());
    if (state === "existing") expect(staged.keep).toBe(selected);
    expect(databaseSnapshot()).toEqual(before.database);
  });

  it("reports a retained hard-link temporary after publishing a new configuration", () => {
    const before = prepare("new");
    const result = faultedInstall(selected, ["temporary-unlink"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`configuration was published at ${JSON.stringify(configs[selected])}`);
    expect(result.stderr).toContain("Temporary-file cleanup failed");
    expect(result.stderr).toContain("was not rolled back");
    expectPublished("new", before.configs);
    const temporaries = installerTemporaries(selected);
    expect(temporaries).toHaveLength(1);
    const temporary = temporaries[0];
    expect(result.stderr).toContain(temporary);
    expect(statSync(temporary).ino).toBe(statSync(configs[selected]).ino);
    expect(statSync(temporary).mode & 0o777).toBe(0o600);
    expect(databaseSnapshot()).toEqual(before.database);
  });

  it("reports a retained hard-link temporary after publishing an existing configuration", () => {
    const before = prepare("existing");
    const result = faultedInstall(selected, ["temporary-unlink"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Temporary-file cleanup failed");
    expectPublished("existing", before.configs);
    const temporary = installerTemporaries(selected)[0];
    expect(result.stderr).toContain(temporary);
    expect(statSync(temporary).ino).toBe(statSync(configs[selected]).ino);
    expect(readFileSync(installerBackups(selected)[0])).toEqual(before.configs[selected]!.bytes);
    expect(databaseSnapshot()).toEqual(before.database);
  });

  it("ignores an absent temporary reported during new-configuration cleanup", () => {
    const before = prepare("new");
    const result = faultedInstall(selected, ["temporary-unlink-absent"]);
    expect(result.status, result.stderr).toBe(0);
    expectPublished("new", before.configs);
    expect(installerTemporaries(selected)).toEqual([]);
    expect(databaseSnapshot()).toEqual(before.database);
  });
});

describe("configuration publication against independent settings writers", () => {
  it("captures and restores a save made immediately before the original is moved", () => {
    const result = racingInstall("before-capture"), backups = installerBackups("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("concurrent settings change was detected");
    expect(backups).toHaveLength(1); expect(result.stderr).toContain(backups[0]);
    const active = JSON.parse(readFileSync(configs.claude, "utf8")), saved = JSON.parse(readFileSync(backups[0], "utf8"));
    expect(active).toEqual(saved); expect(active.concurrent_setting).toBe("preserve me");
    expect(active.mcpServers.ledger).toBeUndefined();
    expect(statSync(dirname(backups[0])).mode & 0o777).toBe(0o700);
  });

  it("does not overwrite a new settings file created during publication", () => {
    const original = readFileSync(configs.claude, "utf8"), result = racingInstall("new-target"), backups = installerBackups("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("concurrent settings change was detected");
    expect(JSON.parse(readFileSync(configs.claude, "utf8"))).toEqual({ concurrent_setting: "new file" });
    expect(backups).toHaveLength(1); expect(result.stderr).toContain(backups[0]);
    expect(readFileSync(backups[0], "utf8")).toBe(original);
  });

  it("retains and identifies a save made through an already-open descriptor", () => {
    const result = racingInstall("open-descriptor"), backups = installerBackups("claude");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("concurrent settings change was detected");
    expect(backups).toHaveLength(1); expect(result.stderr).toContain(backups[0]);
    expect(JSON.parse(readFileSync(backups[0], "utf8")).concurrent_setting).toBe("late descriptor");
    expect(savedEntry("claude")).toMatchObject(plainEntry());
  });
});

describe("install-mcp.mjs selects one harness and preserves shared data", () => {
  it("explains an ambiguous WAL-backed identity without changing the database or settings", () => {
    const path = join(work, "data", "wal-identity.db");
    const pin = new Database(path);
    pin.pragma("journal_mode = WAL");
    pin.exec("BEGIN");
    pin.prepare("SELECT COUNT(*) FROM sqlite_schema").get();
    const live = openDb(path);
    try {
      const main = readFileSync(path), wal = readFileSync(`${path}-wal`), settings = configSnapshots();
      expect(main.readUInt32BE(68)).toBe(0);
      expect(main.readUInt32BE(60)).toBe(0);
      expect(live.pragma("application_id", { simple: true })).toBe(0x4c444752);
      expect(live.pragma("user_version", { simple: true })).toBeGreaterThan(0);
      const result = newInstall("claude", path);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Committed identity may be in that WAL");
      expect(result.stderr).toContain("current backup");
      expect(readFileSync(path)).toEqual(main);
      expect(readFileSync(`${path}-wal`)).toEqual(wal);
      expect(configSnapshots()).toEqual(settings);
    } finally {
      pin.exec("ROLLBACK"); pin.close(); live.close();
    }
    const result = newInstall("claude", path);
    expect(result.status, result.stderr).toBe(0);
  });
  for (const harness of harnesses) {
    it(`creates a missing ${harness} configuration without creating a database`, () => {
      rmSync(configs[harness]);
      if (harness === "codex" || harness === "opencode") rmSync(dirname(configs[harness]), { recursive: true });
      const before = configSnapshots();
      const dbBefore = databaseSnapshot();
      const result = newInstall(harness);
      expect(result.status, result.stderr).toBe(0);
      expect(savedEntry(harness)).toMatchObject(harness === "opencode"
        ? { command: [process.execPath, server], environment: { LEDGER_DB: database } }
        : plainEntry());
      for (const other of harnesses.filter((name) => name !== harness)) expect(fileSnapshot(configs[other])).toEqual(before[other]);
      expect(databaseSnapshot()).toEqual(dbBefore);
      if (harness !== "codex") expect(statSync(configs[harness]).mode & 0o777).toBe(0o600);
      expect(existsSync(join(home, ".ledger"))).toBe(false);
    });

    it(`installs only ${harness} with an explicit shared database`, () => {
      const before = configSnapshots();
      const dbBefore = databaseSnapshot();
      const result = newInstall(harness);
      expect(result.status, result.stderr).toBe(0);
      const entry = savedEntry(harness);
      const settings = { LEDGER_DB: database, LEDGER_REQUIRE_EXISTING_DB: "1" };
      if (harness === "opencode") {
        expect(entry).toMatchObject({ type: "local", command: [process.execPath, server], environment: settings, enabled: true });
      } else expect(entry).toMatchObject({ ...plainEntry(), env: settings });
      expect(fileSnapshot(configs[harness])).not.toEqual(before[harness]);
      for (const other of harnesses.filter((name) => name !== harness)) expect(fileSnapshot(configs[other])).toEqual(before[other]);
      expect(databaseSnapshot()).toEqual(dbBefore);
      const mutations = calls().filter((call) => call.args[1] !== "get");
      expect(mutations).toEqual(harness === "codex" ? [{ command: "codex", args: ["mcp", "add", "ledger", "--env", `LEDGER_DB=${database}`, "--env", "LEDGER_REQUIRE_EXISTING_DB=1", "--", process.execPath, server] }] : []);
      if (harness !== "codex") expect(readFileSync(configs[harness], "utf8")).toContain("example.invalid/mcp");
    });

    it(`leaves existing ${harness} settings byte-for-byte unchanged`, () => {
      setEntry(harness);
      chmodSync(configs[harness], 0o640);
      const before = configSnapshots();
      const dbBefore = databaseSnapshot();
      const result = install([harness]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/already installed/i);
      expect(configSnapshots()).toEqual(before);
      expect(databaseSnapshot()).toEqual(dbBefore);
      expect(calls().every((call) => call.args.join(" ") === "mcp get ledger --json")).toBe(true);
    });
  }

  it.each([
    { args: [] }, { args: ["unknown"] }, { args: ["claude", "antigravity"] },
    { args: ["claude", "--unexpected"] }, { args: ["claude", "--server"] },
  ])("rejects invalid selection or options $args without changing settings", ({ args }) => {
    const before = configSnapshots();
    const dbBefore = databaseSnapshot();
    expect(install(args).status).toBe(2);
    expect(configSnapshots()).toEqual(before);
    expect(databaseSnapshot()).toEqual(dbBefore);
    expect(calls()).toEqual([]);
  });

  it("refuses a database different from an existing harness's database", () => {
    setEntry("antigravity");
    const other = join(work, "other.db");
    openDb(other).close();
    const before = configSnapshots();
    const dbBefore = databaseSnapshot();
    const otherBefore = databaseSnapshot(other);
    const result = newInstall("claude", other);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/database/i);
    expect(configSnapshots()).toEqual(before);
    expect(databaseSnapshot()).toEqual(dbBefore);
    expect(databaseSnapshot(other)).toEqual(otherBefore);
  });

  it("checks explicit and environment paths even for a repeat installation", () => {
    setEntry("claude");
    const other = join(work, "other.db"), alternate = join(work, "other.js");
    openDb(other).close();
    write(alternate, "fixture");
    const before = configSnapshots(), databases = [databaseSnapshot(), databaseSnapshot(other)];
    expect(install(["claude", "--database", other]).status).toBe(2);
    expect(install(["claude"], { LEDGER_DB: other }).status).toBe(2);
    expect(install(["claude"], { LEDGER_MCP_SERVER: alternate }).status).toBe(2);
    expect(install(["claude", "--database", database, "--server", server],
      { LEDGER_DB: other, LEDGER_MCP_SERVER: alternate }).status).toBe(0);
    expect(configSnapshots()).toEqual(before);
    expect([databaseSnapshot(), databaseSnapshot(other)]).toEqual(databases);
  });

  it("refuses a new registration with its database inside the selected build", () => {
    const path = join(dirname(server), "active.db");
    openDb(path).close();
    const before = configSnapshots();
    const result = newInstall("claude", path);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("dist directory");
    expect(configSnapshots()).toEqual(before);
  });

  it("refuses pre-existing disagreement even when the selected harness is already installed", () => {
    setEntry("claude");
    const other = join(work, "other.db");
    openDb(other).close();
    setEntry("antigravity", other);
    const before = configSnapshots();
    const result = install(["claude"]);
    expect(result.status).toBe(2);
    expect(configSnapshots()).toEqual(before);
    expect(calls().every((call) => call.args[1] === "get")).toBe(true);
  });

  it("requires an explicit database in every existing Ledger registration", () => {
    write(configs.antigravity, JSON.stringify({ mcpServers: { ledger: { command: process.execPath, args: [server] } } }));
    const before = configSnapshots();
    expect(newInstall("claude").status).toBe(2);
    expect(configSnapshots()).toEqual(before);
  });

  it("accepts symlink aliases only when they resolve to the same existing database and server", () => {
    const dbAlias = join(work, "database-alias.db");
    const serverAlias = join(work, "server-alias.js");
    symlinkSync(database, dbAlias);
    symlinkSync(server, serverAlias);
    setEntry("antigravity", dbAlias);
    const result = newInstall("claude", dbAlias, serverAlias);
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry(database));
    expect(savedEntry("antigravity")).toMatchObject(plainEntry(dbAlias));
  });

  it("resolves a symlink followed by parent traversal before recording a database", () => {
    const lexical = join(work, "lexical"), physical = dirname(database);
    mkdirSync(lexical); mkdirSync(join(physical, "child"));
    symlinkSync(join(physical, "child"), join(lexical, "alias"));
    openDb(join(lexical, basename(database))).close();
    const result = newInstall("claude", `${lexical}/alias/../${basename(database)}`);
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
  });

  it("refuses to start a fresh database when a newly registered database is displaced", () => {
    const result = newInstall("claude", database, join(root, "dist", "index.js"));
    expect(result.status, result.stderr).toBe(0);
    const entry = savedEntry("claude") as { command: string; args: string[]; env: Record<string, string> };
    const original = readFileSync(database), moved = `${database}.moved`;
    renameSync(database, moved);
    const startup = spawnSync(entry.command, entry.args, { cwd: work, env: { ...env, ...entry.env }, encoding: "utf8", timeout: 5000 });
    expect(startup.stderr).toContain("Ledger database does not exist");
    expect(startup.status).toBe(1);
    expect(existsSync(database)).toBe(false);
    expect(readFileSync(moved)).toEqual(original);
  });

  it("refuses a server file different from the installed server", () => {
    setEntry("antigravity");
    const other = join(work, "development", "index.js");
    write(other, "throw new Error('do not launch');\n");
    const before = configSnapshots();
    expect(newInstall("claude", database, other).status).toBe(2);
    expect(configSnapshots()).toEqual(before);
  });

  it("uses explicit environment paths without inventing a database", () => {
    const before = databaseSnapshot();
    const result = install(["claude"], { LEDGER_MCP_SERVER: server, LEDGER_DB: database });
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
    expect(databaseSnapshot()).toEqual(before);
    expect(existsSync(join(home, ".ledger"))).toBe(false);
  });

  it("reuses unanimous existing server and database paths when adding a new harness", () => {
    setEntry("antigravity");
    const before = configSnapshots();
    const dbBefore = databaseSnapshot();
    const result = install(["claude"]);
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
    for (const other of harnesses.filter((name) => name !== "claude")) expect(fileSnapshot(configs[other])).toEqual(before[other]);
    expect(databaseSnapshot()).toEqual(dbBefore);
  });

  it("requires explicit paths when no existing Ledger registration identifies the shared database", () => {
    const before = configSnapshots();
    const dbBefore = databaseSnapshot();
    expect(install(["claude"]).status).toBe(2);
    expect(configSnapshots()).toEqual(before);
    expect(databaseSnapshot()).toEqual(dbBefore);
    expect(existsSync(join(home, ".ledger"))).toBe(false);
  });

  it.each(["container", "ledger", "database"])("rejects a duplicate relevant JSON %s key hiding a conflicting database", (kind) => {
    const other = join(work, "other.db");
    openDb(other).close();
    const conflicting = JSON.stringify(plainEntry(other));
    const shared = JSON.stringify(plainEntry());
    const source = kind === "container"
      ? `{"mcpServers":{"ledger":${conflicting}},"mcpServers":{"ledger":${shared}}}`
      : kind === "ledger"
        ? `{"mcpServers":{"ledger":${conflicting},"ledger":${shared}}}`
        : `{"mcpServers":{"ledger":{"command":${JSON.stringify(process.execPath)},"args":[${JSON.stringify(server)}],"env":{"LEDGER_DB":${JSON.stringify(other)},"LEDGER_DB":${JSON.stringify(database)}}}}`;
    write(configs.antigravity, source);
    const before = configSnapshots();
    expect(newInstall("claude").status).toBe(2);
    expect(configSnapshots()).toEqual(before);
  });

  for (const kind of ["missing", "relative", "blank", "whitespace", "empty", "not-sqlite", "unidentified"] as const) {
    it(`rejects a ${kind} database without creating or changing data`, () => {
      let bad = join(work, `invalid-${kind}.db`);
      if (kind === "relative") bad = "relative.db";
      else if (kind === "blank") bad = "";
      else if (kind === "whitespace") bad = `${database} `;
      else if (kind === "empty") write(bad, "");
      else if (kind === "not-sqlite") write(bad, "this is not a database");
      else if (kind === "unidentified") {
        const unrelated = new Database(bad);
        unrelated.exec("CREATE TABLE unrelated (value TEXT)");
        unrelated.close();
      }
      const before = configSnapshots();
      const dbBefore = databaseSnapshot();
      const badBefore = kind === "relative" || kind === "blank" ? undefined : fileSnapshot(bad);
      const result = newInstall("claude", bad);
      expect(result.status).toBe(2);
      expect(configSnapshots()).toEqual(before);
      expect(databaseSnapshot()).toEqual(dbBefore);
      if (kind !== "relative" && kind !== "blank") expect(fileSnapshot(bad)).toEqual(badBefore);
      expect(existsSync(join(work, "relative.db"))).toBe(false);
      expect(existsSync(join(home, ".ledger"))).toBe(false);
    });
  }
});

describe("database writeability preflight", () => {
  // Root can bypass mode-based denial, and Windows uses different access rules.
  const permissionTest = it.skipIf(process.platform === "win32" || process.getuid?.() === 0 || process.geteuid?.() === 0);
  const rejectionCases = (["new", "selected", "other"] as const).flatMap(registration =>
    (["database", "directory"] as const).map(blocked => ({ registration, blocked })));

  permissionTest.each(rejectionCases)("rejects a non-writable $blocked for a $registration registration without changes", ({ registration, blocked }) => {
    if (registration === "selected") setEntry("claude");
    else if (registration === "other") setEntry("antigravity");
    const target = blocked === "database" ? database : dirname(database);
    chmodSync(target, blocked === "database" ? 0o400 : 0o500);
    try {
      // Verify this process really encounters the denied permission before
      // attributing installer rejection to the filesystem fixture.
      expect(() => accessSync(target, constants.W_OK)).toThrow();
      const before = configSnapshots(), dbBefore = databaseSnapshot();
      const serverBefore = fileSnapshot(server);
      const result = registration === "selected" ? install(["claude"]) : newInstall("claude");
      expect(result.status).toBe(2); expect(result.stderr).toContain("writable");
      expect(configSnapshots()).toEqual(before); expect(databaseSnapshot()).toEqual(dbBefore);
      expect(fileSnapshot(server)).toEqual(serverBefore);
      expect(calls().every(call => call.args.join(" ") === "mcp get ledger --json")).toBe(true);
    } finally { chmodSync(target, blocked === "database" ? 0o600 : 0o700); }
  });

  it("accepts a writable database with a readable-only server without changing either file", () => {
    chmodSync(server, 0o400);
    const before = configSnapshots(), dbBefore = databaseSnapshot(), serverBefore = fileSnapshot(server);
    const result = newInstall("claude");
    expect(result.status, result.stderr).toBe(0);
    expect(savedEntry("claude")).toMatchObject(plainEntry());
    for (const name of harnesses.filter(name => name !== "claude")) expect(fileSnapshot(configs[name])).toEqual(before[name]);
    expect(databaseSnapshot()).toEqual(dbBefore); expect(fileSnapshot(server)).toEqual(serverBefore);
  });

  permissionTest("checks a database symlink's canonical parent rather than its writable alias directory", () => {
    const alias = join(work, "database-alias.db"); symlinkSync(database, alias);
    chmodSync(dirname(database), 0o500);
    try {
      expect(() => accessSync(dirname(database), constants.W_OK)).toThrow();
      const before = configSnapshots(), dbBefore = databaseSnapshot();
      const result = newInstall("claude", alias);
      expect(result.status).toBe(2); expect(result.stderr).toContain("writable");
      expect(configSnapshots()).toEqual(before); expect(databaseSnapshot()).toEqual(dbBefore);
      expect(readlinkSync(alias)).toBe(database);
    } finally { chmodSync(dirname(database), 0o700); }
  });

  permissionTest("registers the writable canonical database when only its alias directory is non-writable", () => {
    const aliasDirectory = join(work, "readonly-alias"); mkdirSync(aliasDirectory);
    const alias = join(aliasDirectory, "database.db"); symlinkSync(database, alias);
    chmodSync(aliasDirectory, 0o500);
    try {
      expect(() => accessSync(aliasDirectory, constants.W_OK)).toThrow();
      const dbBefore = databaseSnapshot();
      const result = newInstall("claude", alias);
      expect(result.status, result.stderr).toBe(0);
      expect(savedEntry("claude")).toMatchObject(plainEntry(database));
      expect(databaseSnapshot()).toEqual(dbBefore); expect(readlinkSync(alias)).toBe(database);
    } finally { chmodSync(aliasDirectory, 0o700); }
  });
});
