---
title: Configuration
group: Reference
order: 1
---

# Configuration

`agent config` is the typed preference store, and this page is its reference: every key, its scope, its default, and what it changes.

```bash
agent config get                                   # every machine key and shared default, with its origin
agent config set daemon.auto-start true            # a machine key
agent config set daemon.auto-start=true            # the same, in one word
agent config unset daemon.idle-timeout             # back to its built-in default
agent config set proxy.small-model gpt-5           # the shared default every profile follows
agent profile set static-key codex                 # a profile key, for the default profile
agent profile work set proxy.small-model gpt-5-codex   # work overrides the shared default
agent profile work get proxy.small-model           # what that profile's daemon uses, and where it came from
```

## Scope and precedence

Every key has one scope, and every read resolves the same way: the first layer that holds a value wins.

```text
the value of a key, for one run
|-- the run passed a flag or env var for it?    yes -> that value           (every scope)
|-- the profile's section holds it?             yes -> that value           (profile keys; a named profile's override)
|-- the global map holds it?                    yes -> that value           (the shared default; global keys)
`-- none of them                                     the built-in default
```

- **`profile`:** the value follows the credential, and `default` is a profile like any other. `agent profile [<name>] set|get|unset`.
- **`profile-default`:** the shared default every profile follows. `agent config` sets it; `agent profile <name> set` overrides it for one named profile. The default profile never carries an override of its own.
- **`global`:** how this machine runs; a profile never carries it. `agent config set|get|unset`.

The two faces:

- **One store.** With no name, `agent profile set|unset|get` of a shared default is an alias of `agent config set|unset|get`: the same store bytes, the same output.
- **Refused:** a machine key under `agent profile set`, or a profile key under `agent config set`, names the other face's verb.
- **Both** take `set <key> <value>` or `set <key>=<value>`, split at the first `=`, so a URL value keeps its `?a=b`.

What a keyless `get` prints, one line per key:

```text
$ agent config
1 of 42 keys set (*).  Verbs and rules: agent config --help

Shared defaults
    antigravity.models                  auto                              auto|model ids  agy's model list; auto=catalog
    ...
  * proxy.small-model                   gpt-5 (default gpt-small)         model id        The proxy's small/fast model

Global
    antigravity.enabled                 true                              bool            Manage Antigravity (agy)
    ...
```

| Section           | `agent config get`           | `agent profile [<name>] get`            |
| ----------------- | ---------------------------- | --------------------------------------- |
| `Profile <name>`  | not printed                  | the `profile` keys, first               |
| `Shared defaults` | the `profile-default` groups | the same, as this profile resolves them |
| `Global`          | the `global` keys            | not printed                             |

- **A starred row** is stored; `(default <x>)` beside its value is what it replaced.
- **In a profile's view,** a shared key's row says `(shared)` when it follows the stored shared default; an override shows beside it the value the profile would inherit without it, when there is one.
- **`agent config --help`** says the scoping rules once, then prints the same listing.
- **`get <key>`** prints the value alone on stdout; stderr has its origin, type, default, scope, and when a change applies.
- **A value wider than its column** (a URL) shows its ends around `...`; `get <key>` prints it whole.
- **A narrow terminal** cuts a long line at its measured width; the listing itself never wraps a line.

Where the keys live on disk, `~/.local/share/copilot-env/state.json`:

```text
state.json
|-- global             the global keys and the shared defaults, under the names below
|-- profiles.<name>    the profile keys, a named profile's overrides, and the state keys
|                      the commands write (the credential slot, the Codex catalog throttle)
`-- ownership          the wiring commands' ledger of the files they wrote
```

A state key is refused by `set` and `unset` by name, naming the command that owns it.

## The agents you use

Every agent has an `<agent>.enabled` key, `true` by default. Off, copilot-env leaves that agent alone.

