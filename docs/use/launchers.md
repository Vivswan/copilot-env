---
title: Shell integration and launchers
group: Use
order: 2
---

# Shell integration and launchers

The installer wires the `agent` wrapper into your shell and exports the proxy env; the `ag` / `cl` / `co` / `cx` / `gk` / `oc` launchers are opt-in shell functions over `agent profile launch`.

## Shell integration

- **macOS / Linux:** sources `shell/agents.bashrc`.
- **Windows:** dot-sources `shell/agents.ps1`.
- **The rc file and profile it edits** are on the [files page](../reference/files.md#shell-profiles).
- **`agent profile env`** defines the launcher functions in each new shell (the wrapper evals the default profile's).
- **`agent shell`** reports the state it wired.

## Launchers

The launchers follow the `shell.launchers` config key ([key](../reference/configuration.md#shell)), which `agent shell clis` sets to `true`:

```bash
agent config set shell.launchers true
agent config set shell.launchers=true    # the same, in one word
agent config set shell.launchers false
```

```text
ag  = agent profile launch agy       composes agy's gateway environment from the profile's rendering;
                                      a proxy-backed or unconfigured setup starts the proxy first
cl  = agent profile launch claude    reads the configured Claude provider; a proxy-backed or
                                      unconfigured setup starts the proxy first, re-syncing port and token
cx  = agent profile launch codex     reads the configured Codex provider; a proxy-backed or
                                      unconfigured setup starts the proxy first, re-syncing port and token
co  = agent profile launch copilot   runs Copilot, its client telemetry off
gk  = agent profile launch grok      pins grok's home and credential from the profile's wiring; a
                                      proxy-backed or unconfigured setup starts the proxy first
oc  = agent profile launch opencode  runs opencode --standalone on the profile's entry and key file; a
                                      proxy-backed or unconfigured setup starts the proxy first
```

- **Named profiles:** `ag --profile <name>` / `cl --profile <name>` / `cx --profile <name>` / `gk --profile <name>` / `oc --profile <name>` launch under a [named profile](profiles.md#named-profiles) instead, the same as `agent profile <name> launch agy` / `claude` / `codex` / `grok` / `opencode`. Leading arguments only; the default setup is untouched.
- **Over an alias (bash, zsh):** a launcher takes its name over an alias of the same name, so oh-my-zsh's git plugin alias `gk` (gitk) gives way to the grok launcher.
- **Without the shell functions:** `agent profile launch <claude|codex|agy|grok|opencode|copilot> [--relaxed] -- <args...>` works directly too, and `agent profile <name> launch <claude|codex|agy|grok|opencode>` for a named profile (`copilot` takes no profile).

Each has a more-permissive variant that adds the agent's most-relaxed flag (`agent profile launch ... --relaxed`):

| Launcher | Adds                             |
| -------- | -------------------------------- |
| `agx`    | `--dangerously-skip-permissions` |
| `clx`    | `--dangerously-skip-permissions` |
| `cox`    | `--allow-all`                    |
| `cxx`    | two bypass flags, below          |
| `gkx`    | `--always-approve`               |
| `ocx`    | `--auto`                         |

- **`cxx`** adds `--dangerously-bypass-approvals-and-sandbox` and `--dangerously-bypass-hook-trust`.
