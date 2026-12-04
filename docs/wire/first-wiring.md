---
title: First wiring
group: Wire
order: 1
---

# The first `agent profile add`

`agent profile add` sets up both Codex and Claude and prints the next steps. When no credential is stored it runs the `agent profile auth` picker first ([providers](credential.md#providers)), `--proxy` included. Headless runs store a token beforehand with `agent profile auth --provider gh-env` or `agent profile auth --set <token>`.

With no mode flag, `add` probes whether that credential can use Direct and falls back to the proxy when it cannot, or when the two agents' probes disagree. The probe runs through the installed agent CLIs when they exist, and against the Copilot endpoint when they do not. `--direct` and `--proxy` skip the probe and force one mode for both agents.

| Mode   | What the CLIs talk to                                                                                                                   | What runs locally                                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Direct | GitHub Copilot's own endpoints, with your GitHub credential                                                                             | no daemon; Claude Code's WebSearch is replaced by the MCP tool ([web search](../agents/claude.md#web-search-for-claude-code)) |
| Proxy  | a local [`@jeffreycao/copilot-api`](https://www.npmjs.com/package/@jeffreycao/copilot-api) daemon that copilot-env fetches on first use | `agent start` / `agent stop`, or the [managed lifecycle](../use/proxy.md#managed-proxy-lifecycle-auto-start)                  |

- **Re-render one agent:** `agent profile sync --codex` or `--claude` re-renders one agent's files from the recorded mode, with no probe ([commands](../use/commands.md)).
- **What a wiring pass writes:** every file, what creates it and what removes it, is on the [files page](../reference/files.md). Every command prints the files it touched.
- **The probe's models:** the [`probe.*` keys](../reference/configuration.md#probe).
