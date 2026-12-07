---
title: Commands
group: Use
order: 1
---

# Commands

Every `agent` subcommand, with its flags, and how the output fits the terminal. Installing is on the [install page](../install/install.md); every preference key is on the [configuration page](../reference/configuration.md).

```text
agent
|-- Wire:      init | profile [<name>] add    profile <name> del    profile [<name>] show sync check
|              sync (every profile)    list | profile (bare)
|-- Auth:      auth | profile [<name>] auth    identity | profile [<name>] identity
|-- Run:       start | profile [<name>] start    stop [--all] | profile [<name>] stop
|              profile [<name>] launch  env  proxy-token
|-- Look:      health  credits (every profile) | profile [<name>] health credits
|              models | profile [<name>] models    cost
|-- Settings:  config set|get|unset    profile [<name>] set|get|unset
|              settings export|import | profile [<name>] settings export|import
|-- Agents:    codex mobile    claude mcp [--remove]    profile [<name>] mcp --serve
|-- Maintain:  shell [clis]  update  install  uninstall  migrate
|-- --dry-run                                     on the commands listed below
`-- --full-help                                   agent alone
```

## `agent profile [<name>] <verb>`

Everything about ONE profile; no name = the default profile. The reserved words, never a new profile's name: the verbs, `help`, and `list`.

| Verb                      | What it does                                                                            | Flags                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `add`                     | its mode (every agent), then the credential step unless `--no-auth`                     | `--direct\|--proxy\|--auto`, `--yes`, `--no-auth`, `--gh-user <login\|auto>`                         |
| `del`                     | delete the named profile everywhere (asks first)                                        | `--yes`                                                                                              |
| `show`                    | mode, provider, daemon                                                                  |                                                                                                      |
| `auth`                    | its credential; a new named profile is wired here                                       | below                                                                                                |
| `identity`                | the client identity survey                                                              | `--set <id\|auto>` = set identity, `--get` = get identity, `--del` = unset identity                  |
| `set <key> <value>`       | its preference; `identity <id\|auto>` pins the client identity                          | no name: `agent config set`, for a shared `proxy.*` / `probe.*` key                                  |
| `unset <key>`             | drop one                                                                                | no name: `agent config unset`, for a shared `proxy.*` / `probe.*` key                                |
| `get [<key>]`             | the value in effect for it and its origin, or every key of the profile                  |                                                                                                      |
| `sync`                    | re-render its agent files from the store: every agent, or the named ones                | `--claude`, `--codex`, `--antigravity`, any number                                                   |
| `check`                   | its recorded mode; exits 0 direct, 2 proxy, 1 none or partial                           | `--claude`, `--codex`, `--antigravity`: those files; 0 direct, 2 proxy or none, 1 other or differing |
| `launch <cli> [-- args]`  | run `claude\|codex\|agy\|copilot` under its wiring (what `cl` / `cx` / `ag` / `co` run) | `--relaxed`                                                                                          |
| `env`                     | its shell directives (what the shell wrapper evals for the default)                     | `--format powershell`                                                                                |
| `proxy-token`             | its proxy daemon's API key (auto-starts under `daemon.auto-start`)                      | `--yes` never prompts: exit 1 when it is down and auto-start is off                                  |
| `mcp --serve`             | run the web-search MCP server on its credential (what the registration spawns)          | `--model <id>`; the machine-wide status and removal: `agent claude mcp`                              |
| `start`                   | its proxy daemon                                                                        | `--dry-run`, `--port`, `--check`, `--force`                                                          |
| `stop`                    | its proxy daemon                                                                        | every profile's: `agent stop --all`                                                                  |
| `health`                  | its checks                                                                              | `--scope`, `--json`, `--live`                                                                        |
| `models`                  | the models its credential reaches                                                       | `--proxy\|--direct`, `--json`                                                                        |
| `credits`                 | its account's Copilot credits this month                                                | `--target N`, `--json`                                                                               |
| `settings export\|import` | a bundle of this profile alone                                                          | the same flags as `agent settings`                                                                   |

The `auth` flags: `--provider <copilot|gh-cli|gh-token|gh-env>`, `--set <token>`, `--get`, `--del`, `--check`, `--gh-user <login|auto>`.

The default's `add` (and `agent init`) takes the same `--claude`, `--codex`, `--antigravity` as `sync` and `check`, any number: those agents render alone under the recorded mode, the others keep their files. The record stands under a selection: a differing probe verdict or flag never moves it (`agent init --<mode>` does).

A named profile's `add` refuses the agent flags: `agent profile work add --codex` is refused, and `agent profile work sync --codex` re-renders that agent.

How `add` picks a mode: `--auto` signs in first and probes direct vs proxy under that credential (the default with no flag probes every run); a mode change asks first, and when the probe's verdict differs from the recorded mode Enter accepts it.

## The default profile's shortcuts

| Command                                                                                                                 | The same as                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `agent init [--direct\|--proxy\|--auto] [--claude --codex --antigravity] [--yes] [--no-auth] [--gh-user <login\|auto>]` | `agent profile add` for the default profile                               |
| `agent auth <flags>`                                                                                                    | `agent profile auth` for the default profile                              |
| `agent identity <flags>`                                                                                                | `agent profile identity` for the default profile                          |
| `agent models <flags>`                                                                                                  | `agent profile models` for the default profile                            |
| `agent start <flags>`                                                                                                   | `agent profile start` for the default profile                             |
| `agent stop <flags>`                                                                                                    | `agent profile stop` for the default profile (`--all` stops every daemon) |

## Every profile, the store, and copilot-env itself

| Command              | What it does                                                                                       | Flags                                                                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `agent list`         | every profile: `NAME  MODE  PROVIDER  DAEMON` (also bare `agent profile`)                          |                                                                                                        |
| `agent sync`         | every profile's `sync`, the default's included                                                     |                                                                                                        |
| `agent config`       | this machine's preferences and the shared `proxy.*` / `probe.*` defaults                           | `set <key> <value>`, `get [<key>]`, `unset <key>`                                                      |
| `agent settings`     | export/import the WHOLE store as one JSON bundle                                                   | `export [file] [--with-credentials]`, `import <file> [--force] [--no-backup]`                          |
| `agent health`       | every profile's diagnosis: the account-wide checks, then each profile ([health checks](health.md)) | `--scope full\|runtime\|proxy\|setup\|auth\|codex\|claude\|antigravity`, `--json`, `--live`            |
| `agent credits`      | every distinct account's Copilot AI credits this month ([credits](cost.md#credits))                | `--json`, `--target N`                                                                                 |
| `agent codex mobile` | pair the Codex desktop app with the phone remote-control flow                                      |                                                                                                        |
| `agent claude mcp`   | the web-search MCP server's machine-wide wiring in Claude Code ([Claude](../agents/claude.md))     | `--remove` unregisters and opts out, `--dry-run`                                                       |
| `agent cost`         | estimated token spend across proxy DBs + Codex/Claude/agy logs ([cost reporting](cost.md))         | `--days N`, `--json`, `--per-day`, `--sources`, `--no-index`, `--month`                                |
| `agent update`       | update to the latest release ([updating](../install/update.md))                                    | `--check`, `--auto-status`, `--no-verify`                                                              |
| `agent shell`        | wire rc / `$PROFILE` ([shell integration](launchers.md))                                           | `clis` installs/updates the CLIs first ([installing the CLIs](../install/clis.md)), `--remove` unwires |
| `agent uninstall`    | remove copilot-env entirely ([uninstall](../install/uninstall.md))                                 | `--yes` headless, `--dry-run`, `--force`                                                               |
| `agent --full-help`  | help for `agent` and every subcommand, every flag included                                         |                                                                                                        |

- **`agent config`'s keys,** their scopes and defaults, are the [configuration page](../reference/configuration.md).
- **`agent cost --month`** is this month from 00:00 UTC on the 1st, the period `agent credits` meters.
- **`agent install` and `agent migrate <from> <to>`** are run for you by the installer and `agent update`. You run one by hand only when a message tells you to: `agent migrate <from> <to>` after a migration step did not complete, or `agent install` to refresh the current version in place.
- **`agent settings export`** redacts every token unless `--with-credentials`. `agent settings import` is non-destructive: preferences are full-replace, credentials are preserve-if-absent, and the stores are backed up first. A rollback re-imports the backup but never deletes profiles.
- **On Windows** the same commands run via `agent` once the profile is wired, or directly:

```powershell
powershell -ExecutionPolicy Bypass -File bin\agent.ps1 <cmd>
```

## `--dry-run`

`agent <cmd> --dry-run` prints every file and store key a write would change, old -> new, and writes nothing. The commands that take it:

```text
profile add|del|auth|set|unset|sync|launch|proxy-token|start|stop|settings import|settings export <file>
claude mcp --remove
sync  config  settings import|export <file>  shell [clis]  migrate  update  install
```

## Terminal width

Every table fits the terminal: `agent profile identity`, `agent profile`, `agent profile models`, the `agent start` summary and alias table, the `agent cost` tables.

```text
width = a TTY: its size (80 on a size-less pty) -> a pipe: COLUMNS if set, else unbounded, never wraps
fits             -> the natural layout
too wide         -> the widest column shrinks first, never below its floor; a free-text column
                    (the identities `note`, the models detail, the
                    alias list) wraps at word boundaries, a header wraps between its words; a
                    path column (the `agent start` summary) splits at its column edge
