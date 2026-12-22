---
title: Antigravity
group: Agents
order: 3
---

# Antigravity

What Antigravity (`agy`) gets beyond the wiring every harness shares: an environment that carries the whole wiring, credential included, and a settings file copilot-env writes only while it manages a key there (none today). The key is the [`antigravity.*` group](../reference/configuration.md#antigravity); the files are on the [files page](../reference/files.md#antigravity).

## How agy is wired

agy's gateway mode reads five environment variables and no settings key (agy 1.5.25). copilot-env renders them per profile; `agent profile env` exports the default's, and `ag` / `ag --profile <name>` compose a profile's for the start. A bare `agy` outside that environment answers through agy's own sign-in.

```text
<copilot-env home>/antigravity/<name>.env.json            the rendering (`default` for the default):
  AGY_LLM_GATEWAY_URL            Direct:  https://<copilot host>/chat/completions#
                                 proxy:   http://127.0.0.1:<port>
  AGY_LLM_GATEWAY_API_KEY        Direct:  the GitHub credential      proxy: the daemon's own key
  AGY_LLM_GATEWAY_WIRE_PROTOCOL  openai
  AGY_LLM_GATEWAY_HEADERS        Direct only: the request headers Copilot expects
  AGY_LLM_GATEWAY_MODELS         the picker, comma-separated
```

- **The credential is always the value.** agy has no command slot (no helper, no `auth.command`), so the `static-key` scope does not name it: every rendering carries the GitHub credential on Direct and the daemon's key on the proxy, resolved once by the wiring pass.
- **Read once.** agy reads the key at start and never reloads it: a credential that expires mid-session ends the turn with a 401 and exit 3. A credential change needs a rewire: `agent profile [<name>] sync`.
- **The settings file is written only when copilot-env manages a key there; none today.** A gateway provider key in it is not read and stops agy's interactive start (`Settings Error ... unrecognized value`), so the managed-keys table is empty and no pass creates the file. Named profiles differ by their environment alone.
- **The web-search MCP server lands in agy's own MCP config,** `~/.gemini/config/mcp_config.json` (the file `agy mcp add` writes; the Antigravity IDE reads it too), on a Direct default while `antigravity.wire-mcp` is on. A proxy default, or the key off, removes the `copilot-env` entry at the next pass, and the file when nothing else is in it.
- **No PATH is added for that server,** so a `gh-cli` credential needs `gh` on agy's own PATH.
- **A symlinked `mcp_config.json` stays a link:** the last entry's take-back writes an empty document through it instead of deleting the file.
- **Direct sends agy's own identity.** agy's requests carry its own User-Agent (`antigravity/cli/<version>`), which cannot form the identity Claude and Codex send. Direct therefore uses the first integration id Copilot accepts under it (`copilot-developer-cli`, then `copilot-developer-sandbox`, then `vscode-chat`), asked at every explicit wiring pass (`init`, `add`, `sync`) and never stored.
- **Every report names that id.** `AGY_LLM_GATEWAY_HEADERS`, the picker, `agent profile models --antigravity`, health, and `--check` all name it; a pin (`agent profile set identity <id> --antigravity`) stands as set. A plain `ag` start re-renders with the id the rendering already carries and asks Copilot nothing; a pass Copilot did not answer keeps it too, and health then shows it unverified.
- **A seat that accepts none** renders no model and says so once; a later `ag` start renders none either and refuses with the sync. `agent init --proxy` carries agy through the daemon's identity, and health is red with that remedy until then.
- **A credential Copilot refuses outright** (a 401 or 403 on the first probe) is reported as the credential, never as agy's identity: the pass writes nothing, so the rendering and its token stand, and the line names `agent auth --provider <provider>`, then the sync (bare `agent auth` keeps a token that still resolves). Health probing a refused token is red with the same remedy, never the proxy.
- **Telemetry is agy's own setting.** agy keeps its telemetry choice with your Google account (`/config` in agy, Enable Telemetry), not in `settings.json` or any documented environment variable, so no wiring pass can turn it off: turn it off in agy once.
- **`agy install`** is the vendor's; copilot-env runs it through `agent shell clis` ([installing the CLIs](../install/clis.md)).

## The fragment in the Direct URL

agy string-appends `/v1/chat/completions` to `AGY_LLM_GATEWAY_URL`, and Copilot's host serves `/chat/completions` alone (`/v1/chat/completions` is a 404 there). With the base ending in `#`, the appended text lands in the URL fragment, which the client never sends, so the request reaches `<host>/chat/completions`.

```text
AGY_LLM_GATEWAY_URL=https://api.githubcopilot.com                      -> POST /v1/chat/completions  404
AGY_LLM_GATEWAY_URL=https://api.githubcopilot.com/chat/completions#    -> POST /chat/completions      200
```

This is an undocumented concatenation quirk, verified on agy 1.5.25. An agy that parses the URL instead would POST `/v1/chat/completions` and 404; `agent health --scope antigravity --live` runs a real `agy -p` through the configured base and names that signature when it sees it.

## The model picker

With `AGY_LLM_GATEWAY_MODELS` set, agy makes no model request of its own. Unset, agy 1.5.25 GETs `<base>/v1/models`, which under the `#` form lands on `/chat/completions` (a 405) and ends the turn with "model not recognized". So the wiring renders the list:

- **`auto` (the default):** Copilot's catalog narrowed to the ids that serve `/chat/completions`, in catalog order: on Direct as agy's own requests see it (agy's User-Agent with the integration id Copilot accepts under it), on the proxy as the daemon fetches it (`codex_exec`).
- **A comma list:** `agent config set antigravity.models claude-sonnet-5.5,gpt-4o-mini` replaces the whole picker at the next wiring pass.
- **A failed catalog fetch** keeps the previous list and says so: an HTTP failure names the status (`GET <host>/models returned 401 Unauthorized`, no count); a catalog with no chat-completions model names the pair the fetch ran as and the count it saw (`0 chat-completions models under antigravity/cli with copilot-developer-cli (49 listed)`).
- **With no list to keep,** the picker is rendered empty and said so (agy would discover and fail on it), so no agent's wiring waits on Copilot. `agent profile [<name>] sync` fetches again; a plain start never does.
- **An empty picker is decided once** (`pickerReadiness`) and consumed by every path that hands agy a rendering: `ag` / `agx` refuse, naming the sync and the key; the health `--live` probe refuses, naming the sync; `agent profile env` exports none of agy's variables and says so on stderr (the wrappers silence startup stderr); health is red.

## Health

`agent health --scope antigravity` reads the rendering three-way (and the settings file, while a key is managed there) and reports the mode, the URL, the identity the rendering sends, and the picker. The identity is judged against the one Copilot accepts under agy's User-Agent now, or shown unverified when Copilot cannot be reached; `--live` adds the real `agy -p` through the rendering ([health checks](../use/health.md#--live)).