```bash
agent config set grok.enabled false          # grok is yours to run; copilot-env stops managing it
agent config set antigravity.enabled false
agent init                                   # wires Claude Code, Codex, and OpenCode
```

- **Off:** `agent init`, `agent profile [<name>] add` and `sync`, and `agent sync` skip the agent and leave its files as they are; `agent health` has no rows for it, `agent profile env` defines no launcher for it, and `agent profile identity` has no column for it. A verb that names it (`--grok`, `agent health --scope grok`, `agent profile launch grok`) says it is off.
- **On again:** `agent config set grok.enabled true`, then `agent init` or `agent profile [<name>] sync` wires it.
- **A credential baked into an off agent's file stays there:** `agent auth` lists the holders the profile's `static-key` names, with the agent's switch to run before the rewire.
- **`agent shell clis`** still installs or updates every CLI, on or off: the keys govern the wiring and the commands above, not the installers.
- **Uninstall and `agent profile <name> del`** still clean up every agent, on or off.

## profile

| Key           | Scope     | Default                       | Effect                         |
| ------------- | --------- | ----------------------------- | ------------------------------ |
| `host`        | `profile` | `auto`                        | Copilot API host; auto probes  |
| `identity`    | `profile` | `auto` (probe per credential) | Client identity; auto probes   |
| `passthrough` | `profile` | `auto`                        | Send a PAT as-is; auto detects |
| `static-key`  | `profile` | `none`                        | Which configs bake the token   |

- **`passthrough`:** a PAT cannot do the proxy's token exchange, so `agent start` sends it as the bearer itself. `auto` detects a PAT; `on` / `off` force it.
- **`static-key`:** which agents' configs carry the credential value in place of a helper command: `none`, `claude`, `codex`, or `all`. Antigravity's and Grok's renderings always carry it ([how agy is wired](../agents/antigravity.md#how-agy-is-wired), [how grok is wired](../agents/grok.md#how-grok-is-wired)); OpenCode's lives in the key file its config references, in both modes ([OpenCode](../agents/opencode.md)).
- **A baked value does not follow `agent auth`** on the default profile: re-run `agent init` after it.

## daemon

| Key                       | Scope    | Default           | Effect                         |
| ------------------------- | -------- | ----------------- | ------------------------------ |
| `daemon.auto-start`       | `global` | `false`           | Auto-start and idle-stop proxy |
| `daemon.idle-timeout`     | `global` | `3600`            | Idle stop in seconds; 0 never  |
| `daemon.min-port`         | `global` | `1024`            | Lowest proxy port to try       |
| `daemon.max-port`         | `global` | `65535`           | Highest proxy port to try      |
| `daemon.port`             | `global` | `4141`            | Proxy port; next free if busy  |
| `daemon.logs`             | `global` | `false`           | Request log in `<home>/logs`   |
| `daemon.version`          | `global` | latest (floated)  | Pin the proxy version or tag   |
| `daemon.release-cooldown` | `global` | `604800` (7 days) | Min proxy release age, seconds |
| `daemon.strict-port`      | `global` | `false`           | Busy port fails (default only) |