floors too wide  -> one block per record: "identity: codex", then "  header: cell" per non-empty cell
```

- **The lines under the identities table** wrap the same way, with a hanging indent.
- **An exported `COLUMNS`** never overrides a TTY's own size. Down a pipe it sets the width:

```bash
agent profile identity | cat              # COLUMNS unset: the full-width lines
COLUMNS=80 agent profile identity | cat   # the 80-column layout
```

- **Every other line wraps at the logger:** a consola message is wrapped before its icon or frame goes on, each line under its own indent with the continuation one step deeper. A word wider than the line splits at the width.
- **Reports printed without a logger** (`agent health`, `agent cost`, the installer's next steps) use the same wrapper.
- **Down a pipe** nothing wraps unless `COLUMNS` is set.
- **A prompt's question and options** wrap at the prompt library, under its own frame, to the terminal's width. Down a pipe a prompt wraps at 80 columns, `COLUMNS` or not.

## Color

Every table and report uses `agent config`'s palette, and widths are always measured on the visible text.

| Element                        | Color                                                             |
| ------------------------------ | ----------------------------------------------------------------- |
| headers and headings           | bold                                                              |
| the key column                 | cyan                                                              |
| status words                   | by tone: green healthy, yellow needs a hand, red failed, dim idle |
| notes                          | dim                                                               |
| a warning, an error, a success | yellow, red, green                                                |

Color is on in a TTY and off down a pipe, under `NO_COLOR=1`, or with `TERM=dumb`.
