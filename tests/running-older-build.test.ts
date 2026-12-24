import { afterEach, beforeEach, expect, it } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type Build = { version: string; commit: string; built_at: string };
type Info = Build & { name: string; db_path: string; installed_build?: Build; next_step?: string };
let home: string, root: string, stamp: string, original: Build;
const clients: Client[] = [];
async function connect(command: string, args: string[], env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "running-build", version: "test" }); clients.push(client);
  const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("LEDGER_")));
  await client.connect(new StdioClientTransport({ command, args, stderr: "ignore", env: { ...inherited, HOME: home, ...env } }));
  return client;
}
const info = async (client: Client) => (await client.callTool({ name: "server_info", arguments: {} })).structuredContent as Info;

beforeEach(() => {
  // A private copy, because the test replaces build files under a running server.
  home = realpathSync(mkdtempSync(join(tmpdir(), "ledger-running-build-"))); root = join(home, "bug-ledger-mcp"); mkdirSync(root);
  for (const path of ["dist", "package.json"]) cpSync(resolve(path), join(root, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  stamp = join(root, "dist", "build-info.json"); original = JSON.parse(readFileSync(stamp, "utf8")) as Build;
});
afterEach(async () => { for (const client of clients.splice(0)) await client.close(); rmSync(home, { recursive: true, force: true }); });

it("server_info reports a build that replaced its files, and a restarted server does not", async () => {
  const start = () => connect(process.execPath, [join(root, "dist", "index.js")], { LEDGER_DB: join(home, "l.db") });
  const running = await start();
  const before = await info(running);
  expect(before).not.toHaveProperty("installed_build"); expect(before).not.toHaveProperty("next_step");
  // Same version and commit: a local rebuild differs only in its time.
  for (const next of [{ ...original, version: "9.9.9", commit: "abc1234" }, { ...original, built_at: "2030-01-01T00:00:00.000Z" }]) {
    writeFileSync(stamp, JSON.stringify(next));
    const after = await info(running);
    expect(after.installed_build).toEqual(next); expect(after.next_step).toMatch(/Restart the client/);
    // The identity of the running code must not change with the files.
    expect(after).toMatchObject(before);
  }
  const restarted = await info(await start());
  expect(restarted.built_at).toBe("2030-01-01T00:00:00.000Z"); expect(restarted).not.toHaveProperty("installed_build");
});

it("server_info still answers while an update is replacing the file", async () => {
  const running = await connect(process.execPath, [join(root, "dist", "index.js")], { LEDGER_DB: join(home, "l.db") });
  const before = await info(running);
  for (const broken of ['{"version":"9.', "null", "{}"]) { writeFileSync(stamp, broken); expect(await info(running)).toEqual(before); }
  rmSync(stamp); expect(await info(running)).toEqual(before);
});
