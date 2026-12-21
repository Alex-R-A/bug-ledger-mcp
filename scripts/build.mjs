#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, chmodSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildArea = join(root, ".ledger-build");
const lock = join(buildArea, "lock");
const dist = join(root, "dist");
const inputs = ["src", "native", "tsconfig.json", "package.json", "scripts/build-native.mjs", "scripts/build.mjs"];
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
gitEnv.GIT_OPTIONAL_LOCKS = "0";
const git = (...args) => execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 }).trim();

// Do not follow source symlinks: the snapshot must contain only files actually read
// by the compiler, and should not traverse an unrelated directory.
function snapshot(source, target) {
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source)) snapshot(join(source, entry), join(target, entry));
  } else if (stat.isFile()) {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, stat.mode & 0o777);
  } else {
    throw new Error(`Build input is not a regular file or directory: ${source}`);
  }
}

function filesBelow(base, path = base) {
  const stat = lstatSync(path);
  if (stat.isFile()) return [relative(base, path).split("\\").join("/")];
  if (!stat.isDirectory()) throw new Error(`Unexpected snapshot entry: ${path}`);
  return readdirSync(path).flatMap(name => filesBelow(base, join(path, name)));
}

// Compare the exact copied compiler inputs against one pinned Git tree. This
// also detects a checkout that changed away and back while files were copied.
function snapshotMatchesCommit(snapshotRoot, commit) {
  const format = git("rev-parse", "--show-object-format");
  if (format !== "sha1" && format !== "sha256") return false;
  const records = git("ls-tree", "-r", "-z", "--full-tree", commit, "--", ...inputs).split("\0").filter(Boolean);
  const expected = new Map();
  for (const record of records) {
    const tab = record.indexOf("\t");
    if (tab < 0) return false;
    const [mode, type, hash] = record.slice(0, tab).split(" ");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) return false;
    expected.set(record.slice(tab + 1), { mode, hash });
  }
  const files = filesBelow(snapshotRoot);
  if (files.length !== expected.size) return false;
  for (const path of files) {
    const treeEntry = expected.get(path);
    if (!treeEntry) return false;
    const full = join(snapshotRoot, path), data = readFileSync(full);
    const hash = createHash(format).update(`blob ${data.length}\0`).update(data).digest("hex");
    const mode = (lstatSync(full).mode & 0o111) ? "100755" : "100644";
    if (hash !== treeEntry.hash || mode !== treeEntry.mode) return false;
  }
  return true;
}

// Preserve extra files from an existing dist as the old in-place compiler did.
// The freshly built output always wins. Never follow old output symlinks.
function preserveExtras(source, target) {
  for (const name of readdirSync(source)) {
    const oldPath = join(source, name), newPath = join(target, name);
    const oldStat = lstatSync(oldPath);
    // Copying a live SQLite file would strand writers on the old inode.
    if (oldStat.isFile()) {
      const fd = openSync(oldPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const header = Buffer.alloc(16);
        if (readSync(fd, header, 0, header.length, 0) === header.length && header.toString("latin1") === "SQLite format 3\0") {
          throw new Error(`Database in build output: ${oldPath}. Stop writers and preserve the database and sidecars outside dist before rebuilding.`);
        }
      } finally { closeSync(fd); }
    }
    if (existsSync(newPath)) {
      if (oldStat.isDirectory() !== lstatSync(newPath).isDirectory()) throw new Error(`Build output would replace a different entry type: ${oldPath}`);
      if (oldStat.isDirectory() && lstatSync(newPath).isDirectory()) preserveExtras(oldPath, newPath);
      continue;
    }
    // package.json ships dist/*.js. Only this build's modules belong in a release.
    if (source === dist && process.argv.includes("--for-pack") && /\.js$/i.test(name)) {
      throw new Error(`Unexpected release file: dist/${name}. Preserve it outside dist before packing.`);
    }
    if (oldStat.isDirectory()) {
      mkdirSync(newPath, { mode: oldStat.mode & 0o777 });
      preserveExtras(oldPath, newPath);
    } else if (oldStat.isFile()) {
      copyFileSync(oldPath, newPath);
      chmodSync(newPath, oldStat.mode & 0o777);
    } else if (oldStat.isSymbolicLink()) {
      symlinkSync(readlinkSync(oldPath), newPath);
    } else {
      throw new Error(`Cannot safely preserve output entry: ${oldPath}`);
    }
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message ?? `exit ${result.status ?? result.signal}`}`);
}

let stage;
let keepRecovery = false;
let locked = false;
try {
  if (existsSync(buildArea)) {
    if (!lstatSync(buildArea).isDirectory()) throw new Error(`${buildArea} must be a real directory`);
  } else mkdirSync(buildArea);
  try { mkdirSync(lock); locked = true; }
  catch (error) {
    if (error.code === "EEXIST") throw new Error(`Another build or an interrupted build holds ${lock}. Inspect ${buildArea} for previous-dist before removing the lock.`);
    throw error;
  }
  stage = mkdtempSync(join(buildArea, "stage-"));
  const source = join(stage, "source"), output = join(stage, "output"), previous = join(stage, "previous-dist");
  mkdirSync(source); mkdirSync(output);
  let commit = null;
  try { commit = git("rev-parse", "--verify", "HEAD"); } catch { /* A non-Git copy has an unknown identity. */ }
  for (const input of inputs) snapshot(join(root, input), join(source, input));
  let snapshotMatches = false;
  if (commit) {
    try { snapshotMatches = snapshotMatchesCommit(source, commit); } catch { /* Never claim clean when comparison fails. */ }
  }
  // Development builds fail on compiler warnings; see build-native.mjs.
  process.env.LEDGER_NATIVE_STRICT = "1";
  run(process.execPath, [join(source, "scripts/build-native.mjs"), "--output", join(output, "native-capture.node")]);
  run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(source, "tsconfig.json"), "--outDir", output, "--noEmitOnError"]);
  let label = "unknown";
  if (commit) {
    let current;
    try { current = git("rev-parse", "--verify", "HEAD"); }
    catch { throw new Error("Cannot verify Git HEAD after compilation; previous output was preserved."); }
    if (current !== commit) throw new Error("Git HEAD changed during compilation; previous output was preserved.");
    label = git("rev-parse", "--short", commit);
    try {
      if (!snapshotMatches || git("status", "--porcelain", "--untracked-files=normal")) label += "-dirty";
    } catch { label += "-status-unknown"; }
  }
  const info = { version: JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version, commit: label, built_at: new Date().toISOString() };
  writeFileSync(join(output, "build-info.json"), JSON.stringify(info) + "\n");
  let hadDist = false;
  if (existsSync(dist)) {
    if (!lstatSync(dist).isDirectory()) throw new Error(`${dist} must be a real directory`);
    preserveExtras(dist, output);
    renameSync(dist, previous);
    hadDist = true;
  }
  try { renameSync(output, dist); }
  catch (error) {
    if (hadDist) {
      try { renameSync(previous, dist); }
      catch (restoreError) {
        keepRecovery = true;
        throw new Error(`Build publication failed and the previous output remains at ${previous}: ${restoreError.message}`, { cause: error });
      }
    }
    throw error;
  }
  console.log("stamped dist/build-info.json:", JSON.stringify(info));
} catch (error) {
  console.error(`Build failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (stage && !keepRecovery) rmSync(stage, { recursive: true, force: true });
  if (locked && !keepRecovery) rmSync(lock, { recursive: true, force: true });
}
