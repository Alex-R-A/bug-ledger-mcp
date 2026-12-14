# Bug Ledger: One Record of Every Bug Your Agents Find

Stop losing bug reports in chat transcripts. Bug Ledger gives Claude Code,
Codex, Gemini Antigravity, opencode and other local MCP clients one shared
place to file findings, review them, fix them and see what is left.

It connects clients you already run; Bug Ledger launches no agents, needs no
account and uses no hosted service. The MCP teaches agents how to file, search,
review and close work. Ledgers add evidence checks, verdicts, duplicate
detection, file coverage, work queues and searchable history.

Clients share one local SQLite database on the same computer and
operating-system account. Agent and model names are self-reported, and Ledger
does not run a report's reproduction steps, so a verdict is the reviewing
agent's judgment, not proof.

## Every finding points at real code

A report must name an existing file and line range, or quote a snippet Ledger
can find. Ledger captures and fingerprints that code, so a later reader can see
whether it changed. The report must also give the failure, the expected
behavior, steps to reproduce, evidence and a proposed fix. Ledger shows when a
report was approved by the agent that filed it, so "confirmed" never quietly
means "the author agreed with itself".

## Start with a two-agent audit

Start with two agents: a finder who examines the code and files defects, and a
reviewer who checks each finding against the code and confirms, narrows or
refutes it. Give them different names so their work stays apart. Add more
finders only when the code is large enough to split; every added agent also
adds duplicate reports to reconcile.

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

You need Node.js 22.14 or newer on macOS or Linux.

```sh
npm install -g bug-ledger-mcp
bug-ledger-mcp setup claude
```

The install runs no scripts and fetches nothing beyond the package itself: its
dependencies are bundled inside it, at the versions the test suite ran on, and
so are prebuilt native helpers for macOS and Linux (glibc) on arm64 and x64.
Their checksums are in `prebuilds/SHA256SUMS`. To compile the helpers yourself
from the included C source instead, run `bug-ledger-mcp build-native`; your
build is then used in place of the prebuilt one. That needs a C compiler (on
macOS `xcode-select --install`; on Debian or Ubuntu `build-essential`; on Alpine
`apk add build-base linux-headers`), and it is required on systems without a
prebuilt helper, such as Alpine Linux.

Run `setup` once for each client you use: `claude`, `codex`, `antigravity`
(Gemini Antigravity) or `opencode`. Then restart the client. Every client shares the
database file in `~/.ledger`; pass `--database /absolute/path.db` to
choose another file, and use that same file for every client.

Run `bug-ledger-mcp doctor` to see the saved server and database paths.
`bug-ledger-mcp backup` makes a verified copy including recent writes.
For an update, keep the previous installation and follow
[Updates and backups](<docs/Technical Reference.md#updates-and-backups>)
before replacing any files.

To build from source instead, see the
[technical reference](<docs/Technical Reference.md>). It also covers limits,
retries, backups and troubleshooting.

## Uninstall

Remove the registration from each client you set up, then the package:

```sh
claude mcp remove ledger --scope user
codex mcp remove ledger
agy mcp remove ledger
npm uninstall -g bug-ledger-mcp
```

opencode has no remove command: delete the `ledger` entry under `mcp` in
`~/.config/opencode/opencode.json` (or `opencode.jsonc`). Your bug records stay
in the database file in `~/.ledger`; delete it only if you no longer want them.

## Questions and problems

Report bugs and ask questions at
[github.com/Alex-R-A/bug-ledger-mcp/issues](https://github.com/Alex-R-A/bug-ledger-mcp/issues).

## License

Apache-2.0.
