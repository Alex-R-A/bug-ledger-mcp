import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Gives the run a private stand-in for the OS account home; see
// tests/support/account-home.mjs and tests/account-home-per-test.ts. Workers
// and spawned servers inherit these variables from this process.
export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), "ledger-test-account-"));
  const hook = fileURLToPath(new URL("./support/account-home.mjs", import.meta.url));
  process.env.VITEST_ACCOUNT_ROOT = root;
  process.env.VITEST_ACCOUNT_HOME = root;
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(hook)}`.trim();
  return () => rmSync(root, { recursive: true, force: true });
}
