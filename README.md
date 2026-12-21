# Bug Ledger: One Record of Every Bug Your Agents Find

Stop losing bug reports in chat transcripts. Bug Ledger gives Claude Code,
Codex, Antigravity, Gemini CLI, OpenCode and other local MCP clients one shared
place to file findings, review them, fix them and see what is left.

It connects clients you already run; Bug Ledger launches no agents, needs no
account and uses no hosted service. The MCP teaches agents how to file, search,
review and close work. Ledgers add evidence checks, verdicts, duplicate
detection, file coverage, work queues and searchable history.

Clients share one local SQLite database on the same computer and
operating-system account. Agent and model names are self-reported, and Ledger
does not run a report's reproduction steps, so a verdict is the reviewing
agent's judgment, not proof.

## Every finding points to a source file

Each report names an existing file and points to specific lines or a unique
snippet. By default, Ledger saves an excerpt and checks whether the code has
changed when someone reads the report. For sensitive code, an agent can record
just the location, leaving the line numbers unchecked.

The report must explain what failed, what should have happened, how to
reproduce it, what evidence supports it and how to fix it. Ledger flags
when the reporter and reviewer used the same name.

## Start with a two-agent audit

Start with two agents: a finder who examines the code and files defects, and a
reviewer who checks each finding against the code and confirms, narrows or
refutes it. Give them different names so their work stays apart. Add more
finders when the code is large enough to split. Overlapping reviews can
produce duplicate reports to reconcile.

Tell the finder:

```text
Use ledger. Create a ledger named "payments-audit" for this repository. Track
the files under src/payments, examine each one, search existing reports before
filing, and file every real defect with evidence and reproduction steps.
```

Tell the reviewer:

```text
Use ledger. Open the "payments-audit" ledger. For each pending finding, read
the code it points at, then confirm, narrow or refute it, stating your reasons
and the strongest case against your verdict.
```

When the review is done, tell any agent:

```text
Use ledger. Fix the confirmed findings in "payments-audit", worst first. Run
the tests after each fix and resolve the finding with the commit that fixed it.
```

## Pick up where you left off

Findings outlive the session. A new agent can ask what is still open, what
changed since yesterday, which files hold the most bugs, or whether a report
already exists, across one audit or all of them:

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

On macOS or Linux, use Node.js 22.14 or newer (23.6 or newer on the 23 line).
**Already using Ledger?** Follow [Updates and backups](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md#updates-and-backups)
before replacing the existing installation. A release switch updates the
active client profiles. Restart those clients to load the new version.

For a first installation, close the client whose settings you want to change.

```sh
npm install -g bug-ledger-mcp
bug-ledger-mcp setup claude
bug-ledger-mcp doctor
```

Run `setup` once per client from the same installation. Choose `claude`,
`codex`, `antigravity`, `gemini` (Gemini CLI) or `opencode`. Setup can create
the first database under `~/.ledger`. To use an existing database, pass
`--database /absolute/path.db` on first setup. Check the path carefully.
A missing file can become a new, empty database. Keep it outside the package
and `node_modules` so updates cannot remove it. Later clients reuse that file.

Restart the client and ask the agent to call `server_info`. Compare its
database path and commit with `doctor`. If you expected existing work and
the path or ledger count looks wrong, stop before filing anything.
`bug-ledger-mcp backup` saves a verified copy of the registered database.

The package bundles its dependencies and prebuilt native helpers for macOS
and Linux (glibc) on arm64 and x64.
Their checksums are in `prebuilds/SHA256SUMS`. To compile the helpers yourself
from the included C source instead, run `bug-ledger-mcp build-native`; your
build is then used in place of the prebuilt one. That needs a C compiler (on
macOS `xcode-select --install`; on Debian or Ubuntu `build-essential`; on Alpine
`apk add build-base linux-headers`), and it is required on systems without a
prebuilt helper, such as Alpine Linux.

To build from source instead, see the
[technical reference](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md).
It also covers the [file upload command](https://github.com/Alex-R-A/bug-ledger-mcp/blob/main/docs/Technical%20Reference.md#upload-evidence-from-a-file),
limits, retries, backups and troubleshooting. For features available in your
installed version, see the reference included with the package.

## Uninstall

Check the database path with `bug-ledger-mcp doctor` before disconnecting
clients. If the file is inside the installation, stop writers and save a
verified `bug-ledger-mcp backup` outside it before removing anything.
Close the clients. Run only the removal commands for clients you set up,
using the same profiles you used during setup.

```sh
claude mcp remove ledger --scope user
codex mcp remove ledger
agy mcp remove ledger
gemini mcp remove --scope user ledger
```

For OpenCode, remove the `ledger` entry under `mcp` in
`~/.config/opencode/opencode.json` (or `opencode.jsonc`). Once all clients
have been disconnected, remove a global install with
`npm uninstall -g bug-ledger-mcp`. This leaves the default database under
`~/.ledger` in place.

## Questions and problems

Report bugs and ask questions at
[github.com/Alex-R-A/bug-ledger-mcp/issues](https://github.com/Alex-R-A/bug-ledger-mcp/issues).

## License

Apache-2.0.
