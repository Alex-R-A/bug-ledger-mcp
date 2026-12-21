#!/usr/bin/env node
// One-shot MCP tool call over stdio: node scripts/mcp-call.mjs <tool> '<json-args>'
// Spawns dist/index.js, handshakes, calls the tool, prints the result body.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CallToolResultSchema, InitializeResultSchema, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";

const ATTACHMENT_FILE_LIMIT = 16 * 1024 * 1024; // Bound local allocation before the server validates again.

function explicitFile(path, label) {
  if (typeof path !== "string" || !isAbsolute(path) || path !== path.trim()) throw new Error(`${label} must name an existing file by absolute path.`);
  const resolved = realpathSync.native(path);
  if (!statSync(resolved).isFile()) throw new Error(`${label} must name a regular file.`);
  return resolved;
}

function readUpload(source, expectedBytes, expectedHash) {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(ATTACHMENT_FILE_LIMIT)) throw new Error("The evidence file must be regular and at most 16 MiB.");
    const byteLength = Number(before.size);
    if (expectedBytes !== undefined && (!/^\d+$/.test(expectedBytes) || Number(expectedBytes) !== byteLength)) {
      throw new Error("The evidence file size does not match --expect-bytes.");
    }
    const bytes = Buffer.allocUnsafe(byteLength);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error("The evidence file changed during reading.");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("The evidence file changed during reading.");
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (expectedHash !== undefined && (!/^[0-9a-f]{64}$/i.test(expectedHash) || expectedHash.toLowerCase() !== hash)) {
      throw new Error("The evidence file hash does not match --expect-sha256.");
    }
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { content, byteLength, hash };
  } finally {
    closeSync(fd);
  }
}

const [tool, argsJson, ...flags] = process.argv.slice(2);
const usage = `Usage: node scripts/mcp-call.mjs <tool> [<json-object>]
       node scripts/mcp-call.mjs add_attachment <json-object> --content-file PATH
Omit the JSON object for tools without arguments. Set LEDGER_DB to an absolute
path and LEDGER_REQUIRE_EXISTING_DB=1 to prevent creating a missing database.
Uploads require existing absolute LEDGER_MCP_SERVER and LEDGER_DB paths.
Include request_id and omit content. Optionally pass --expect-bytes COUNT
and --expect-sha256 HASH.`;
if ([tool, argsJson].some(value => value === "--help" || value === "-h")) {
  console.log(usage);
  process.exit(0);
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let toolArgs, upload, dbPath;
let serverPath = join(root, "dist/index.js");
try {
  if (!tool?.trim() || tool.startsWith("-") || tool !== tool.trim()) throw new Error(usage);
  try { toolArgs = argsJson === undefined ? {} : JSON.parse(argsJson); }
  catch { throw new Error("Expected a JSON object for the tool arguments. Omit it for tools without arguments."); }
  if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) throw new Error("Tool arguments must be a JSON object.");
  if (tool === "server_info" && flags.length === 2 && flags[0] === "--probe-server") {
    serverPath = explicitFile(flags[1], "--probe-server");
  } else if (flags.length > 0) {
    const { values: options, tokens } = parseArgs({ args: flags, tokens: true,
      options: { "content-file": { type: "string" }, "expect-bytes": { type: "string" }, "expect-sha256": { type: "string" } } });
    if (tokens.filter(token => token.kind === "option").length !== Object.keys(options).length) {
      throw new Error("Specify each file upload option only once.");
    }
    if (tool !== "add_attachment" || !options["content-file"]) throw new Error("File upload requires add_attachment and --content-file <path>.");
    if (Object.hasOwn(toolArgs, "content") || typeof toolArgs.request_id !== "string" || !toolArgs.request_id.trim()) {
      throw new Error("Supply add_attachment metadata and a stable request_id in the JSON arguments. Omit content when using --content-file.");
    }
    serverPath = explicitFile(process.env.LEDGER_MCP_SERVER, "LEDGER_MCP_SERVER");
    dbPath = explicitFile(process.env.LEDGER_DB, "LEDGER_DB");
    if (statSync(dbPath).size < 100) throw new Error("LEDGER_DB must be an initialized Ledger database.");
    upload = readUpload(options["content-file"], options["expect-bytes"], options["expect-sha256"]);
    toolArgs.content = upload.content;
  }
  if (!statSync(serverPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Missing dist/index.js. Run npm ci and npm run build in a source checkout, or select a complete installed release.");
  }
} catch (error) {
  console.error(`mcp-call: ${error.message}`);
  process.exit(2);
}
const server = spawn(process.execPath, [serverPath], {
  env: upload ? { ...process.env, LEDGER_DB: dbPath, LEDGER_REQUIRE_EXISTING_DB: "1" } : process.env,
  stdio: ["pipe", "pipe", "inherit"],
});

let id = 0;
const pending = new Map();
let buf = "";
let operation = "initialize";
let toolRequestStarted = false;
let finished = false;
let terminalError;
let serverClosed = false;
const closed = new Promise(resolve => server.once("close", () => { serverClosed = true; resolve(); }));

async function waitForClose(milliseconds) {
  let timer;
  await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, milliseconds); })]);
  clearTimeout(timer);
}

async function stopServer() {
  server.stdin.end();
  await waitForClose(500);
  if (!serverClosed) {
    server.kill("SIGTERM");
    await waitForClose(500);
  }
  if (!serverClosed) {
    server.kill("SIGKILL");
    await waitForClose(500);
  }
  if (!serverClosed) {
    server.stdin.destroy();
    server.stdout.destroy();
    server.unref();
  }
}

