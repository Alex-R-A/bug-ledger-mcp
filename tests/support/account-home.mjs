// Loaded into every test process through NODE_OPTIONS by tests/global-setup.ts.
// The database identity guard deliberately keys on the OS account's home
// (os.userInfo().homedir), not HOME, so tests cannot redirect it with HOME.
// Without this hook every test database would leave guard files in the
// developer's real ~/.ledger/inode-guards. The variable is read on every call
// because tests/account-home-per-test.ts gives each test its own home.
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

if (process.env.VITEST_ACCOUNT_HOME) {
  const userInfo = os.userInfo;
  os.userInfo = (...args) => {
    const info = userInfo(...args), home = process.env.VITEST_ACCOUNT_HOME;
    return home ? { ...info, homedir: home } : info;
  };
  syncBuiltinESMExports();
}
