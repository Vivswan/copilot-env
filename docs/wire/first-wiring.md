---
title: First wiring
group: Wire
order: 1
---

# The first `agent profile add`

`agent profile add` sets up Codex, Claude, and Antigravity and prints the next steps.

- **No credential stored:** it runs the `agent profile auth` picker first ([providers](credential.md#providers)), `--proxy` included.
- **Headless:** store a token beforehand with `agent profile auth --provider gh-env` or `agent profile auth --set <token>`.
- **No mode flag:** `add` probes whether that credential can use Direct. It falls back to the proxy when it cannot, or when the agents' probes disagree.
- **Where the probe runs:** through the installed agent CLIs when they exist, and against the Copilot endpoint when they do not. Its models are the [`probe.*` keys](../reference/configuration.md#probe).
- **`--direct` and `--proxy`** skip the probe and force one mode for every agent.

|                      | Direct                                                                                         | Proxy                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The CLIs talk to     | GitHub Copilot's own endpoints, with your GitHub credential                                    | a local [`@jeffreycao/copilot-api`](https://www.npmjs.com/package/@jeffreycao/copilot-api) daemon           |
| What runs locally    | no daemon                                                                                      | the daemon, fetched on first use: `agent start` / `agent stop`, or the [managed lifecycle](../use/proxy.md) |
| Claude Code's search | the MCP tool replaces WebSearch ([web search](../agents/claude.md#web-search-for-claude-code)) | the builtin WebSearch                                                                                       |

- **Re-render some agents:** `agent profile sync --codex`, `--claude`, `--antigravity`, any number, re-renders those agents' files from the recorded mode, with no probe ([commands](../use/commands.md)).
- **Wire one agent at a time:** `agent init --codex` wires Codex alone and records the profile's mode; `agent init --claude --antigravity` later renders the rest under it. A mode change still takes every agent: `agent init --direct`.
- **What a wiring pass writes:** every file, what creates it and what removes it, is on the [files page](../reference/files.md). Every command prints the files it touched.
