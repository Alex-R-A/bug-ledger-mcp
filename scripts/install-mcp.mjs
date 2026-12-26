import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import {
  accessSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, linkSync,
  lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { createScanner, findNodeAtLocation, parse, parseTree } from "jsonc-parser";

const harnesses = ["codex", "claude", "antigravity", "opencode"];
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const missingCodex = "Error: No MCP server named 'ledger' found.";
const shellQuote = path => "'" + path.replaceAll("'", "'\\''") + "'";
function stop(message) { throw new Error(message); }

function requestFrom(args) {
  const request = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--server" || arg === "--database") {
      const key = arg.slice(2);
      if (own(request, key) || i + 1 >= args.length || args[i + 1].startsWith("--")) stop(`${arg} requires one value and may be specified only once.`);
      request[key] = args[++i];
    } else if (!arg.startsWith("-") && request.harness === undefined) request.harness = arg;
    else stop("Specify exactly one harness and only --server and --database options.");
  }
  if (!harnesses.includes(request.harness)) stop(`Harness must be one of: ${harnesses.join(", ")}.`);
  return request;
}

function absolute(path, label) {
  if (typeof path !== "string" || path.length === 0 || path !== path.trim() || !isAbsolute(path)) stop(`${label} must be an explicit absolute path without surrounding whitespace.`);
  return path;
}

function existingFile(path, label, kind = "file") {
  const writableDatabase = kind === "database";
  absolute(path, label);
  let canonical;
  try {
    canonical = realpathSync.native(path);
    if (canonical !== canonical.trim() || !statSync(canonical).isFile()) stop("not a regular file");
    accessSync(canonical, constants.R_OK | (writableDatabase ? constants.W_OK : 0));
    if (writableDatabase) accessSync(dirname(canonical), constants.W_OK | constants.X_OK);
  } catch {
    stop(writableDatabase
      ? `${label} must name an existing readable and writable regular file in a writable, searchable parent directory.`
      : `${label} must name an existing readable regular file.`);
  }
  if (kind !== "file" && [path, canonical].some(candidate => /-(?:wal|shm|journal)$/i.test(basename(candidate)))) {
    stop(`${label} must not use a SQLite sidecar filename.`);
  }
  return canonical;
}

function optionalStat(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error?.code === "ENOENT") return undefined;
    stop("A global configuration path cannot be inspected.");
  }
}

function configTarget(requested) {
  absolute(requested, "Configuration path");
  let existing = requested;
  const missing = [];
  while (!optionalStat(existing)) {
    missing.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) stop("A global configuration path cannot be resolved.");
    existing = parent;
  }
  if (missing.includes("..")) stop("A global configuration path traverses an unresolved directory.");
  try { return join(realpathSync.native(existing), ...missing); }
  catch { stop("A global configuration symlink has no readable target."); }
}

function sameMetadata(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.mode === b.mode;
}

function snapshot(requested, label) {
  const path = configTarget(requested);
  const entry = optionalStat(path);
  if (!entry) return { requested, path, label, source: undefined };
  if (!entry.isFile()) stop(`${label}: global configuration must be a regular file.`);
  try {
    const bytes = readFileSync(path);
    const source = bytes.toString("utf8");
    if (!Buffer.from(source, "utf8").equals(bytes)) stop("invalid encoding");
    const after = statSync(path);
    if (!sameMetadata(entry, after)) stop("changed during read");
    return { requested, path, label, source, stat: after };
  } catch { stop(`${label}: global configuration is unreadable or changed during inspection.`); }
}

function assertUnchanged(saved) {
  const current = snapshot(saved.requested, saved.label);
  if (current.path !== saved.path || current.source !== saved.source || (saved.stat && (!current.stat || !sameMetadata(saved.stat, current.stat)))) stop(`${saved.label}: configuration changed during installation; nothing was installed.`);
}

// Syntax tree with offsets for any supported config. Comments and trailing commas are tolerated
// here; each client's own acceptance rules are applied by parseConfig before this is used.
function configTree(saved) {
  const errors = [];
  const tree = parseTree(saved.source, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length === 0 ? tree : undefined;
}
const propertyName = (node) => node.type === "property" && node.children?.[0]?.type === "string" ? node.children[0].value : undefined;
const properties = (node) => node?.type === "object" ? node.children ?? [] : [];

function parseConfig(saved, harness) {
  if (saved.source === undefined) return {};
  const jsonc = harness === "opencode";
  const source = saved.source.replace(/^\uFEFF/, "");
  const errors = [];
  let value;
  if (jsonc) {
    // An empty or comment-only file holds no settings yet, as with the previous parser.
    value = parse(source, errors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: true });
    if (value === undefined && errors.length === 0) value = {};
  } else {
    try { value = JSON.parse(source); }
    catch {
      // Locate the error separately. JSON.parse messages can quote settings.
      try { parseTree(source, errors, { disallowComments: true }); }
      catch { /* Keep the original rejection even if no position is available. */ }
    }
  }
  if (value === undefined || errors.length) {
    const lines = errors.length ? source.slice(0, errors[0].offset).split(/\r\n?|\n/) : [];
    const position = lines.length ? ` near line ${lines.length}, column ${lines.at(-1).length + 1}` : "";
    stop(`${saved.label}: invalid global ${jsonc ? "JSONC" : "JSON"} configuration in ${JSON.stringify(saved.requested)}${position}.`);
  }
  if (!isObject(value)) stop(`${saved.label}: global configuration must contain an object. Check ${JSON.stringify(saved.requested)}.`);
  // An empty opencode file has no tree and no registrations; insertedSource refuses to edit it.
  const tree = configTree({ source });
  const unique = (object, name) => {
    const matches = properties(object).filter((property) => propertyName(property) === name);
    if (matches.length > 1) stop(`${saved.label}: duplicate Ledger configuration keys are ambiguous. Check ${JSON.stringify(saved.requested)}.`);
    return matches[0]?.children?.[1];
  };
  const container = unique(tree, jsonc ? "mcp" : "mcpServers");
  const ledger = unique(container, "ledger");
  for (const name of ["type", "command", "args", "env", "environment", "enabled", "disabled"]) unique(ledger, name);
  const env = unique(ledger, jsonc ? "environment" : "env");
  unique(env, "LEDGER_DB");
  unique(env, "LEDGER_REQUIRE_EXISTING_DB");
  return value;
}

// jsonc-parser SyntaxKind values (a const enum, so not exported at runtime).
const COMMA = 5, LINE_COMMENT = 12, BLOCK_COMMENT = 13, LINE_BREAK = 14, WHITESPACE = 15;

/** Where a member ends for insertion: past a following comma (if any) and any comments on that line. */
function memberEnd(source, position) {
  const scanner = createScanner(source, false);
  const tokenEnd = () => scanner.getTokenOffset() + scanner.getTokenLength();
  scanner.setPosition(position);
  let start = position, comma = false;
  for (let token = scanner.scan(); ; token = scanner.scan()) {
    if (token === WHITESPACE || token === LINE_BREAK || token === LINE_COMMENT || token === BLOCK_COMMENT) continue;
    if (token === COMMA) { comma = true; start = tokenEnd(); }
    break;
  }
  scanner.setPosition(start);
  let end = start;
  for (let token = scanner.scan(); ; token = scanner.scan()) {
    if (token === WHITESPACE) continue;
    if (token === BLOCK_COMMENT) { end = tokenEnd(); continue; }
    if (token === LINE_COMMENT) end = tokenEnd();
    break;
  }
  return { end, comma };
}

function findCommand(command) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    // Codex runs in a temporary directory. Anchor relative PATH entries here,
    // leaving symlinks and any following .. for the filesystem to resolve.
    const path = (isAbsolute(directory) ? directory : process.cwd() + sep + directory) + sep + command;
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* Try the next PATH entry. */ }
  }
  if (command === "codex") stop("The codex CLI is required to check global settings. Retry from a shell with codex on PATH.");
  stop(`Cannot find the registered executable ${JSON.stringify(command)} on PATH. Check the client's Node command.`);
}

