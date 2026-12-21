import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

describe("integration fixture isolation", () => {
  it("preserves another repository's HEAD, index and worktree despite inherited Git and Ledger settings", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-itest-environment-"));
    const peer = join(work, "peer"), temp = join(work, "tmp"), account = join(work, "account"), hook = join(work, "account.cjs");
    mkdirSync(peer); mkdirSync(temp);
    writeFileSync(hook, `const os=require('node:os'), info=os.userInfo; os.userInfo=(...args)=>({...info(...args),homedir:${JSON.stringify(account)}}); require('node:module').syncBuiltinESMExports();`);
    const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith("GIT_") && !key.startsWith("LEDGER_") && key !== "VITEST_ACCOUNT_HOME"));
    Object.assign(cleanEnv, { HOME: work, XDG_CONFIG_HOME: join(work, "xdg"), GIT_CONFIG_NOSYSTEM: "1" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: peer, env: cleanEnv, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(peer, "draft.txt"), "baseline\n");
    writeFileSync(join(peer, "staged.txt"), "baseline\n");
    git("add", "-A");
    git("-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-qm", "baseline");
    writeFileSync(join(peer, "staged.txt"), "staged changes\n"); git("add", "staged.txt");
    writeFileSync(join(peer, "draft.txt"), "unstaged changes\n");
    const head = git("rev-parse", "HEAD"), status = git("status", "--porcelain=v1");
    const index = readFileSync(join(peer, ".git", "index"));
    const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/itest.mjs")], {
      cwd: peer, encoding: "utf8", timeout: 30000, maxBuffer: 2 * 1024 * 1024,
      env: { ...cleanEnv, NODE_OPTIONS: `--require ${JSON.stringify(hook)}`, TMPDIR: temp, GIT_DIR: join(peer, ".git"), GIT_WORK_TREE: peer,
        GIT_INDEX_FILE: join(peer, ".git", "index"), LEDGER_REQUIRE_EXISTING_DB: "1", LEDGER_ATTACHMENT_DIR: peer },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("27 passed, 0 failed");
    expect(readFileSync(join(peer, ".git", "index"))).toEqual(index);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain=v1")).toBe(status);
    expect(readFileSync(join(peer, "staged.txt"), "utf8")).toBe("staged changes\n");
    expect(readFileSync(join(peer, "draft.txt"), "utf8")).toBe("unstaged changes\n");
    expect(existsSync(join(account, ".ledger"))).toBe(false);
    expect(readdirSync(temp).filter(name => name.startsWith("ledger-itest-"))).toEqual([]);
  }, 45000);

  it("removes the temporary project when Git cannot start", () => {
    work = mkdtempSync(join(tmpdir(), "ledger-itest-no-git-"));
    const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/itest.mjs")], {
      env: { ...process.env, PATH: work, TMPDIR: work }, encoding: "utf8", timeout: 15000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Integration setup failed: .*git.*ENOENT/);
    expect(readdirSync(work).filter(name => name.startsWith("ledger-itest-"))).toEqual([]);
  });
});
