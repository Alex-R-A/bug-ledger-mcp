import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type Info = { db_path: string };
let home: string, root: string;
const clients: Client[] = [];
async function connect(command: string, args: string[], env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "other-clients", version: "test" }); clients.push(client);
  const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("LEDGER_")));
  await client.connect(new StdioClientTransport({ command, args, stderr: "ignore", env: { ...inherited, HOME: home, ...env } }));
  return client;
}
const info = async (client: Client) => (await client.callTool({ name: "server_info", arguments: {} })).structuredContent as Info;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ledger-other-clients-"))); root = join(home, "bug-ledger-mcp"); mkdirSync(root);
  for (const path of ["dist", "package.json"]) cpSync(resolve(path), join(root, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
});
afterEach(async () => { for (const client of clients.splice(0)) await client.close(); rmSync(home, { recursive: true, force: true }); });

it("the documented entry for other clients creates, shares and then protects a database", async () => {
  const section = readFileSync(resolve("docs/Technical Reference.md"), "utf8").split("### Other MCP clients")[1].split("\n### ")[0];
  const database = join(home, "shared.db");
  const block = /```json\n([\s\S]*?)```/.exec(section)![1].replace("/absolute/path/to/node", process.execPath)
    .replace("/absolute/path/to/bug-ledger-mcp", root).replace("/absolute/path/to/ledger.db", database);
  const { command, args, env } = (JSON.parse(block) as { mcpServers: { ledger: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.ledger;
  // With the guard, a missing file is refused rather than created. Without it, the first start creates it.
  await expect(connect(command, args, env)).rejects.toThrow();
  const { LEDGER_REQUIRE_EXISTING_DB: guard, ...first } = env; expect(guard).toBe("1");
  expect((await info(await connect(command, args, first))).db_path).toBe(database);
  expect((await info(await connect(command, args, env))).db_path).toBe(database);
});

it("setup points an unsupported client to a section that exists", () => {
  const result = spawnSync(process.execPath, [resolve("scripts/cli.mjs"), "setup", "cursor"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
  expect(result.status).toBe(2);
  const [, heading, path] = /See "([^"]+)" in (.+\.md)$/m.exec(result.stderr)!;
  expect(readFileSync(path, "utf8")).toContain(`\n### ${heading}\n`);
});
