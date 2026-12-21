import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

let work: string, script: string, calls: string, wire: string, pidFile: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-cli-failures-"));
  mkdirSync(join(work, "scripts")); mkdirSync(join(work, "dist"));
  script = join(work, "scripts", "mcp-call.mjs");
  symlinkSync(join(process.cwd(), "node_modules"), join(work, "node_modules"), "dir");
  calls = join(work, "calls.jsonl"); wire = join(work, "wire.jsonl"); pidFile = join(work, "server.pid");
  copyFileSync(new URL("../scripts/mcp-call.mjs", import.meta.url), script);
  // This synthetic server has no Ledger imports, database, or source build.
  writeFileSync(join(work, "dist", "index.js"), `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
const mode = process.env.FAKE_MCP_MODE;
if (mode.startsWith('ignore-term')) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
if (mode === 'early-exit') process.exit(23);
if (mode === 'invalid-json') process.stdout.write('not JSON\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0,newline); buffer = buffer.slice(newline+1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    fs.appendFileSync(${JSON.stringify(wire)},JSON.stringify(request)+'\\n');
    if (request.method === 'initialize') {
      const reply = JSON.stringify(mode === 'initialize-refused'
        ? {jsonrpc:'2.0',id:request.id,error:{code:-32602,message:'fixture refused initialization'}}
        : {jsonrpc:'2.0',id:request.id,result:mode === 'initialize-invalid' ? {} : {
            protocolVersion:mode === 'initialize-unsupported' ? '1900-01-01' : '2024-11-05',
            capabilities:{},serverInfo:{name:'fixture',version:'1'}
          }})+'\\n';
      if (mode === 'closed-input') {
        fs.writeSync(1,reply); process.exit(0);
      }
      process.stdout.write(reply);
    } else if (request.method === 'tools/call') {
      fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({method:request.method,name:request.params.name})+'\\n');
      if (mode === 'tool-timeout' || mode === 'ignore-term-timeout') continue;
      if (mode === 'tool-exit') process.exit(24);
      if (mode === 'same-id-ping') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,method:'ping'})+'\\n');
        setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{structuredContent:{answer:'actual tool result'}}})+'\\n'),150);
        continue;
      }
      if (mode === 'empty-response') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id})+'\\n'); continue;
      }
      if (mode === 'null-result') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:null})+'\\n'); continue;
      }
      let response = {jsonrpc:'2.0',id:request.id};
      if (mode === 'rpc-error') response.error = {code:-32601,message:'unknown method'};
      else if (mode === 'invalid-isError') response.result = {content:[],isError:'true'};
      else if (mode === 'invalid-content') response.result = {content:'invalid'};
      else if (mode === 'tool-error') response.result = {isError:true,content:[{type:'text',text:'readable tool error'}]};
      else if (mode === 'structured-error') response.result = {isError:true,content:[],structuredContent:{code:'FIXTURE_ERROR',error:'fixture failure'}};
      else response.result = {content:[],structuredContent:{value:'x'.repeat(200000)}};
      process.stdout.write(JSON.stringify(response)+'\\n');
    }
  }
});
`);
});

