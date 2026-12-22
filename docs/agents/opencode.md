---
title: OpenCode
group: Agents
order: 5
---

# OpenCode

What OpenCode (`opencode`, OpenCode 2) gets beyond the wiring every harness shares: a provider entry in its own `opencode.json`, one model per Copilot model, and a credential reaching OpenCode through a key file the entry names. The key is the `opencode.*` group of `agent config`; the launchers are `oc` and `ocx`. Every OpenCode behavior here was observed in a scratch HOME on Linux (OpenCode 2.5.1, 2026-12-11), never a vendor promise.

## How OpenCode is wired

OpenCode reads its global config from `$OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. copilot-env writes a managed provider entry into the `opencode.json` there, points `model` at the entry's first model, and renders the credential value into a key file of its own; `oc` / `oc --profile <name>` start OpenCode on that wiring.

```text
~/.config/opencode/opencode.json                 the default profile (OPENCODE_CONFIG_DIR when set)
<copilot-env home>/opencode/<name>/opencode.json  a named profile: its own OPENCODE_CONFIG_DIR, its opencode.db beside it
  providers.copilot-env                            the managed entry
    name      = "GitHub Copilot (copilot-env)"
    package   = "@opencode/ai/providers/openai-compatible"
    settings.baseURL = Direct: https://<copilot host>   proxy: http://127.0.0.1:<port>/v1
    settings.apiKey  = "{file:<key path>}"               the credential, never the value
    headers                                          Direct only: the request headers Copilot expects
    models.<id>                                      one per picker model: name and limit from Copilot's catalog
      package   = the wire the model lists             anthropic (/v1/messages), openai-compatible/responses (/responses), none (chat)
      settings.baseURL, headers.Authorization         Direct, messages wire only (below)
  model = "copilot-env/<first id>"                 the selection
