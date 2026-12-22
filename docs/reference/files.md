---
title: Files copilot-env writes
group: Reference
order: 2
---

# Files copilot-env writes

Every file copilot-env leaves outside its own homes (`~/.copilot-env`, `~/.local/share/copilot-env`), in both directions: what creates or rewrites it, and what removes it. Every command prints the files it touched.

```text
~/.config/opencode          = $OPENCODE_CONFIG_DIR when set, else $XDG_CONFIG_HOME/opencode
~/.grok                     = $GROK_HOME when set
~/.codex                    = $CODEX_HOME when set
                            = the active per-host home while codex.host is on
                              (the farm itself always sits under the real ~/.codex/hosts)
~/.claude, ~/.claude.json   under $CLAUDE_CONFIG_DIR when set
Claude-3p/, Claude/
|-- macOS      ~/Library/Application Support/
|-- Windows    %LOCALAPPDATA% and %APPDATA%
`-- Linux      $XDG_CONFIG_HOME (default ~/.config)
```

## Codex

| File                                          | Written by                             | Removed by       |
| --------------------------------------------- | -------------------------------------- | ---------------- |
| `~/.codex/config.toml`                        | the Codex wiring passes, below         | below            |
| `~/.codex/<name>.config.toml`                 | the named-profile wiring passes, below | below            |
| `~/.codex/config.toml.copilot-env-mobile.bak` | `agent codex mobile`                   | the same command |
| `~/.codex/.env`                               | the 4.0.0 migration                    | never            |
| `~/.codex/hosts/<hostname>/`                  | every default pass under `codex.host`  | below            |
| the shared `~/.codex` root                    | the same farm build                    | never            |

What each holds:

- **`config.toml`:** the `copilot-env` model provider for the default and each profile, the `model_catalog_json` reference, and the `[mcp_servers.copilot-env]` web-search server on a Direct default while `codex.wire-mcp` is on ([web search](../agents/codex.md#web-search)).
- **`config.toml` holds Codex's telemetry switches too:** `[analytics] enabled` and `[feedback] enabled`, both `false` ([telemetry](../agents/codex.md#telemetry)).
- **`<name>.config.toml`:** the named profile's Codex selector, the top-level `model_provider` that `codex --profile <name>` layers over `config.toml` ([profiles](../use/profiles.md#named-profiles)), and the two telemetry switches, since the file layers over `config.toml` key by key.
- **`config.toml.copilot-env-mobile.bak`:** a backup of the Codex config for the pairing. `agent codex mobile` removes it on a clean finish.
- **`.env`:** rewritten without the `COPILOT_ENV_GH_TOKEN` line an older release baked in. The 4.0.0 migration does it through `agent update`, in every known Codex home.
- **`hosts/<hostname>/`:** the per-host `CODEX_HOME` farm (Linux/macOS): `.tmp/`, `log/`, `tmp/`, `config.toml`, `.personality_migration` and `history.jsonl` (seeded from the shared root, or empty), symlinks into the shared root ([per-host CODEX_HOME](../agents/codex.md#per-host-codex_home)). Removed by the next default pass after `codex.host` is `false`, and by `agent uninstall`.
- **The shared root** gets the host state dirs merged in (`sessions/`, `skills/`, `memories/`, the other Codex state dirs), and empty `.codex-global-state.json`, `AGENTS.md`, `session_index.jsonl`, `version.json` seeded when missing.

The `config.toml` writers:

- **The Codex wiring passes:** `agent profile [<name>] add` / `sync`, `agent sync`, `agent profile launch` (`cl` / `cx`) when the default is proxy or unwired, `cx --profile`, `agent settings import`, `agent profile [<name>] settings import`.
- **A default-profile launch** (`cl` / `cx` on a proxy default, or a direct `cx`, never `cx --profile <name>`) keeps the catalog line in step with [`codex.model-catalog`](../agents/codex.md#codex-model-catalog).
- **`agent codex mobile`** strips the provider and restores it.
- **The 4.0.0 migration** rewrites old wiring.
- **The 4.0.9 migration** moves the `[profiles.<name>]` tables copilot-env wrote out of the file. Foreign ones are reported, never moved.

The `config.toml` removers:

- **`agent profile <name> del`** strips that profile's provider.
- **`agent uninstall`** strips the copilot-env wiring in every known Codex home, the MCP server table and the telemetry switches included; `agent mcp --remove` and a proxy or opted-out default pass take the table alone.

The `<name>.config.toml` writers and removers:

- **Written by** `agent profile <name> add` / `sync`, `agent sync`, `cx --profile`, `agent settings import`, `agent profile <name> settings import`.
- **The 4.0.9 migration,** through `agent update`, moves each `[profiles.<name>]` table copilot-env wrote into it. Your own keys in the file win, except `model_provider`, which becomes the selector either way.
- **Removed:** `agent profile <name> del` and `agent uninstall` drop the selector and the telemetry switches, and the file when nothing else remains in it.

## Claude Code

| File                                 | Written by                              | Removed by |
| ------------------------------------ | --------------------------------------- | ---------- |
| `~/.claude/settings.json`            | the default Claude writers, below       | below      |
| `~/.claude/settings-<name>.json`     | the named-profile Claude writers, below | below      |
| the `~/.claude` token helper scripts | nothing since 3.5.6                     | below      |
| `~/.claude.json`                     | direct Claude wiring, below             | below      |

What each holds:

- **`settings.json`:** Claude Code's base URL, the credential helper or the [static key](configuration.md#profile), the telemetry switches, and the WebSearch deny on direct wiring.
- **The telemetry switches** ([telemetry](../agents/claude.md#telemetry)): `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_FEEDBACK_COMMAND`, and `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY` in `env`, each `"1"`, and `skipWebFetchPreflight` at the top level, `true`.
- **`settings-<name>.json`:** the named profile's Claude wiring, the telemetry switches included. `agent profile <name> del` and `agent uninstall` remove it.
- **The token helper scripts:** `~/.claude/copilot-token[-<name>].sh` and `copilot-proxy-token[-<name>].sh` (`.cmd` on Windows), what 3.5.6 wrote. The 4.0.0 migration, through `agent update`, removes them after inlining the helper into the settings file.
- **`~/.claude.json`:** the `copilot-env` MCP server registration ([web search](../agents/claude.md#web-search-for-claude-code)).

The `settings.json` writers and removers:

- **The default Claude wiring passes:** `agent profile add` / `sync`, `agent profile launch` (`cl`) when the default is proxy or unwired, `agent settings import`, `agent profile settings import`.
- **`agent mcp --remove`** drops the deny; **the 4.0.0 migration** inlines the helper.
- **The 5.0.12 migration** removes the `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` key an older release set, from this file and from `settings-<name>.json`. Unset, Claude Code's MCP tool search is on by default.
- **Removed:** `agent uninstall` strips the wiring; it and `agent mcp --remove` remove the file when nothing else is in it.

The `settings-<name>.json` writers: `agent profile <name> add` / `sync`, `agent sync`, `cl --profile` / `cx --profile`, `agent settings import`, `agent profile <name> settings import`, the 4.0.0 and 5.0.12 migrations.

The `~/.claude.json` registration:

- **Added by** direct Claude wiring while `claude.wire-mcp` is on: `agent profile add`, `agent profile sync`, `agent settings import`, `agent profile settings import`.
- **Removed by** proxy wiring (`agent profile add`, `agent profile sync`, `cl` rewiring a proxy default, `agent settings import`, `agent profile settings import`).
- **Removed too by** direct wiring with `claude.wire-mcp` off, `agent mcp --remove`, and `agent uninstall`.

## Claude Desktop

```text
Claude-3p/
|-- configLibrary/
|   |-- <uuid>.json                one per gateway entry
|   `-- _meta.json                 the entries' index
|-- claude_desktop_config.json     } the two settings that make
`-- developer_settings.json        } the app boot into the entries
Claude/
`-- developer_settings.json        }
```