`daemon.auto-start` and `daemon.idle-timeout` are the [managed lifecycle](../use/proxy.md#managed-proxy-lifecycle-auto-start); `daemon.version` and `daemon.release-cooldown` are the [proxy float](#environment-overrides).

## proxy

| Key                                  | Scope             | Default     | Effect                         |
| ------------------------------------ | ----------------- | ----------- | ------------------------------ |
| `proxy.alpha-search.codex-priority`  | `profile-default` | `true`      | Prefer Codex for /alpha/search |
| `proxy.alpha-search.model`           | `profile-default` | `gpt-small` | /alpha/search fallback model   |
| `proxy.claude-auto-model`            | `profile-default` | unset       | Claude security-monitor model  |
| `proxy.claude-token-multiplier`      | `profile-default` | `1.15`      | Claude token count multiplier  |
| `proxy.message-websearch-model`      | `profile-default` | `gpt-small` | Web-search model, Messages+MCP |
| `proxy.messages-api`                 | `profile-default` | `true`      | Prefer the native Messages API |
| `proxy.responses.context-management` | `profile-default` | `false`     | Responses context management   |
| `proxy.responses.websearch`          | `profile-default` | `true`      | Responses API web search       |
| `proxy.responses.websocket`          | `profile-default` | `true`      | Responses API over WebSocket   |
| `proxy.small-model`                  | `profile-default` | `gpt-small` | The proxy's small/fast model   |

- **When a change applies:** at `agent start`. The keys are projected into the proxy's own `config.json`, resolved for the daemon's profile, so changing one needs that daemon restarted.
- **Where:** the daemon's profile home, `~/.local/share/copilot-env/profiles/<name>/config.json`, with `default` as the default profile's name.
- **One exception:** the MCP `web_search` tool reads `proxy.message-websearch-model` fresh on every call ([web search](../agents/claude.md#web-search-for-claude-code)).
- **The three model keys at their default** name the `gpt-small` alias, which `agent start` resolves over the daemon's catalog once it is up: the newest lightweight GPT it lists. Until that pass, and when the catalog cannot be read, the proxy's own defaults stand.
- **With no lightweight GPT listed,** the cheapest model that fits the key lands instead and `agent start` says so: a Responses model for the two search keys, any chat model for the small model. With nothing that fits, the path is cleared and the proxy's own default stands.
- **A stored value** lands as stored, listed or not. A stored alias lands what it resolves to once the catalog is read; one the catalog cannot resolve lands as the word.

### Model aliases

The proxy's four model keys (`proxy.small-model`, `proxy.alpha-search.model`, `proxy.message-websearch-model`, `proxy.claude-auto-model`) and the MCP `web_search` tool take an alias beside a catalog id; the probe keys take an id alone. Each alias resolves over the catalog read at the time (the daemon's at `agent start`, the credential's once per MCP server run), so it follows the catalog as models come and go.

| Alias                        | Resolves to                                                      |
| ---------------------------- | ---------------------------------------------------------------- |
| `gpt-latest`                 | the newest GPT outside the reduced tiers                         |
| `gpt-small`                  | the newest GPT in Copilot's `lightweight` tier                   |
| `claude-latest`              | the newest `fable`, else the newest `opus`; absent with neither  |
| `claude-small`               | the newest model of the cheapest Claude family you can pick      |
| `<family>` (`opus`, `haiku`) | the newest model of that Claude family, its `[1m]` sibling first |

- **The two small aliases** pick only among the models Copilot lets you pick. The other aliases read the whole catalog.
- **The proxy** resolves an alias on a request; the model keys above land the resolved id at `agent start`, which prints the daemon's alias table.
- **The MCP `web_search` tool** reads the key on every call and resolves an alias over the credential's own catalog, read once per server run.
- **What an alias resolves to today:** `agent models --<harness>` shows each alias beside the model the catalog picks for it, `agent models --proxy` the running daemon's own mappings, and `--json` carries the map under `aliases`. Plain `agent models`, the merged view, leaves `gpt-small` and `claude-small` out.

## codex

| Key                   | Scope    | Default | Effect                        |
| --------------------- | -------- | ------- | ----------------------------- |
| `codex.enabled`       | `global` | `true`  | Manage Codex                  |
| `codex.home`          | `global` | `auto`  | Codex home root; auto detects |
| `codex.host`          | `global` | `false` | Codex home per host (POSIX)   |
| `codex.model-catalog` | `global` | `false` | Patch the Codex model catalog |
| `codex.wire-mcp`      | `global` | `true`  | Direct Codex web search       |

`codex.home` at `auto` is `~/.codex`, or the shell's own `CODEX_HOME` while `codex.host` is off (never copilot-env's farm export); `codex.host` builds its farm under whichever `codex.home` resolves to.

`codex.model-catalog` and `codex.host` are the [Codex page](../agents/codex.md): what the catalog holds, when it applies, and what the per-host farm builds. `codex.wire-mcp` is its [web search](../agents/codex.md#web-search) section.

## claude

| Key                     | Scope    | Default | Effect                        |
| ----------------------- | -------- | ------- | ----------------------------- |
| `claude.desktop`        | `global` | `true`  | Also wire Claude Desktop      |
| `claude.desktop-effort` | `global` | `high`  | Claude Desktop default effort |
| `claude.enabled`        | `global` | `true`  | Manage Claude Code            |
| `claude.wire-mcp`       | `global` | `true`  | Direct Claude Code web search |

`claude.wire-mcp` is the opt-out for [web search](../agents/claude.md#web-search-for-claude-code), one of the five `<agent>.wire-mcp` keys, each its agent's own; `claude.desktop` and `claude.desktop-effort` are [Claude Desktop](../agents/claude.md#claude-desktop).

## antigravity

| Key                    | Scope             | Default | Effect                         |
| ---------------------- | ----------------- | ------- | ------------------------------ |
| `antigravity.enabled`  | `global`          | `true`  | Manage Antigravity (agy)       |
| `antigravity.models`   | `profile-default` | `auto`  | agy's model list; auto=catalog |
| `antigravity.wire-mcp` | `global`          | `true`  | Direct agy web search          |

`antigravity.models` is the picker agy shows, the [Antigravity page](../agents/antigravity.md) says why it is rendered at all: `auto` lists Copilot's chat-completions models, a comma list replaces the whole picker. `antigravity.wire-mcp` is the web-search MCP server in agy's own MCP config ([how agy is wired](../agents/antigravity.md#how-agy-is-wired)).

## grok

| Key             | Scope             | Default | Effect                        |
| --------------- | ----------------- | ------- | ----------------------------- |
| `grok.enabled`  | `global`          | `true`  | Manage grok                   |
| `grok.models`   | `profile-default` | `auto`  | grok model list; auto=catalog |
| `grok.wire-mcp` | `global`          | `true`  | Direct grok web search        |

`grok.models` is the set of Copilot tables grok's picker gains, the [Grok page](../agents/grok.md#the-model-picker) says why they are rendered at all: `auto` lists the catalog's chat models on a route grok posts, each table on the route the model lists (`chat_completions`, or `responses` for a model on `/responses` alone), a comma list names the tables (grok's built-ins stay in its picker).

`grok.wire-mcp` is the web-search MCP server in grok's `config.toml` ([how grok is wired](../agents/grok.md#how-grok-is-wired)).

## opencode

| Key                 | Scope             | Default | Effect                        |
| ------------------- | ----------------- | ------- | ----------------------------- |
| `opencode.enabled`  | `global`          | `true`  | Manage OpenCode               |
| `opencode.models`   | `profile-default` | `auto`  | OpenCode models; auto=catalog |
| `opencode.wire-mcp` | `global`          | `true`  | Direct OpenCode web search    |

`opencode.models` is the set of Copilot models OpenCode's `copilot-env` provider lists, the [OpenCode page](../agents/opencode.md) says why they are rendered at all: `auto` lists the catalog's chat models on a route OpenCode posts, each on the route the model lists (`/v1/messages`, else `/responses`, else `/chat/completions`), a comma list names the models (OpenCode's own providers stay). `opencode.wire-mcp` is the web-search MCP server in `opencode.json` ([how OpenCode is wired](../agents/opencode.md#how-opencode-is-wired)).

## probe

| Key                  | Scope             | Default               | Effect                      |
| -------------------- | ----------------- | --------------------- | --------------------------- |
| `probe.claude-model` | `profile-default` | unset: the rule below | Direct probe's claude model |
| `probe.codex-model`  | `profile-default` | unset: the rule below | Direct probe's codex model  |

The Direct probe behind `auto` runs each CLI's read-only smoke prompt against a throwaway Direct config. It runs on `agent profile add` with neither `--direct` nor `--proxy`, and on `agent profile <name> add --auto` with that profile's own value; a re-render of a recorded mode never probes.

```bash
agent config set probe.claude-model claude-sonnet-5
```

- **A set value** is the model that prompt runs, sent as-is: no alias, no catalog check.
- **Claude, unset:** the smoke runs `--model haiku`. The CLI resolves its own alias, so it sends no reasoning-effort field a Copilot model may lack. Should Copilot reject that model, the newest claude model in the catalog is tried once; any other failure stops with its reason.
- **Codex, unset:** a reduced GPT tier (`mini`, `nano`) from the catalog, else its first codex-servable model.

## shell

| Key               | Scope    | Default | Effect                   |
| ----------------- | -------- | ------- | ------------------------ |
| `shell.launchers` | `global` | `false` | Shell launcher functions |

The functions are described under [launchers](../use/launchers.md#launchers). `agent shell clis` sets the key to `true` ([installing the CLIs](../install/clis.md)).

## update

| Key                        | Scope    | Default | Effect                     |
| -------------------------- | -------- | ------- | -------------------------- |
| `update.auto`              | `global` | `false` | Daily self-update at start |
| `update.cooldown`          | `global` | unset   | Min release age in days    |
| `update.verify-provenance` | `global` | `true`  | Sigstore-verify updates    |

- **`update.cooldown`, unset:** none by hand, `7` for `update.auto`.

What `agent update` verifies is under [updating](../install/update.md); `agent update --auto-status` shows the last check `update.auto` made.

## cost

| Key                       | Scope    | Default | Effect                         |
| ------------------------- | -------- | ------- | ------------------------------ |
| `cost.pricing-url`        | `global` | below   | OpenRouter models API URL      |
| `cost.github-pricing-url` | `global` | below   | GitHub's Copilot rate card URL |
| `cost.credits-target`     | `global` | none    | Monthly credits to stay under  |

- **`cost.pricing-url` default:** `https://openrouter.ai/api/v1/models`
- **`cost.github-pricing-url` default:** `https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml`

What `agent cost` reads and stores is under [cost reporting](../use/cost.md).

## Environment overrides

An env var wins over a stored `agent config` value. copilot-env also loads local defaults from root `.env` when running its TypeScript entry points; already-set shell variables win over that file.

| Variable                                | Overrides                 | Effect                                   |
| --------------------------------------- | ------------------------- | ---------------------------------------- |
| `COPILOT_API_IDLE_TIMEOUT=<seconds>`    | `daemon.idle-timeout`     | this run's managed-lifecycle idle window |
| `COPILOT_API_VERSION=<version\|tag>`    | `daemon.version`          | pin the proxy to a release               |
| `COPILOT_API_MIN_RELEASE_AGE=<seconds>` | `daemon.release-cooldown` | the cooldown window; `0` = no cooldown   |
| `COPILOT_CREDITS_TARGET=<credits>`      | `cost.credits-target`     | the monthly credits target               |

- **`COPILOT_API_VERSION`:** the pin bypasses the cooldown and float bounds at install. `agent start` still refuses a proxy below the version floor.
- **`COPILOT_CREDITS_TARGET`** is the monthly credits `agent credits` paces against.
- **`agent credits --target`** beats both the variable and the key for one run.

Without a pin, the proxy float picks its own version:

```text
npm publish times -> the newest version at least the cooldown window old -> clamped to the bounds in copilot-env.config

the cooldown window
|-- COPILOT_API_MIN_RELEASE_AGE is set?     yes -> that many seconds
|-- daemon.release-cooldown is stored?      yes -> that many seconds
`-- neither                                      7 days (tracks minimumReleaseAge under [install] in bunfig.toml)
```
