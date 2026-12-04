---
title: Shell integration and launchers
group: Use
order: 2
---

# Shell integration and launchers

The installer wires the `agent` wrapper into your shell and exports the proxy env; the `cl` / `co` / `cx` / `ag` launchers are opt-in shell functions over `agent profile launch`.

## Shell integration

- **macOS / Linux:** sources `shell/agents.bashrc`.
- **Windows:** dot-sources `shell/agents.ps1`.
- **The rc file and profile it edits** are on the [files page](../reference/files.md#shell-profiles).
- **`agent profile env`** defines the launcher functions in each new shell (the wrapper evals the default profile's).
- **`agent shell`** reports the state it wired.

## Launchers

The launchers follow the `shell.launchers` config key ([key](../reference/configuration.md#shell)), which `agent shell --clis` sets to `true`:

```bash
agent config set shell.launchers true
agent config set shell.launchers=true    # the same, in one word
agent config set shell.launchers false
```

```text
cl  = agent profile launch claude    reads the configured Claude provider; a proxy-backed or
                                      unconfigured setup starts the proxy first, re-syncing port and token
cx  = agent profile launch codex     reads the configured Codex provider; a proxy-backed or
                                      unconfigured setup starts the proxy first, re-syncing port and token
co  = agent profile launch copilot   runs Copilot
ag  = agent profile launch agy       starts the proxy under every mode (agy reaches Copilot through it alone),
                                      re-renders the gateway environment, then runs Antigravity
```

- **Named profiles:** `cl --profile <name>` / `cx --profile <name>` / `ag --profile <name>` launch under a [named profile](../wire/profiles.md) instead, the same as `agent profile <name> launch claude` / `codex` / `agy`.
- **The gateway environment `ag` lays** is the [Antigravity page](../agents/antigravity.md). Leading arguments only; the default setup is untouched.
- **Without the shell functions:** `agent profile [<name>] launch <claude|codex|copilot|agy> [--relaxed] -- <args...>` works directly too.

Each has a more-permissive variant that adds the agent's most-relaxed flag (`agent profile launch ... --relaxed`):

| Launcher | Adds                                                                         |
| -------- | ---------------------------------------------------------------------------- |
| `clx`    | `--dangerously-skip-permissions`                                             |
| `cox`    | `--allow-all`                                                                |
| `cxx`    | `--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust` |
| `agx`    | `--dangerously-skip-permissions`                                             |
