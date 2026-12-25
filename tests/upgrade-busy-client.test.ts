import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// F-eb277f07: a client that is open saves its own settings while upgrade backs up and probes.
let home: string, first: string, next: string;
function copyPackage(name: string): string {
  const root = join(home, name, "node_modules", "bug-ledger-mcp"); mkdirSync(root, { recursive: true });
  for (const path of ["dist", "scripts", "package.json"]) cpSync(resolve(path), join(root, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules")); return root;
}
const file = () => join(home, ".claude.json");
const settings = () => JSON.parse(readFileSync(file(), "utf8"));
const server = (root: string) => join(root, "dist/index.js");
const opencode = () => JSON.parse(readFileSync(join(home, ".config/opencode/opencode.jsonc"), "utf8")).mcp.ledger;
const run = (args: string[], options = "") => spawnSync(process.execPath, [join(first, "scripts/cli.mjs"), ...args], {
  cwd: home, encoding: "utf8", timeout: 25000,
  env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, VITEST_ACCOUNT_HOME: process.env.VITEST_ACCOUNT_HOME,
    NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? "") + options).trim() },
});
/** Runs the edit when upgrade starts the new release for its probe, after the backup. */
function upgradeWhile(edit: string) {
  const hook = join(home, "client-saves.mjs");
  writeFileSync(hook, `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv[1] === ${JSON.stringify(server(next))}) {
  const settings = JSON.parse(readFileSync(${JSON.stringify(file())}, "utf8")), ledger = settings.mcpServers.ledger;
  ${edit}
  writeFileSync(${JSON.stringify(file())}, JSON.stringify(settings));
}
`);
  return run([command, "--server", server(next)], " --import=" + hook);
}
let command: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ledger-busy-client-")));
  first = copyPackage("first"); next = copyPackage("next"); command = "upgrade";
  for (const client of ["claude", "opencode"]) { const result = run(["setup", client]); expect(result.status, result.stderr).toBe(0); }
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

it.each(["upgrade", "rollback"])("%s finishes and keeps settings a client saved during verification", action => {
  command = action;
  const result = upgradeWhile("settings.numStartups = 7; settings.mcpServers.other = { command: 'other', args: [] };");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Updated 2 clients");
  expect(settings()).toMatchObject({ numStartups: 7, mcpServers: { other: { command: "other", args: [] }, ledger: { args: [server(next)] } } });
  expect(opencode().command[1]).toBe(server(next));
}, 30000);

it.each([
  ["server", "ledger.args = ['/elsewhere/dist/index.js'];"],
  ["Node command", "ledger.command = '/elsewhere/node';"],
  ["environment", "ledger.env.EXTRA = 'new';"],
  ["enabled state", "ledger.disabled = true;"],
  ["presence", "delete settings.mcpServers.ledger;"],
])("refuses when the Ledger registration's %s changed during verification, and changes no client", (_part, edit) => {
  const result = upgradeWhile(edit), saved = readFileSync(file(), "utf8");
  expect(result.status, result.stdout).toBe(2);
  expect(result.stderr).toContain("claude: Ledger registration changed during verification. No clients changed.");
  expect(saved).not.toContain(server(next));
  expect(opencode().command[1]).toBe(server(first));
  expect(readdirSync(home).filter(name => name.includes(".ledger-backup-"))).toEqual([]);
}, 30000);
