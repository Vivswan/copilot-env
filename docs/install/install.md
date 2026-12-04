---
title: Install
group: Install
order: 1
---

# Install

One install per OS puts the `agent` binary on the machine. The first wiring is on the [first wiring page](../wire/first-wiring.md); the commands you run every day are on the [commands page](../use/commands.md).

```bash
# macOS / Linux
curl -fsSL https://github.com/Vivswan/copilot-env/releases/latest/download/install.sh | bash
```

```powershell
# Windows (runs from any shell -- cmd, PowerShell, or the Run dialog)
powershell -c "irm https://github.com/Vivswan/copilot-env/releases/latest/download/install.ps1 | iex"
```

This downloads one self-contained `agent` binary for your platform into `~/.copilot-env`, then wires your shell ([shell integration](../use/launchers.md#shell-integration)). Next: restart your shell and run `agent profile add` ([first wiring](../wire/first-wiring.md)).

- **Install from a release, not `main`.** `main` is for development and can run ahead of the released installer flow.
- **Replaceable:** re-run the installer any time to move to the selected release.
- **Optional:** `agent shell --clis` installs or updates the Claude, Copilot, Codex, and Antigravity CLIs through [their vendors' installers](clis.md) and turns the `cl` / `co` / `cx` [launchers](../use/launchers.md#launchers) on (`agent config set shell.launchers false` turns them off again).
- **Windows needs only PowerShell:** Windows PowerShell 5.1 or pwsh 7; the installer uses `curl.exe` when PATH has it and PowerShell's own web cmdlets otherwise.

## A specific version

Replace `latest` with an exact release tag, or pass `--version`.

```bash
curl -fsSL https://github.com/Vivswan/copilot-env/releases/download/vX.X.X/install.sh | bash
```

```powershell
powershell -c "irm https://github.com/Vivswan/copilot-env/releases/download/vX.X.X/install.ps1 | iex"
```

## Install flags

| macOS / Linux            | Windows               | Effect                                                                        |
| ------------------------ | --------------------- | ----------------------------------------------------------------------------- |
| `--dir DIR`              | `-InstallDir DIR`     | Install target (default `~/.copilot-env`; overrides `COPILOT_ENV_DIR`)        |
| `--version TAG`          | `-Version TAG`        | Install an exact release tag instead of the default                           |
| `--no-shell-integration` | `-NoShellIntegration` | Skip the shell wiring pass: no block is added to your rc / `$PROFILE`         |
| `--yes`                  | `-Yes`                | Reload your shell at the end without asking                                   |
| `--no`                   | `-No`                 | Don't reload your shell at the end, and don't ask                             |
|                          | `-AllHosts`           | Wire the CurrentUserAllHosts PowerShell profile instead of the current host's |

- **`--no-shell-integration`:** a reinstall over an older release still runs its migrations, which may rewrite or remove a copilot-env block already in `~/.bashrc`, `~/.zshrc`, or `$PROFILE`.
- **`--no`:** the offer is also skipped when non-interactive, under CI, or with `COPILOT_ENV_NO_EXEC_SHELL` set.

What the installer writes outside copilot-env's own homes is one row of the [files page](../reference/files.md#shell-profiles).
