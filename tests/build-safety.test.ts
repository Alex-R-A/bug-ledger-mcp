import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Database from "better-sqlite3";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

describe("build publication and source identity", () => {
  const inputs = ["native/capture.c", "native/db_file_helper.c", "scripts/build-native.mjs",
    "scripts/build-prebuilds.mjs", "scripts/build-sqlite.sh"];

  it("preserves previous prebuilds on compile, checksum and publication failures", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-prebuilds-"));
    const out = join(work, "prebuilds"), area = join(work, ".ledger-build");
    for (const path of ["prebuilds/darwin-arm64", "scripts", "native", "node_modules/better-sqlite3"]) mkdirSync(join(work, path), { recursive: true });
    for (const file of inputs) copyFileSync(file, join(work, file));
    writeFileSync(join(work, "node_modules/better-sqlite3/package.json"), '{"version":"1.2.3"}');
    const helper = "darwin-arm64/db-file-helper";
    writeFileSync(join(out, helper), "previous");
    // Substitute compiler and container outputs only. The build script performs
    // the real directory checks, hashing, publication and recovery on disk.
    writeFileSync(join(work, "fixture.mjs"), `
      import fs from "node:fs";
      import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { dirname, join } from "node:path";
      Object.defineProperty(process, "platform", { value: "darwin" });
      Object.defineProperty(process, "arch", { value: "arm64" });
      const fail = process.env.FAULT;
      child.spawnSync = (command, args) => {
        if (fail === "compile") return { status: 17 };
        if (fail === "changed") fs.appendFileSync("native/capture.c", " ");
        const directory = command === "docker" ? args.find(arg => arg.endsWith(":/out"))?.slice(0, -5)
          : dirname(args[args.indexOf("--output") + 1]);
        if (directory && args.includes("/build.sh")) {
          if (fail !== "missing") fs.writeFileSync(join(directory, "better_sqlite3.node"), "binding");
        } else if (directory) {
          for (const file of ["native-capture.node", "db-file-helper"]) fs.writeFileSync(join(directory, file), "new");
        }
        return { status: 0 };
      };
      const rename = fs.renameSync;
      fs.renameSync = (source, dest) => {
        if (source.endsWith("/output") && fail === "publish") throw new Error("publication failed");
        rename(source, dest);
      };
      syncBuiltinESMExports();
    `);
    const build = (fault = "") => spawnSync(process.execPath, ["--import", "./fixture.mjs", "scripts/build-prebuilds.mjs"], {
      cwd: work, env: { ...process.env, FAULT: fault }, encoding: "utf8", timeout: 15000,
    });
    const unrelated = join(out, "local.txt");
    writeFileSync(unrelated, "preserve");
    expect(build().stderr).toContain("Unexpected release file: prebuilds/local.txt");
    expect(readFileSync(unrelated, "utf8")).toBe("preserve");
    rmSync(unrelated);
    mkdirSync(join(area, "lock"));
    expect(build().stderr).toContain("EEXIST");
    expect(existsSync(join(area, "lock"))).toBe(true);
    rmSync(join(area, "lock"), { recursive: true });
    for (const [fault, message] of [["compile", "failed: 17"], ["missing", "better_sqlite3.node"],
      ["changed", "inputs changed during compilation"], ["publish", "publication failed"]]) {
      const result = build(fault);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(readFileSync(join(out, helper), "utf8")).toBe("previous");
      expect(readdirSync(area)).toEqual([]);
    }
    const result = build();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(out, helper), "utf8")).toBe("new");
    const manifest = readFileSync(join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(manifest).toHaveLength(12 + inputs.length);
    for (const file of inputs) {
      const hash = createHash("sha256").update(readFileSync(join(work, file))).digest("hex");
      expect(manifest).toContain(`# ${hash}  ${file}`);
    }
    for (const line of manifest.slice(inputs.length)) {
      const [hash, file] = line.split("  ");
      expect(createHash("sha256").update(readFileSync(join(out, file))).digest("hex")).toBe(hash);
    }
    const [stage] = readdirSync(area);
    expect(readFileSync(join(area, stage, "previous-prebuilds", helper), "utf8")).toBe("previous");
  });

  it("keeps npm pack output valid JSON and still checks bundled files", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-pack-json-"));
    const dep = join(work, "node_modules/better-sqlite3");
    for (const path of ["dist", "scripts", "docs", "native", "node_modules/better-sqlite3"]) mkdirSync(join(work, path), { recursive: true });
    for (const file of inputs) copyFileSync(file, join(work, file));
    const { prepack } = JSON.parse(readFileSync("package.json", "utf8")).scripts;
    writeFileSync(join(work, "package.json"), JSON.stringify({
      name: "fixture", version: "1.0.0", files: ["dist"], dependencies: { "better-sqlite3": "1.0.0" },
      scripts: { build: "echo build-output", prepack },
    }));
    writeFileSync(join(dep, "package.json"), JSON.stringify({ name: "better-sqlite3", version: "1.0.0" }));
    writeFileSync(join(work, "README.md"), "fixture");
    writeFileSync(join(work, "dist/build-info.json"), JSON.stringify({ commit: "fixture" }));
    const sums = inputs.map(file => `# ${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${file}`);
    for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      const dir = join(work, "prebuilds", platform);
      mkdirSync(dir, { recursive: true });
      const files = ["db-file-helper", "native-capture.node"];
      if (platform.startsWith("linux")) files.push("better_sqlite3.node", "better-sqlite3.version");
      for (const file of files) {
        writeFileSync(join(dir, file), "1.0.0");
        sums.push(createHash("sha256").update("1.0.0").digest("hex") + "  " + platform + "/" + file);
      }
    }
    writeFileSync(join(work, "prebuilds/SHA256SUMS"), sums.join("\n") + "\n");
    const check = () => spawnSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: work, env: { ...process.env, HOME: work, npm_config_offline: "true" }, encoding: "utf8",
    });
    const clean = check();
    expect(clean.status, clean.stderr).toBe(0);
    expect(JSON.parse(clean.stdout)).toMatchObject([{ name: "fixture" }]);
    const source = "native/db_file_helper.c";
    writeFileSync(join(work, source), "changed after prebuild");
    const stale = check();
    expect(stale.status).toBe(1);
    expect(stale.stderr + stale.stdout).toContain("npm run prebuilds before packing");
    copyFileSync(source, join(work, source));
    const leftover = "prebuilds/darwin-arm64/retired-file.txt";
    writeFileSync(join(work, leftover), "preserve me");
    const extra = check();
    expect(extra.status).toBe(1);
    expect(extra.stderr + extra.stdout).toContain(`Unexpected release file: ${leftover}`);
    expect(readFileSync(join(work, leftover), "utf8")).toBe("preserve me");
    rmSync(join(work, leftover));
    writeFileSync(join(dep, "fixture.txt"), work);
    const rejected = check();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr + rejected.stdout).toContain("fixture.txt");
  });

  it("preserves the last complete build on compiler failure and binds successful output to its source snapshot", async () => {
    work = mkdtempSync(join(tmpdir(), "ledger-build-safety-"));
    const repo = join(work, "repo"), barrier = join(work, "barrier");
    mkdirSync(repo); mkdirSync(barrier); mkdirSync(join(repo, "scripts"));
    for (const path of ["src", "native"]) cpSync(join(process.cwd(), path), join(repo, path), { recursive: true });
    for (const path of ["package.json", "package-lock.json", "tsconfig.json", ".gitignore", "scripts/build.mjs", "scripts/build-native.mjs", "scripts/stamp-build.mjs", "scripts/mcp-call.mjs"]) {
      copyFileSync(join(process.cwd(), path), join(repo, path));
    }
    symlinkSync(join(process.cwd(), "node_modules"), join(repo, "node_modules"), "dir");
    const nativeScript = join(repo, "scripts/build-native.mjs");
    const nativeText = readFileSync(nativeScript, "utf8");
    writeFileSync(nativeScript, nativeText.replace('const root = resolve(', `import { writeFileSync as writeBarrier } from "node:fs";\nif (process.env.LEDGER_TEST_BARRIER) {\n  const path = process.env.LEDGER_TEST_BARRIER;\n  writeBarrier(join(path, "ready"), "ready");\n  while (!existsSync(join(path, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);\n}\nconst root = resolve(`));
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !key.startsWith("LEDGER_")));
    Object.assign(env, { HOME: work, XDG_CONFIG_HOME: join(work, "xdg"), GIT_CONFIG_NOSYSTEM: "1", LEDGER_DB: join(work, "fixture.db") });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const build = (extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: repo, env: { ...env, ...extra }, encoding: "utf8", timeout: 45000 });
    const call = (name: string) => {
      const result = spawnSync(process.execPath, ["scripts/mcp-call.mjs", name, "{}"], { cwd: repo, env, encoding: "utf8", timeout: 15000 });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    const digest = (base: string, path = base): Record<string, string> => {
      const stat = lstatSync(path);
      if (stat.isDirectory()) return Object.assign({}, ...readdirSync(path).map(name => digest(base, join(path, name))));
      return { [relative(base, path)]: createHash("sha256").update(readFileSync(path)).digest("hex") };
    };
    git("init", "-q"); git("add", "-A"); git("-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-qm", "snapshot A");
    const commitA = git("rev-parse", "HEAD"), shortA = git("rev-parse", "--short", "HEAD");
    const foreign = join(work, "foreign"); mkdirSync(foreign);
    const foreignGit = (...args: string[]) => execFileSync("git", args, { cwd: foreign, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    foreignGit("init", "-q"); writeFileSync(join(foreign, "marker"), "foreign repository\n");
    foreignGit("add", "-A"); foreignGit("-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-qm", "foreign");
    const foreignIndex = readFileSync(join(foreign, ".git/index"));
    const initial = spawnSync(process.execPath, ["scripts/stamp-build.mjs"], {
      cwd: repo, env: { ...env, GIT_DIR: join(foreign, ".git"), GIT_WORK_TREE: foreign, GIT_INDEX_FILE: join(foreign, ".git/index") }, encoding: "utf8", timeout: 45000,
    });
    expect(initial.status, initial.stderr + initial.stdout).toBe(0);
    expect(readFileSync(join(foreign, ".git/index"))).toEqual(foreignIndex);
    expect(JSON.parse(readFileSync(join(repo, "dist/build-info.json"), "utf8")).commit).toBe(shortA);
    writeFileSync(join(repo, "dist/operator-extra.txt"), "retain this file\n");
    writeFileSync(join(repo, "dist/removed-module.js"), "// local copy\n");
    const before = digest(join(repo, "dist")), info = call("server_info"), guide = call("how_to_use_this_mcp");
    const prepack = spawnSync("npm", ["run", "prepack"], { cwd: repo, env, encoding: "utf8", timeout: 45000 });
    expect(prepack.status).toBe(1);
    expect(prepack.stderr).toContain("Unexpected release file: dist/removed-module.js");
    expect(digest(join(repo, "dist"))).toEqual(before);
    const index = join(repo, "src/index.ts"), original = readFileSync(index, "utf8");
    writeFileSync(index, original.replace("LEDGER MCP stores", "FAILED_BUILD_MARKER stores") + '\nconst buildSafetyTypeError: number = "invalid";\n');
    const failedTs = build();
    expect(failedTs.status, failedTs.stdout + failedTs.stderr).not.toBe(0);
    expect(failedTs.stdout + failedTs.stderr).toContain("TS2322");
    expect(digest(join(repo, "dist"))).toEqual(before);
    expect(call("server_info").commit).toBe(info.commit);
    expect(call("how_to_use_this_mcp")).toEqual(guide);
    git("checkout", "--", "src/index.ts");
    const failedNative = build({ CC: join(work, "compiler-does-not-exist") });
    expect(failedNative.status).not.toBe(0);
    expect(digest(join(repo, "dist"))).toEqual(before);

    writeFileSync(index, original.replace("LEDGER MCP stores", "CHECKOUT_B_MARKER stores"));
    git("add", "src/index.ts"); git("-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-qm", "snapshot B");
    const commitB = git("rev-parse", "HEAD");
    git("checkout", "--detach", "-q", commitA);
    async function race(mode: "checkout" | "away-and-back" | "dirty-snapshot") {
      rmSync(join(barrier, "ready"), { force: true }); rmSync(join(barrier, "release"), { force: true });
      const child = spawn(process.execPath, ["scripts/build.mjs"], { cwd: repo, env: { ...env, LEDGER_TEST_BARRIER: barrier }, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { output += chunk; });
      child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { output += chunk; });
      const completion = new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
      try {
        const until = Date.now() + 20000;
        while (!existsSync(join(barrier, "ready")) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
        expect(existsSync(join(barrier, "ready")), output).toBe(true);
        const concurrent = build();
        expect(concurrent.status).not.toBe(0);
        expect(concurrent.stderr).toContain("Another build or an interrupted build");
        if (mode === "dirty-snapshot") git("checkout", "--", "src/index.ts");
        else {
          git("checkout", "--detach", "-q", commitB);
          if (mode === "away-and-back") git("checkout", "--detach", "-q", commitA);
        }
        writeFileSync(join(barrier, "release"), "release");
        return { status: await completion, output };
      } finally {
        writeFileSync(join(barrier, "release"), "release");
        if (child.exitCode === null) child.kill();
      }
    }
    const changed = await race("checkout");
    expect(changed.status, changed.output).not.toBe(0);
    expect(changed.output).toContain("Git HEAD changed during compilation");
    expect(digest(join(repo, "dist"))).toEqual(before);
    expect(call("how_to_use_this_mcp")).toEqual(guide);
    git("checkout", "--detach", "-q", commitA);
    const awayAndBack = await race("away-and-back");
    expect(awayAndBack.status, awayAndBack.output).toBe(0);
    expect(call("server_info").commit).toBe(shortA);
    expect(call("how_to_use_this_mcp")).toEqual(guide);
    expect(readFileSync(join(repo, "dist/operator-extra.txt"), "utf8")).toBe("retain this file\n");
    expect(readFileSync(join(repo, "dist/removed-module.js"), "utf8")).toBe("// local copy\n");
    writeFileSync(index, original.replace("LEDGER MCP stores", "DIRTY_SNAPSHOT_MARKER stores"));
    const dirtySnapshot = await race("dirty-snapshot");
    expect(dirtySnapshot.status, dirtySnapshot.output).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
    expect(call("server_info").commit).toBe(`${shortA}-dirty`);
    expect(call("how_to_use_this_mcp").guide).toContain("DIRTY_SNAPSHOT_MARKER");
    const nested = join(repo, "dist", "state");
    mkdirSync(nested);
    const path = join(nested, "ledger");
    const live = new Database(path);
    try {
      live.pragma("journal_mode=WAL");
      live.exec("CREATE TABLE findings(value TEXT); INSERT INTO findings VALUES('before')");
      const refused = build();
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("Database in build output");
      live.exec("INSERT INTO findings VALUES('after')");
    } finally { live.close(); }
    const reopened = new Database(path, { readonly: true });
    try { expect(reopened.prepare("SELECT value FROM findings ORDER BY rowid").pluck().all()).toEqual(["before", "after"]); }
    finally { reopened.close(); }
  }, 120000);
});
