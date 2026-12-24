#!/usr/bin/env node
// The bug-ledger-mcp command. With no arguments it runs the MCP server over
// stdio. "setup <client>" creates the shared database when needed and
// registers this installed copy with one AI client.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
const server = join(here, "..", "dist", "index.js");
const buildHint = "Run npm ci and npm run build in a source checkout, or select a complete installed release.";
const clients = ["claude", "codex", "antigravity", "gemini", "opencode"];
const usage = `Usage:
  bug-ledger-mcp                      Run the MCP server over stdio.
  bug-ledger-mcp --version            Print the installed version.
  bug-ledger-mcp --commit             Print this installation's build commit.
  bug-ledger-mcp build-native         Compile local helpers with a C compiler and Node headers.
                                      They override this installation's prebuilt helpers.
                                      Repeat after replacing the package if you rely on them.
  bug-ledger-mcp setup <client> [--database PATH]
      Register this server with <client>: ${clients.join(", ")}.
      The first setup uses --database, LEDGER_DB or the default under ~/.ledger.
      Keep the database outside node_modules. To require an existing database,
      set LEDGER_REQUIRE_EXISTING_DB=1. Use 0 or unset it to allow creation.
      Later clients reuse that file. Explicit paths must match.
      Use the same client profile settings for setup and maintenance.
  bug-ledger-mcp doctor [--probe] [--running-commit COMMIT]
      Check active global profiles. Supply the commit from server_info to compare.
      Warnings flag a different CLI installation or unusable saved upload directories.
      --probe starts the saved server on a temporary database with each configured Node.
  bug-ledger-mcp backup [--deep]
      Create and verify a snapshot in ~/.ledger/backups. --deep checks attachment contents.
  bug-ledger-mcp repair-node --node /absolute/path/to/node [--client NAME] [--apply]
      Preview replacing missing Node paths in active profiles. Keep server and database.
      Close clients before --apply. Use only a trusted Node executable.
  bug-ledger-mcp switch-database --from OLD --database NEW [--server PATH]
      [--copy-sha256 HASH] [--confirm-writers-paused]
      Preview switching all active profiles to an identical copy. For an upgraded copy,
      supply copy_sha256 from the upgrade and select the compatible --server.
      Close clients first. Only --confirm-writers-paused applies changes.
  bug-ledger-mcp upgrade [--server /absolute/path/dist/index.js]
  bug-ledger-mcp rollback --server /compatible/release/dist/index.js
      Switch registered clients in active profiles. Keep the current database.
      Without --server, upgrade selects this installation, even if it is older.
      From a source checkout, specify --server to switch releases.
      If the saved release is missing, use rollback even for a newer release.
`;

function fail(message) {
  process.stderr.write(`bug-ledger-mcp: ${message}\n`);
  process.exit(2);
}

// Older versions lack the Node-API version the SQLite module needs, and crash without a message.
if (Number(process.versions.node.split(".")[0]) < 22 || Number(process.versions.napi) < 10) {
  fail(`Node.js 22.14 or newer is required (23.6 or newer on Node 23). This is ${process.version}, at ${process.execPath}.`);
}

function run(script, args, env = process.env) {
  const result = spawnSync(process.execPath, [join(here, script), ...args], { stdio: "inherit", env });
  if (result.error) fail(result.error.message);
  return result.status ?? 1;
}