function codex(command, args, env = process.env) {
  const cwd = mkdtempSync(join(tmpdir(), "ledger-install-codex-"));
  try {
    return spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

function codexEntry(command, env) {
  const result = codex(command, ["mcp", "get", "ledger", "--json"], env);
  if (!result.error && result.status === 1 && result.stdout.trim() === "" && result.stderr.trim() === missingCodex) return undefined;
  if (result.error || result.status !== 0) stop("codex: global configuration probe failed. Check CODEX_HOME and run codex mcp get ledger --json in the same profile to inspect the CLI diagnostics.");
  let value;
  try { value = JSON.parse(result.stdout); }
  catch { stop("codex: configuration probe did not return valid JSON."); }
  if (!isObject(value) || value.name !== "ledger" || !isObject(value.transport)) stop("codex: configuration probe returned an unrecognized registration.");
  return value;
}

const claudeLegacy = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".config.json");
const claudeJson = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
const opencodeJson = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json");
const opencodeJsonc = opencodeJson + "c";
function opencodePath() {
  if (process.env.LEDGER_OPENCODE_CONFIG !== undefined) return process.env.LEDGER_OPENCODE_CONFIG;
  if (optionalStat(opencodeJson) && optionalStat(opencodeJsonc)) stop("opencode: both global JSON and JSONC configurations exist; set LEDGER_OPENCODE_CONFIG explicitly.");
  return optionalStat(opencodeJson) ? opencodeJson : opencodeJsonc;
}

async function inventory() {
  for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) {
    if (process.env[key]) absolute(process.env[key], key);
  }
  for (const key of ["LEDGER_AGY_CONFIG", "LEDGER_OPENCODE_CONFIG"]) {
    if (process.env[key] !== undefined) absolute(process.env[key], key);
  }
  const paths = {
    // Codex resolves CODEX_HOME on disk. join() would collapse symlink/.. first.
    codex: (process.env.CODEX_HOME || join(homedir(), ".codex")) + sep + "config.toml",
    claude: optionalStat(claudeLegacy) ? claudeLegacy : claudeJson,
    antigravity: process.env.LEDGER_AGY_CONFIG ?? join(homedir(), ".gemini", "config", "mcp_config.json"),
    opencode: opencodePath(),
  };
  const registrations = [];
  for (const harness of harnesses) {
    const saved = snapshot(paths[harness], harness);
    const item = { harness, saved };
    if (harness === "codex") {
      if (saved.source !== undefined) {
        item.command = findCommand("codex");
        const entry = codexEntry(item.command);
        if (entry !== undefined) {
          item.entry = entry.transport;
          item.disabled = entry.enabled === false;
        }
      }
    } else {
      item.config = parseConfig(saved, harness);
      item.namespace = harness === "opencode" ? "mcp" : "mcpServers";
      const container = item.config[item.namespace];
      if (container !== undefined && !isObject(container)) stop(`${harness}: registration container must be an object.`);
      if (container && own(container, "ledger")) item.entry = container.ledger;
      item.disabled = item.entry?.enabled === false || item.entry?.disabled === true;
    }
    registrations.push(item);
  }
  return registrations;
}

const registeredCommand = item => item.harness === "opencode"
  ? { node: item.entry?.command?.[0], server: item.entry?.command?.[1] } : { node: item.entry?.command, server: item.entry?.args?.[0] };
const gone = path => {
  if (typeof path !== "string" || !isAbsolute(path)) return false;
  try { statSync(path); return false; }
  catch (error) { return error?.code === "ENOENT" || error?.code === "ENOTDIR"; }
};
// Upgrading or removing a Node version can delete the registered Node or the server installed with it.
function savedPaths(item, all, action) {
  const entry = item.entry;
  if (!isObject(entry)) stop(`${item.harness}: existing Ledger registration cannot be verified; it was left unchanged.`);
  let server;
  let environment;
  if (item.harness === "opencode") {
    if (entry.type !== "local" || !Array.isArray(entry.command) || entry.command.length !== 2 || typeof entry.command[0] !== "string") stop("opencode: existing Ledger registration is not a supported local server.");
    server = entry.command[1];
    environment = entry.environment;
  } else {
    if ((entry.type !== undefined && entry.type !== "stdio") || typeof entry.command !== "string" || !Array.isArray(entry.args) || entry.args.length !== 1) stop(`${item.harness}: existing Ledger registration is not a supported local server.`);
    server = entry.args[0];
    environment = entry.env;
  }
  if (!isObject(environment) || !own(environment, "LEDGER_DB")) stop(`${item.harness}: existing Ledger registration has no explicit LEDGER_DB; installation refused.`);
  let database;
  try {
    database = existingFile(environment.LEDGER_DB, item.harness + " registered LEDGER_DB", action === "backup" ? "backup" : "database");
  } catch (error) {
    const path = environment.LEDGER_DB;
    const saved = typeof path === "string" && isAbsolute(path) ? " " + JSON.stringify(path) : "";
    stop(error.message + " Check LEDGER_DB" + saved + " in " + JSON.stringify(item.saved.path) +
      ". If the database moved, stop writers and point every client at the verified file.");
  }
  if (action === "backup") return { database };
  const { node } = registeredCommand(item);
  const missingNode = gone(node), missingServer = gone(server);
  if (action === "repair-node" && missingServer) {
    stop(item.harness + ": the registered server is missing at " + server + ". Restore it before repair-node. If both paths disappeared, restore Node or manually correct the command identified by doctor before rollback.");
  }
  if (action !== "repair-node" && (missingNode || missingServer)) {
    // A release switch keeps each client's Node command. Report all missing
    // runtimes before suggesting a rollback that would require them.
    const missing = all.filter(other => other === item ? missingNode : gone(registeredCommand(other).node));
    if (missing.length) {
      const details = missing.map(other => {
        const db = savedEnvironment(other)?.LEDGER_DB;
        const field = other.harness === "codex" ? "mcp_servers.ledger.command" :
          other.harness === "opencode" ? "mcp.ledger.command[0]" : "mcpServers.ledger.command";
        return `${other.harness} uses Node at ${registeredCommand(other).node}, which no longer exists. Check ${field} in ${other.saved.path}.` +
          (typeof db === "string" && isAbsolute(db) ? ` LEDGER_DB: ${db}.` : "");
      });
      stop(details.join("\n") + "\nClose clients. Restore Node or correct each listed command. If the server is still installed, preview bug-ledger-mcp repair-node --node /absolute/path/to/node. Leave LEDGER_DB unchanged and rerun doctor.");
    }
  }
  if (action === "--registered-database" || action === "--setup") {
    // Check the saved command without executing it during registration.
    const executable = isAbsolute(node) ? node : findCommand(node);
    try {
      if (!statSync(executable).isFile()) stop("not a file");
      accessSync(executable, constants.X_OK);
    } catch { stop(`${item.harness}: configured Node is not executable at ${node}. Correct its command in ${item.saved.path}.`); }
  }
  if (missingServer) {
    // Rollback validates the replacement against a copy of the database. It never runs the old server.
    if (action === "rollback") return { database, server: absolute(server, "Registered server") };
    const affected = all.filter(other => gone(registeredCommand(other).server)).map(other => other.harness);
    stop(`${item.harness} uses a Ledger server at ${server}, which no longer exists. Affected clients: ${affected.join(", ")}. Keep the registrations. Close clients and run bug-ledger-mcp rollback --server /working/release/dist/index.js to switch all clients together. The replacement can be a newer compatible release. This keeps the current database at ${database}.`);
  }
  return { database, server: existingFile(server, `${item.harness} registered server`) };
}

function databaseHeader(path) {
  const bytes = Buffer.alloc(100);
  let descriptor;
  let length;
  try {
    descriptor = openSync(path, "r");
    length = readSync(descriptor, bytes, 0, bytes.length, 0);
  } catch { stop("The database header could not be read."); }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
  const sqlite = length === bytes.length && bytes.subarray(0, 16).toString("binary") === "SQLite format 3\0";
  if (sqlite && (bytes.readUInt32BE(68) === 0 || bytes.readUInt32BE(60) === 0)) {
    let wal = false;
    try { lstatSync(`${path}-wal`); wal = true; }
    catch (error) { if (error?.code !== "ENOENT") stop("The database WAL could not be inspected. Preserve the database and its sidecars and investigate before retrying. No database was opened."); }
    if (wal) stop("The main SQLite header does not establish Ledger identity while a WAL exists. Committed identity may be in that WAL; preserve it. After Ledger connections stop and a current backup is secured, allow SQLite to checkpoint safely and retry. No database was opened.");
  }
  if (!sqlite || bytes.readUInt32BE(68) !== 0x4c444752 || bytes.readUInt32BE(60) === 0) stop("The database must have an initialized SQLite Ledger header. No database was opened.");
  return bytes.readUInt32BE(60);
}

