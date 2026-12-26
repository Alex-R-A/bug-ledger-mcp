# Bug Ledger

**One agent finds a bug. Another checks the evidence. A third can pick up
the fix tomorrow.** Bug Ledger keeps the report, source lines, review and
fix commit together, even after the chat ends.

[Install](#install) | [Try a two-agent audit](#start-with-a-two-agent-audit) | [Updates and backups](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md#updates-and-backups) | [Release notes](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Release%20Notes.md) | [npm package](https://www.npmjs.com/package/bug-ledger-mcp)

Claude Code, Codex, Antigravity, OpenCode and other local MCP
clients share one SQLite database under the same operating-system account
on one computer. You run the agents. Ledger needs no separate account or
hosted service. Its built-in guidance helps agents search past decisions,
spot duplicates, divide work and track which files they have checked.

## Every finding points to a source file

Each report names an existing file and points to specific lines or a unique
snippet. By default, Ledger saves an excerpt and checks whether the code has
changed when someone reads the report. For sensitive code, an agent can record
just the location, leaving the line numbers unchecked.

The report must explain what failed, what should have happened, how to
reproduce it, what evidence supports it and how to fix it. Ledger flags
when the reporter and reviewer used the same name. Agent and model names
are self-reported. Ledger records the reviewer's verdict without running
the reproduction steps itself.

## Start with a two-agent audit

Give the finder and reviewer different names. Replace `src/payments` with
a directory in your repository. For a larger audit, give each finder a
different directory to reduce duplicate reports.

**Finder**

```text
Use ledger. Create a ledger named "payments-audit" for this repository. Track
the files under src/payments, examine each one, search existing reports before
filing, and file every real defect with evidence and reproduction steps.
```

**Reviewer**

```text
Use ledger. Open the "payments-audit" ledger. For each pending finding, read
the code it points at, then confirm, narrow or refute it, stating your reasons
and the strongest case against your verdict.
```

**Any agent after review**

```text
Use ledger. Fix the confirmed findings in "payments-audit", worst first. Run
the tests after each fix and resolve the finding with the commit that fixed it.
```

## Pick up where you left off

Findings outlive the session. A new agent can ask what is still open, what
changed since yesterday, which files hold the most bugs, or whether a report
already exists, across one audit or all of them.

```text
Use ledger. What is still open in "payments-audit", and what changed since
yesterday?
```

Before assigning a change, ask your agent to search earlier decisions in
the relevant audits with `search_prior_work`. For example, ask what was
decided about retrying a payment after a lost receipt. The agent can find
a closed bug, a later correction or a completed task that deferred the
idea. Ask it to read the cited evidence before recommending a change.

## Install

**Already using Ledger?** Follow [Updates and backups](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md#updates-and-backups)
before replacing an installation. After switching releases, use the new
release's command to add clients. Your global command may still run the old copy.

For a first install, use macOS or Linux and Node.js 22.14 or newer
(23.6 or newer on Node 23). Close the client you want to connect. Replace
`claude` below with `codex`, `antigravity` or `opencode` as needed.
Codex needs its CLI on your PATH. For any other client, see
[Other MCP clients](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md#other-mcp-clients).

The npm package includes dependencies and native helpers for macOS and
glibc Linux on arm64 and x64. On Alpine, run `bug-ledger-mcp build-native`
between install and setup. It needs a C compiler, system headers and matching
Node.js headers.

**Have an existing database?** Verify the file exists and add
`--database /absolute/path.db` to the first setup command. A missing file
can become an empty database. Keep it outside the installation and `node_modules`.

```sh
npm install -g bug-ledger-mcp
bug-ledger-mcp setup claude
bug-ledger-mcp doctor
```

Setup defaults to a database under `~/.ledger`. Run `setup` once per client
from the same installation with the same profile settings to share that file.

Restart the client and ask the agent to call `server_info`. Compare its
database path and commit with `doctor`. If you expected existing work and
the path or ledger count looks wrong, stop before filing anything.
`bug-ledger-mcp backup` saves a verified copy of the registered database and keeps only the newest such copy.

The [technical reference](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md)
covers source builds, [file uploads](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md#upload-evidence-from-a-file)
and troubleshooting. GitHub can be ahead of npm. For the global version's
guide, open `docs/Technical Reference.md` inside `$(npm root -g)/bug-ledger-mcp`.

## Uninstall

Run `doctor` from the registered release and save the database path before
disconnecting clients. To reconnect a custom database later, verify the
file still exists and pass its path with `--database` on the first setup.

If the database is inside the installation, stop writers and use `backup`
to save a verified copy outside it before removing anything.
Close the clients. Run only the removal commands for clients you set up,
using the same profiles you used during setup.

```sh
claude mcp remove ledger --scope user
codex mcp remove ledger
agy mcp remove ledger   # Antigravity (agy is its command-line tool)
```

For OpenCode, remove the `ledger` entry under `mcp` in the settings file
used during setup, usually `~/.config/opencode/opencode.json` or
`opencode.jsonc`. Once all clients
have been disconnected, remove a global install with
`npm uninstall -g bug-ledger-mcp`. This leaves the default database under
`~/.ledger` in place.

## Questions and problems

Report bugs and ask questions at
[github.com/Alex-R-A/bug-ledger-mcp/issues](https://github.com/Alex-R-A/bug-ledger-mcp/issues).

## License

Apache-2.0.
