---
title: Identity and host
group: Wire
order: 3
---

# Client identity and host

Copilot reads the client from two things on every request: the `Copilot-Integration-Id` header (or its absence) and the `User-Agent`. Together they decide which credentials are accepted and which catalog is served, so copilot-env resolves ONE client identity per credential and every mode sends it.

| Probe order | Identity                    | Note                                                                      |
| ----------- | --------------------------- | ------------------------------------------------------------------------- |
| 1           | `codex`                     | the codex User-Agent with no `Copilot-Integration-Id`; the widest catalog |
| 2           | `copilot-developer-cli`     |                                                                           |
| 3           | `copilot-developer-sandbox` |                                                                           |
| 4           | `vscode-chat`               | copilot-api's former default                                              |

- **The first `GET /models` that answers 2xx** on the host in use wins, so a later candidate is reached only when every earlier one answered without a 2xx.
- **Probed at a landing, stored in the slot:** a credential landing (`agent profile [<name>] add`, `agent profile <name> auth`) probes on the host in use and stores the halves the probe answered. A pinned identity or a literal host is an overlay, never stored.
- **Read back everywhere else:** every Direct re-render and every daemon start read the slot under the `identity` pin and `host` literal, with no request; a half still unknown is probed once and stored.
- **Direct** bakes the header set into the agent configs: Codex `http_headers`, Claude `ANTHROPIC_CUSTOM_HEADERS`, Antigravity `AGY_LLM_GATEWAY_HEADERS` in its rendering (agy's own User-Agent is not overridable).
- **Proxy** applies the same header set inside the daemon: a preload rewrites `User-Agent` and `Copilot-Integration-Id` on every fetch and WebSocket to the Copilot API hosts, deleting the id for `codex`. So the proxy serves the catalog Direct sees.
- **`agent profile models --proxy`** is copilot-api's trimmed view of that catalog.
- **Identity slots:** each identity's catalog differs (`codex` lists Fable and no Gemini; the id-sending ones list Gemini and no Fable). `agent profile models --direct` reads every candidate's catalog and shows one slot per identity beside each row.
- **Reading a slot:** the identity's letter means its catalog lists the model, `.` that it does not, `?` that its catalog gave no answer. A row without the in-force identity's letter is refused under it; `set identity <id>` switches.
- **User-Agent:** every mode sends `codex_exec/<version>`, resolved once per process: the installed `codex --version`, else the version baked into this copilot-env build. A machine without Codex still sends a versioned header, since Copilot rejects some models for the bare shape.

## The survey

```text
$ agent profile identity
identity: auto
host: auto (api.githubcopilot.com in use)
* = in use: the pin, else the slot's probed identity; what every Direct re-render bakes and a daemon launch sends, on the host in use
identity                   api.githubcopilot.com (in use)  api.enterprise.githubcopilot.com (account)  note
-------------------------  ------------------------------  ------------------------------------------  ---------------------------------------------------------
codex                      rejected (400)                  rejected (400)                              the default: no Copilot-Integration-Id header (auto only)
copilot-developer-cli      accepted (5 models) *           accepted (37 models)                        GitHub Copilot CLI; accepts fine-grained PATs
copilot-developer-sandbox  accepted (2 models)             rejected (400)
vscode-chat                rejected (400)                  rejected (400)                              copilot-api's former default
  codex on api.githubcopilot.com: 400 Personal Access Tokens are not supported for this endpoint
  codex on api.enterprise.githubcopilot.com (account): 400 Personal Access Tokens are not supported for this endpoint
  copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): 400 Personal Access Tokens are not supported for this endpoint
  vscode-chat on api.githubcopilot.com: 400 Personal Access Tokens are not supported for this endpoint
  vscode-chat on api.enterprise.githubcopilot.com (account): 400 Personal Access Tokens are not supported for this endpoint
```

- **Rows** are the identities: the four candidates, plus the pin and the slot's stored identity when they are neither.
- **Every row is probed** with exactly the header set every mode sends, concurrently; the survey never stops at the first acceptance, never reads the agent files, and never stores a pair.
- **Columns** are the hosts: `api.githubcopilot.com`, the API host the credential's account reports when it differs (`api.enterprise.githubcopilot.com` above), and the host in use when it is neither (the `host` literal, tagged `host`, or the slot's stored host, tagged `stored`).
- **Cells:** `accepted (N models)` is a 2xx with the `/models` catalog size; `rejected (400)` a 400/401; `unclear (403)` or `unclear (network error)` a non-definitive status or a blip; `-` an identity not probed on that host.
- **The `*`** marks the one identity in use for this credential, on the host in use: the pin, else the slot's stored identity, on the literal, else the slot's stored host. Nothing is marked `*` while either half is unknown.
- **The `>`** appears only while nothing is stored and no pin is set: the identity the next landing would pick, the first candidate the host in use accepts. A row never carries both marks.
- **Lines under the table:** the reason for every rejected or unclear cell (trimmed to 160 characters), and a note for each gap.
- **The gaps named:** nothing (or one half) is stored yet and one `agent profile add` (or `agent start`) probes and stores what it lands on; a pin overlays the stored identity; a daemon is running and keeps its launch-time identity until `agent stop`, then `agent start`.
- **Width:** the table fits the terminal by the [terminal width](../use/commands.md#terminal-width) rules; with the two hosts above the columns give way to one block per identity below about 105 columns.

## Pinning an identity

`agent profile set identity <id>` pins one; the store is the [`identity`](../reference/configuration.md#profile) key.

```text
$ agent profile set identity copilot-developer-cli
identity = copilot-developer-cli (pinned; `agent profile set identity auto` restores probing).
$ agent profile set identity auto
identity = auto: the identity is probed per credential again.
```

- **The pin is probed once on every host** with exactly the headers it would send.
- **A definitive rejection** on the host in use, or on every host, refuses the pin. A one-sided or unclear result pins with a warning naming what carried it. With no credential resolving, the pin is stored unverified and the warning says so.
- **`set identity auto`** clears the pin and needs no credential.
- **`codex` cannot be pinned:** it is the absence of the header, and a pin is always sent as the header's value. `auto` already selects it whenever the credential is accepted under it.
- **A pin overlays the stored identity:** it applies to Direct at the next re-render and to the proxy at its next daemon launch.
- **`agent profile <name> identity`** surveys with that profile's credential and slot; `agent profile <name> set identity <id>` (or `identity --set <id>`) pins that profile's `identity` key.

## Copilot host

The [`host`](../reference/configuration.md#profile) key at `auto` resolves the host per credential. The client identity is settled first (`identity`, probed on `https://api.githubcopilot.com` as before), then one `GET /models` under that identity's headers decides:

```text
GET /models on https://api.githubcopilot.com answered
|-- 403, 404, 5xx, or a network failure   -> the account's designated host: endpoints.api of
|   |                                         api.github.com/copilot_internal/user, one of api.individual. /
|   |                                         api.business. / api.enterprise.githubcopilot.com;
|   |                                         a PAT's identity is then probed again on that host
|   `-- that lookup fails too             -> https://api.githubcopilot.com again
`-- any other answer                      -> https://api.githubcopilot.com serves
                                             (2xx serves; 400 is an identity rejection and 401 a bad token,
                                              identical on every host; a transient 408 or 429 says nothing about the host)
```

- **A literal `https://` origin** skips the probe (a GitHub Enterprise Server serves Copilot at `https://copilot-api.<ghe-domain>`).
- **One host serves everything after the identity probe:** the Direct `base_url` / `ANTHROPIC_BASE_URL` and the Claude Desktop gateway; the proxy daemon's upstream (a pinned daemon ignores an inherited `COPILOT_API_ENTERPRISE_URL`); every catalog, discovery, smoke, and web-search request.
- **How the probed pair is stored and rendered** is the [architecture page](../internals/architecture.md#identity-and-host-state-in-the-slot-rendered-into-the-agent-files)'s.

## When a change applies

- **`host` or `identity` set or cleared:** at the next re-render (`agent profile [<name>] add` / `sync`, `agent sync`, the `cl --profile` hook, the Claude Desktop reconcile while the stored pair is complete) and the next proxy start.
- **With a half unstored,** the reconcile leaves the entry as it is and names the repair command: `agent profile sync --claude` for the default, `agent sync` for a named profile.
- **A new credential** takes the stored pair with it. A named profile's next re-render probes once and stores the new pair; for the default, see the next point.
- **A default with no record yet, or a Direct default whose stored pair is incomplete:** the next `agent profile sync` or launcher write lands every agent and says so.
- **`agent settings import` of a bundle naming every agent,** or of one Direct agent on a Direct default whose stored pair is incomplete or whose credential the import replaces: lands every agent, and the plan names every file.
- **A Direct landing with no resolvable credential** is refused before any write (`agent profile auth` first): a selection made without one would store the fallback identity and host.
- **A write that fails on one agent:** the previous record stays, and the output names the agent that did not move.
