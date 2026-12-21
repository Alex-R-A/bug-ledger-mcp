import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { beforeEach } from "vitest";

// Child processes must start from fixture settings, even in a configured shell.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("LEDGER_") || key.startsWith("GIT_")) delete process.env[key];
}
for (const key of ["CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete process.env[key];
process.env.GIT_CONFIG_NOSYSTEM = "1";

// Each test gets a fresh account home, so identity guards are never shared
// between tests. Fault-injection tests deliberately keep a guard until process
// exit; on Linux, whose filesystems reuse a deleted file's inode at once, a
// later test's database could otherwise collide with that retained guard.
// Processes spawned during a test inherit the variable, so guards still
// coordinate within the test. tests/global-setup.ts removes the whole tree.
const root = process.env.VITEST_ACCOUNT_ROOT;
if (root) process.env.HOME = root; // Also isolate imports and beforeAll hooks.
beforeEach(() => {
  if (!root) return;
  const home = mkdtempSync(join(root, "test-"));
  process.env.VITEST_ACCOUNT_HOME = home;
  process.env.HOME = home;
});
