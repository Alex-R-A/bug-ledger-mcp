import { execFileSync } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { LedgerError } from "./util.js";

interface TreeState {
  commit: string | null;
  dirty: boolean | null;
}

export function gitReadEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

const TRACKED_LISTING_MAX_BYTES = 512 * 1024 * 1024;

function isOutputOverflow(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOBUFS";
}

export function captureDirtyState(projectPath: string): boolean | null {
  let status: string;
  try {
    status = execFileSync("git", ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], {
      cwd: projectPath, env: gitReadEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    // Porcelain output can overflow only when it contains data, which proves the
    // tree is dirty. Other failures do not reveal a truthful dirty state.
    return isOutputOverflow(error) ? true : null;
  }
  if (status.trim().length > 0) return true;
  try {
    // A clean tree still lists every tracked path, so the 1 MiB default buffer
    // would turn any large repository into an unknown state.
    const tracked = execFileSync("git", ["ls-files", "-v", "-z", "--full-name", "--recurse-submodules", "--", ":/"], {
      cwd: projectPath, env: gitReadEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: TRACKED_LISTING_MAX_BYTES,
    });
    // Git can hide modifications to flagged tracked paths. A clean status is
    // insufficient to establish their contents, including in submodules.
    return tracked.split("\0").some(entry => /^[a-zS] /.test(entry)) ? null : false;
  } catch {
    return null;
  }
}

// Captured by the MCP running git in the project path. A non-repo path stores
// tree_state none (nulls); excerpt-based drift detection still works without git.
// Preserve the observed commit if status or its follow-up HEAD check fails,
// but do not associate a status with a different observed commit.
export function captureTreeState(projectPath: string): TreeState {
  const readHead = () => execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: projectPath, env: gitReadEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  let commit: string;
  try {
    commit = readHead();
  } catch {
    return { commit: null, dirty: null };
  }
  const dirty = captureDirtyState(projectPath);
  if (dirty === null) return { commit, dirty: null };
  try {
    return { commit, dirty: readHead() === commit ? dirty : null };
  } catch {
    return { commit, dirty: null };
  }
}

/** Repository-relative paths Git tracks under a ledger's repo_path, optionally in one directory. */
export function trackedFiles(repoPath: string, dir?: string): string[] {
  const scope = dir === undefined ? "." : relative(repoPath, resolve(repoPath, dir)) || ".";
  if (isAbsolute(scope) || scope === ".." || scope.startsWith(`..${sep}`)) {
    throw new LedgerError("dir must be inside the ledger's repo_path.", { code: "LOCATION_OUTSIDE_PROJECT", field: "dir" });
  }
  let listing: string;
  try {
    listing = execFileSync("git", ["--literal-pathspecs", "ls-files", "-z", "--", scope], {
      cwd: repoPath, env: gitReadEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: TRACKED_LISTING_MAX_BYTES,
    });
  } catch {
    throw new LedgerError("Git could not list files for this ledger's repo_path, which may not be a Git repository. Pass paths instead.", {
      code: "TRACKED_FILES_UNAVAILABLE", field: "all_tracked",
    });
  }
  // Unmerged files are listed once per conflict stage.
  const files = [...new Set(listing.split("\0").filter(Boolean))];
  if (files.length === 0) {
    throw new LedgerError(dir === undefined ? "Git tracks no files in this ledger's repo_path. Pass paths instead." : `Git tracks no files under "${dir}". Check dir, or pass paths.`, {
      code: "NO_TRACKED_FILES", field: dir === undefined ? "all_tracked" : "dir",
    });
  }
  return files;
}
