import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Many tests start servers or Git. The default 5 s fails them on a busy machine.
    testTimeout: 30_000,
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/account-home-per-test.ts"],
  },
});
