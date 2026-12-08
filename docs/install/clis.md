---
title: Installing the CLIs
group: Install
order: 2
---

# Installing the CLIs

`agent shell clis` runs each vendor's own installer, proves the result with `<cli> --version`, and turns `shell.launchers` on ([launchers](../use/launchers.md#launchers)).

```bash
# Linux / macOS
curl -fsSL https://claude.ai/install.sh | bash                                   # Claude Code
curl -fsSL https://gh.io/copilot-install | bash                                  # GitHub Copilot CLI
curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh     # Codex CLI
curl -fsSL https://antigravity.google/cli/install.sh | bash                      # Antigravity CLI
```

```powershell
# Windows
irm https://claude.ai/install.ps1 | iex                                          # Claude Code
winget install --id GitHub.Copilot --scope user --location "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe"   # GitHub Copilot CLI
irm https://chatgpt.com/codex/install.ps1 | iex                                  # Codex CLI
irm https://antigravity.google/cli/install.ps1 | iex                             # Antigravity CLI
```

- **No Node.js or npm is involved.** An older `npm install -g` copy stays until you remove it yourself:

```bash
npm uninstall -g @anthropic-ai/claude-code @github/copilot @openai/codex
```

- **Every run prints** the installer line it runs and names every file that installer writes outside copilot-env's homes, the shell profile it may add a PATH line to included.

## Flags

- **`--cooldown N`:** an older release per vendor, by the rule below. Without it, each vendor installs its latest.
- **`--no-sudo`:** skips winget, the Copilot CLI's only installer on Windows. The other installers are user-local everywhere.
- **`--no-prereqs`:** only reports which CLIs are installed, with their versions.
- **`--no-rc`:** the installs and the report, and copilot-env's [shell integration](../use/launchers.md#shell-integration) block written to no rc file; on Windows the execution policy stays as it is. You source the block from a file of your own, one allowed to load it. The vendors' own profile edits are theirs; the ledger names them.

What `--cooldown N` selects:

- **Claude Code:** any positive N is the `stable` channel, about a week behind `latest`; 0 is `latest`.
- **GitHub Copilot CLI:** the newest `github/copilot-cli` release at least N days old (`VERSION=` / `--version`).
- **Codex CLI:** the newest `openai/codex` release at least N days old (`--release`).
- **Antigravity CLI:** none. The installer fetches the newest build once and leaves an existing `agy` to update itself.
- **A vendor whose newest 500 releases hold none that old** is skipped rather than pinned to a fresher one.

## What each installer writes

Written by `agent shell clis`, through each vendor's installer. Removed by nothing: `agent uninstall` leaves the CLIs alone.

```text
Linux / macOS (or the XDG_* homes you set)
~/.local/
|-- bin/
|   |-- claude    -> ~/.local/share/claude/versions/
|   |-- copilot
|   |-- codex     -> ~/.codex/packages/standalone/
|   `-- agy
|-- share/claude/
`-- state/claude/
~/.cache/claude/
~/.cache/antigravity/staging/     a download agy's installer removes again
~/.claude.json                   the Claude install record (under CLAUDE_CONFIG_DIR if set)
~/.codex/packages/standalone/
```

```text
Windows
%USERPROFILE%\.local\
|-- bin\claude.exe
`-- share\claude\
%LOCALAPPDATA%\
|-- Programs\OpenAI\Codex\bin\      a junction into %USERPROFILE%\.codex\packages\standalone\
|                                    (codex.exe and rg.exe)
|-- Microsoft\WinGet\
|   |-- Packages\                    the Copilot CLI's winget package
|   `-- Links\copilot.exe            a link into it
|-- agy\bin\agy.exe
`-- antigravity\staging\             a download agy's installer removes again
```

Beside the files:

- **On Linux / macOS, the Codex and Copilot installers** may add `~/.local/bin` to your shell profile.
- **The Antigravity installer appends a PATH line** to each of `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `~/.zshrc`, `~/.zprofile`, and `~/.config/fish/config.fish` that exists; it creates none.
- **The Codex and Antigravity Windows installers and winget** edit the User PATH.
- **winget** records the package under Apps & features and keeps its own state under `%LOCALAPPDATA%\Packages\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\`.
- **winget** deploys its source package under `%ProgramFiles%\WindowsApps\` when a source refresh is due.
- **Where the host lacks PowerShell 7,** winget installs it as an MSIX package under `%ProgramFiles%\WindowsApps\` with a `pwsh.exe` alias under `%LOCALAPPDATA%\Microsoft\WindowsApps\`.
