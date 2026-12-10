import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { beforeEach } from "vitest";

// Each test gets a fresh account home, so identity guards are never shared
// between tests. Fault-injection tests deliberately keep a guard until process
// exit; on Linux, whose filesystems reuse a deleted file's inode at once, a
// later test's database could otherwise collide with that retained guard.
// Processes spawned during a test inherit the variable, so guards still
// coordinate within the test. tests/global-setup.ts removes the whole tree.
const root = process.env.VITEST_ACCOUNT_ROOT;
beforeEach(() => {
  if (root) process.env.VITEST_ACCOUNT_HOME = mkdtempSync(join(root, "test-"));
});
