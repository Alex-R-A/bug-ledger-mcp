#!/usr/bin/env node
// Release step: build the native helpers for every shipped platform into prebuilds/, then write
// prebuilds/SHA256SUMS. Run on an Apple Silicon Mac with Docker running. macOS helpers are
// compiled here; Linux helpers are compiled in node:22-bullseye containers (glibc 2.31), with the
// database file helper linked statically. Not shipped in the package.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "prebuilds");
const image = "node:22-bullseye";

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.error || result.status !== 0) {
    process.stderr.write(`build-prebuilds: ${command} ${args.join(" ")} failed\n`);
    process.exit(1);
  }
}

const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
function checksums() {
  return platforms.flatMap(dir => ["db-file-helper", "native-capture.node"].map(file =>
    `${createHash("sha256").update(readFileSync(join(out, dir, file))).digest("hex")}  ${dir}/${file}`));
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
}
const sums = checksums();
writeFileSync(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
process.stdout.write(`${sums.join("\n")}\n`);
