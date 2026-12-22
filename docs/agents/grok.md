---
title: Grok
group: Agents
order: 4
---

# Grok

What Grok (`grok`) gets beyond the wiring every harness shares: model tables in its own `config.toml`, one per Copilot model, a credential reaching grok through its environment, and telemetry off. The key is the [`grok.*` group](../reference/configuration.md#grok); the files are on the [files page](../reference/files.md#grok).

Every grok behavior on this page was observed on grok 1.0.106 (2026-12-09 and 2026-12-10), as the Antigravity page's were on agy 1.5.25; the telemetry switches come from the guide grok 1.0.116 ships. None is a vendor guarantee.

## How grok is wired

grok reads its config from `GROK_HOME` (default `~/.grok`). copilot-env writes managed `[model.<id>]` tables into that `config.toml`, points `[models] default` at the first, and renders the credential value into a file of its own; `agent profile env` exports it, and `gk` / `gk --profile <name>` lay it over the start.

```text
~/.grok/config.toml                               the default profile (GROK_HOME when set)
<copilot-env home>/grok/<name>/config.toml        a named profile: its own GROK_HOME
  [model."<id>"]                                  one table per picker model
    model        = "<id>"                         the id Copilot serves
    base_url     = Direct: https://<copilot host>   proxy: http://127.0.0.1:<port>/v1
    api_backend  = "chat_completions" | "responses"  the route Copilot lists for the model
    env_key      = "COPILOT_ENV_GROK_API_KEY"     the credential, never the value
    extra_headers                                 Direct only: the request headers Copilot expects
    context_window, name                          from Copilot's catalog, where listed
    reasoning_efforts                             the efforts Copilot lists for the model, where it lists any
  [models]
    default         = "<first id>"                the turn's model
    session_summary = "<first id>"                the session-title call
<copilot-env home>/grok/<name>.env.json           COPILOT_ENV_GROK_API_KEY = the value
```

- **The credential is always the value.** grok 1.0.106 ran its `[auth_provider]` command in none of the probe's five starts (observed, not documented), and `api_key` would bake the value into your `config.toml`, so the `static-key` scope does not name grok: every table reads `COPILOT_ENV_GROK_API_KEY`, and the rendering carries the GitHub credential on Direct and the daemon's key on the proxy.
- **The variable must reach grok.** `gk` sets it for the start, and the shell wrapper evals the default profile's `agent profile env` in every new shell (which also clears the `GROK_*` and `XAI_*` variables that would steer grok elsewhere), so a bare `grok` works there too. Without it grok sends no credential and logs `model's own key did not resolve`.
- **Your keys survive.** copilot-env rewrites only the fields it manages inside the tables it owns (a `temperature` you add stays), the two `[models]` roles while they still hold the value it wrote, and the telemetry switches ([below](#telemetry)).
- **Your tables stay yours.** A `[model.<id>]` of yours under a picker id is left alone and dropped from the picker.
- **A `[models]` role (`default`, `session_summary`) goes three ways.** Still holding the value copilot-env wrote, it follows the picker. Changed by you to any table, yours or ours, it is yours and stays (a `default` outside the managed tables makes health and `gk` report the selection as yours). Naming no table at all, it is re-pinned by the next sync.
- **`session_summary` is pinned** because grok 1.0.106 otherwise titled every session with its built-in `grok-4.6`, a request Copilot refused (two failing calls per session in the probe). The other `[models]` roles (`web_search`, `image_description`, `prompt_suggestion`) stay yours.
- **A named profile has its own home,** so its sessions, logs, and `auth.json` sit under `<copilot-env home>/grok/<name>/`; `agent profile <name> del` removes the home whole.
- **grok reads Claude Code's settings too.** grok 1.0.106 runs the `SessionStart` hooks and the MCP servers it finds in `~/.claude.json`, so a `gk` start can write what those hooks write (files under `~/.claude/projects/` in the probe); that is grok's own behavior. copilot-env's own probes (`agent init`'s Direct detect) run grok in a scratch home where it finds no Claude settings.
- **The web-search MCP server lands in `config.toml` too,** as `[mcp_servers.copilot-env]`, on a Direct default while `grok.wire-mcp` is on; a proxy default, or the key off, removes it at the next pass. The table puts `gh`'s directory in front of `${PATH}` (grok expands it) for a `gh-cli` credential.
- **`agent mcp` reports that table alone.** grok also finds the entry Claude Code's `~/.claude.json` holds; its own table wins over that copy.
- **Direct sends grok's own identity.** grok's requests carry its own User-Agent (`grok-shell/<version>`), which cannot form the identity Claude and Codex send. Direct therefore uses the first integration id Copilot accepts under it (`copilot-developer-cli`, then `copilot-developer-sandbox`, then `vscode-chat`), asked at every explicit wiring pass (`init`, `add`, `sync`) and never stored.
- **Every report names that id.** The tables' `extra_headers`, the picker, `agent profile models --grok`, health, and `--check` all name it; a pin (`agent profile set identity <id> --grok`) stands as set. A plain `gk` start re-renders with the id the tables already carry and asks Copilot nothing; a pass Copilot did not answer keeps it too, and health then shows it unverified.
- **A seat that accepts none** renders no table and says so once; a later `gk` start creates none either and refuses with the sync. `agent init --proxy` carries grok through the daemon's identity, and health is red with that remedy until then.
- **A credential Copilot refuses outright** (a 401 or 403 on the first probe) is reported as the credential, never as grok's identity: the pass writes nothing, so the tables and the token stand, and the line names `agent auth --provider <provider>`, then the sync (bare `agent auth` keeps a token that still resolves). Health probing a refused token is red with the same remedy, never the proxy.
- **`grok` is installed by the vendor's own installer** through `agent shell clis` ([installing the CLIs](../install/clis.md)).
- **An installed `grok` is found from a PATH without it:** `gk`, `agent health`, and `agent init`'s Direct detect look in `~/.grok/bin` (`GROK_BIN_DIR` when set) after PATH, where the installer put it.

## The model picker

grok 1.0.106 sent no model-list request to a table's `base_url` in any probed start: a Copilot model reaches grok's picker only as a `[model.<id>]` table, so the wiring renders the tables. They sit beside grok's own built-in models in the picker (`grok models` on 1.0.106 listed `grok-4.6` and `grok-4.5` ahead of them).

- **`auto` (the default):** every chat model Copilot's catalog lists for grok, in catalog order, each table with the name, context window, and reasoning efforts the catalog lists. On Direct it is the catalog grok's own requests see (grok's User-Agent with the integration id Copilot accepts under it); on the proxy, the one the daemon fetches as itself (`codex_exec`).
- **Each table's `api_backend` follows the model's route.** A model listing `/chat/completions` gets `chat_completions`; one listing `/responses` alone gets `responses` (`grok-4.6`, `grok-4.7`, and the GPT and MAI families on a seat that lists them). `base_url` is the same for both: grok appends the route to it as written, and the daemon serves both routes.
- **Each table declares the efforts Copilot lists for its model** (`reasoning_efforts` rows), so grok's `/effort` menu, `--effort`, and an ACP client's effort picker offer exactly those: `low` to `xhigh` for `grok-4.7`, `none` to `max` on some GPT ids, none for `claude-haiku-4.5` (no rows, no menu). The default row is `medium` where listed, else the first; `[models] default_reasoning_effort` and `/effort` override it.
- **Copilot's `grok-4.6` takes the place of xAI's.** grok 1.0.106 has a built-in `grok-4.6`; a managed table under that id stands in for it while the table stands (`grok models` lists the id once, `-m grok-4.6` posts to Copilot), its effort menu Copilot's list and its preselected effort the built-in's `high`. Without the table, the id is grok's own again, as in a fresh home.
- **Copilot's legacy ids stay out.** `gpt-4o` and its dated kin are listed for no picker and with no route, so no table is rendered for them, though `/chat/completions` still answers them.
- **A comma list:** `agent config set grok.models claude-sonnet-5.5,grok-4.6` names the managed tables at the next wiring pass (grok's built-ins stay). An explicit pass (`init`, `add`, `sync`) takes each id's route, name, limits, and reasoning efforts from the catalog; when the fetch fails or omits the id, its table's values stand, and an id with no table lands on the chat route until the catalog lists it on one grok posts.
- **A failed catalog fetch** keeps the previous tables (under a comma list, the listed ids' values) and says so. With none to keep under `auto`, no table lands and the empty picker is said with its cause: the pair the fetch ran as and the count it saw when Copilot answered (`0 chat-completions or responses models under grok-shell with copilot-developer-cli`), else the failure (a status, a timeout).
- **`agent init --direct` prints no `gk` launch hint** for a grok that rendered no table and names the repair instead. An explicit pass (`init`, `add`, `sync`) asks Copilot for the catalog and falls back when it fails; a plain `gk` start reuses the tables and asks nothing.
- **An empty picker reads the same everywhere:** `gk` / `gkx` refuse, naming the sync and the key; the health `--live` probe refuses; `agent profile env` exports none of grok's variables and says so on stderr; health is red. A fresh default with nothing of copilot-env's in it reads OK, with the setup guidance.
- **`gk -m <id>` and a `GROK_DEFAULT_MODEL` you export pick the table for a run** (grok's order: the flag, the variable, then `[models] default`). `gk` and `agent profile env` judge the table that will get the request. An id outside the managed tables, or a managed table whose `base_url` left this profile's route, answers outside copilot-env's wiring, so the start is refused by name.
- **The health `--live` probe runs the rendered `[models] default`,** pinned with `-m`, and drops the variable; its pass is either of grok's result shapes.

## Telemetry

Every grok wiring pass turns grok's own telemetry off in the profile's `config.toml`; `agent uninstall` takes the switches back with the tables. The [files page](../reference/files.md#grok) names the keys.

- **Off:** product analytics and usage metrics, crash reports, session-trace uploads, and the feedback system (`/feedback`, with the `send_feedback` tool that follows it).
- **A switch you set on** is turned off again at the next pass. One you had set off already in the default's `config.toml` (`telemetry = "off"` included) stays yours, `agent uninstall` included; a named profile's home goes whole with the profile.
- **Yours:** `/privacy` (coding-data retention and training), a setting of your xAI account; and an OpenTelemetry stream to your own collector, an opt-in grok never turns on by itself.
- **A `GROK_TELEMETRY_*`, `GROK_ERROR_REPORTING`, or `GROK_FEEDBACK_ENABLED` export in your shell** wins over the file; the launchers leave it alone.
- **The keys are grok's own,** named in the user guide grok 1.0.116 ships (`~/.grok/docs/user-guide/05-configuration.md`, Telemetry); the live docs site did not list them (2026-12-22).

## Health

`agent health --scope grok` reads `config.toml` and the rendering and reports the mode, the selected table's `base_url` (judged against this profile's Copilot host or daemon port), the identity the table sends, and the picker, with the id that stands in for a grok built-in said.

The identity is judged against the one Copilot accepts under grok's User-Agent now, or shown unverified when Copilot cannot be reached; the JSON row's `directAuth` is `null`, as grok runs no command slot.

The selected table carrying `api_key` or an `Authorization` header (its own, or the global `[models] extra_headers`), a backend other than `chat_completions` or `responses`, or an id matched by `[models] disabled_models`, is reported with the repair.

A `session_summary` that is unset or names no table at all is reported with the sync, which re-pins it (the one rule both roles follow, above); one naming your own table is left alone.

- **grok's `agent` back in its bin dir is a row,** with the repair `agent shell clis` ([installing the CLIs](../install/clis.md#what-each-installer-writes) says which shell to run it from). `GROK_DISABLE_AUTOUPDATER=1` keeps grok's auto-updater from re-linking it: `agent profile env` exports it beside the credential, and the `gk` plan, the health `--live` probe, and `agent init`'s Direct detect set it on the starts they make.

`--live` adds a real `grok -p` through the profile's home and rendering, pinned with `-m` to the rendered `[models] default` ([health checks](../use/health.md#--live)).
