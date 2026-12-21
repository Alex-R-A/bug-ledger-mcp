#!/usr/bin/env node
// Release step: build the native helpers for every shipped platform into prebuilds/, then write
// prebuilds/SHA256SUMS. Run on an Apple Silicon Mac with Docker running. macOS helpers are
// compiled here; Linux helpers are compiled in node:22-bullseye containers (glibc 2.31), with the
// database file helper linked statically. The SQLite module for glibc 2.28 to 2.33 is compiled in
// Red Hat's UBI 8 image by build-sqlite.sh. Not shipped in the package.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
    process.stderr.write(`build-prebuilds: ${command} ${args.join(" ")} failed\n`);
    process.exit(1);
  }
}

const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const artifacts = platforms.flatMap(dir =>
  ["db-file-helper", "native-capture.node", ...(dir.startsWith("linux-") ? ["better_sqlite3.node", "better-sqlite3.version"] : [])]
    .map(file => `${dir}/${file}`));
function checksums() {
  return artifacts.map(file => `${createHash("sha256").update(readFileSync(join(out, file))).digest("hex")}  ${file}`);
}
// --check (run by prepack): every platform's helpers exist and match SHA256SUMS, and the build is clean.
if (process.argv[2] === "--check") {
  let expected;
  try { expected = readFileSync(join(out, "SHA256SUMS"), "utf8"); } catch { expected = ""; }
  let actual;
  try { actual = `${checksums().join("\n")}\n`; } catch { actual = undefined; }
  if (actual === undefined || actual !== expected) {
    process.stderr.write("build-prebuilds: prebuilds/ is missing a platform or does not match SHA256SUMS; run npm run prebuilds before packing.\n");
    process.exit(1);
  }
  const allowed = new Set(["SHA256SUMS", ...artifacts]);
  for (const entry of readdirSync(out, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = relative(out, join(entry.parentPath, entry.name));
    if (!entry.isFile() || !allowed.has(file)) {
      process.stderr.write(`build-prebuilds: Unexpected release file: prebuilds/${file}. Preserve it outside prebuilds before packing.\n`);
      process.exit(1);
    }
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
rmSync(out, { recursive: true, force: true });
const strict = { ...process.env, LEDGER_NATIVE_STRICT: "1" };
for (const [dir, arch] of [["darwin-arm64", "arm64"], ["darwin-x64", "x86_64"]]) {
  mkdirSync(join(out, dir), { recursive: true });
  run(process.execPath, ["scripts/build-native.mjs", "--output", join(out, dir, "native-capture.node"), "--arch", arch], strict);
}
for (const [dir, platform] of [["linux-arm64", "linux/arm64"], ["linux-x64", "linux/amd64"]]) {
  mkdirSync(join(out, dir), { recursive: true });
  run("docker", ["run", "--rm", "--platform", platform,
    "-v", `${root}/native:/src/native:ro`, "-v", `${root}/scripts/build-native.mjs:/src/scripts/build-native.mjs:ro`,
    "-v", `${join(out, dir)}:/out`, "-e", "LEDGER_NATIVE_STRICT=1", "-w", "/src", image,
    "node", "scripts/build-native.mjs", "--output", "/out/native-capture.node", "--static-helper"]);
  // UBI 8 has no Node 22, so take the official build from the Node image.
  const node = mkdtempSync(join(tmpdir(), "ledger-node-"));
  try {
    run("docker", ["run", "--rm", "--platform", platform, "-v", `${node}:/n`, image, "cp", "-R", "/usr/local/bin", "/usr/local/lib", "/usr/local/include", "/n/"]);
    run("docker", ["run", "--rm", "--platform", platform, "-v", `${root}/node_modules/better-sqlite3:/in/better-sqlite3:ro`, "-v", `${root}/node_modules/node-addon-api:/in/node-addon-api:ro`,
      "-v", `${root}/scripts/build-sqlite.sh:/build.sh:ro`, "-v", `${node}:/opt/node:ro`, "-v", `${join(out, dir)}:/out`, ubi, "bash", "/build.sh"]);
  } finally { rmSync(node, { recursive: true, force: true }); }
  writeFileSync(join(out, dir, "better-sqlite3.version"), `${sqliteVersion}\n`);
}
const sums = checksums();
writeFileSync(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
process.stdout.write(`${sums.join("\n")}\n`);