<copilot-env home>/opencode/<name>.key            the credential value, one line, owner-only
```

- **The credential is always the value, in a file of ours.** OpenCode 2.5.1 has no command slot, a literal `apiKey` would bake the value into your `opencode.json`, and an `{env:}` reference is read once by the shared background service (the environment of its first start). A `{file:}` reference is read at every config load, service alive or not.
- **So the `static-key` scope does not name OpenCode.** The entry names the key file, which carries the GitHub credential on Direct and the daemon's key on the proxy.
- **`agent profile env` exports nothing for OpenCode.** A bare `opencode` reads the same file `oc` does. The one thing it clears is an `OPENCODE_CONFIG_DIR` or `OPENCODE_DB` that names a named home of copilot-env's (a stale `agent profile <name> env` in the shell).
- **The launchers and the prompt probes start OpenCode with `--standalone`.** `opencode models` and `opencode auth list` spawn a background service that survives them; `opencode run` then uses it while it is alive, with the environment of its first start. `--standalone` runs a private server per start, so a named profile's home and a fresh key are always the ones read. Stop the service with `opencode service stop`.
- **The launchers and the prompt probes drop an `OPENCODE_CLIENT` of yours,** so the User-Agent stays the one the identity was resolved under.
- **Your keys survive.** copilot-env rewrites only the fields it manages inside the entry it owns (a `settings.timeout` or a header you add stays) and the `model` key while it still holds the exact value it wrote. Every other provider and key in the file is untouched, `providers.github-copilot` included.
- **The entry's `models` map is copilot-env's.** A model you add there goes at the next pass; add your own under a provider of your own.
- **`model` goes three ways.** Still holding the string copilot-env wrote, it follows the picker. Changed by you to anything else (another model of the entry's, another provider, the object form, an `{env:}` reference), it is yours and stays, `agent uninstall` included. Unset, it is re-pinned by the next sync.
- **`oc` refuses two selections of yours by name:** a plain `<provider>/<model>` string naming a provider other than `copilot-env`, and a `copilot-env/<id>` whose id the entry no longer lists (an id you took out of `opencode.models`; sync keeps your selection). Pick a listed id or remove the key. Any other shape starts.
- **`opencode.jsonc` beside the config is yours.** OpenCode merges it over `opencode.json` last, so a key it sets wins; copilot-env does not read it, writes `opencode.json` beside it, and `agent health` names the file when one is there.
- **A project's own `opencode.json` is yours too.** `oc` checks copilot-env's global wiring; a model a project config selects is your choice in that project, as `opencode --continue` resuming a session's own model is.
- **A named profile has its own home,** so its `opencode.json` and its `opencode.db` sit under `<copilot-env home>/opencode/<name>/`; `oc --profile <name>` sets `OPENCODE_CONFIG_DIR` and `OPENCODE_DB` to them, and `agent profile <name> del` removes the home whole with the key file. OpenCode's log stays under `$XDG_DATA_HOME/opencode/log/` for every profile.
- **A file copilot-env cannot parse is never rewritten.** OpenCode reads JSONC; copilot-env writes strict JSON. An `opencode.json` with a comment or a trailing comma is refused with the file named; `agent uninstall` leaves such a file alone when nothing of copilot-env's is in it.
- **The web-search MCP server lands in `opencode.json` too,** as `mcp.servers.copilot-env` (a `local` server, the command as one array), on a Direct default while `opencode.wire-mcp` is on; a proxy default, or the key off, removes it at the next pass. The entry puts `gh`'s directory in front of `{env:PATH}` for a `gh-cli` credential.
- **Direct sends OpenCode's own identity.** OpenCode's requests carry `opencode/latest/<version>/cli` as their User-Agent and drop one set in the config, so Direct uses the first integration id Copilot accepts under it (`copilot-developer-cli`, then `copilot-developer-sandbox`, then `vscode-chat`), asked at every explicit wiring pass (`init`, `add`, `sync`) and never stored.
- **Two identities are reported.** `agent profile models --opencode` lists the catalog Copilot serves under the identity its probe accepts, the entry's `Copilot-Integration-Id` standing in when the probe is inconclusive; a pin (`agent profile set identity <id> --opencode`) sets that header, and copilot-env writes it nowhere else.
- **Health and `--check` report the default selection's identity:** the entry's header, the selected model's own header over it, variants excluded (a health run passes no `-m`, and a root `#variant` is discarded).
- **A plain `oc` start asks Copilot nothing:** it re-renders nothing on a recorded Direct profile and refreshes the port and the key alone on the proxy. A pass Copilot did not answer keeps the entry's id; health shows it unverified.
- **A seat that accepts none** renders no entry and says so once; a later `oc` start creates none either and refuses with the sync. `agent init --proxy` carries OpenCode through the daemon's identity, and health is red with that remedy until then.
- **A credential Copilot refuses outright** (a 401 or 403 on the first probe) is reported as the credential, never as OpenCode's identity: the pass writes nothing, so the entry and the key file stand, and the line names `agent auth --provider <provider>`, then the sync.
- **No telemetry switch to set.** OpenCode documents no usage telemetry of its own: its OpenTelemetry export is an opt-in by environment variable, and session sharing was discontinued. The update check (`update` in `opencode.json`) is yours.
- **`opencode` is installed by the vendor's own installer** through `agent shell clis` ([installing the CLIs](../install/clis.md)); on Windows, by copilot-env's PowerShell port of the vendor's install steps.
- **An installed `opencode` is found from a PATH without it:** `oc`, `agent health`, and `agent init`'s Direct detect look in `~/.opencode/bin` after PATH, where the installer put it.
- **copilot-env's own starts of OpenCode leave nothing in your homes.** The version lookup behind the Direct identity and the Direct detect probe run OpenCode in a home of their own, removed after. `oc` and `agent health --live` are your own runs and use your homes.

## The model picker

