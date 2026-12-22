---
title: Codex
group: Agents
order: 1
---

# Codex

What Codex gets beyond the wiring: a model catalog with Copilot's real limits, a per-host `CODEX_HOME`, and telemetry off. The keys are the [`codex.*` group](../reference/configuration.md#codex); the files are on the [files page](../reference/files.md#codex).

## Codex model catalog

- **When `codex.model-catalog` applies:** the next `agent profile add` / `sync` wiring, or the next default-profile launch (`cl` / `cx` on a proxy default, or a direct `cx`). `cx --profile <name>` never refreshes it.
- **Credential printing** (`agent profile auth --get`, `agent profile proxy-token`) never refreshes the catalog or rewrites an agent file.
- **Turning it off** also removes the generated `codex-model-catalog.json` and the managed `model_catalog_json` reference from the Codex config.

What the generated catalog holds:

- **Every model the installed `codex` bundles,** with every field it ships, plus GitHub Copilot's real context window and prompt cap where Copilot serves the model.
- **The OpenAI-family models Copilot serves on `/responses` that this Codex does not bundle,** for example `gpt-5.3-codex`, `gpt-5.6-sol-fast`, or `gpt-6-astra` on an older Codex. They are added as clones of their closest bundled relative, with Copilot's name, limits, and reasoning levels, so they appear in Codex's model picker.

How Codex reads it, and the guard:

- **Codex parses that file strictly** and treats it as a replacement for its bundled catalog. A build that requires a field the file lacks fails at startup with `failed to parse model_catalog_json path ...`.
- **copilot-env guards the installed `codex`:** before writing or referencing a catalog it asks that binary to parse it, and a catalog it rejects is left out of the config.
- **Other Codex consumers sharing `~/.codex`** (an IDE extension's own codex-core, a desktop app) cannot be probed. If one reports that error, run `agent profile sync` to regenerate from the installed CLI, or `agent config set codex.model-catalog false` to remove the catalog.

## Per-host CODEX_HOME

`codex.host` (Linux/macOS) is the per-host `CODEX_HOME` symlink farm switch. Setting it is refused on Windows.

```bash
agent config set codex.host true    # false removes the farm again
```

- **What builds the farm, what it holds, and what removes it** are on the [files page](../reference/files.md#codex).
- **`agent profile env` exports `CODEX_HOME`** whenever `codex.host` is on (the farm path, built or not) or `codex.home` is set (the path itself); the next wiring pass creates what is missing.
- **`agent profile check --codex` / `agent health`** report any drift between the key and the disk.

## Web search

Codex's own web search (`web_search = "live"`) rides the Responses API it speaks natively. The copilot-env web-search MCP server, the one every managed agent gets ([Claude](claude.md#web-search-for-claude-code)), is registered beside it:

- **A Direct default registers `[mcp_servers.copilot-env]` in `config.toml`** while `codex.wire-mcp` is on; a proxy default, or the key off, removes it at the next pass. Your other `[mcp_servers.*]` tables stay.
- **No PATH is added for the server:** Codex starts a server with its own PATH, so a `gh-cli` credential needs `gh` on the PATH Codex runs with.

## Telemetry

Every Codex wiring pass turns Codex's usage analytics and its `/feedback` upload off: a default pass in `config.toml`, a named pass in that profile's `<name>.config.toml`, on a config that already exists as on a fresh one. `agent uninstall` and `agent profile <name> del` take the switches back with the wiring. The [files page](../reference/files.md#codex) names the keys.

- **Not touched:** Codex's OpenTelemetry export, off unless you configure a collector yourself, and its update check on startup.
