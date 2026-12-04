---
title: Files copilot-env writes
group: Reference
order: 2
---

# Files copilot-env writes

Every file copilot-env leaves outside its own homes (`~/.copilot-env`, `~/.local/share/copilot-env`), in both directions: what creates or rewrites it, and what removes it. Every command prints the files it touched.

Where the homes sit:

- **`~/.codex`** stands for `$CODEX_HOME` when set, and for the active per-host home while `codex.host` is on, except the farm itself, which always sits under the real `~/.codex/hosts`.
- **`~/.claude` and `~/.claude.json`** follow `$CLAUDE_CONFIG_DIR` when set.
- **`Claude-3p` and `Claude`** sit in `~/Library/Application Support/` on macOS, in `%LOCALAPPDATA%` and `%APPDATA%` on Windows, and in `$XDG_CONFIG_HOME` (default `~/.config`) on Linux.

## Codex

| File                                                | Created or rewritten by                                                                            | Removed by                                                                                                                           | Holds                                                                                                                                                        |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `~/.codex/config.toml`                              | the writers listed below                                                                           | `agent profile <name> del` strips that profile's provider; `agent uninstall` strips the copilot-env wiring in every known Codex home | the `copilot-env` model provider for the default and each profile, and the `model_catalog_json` reference                                                    |
| `~/.codex/<name>.config.toml`                       | the named-profile writers listed below; the 4.0.9 migration                                        | `agent profile <name> del` and `agent uninstall` drop the selector, and the file when nothing else remains in it                     | the named profile's Codex selector: the top-level `model_provider` that `codex --profile <name>` layers over `config.toml` ([profiles](../wire/profiles.md)) |
| `~/.codex/config.toml.copilot-env-mobile.bak`       | `agent codex-mobile`                                                                               | the same command, on a clean finish                                                                                                  | a backup of the Codex config for the pairing                                                                                                                 |
| `~/.codex/.env`, in every known Codex home          | the 4.0.0 migration, through `agent update`                                                        | never                                                                                                                                | rewritten without the `COPILOT_ENV_GH_TOKEN` line an older release baked in                                                                                  |
| `~/.codex/hosts/<hostname>/`                        | every default Codex wiring pass while [`codex.host`](../agents/codex.md#per-host-codex_home) is on | the next default Codex wiring pass after `codex.host` is set to `false`; `agent uninstall`                                           | the per-host `CODEX_HOME` farm (Linux/macOS), listed below                                                                                                   |
| the shared `~/.codex` root while `codex.host` is on | the same farm build                                                                                | never                                                                                                                                | the state every host shares, listed below                                                                                                                    |

The `~/.codex/config.toml` writers, in full:

- **The Codex wiring passes:** `agent profile [<name>] add` / `sync`, `agent sync`, `agent profile launch` (`cl` / `cx`) when the default is proxy or unwired, `cx --profile`, `agent settings --import`, `agent profile [<name>] settings --import`.
- **A default-profile launch** (`cl` / `cx` on a proxy default, or a direct `cx`, never `cx --profile <name>`) keeps the catalog line in step with [`codex.model-catalog`](../agents/codex.md#codex-model-catalog).
- **`agent codex-mobile`** strips the provider and restores it.
- **The 4.0.0 migration** rewrites old wiring.
- **The 4.0.9 migration** moves the `[profiles.<name>]` tables copilot-env wrote out of the file. Foreign ones are reported, never moved.

The `~/.codex/<name>.config.toml` writers:

- **The named-profile wiring passes:** `agent profile <name> add` / `sync`, `agent sync`, `cx --profile`, `agent settings --import`, `agent profile <name> settings --import`.
- **The 4.0.9 migration,** through `agent update`, moves each `[profiles.<name>]` table copilot-env wrote into it, your own keys in the file winning except `model_provider`, which becomes the selector either way.

The per-host farm:

- **`~/.codex/hosts/<hostname>/` holds** `.tmp/`, `log/`, `tmp/`, `config.toml`, `.personality_migration` and `history.jsonl` (seeded from the shared root, or empty), and symlinks into the shared root.
- **The shared root gets** existing host state dirs (`sessions/`, `skills/`, `memories/`, the other Codex state dirs) merged in, and empty `.codex-global-state.json`, `AGENTS.md`, `session_index.jsonl`, `version.json` seeded when missing.

## Claude Code

| File                                                                                            | Created or rewritten by                                                      | Removed by                                                                                                             | Holds                                                                                                                                        |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.claude/settings.json`                                                                       | the default Claude writers listed below                                      | `agent uninstall` strips the wiring; it and `agent profile mcp --remove` remove the file when nothing else is in it    | Claude Code's base URL, the credential helper or the [static key](../wire/credential.md#static-key), and the WebSearch deny on direct wiring |
| `~/.claude/settings-<name>.json`                                                                | the named-profile Claude writers listed below                                | `agent profile <name> del`, `agent uninstall`                                                                          | the named profile's Claude wiring                                                                                                            |
| `~/.claude/copilot-token[-<name>].sh` and `copilot-proxy-token[-<name>].sh` (`.cmd` on Windows) | nothing since 3.5.6                                                          | the 4.0.0 migration, through `agent update`, after inlining the helper into the settings file                          | the helper files 3.5.6 wrote                                                                                                                 |
| `~/.claude.json`                                                                                | direct Claude wiring while `claude.wire-mcp` is on (the passes listed below) | proxy wiring, direct wiring with `claude.wire-mcp` off, `agent profile mcp --remove`, `agent uninstall` (listed below) | the `copilot-env` MCP server registration ([web search](../agents/claude.md#web-search-for-claude-code))                                     |

The `~/.claude/settings.json` writers:

- **The default Claude wiring passes:** `agent profile add` / `sync`, `agent profile launch` (`cl`) when the default is proxy or unwired, `agent settings --import`, `agent profile settings --import`.
- **`agent profile mcp --remove`** drops the deny.
- **The 4.0.0 migration** inlines the helper.

The `~/.claude/settings-<name>.json` writers: `agent profile <name> add` / `sync`, `agent sync`, `cl --profile` / `cx --profile`, `agent settings --import`, `agent profile <name> settings --import`, the 4.0.0 migration.

The `~/.claude.json` registration:

- **Added by** direct Claude wiring while `claude.wire-mcp` is on: `agent profile add`, `agent profile sync`, `agent settings --import`, `agent profile settings --import`.
- **Removed by** proxy wiring (`agent profile add`, `agent profile sync`, `cl` rewiring a proxy default, `agent settings --import`, `agent profile settings --import`), direct wiring with `claude.wire-mcp` off, `agent profile mcp --remove`, and `agent uninstall`.

## Claude Desktop

| File                                                                                                                                                                      | Created or rewritten by                                                                                                                                              | Removed by                                                                         | Holds                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `Claude-3p/configLibrary/<uuid>.json` per entry and `_meta.json`; `Claude-3p/claude_desktop_config.json`; `developer_settings.json` under both `Claude/` and `Claude-3p/` | every Claude wiring pass (listed below) while [`claude.desktop`](../agents/claude.md#claude-desktop) is on and the app is installed; the 5.0.2 migration runs a pass | owned entries, by the triggers listed below; the three app files are never removed | the gateway entries and the two settings that make the app boot into them |

The Claude Desktop writers: `agent profile [<name>] add` / `sync`, `agent sync`, `cl` when the default is proxy or unwired, `cl --profile` / `cx --profile`, `agent settings --import`, `agent profile [<name>] settings --import`.

What removes a Claude Desktop entry, in full:

- **A default wiring pass** (`agent profile add` / `sync`, `agent sync`, `agent settings --import`) **and the 5.0.2 migration** remove owned entries that are orphaned or unlisted and rewrite `_meta.json`.
- **With `claude.desktop` off,** wiring a named profile (`agent profile <name> add` / `sync`, `cl --profile` / `cx --profile`) removes that profile's entry, and a default wiring pass removes every profile entry.
- **`agent profile <name> del`** removes its entry whatever the key says.
- **`agent uninstall`** removes every owned entry.

## Shell profiles

| File                                                                                                                                                                       | Created or rewritten by                                               | Removed by                                | Holds                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------- |
| `~/.bashrc` / `~/.zshrc`                                                                                                                                                   | the installer, `agent shell`; the 4.0.0 migration re-fences the block | `agent shell --remove`, `agent uninstall` | the [shell integration](../use/launchers.md#shell-integration) block |
| Windows: `<Documents>/WindowsPowerShell/Microsoft.PowerShell_profile.ps1` and `<Documents>/PowerShell/Microsoft.PowerShell_profile.ps1` (`profile.ps1` with `--all-hosts`) | the same                                                              | the same                                  | the same block                                                       |

## Exports

| File                                                                                                       | Created or rewritten by                                               | Removed by | Holds                                       |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------- | ------------------------------------------- |
| the path you pass to `agent settings --export [file]` or `agent profile [<name>] settings --export [file]` | `agent settings --export`, `agent profile [<name>] settings --export` | never      | the settings bundle (stdout without a path) |

## The agent CLIs

What `agent shell --clis` writes through each vendor's installer, per OS, is on the [installing the CLIs page](../install/clis.md#what-each-installer-writes). Nothing removes them: `agent uninstall` leaves the CLIs alone.
