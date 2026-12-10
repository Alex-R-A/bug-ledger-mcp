import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { captureDirtyState, captureTreeState } from "../src/git.js";
import { createLedger, ledgerDetail } from "../src/ops.js";

const workDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const work of workDirs.splice(0)) rmSync(work, { recursive: true, force: true });
});

describe("Git tree state", () => {
  function createRepo(): string {
    const repo = mkdtempSync(join(tmpdir(), "ledger-git-repo-"));
    workDirs.push(repo);
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "probe@example.invalid"]);
    git(repo, ["config", "user.name", "Probe"]);
    return repo;
  }

  function installGitShim(script: string): string {
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const directory = mkdtempSync(join(tmpdir(), "ledger-git-shim-")); workDirs.push(directory);
    writeFileSync(join(directory, "git"), `#!/bin/sh\n${script}\nexec "$LEDGER_TEST_REAL_GIT" "$@"\n`, { mode: 0o755 });
    vi.stubEnv("LEDGER_TEST_REAL_GIT", realGit);
    vi.stubEnv("PATH", `${directory}:${process.env.PATH ?? ""}`);
    return directory;
  }

  it("records unknown cleanliness when HEAD changes during ledger creation", () => {
    const repo = createRepo(), seed = join(repo, "seed");
    writeFileSync(seed, "A"); git(repo, ["add", "seed"]); git(repo, ["commit", "-qm", "A"]);
    const first = git(repo, ["rev-parse", "HEAD"]).trim();
    writeFileSync(seed, "B"); git(repo, ["add", "seed"]); git(repo, ["commit", "-qm", "B"]);
    const second = git(repo, ["rev-parse", "HEAD"]).trim();
    git(repo, ["checkout", "-q", "--detach", first]); writeFileSync(seed, "B");
    expect(git(repo, ["status", "--porcelain"]).trim()).not.toBe("");
    vi.stubEnv("LEDGER_TEST_NEXT_HEAD", second);
    const scratch = installGitShim('if [ "$1" = "status" ]; then "$LEDGER_TEST_REAL_GIT" checkout -q -f "$LEDGER_TEST_NEXT_HEAD" || exit 1; fi');
    const db = openDb(join(scratch, "fixture.db"));
    try {
      const created = createLedger(db, { project_key: "git-race", repo_path: repo, name: "fixture" });
      expect(created.tree_state).toEqual({ commit: first, dirty: null });
      expect(ledgerDetail(db, { ledger_id: created.ledger_id }).tree_state).toEqual({ commit: first, dirty: null });
      expect(captureTreeState(repo)).toEqual({ commit: second, dirty: false });
    } finally { db.close(); }
  });

  it("preserves the commit but leaves cleanliness unknown when the final HEAD check fails", () => {
    const repo = createRepo();
    writeFileSync(join(repo, "seed"), "seed"); git(repo, ["add", "seed"]); git(repo, ["commit", "-qm", "seed"]);
    const commit = git(repo, ["rev-parse", "HEAD"]).trim();
    const scratch = installGitShim('if [ "$1" = "rev-parse" ]; then if [ -f "$LEDGER_TEST_MARKER" ]; then exit 1; fi; : > "$LEDGER_TEST_MARKER"; fi');
    vi.stubEnv("LEDGER_TEST_MARKER", join(scratch, "first-head-read"));
    expect(captureTreeState(repo)).toEqual({ commit, dirty: null });
  });

  it("captures the current commit and clean flag from a normal repository", () => {
    const repo = createRepo();
    writeFileSync(join(repo, "seed"), "seed");
    git(repo, ["add", "seed"]);
    git(repo, ["commit", "-qm", "seed"]);
    const state = captureTreeState(repo);
    expect(state.dirty).toBe(false);
    expect(state.commit).toMatch(/^[0-9a-f]{40}$/);

    writeFileSync(join(repo, "seed"), "changed");
    const dirtyState = captureTreeState(repo);
    expect(dirtyState.commit).toBe(state.commit);
    expect(dirtyState.dirty).toBe(true);
  });

  it("does not claim a clean tree when tracked file flags can hide changes", () => {
    const repo = createRepo(), file = join(repo, "audit.txt");
    writeFileSync(file, "version one"); git(repo, ["add", "audit.txt"]); git(repo, ["commit", "-qm", "initial"]);
    expect(captureDirtyState(repo)).toBe(false);
    git(repo, ["update-index", "--assume-unchanged", "audit.txt"]);
    writeFileSync(file, "version two");
    expect(captureDirtyState(repo)).toBeNull();
    mkdirSync(join(repo, "nested"));
    expect(captureDirtyState(join(repo, "nested"))).toBeNull();
    git(repo, ["update-index", "--no-assume-unchanged", "audit.txt"]);
    expect(captureDirtyState(repo)).toBe(true);
    writeFileSync(file, "version one");
    git(repo, ["update-index", "--skip-worktree", "audit.txt"]);
    writeFileSync(file, "version two");
    expect(captureDirtyState(repo)).toBeNull();
    unlinkSync(file);
    expect(captureDirtyState(repo)).toBeNull();
    git(repo, ["update-index", "--no-skip-worktree", "audit.txt"]);
    expect(captureDirtyState(repo)).toBe(true);
    writeFileSync(file, "version one");
    expect(captureDirtyState(repo)).toBe(false);
  });

  it("inspects submodule changes even when Git is configured to ignore them", () => {
    const child = createRepo(), parent = createRepo();
    writeFileSync(join(child, "source.txt"), "original");
    git(child, ["add", "source.txt"]); git(child, ["commit", "-qm", "initial"]);
    git(parent, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "component"]);
    git(parent, ["commit", "-qam", "with submodule"]);
    git(parent, ["config", "submodule.component.ignore", "all"]);
    const component = join(parent, "component"), file = join(component, "source.txt");
    expect(captureDirtyState(parent)).toBe(false);
    writeFileSync(file, "modified");
    expect(captureDirtyState(parent)).toBe(true);
    writeFileSync(file, "original");
    git(component, ["update-index", "--assume-unchanged", "source.txt"]);
    writeFileSync(file, "hidden change");
    expect(captureDirtyState(parent)).toBeNull();
  });

  it("captures a non-repository path as an empty tree-state", () => {
    const directory = mkdtempSync(join(tmpdir(), "ledger-git-none-tree-"));
    workDirs.push(directory);
    const state = captureTreeState(directory);
    expect(state).toEqual({ commit: null, dirty: null });
  });

  it("ignores a foreign Git directory and detects untracked files hidden by the target's display preference", () => {
    const foreign = createRepo(), target = createRepo();
    for (const repo of [foreign, target]) {
      writeFileSync(join(repo, "seed"), repo);
      git(repo, ["add", "seed"]); git(repo, ["commit", "-qm", "seed"]);
    }
    const expected = git(target, ["rev-parse", "HEAD"]).trim();
    expect(git(foreign, ["rev-parse", "HEAD"]).trim()).not.toBe(expected);
    git(target, ["config", "status.showUntrackedFiles", "no"]);
    writeFileSync(join(target, "new-source"), "audit me");
    vi.stubEnv("GIT_DIR", join(foreign, ".git"));
    vi.stubEnv("GIT_WORK_TREE", foreign);
    vi.stubEnv("GIT_INDEX_FILE", join(foreign, ".git", "index"));
    expect(captureTreeState(target)).toEqual({ commit: expected, dirty: true });
    unlinkSync(join(target, "new-source"));
    writeFileSync(join(target, ".git", "info", "exclude"), "ignored-source\n");
    writeFileSync(join(target, "ignored-source"), "ignored");
    expect(captureTreeState(target)).toEqual({ commit: expected, dirty: false });
  });

  it("does not rewrite the index when checking a touched but unchanged file", () => {
    const repo = createRepo(), seed = join(repo, "seed");
    writeFileSync(seed, "seed");
    git(repo, ["add", "seed"]); git(repo, ["commit", "-qm", "seed"]);
    const index = readFileSync(join(repo, ".git", "index"));
    const future = new Date(Date.now() + 3000); utimesSync(seed, future, future);
    expect(captureDirtyState(repo)).toBe(false);
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
    writeFileSync(seed, "changed");
    expect(captureDirtyState(repo)).toBe(true);
  });

  it("records a porcelain-output overflow as dirty instead of unknown", () => {
    const repo = createRepo();
    writeFileSync(join(repo, "seed"), "seed");
    git(repo, ["add", "seed"]);
    git(repo, ["commit", "-qm", "seed"]);

    // Root-level files cannot be collapsed to one untracked-directory entry, so
    // this exceeds execFileSync's default output buffer through the real Git path.
    for (let i = 0; i < 4_800; i++) {
      writeFileSync(join(repo, `u${String(i).padStart(4, "0")}-${"x".repeat(220)}`), "");
    }
    let overflow: unknown;
    try {
      git(repo, ["status", "--porcelain"]);
    } catch (error) {
      overflow = error;
    }
    expect(overflow).toMatchObject({ code: "ENOBUFS" });
    expect(captureDirtyState(repo)).toBe(true);
    expect(captureTreeState(repo)).toMatchObject({ dirty: true, commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  });

  it("keeps a non-repository status failure distinct from clean", () => {
    const directory = mkdtempSync(join(tmpdir(), "ledger-git-none-"));
    workDirs.push(directory);
    mkdirSync(join(directory, "plain"));
    expect(captureDirtyState(join(directory, "plain"))).toBeNull();
  });
});
