---
title: Installing the CLIs
group: Install
order: 2
---

# Installing the CLIs

`agent shell clis` runs each vendor's own installer (OpenCode on Windows: copilot-env's PowerShell port of the vendor's install steps), proves the result with `<cli> --version`, and turns `shell.launchers` on ([launchers](../use/launchers.md#launchers)).

```bash
# Linux / macOS
curl -fsSL https://claude.ai/install.sh | bash                                   # Claude Code
curl -fsSL https://gh.io/copilot-install | bash                                  # GitHub Copilot CLI
curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh     # Codex CLI
curl -fsSL https://antigravity.google/cli/install.sh | bash                      # Antigravity CLI
curl -fsSL https://x.ai/cli/install.sh | bash                                    # Grok CLI
curl -fsSL https://opencode.ai/v2/install | bash                                 # OpenCode
```

```powershell
# Windows
irm https://claude.ai/install.ps1 | iex                                          # Claude Code
winget install --id GitHub.Copilot --scope user --location "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe"   # GitHub Copilot CLI
irm https://chatgpt.com/codex/install.ps1 | iex                                  # Codex CLI
irm https://antigravity.google/cli/install.ps1 | iex                             # Antigravity CLI
irm https://x.ai/cli/install.ps1 | iex                                           # Grok CLI
# OpenCode ships no native PowerShell installer: agent shell clis unpacks its npm build itself (below)
```

- **No Node.js or npm is needed.** The Claude installer removes an older `npm install -g @anthropic-ai/claude-code` itself when npm is on PATH; the other vendors' npm copies stay until you remove them:

```bash
npm uninstall -g @github/copilot @openai/codex @xai-official/grok @opencode/cli
```

- **Every run prints** the installer line it runs and names every file that installer writes outside copilot-env's homes, the shell profile it may add a PATH line to included.
- **The OpenCode installer downloads from the npm registry this machine is configured for,** and the run says which: `NPM_CONFIG_REGISTRY` (else `npm_config_registry`) from your shell when set, read by the installer itself; else what `npm config get registry` prints, or the `registry` setting in `~/.npmrc` when npm is not on PATH or answers nothing, handed to that one installer as `NPM_CONFIG_REGISTRY`; else its default, `https://registry.npmjs.org`.
- **Your shell keeps its variables.** A shell value that is no `http://` or `https://` URL is one the installer ignores for its default. `--cooldown`'s build check asks the same registry, and the Windows steps download from it.
- **On Linux and macOS, `agent shell clis` runs the Grok line with its bin dir (`GROK_BIN_DIR`, else `~/.grok/bin`) led onto the installer's PATH.** Run by hand with that directory off PATH, the script links `agent` into the first of `~/.local/bin` and `/usr/local/bin` that exists, is writable, and is on PATH, over a copilot-env launcher sitting there; the PowerShell installer has no such step.
- **On Windows, `agent shell clis` installs OpenCode through copilot-env's PowerShell port of the vendor's install steps** (the vendor ships no native PowerShell installer): it downloads OpenCode's npm build for your CPU, unpacks `opencode.exe` from it with the `tar` Windows 10 build 17063 or newer ships, writes the `opencode2.cmd` shim beside it under `%USERPROFILE%\.opencode\bin`, and adds that directory to your User Path, first, when it is not there yet.

## Flags