- **Written by** every Claude wiring pass while [`claude.desktop`](../agents/claude.md#claude-desktop) is on and the app is installed: `agent profile [<name>] add` / `sync`, `agent sync`, `cl` when the default is proxy or unwired, `cl --profile` / `cx --profile`, `agent settings import`, `agent profile [<name>] settings import`. The 5.0.2 migration runs a pass.
- **Removed:** owned entries, by the triggers below. The three app files are never removed.

What removes an entry:

- **A default wiring pass** (`agent profile add` / `sync`, `agent sync`, `agent settings import`) **and the 5.0.2 migration** remove owned entries that are orphaned or unlisted and rewrite `_meta.json`.
- **With `claude.desktop` off,** wiring a named profile (`agent profile <name> add` / `sync`, `cl --profile` / `cx --profile`) removes that profile's entry, and a default wiring pass removes every profile entry.
- **`agent profile <name> del`** removes its entry whatever the key says.
- **`agent uninstall`** removes every owned entry.

## Antigravity

| File                                             | Written by                   | Removed by        |
| ------------------------------------------------ | ---------------------------- | ----------------- |
| `~/.gemini/antigravity-cli/settings.json`        | a wiring pass, below         | `agent uninstall` |
| `~/.gemini/config/mcp_config.json`               | a Direct default pass, below | below             |
| `<copilot-env home>/antigravity/<name>.env.json` | every wiring pass            | below             |

What each holds:

- **`settings.json`:** the keys copilot-env manages in agy's settings, each claimed when set; none today (agy 1.5.25 takes the whole wiring from its environment), so no pass creates, reads, or touches the file. A key the table drops goes at the next pass, the file with it when emptied.
- **`mcp_config.json`:** agy's own MCP server list (what `agy mcp add` writes; the Antigravity IDE reads it too), with the `copilot-env` web-search server in it ([how agy is wired](../agents/antigravity.md#how-agy-is-wired)). Your other servers stay.
- **`<name>.env.json`:** the rendering `agent profile env` exports and `ag` composes ([Antigravity](../agents/antigravity.md#how-agy-is-wired)): the gateway URL, the credential value, the wire, the headers, the picker.

When each is written and removed:

- **`settings.json`:** written by an Antigravity wiring pass, only while copilot-env manages a key there. `agent uninstall` removes the keys it set, and the file when emptied.
- **`mcp_config.json`:** the `copilot-env` entry is written by a Direct default pass while `antigravity.wire-mcp` is on, and removed by a proxy or opted-out default pass, `agent mcp --remove`, and `agent uninstall`, the file with it when nothing else is in it.
- **A symlinked `mcp_config.json`** keeps its link: the last entry's take-back empties the file behind it instead of deleting the link.
- **`<name>.env.json`:** written by every Antigravity wiring pass, one rendering per profile. `agent profile <name> del` and `agent uninstall` remove it.

The writers: `agent profile [<name>] add` / `sync`, `agent sync`, `ag` / `ag --profile` (the proxy or unwired default, and every named profile), `agent settings import`, `agent profile [<name>] settings import`. The explicit passes name the rendering they wrote, created or rewritten or unchanged; the launchers' reuse of a stored rendering is quiet.

## Grok

| File                                      | Written by           | Removed by |
| ----------------------------------------- | -------------------- | ---------- |
| `~/.grok/config.toml`                     | a wiring pass, below | below      |
| `<copilot-env home>/grok/<name>/`         | a named wiring pass  | below      |
| `<copilot-env home>/grok/<name>.env.json` | every wiring pass    | below      |

What each holds:

- **`config.toml`:** the default profile's `[model.<id>]` tables, one per picker model, and the `[models]` roles that select the first ([Grok](../agents/grok.md#how-grok-is-wired)). Your own tables and keys stay; grok's own additions too. Two signals mark what copilot-env wrote: the entry in its own `state.json` (`ownership`) and the table's `env_key = "COPILOT_ENV_GROK_API_KEY"`; a later pass removes exactly those tables and roles.
- **`config.toml` holds the `[mcp_servers.copilot-env]` web-search server too,** on a Direct default while `grok.wire-mcp` is on; the table is known by its shape, the launcher it runs.
- **`config.toml` holds grok's telemetry switches too:** `[features] telemetry` and `feedback`, `[diagnostics] error_reporting`, and `[telemetry] mixpanel_enabled` and `trace_upload`, all `false` (a `telemetry = "off"` you had set stays) ([telemetry](../agents/grok.md#telemetry)).
- **`<name>/`:** a named profile's whole `GROK_HOME`: its `config.toml` with that profile's tables, and what grok writes there (sessions, logs, `auth.json`). A shell `GROK_HOME` naming one of these never redirects the default profile's wiring: the default keeps `~/.grok`.
- **`<name>.env.json`:** the rendering `agent profile env` exports and `gk` composes: the credential value the tables read; `default.env.json` for the default credential.
- **Who reads them:** `gk` / `gk --profile <name>`, `agent profile [<name>] env`, `agent profile [<name>] check --grok`, and `agent health`.
- **The Direct autodetect** (`agent init` with no mode flag, or `agent profile <name> add --auto`) runs one `grok -p` against a temporary `config.toml` holding the catalog's pick as its one table, in a scratch home it removes again; with no `grok` on the machine the credential is judged by one minimal request to the Copilot endpoint instead, and grok is not run.

When each is written and removed:

- **`config.toml`:** written by every default Grok wiring pass. `agent uninstall` removes the tables, roles, telemetry switches, and MCP server table copilot-env set, nothing else (`agent mcp --remove` and a proxy or opted-out default pass take the MCP server table alone); the file is written back from its parsed values, so a comment in it does not survive the strip (nor a wiring pass).
- **`<name>/`:** written by every named Grok wiring pass. `agent profile <name> del` and `agent uninstall` remove it whole.
- **`<name>.env.json`:** written by every Grok wiring pass, one rendering per profile. `agent profile <name> del` and `agent uninstall` remove it.

The writers:

- `agent profile [<name>] add` / `sync`, `agent sync`, and `agent profile <name> auth` (the named rendering).
- `gk` / `gk --profile` (the proxy or unwired default, and every named profile), and a named launch of any other harness (`cl --profile <name>`, say, re-renders every managed harness's wiring for that profile).
- `agent profile [<name>] set identity` (the Direct resync), `agent settings import`, `agent profile [<name>] settings import`.

The explicit passes name the rendering they wrote, created or rewritten or unchanged; the launchers' reuse of a stored wiring is quiet.

## OpenCode

| File                                     | Written by           | Removed by |
| ---------------------------------------- | -------------------- | ---------- |
| `~/.config/opencode/opencode.json`       | a wiring pass, below | below      |
| `<copilot-env home>/opencode/<name>/`    | a named wiring pass  | below      |
| `<copilot-env home>/opencode/<name>.key` | every wiring pass    | below      |
| `~/.local/share/opencode/opencode.db`    | opencode itself      | nothing    |

What each holds:

- **`opencode.json`:** the default profile's `copilot-env` provider entry, one model per picker model on the route Copilot lists for it, its key file named as `{file:<path>}`, and the `model` selection that picks the first ([OpenCode](../agents/opencode.md)). A sync rewrites the entry's name, package, base URL, key reference, Direct headers, and whole model map; every other provider and key stays, `providers.github-copilot` and a `model` of your own included.
- **`opencode.json` holds the `mcp.servers.copilot-env` web-search server too,** on a Direct default while `opencode.wire-mcp` is on ([how OpenCode is wired](../agents/opencode.md#how-opencode-is-wired)); the entry is known by its shape, the launcher it runs.
- **`opencode.jsonc`** beside it is yours: never written, never read for the wiring. `agent health` names it in one row; of the global pair OpenCode reads it last, so a key it sets wins over `opencode.json` (a project config overrides both).
- **`<name>/`:** a named profile's whole `OPENCODE_CONFIG_DIR`: its `opencode.json` with that profile's entry, and the `opencode.db` OpenCode writes there as its `OPENCODE_DB` (the log stays in OpenCode's data dir, `$XDG_DATA_HOME/opencode/log/`, default `~/.local/share/opencode/log/`). A shell `OPENCODE_CONFIG_DIR` or `OPENCODE_DB` naming one of these never redirects the default profile's wiring: the default keeps OpenCode's own dirs.
- **`<name>.key`:** the credential value the entry reads through `{file:...}`: the GitHub token on Direct, the daemon's key on the proxy; `default.key` for the default profile. Nothing of it is written into `opencode.json`.
- **`opencode.db`:** OpenCode's own sessions database: `$OPENCODE_DB` when set, else `$XDG_DATA_HOME/opencode/opencode.db`, else `~/.local/share/opencode/opencode.db`. copilot-env never writes it; `agent cost` reads it, and a named profile's inside its `<name>/` ([cost reporting](../use/cost.md)).
- **Who reads them:** `oc` / `oc --profile <name>`, `agent profile [<name>] check --opencode`, `agent health`, and `agent cost`.
- **The Direct autodetect** (`agent init` with no mode flag, or `agent profile <name> add --auto`) runs one `opencode --standalone run` against a temporary `opencode.json` holding the catalog's pick as its one model, its key file and database beside it, in a scratch home it removes again; with no `opencode` on the machine, one minimal request to the Copilot endpoint judges the credential instead.

When each is written and removed:

- **`opencode.json`:** written by every default OpenCode wiring pass. `agent uninstall` removes the managed fields of the `copilot-env` entry and leaves your own keys inside it (the entry goes once nothing remains), the MCP server too; `model` goes only while it still holds the exact string copilot-env wrote. `agent mcp --remove` and a proxy or opted-out default pass take the MCP server alone.
- **`<name>/`:** written by every named OpenCode wiring pass. `agent profile <name> del` and `agent uninstall` remove it whole, the database inside included.
- **`<name>.key`:** written by every OpenCode wiring pass, one per profile. `agent profile <name> del` and `agent uninstall` remove it.

The writers:

- `agent profile [<name>] add` / `sync`, `agent sync`, and `agent profile <name> auth` (the named profile's entry and key file).
- `oc` / `oc --profile` (the proxy or unwired default, and every named profile), and a named launch of any other harness (`cl --profile <name>`, say, re-renders every managed harness's wiring for that profile).
- `agent profile [<name>] set identity` (the Direct resync), `agent settings import`, `agent profile [<name>] settings import`.

The explicit passes name the entry they wrote, created or rewritten or unchanged; the launchers reuse a stored wiring quietly, except that a default proxy launch (`oc`) re-renders it and may print an `unchanged` line for `opencode.json`.

## Shell profiles

```text
Linux / macOS
|-- ~/.bashrc
`-- ~/.zshrc
Windows, under <Documents>/
|-- WindowsPowerShell/Microsoft.PowerShell_profile.ps1   profile.ps1 with --all-hosts
`-- PowerShell/Microsoft.PowerShell_profile.ps1          profile.ps1 with --all-hosts
```

- **Holds** the [shell integration](../use/launchers.md#shell-integration) block.
- **Written by** the installer and `agent shell`; `agent shell clis --no-rc` writes no block here and leaves the block to you. The 4.0.0 migration re-fences the block.
- **Removed by** `agent shell --remove` and `agent uninstall`.

## Exports

- **The path you pass** to `agent settings export [file]` or `agent profile [<name>] settings export [file]` holds the settings bundle (stdout without a path).
- **Removed by** nothing.

## The proxy daemon

| File                                         | Written by                     | Removed by |
| -------------------------------------------- | ------------------------------ | ---------- |
| `~/.cache/Microsoft/DeveloperTools/deviceid` | the first `agent start`, below | nothing    |

- **`deviceid`:** the device id the proxy sends Copilot, a UUID made on the first start that finds none and read back on every later one. On Linux and macOS that start prints the `created ->` line when the file lies outside copilot-env's own homes; a cache dir placed inside the data home gets no line, and `agent uninstall` takes the file with that home. Nothing else removes it.
- **Where:** Linux `$XDG_CACHE_HOME/Microsoft/DeveloperTools/deviceid` when set, else the path above; macOS `~/Library/Application Support/Microsoft/DeveloperTools/deviceid`; Windows the registry value `deviceid` under `HKCU\SOFTWARE\Microsoft\DeveloperTools`, with no ledger line.

## The agent CLIs

What `agent shell clis` writes through each vendor's installer, per OS (the `claude` / `copilot` / `codex` / `agy` / `grok` / `opencode` CLIs; OpenCode on Windows through copilot-env's PowerShell port of the vendor's install steps), is on the [installing the CLIs page](../install/clis.md#what-each-installer-writes). Nothing removes them: `agent uninstall` leaves the CLIs alone.