function fail(message) {
  if (finished || terminalError) return;
  terminalError = new Error(`${operation}: ${message}.${toolRequestStarted
    ? " The request may have been applied. Inspect Ledger before retrying; no retry was attempted."
    : ""}`);
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(terminalError);
  }
  pending.clear();
}

server.on("error", (error) => fail(`could not start server (${error.code ?? "process error"})`));
server.stdin.on("error", (error) => fail(`server input failed (${error.code ?? "stream error"})`));
server.stdout.on("error", (error) => fail(`server output failed (${error.code ?? "stream error"})`));
// Wait for close, not exit: a complete reply may still be draining from stdout.
server.on("close", (code, signal) => fail(`server closed (${signal ? `signal ${signal}` : `exit ${code}`}) before completing the response`));
server.stdout.setEncoding("utf8");
server.stdout.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); }
    catch { fail("server emitted invalid JSON"); return; }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      fail("server emitted an invalid response"); return;
    }
    if (msg.jsonrpc !== "2.0") {
      fail("server emitted an invalid JSON-RPC message"); return;
    }
    if (Object.hasOwn(msg, "method")) {
      if (typeof msg.method !== "string" || Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error")) {
        fail("server emitted an invalid JSON-RPC request"); return;
      }
      if (Object.hasOwn(msg, "id")) {
        try {
          send(msg.method === "ping"
            ? { jsonrpc: "2.0", id: msg.id, result: {} }
            : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
        } catch { return; }
      }
      continue;
    }
    const entry = pending.get(msg.id);
    if (entry) {
      const hasResult = Object.hasOwn(msg, "result"), hasError = Object.hasOwn(msg, "error");
      if (hasResult === hasError || (hasError && (!msg.error || typeof msg.error !== "object" || Array.isArray(msg.error)))) {
        fail("server emitted an invalid JSON-RPC response"); return;
      }
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  }
});

function send(message, rawArguments) {
  if (terminalError) throw terminalError;
  try {
    // Keep original numeric literals until the server can validate them.
    // Literal CR/LF cannot occur inside a valid JSON string, so replacing JSON
    // whitespace keeps the request on one stdio frame.
    const wire = rawArguments === undefined ? JSON.stringify(message)
      : `${JSON.stringify({ jsonrpc: message.jsonrpc, id: message.id, method: message.method }).slice(0, -1)},"params":{"name":${JSON.stringify(message.params.name)},"arguments":${rawArguments.replace(/[\r\n]/g, " ")}}}`;
    server.stdin.write(wire + "\n");
  }
  catch (error) {
    fail(`server input failed (${error.code ?? "stream error"})`);
    throw terminalError;
  }
}

function rpc(method, params, trackToolRequest = true, rawArguments) {
  if (terminalError) return Promise.reject(terminalError);
  operation = method;
  if (method === "tools/call" && trackToolRequest) toolRequestStarted = true;
  const i = ++id;
  return new Promise((res, rej) => {
    const timer = setTimeout(() => fail("timed out after 10000 ms waiting for a response"), 10000);
    pending.set(i, { resolve: res, reject: rej, timer });
    send({ jsonrpc: "2.0", id: i, method, params }, rawArguments);
  });
}

let msg;
try {
  const initialized = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "driver", version: "0" } });
  if (initialized.error) throw new Error(`initialize: server refused initialization (${JSON.stringify(initialized.error)})`);
  if (!InitializeResultSchema.safeParse(initialized.result).success) {
    throw new Error("initialize: server returned an invalid result");
  }
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(initialized.result.protocolVersion)) {
    throw new Error("initialize: server selected an unsupported protocol version");
  }
  operation = "notifications/initialized";
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  if (upload) {
    const info = await rpc("tools/call", { name: "server_info", arguments: {} }, false);
    const identity = info.result?.structuredContent;
    if (info.error || !CallToolResultSchema.safeParse(info.result).success || info.result?.isError || identity?.name !== "ledger" || identity.db_path !== dbPath) {
      throw new Error("The selected server did not confirm the requested Ledger database.");
    }
  }
  const response = await rpc("tools/call", { name: tool, arguments: toolArgs }, true, upload ? undefined : argsJson || undefined);
  if (!response.error && !CallToolResultSchema.safeParse(response.result).success) {
    throw new Error("tools/call: server returned an invalid result. The request may have been applied. Inspect Ledger before retrying; no retry was attempted.");
  }
  if (upload && !response.error && !response.result?.isError) {
    const result = response.result?.structuredContent;
    if (result?.hash !== upload.hash || result.byte_length !== upload.byteLength) {
      throw new Error("The upload response did not verify the file hash and byte count. Inspect Ledger before retrying.");
    }
  }
  msg = response;
} catch (error) {
  console.error(`mcp-call: ${error.message}`);
  process.exitCode = 1;
} finally {
  finished = true;
  await stopServer();
}
// Prefer structuredContent; fall back to the text content channel, then the whole
// message (a JSON-RPC error carries no result). The exit code carries the failure
// signal, so stdout stays clean/parseable instead of a prefixed line.
if (msg) {
  const result = msg.result;
  const body = result?.structuredContent !== undefined
    ? JSON.stringify(result.structuredContent)
    : (result?.content?.[0]?.text ?? JSON.stringify(msg));
  console.log(body);
  // Nonzero on a JSON-RPC error or a tool result flagged isError, so shell automation
  // sees a failed call as a failed process; zero only for a successful tool result. Set
  // exitCode rather than calling process.exit, so Node drains piped stdout before exiting
  // instead of truncating a large structured result (the settled calls cleared their
  // timeouts, so nothing keeps the loop alive once the server is killed).
  process.exitCode = msg.error !== undefined || result?.isError === true ? 1 : 0;
}
