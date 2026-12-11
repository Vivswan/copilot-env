---
title: Install
group: Install
order: 1
---

# Install

One install per OS puts the `agent` binary on the machine. The first wiring is `agent profile add` ([profiles](../use/profiles.md)); `agent --help` lists every command.

```bash
# macOS / Linux
curl -fsSL https://github.com/Vivswan/copilot-env/releases/latest/download/install.sh | bash
```

```powershell
# Windows (runs from any shell -- cmd, PowerShell, or the Run dialog)
powershell -c "irm https://github.com/Vivswan/copilot-env/releases/latest/download/install.ps1 | iex"
```

This downloads one self-contained `agent` binary for your platform into `~/.copilot-env`, then wires your shell ([shell integration](../use/launchers.md#shell-integration)). Next: restart your shell and run `agent profile add` ([profiles](../use/profiles.md)).

- **Install from a release, not `main`.** `main` is for development and can run ahead of the released installer flow.
- **Replaceable:** re-run the installer any time to move to the selected release.
- **Optional:** `agent shell clis` installs or updates the Claude, Copilot, Codex, Antigravity, Grok, and OpenCode CLIs through [their vendors' installers](clis.md) (OpenCode on Windows: copilot-env's PowerShell port of the vendor's install steps) and turns the `ag` / `cl` / `co` / `cx` / `gk` / `oc` [launchers](../use/launchers.md#launchers) on (`agent config set shell.launchers false` turns them off in new shells).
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

| macOS / Linux            | Windows               | Effect                        |
| ------------------------ | --------------------- | ----------------------------- |
| `--dir DIR`              | `-InstallDir DIR`     | the install target            |
| `--version TAG`          | `-Version TAG`        | an exact tag, not the default |
| `--no-shell-integration` | `-NoShellIntegration` | skip the shell wiring pass    |
| `--yes`                  | `-Yes`                | reload the shell, no prompt   |
| `--no`                   | `-No`                 | no reload, no prompt          |
|                          | `-AllHosts`           | wire the all-hosts profile    |

- **`--dir`:** defaults to `~/.copilot-env`, and overrides `COPILOT_ENV_DIR`.
- **`--no-shell-integration`:** no block is added to your rc / `$PROFILE`. A reinstall over an older release still runs its migrations, which may rewrite or remove a copilot-env block already in `~/.bashrc`, `~/.zshrc`, or `$PROFILE`.
- **`--yes`:** reloads your shell at the end without asking, even with `COPILOT_ENV_NO_EXEC_SHELL` set.
- **`--no`:** does not reload your shell at the end, and does not ask.
- **Neither switch:** the installer offers the reload, unless `COPILOT_ENV_NO_EXEC_SHELL` is set.
- **Nothing to reload:** with `--no-shell-integration`, under CI, or when non-interactive, the installer reloads nothing and offers nothing. `--yes` then says so.
- **`-AllHosts`:** wires the CurrentUserAllHosts PowerShell profile instead of the current host's.

What the installer writes outside copilot-env's own homes is one row of the [files page](../reference/files.md#shell-profiles).
