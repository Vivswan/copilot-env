---
title: Grok
group: Agents
order: 4
---

# Grok

What Grok (`grok`) gets beyond the wiring every harness shares: model tables in its own `config.toml`, one per Copilot model, and a credential that reaches grok through its environment. The key is the [`grok.*` group](../reference/configuration.md#grok); the files are on the [files page](../reference/files.md#grok). Every grok behavior on this page was observed on grok 1.0.106 (2026-12-09), as the Antigravity page's were on agy 1.5.25; none is a vendor guarantee.

## How grok is wired

grok reads its config from `GROK_HOME` (default `~/.grok`). copilot-env writes managed `[model.<id>]` tables into that `config.toml`, points `[models] default` at the first, and renders the credential value into a file of its own; `agent profile env` exports it, and `gk` / `gk --profile <name>` lay it over the start.

```text
~/.grok/config.toml                               the default profile (GROK_HOME when set)
<copilot-env home>/grok/<name>/config.toml        a named profile: its own GROK_HOME
  [model."<id>"]                                  one table per picker model
    model        = "<id>"                         the id Copilot serves
    base_url     = Direct: https://<copilot host>   proxy: http://127.0.0.1:<port>/v1
    api_backend  = "chat_completions"
    env_key      = "COPILOT_ENV_GROK_API_KEY"     the credential, never the value
    extra_headers                                 Direct only: the request headers Copilot expects
    context_window, name                          from Copilot's catalog, where listed
  [models]
    default         = "<first id>"                the turn's model
    session_summary = "<first id>"                the session-title call
<copilot-env home>/grok/<name>.env.json           COPILOT_ENV_GROK_API_KEY = the value
```

- **The credential is always the value.** grok 1.0.106 ran its `[auth_provider]` command in none of the probe's five starts (observed, not documented), and `api_key` would bake the value into your `config.toml`, so the `static-key` scope does not name grok: every table reads `COPILOT_ENV_GROK_API_KEY`, and the rendering carries the GitHub credential on Direct and the daemon's key on the proxy.
- **The variable must reach grok.** `gk` sets it for the start, and the shell wrapper evals the default profile's `agent profile env` in every new shell (which also clears the `GROK_*` and `XAI_*` variables that would steer grok elsewhere), so a bare `grok` works there too. Without it grok sends no credential and logs `model's own key did not resolve`.
- **Your keys survive.** copilot-env rewrites only the fields it manages inside the tables it owns (a `temperature` you add stays) and the two `[models]` roles while they still hold the value it wrote.
- **Your tables stay yours.** A `[model.<id>]` of yours under a picker id is left alone and dropped from the picker.
- **A `[models]` role (`default`, `session_summary`) goes three ways.** Still holding the value copilot-env wrote, it follows the picker. Changed by you to any table, yours or ours, it is yours and stays (a `default` outside the managed tables makes health and `gk` report the selection as yours). Naming no table at all, it is re-pinned by the next sync.
- **`session_summary` is pinned** because grok 1.0.106 otherwise titled every session with its built-in `grok-4.6`, a request Copilot refused (two failing calls per session in the probe). The other `[models]` roles (`web_search`, `image_description`, `prompt_suggestion`) stay yours.
- **A named profile has its own home,** so its sessions, logs, and `auth.json` sit under `<copilot-env home>/grok/<name>/`; `agent profile <name> del` removes the home whole.
- **`grok` is installed by the vendor's own installer** through `agent shell clis` ([installing the CLIs](../install/clis.md)).

## The model picker

grok 1.0.106 sent no model-list request to a table's `base_url` in any probed start: a Copilot model reaches grok's picker only as a `[model.<id>]` table, so the wiring renders the tables. They sit beside grok's own built-in models in the picker (`grok models` on 1.0.106 listed `grok-4.6` and `grok-4.5` ahead of them).

- **`auto` (the default):** Copilot's catalog narrowed to the models that serve `/chat/completions`, in catalog order, each table with the name and context window the catalog lists. On Direct it is the catalog grok's own requests see (grok's User-Agent with the profile's identity); on the proxy, the one the daemon fetches as itself (`codex_exec`).
- **A comma list:** `agent config set grok.models claude-sonnet-5.5,gpt-4o-mini` names the managed tables at the next wiring pass (grok's built-ins stay); a listed id keeps the limits its table already carried.
- **A failed catalog fetch** keeps the previous tables and says so; with none to keep, no table lands and the empty picker is said. An explicit pass (`init`, `add`, `sync`) asks Copilot for the catalog and falls back when it fails; a plain `gk` start reuses the tables and asks nothing.
- **An empty picker reads the same everywhere:** `gk` / `gkx` refuse, naming the sync and the key; the health `--live` probe refuses; `agent profile env` exports none of grok's variables and says so on stderr; health is red. A fresh default with nothing of copilot-env's in it reads OK, with the setup guidance.
- **`gk -m <id>` and a `GROK_DEFAULT_MODEL` you export pick the table for a run** (grok's order: the flag, the variable, then `[models] default`). `gk` and `agent profile env` judge the table that will get the request. An id outside the managed tables, or a managed table whose `base_url` left this profile's route, answers outside copilot-env's wiring, so the start is refused by name.
- **The health `--live` probe runs the rendered `[models] default`,** pinned with `-m`, and drops the variable; its pass is either of grok's result shapes.

## Health

`agent health --scope grok` reads `config.toml` and the rendering and reports the mode, the selected table's `base_url` (judged against this profile's Copilot host or daemon port), and the picker. A table carrying `api_key` or an `Authorization` header (its own, or the global `[models] extra_headers`), or a selected id matched by `[models] disabled_models`, is reported with the repair.

A `session_summary` that is unset or names no table at all is reported with the sync, which re-pins it (the one rule both roles follow, above); one naming your own table is left alone.

`--live` adds a real `grok -p` through the profile's home and rendering, pinned with `-m` to the rendered `[models] default` ([health checks](../use/health.md#--live)).
