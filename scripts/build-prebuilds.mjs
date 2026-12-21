#!/usr/bin/env node
// Release step: build the native helpers for every shipped platform into prebuilds/, then write
// prebuilds/SHA256SUMS. Run on an Apple Silicon Mac with Docker running. macOS helpers are
// compiled here; Linux helpers are compiled in node:22-bullseye containers (glibc 2.31), with the
// database file helper linked statically. The SQLite module for glibc 2.28 to 2.33 is compiled in
// Red Hat's UBI 8 image by build-sqlite.sh. Not shipped in the package.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "prebuilds");
const image = "node:22-bullseye";
const ubi = "registry.access.redhat.com/ubi8/ubi@sha256:97884199d05727fd9d36ce51885a80a2f96a4184b45045be9f44d244b90af1d9";
const sqliteVersion = JSON.parse(readFileSync(join(root, "node_modules/better-sqlite3/package.json"), "utf8")).version;

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message ?? result.status ?? result.signal}`);
  }
}

const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const artifacts = platforms.flatMap(dir =>
  ["db-file-helper", "native-capture.node", ...(dir.startsWith("linux-") ? ["better_sqlite3.node", "better-sqlite3.version"] : [])]
    .map(file => `${dir}/${file}`));
function checksums(directory, files, prefix = "") {
  return files.map(file => `${prefix}${createHash("sha256").update(readFileSync(join(directory, file))).digest("hex")}  ${file}\n`).join("");
}
// Comments let shasum -c verify just the shipped binaries in prebuilds/.
function inputChecksums() {
  return checksums(root, ["native/capture.c", "native/db_file_helper.c", "scripts/build-native.mjs",
    "scripts/build-prebuilds.mjs", "scripts/build-sqlite.sh"], "# ");
}
function checkContents(directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error(`${directory} must be a real directory.`);
  const allowed = new Set(["SHA256SUMS", ...artifacts]);
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const file = relative(directory, join(entry.parentPath, entry.name));
    if (entry.isDirectory() ? platforms.includes(file) : entry.isFile() && allowed.has(file)) continue;
    throw new Error(`Unexpected release file: prebuilds/${file}. Preserve it outside prebuilds before rebuilding or packing.`);
  }
}
// --check (run by prepack): every platform's helpers exist and match SHA256SUMS, and the build is clean.
if (process.argv[2] === "--check") {
  try { if (lstatSync(out, { throwIfNoEntry: false })) checkContents(out); }
  catch (error) { console.error(`build-prebuilds: ${error.message}`); process.exit(1); }
  let expected;
  try { expected = readFileSync(join(out, "SHA256SUMS"), "utf8"); } catch { expected = ""; }
  const inputs = inputChecksums();
  if (expected && !expected.startsWith(inputs)) {
    process.stderr.write("build-prebuilds: missing or stale native source or build script checksums. Run npm run prebuilds before packing.\n");
    process.exit(1);
  }
  let actual;
  try { actual = inputs + checksums(out, artifacts); } catch { actual = undefined; }
  if (actual === undefined || actual !== expected) {
    process.stderr.write("build-prebuilds: prebuilds/ is missing a platform or does not match SHA256SUMS; run npm run prebuilds before packing.\n");
    process.exit(1);
  }
  for (const dir of ["linux-arm64", "linux-x64"]) {
    const built = readFileSync(join(out, dir, "better-sqlite3.version"), "utf8").trim();
    if (built !== sqliteVersion) {
      process.stderr.write(`build-prebuilds: ${dir} has better-sqlite3 ${built}, but ${sqliteVersion} is installed; run npm run prebuilds.\n`);
      process.exit(1);
    }
  }
  // npm leaves build settings from this machine in better-sqlite3/build, with local paths.
  // The folder holds nothing the package uses, so it must not be bundled.
  rmSync(join(root, "node_modules/better-sqlite3/build"), { recursive: true, force: true });
  // npm pack --json passes its output format to nested npm commands.
  const listing = spawnSync("npm", ["ls", "--omit=dev", "--all", "--parseable", "--json=false"], { cwd: root, encoding: "utf8" });
  if (listing.status !== 0) {
    process.stderr.write(`build-prebuilds: could not list bundled packages. ${listing.error?.message ?? listing.stderr}\n`);
    process.exit(1);
  }
  const bundled = listing.stdout.trim().split(/\r?\n/).filter(path => path && path !== root);
  const personal = [...bundled, ...["dist", "docs", "native", "prebuilds", "scripts", "README.md"].map(path => join(root, path))].flatMap(path =>
    statSync(path).isDirectory() ? readdirSync(path, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)) : [path])
    .filter(path => readFileSync(path).includes(homedir()));
  if (bundled.length === 0 || personal.length > 0) {
    process.stderr.write(`build-prebuilds: files to be published contain this machine's home path, or the bundled packages could not be listed:\n${personal.join("\n")}\n`);
    process.exit(1);
  }
  // A packed build must name a committed tree: server_info reports this commit to users.
  const { commit } = JSON.parse(readFileSync(join(root, "dist", "build-info.json"), "utf8"));
  if (/-dirty$|-status-unknown$|^unknown$/.test(commit) && process.env.LEDGER_ALLOW_DIRTY_PACK !== "1") {
    process.stderr.write(`build-prebuilds: the build is stamped ${commit}; commit all changes before packing (LEDGER_ALLOW_DIRTY_PACK=1 to pack anyway for a local test).\n`);
    process.exit(1);
  }
  process.exit(0);
}
if (process.platform !== "darwin" || process.arch !== "arm64") {
  process.stderr.write("build-prebuilds: run this on an Apple Silicon Mac; it builds both macOS architectures locally.\n");
  process.exit(1);
}
function compile(output) {
  const inputs = inputChecksums();
  const strict = { ...process.env, LEDGER_NATIVE_STRICT: "1" };
  for (const [dir, arch] of [["darwin-arm64", "arm64"], ["darwin-x64", "x86_64"]]) {
    mkdirSync(join(output, dir), { recursive: true });
    run(process.execPath, ["scripts/build-native.mjs", "--output", join(output, dir, "native-capture.node"), "--arch", arch], strict);
  }
  for (const [dir, platform] of [["linux-arm64", "linux/arm64"], ["linux-x64", "linux/amd64"]]) {
    mkdirSync(join(output, dir), { recursive: true });
    run("docker", ["run", "--rm", "--platform", platform,
      "-v", `${root}/native:/src/native:ro`, "-v", `${root}/scripts/build-native.mjs:/src/scripts/build-native.mjs:ro`,
      "-v", `${join(output, dir)}:/out`, "-e", "LEDGER_NATIVE_STRICT=1", "-w", "/src", image,
      "node", "scripts/build-native.mjs", "--output", "/out/native-capture.node", "--static-helper"]);
    // UBI 8 has no Node 22, so take the official build from the Node image.
    const node = mkdtempSync(join(tmpdir(), "ledger-node-"));
    try {
      run("docker", ["run", "--rm", "--platform", platform, "-v", `${node}:/n`, image, "cp", "-R", "/usr/local/bin", "/usr/local/lib", "/usr/local/include", "/n/"]);
      run("docker", ["run", "--rm", "--platform", platform, "-v", `${root}/node_modules/better-sqlite3:/in/better-sqlite3:ro`, "-v", `${root}/node_modules/node-addon-api:/in/node-addon-api:ro`,
        "-v", `${root}/scripts/build-sqlite.sh:/build.sh:ro`, "-v", `${node}:/opt/node:ro`, "-v", `${join(output, dir)}:/out`, ubi, "bash", "/build.sh"]);
    } finally { rmSync(node, { recursive: true, force: true }); }
    writeFileSync(join(output, dir, "better-sqlite3.version"), `${sqliteVersion}\n`);
  }
  checkContents(output);
  if (inputs !== inputChecksums()) throw new Error("Native build inputs changed during compilation. Run npm run prebuilds again.");
  const sums = inputs + checksums(output, artifacts);
  writeFileSync(join(output, "SHA256SUMS"), sums);
  return sums;
}

// Share the build lock. Never clear a working set to make space for a new one.
const area = join(root, ".ledger-build"), lock = join(area, "lock");
let stage, previous;
let locked = false;
try {
  mkdirSync(area, { recursive: true });
  if (!lstatSync(area).isDirectory()) throw new Error(`${area} must be a real directory.`);
  mkdirSync(lock);
  locked = true;
  if (lstatSync(out, { throwIfNoEntry: false })) checkContents(out);
  stage = mkdtempSync(join(area, "prebuilds-"));
  const output = join(stage, "output");
  const sums = compile(output);
  if (lstatSync(out, { throwIfNoEntry: false })) {
    checkContents(out);
    const saved = join(stage, "previous-prebuilds");
    renameSync(out, saved);
    previous = saved;
  }
  try { renameSync(output, out); }
  catch (error) {
    if (previous && !lstatSync(out, { throwIfNoEntry: false })) {
      renameSync(previous, out);
      previous = undefined;
    }
    throw error;
  }
  process.stdout.write(sums);
} catch (error) {
  console.error(`build-prebuilds: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (previous) console.error(`Previous helpers preserved at ${previous}`);
  else if (stage) rmSync(stage, { recursive: true, force: true });
  if (locked) rmdirSync(lock);
}