afterEach(() => {
  if (existsSync(pidFile)) {
    try { process.kill(Number(readFileSync(pidFile, "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  rmSync(work, { recursive: true, force: true });
});

function run(mode: string, options: { args?: Record<string, unknown>; path?: string; deadline?: number } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; exceededDeadline: boolean }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, "fixture_tool", JSON.stringify(options.args ?? {})], {
      env: { ...process.env, HOME: work, LEDGER_DB: join(work, "must-not-exist.db"), FAKE_MCP_MODE: mode,
        ...(options.path === undefined ? {} : { PATH: options.path }) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", exceededDeadline = false;
    const deadline = setTimeout(() => { exceededDeadline = true; child.kill(); }, options.deadline ?? 3000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => { clearTimeout(deadline); reject(error); });
    child.on("close", code => { clearTimeout(deadline); resolve({ code, stdout, stderr, exceededDeadline }); });
  });
}

function recordedCalls() {
  return existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

function recordedWire() {
  return existsSync(wire) ? readFileSync(wire, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

function cleanFailure(result: Awaited<ReturnType<typeof run>>, operation: string) {
  expect(result.exceededDeadline).toBe(false); expect(result.code).toBe(1); expect(result.stdout).toBe("");
  expect(result.stderr).toContain(`mcp-call: ${operation}:`);
  expect(result.stderr).not.toContain("Unhandled"); expect(result.stderr).not.toContain("node:events");
  expect(existsSync(join(work, "must-not-exist.db"))).toBe(false);
}

describe("one-shot CLI transport failures using synthetic servers", () => {
  it("settles early child exit during initialization without waiting for the RPC timeout", async () => {
    const result = await run("early-exit"); cleanFailure(result, "initialize");
    expect(result.stderr).toContain("exit 23"); expect(result.stderr).not.toContain("may have been applied");
    expect(recordedCalls()).toEqual([]);
  });

  it("handles a disconnected server input without leaking payloads or retrying", async () => {
    const result = await run("closed-input", { args: { evidence: "PRIVATE_PAYLOAD_".repeat(7000) } });
    expect(result.exceededDeadline).toBe(false); expect(result.code).toBe(1); expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/mcp-call: (tools\/call|notifications\/initialized):/);
    // The write can report EPIPE or ENOTCONN on macOS, or the server exit can arrive first.
    expect(result.stderr).toMatch(/server input failed \((EPIPE|ENOTCONN)\)|server closed/);
    expect(result.stderr).not.toContain("Unhandled");
    expect(result.stderr).not.toContain("PRIVATE_PAYLOAD_"); expect(recordedCalls()).toEqual([]);
  });

  it("explains delivery ambiguity when the server exits after receiving the tool call", async () => {
    const result = await run("tool-exit"); cleanFailure(result, "tools/call");
    expect(result.stderr).toContain("exit 24"); expect(result.stderr).toContain("may have been applied");
    expect(result.stderr).toContain("no retry was attempted");
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it("uses the running Node executable when PATH contains no Node", async () => {
    const emptyPath = join(work, "empty-path"); mkdirSync(emptyPath);
    const result = await run("normal", { path: emptyPath });
    expect(result.exceededDeadline).toBe(false); expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ value: "x".repeat(200000) });
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it("stops after the server rejects initialization", async () => {
    const result = await run("initialize-refused"); cleanFailure(result, "initialize");
    expect(result.stderr).toContain("fixture refused initialization");
    expect(recordedWire().map(message => message.method)).toEqual(["initialize"]);
    expect(recordedCalls()).toEqual([]);
  });

  it.each(["initialize-invalid", "initialize-unsupported"])("does not dispatch after %s", async mode => {
    const result = await run(mode); cleanFailure(result, "initialize");
    expect(result.stderr).not.toContain("may have been applied");
    expect(recordedCalls()).toEqual([]);
  });

  it.each(["invalid-isError", "invalid-content"])("rejects a malformed %s tool result", async mode => {
    const result = await run(mode); cleanFailure(result, "tools/call");
    expect(result.stderr).toContain("may have been applied");
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it("terminates a server that remains alive after a successful response", async () => {
    const result = await run("ignore-term-success", { deadline: 4000 });
    expect(result.exceededDeadline).toBe(false); expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ value: "x".repeat(200000) });
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it("terminates an unresponsive server after a tool timeout", async () => {
    const result = await run("ignore-term-timeout", { deadline: 14000 });
    cleanFailure(result, "tools/call");
    expect(result.stderr).toContain("timed out after 10000 ms");
    expect(result.stderr).toContain("may have been applied");
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  }, 16000);

  it("replies to a same-ID server ping and waits for the actual tool response", async () => {
    const result = await run("same-id-ping");
    expect(result.exceededDeadline).toBe(false); expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ answer: "actual tool result" });
    expect(recordedWire()).toContainEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it.each(["empty-response", "null-result"])("rejects a malformed %s instead of reporting success", async mode => {
    const result = await run(mode); cleanFailure(result, "tools/call");
    expect(result.stderr).toContain("may have been applied");
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it("settles a real tool timeout, clears pending timers and never resends the request", async () => {
    const result = await run("tool-timeout", { deadline: 14000 }); cleanFailure(result, "tools/call");
    expect(result.stderr).toContain("timed out after 10000 ms"); expect(result.stderr).toContain("may have been applied");
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  }, 16000);

  it("reports malformed server output without echoing it as a stack trace", async () => {
    const result = await run("invalid-json"); cleanFailure(result, "initialize");
    expect(result.stderr).toContain("server emitted invalid JSON");
  });

  it("keeps a complete large successful response and exits after clearing RPC timers", async () => {
    const result = await run("normal");
    expect(result.exceededDeadline).toBe(false); expect(result.code).toBe(0); expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ value: "x".repeat(200000) });
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });

  it.each([
    ["tool-error", "readable tool error"],
    ["structured-error", '{"code":"FIXTURE_ERROR","error":"fixture failure"}'],
    ["rpc-error", '{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"unknown method"}}'],
  ])("preserves ordinary response formatting and nonzero status for %s", async (mode, expected) => {
    const result = await run(mode);
    expect(result.exceededDeadline).toBe(false); expect(result.code).toBe(1); expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(expected);
    expect(recordedCalls()).toEqual([{ method: "tools/call", name: "fixture_tool" }]);
  });
});