function registrationSource(item, node, server, env) {
  const entry = item.harness === "opencode"
    ? { type: "local", command: [node, server], environment: env, enabled: true }
    : { command: node, args: [server], env };
  const source = insertedSource(item, entry);
  parseConfig({ ...item.saved, source }, item.harness);
  return source;
}

function insertedSource(item, entry) {
  if (item.saved.source === undefined) return `${JSON.stringify({ [item.namespace]: { ledger: entry } }, null, 2)}\n`;
  // Offsets are computed without a byte-order mark, which is kept in the output.
  const bom = item.saved.source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = item.saved.source.slice(bom.length);
  const root = configTree({ source });
  if (root?.type !== "object") stop(`${item.harness}: global configuration has an unsupported structure.`);
  const containers = properties(root).filter((property) => propertyName(property) === item.namespace);
  if (containers.length > 1) stop(`${item.harness}: duplicate registration containers are ambiguous.`);
  let target = root;
  let key = item.namespace;
  let value = { ledger: entry };
  if (containers.length === 1) {
    target = containers[0].children?.[1];
    if (target?.type !== "object") stop(`${item.harness}: registration container must be an object.`);
    if (properties(target).some((property) => propertyName(property) === "ledger")) stop(`${item.harness}: Ledger registration appeared during installation; it was left unchanged.`);
    key = "ledger";
    value = entry;
  }
  const at = target.offset + target.length - 1;
  const eol = source.match(/\r\n?|\n/)?.[0] ?? "\n";
  const line = Math.max(source.lastIndexOf("\n", target.offset), source.lastIndexOf("\r", target.offset)) + 1;
  const indent = /^[\t ]*/.exec(source.slice(line))[0];
  const property = `${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replace(/\n/g, `${eol}${indent}  `)}`;
  const members = properties(target);
  const last = members[members.length - 1];
  if (!last) return bom + source.slice(0, at) + `${eol}${indent}  ${property}${eol}${indent}` + source.slice(at);
  // Put the comma right after the last entry and the new entry after any comment on that entry's line.
  const lastEnd = last.offset + last.length;
  const { end: after, comma: trailingComma } = memberEnd(source, lastEnd);
  return bom + source.slice(0, lastEnd) + (trailingComma ? "" : ",") + source.slice(lastEnd, after) + `${eol}${indent}  ${property}` + source.slice(after);
}

function syncDirectory(path) {
  const descriptor = openSync(path, "r");
  let failure;
  try { fsyncSync(descriptor); } catch (error) { failure = error; }
  try { closeSync(descriptor); }
  catch (error) { failure = failure ? new AggregateError([failure, error], "Directory synchronization and descriptor cleanup failed.", { cause: failure }) : error; }
  if (failure) throw failure;
}

