import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";

// Like mcp-call.test.ts, this executes the real driver against the current build.
// Run in an isolated built checkout, never against a shared deployment's dist.
const root = fileURLToPath(new URL("..", import.meta.url));
let work: string, preload: string, report: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-itest-timers-"));
  preload = join(work, "observe-rpc-timers.mjs"); report = join(work, "timers.json");
  writeFileSync(preload, `
import { writeFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const mode = process.env.ITEST_FIXTURE_MODE;
const timeoutMode = mode === 'timeout';
const originalTimeout = globalThis.setTimeout, originalClear = globalThis.clearTimeout, originalExit = process.exit;
const active = new Set();
let created = 0, cleared = 0, fired = 0;
const requestedDelays = [];
globalThis.setTimeout = (callback, delay, ...args) => {
  if (delay !== 8000) return originalTimeout(callback,delay,...args);
  created++; requestedDelays.push(delay);
  let timer;
  timer = originalTimeout(function (...values) {
    active.delete(timer); fired++; return callback.apply(this,values);
  },timeoutMode ? 100 : delay,...args);
  active.add(timer); return timer;
};
globalThis.clearTimeout = timer => {
  if (active.delete(timer)) cleared++;
  return originalClear(timer);
};
if (timeoutMode) {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args), originalOn = child.stdout.on;
    // Consume real server replies without delivering them to the driver's parser.
    child.stdout.on = function (event, listener) {
      return originalOn.call(this,event,event === 'data' ? () => {} : listener);
    };
    return child;
  };
  syncBuiltinESMExports();
} else if (mode === 'exit' || mode === 'bad-json') {
  const originalSpawn = childProcess.spawn;
  const script = mode === 'exit'
    ? "process.stdin.once('data', () => process.exit(17))"
    : "process.stdin.once('data', () => console.log('invalid response'))";
  childProcess.spawn = (command, args, options) => originalSpawn(command, ['-e', script], options);
  syncBuiltinESMExports();
}
process.exit = code => {
  writeFileSync(${JSON.stringify(report)},JSON.stringify({created,cleared,fired,pending:active.size,requestedDelays,requestedCode:code}));
  // The driver's process.exit would otherwise conceal every leaked RPC timer.
  return originalExit(active.size || !created ? 97 : code);
};
`);
});

afterEach(() => { rmSync(work, { recursive: true, force: true }); });

function run(mode: "success" | "timeout" | "exit" | "bad-json") {
  return new Promise<{ code: number | null; stdout: string; stderr: string; exceededDeadline: boolean }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, join(root, "scripts/itest.mjs")], {
      cwd: root, env: { ...process.env, HOME: work, LEDGER_DB: join(work, "outer-unused.db"), ITEST_FIXTURE_MODE: mode },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", exceededDeadline = false;
    const deadline = setTimeout(() => { exceededDeadline = true; child.kill(); }, 12000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => { clearTimeout(deadline); reject(error); });
    child.on("close", code => { clearTimeout(deadline); resolve({ code, stdout, stderr, exceededDeadline }); });
  });
}

describe("integration driver RPC timer ownership", () => {
  it("runs the real checks and clears every replied-to timer before the driver's forced exit", async () => {
    const result = await run("success");
    expect(result.exceededDeadline).toBe(false); expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("27 passed, 0 failed, 0 skipped");
    const timers = JSON.parse(readFileSync(report, "utf8"));
    expect(timers.created).toBeGreaterThan(0);
    expect(timers.cleared).toBe(timers.created);
    expect(timers).toMatchObject({ fired: 0, pending: 0, requestedCode: 0 });
    expect(timers.requestedDelays).toEqual(Array(timers.created).fill(8000));
  }, 15000);

  it.each([
    ["exit", "Integration server closed before replying (17)."],
    ["bad-json", "Integration server returned invalid JSON."],
  ] as const)("clears the pending timer and reports the startup failure on %s", async (mode, message) => {
    const result = await run(mode);
    expect(result.exceededDeadline).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message);
    expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({
      created: 1, cleared: 1, fired: 0, pending: 0, requestedCode: 1,
    });
  }, 15000);

  it("retains the eight-second timeout policy and rejects an unanswered real RPC", async () => {
    const result = await run("timeout");
    expect(result.exceededDeadline).toBe(false); expect(result.code).toBe(1);
    expect(result.stderr).toContain("timeout: initialize");
    expect(result.stdout).toContain("0 passed, 1 failed, 0 skipped, run aborted");
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
      created: 1, cleared: 0, fired: 1, pending: 0, requestedDelays: [8000], requestedCode: 1,
    });
  }, 15000);
});