OpenCode 2.5.1 fetches no model list from a custom provider's `baseURL` ("Custom providers must list models explicitly"): a Copilot model reaches OpenCode only as a `models.<id>` entry, so the wiring renders them. They sit beside OpenCode's own providers in `opencode models` as `copilot-env/<id>`.

- **`auto` (the default):** every chat model Copilot's catalog lists for OpenCode, in catalog order, each with the name and the context and output limits the catalog lists. On Direct it is the catalog copilot-env fetches for `agent profile models --opencode` under the identity it last accepted (the entry's header standing in when the probe is inconclusive); on the proxy, the one the daemon fetches as itself (`codex_exec`).
- **Each model's package follows its route, in OpenCode's own precedence.** A model listing `/v1/messages` gets the anthropic package; else one listing `/responses` gets the responses package; else the entry's chat package. It is the order OpenCode's built-in Copilot provider routes a model by. The proxy's `/v1` base serves all three wires as they are.
- **The messages wire on Direct carries two more fields.** Copilot serves Anthropic Messages under `/v1` and the OpenAI wires at the root, so such a model gets `settings.baseURL: https://<host>/v1`. And Copilot's Messages route takes a bearer token where OpenCode's anthropic package sends `x-api-key` (observed 2026-12-11: HTTP 400 `missing required Authorization header` without it), so the model carries `headers.Authorization: "Bearer {file:<key path>}"`.
- **Copilot's legacy ids stay out.** `gpt-4o` and its dated kin are listed for no picker and with no route (observed 2026-12-11), so no model is rendered for them.
- **A comma list:** `agent config set opencode.models claude-sonnet-5.5,gpt-6-sol` names the managed models at the next wiring pass. An explicit pass (`init`, `add`, `sync`) takes each listed id's route, name, and limits from the catalog; when the fetch fails or omits the id, its stored entry stands, and an id with no entry lands on the chat route until the catalog lists it.
- **A failed catalog fetch** keeps the previous entry (under a comma list, the listed ids' values) and says so. With none to keep under `auto`, no entry lands and the empty picker is said with its cause.
- **An empty picker reads the same everywhere:** `oc` / `ocx` refuse, naming the sync and the key; the health `--live` probe refuses; health is red. A fresh default with nothing of copilot-env's in it reads OK, with the setup guidance.
- **`oc run -m copilot-env/<id>` picks the model for a run** (OpenCode's own flag; `--model=<ref>` too). `oc` judges the model that will get the request. A ref naming a provider other than `copilot-env`, an id the entry does not list, or a model whose base left this profile's route is refused by name.
- **The health `--live` probe runs the model `opencode.json` selects** through a real `opencode --standalone run`, the project config left out; a reply is the pass. A selection of an opaque shape (the object form, an `{env:}` reference) runs the entry's first model; a plain reference to another provider is refused, as `oc` refuses it.
- **The Direct detect probe** (`agent init` with neither `--direct` nor `--proxy`) runs the cheapest model OpenCode's picker lists on the chat route, on the wire OpenCode gives it, through a home of its own; a reply is the pass.

## Health

`agent health --scope opencode` reads `opencode.json` and the key file and reports the mode, the selected model's `baseURL` (judged against this profile's Copilot host or daemon port), the identity the entry sends, the picker, and the `opencode.db` the profile writes sessions to.

The identity reported is the default selection's (the entry's header, the selected model's own header over it, variants excluded), judged against the one Copilot accepts under OpenCode's User-Agent now, or shown unverified when Copilot cannot be reached; the JSON row's `directAuth` is `null`, as OpenCode runs no command slot.

The entry carrying a literal `settings.apiKey` or a `settings.authToken`, a credential under the selected model's `settings`, a credential header (`Authorization` or `X-Api-Key`, in any spelling) other than the managed bearer, a package outside the three wires, or a messages model on Copilot without that bearer, is reported with the repair.

`--live` adds a real `opencode --standalone run` through the profile's home, pinned to the model the entry selects ([health checks](../use/health.md#--live)).