function writeConfig(item, source, all) {
  const saved = item.saved;
  const directory = dirname(saved.path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(saved.path)}.ledger-install-${randomUUID()}`);
  const mode = saved.stat ? saved.stat.mode & 0o777 : 0o600;
  let temporaryExists = false;
  let published = false;
  let primaryError;
  let cleanupError;
  let durabilityError;
  let restoreError;
  let backupDirectory;
  let backup;
  let captured = false;
  let restored = false;
  let conflict = false;
  const capturedMatches = () => {
    let current;
    try { current = snapshot(backup, item.harness); }
    catch (error) { conflict = true; throw error; }
    // Moving a file may itself change ctime. Compare its contents and stable
    // identity plus the metadata that a settings save normally changes.
    return current.stat && current.source === saved.source && current.stat.dev === saved.stat.dev
      && current.stat.ino === saved.stat.ino && current.stat.size === saved.stat.size
      && current.stat.mtimeMs === saved.stat.mtimeMs && current.stat.mode === saved.stat.mode;
  };
  try {
    const descriptor = openSync(temporary, "wx", mode);
    temporaryExists = true;
    let operationError;
    try {
      writeFileSync(descriptor, source, { encoding: "utf8" });
      fchmodSync(descriptor, mode);
      fsyncSync(descriptor);
    } catch (error) { operationError = error; }
    try { closeSync(descriptor); }
    catch (error) {
      if (operationError) operationError = new AggregateError([operationError, error], "Configuration staging and descriptor cleanup failed.", { cause: operationError });
      else operationError = error;
    }
    if (operationError) throw operationError;
    for (const registration of all) assertUnchanged(registration.saved);
    if (saved.source !== undefined) {
      backupDirectory = mkdtempSync(join(directory, `.${basename(saved.path)}.ledger-backup-`));
      backup = join(backupDirectory, "config");
      renameSync(saved.path, backup);
      captured = true;
      // Make the recoverable original durable before publishing the new file.
      syncDirectory(directory);
      syncDirectory(backupDirectory);
      if (!capturedMatches()) { conflict = true; throw new Error("Configuration changed before capture."); }
    }
    // Exclusive link never replaces a file another app created in the gap.
    try { linkSync(temporary, saved.path); }
    catch (error) { if (error?.code === "EEXIST") conflict = true; throw error; }
    published = true;
    if (captured && !capturedMatches()) { conflict = true; throw new Error("Captured configuration changed during publication."); }
  } catch (error) { primaryError = error; }
  if (captured && !published) {
    try { linkSync(backup, saved.path); restored = true; }
    catch (error) {
      if (error?.code === "EEXIST") conflict = true;
      else restoreError = error;
    }
    // Preserve the original inode for clients that still have it open. A
    // second name for that inode would track future edits and block retries.
    if (restored) {
      const independent = join(backupDirectory, "detached");
      try {
        if (!lstatSync(backup).isFile()) stop("Captured settings are no longer a regular file.");
        copyFileSync(backup, independent, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        renameSync(independent, backup);
      } catch (error) { cleanupError = error; }
    }
  }
  if (backupDirectory && !captured) {
    try { rmdirSync(backupDirectory); }
    catch (error) { if (error?.code !== "ENOENT") cleanupError = error; }
  }
  if (temporaryExists) {
    try {
      unlinkSync(temporary);
      temporaryExists = false;
    } catch (error) {
      const code = error?.code;
      if (code === "ENOENT" || code === "ENOTDIR") temporaryExists = false;
      else cleanupError = cleanupError ? new AggregateError([cleanupError, error], "Configuration cleanup failed.") : error;
    }
  }
  if (published || captured) {
    try {
      syncDirectory(directory);
      if (captured) syncDirectory(backupDirectory);
    } catch (error) { durabilityError = error; }
  }
  const errors = [primaryError, cleanupError, durabilityError, restoreError].filter(error => error !== undefined);
  if (errors.length === 0) return backup;
  if (!published && !cleanupError && primaryError instanceof Error
    && primaryError.message.includes("configuration changed during installation")) throw primaryError;
  let message;
  if (published) {
    message = `${item.harness}: configuration was published at ${JSON.stringify(saved.path)}, but installation did not complete cleanly.`;
    if (durabilityError) message += " Its durability could not be confirmed.";
    if (cleanupError) message += ` Temporary-file cleanup failed; the temporary file may remain at ${JSON.stringify(temporary)}.`;
    message += " Inspect the published registration before continuing or retrying; it was not rolled back.";
  } else {
    message = `${item.harness}: configuration write failed before this installer published its staged configuration.`;
    if (cleanupError) message += ` Temporary-file cleanup failed; the temporary file may remain at ${JSON.stringify(temporary)}.`;
    if (restored) message += " The captured settings were restored at the original path.";
    if (restored && cleanupError) message += " The recovery copy may still share the restored file. Check it before retrying.";
    if (restoreError) message += " The captured settings could not be restored automatically.";
    message += " Inspect the selected registration before retrying.";
  }
  if (["EACCES", "EPERM", "EROFS"].includes(primaryError?.code)) {
    message += " Check write access to " + JSON.stringify(directory) + " (" + primaryError.code + ").";
  }
  if (conflict) message += " A concurrent settings change was detected.";
  if (captured && durabilityError) message += " The recovery copy's durability could not be confirmed.";
  if (captured) message += ` Captured settings remain at ${JSON.stringify(backup)}; compare them with the active configuration before replacing either.`;
  else if (cleanupError && backupDirectory) message += ` An empty backup directory may remain at ${JSON.stringify(backupDirectory)}.`;
  const failure = errors.length === 1 ? new Error(message, { cause: errors[0] }) : new AggregateError(errors, message, { cause: errors[0] });
  failure.published = published;
  throw failure;
}

// Homebrew's versioned directory disappears on upgrade; its opt link always names the current one.
function nodeCommand() {
  const match = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(process.execPath);
  if (match) {
    const stable = join(match[1], "opt", match[2], match[3]);
    try { if (realpathSync.native(stable) === realpathSync.native(process.execPath)) return stable; } catch { /* Keep the exact path. */ }
  }
  return process.execPath;
}


const here = dirname(fileURLToPath(import.meta.url));
const guardKey = "LEDGER_REQUIRE_EXISTING_DB";
const savedEnvironment = item => item.harness === "opencode" ? item.entry.environment : item.entry.env;
const guarded = item => savedEnvironment(item)?.[guardKey] === "1";

function stagedCodex(command, source) {
  const dir = mkdtempSync(join(tmpdir(), "ledger-codex-verify-"));
  try {
    writeFileSync(join(dir, "config.toml"), source, { mode: 0o600, flag: "wx" });
    return codexEntry(command, { ...process.env, CODEX_HOME: dir })?.transport;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Edit the selected settings and the existing-only flag. Refuse layouts we
// cannot round-trip through the client's own parser without changing anything else.
function updatedSource(item, server, { database, node: replacement } = {}) {
  const { harness, saved } = item;
  const expected = structuredClone(item.entry);
  const local = harness === "opencode";
  const envName = local ? "environment" : "env";
  const original = registeredCommand(item).server;
  if (local) expected.command[1] = server;
  else expected.args[0] = server;
  const changeDb = database !== undefined && database !== expected[envName].LEDGER_DB;
  if (changeDb) expected[envName].LEDGER_DB = database;
  if (replacement === undefined) expected[envName][guardKey] = "1";
  else if (local) expected.command[0] = replacement;
  else expected.command = replacement;
  if (isDeepStrictEqual(expected, item.entry)) return saved.source;
  let source = saved.source;
  if (harness === "codex") {
    const replaceLine = (pattern, change) => {
      const lines = [...source.matchAll(pattern)];
      if (lines.length !== 1) stop("codex: expected a single standard Ledger setting. No automatic edit is safe.");
      source = source.replace(pattern, change);
    };
    if (replacement !== undefined) {
      // Other servers often use the same Node path. Change only the command
      // in the standard Ledger table, then check the staged Codex transport.
      const headers = [...source.matchAll(/^[ \t]*\[mcp_servers\.ledger\][ \t]*(?:#.*)?\r?$/gm)];
      if (headers.length !== 1) stop("codex: cannot isolate the Ledger table.");
      const start = headers[0].index + headers[0][0].length;
      const rest = source.slice(start), end = rest.search(/^[ \t]*\[/m);
      const table = rest.slice(0, end < 0 ? undefined : end);
      const command = /^([ \t]*command[ \t]*=[ \t]*)(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')(?=[ \t]*(?:#.*)?\r?$)/gm;
      if ([...table.matchAll(command)].length !== 1) stop("codex: cannot isolate the Ledger command.");
      source = source.slice(0, start) + table.replace(command, (_, prefix) => prefix + JSON.stringify(replacement)) + rest.slice(table.length);
    }
    if (original !== server) {
      // Codex can write a TOML literal string when the path contains double quotes.
      const forms = [JSON.stringify(original)];
      if (!/['\r\n]/.test(original)) forms.push("'" + original + "'");
      const matches = forms.filter(token => source.includes(token));
      if (matches.length !== 1 || source.split(matches[0]).length !== 2) stop("codex: cannot isolate the registered Ledger path.");
      source = source.replace(matches[0], () => JSON.stringify(server));
    }
    if (changeDb) {
      replaceLine(/^([ \t]*LEDGER_DB[ \t]*=[ \t]*)(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')(?=[ \t]*(?:#.*)?\r?$)/gm,
        (_, prefix) => prefix + JSON.stringify(database));
    }
    if (replacement === undefined && !guarded(item)) {
      if (own(item.entry.env, guardKey)) {
        replaceLine(/^([ \t]*LEDGER_REQUIRE_EXISTING_DB[ \t]*=[ \t]*)"[^"\r\n]*"/gm, (_, prefix) => prefix + '"1"');
      } else {
        replaceLine(/^[ \t]*\[mcp_servers\.ledger\.env\][^\r\n]*(\r?\n)/gm,
          (line, eol) => line + guardKey + ' = "1"' + eol);
      }
    }
    if (!isDeepStrictEqual(expected, stagedCodex(item.command, source))) stop("codex: staged Ledger settings did not verify.");
  } else {
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    source = source.slice(bom.length);
    const tree = configTree({ source });
    const get = (...keys) => findNodeAtLocation(tree, [item.namespace, "ledger", ...keys]);
    const edits = [];
    if (replacement !== undefined) edits.push([local ? get("command", 0) : get("command"), JSON.stringify(replacement)]);
    if (original !== server) edits.push([local ? get("command", 1) : get("args", 0), JSON.stringify(server)]);
    if (changeDb) edits.push([get(envName, "LEDGER_DB"), JSON.stringify(database)]);
    if (replacement === undefined && !guarded(item)) {
      const flag = get(envName, guardKey);
      if (flag) edits.push([flag, '"1"']);
      else edits.push([{ offset: get(envName).offset + 1, length: 0 }, '"' + guardKey + '": "1", ']);
    }
    for (const [node, value] of edits.sort(([a], [b]) => b.offset - a.offset)) {
      source = source.slice(0, node.offset) + value + source.slice(node.offset + node.length);
    }
    source = bom + source;
    const parsed = parseConfig({ ...saved, source }, harness);
    const intended = structuredClone(item.config);
    intended[item.namespace].ledger = expected;
    if (!isDeepStrictEqual(parsed, intended)) stop(harness + ": staged settings did not verify.");
  }
  return source;
}

function updateClients(all, targets, server, options = {}) {
  for (const item of targets) {
    if (item.saved.stat.nlink !== 1 || all.some(other => other !== item && other.saved.path === item.saved.path)) {
      stop(item.harness + ": aliased client settings cannot be safely updated.");
    }
  }
  const plans = targets.map(item => ({ item, before: item.saved, source: updatedSource(item, server ?? registeredCommand(item).server, options) }))
    .filter(plan => plan.before.source !== plan.source);
  if (options.preview) return plans.length;
  const applied = [];
  try {
    for (const plan of plans) {
      options.checkPaths?.();
      const { item, source } = plan;
      let backup;
      try { backup = writeConfig(item, source, all); }
      catch (error) {
        // A directory sync can fail after the new file has become visible.
        if (error.published) {
          applied.push(plan);
          item.saved = snapshot(item.saved.requested, item.harness);
        }
        throw error;
      }
      applied.push(plan);
      console.log(item.harness + ": previous settings retained at " + backup);
      item.saved = snapshot(item.saved.requested, item.harness);
      if (item.saved.source !== source) stop(item.harness + ": settings changed after publication.");
    }
    for (const item of all) assertUnchanged(item.saved);
    options.checkPaths?.();
  } catch (error) {
    const failures = [];
    for (const { item, before, source } of applied.reverse()) {
      try {
        if (item.saved.source !== source) stop(item.harness + ": settings changed after publication.");
        const backup = writeConfig(item, before.source, [item]);
        console.log("Settings replaced while restoring " + item.harness + " are at " + JSON.stringify(backup) + ".");
      } catch (recoveryError) {
        failures.push({ client: item.harness, message: recoveryError.message });
      }
    }
    if (failures.length) {
      stop(error.message + " Recovery was incomplete. " +
        (options.database ? "Keep writers stopped. Clients may use different databases. " : options.node ? "Some Node commands may still be missing. " : "Clients may point to different releases. ") +
        "Inspect retained settings for " +
        failures.map(f => f.client).join(", ") + ". Run doctor before restarting.\n" + failures.map(f => f.message).join("\n"));
    }
    if (applied.length) stop(error.message.replace("; it was not rolled back", "") + " Restored prior settings for " +
      applied.map(plan => plan.item.harness).join(", ") + ".");
    throw error;
  }
  return plans.length;
}

async function verifyLedger(database, backup, deep = false, checkLegacy) {
  if (!optionalStat(join(here, "../dist/db.js"))) {
    stop("Missing dist/db.js. Run npm ci and npm run build in a source checkout, or select a complete installed release.");
  }
  const { connectSqlite, assertCurrentSchema, SCHEMA_VERSION } = await import("../dist/db.js");
  const { acquireDatabaseGuard } = await import("../dist/db-guard.js");
  databaseHeader(database);
  const guard = acquireDatabaseGuard(database);
  let db;
  try {
    guard.assertPath();
    db = connectSqlite(database, { fileMustExist: true, readonly: true });
    guard.assertPath();
    db.exec("BEGIN");
    const schema = checkLegacy ? checkLegacy(db, database) : SCHEMA_VERSION;
    if (!checkLegacy) assertCurrentSchema(db, database);
    const count = db.prepare("SELECT count(*) AS count FROM ledgers").get().count;
    if (!backup) return { schema: SCHEMA_VERSION, ledgers: count };
    const base = join(homedir(), ".ledger", "backups");
    let created, dir;
    try {
      created = mkdirSync(base, { recursive: true, mode: 0o700 });
      dir = mkdtempSync(join(base, "ledger-" + Date.now() + "-"));
    } catch (error) {
      stop("Cannot create a backup directory. No clients changed. Check the path and write access at " + JSON.stringify(base) + ". " + error.message);
    }
    const file = join(dir, "ledger.partial");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    await db.backup(file, { progress: () => 1024 });
    guard.assertPath();
    // The copy is self-contained. Release the source WAL snapshot before
    // verification, keeping the path guard until the backup is finalized.
    db.close();
    db = undefined;
    const copy = connectSqlite(file, { fileMustExist: true });
    try {
      copy.pragma("journal_mode = DELETE");
      if (checkLegacy) {
        if (checkLegacy(copy, file) !== schema) stop("Backup changed schema.");
      } else assertCurrentSchema(copy, file);
      if (copy.pragma("integrity_check", { simple: true }) !== "ok" ||
          copy.prepare("PRAGMA foreign_key_check").get() ||
          copy.prepare("SELECT count(*) AS count FROM ledgers").get().count !== count) {
        stop("Backup verification failed at " + file);
      }
      if (deep) {
        const { verifiedAttachmentBody } = await import("../dist/ops.js");
        const encoding = copy.pragma("encoding", { simple: true });
        let checked = 0;
        for (const entry of copy.prepare("SELECT id AS attachment_id,content_hash AS hash,char_length,byte_length FROM attachments").iterate()) {
          try { verifiedAttachmentBody(copy, entry, encoding); }
          catch (error) {
            if (error.code !== "ATTACHMENT_INTEGRITY_ERROR") throw error;
            stop("Backup verification failed for attachment " + entry.attachment_id + ". Incomplete snapshot at " + file);
          }
          checked++;
        }
        console.error("Verified attachment contents: " + checked);
      }
    } finally { copy.close(); }
    const fd = openSync(file, "r");
    let size = "";
    try {
      fsyncSync(fd);
      try { size = ` Snapshot size is ${fstatSync(fd).size} bytes.`; }
      catch { /* Optional diagnostics must not prevent finalizing a verified backup. */ }
    } finally { closeSync(fd); }
    const verified = join(dir, "ledger.db");
    renameSync(file, verified);
    try {
      syncDirectory(dir);
      syncDirectory(base);
      if (created) {
        syncDirectory(dirname(base));
        if (created === dirname(base)) syncDirectory(homedir());
      }
    } catch (error) {
      stop(`Backup retained at ${verified}. Directory synchronization failed. Durability is unconfirmed. ${error.message}`);
    }
    const removed = pruneBackups(base, dir);
    console.error(`Backed up ${database} (schema ${schema}, ${count} ${count === 1 ? "ledger" : "ledgers"}).${size} ` +
      "Kept only the newest verified backup" + (removed ? `; removed ${removed} older.` : "."));
    console.log("Verified Ledger backup: " + verified);
    return { file: verified, schema, ledgers: count };
  } finally {
    try { db?.close(); } finally { guard.release(); }
  }
}

// Each full backup is the size of the database (about 2 GB on 2026-12-24), so
// keeping every one filled the disk. The owner chose to keep the two newest,
// and on 2026-12-25 only the newest: "All I want is a very good latest backup."
// Only folders this command made (ledger-<milliseconds>-<random>) that hold a
// finished ledger.db are counted or removed; anything else in the folder, such
// as a copy a person put there, is never touched. Runs only after the new
// backup is verified and synced, and a failed removal never fails the backup.
const KEPT_BACKUPS = 1;
function pruneBackups(base, newest) {
  let removed = 0;
  try {
    const finished = readdirSync(base)
      .map(name => ({ name, match: /^ledger-(\d{13})-[A-Za-z0-9]{6}$/.exec(name) }))
      .filter(({ name, match }) => match && optionalStat(join(base, name, "ledger.db")))
      .sort((a, b) => Number(b.match[1]) - Number(a.match[1]) || (a.name < b.name ? 1 : -1));
    if (!finished.some(({ name }) => join(base, name) === newest)) return 0;
    for (const { name } of finished.slice(KEPT_BACKUPS)) {
      if (join(base, name) === newest) continue;
      try { rmSync(join(base, name), { recursive: true, force: true }); removed++; }
      catch (error) { console.error(`Warning: could not remove old backup ${join(base, name)}: ${error.message}`); }
    }
  } catch (error) {
    console.error(`Warning: old backups were not checked: ${error.message}`);
  }
  return removed;
}

// A probe uses a temporary database, so it cannot spot a real database in
// the selected release's replaceable output directory.
function checkDatabaseLocation(server, database) {
  const output = dirname(server);
  if (basename(output) === "dist" && database.startsWith(output + sep)) {
    stop("The database is inside the selected server's dist directory. Use a release in a separate directory. Settings unchanged.");
  }
  if (database.split(sep).some(part => part.toLowerCase() === "node_modules")) {
    console.error("Warning: the database is inside node_modules. Stop writers and verify a backup outside the installation before updating or uninstalling packages.");
  }
}

function build(server) {
  if (basename(server) !== "index.js" || basename(dirname(server)) !== "dist" ||
      JSON.parse(readFileSync(join(dirname(server), "../package.json"), "utf8")).name !== "bug-ledger-mcp") {
    stop("Expected a Ledger release at /release/dist/index.js.");
  }
  const stamp = join(dirname(server), "build-info.json");
  let info;
  try { info = JSON.parse(readFileSync(stamp, "utf8")); }
  catch { stop("Cannot read Ledger build identity at " + stamp + ". Select a complete release."); }
  if (![info?.commit, info?.version].every(value => typeof value === "string" && /^\S+$/.test(value))) {
    stop("Invalid build identity at " + stamp + ". Select a complete release.");
  }
  return info;
}

// A diagnostic for the other installation must not block a working release.
function describeRelease(server, info) {
  const path = JSON.stringify(server);
  try {
    info ??= build(server);
    return { info, label: path + " (" + info.version + " @ " + info.commit + ")" };
  } catch (error) { return { error, label: path + " (build unknown)" }; }
}

async function probeRelease(registered, target, info, schema, file, replacement) {
  const trial = mkdtempSync(join(file ? dirname(file) : tmpdir(), "ledger-probe-"));
  try {
    const path = join(trial, "test.db");
    if (file) copyFileSync(file, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    else {
      const { openDb } = await import("../dist/db.js");
      openDb(path).close();
    }
    for (const node of new Set(registered.map(item => replacement ?? registeredCommand(item).node))) {
      if (basename(node) !== "node") stop("Cannot validate a custom launcher. No clients changed.");
      const probe = spawnSync(node, [join(here, "mcp-call.mjs"), "server_info", "{}", "--probe-server", target], {
        encoding: "utf8", timeout: 30000, env: { ...process.env, LEDGER_DB: path, [guardKey]: "1" },
      });
      if (probe.status !== 0) {
        const reason = probe.error?.message ?? /^\w*Error(?: \[[A-Z0-9_]+\])?: (.+)$/m.exec(probe.stderr)?.[1] ?? probe.stderr?.trim().split("\n")[0];
        stop((file ? "Release failed to open the backup copy. " : "Server startup probe failed. ") + "No clients changed. " + (reason || "Check the selected server and Node executable.").slice(0, 500));
      }
      const actual = JSON.parse(probe.stdout);
      if (actual.name !== "ledger" || actual.schema_version !== schema || actual.commit !== info.commit || actual.version !== info.version ||
          actual.db_path !== realpathSync.native(path)) stop("Release identity or database mismatch. No clients changed.");
    }
  } finally { rmSync(trial, { recursive: true, force: true }); }
}

async function repairNode(args, all, registered, shared) {
  let node, client, apply = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--node" && !node && isAbsolute(args[i + 1] ?? "")) node = args[++i];
    else if (args[i] === "--client" && !client && harnesses.includes(args[i + 1])) client = args[++i];
    else if (args[i] === "--apply" && !apply) apply = true;
    else stop("Expected repair-node --node /absolute/path/to/node [--client NAME] [--apply].");
  }
  if (!node || basename(node) !== "node") stop("Supply --node /absolute/path/to/node for a trusted Node executable.");
  const executable = existingFile(node, "--node");
  try { accessSync(node, constants.X_OK); } catch { stop("--node must be executable."); }
  const targets = registered.filter(item => {
    const saved = registeredCommand(item).node;
    return (!client || item.harness === client) && gone(saved) && basename(saved) === "node";
  });
  if (!targets.length) stop("No matching missing absolute Node command. Working paths and custom launchers are unchanged.");
  const { database, server } = shared, info = build(server);
  for (const item of targets) {
    console.log(item.harness + " in " + item.saved.path + ": replace " + registeredCommand(item).node + " with " + node);
  }
  console.log("Keep server " + server + " and database " + database + ".");
  updateClients(all, targets, undefined, { node, preview: true });
  if (!apply) {
    console.log("Preview only. Close clients and repeat with --apply to back up, probe the replacement and update settings.");
    return;
  }
  const nodeStat = statSync(node, { bigint: true }), serverStat = statSync(server, { bigint: true });
  const original = statSync(database, { bigint: true });
  const { file, schema } = await verifyLedger(database, true);
  await probeRelease(targets, server, info, schema, file, node);
  const checkPaths = () => {
    const current = statSync(database, { bigint: true });
    if (current.dev !== original.dev || current.ino !== original.ino ||
        realpathSync.native(node) !== executable || !sameMetadata(nodeStat, statSync(node, { bigint: true })) ||
        !sameMetadata(serverStat, statSync(server, { bigint: true })) ||
        targets.some(item => !gone(registeredCommand(item).node) || realpathSync.native(registeredCommand(item).server) !== server ||
          realpathSync.native(savedEnvironment(item).LEDGER_DB) !== database)) {
      stop("A registered path or executable changed during verification. Keep clients stopped and rerun doctor.");
    }
  };
  const changed = updateClients(all, targets, undefined, { node, checkPaths });
  console.log("Repaired " + changed + " Node commands. Run doctor --probe before restarting clients.");
}

async function maintenance(action, args, all, registered, shared) {
  if (action === "repair-node") return repairNode(args, all, registered, shared);
  let probe = false, running;
  if (action === "doctor") {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--probe" && !probe) probe = true;
      else if (args[i] === "--running-commit" && !running && /^[^-\s]\S*$/.test(args[i + 1] ?? "")) running = args[++i];
      else stop("Expected doctor [--probe] [--running-commit COMMIT].");
    }
  } else if (action === "backup") {
    if (args.length && (args.length !== 1 || args[0] !== "--deep")) stop("Expected backup [--deep]. It uses the registered database.");
  } else if ((args.length || action === "rollback") && (args.length !== 2 || args[0] !== "--server" || !isAbsolute(args[1]))) {
    stop(action + " expects --server /absolute/path/to/dist/index.js");
  }
  if (!shared) stop("No registered Ledger database in the active profiles. Check for a profile switch or inactive settings before running setup. For a first install, run bug-ledger-mcp setup <client>.");
  const disabled = registered.filter(item => item.disabled).map(item => item.harness);
  if (action === "doctor") {
    checkDatabaseLocation(shared.server, shared.database);
    const local = join(here, "../dist/index.js");
    const saved = describeRelease(shared.server);
    if (local !== shared.server) {
      console.error("Warning: this CLI uses " + describeRelease(local).label + ", but clients use " + saved.label +
        ". Verify the target before upgrade. This copy may be older.");
    }
    if (saved.error) throw saved.error;
    const { info } = saved;
    const { schema, ledgers } = await verifyLedger(shared.database, false);
    const nodes = Object.fromEntries(registered.map(item => [item.harness, registeredCommand(item).node]));
    for (const node of new Set(Object.values(nodes))) {
      if (basename(node) !== "node") stop("Cannot validate a custom launcher: " + node);
      const runtime = spawnSync(node, ["-p", "process.versions.napi"], { timeout: 5000, encoding: "utf8" });
      if (runtime.status !== 0 || !(Number(runtime.stdout) >= 10)) stop("Configured Node is missing or lacks Node-API 10: " + node);
    }
    if (probe) await probeRelease(registered, shared.server, info, schema);
    for (const item of registered) {
      const directory = savedEnvironment(item).LEDGER_ATTACHMENT_DIR;
      if (directory === undefined) continue;
      const { resolveAttachmentDirectory } = await import("../dist/attachment-files.js");
      if (typeof directory !== "string" || resolveAttachmentDirectory(directory) instanceof Error) {
        console.error(`Warning: ${item.harness} cannot use its saved LEDGER_ATTACHMENT_DIR for new uploads. Set an existing absolute directory and restart the client.`);
      }
    }
    const problems = registered.filter(item => !guarded(item)).map(item => item.harness);
    console.log(JSON.stringify({ clients: registered.map(item => item.harness), nodes, database: shared.database, schema, ledgers,
      server: shared.server, configured_commit: info.commit, running_commit: running ?? null, startup_probe: probe ? "passed" : "skipped",
      disabled_clients: disabled, missing_existing_db_guard: problems }, null, 2));
    const issues = [];
    if (problems.length) issues.push("Close clients. Repair the missing database guard for " + problems.join(", ") +
      " with bug-ledger-mcp upgrade --server " + shellQuote(shared.server));
    if (running && running !== info.commit) issues.push("Running build differs from saved build. Restart the client and recheck server_info.");
    if (disabled.length) issues.push("Ledger is disabled in " + disabled.join(", ") + ". Enable it there if intended, then rerun doctor.");
    if (issues.length) stop(issues.join("\n"));
    if (/^unknown$|-dirty$|-status-unknown$/.test(info.commit)) {
      console.error("Running build unverified. Local builds can share this commit label. Compare server_info version and built_at with " +
        JSON.stringify(join(dirname(shared.server), "build-info.json")) + ".");
    } else if (!running) console.error("Running build unverified. Compare server_info or pass --running-commit.");
    return;
  }
  if (action === "backup") {
    await verifyLedger(shared.database, true, args.length === 1);
    return;
  }
  const targetPath = args[1] ?? join(here, "../dist/index.js");
  if (!args.length && !optionalStat(targetPath)) {
    stop("Missing dist/index.js. Run npm ci and npm run build in a source checkout, then use upgrade --server /release/dist/index.js. Otherwise select a complete installed release.");
  }
  const target = existingFile(targetPath, "Release");
  if (target.split(/[\\/]/).includes("_npx")) stop("Choose a lasting release outside the npx cache.");
  const info = build(target);
  checkDatabaseLocation(target, shared.database);
  if (disabled.length) console.error("Ledger will stay disabled in " + disabled.join(", ") + ".");
  const enabled = registered.filter(item => !item.disabled).map(item => item.harness);
  const restart = enabled.length ? " Restart " + enabled.join(", ") + " and check server_info." : "";
  if (registered.every(item => item.server === target)) {
    await verifyLedger(shared.database, false);
    const missing = registered.filter(item => !guarded(item));
    if (!missing.length) console.log("Already configured for this release. No settings changed.");
    else {
      updateClients(all, missing);
      console.log("Repaired the existing database guard." + restart);
    }
    return;
  }
  if (!args.length && optionalStat(join(here, "../src"))) stop("From a source checkout, select a separate built release with upgrade --server /release/dist/index.js.");
  const previous = action === "upgrade" ? describeRelease(shared.server) : undefined;
  if (previous) {
    console.error("Clients use " + previous.label + ". Upgrade targets " + describeRelease(target, info).label +
      ". This can select an older build.");
    if (previous.error) console.error("Cannot verify the previous build identity. Repair that installation before switching back.");
  }
  const original = statSync(shared.database, { bigint: true });
  const { file, schema } = await verifyLedger(shared.database, true);
  await probeRelease(registered, target, info, schema, file);
  // An open client saves its own settings at any time, also while the backup and
  // probe ran. Work from the settings as they are now, and refuse only if a
  // Ledger registration is no longer the one that was checked.
  const latest = await inventory();
  for (const [index, item] of all.entries()) {
    const now = latest[index];
    if (now.saved.path !== item.saved.path || !isDeepStrictEqual([now.entry, now.disabled], [item.entry, item.disabled])) {
      stop(item.harness + ": Ledger registration changed during verification. No clients changed.");
    }
  }
  const switching = latest.filter(item => own(item, "entry"));
  // The original file can still exist after a client's database symlink moves.
  for (const item of switching) {
    if (savedPaths(item, latest, action).database !== shared.database) {
      stop(item.harness + ": registered database path changed during verification. No clients changed.");
    }
  }
  const current = statSync(shared.database, { bigint: true });
  if (current.dev !== original.dev || current.ino !== original.ino) stop("Database replaced during upgrade. No clients changed.");
  const changed = updateClients(latest, switching, target);
  const release = info.commit === "unknown" ? JSON.stringify(target) + " (commit unknown)" : info.commit;
  console.log("Updated " + changed + (changed === 1 ? " client" : " clients") + " to " + release + "." + restart);
  if (previous?.info) console.log("To switch back, run rollback --server " + shellQuote(shared.server));
}

async function switchDatabase(args, all, registered) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (own(flags, name)) stop("Repeated option " + name);
    if (name === "--confirm-writers-paused") flags[name] = true;
    else if (["--from", "--database", "--server", "--copy-sha256"].includes(name) && args[i + 1] && !args[i + 1].startsWith("-")) {
      flags[name] = args[++i];
    } else stop("Expected switch-database --from OLD --database NEW [--server PATH] [--copy-sha256 HASH] [--confirm-writers-paused].");
  }
  if (!registered.length) stop("No registered Ledger clients in active profiles.");
  const source = existingFile(flags["--from"], "--from", "database");
  const destination = existingFile(flags["--database"], "--database", "database");
  if (destination.split(sep).some(part => part.toLowerCase() === "node_modules")) stop("Keep the new database outside node_modules.");
  const backups = join(homedir(), ".ledger", "backups");
  if (optionalStat(backups) && destination.startsWith(realpathSync.native(backups) + sep)) {
    stop("Keep backup files untouched. Use a separate verified copy outside ~/.ledger/backups.");
  }
  const copy_sha256 = flags["--copy-sha256"];
  if (copy_sha256 !== undefined && !/^[a-f0-9]{64}$/.test(copy_sha256)) stop("Use the copy_sha256 from the upgrade.");
  const registrations = registered.map(item => savedPaths(item, registered, "switch-database"));
  if (!registrations.some(p => p.database === source) ||
      registrations.some(p => p.database !== source && p.database !== destination)) {
    stop("Active registrations must use --from or the verified destination, with at least one on --from. Stop writers and check every LEDGER_DB.");
  }
  const server = existingFile(flags["--server"] ?? registrations[0].server, "--server");
  if (server.split(sep).includes("_npx")) stop("Choose a lasting release outside the npx cache.");
  if (!flags["--server"] && registrations.some(p => p.server !== server)) stop("Registrations disagree. Specify --server for the entire switch.");
  const info = build(server);
  checkDatabaseLocation(server, destination);
  const { assertUpgradeSource, withVerifiedSwitch } = await import("../dist/upgrade.js");
  const { SCHEMA_VERSION } = await import("../dist/db.js");
  const apply = flags["--confirm-writers-paused"] === true;
  console.log(JSON.stringify({ source, destination, server, active_profiles: registered.map(item => ({
    client: item.harness, file: item.saved.path, database: savedEnvironment(item).LEDGER_DB, disabled: !!item.disabled,
  })) }));
  console.error("Only the listed active profiles are covered. Check inactive profiles and manual registrations separately. Keep all writers stopped through verification.");
  const originals = [source, destination, server].map(path => ({ path, stat: statSync(path, { bigint: true }) }));
  const selection = { source, destination, copy_sha256 };
  const planned = withVerifiedSwitch({ ...selection, apply: false },
    () => updateClients(all, registered, server, { database: destination, preview: true }));
  if (!apply) {
    console.log("Preview only. " + planned + " settings files would change. Close clients and repeat with --confirm-writers-paused to back up, probe and switch.");
    return;
  }
  const legacy = databaseHeader(source) !== SCHEMA_VERSION;
  const original = await verifyLedger(source, true, !legacy, legacy ? assertUpgradeSource : undefined);
  const probe = legacy ? await verifyLedger(destination, true, true) : original;
  await probeRelease(registered, server, info, probe.schema, probe.file);
  const changed = withVerifiedSwitch({ ...selection, apply: true }, assertIdentity => {
    const checkPaths = () => {
      assertIdentity();
      for (const { path, stat } of originals) {
        const current = statSync(path, { bigint: true });
        if (stat.dev !== current.dev || stat.ino !== current.ino) stop("Database or server replaced during verification. Keep clients stopped.");
      }
      if (realpathSync.native(flags["--from"]) !== source || realpathSync.native(flags["--database"]) !== destination ||
          registrations.some((p, i) => realpathSync.native(savedEnvironment(registered[i]).LEDGER_DB) !== p.database)) {
        stop("Database path changed during verification. Keep all clients stopped.");
      }
    };
    return updateClients(all, registered, server, { database: destination, checkPaths });
  });
  console.log("Switched " + changed + " settings files. Keep the original and backups. Run doctor, then restart and check server_info for every client before writing.");
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    process.stdout.write("Usage: npm run mcp:install -- <codex|claude|antigravity|opencode> [--server ABS] [--database ABS]\n");
    return;
  }
  // Used by "bug-ledger-mcp setup" to default to the database other clients already share.
  const action = process.argv[2];
  const query = action === "--registered-database";
  const manage = ["doctor", "backup", "upgrade", "rollback", "switch-database", "repair-node"].includes(action);
  const request = manage ? {} : requestFrom(process.argv.slice(query || action === "--setup" ? 3 : 2));
  if (Number(process.versions.node.split(".")[0]) < 22 || Number(process.versions.napi) < 10) stop("Node.js 22.14 or newer is required (23.6 or newer on Node 23).");
  const all = await inventory();
  const registered = all.filter(item => own(item, "entry"));
  if (action === "switch-database") return switchDatabase(process.argv.slice(3), all, registered);
  let shared;
  for (const item of registered) {
    const paths = savedPaths(item, all, action);
    item.server = paths.server;
    if (shared && paths.database !== shared.database) {
      stop(`Ledger registrations disagree on the database. Nothing was changed.\n${shared.harness}: ${shared.database}\n${item.harness}: ${paths.database}\nStop writers and verify each client's LEDGER_DB. Switching releases cannot merge databases.`);
    }
    shared = { ...paths, harness: item.harness };
  }
  // Only suggest reuniting releases once every client agrees on the database.
  if (action !== "rollback" && registered.some(item => item.server !== shared.server)) {
    stop(`Ledger registrations disagree on the server for ${shared.database}. Nothing was changed.\n` +
      registered.map(item => `${item.harness}: ${item.server}`).join("\n") +
      "\nClose clients and stop writers. Run rollback --server /absolute/path/to/dist/index.js to switch all clients to one verified release.");
  }
  function registeredCliHint() {
    // Backup deliberately works without a registered executable.
    if (!shared?.server || basename(dirname(shared.server)) !== "dist") return "";
    const cli = join(dirname(shared.server), "../scripts/cli.mjs");
    try { return lstatSync(cli).isFile() ? " at " + shellQuote(cli) : ""; }
    catch { return ""; } // A missing or unreadable hint must not hide the original error.
  }
  if (manage) {
    try { return await maintenance(action, process.argv.slice(3), all, registered, shared); }
    catch (error) {
      if (error?.code === "LEDGER_SCHEMA_MISMATCH" && shared && shared.server !== join(here, "../dist/index.js")
        && registered.every(item => item.server === shared.server)) {
        const hint = registeredCliHint();
        if (hint) stop(error.message + " Check compatibility with doctor from the registered CLI" + hint + ".");
      }
      throw error;
    }
  }
  const selected = all.find(item => item.harness === request.harness);
  request.server ??= process.env.LEDGER_MCP_SERVER;
  request.database ??= process.env.LEDGER_DB;
  if (shared && request.server !== undefined && existingFile(request.server, "--server") !== shared.server) {
    stop(shared.harness + " uses server " + shared.server + ". This copy is " + request.server +
      ". To add a client, run setup from the registered release" + registeredCliHint() +
      ". Use upgrade --server only if you intend to switch all active registrations (" +
      registered.map(item => item.harness).join(", ") + ") to this copy, which may be older." +
      (query ? " No database was opened." : " Settings unchanged."));
  }
  if (shared) {
    checkDatabaseLocation(shared.server, shared.database);
    if (!query && own(selected, "entry") && (action === "--setup" || request.database !== undefined) &&
        existingFile(request.database, "--database", "database") !== shared.database) {
      stop("The requested database must match the registered database at " + shared.database + ". Settings unchanged.");
    }
  }
  if (selected.disabled) {
    const message = `Ledger is disabled in ${selected.saved.path}. Enable it there if intended, then rerun setup. Settings unchanged.`;
    if (query || action === "--setup") stop(message);
    // The add-only installer succeeds when a registration already exists.
    console.log(message);
    return;
  }
  if (!own(selected, "entry")) {
    for (const item of all) {
      if (item === selected) continue;
      const sameFile = selected.saved.path === item.saved.path || (selected.saved.stat && item.saved.stat && selected.saved.stat.dev === item.saved.stat.dev && selected.saved.stat.ino === item.saved.stat.ino);
      if (sameFile) stop("The selected configuration aliases another harness configuration; installation refused.");
    }
  }
  if (query) {
    if (selected.harness === "codex" && !selected.command) findCommand("codex");
    // Protect alternate settings names too. Creating one can change the client's selection.
    const settings = new Set(all.map(item => item.saved.path));
    const defaultOpenCode = join(homedir(), ".config/opencode/opencode.json");
    for (const [harness, candidate] of [
      ["claude", claudeLegacy], ["claude", claudeJson],
      ["claude", join(homedir(), ".claude.json")], ["claude", join(homedir(), ".claude/.config.json")],
      ["antigravity", join(homedir(), ".gemini/config/mcp_config.json")],
      ["codex", join(homedir(), ".codex/config.toml")],
      ["opencode", opencodeJson], ["opencode", opencodeJsonc],
      ["opencode", defaultOpenCode], ["opencode", defaultOpenCode + "c"],
    ]) {
      const file = configTarget(candidate);
      if (settings.has(file)) continue;
      settings.add(file);
      // A profile switch can hide a registration that points outside ~/.ledger.
      if (!shared && request.database === undefined && optionalStat(file)) {
        let hasLedger;
        try {
          const saved = snapshot(file, harness);
          if (harness === "codex") {
            hasLedger = stagedCodex(findCommand("codex"), saved.source) !== undefined;
          } else {
            const config = parseConfig(saved, harness);
            const servers = config[harness === "opencode" ? "mcp" : "mcpServers"];
            hasLedger = isObject(servers) && own(servers, "ledger");
          }
        } catch {
          const hint = harness === "codex" ? " Check that the codex CLI is on PATH and can read this profile." : "";
          stop(`Cannot check the inactive profile at ${file}.${hint} Verify the database and rerun setup with --database /verified/path.db.`);
        }
        if (hasLedger) {
          stop(`Ledger is registered in an inactive profile at ${file}. Check its LEDGER_DB and rerun setup with --database /verified/path.db. No database was opened.`);
        }
      }
    }
    const path = shared?.database ?? (request.database === undefined
      ? (await import("../dist/db.js")).defaultDbPath() : configTarget(request.database));
    for (const file of settings) {
      if (file === path || path.startsWith(file + sep) || file.startsWith(path + sep)) {
        stop("The database path overlaps a client settings file at " + file + ". Choose a separate database file.");
      }
    }
    if (!own(selected, "entry")) {
      let directory = dirname(selected.saved.path);
      while (!optionalStat(directory)) directory = dirname(directory);
      try { accessSync(directory, constants.W_OK | constants.X_OK); }
      catch { stop(`${selected.harness}: cannot write settings under ${directory}. No database was opened.`); }
      if (selected.harness !== "codex") {
        // Stage the same JSON/JSONC edit before setup can create a database.
        registrationSource(selected, nodeCommand(), request.server, { LEDGER_DB: path, [guardKey]: "1" });
      }
    }
    if (shared) process.stdout.write(shared.database);
    return;
  }
  if (own(selected, "entry")) {
    if (action === "--setup" && !guarded(selected)) {
      updateClients(all, [selected]);
      console.log(request.harness + ": repaired the existing database safeguard.");
    } else {
      process.stdout.write(`${request.harness}: Ledger is already installed; existing registration unchanged.\n`);
    }
    return;
  }
  const server = existingFile(request.server ?? shared?.server, "--server or LEDGER_MCP_SERVER");
  const database = existingFile(request.database ?? shared?.database, "--database or LEDGER_DB", "database");
  if (!shared) checkDatabaseLocation(server, database);
  if (shared && (database !== shared.database || server !== shared.server)) stop(`The requested database and server must match existing global Ledger registrations; nothing was changed.\n${shared.harness} uses server ${shared.server}\nand database ${shared.database}`);
  for (const path of [server, database]) {
    const stat = statSync(path);
    if (selected.saved.path === path || (selected.saved.stat && selected.saved.stat.dev === stat.dev && selected.saved.stat.ino === stat.ino)) stop("The selected configuration aliases the server or database; installation refused.");
  }
  const schema = databaseHeader(database);
  const env = { LEDGER_DB: database, LEDGER_REQUIRE_EXISTING_DB: "1" };
  const node = nodeCommand();
  if (request.harness === "codex") {
    const command = selected.command ?? findCommand("codex");
    // Codex requires CODEX_HOME to exist even for the initial mcp get.
    if (!selected.saved.stat) mkdirSync(dirname(selected.saved.path), { recursive: true, mode: 0o700 });
    if (codexEntry(command) !== undefined) stop("codex: a Ledger registration now exists; it was left unchanged.");
    for (const item of all) assertUnchanged(item.saved);
    const envArgs = Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
    const result = codex(command, ["mcp", "add", "ledger", ...envArgs, "--", node, server]);
    if (result.error || result.status !== 0) {
      const reason = result.error?.code ?? result.signal ?? "exit " + result.status;
      stop(`codex mcp add failed (${reason}). Check write access to ${JSON.stringify(selected.saved.path)} and inspect the registration with codex mcp get ledger before retrying.`);
    }
  } else {
    const source = registrationSource(selected, node, server, env);
    const backup = writeConfig(selected, source, all);
    if (backup) process.stdout.write(`Previous settings retained at ${JSON.stringify(backup)}. Stop the app and compare this copy if settings changed during installation.\n`);
  }
  process.stdout.write(`${request.harness}: installed Ledger with an explicit shared database path.\n`);
  process.stdout.write(`Database: ${database} (Ledger schema ${schema}).\n`);
}

try { await main(); }
catch (error) {
  process.stderr.write(`install-mcp: ${error instanceof Error ? error.message : "installation failed."}\n`);
  process.exitCode = 2;
}
