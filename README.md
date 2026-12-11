# copilot-env

[![CI](https://github.com/Vivswan/copilot-env/actions/workflows/ci.yml/badge.svg)](https://github.com/Vivswan/copilot-env/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE.md)

Point the Codex, Claude, Antigravity, Grok, and OpenCode CLIs at GitHub Copilot: through a local [`@jeffreycao/copilot-api`](https://www.npmjs.com/package/@jeffreycao/copilot-api) proxy that copilot-env manages, or straight to Copilot Direct.

TypeScript port of the original Python `copilot-api` helper. Runs on Linux, macOS, and Windows.

## What it does

- **Codex + Claude + Antigravity + Grok + OpenCode wiring**: every CLI points at the proxy or at Copilot Direct, with `~/.codex` / `~/.claude` / `~/.grok` / `~/.config/opencode` and agy's environment written for you.
- **Lifecycle**: `start` / `stop` the proxy yourself, or let `daemon.auto-start` run it on demand and stop it when idle.
- **Zero setup**: one self-contained binary, no runtime or package manager first. The proxy is fetched on first use, never installed globally.
- **One credential per setup**: `agent profile auth` holds the GitHub Copilot token (device flow, `gh` CLI, or a stored PAT), plus one slot per profile.
- **Named profiles**: `agent profile` bundles one credential and one mode into every agent, so several sessions run at once.
- **Typed preferences**: `agent config` gets and sets every knob under one precedence rule everywhere.
- **Web search on Direct**: Claude Code's builtin WebSearch is replaced by copilot-env's MCP `web_search` tool.
- **Cost reporting**: estimated spend from the proxy usage DBs plus the Codex, Claude, Antigravity, and Grok session logs and OpenCode's sessions database.
- **Controlled floating**: the proxy floats to the newest cooldown-aged release; every other dependency is pinned via `bun.lock`.

## Requirements

- A GitHub account with Copilot access. `agent profile auth` stores the credential: device flow, your `gh` login, or a token.
- Linux, macOS, or Windows. Nothing else first: the install is one self-contained binary, and on Windows the installer needs only Windows PowerShell 5.1 or pwsh 7.
- The Claude and Codex CLIs, or let `agent shell clis` install them (and the Copilot, Antigravity, Grok, and OpenCode CLIs) through their vendors' own installers (no Node.js or npm; OpenCode on Windows through copilot-env's PowerShell port of the vendor's install steps).

## Quick start

```bash
# macOS / Linux
curl -fsSL https://github.com/Vivswan/copilot-env/releases/latest/download/install.sh | bash
```

```powershell
# Windows (runs from any shell -- cmd, PowerShell, or the Run dialog)
powershell -c "irm https://github.com/Vivswan/copilot-env/releases/latest/download/install.ps1 | iex"
```

Then, in a new shell:

```bash
agent shell clis     # install the Claude, Codex, Copilot, Antigravity, Grok, and OpenCode CLIs (the add probes Direct through the wired ones, or at the endpoint without them)
agent profile add    # wire Codex, Claude, Antigravity, Grok, and OpenCode to GitHub Copilot
agent start          # run the local proxy (only if the add picked it)
```

Install from a release, not `main`. Why, the flags, a pinned version, and what the installer writes are on the [install page](docs/install/install.md).

## Documentation

The [docs index](docs/README.md) shows every page as a tree and lists them by task. Start with [Install](docs/install/install.md).

## Development

```bash
git clone https://github.com/Vivswan/copilot-env.git
cd copilot-env
bash scripts/setup-env.sh
bun run test:unit
```

[Development](docs/internals/development.md) covers the tasks and the env init; [CONTRIBUTING.md](CONTRIBUTING.md) covers how to submit a change; [AGENTS.md](AGENTS.md) holds the rules.

## License

[MIT](./LICENSE.md)
