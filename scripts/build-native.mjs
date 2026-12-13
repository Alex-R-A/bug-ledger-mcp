#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const usage = "Usage: node scripts/build-native.mjs [--output /absolute/path/native-capture.node] [--arch arm64|x86_64 (macOS)] [--static-helper (Linux)]";
const options = { output: undefined, arch: undefined, staticHelper: false };
for (let args = process.argv.slice(2); args.length > 0;) {
  const arg = args.shift();
  if (arg === "--output" && options.output === undefined && args[0] && isAbsolute(args[0])) options.output = args.shift();
  else if (arg === "--arch" && options.arch === undefined && process.platform === "darwin" && ["arm64", "x86_64"].includes(args[0])) options.arch = args.shift();
  else if (arg === "--static-helper" && !options.staticHelper && process.platform === "linux") options.staticHelper = true;
  else throw new Error(usage);
}
if (process.platform !== "darwin" && process.platform !== "linux") {
  throw new Error("Native source capture supports only macOS and Linux; no pathname fallback is available.");
}
const candidates = process.env.NODE_INCLUDE_DIR ? [process.env.NODE_INCLUDE_DIR] : [
  resolve(dirname(realpathSync(process.execPath)), "../include/node"),
  resolve(dirname(process.execPath), "../include/node"),
];
const compilerHint = process.platform === "darwin"
  ? "Install the Xcode Command Line Tools with: xcode-select --install"
  : existsSync("/etc/alpine-release")
    ? "Install a C compiler and the kernel headers with: apk add build-base linux-headers"
    : "Install a C compiler and the kernel headers, for example: sudo apt-get install build-essential (Debian, Ubuntu) or sudo dnf install gcc kernel-headers (Fedora)";
// Shown instead of a stack trace: the message is the only guidance the user sees.
function fail(message) {
  process.stderr.write(`bug-ledger-mcp: ${message}\n`);
  process.exit(1);
}
const include = candidates.find(candidate => existsSync(join(candidate, "node_api.h")));
if (!include) {
  fail("Node development headers (node_api.h) were not found next to this Node installation. "
    + "Node from nodejs.org, nvm, fnm or Homebrew includes them"
    + (process.platform === "linux" ? "; a distribution-packaged Node may need its development package, such as libnode-dev" : "")
    + ". Alternatively set NODE_INCLUDE_DIR to a directory containing node_api.h. This build does not download headers.");
}
const output = options.output ?? join(root, "dist/native-capture.node");
const databaseHelper = join(dirname(output), "db-file-helper");
let staging;
try {
  mkdirSync(dirname(output), { recursive: true });
  staging = mkdtempSync(join(dirname(output), ".native-capture-"));
} catch (error) {
  if (!["EACCES", "EPERM", "EROFS"].includes(error?.code)) throw error;
  fail(`No permission to write to ${dirname(output)}. Run this command as the user who installed the package; if you installed it with sudo, use: sudo bug-ledger-mcp build-native`);
}
let failure;
try {
  const temporary = join(staging, "native-capture.node");
  const temporaryDatabaseHelper = join(staging, "db-file-helper");
  // Otherwise the helpers are marked as needing the macOS version they were built on.
  const deploymentTarget = "-mmacosx-version-min=11.0";
  const archFlags = options.arch ? ["-arch", options.arch] : [];
  const platformFlags = process.platform === "darwin"
    ? [...archFlags, deploymentTarget, "-bundle", "-undefined", "dynamic_lookup"]
    : ["-shared", "-fPIC"];
  const compiler = process.env.CC || "cc";
  // Development and release builds (LEDGER_NATIVE_STRICT=1) treat warnings as
  // errors. A user's own build keeps them as warnings: their compiler version is
  // unknown, and one new warning must not block it.
  const warnings = process.env.LEDGER_NATIVE_STRICT === "1"
    ? ["-Wall", "-Wextra", "-Werror"]
    : ["-Wall", "-Wextra"];
  const result = spawnSync(compiler, [
    "-std=c11", "-O2", ...warnings, "-fvisibility=hidden", "-DNAPI_VERSION=8",
    "-I", include, ...platformFlags, join(root, "native/capture.c"), "-o", temporary,
  ], { stdio: "inherit" });
  if (result.error || result.status !== 0) {
    failure = `Native source capture build failed: ${result.error?.message ?? `compiler exited ${result.status}`}. ${compilerHint}, or set CC to a working C compiler.`;
  }
  const databaseResult = failure === undefined && spawnSync(compiler, [
    "-std=c11", "-O2", ...warnings, ...archFlags, ...(process.platform === "darwin" ? [deploymentTarget] : []), ...(options.staticHelper ? ["-static"] : []),
    join(root, "native/db_file_helper.c"), "-o", temporaryDatabaseHelper,
  ], { stdio: "inherit" });
  if (databaseResult && (databaseResult.error || databaseResult.status !== 0)) {
    failure = `Native database file helper build failed: ${databaseResult.error?.message ?? `compiler exited ${databaseResult.status}`}. ${compilerHint}, or set CC to a working C compiler.`;
  }
  if (failure === undefined) {
    renameSync(temporaryDatabaseHelper, databaseHelper);
    renameSync(temporary, output);
    console.log(`Built ${output} and ${databaseHelper}`);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
if (failure !== undefined) fail(failure);