- **`--cooldown N`:** an older release per vendor, by the rule below. Without it, each vendor installs its latest, or the version an exported shell variable of its own already pins (OpenCode's `VERSION`, below).
- **`--no-sudo`:** skips winget, the Copilot CLI's only installer on Windows. The other installers are user-local everywhere.
- **`--no-prereqs`:** only reports which CLIs are installed, with their versions; the `--version` run is a CLI's first run where it has had none, and the ledger names what that makes (the first-run files below). Under `--dry-run` a CLI whose first run writes files is named by its path, its files planned and its version unchecked.
- **`--no-rc`:** the installs and the report, and copilot-env's [shell integration](../use/launchers.md#shell-integration) block written to no rc file; on Windows the execution policy stays as it is. You source the block from a file of your own, one allowed to load it. The vendors' own profile edits are theirs; the ledger names them.

What `--cooldown N` selects:

- **Claude Code:** any positive N is the `stable` channel, about a week behind `latest`; 0 is `latest`.
- **GitHub Copilot CLI:** the newest `github/copilot-cli` release at least N days old (`VERSION=` / `--version`).
- **Codex CLI:** the newest `openai/codex` release at least N days old (`--release`).
- **Antigravity CLI:** none. The installer fetches the newest build once and leaves an existing `agy` to update itself.
- **Grok CLI:** the newest `@xai-official/grok` version on npm at least N days old, no newer than its `latest` tag (`bash -s <version>` / `$env:GROK_VERSION`); a version x.ai holds no build of for this machine is skipped, never swapped for a fresher one.
- **Grok CLI on Windows without `--cooldown`:** a `GROK_VERSION` already set in the shell is the pin; the plan announces it and leaves it for the installer to read.
- **OpenCode:** the newest `@opencode/cli` version on npm at least N days old, no newer than its `latest` tag (`bash -s -- --version <v>`); a version npm holds no build of for this machine is skipped, never swapped for a fresher one.
- **OpenCode without `--cooldown`:** a `VERSION` exported in the shell, or set in the command's environment, is the pin, on every OS; the plan announces it and leaves it for the installer to read. On Linux and macOS the Copilot CLI's installer reads the same variable as its own pin.
- **A vendor with no release that old** (among its newest 500 on GitHub, or every version on npm) is skipped rather than pinned to a fresher one.

## What each installer writes

Written by `agent shell clis`, through each vendor's installer. `agent uninstall` leaves the CLIs alone. The one removal is Grok's `agent` alias, which `agent shell clis` itself takes out after each install (below).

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
~/.cache/antigravity/staging/    a download agy's installer removes again
~/.cache/copilot/pkg/            copilot's package, made when copilot first runs (below)
~/.claude/                       CLAUDE_CONFIG_DIR if set, downloads/ excepted
|-- downloads/                   a download the Claude installer removes again
|-- sessions/
`-- backups/                     a copy of ~/.claude.json before each rewrite
~/.claude.json                   the Claude install record (under CLAUDE_CONFIG_DIR if set)
~/.npm/_logs/                    npm's log of the global uninstall the Claude installer runs
~/.copilot/logs/                 made empty when copilot first runs (under COPILOT_HOME if set)
~/.codex/packages/standalone/
~/.codex/tmp/arg0-<os>/          codex-arg0<random>/, left by the version check (under CODEX_HOME if set; below)
~/.grok/
|-- bin/
|   |-- grok      -> ../downloads/grok-<platform>
|   `-- gork      -> the same binary, its third name (agent, its second, is removed again: below)
|-- downloads/                   grok-<platform>, and the .tmp.<pid> it is renamed from
|-- completions/bash/, zsh/
|-- docs/                        grok's user guide, written when the installer runs it (under GROK_HOME if set)
`-- config.toml                  its [cli] block
~/.config/fish/completions/      grok.fish and gork.fish
~/.opencode/bin/
|-- opencode
`-- opencode2                    its second name: a #!/bin/sh exec of opencode
~/.local/share/opencode/         log/opencode.log (a .trim/ lock dir comes and goes beside it) and an empty repos/, made when opencode first runs (the --version proof)
~/.cache/opencode/bin/           made empty then
~/.config/opencode/              made empty then (OPENCODE_CONFIG_DIR if set)
~/.local/state/opencode/         made empty then
```

```text
Windows
%USERPROFILE%\.local\
|-- bin\claude.exe
`-- share\claude\
%USERPROFILE%\.claude\downloads\     a download the Claude installer removes again
%LOCALAPPDATA%\
|-- Programs\OpenAI\Codex\bin\       a junction into %USERPROFILE%\.codex\packages\standalone\
|                                    (codex.exe and rg.exe)
|-- Microsoft\WinGet\
|   |-- Packages\                    the Copilot CLI's winget package
|   `-- Links\copilot.exe            a link into it
|-- agy\bin\agy.exe
|-- antigravity\staging\             a download agy's installer removes again
|-- copilot\pkg\                     copilot's package, made when copilot first runs (below)
`-- grok\git\                        a bundled MinGit for grok, one directory per version
%USERPROFILE%\.copilot\logs\        made empty when copilot first runs (under COPILOT_HOME if set)
%USERPROFILE%\.codex\tmp\arg0-windows\   codex-arg0<random>\, left by the version check (under CODEX_HOME if set; below)
%USERPROFILE%\.grok\
|-- bin\                             grok.exe, gork.exe (one program, two names; agent.exe is removed again: below), grove*.exe (its git hook helpers)
|-- downloads\
|-- completions\powershell\
|-- docs\                            grok's user guide, written when the installer runs it (under GROK_HOME if set)
`-- config.toml                      its [cli] block
%USERPROFILE%\.opencode\bin\       opencode.exe, opencode2.cmd (its second name)
%USERPROFILE%\.local\share\opencode\, .cache\opencode\bin\, .config\opencode\, .local\state\opencode\   made when opencode first runs
```

Beside the files:

- **The Claude installer runs `npm uninstall --global @anthropic-ai/claude-code`** when npm is on PATH; npm logs the run under `~/.npm/_logs/` and, when its daily update check is due, touches `~/.npm/_update-notifier-last-checked`.
- **Only when npm holds a global copy:** that uninstall deletes `/<npm prefix>/lib/node_modules/@anthropic-ai/claude-code/` and `/<npm prefix>/bin/claude` (`npm prefix -g` prints the prefix).
- **Only when `~/.claude.json` does not record the install method yet:** the Claude installer rewrites it and keeps the old file under `~/.claude/backups/`.
- **On Linux / macOS, the Codex and Copilot installers** may add `~/.local/bin` to your shell profile.
- **On Linux / macOS with `SHELL` unset,** the Copilot, Grok, and OpenCode installers pick their rc file from your login shell; the Codex installer does where `sh` is bash (bash as `sh` fills the login shell in; dash fills nothing).
- **The Antigravity installer appends a PATH line** to each of `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `~/.zshrc`, `~/.zprofile`, and `~/.config/fish/config.fish` that exists; it creates none.
- **An `agy` already at `~/.local/bin/agy`** (`%LOCALAPPDATA%\agy\bin\agy.exe`) ends its installer before any write; agy updates itself.
- **The Grok installer appends a block** fenced by `# >>> grok installer >>>` and `# <<< grok installer <<<` to the rc file `SHELL` names: `~/.bashrc`, `~/.zshrc`, or `~/.config/fish/config.fish`, at the target of a symlinked one. A re-run replaces the block.
- **`agent shell clis` removes Grok's `agent` alias** (the link; on Windows the `agent.exe` copy) from Grok's bin dir right after each install, and the ledger says so: it is the name of copilot-env's own CLI, and a shell without the shell integration (a script, an agent tool's shell, cron) runs whichever comes first on PATH. `grok` and `gork` stay.
- **Grok's auto-updater may put `agent` back** on a start outside a wired shell (grok 1.0.106's `grok agent stdio`, 2026-12-10); a wired shell exports `GROK_DISABLE_AUTOUPDATER=1`, so its starts do not. `agent health --scope grok` names a re-linked `agent`, and `agent shell clis` removes it again; run both from a shell with copilot-env's integration loaded, where `agent` is copilot-env's.
- **The OpenCode installer's rc files, by `SHELL`:** bash `~/.bashrc`, `~/.bash_profile`, `~/.profile`, then `$XDG_CONFIG_HOME/bash/`'s pair (`~/.config` when unset); zsh `~/.zshrc`, `~/.zshenv`, then `$XDG_CONFIG_HOME/zsh/`'s pair (`ZDOTDIR` over `~`, `~/.config` the same); fish `~/.config/fish/config.fish`; sh and ash `~/.ashrc`, `~/.profile`, `/etc/profile`.
- **It appends `export PATH=<your home>/.opencode/bin:$PATH`** (fish: `fish_add_path`) under a `# opencode` comment to the first of those that is a regular file, when that directory is not on PATH and the line is not there yet. A symlinked file is written through to its target; one you cannot write to gets the line printed for you to add instead.
- **A zsh or fish user with none of those files** gets `~/.zshrc` (`$ZDOTDIR/.zshrc`) or `~/.config/fish/config.fish` created, the line appended under the same rule; a bash user with none, or another shell, gets no edit.
- **Under GitHub Actions** the OpenCode installer also appends `~/.opencode/bin` to `$GITHUB_PATH`; so do the Windows steps.
- **Under `$TMPDIR`, else `/tmp`,** the OpenCode installer stages `opencode_install_<pid>/`, removed again.
- **Under the temp dir opencode's own runtime reads** (`TMPDIR`, `TMP`, `TEMP`, else `/tmp`; `%TEMP%` on Windows) its first run leaves an empty `opencode/`; on Windows `agent shell clis` stages its download there too.
- **Under the same temp dir** (on Windows `%TEMP%`, else `%TMP%`, else `%SystemRoot%\temp`) copilot's first run, the `--version` proof, leaves node's compile cache, `node-compile-cache/` (`NODE_COMPILE_CACHE` if set; none with `NODE_DISABLE_COMPILE_CACHE=1`).
- **Copilot's cache dir** is `COPILOT_PKG_CACHE_HOME`, else `COPILOT_CACHE_HOME`, else `$XDG_CACHE_HOME/copilot` or `~/.cache/copilot` (macOS `~/Library/Caches/copilot`; Windows `%LOCALAPPDATA%\copilot`, else `%USERPROFILE%\.cache\copilot`); the first run, the `--version` proof, lands the package as one `pkg/<os>-<arch>/<version>/` dir, unpacked beside it as `.extracting-<version>-...` first, then renamed, and older `.extracting-*` and `.replaced-*` dirs beside it may be removed.
- **Codex's helper dir** (`codex-arg0<random>/`: its helper command names and a lock, under `~/.codex/tmp/arg0-<os>/` or `CODEX_HOME`'s) is made by every codex run; a normal run removes it on exit, but `--version` exits through the argument parser before that cleanup, so the version check leaves it; an older one left unlocked by a finished codex may be removed.
- **Grok's rc block prepends the default `~/.grok/bin`** for bash and zsh, whatever `GROK_BIN_DIR` says (a custom bin dir needs your own PATH entry); fish's `fish_add_path` leaves an existing entry where it is, and so does an existing Windows User Path entry.
- **Grok's knobs:** `GROK_BIN_DIR` moves its bin dir, `GROK_HOME` its user guide, and `GROK_CHANNEL` picks `stable`, `alpha`, or `enterprise`.
- **A bin dir already holding something of someone else's** makes `agent shell clis` leave Grok alone and say so: on Linux and macOS any `grok`, `agent`, or `gork` there that is not a link to Grok's download (a dangling link counts); on Windows an `agent.exe` or `gork.exe` with no `grok.exe` beside it.
- **A Cursor CLI switch record with schema `1` and state `pending` or `active`** (`grok-switch.json` under `CURSOR_CONFIG_DIR`, else `XDG_CONFIG_HOME/cursor`, else `~/.cursor`) makes the installer leave the `grok`, `agent`, and `gork` names untouched, on either OS.
- **Under the OS temp dir** (`$TMPDIR`, else `/tmp`; on macOS the per-user temp dir `mktemp` picks) the POSIX installer stages a compressed download when a decoder is available, its parallel chunks, and with `GROK_DEPLOYMENT_KEY` the authorization header file, all removed again; `~/.grok/config.toml.tmp.<pid>` and `<rc file>.tmp.<pid>` are a re-run's staging files, renamed into place.
- **Only from a build that supports the name:** the `gork` link and its completions.
- **Only when the rc file exists without a Grok block:** its `.bak.<timestamp>` copy.
- **Only when `~/.bash_profile` exists and lacks one:** the macOS bash line sourcing `~/.bashrc`, written through a symlinked file to its target.
- **Best-effort on Windows:** the `grove*.exe` git hook helpers (all three or none) and the bundled MinGit; a Grok exe in use stays beside its replacement as `<name>.exe.old`, and an older helper set waits as `<name>.exe.bak-<pid>` while the new one lands.
- **Only with `GROK_DEPLOYMENT_KEY` set:** `~/.grok/managed_config.toml` and `~/.grok/requirements.toml`, each written when the deployment answers with it and removed when it does not.
- **The Codex, Antigravity, and Grok Windows installers, winget, and the OpenCode steps** edit the User PATH.
- **winget** records the package under Apps & features and keeps its own state under `%LOCALAPPDATA%\Packages\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\`.
- **winget** deploys its source package under `%ProgramFiles%\WindowsApps\` when a source refresh is due.
- **Where the host lacks PowerShell 7,** winget installs it as an MSIX package under `%ProgramFiles%\WindowsApps\` with a `pwsh.exe` alias under `%LOCALAPPDATA%\Microsoft\WindowsApps\`.
