---
title: Installing the CLIs
group: Install
order: 2
---

# Installing the CLIs

`agent shell --clis` runs each vendor's own installer, proves the result with `<cli> --version`, and turns `shell.launchers` on ([launchers](../use/launchers.md#launchers)). No Node.js or npm is involved: an older `npm install -g` copy stays until you run `npm uninstall -g @anthropic-ai/claude-code @github/copilot @openai/codex` yourself.

| CLI                | Linux / macOS                                                                   | Windows                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code        | `curl -fsSL https://claude.ai/install.sh \| bash`                               | `irm https://claude.ai/install.ps1 \| iex`                                                                                                                      |
| GitHub Copilot CLI | `curl -fsSL https://gh.io/copilot-install \| bash`                              | `winget install --id GitHub.Copilot --scope user --location "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe"` |
| Codex CLI          | `curl -fsSL https://chatgpt.com/codex/install.sh \| CODEX_NON_INTERACTIVE=1 sh` | `irm https://chatgpt.com/codex/install.ps1 \| iex`                                                                                                              |

Every run prints the installer line it runs and names every file that installer writes outside copilot-env's homes, the shell profile it may add a PATH line to included.

## Flags

| Flag           | Effect                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `--cooldown N` | an older release per vendor, by the vendor-specific rule below; without it, each vendor installs its latest |
| `--no-sudo`    | skips winget, the Copilot CLI's only installer on Windows; the other installers are user-local everywhere   |
| `--no-prereqs` | only reports which CLIs are installed, with their versions                                                  |

What `--cooldown N` selects per vendor:

| CLI                | `--cooldown N`                                                                         |
| ------------------ | -------------------------------------------------------------------------------------- |
| Claude Code        | any positive N: the `stable` channel, about a week behind `latest`; 0: `latest`        |
| GitHub Copilot CLI | the newest `github/copilot-cli` release at least N days old (`VERSION=` / `--version`) |
| Codex CLI          | the newest `openai/codex` release at least N days old (`--release`)                    |

A vendor whose newest 500 releases hold none that old is skipped rather than pinned to a fresher one.

## What each installer writes

Written by `agent shell --clis`, through each vendor's installer. Removed by nothing: `agent uninstall` leaves the CLIs alone.

Linux / macOS (or the `XDG_*` homes you set):

| CLI     | Files                                                                                                                                         |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude  | `~/.local/bin/claude` (a link into `~/.local/share/claude/versions/`), `~/.local/share/claude/`, `~/.local/state/claude/`, `~/.cache/claude/` |
| Claude  | the install record in `~/.claude.json` (under `CLAUDE_CONFIG_DIR` if set)                                                                     |
| Copilot | `~/.local/bin/copilot`                                                                                                                        |
| Codex   | `~/.local/bin/codex` (a link into `~/.codex/packages/standalone/`), `~/.codex/packages/standalone/`                                           |

The Codex and Copilot installers may add `~/.local/bin` to your shell profile.

Windows:

| CLI     | Files                                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude  | `%USERPROFILE%\.local\bin\claude.exe` with `%USERPROFILE%\.local\share\claude\`                                                             |
| Codex   | `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\` as a junction into `%USERPROFILE%\.codex\packages\standalone\` holding `codex.exe` and `rg.exe` |
| Copilot | the winget package under `%LOCALAPPDATA%\Microsoft\WinGet\Packages\` with its `WinGet\Links\copilot.exe` link                               |

What the Windows installers do beside the files:

- **The Codex Windows installer and winget** edit the User PATH.
- **winget** records the package under Apps & features, keeps its own state under `%LOCALAPPDATA%\Packages\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\`, and deploys its source package under `%ProgramFiles%\WindowsApps\` when a source refresh is due.
- **Where the host lacks PowerShell 7,** winget installs it as an MSIX package under `%ProgramFiles%\WindowsApps\` with a `pwsh.exe` alias under `%LOCALAPPDATA%\Microsoft\WindowsApps\`.