function installedBuild() {
  const path = join(here, "..", "dist", "build-info.json");
  let build;
  try { build = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { fail(`Cannot read Ledger build identity at ${path}. ${error.code === "ENOENT" ? buildHint : error.message}`); }
  if (![build?.commit, build?.version].every(value => typeof value === "string" && /^\S+$/.test(value))) {
    fail("Missing Ledger build identity. No database was opened.");
  }
  return build;
}

async function setup(args) {
  let client, database;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--database" && database === undefined) {
      database = args[++i];
      if (!database || database.startsWith("-")) fail("--database needs a file path.\n" + usage);
    }
    else if (!args[i].startsWith("-") && client === undefined) client = args[i];
    else fail(`unexpected argument ${JSON.stringify(args[i])}.\n${usage}`);
  }
  if (!clients.includes(client)) fail(`choose a client: ${clients.join(", ")}.\n`
    + `For any other MCP client, add the entry yourself. See "Other MCP clients" in ${join(here, "..", "docs", "Technical Reference.md")}\n${usage}`);
  // npx runs from a cache that npm may delete, which would break the client's
  // saved server path later.
  if (server.split(/[\\/]/).includes("_npx")) {
    fail("setup needs a lasting installation. Run: npm install -g bug-ledger-mcp, then: bug-ledger-mcp setup " + client);
  }
  if (!existsSync(server)) fail("Missing dist/index.js. " + buildHint);
  // The package ships prebuilt helpers for macOS and glibc Linux on arm64 and x64; elsewhere
  // they must be built on this machine first.
  const { nativeHelperPath } = await import("../dist/native-paths.js");
  const missing = ["native-capture.node", "db-file-helper"].filter(name => !existsSync(nativeHelperPath(name)));
  if (missing.length > 0) {
    fail(`no native helpers for ${process.platform}-${process.arch} (missing ${missing.join(", ")}). `
      + "Prebuilt helpers cover macOS and glibc Linux on arm64 and x64. Run node '" + join(here, "cli.mjs").replaceAll("'", "'\\''") + "' build-native");
  }
  database ??= process.env.LEDGER_DB;
  if (database !== undefined) {
    if (!database || database !== database.trim() || database.startsWith("-")) fail("Use a database path without surrounding whitespace or a leading dash.");
    if (database === "~" || database.startsWith("~/")) fail('Use "$HOME/file.db" or an absolute path. A quoted ~ does not expand to your home directory.');
    // Preserve symlink/.. until the filesystem resolves the existing prefix.
    if (!isAbsolute(database)) database = process.cwd() + sep + database;
  }
  const { SCHEMA_VERSION, assertSafeDefaultSelection, canonicalDbPath, defaultDbPath, requireExistingDb } = await import("../dist/db.js");
  const existingOnly = requireExistingDb();
  // Checked before anything is created, so a refusal leaves no unused database behind.
  const registered = spawnSync(process.execPath, [join(here, "install-mcp.mjs"), "--registered-database", client,
    "--server", server, ...(database === undefined ? [] : ["--database", database])], { encoding: "utf8" });
  if (registered.status !== 0) fail(registered.error?.message ?? (registered.stderr?.trim().replace(/^install-mcp: /, "") || "Could not check saved settings."));
  if (registered.stdout) {
    if (database !== undefined && canonicalDbPath(database) !== registered.stdout) {
      fail(`other clients already use the database at ${registered.stdout}, and every client must share one. `
        + `Nothing was changed. Leave out --database${process.env.LEDGER_DB === undefined ? "" : " and unset LEDGER_DB"} to use it.`);
    }
    database = registered.stdout;
  }
  if (database === undefined) {
    assertSafeDefaultSelection();
    database = defaultDbPath();
  }
  // Pin the selected file before launch. A successful call alone does not
  // establish that the server opened this database or even this release.
  database = canonicalDbPath(database);
  const build = installedBuild();
  const before = statSync(database, { bigint: true, throwIfNoEntry: false });
  const existing = before !== undefined;
  if (!existing && registered.stdout) fail("The registered database disappeared. Refusing to create a replacement.");
  {
    const env = { ...process.env, LEDGER_DB: database, LEDGER_MCP_SERVER: server };
    if (!existing && existingOnly) fail("LEDGER_REQUIRE_EXISTING_DB=1 requires an existing database. Check the selected path.");
    if (!existing) process.stdout.write(`Creating the Ledger database at ${database}\n`);
    if (existing) env.LEDGER_REQUIRE_EXISTING_DB = "1";
    const started = spawnSync(process.execPath, [join(here, "mcp-call.mjs"), "server_info"], { env, encoding: "utf8" });
    if (started.error) fail("Ledger startup check failed. No client was changed. " + started.error.message);
    const present = existsSync(database);
    if (started.status !== 0 || !present) {
      const glibc = process.report?.getReport().header.glibcVersionRuntime;
      const problem = !existing && present
        ? `startup failed but a file now exists at ${database}. Keep it and its SQLite sidecars. Check the path before retrying.`
        : `could not ${existing ? "open" : "create"} the database at ${database}.`;
      fail(started.stderr.includes("version `GLIBC_")
        ? `the bundled SQLite module needs glibc 2.28 or newer, as in Debian 10, Ubuntu 20.04 or RHEL 8. This system has glibc ${glibc ?? "of an unknown version"}.`
        : `${problem} No client was changed.\n${/^\w*Error: (.+)$/m.exec(started.stderr)?.[1] ?? started.stderr}`);
    }
    let actual;
    try { actual = JSON.parse(started.stdout); }
    catch { fail("Ledger returned unreadable server_info. No client was changed."); }
    if (actual?.name !== "ledger" || actual.schema_version !== SCHEMA_VERSION ||
        actual.commit !== build.commit || actual.version !== build.version) {
      fail("Ledger did not confirm the expected build and schema. No client was changed.");
    }
    if (actual.db_path !== database) fail("Ledger did not confirm the selected database at " + database + ". No client was changed.");
    const after = statSync(database, { bigint: true });
    if (before && (before.dev !== after.dev || before.ino !== after.ino)) fail("Database replaced during setup. No client was changed.");
  }
  const status = run("install-mcp.mjs", ["--setup", client, "--server", server, "--database", database]);
  if (status === 0) process.stdout.write(`Restart ${client}, then check the database and build with server_info. For the short guide, call how_to_use_this_mcp(section="index").\n`);
  else if (!existing) process.stderr.write(`The database was initialized at ${JSON.stringify(database)}. Inspect the client settings, then reuse this path with --database when retrying setup.\n`);
  process.exit(status);
}

const [command, ...rest] = process.argv.slice(2);
if (command === undefined) {
  if (!existsSync(server)) fail("Missing dist/index.js. " + buildHint);
  await import("../dist/index.js");
}
else if (command === "help" || process.argv.slice(2).some(arg => arg === "--help" || arg === "-h")) process.stdout.write(usage);
else if (command === "setup") await setup(rest).catch(error => fail(error.message));
else if (["doctor", "backup", "upgrade", "rollback", "switch-database", "repair-node"].includes(command)) {
  process.exitCode = run("install-mcp.mjs", [command, ...rest]);
}
else if (["build-native", "--version", "-v", "--commit"].includes(command) && rest.length) fail(`${command} takes no arguments.\n${usage}`);
else if (command === "build-native") process.exit(run("build-native.mjs", []));
else if (command === "--version" || command === "-v") process.stdout.write(`${JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version}\n`);
else if (command === "--commit") process.stdout.write(`${installedBuild().commit}\n`);
else fail(`unknown command ${JSON.stringify(command)}.\n${usage}`);
