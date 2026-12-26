---
title: Architecture
group: Internals
order: 5
---

# Architecture

How copilot-env's code is arranged: the decisions a reader would otherwise reverse, each as one diagram over real files, then the layer map.

Not a user guide (the other pages are). One check stands behind it: the repository-paths lint, under [the tree guards](#the-tree-guards). No check reads the symbols after a path, the target of a `Demonstrated by:` link, or the claim a diagram makes.

Every concept diagram starts at what the flow reads and ends at what it writes or launches. A cylinder is a file or store on this machine, a double-edged box is a network endpoint or a process, and a plain box is code.

Braces mark a value the run fills in: `{name}` the profile, `{host}` the Copilot host, `{port}` the daemon's port, `{top}` the install root, `{tag}` and `{triple}` the release and its build target; the rest (`{version}`, `{uuid}`, a spelled-out directory) read as written.

## The two wiring modes and the one credential

```mermaid
flowchart TD
  credfile[("~/.local/share/copilot-env/state.json (profiles.<name>: the credential slot)")]
  prefs[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)")]
  store["src/store/env_state.ts<br>CopilotEnvState StoredCredential ProvisionedCredential"]
  cred["src/copilot/auth/credential.ts<br>Credential"]
  wiring["src/harness/wiring/credential.ts<br>resolveCredentialWiring() CredentialWiring<br>src/harness/adapter.ts<br>ManagedMode ManagedWrite"]
  resolver["src/harness/launcher.ts<br>agentAuthGetArgs() proxyTokenCommand()"]
  direct["Direct: the agent config names the Copilot host and a resolver command"]
  proxy["proxy: the agent config names the local daemon, which holds the token in memory"]
  daemon["src/proxy/launch_credential.ts<br>resolveLaunchCredential() DaemonLaunchAuth"]
  proxycfg[("~/.local/share/copilot-env/profiles/{name}/config.json<br>the daemon's own auth.apiKeys<br>the default's is ~/.local/share/copilot-env/profiles/default")]
  gh[["gh auth token, spawned for a gh-cli slot"]]
  claudejson[("~/.claude.json")]
  codexw["src/harness/codex/config.ts<br>configureCodexConfig()"]
  claudew["src/harness/claude/config.ts<br>configureClaudeConfig()"]
  codexfile[("~/.codex/config.toml")]
  claudefile[("~/.claude/settings.json")]
  daemonenv[["the daemon's env: COPILOT_ENV_DAEMON_GH_TOKEN, COPILOT_ENV_DAEMON_CLIENT_HEADERS, COPILOT_ENV_DAEMON_COPILOT_HOST"]]
  credfile -->|"reads the slot: gh-cli, a stored token, or none"| store
  prefs -->|"reads static-key"| wiring
  proxycfg -->|"static-key on a proxy write: ensureApiKey() reads a key"| wiring
  wiring -->|"mints auth.apiKeys when the file holds none"| proxycfg
  store --> cred
  gh -->|"reads stdout: the OAuth token"| cred
  cred -->|"resolve(): the token, or null for a none slot"| wiring
  wiring -->|"kind command"| resolver
  wiring -->|"mode direct"| direct
  wiring -->|"mode proxy"| proxy
  direct -->|"base_url https://{host}, http_headers: the Codex user agent, plus Copilot-Integration-Id when one was selected"| codexw
  direct -->|"the host, plus env.ANTHROPIC_CUSTOM_HEADERS"| claudew
  proxy -->|"base_url http://127.0.0.1:{port}/v1"| codexw
  proxy -->|"the loopback base URL"| claudew
  codexw -->|"writes model_providers.copilot-env: base_url, then auth.command or http_headers.Authorization"| codexfile
  claudew -->|"writes env.ANTHROPIC_BASE_URL, then apiKeyHelper or env.ANTHROPIC_AUTH_TOKEN"| claudefile
  claudew -->|"Direct with wire-mcp: registers mcpServers.copilot-env"| claudejson
  cred --> daemon
  daemon -->|"DaemonCredential: the token rides in env, spliced into argv in-process"| daemonenv
```

- **No implicit `gh` fallback:** a `none` slot resolves to null and the caller asks (`agent profile auth`); a named profile's reason names the profile.
- **`static-key` is the one opt-in that bakes the value** ([its key](../reference/configuration.md#profile)): `resolveCredentialWiring()` resolves it once per agent at the write, and an unresolvable static credential is a failed write, never a silent return to the command shape.

Demonstrated by: [test/harness/adapter.test.ts](../../test/harness/adapter.test.ts), [test/commands/auth/auth.e2e.test.ts](../../test/commands/auth/auth.e2e.test.ts), [test/commands/auth/sign_in.e2e.test.ts](../../test/commands/auth/sign_in.e2e.test.ts), [test/harness/codex/config.e2e.test.ts](../../test/harness/codex/config.e2e.test.ts).

## Identity and host: state in the slot, rendered into the agent files

```mermaid
flowchart TD
  prefs[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)")]
  slotin[("~/.local/share/copilot-env/state.json (profiles.<name>: the credential slot)<br>the profile slot: token, mode, integrationIdentity, copilotHost (read at the start)")]
  models[["GET https://{host}/models"]]
  user[["GET https://api.github.com/copilot_internal/user"]]
  config["src/store/env_config.ts<br>CopilotEnvConfig"]
  state["src/store/env_state.ts<br>CopilotEnvState StoredDirectPair"]
  wire["src/harness/wiring/named.ts<br>wireManagedAgents()<br>src/harness/wiring/direct.ts<br>DirectResolution resolveDirectWiring()"]
  probe["src/harness/wiring/direct.ts<br>directWiringFor()"]
  select["src/copilot/integration_identity.ts<br>selectDirectIdentityAndHost() IdentityAndHost probeIntegrationIdentity()"]
  pair["src/copilot/direct_pair.ts<br>directOverlay() renderDirectPair() landDirectPair()"]
  launch["src/proxy/launch_credential.ts<br>resolveLaunchCredential()"]
  slotout[("~/.local/share/copilot-env/state.json (profiles.<name>: the credential slot)<br>the profile slot, its pair rewritten (written at the end)")]
  codexfile[("~/.codex/config.toml<br>base_url https://{host}, http_headers")]
  claudefile[("~/.claude/settings-{name}.json<br>env.ANTHROPIC_BASE_URL, env.ANTHROPIC_CUSTOM_HEADERS")]
  prefs -->|"reads the identity pin and the host literal"| config
  slotin -->|"readProfileDirectPair(): integrationIdentity, copilotHost; a half undefined while never probed"| state
  state -->|"stored: pin ?? identity, literal ?? host; no request, no agent file read"| wire
  config -->|"the overlay, rendered at read time and never written into the slot"| wire
  wire -->|"probe: a credential landing, or a slot holding no pair"| probe
  probe --> select
  models -->|"first 2xx wins, per identity, on the host in use"| select
  user -->|"endpoints.api: the account's designated host"| select
  select -->|"identity on the host in use, then the host under it, then re-select where auto moved"| probe
  probe -->|"directWiringFor() landing for a profile, commitDefaultWiring() for the default: setProfileDirectPair() writes the halves the probe answered, the pair's only writers"| slotout
  wire -->|"every managed agent, the same pair"| codexfile
  wire -->|"every managed agent, the same pair"| claudefile
  state -->|"readProfileDirectPair(): the stored halves"| pair
  config -->|"directOverlay(): the pin and the literal"| pair
  pair -->|"renderDirectPair(): pin ?? identity, literal ?? host; no request"| launch
  pair -->|"landDirectPair(): a half unknown, the same selection at daemon start"| select
  pair -->|"setProfileDirectPair(): the probe's own halves, the one store write"| slotout
```

- **The probe memo is process-lifetime and never invalidated** (`verdictMemo` in `integration_identity.ts`, one verdict per token, host, and header set): a CLI run ends in seconds, and the MCP server keeps its verdicts until the transport closes. Injected I/O and a caller deadline bypass it.
- **The slot is the truth, the agent files are outputs:** a re-render (`sync`, the `cl --profile` hook, the Desktop reconcile and its status) renders the slot's pair under the pin and literal in force, never reading a file back.
- **A credential landing** (`agent profile <name> auth`, `agent profile <name> add`, a settings import) probes and stores.
- **A re-render makes no request while the pair is stored.** A missing pair is landed once through the landing path; the Desktop reconcile alone never lands, it names the repair.
- **A credential write takes the previous pair with it,** so a definitive refusal leaves the files as they were and an empty pair: a credential refused under every identity works under none, and the next Direct landing probes again.
- **A pin is configuration, an overlay:** it is rendered over the stored pair and never enters it, so setting or clearing it applies at the next re-render.
- **A landing under a pin or literal** stores only the half the probe answered, and the other half is probed once when the overlay is cleared.

Demonstrated by: [test/copilot/integration_identity.test.ts](../../test/copilot/integration_identity.test.ts), [test/copilot/integration_identity_host.e2e.test.ts](../../test/copilot/integration_identity_host.e2e.test.ts), [test/store/profile_isolation.e2e.test.ts](../../test/store/profile_isolation.e2e.test.ts).

## Profiles are atomic units

```mermaid
flowchart LR
  credfile[("~/.local/share/copilot-env/state.json (profiles.<name>: the credential slot)")]
  prefs[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)")]
  slot["src/store/env_state.ts<br>ProfileSlot ProfileMode partialSlotGap() assertProfileSlot()"]
  wire["src/harness/wiring/named.ts<br>wireManagedAgents() wireProfileAgents()"]
  registry["src/harness/registry.ts<br>enabledAgents()"]
  adapter["src/harness/adapter.ts<br>AgentAdapter"]
  claude["src/harness/claude/harness.ts<br>claudeAdapter()<br>src/harness/claude/config.ts<br>configureClaudeConfig()"]
  codex["src/harness/codex/harness.ts<br>codexAdapter()<br>src/harness/codex/config.ts<br>configureCodexConfig()"]
  claudefile[("~/.claude/settings-{name}.json<br>settings.json for the default")]
  desktop[("Claude Desktop's files: {Claude-3p data dir}/configLibrary/{uuid}.json and _meta.json, claude_desktop_config.json, developer_settings.json<br>plus the claim in state.json (the ownership map)")]
  codexfile[("~/.codex/{name}.config.toml and ~/.codex/config.toml<br>config.toml alone for the default")]
  credfile -->|"reads profiles.{name}: credential + mode"| slot
  prefs -->|"reads claude-desktop"| claude
  slot -->|"one credential + one mode"| wire
  registry -->|"every managed harness's adapter"| wire
  wire -->|"configureProfile on every adapter, even after one throws"| adapter
  adapter --> claude
  adapter --> codex
  claude -->|"writes env.ANTHROPIC_BASE_URL and the credential carrier"| claudefile
  claude -->|"reconciles the entry it owns: reads _meta.json and the ownership map of state.json, then writes the entry, its row, the claim, and the app files"| desktop
  codex -->|"writes model_provider, and the model_providers table: copilot-env-{name}, copilot-env for the default"| codexfile
```

- **No fallback** ([profiles](../use/profiles.md#named-profiles) owns the rule): `Credential.resolveWithReason()` names the profile in its reason, and a launch on a partial slot reports `partialSlotGap()` instead of guessing.
- **The default is a profile too,** under the reserved `default` key. Its `mode` is the one mode every agent shares.
- **`<id>.enabled` picks the managed set** (`enabledHarnesses()` in `src/harness/registry.ts`): the wiring passes, the launchers, health, and the identity view take it; uninstall and a profile's removal take every harness, so an agent switched off is still cleaned up.
- **`commitDefaultWiring()`** in `src/harness/landing.ts` records it (and the probed pair) after EVERY managed agent's write succeeded, so a failed write leaves the previous record.
- **A single-agent command re-renders the default** and never moves its record: with a pair stored it renders that pair; with no record, or a Direct record whose pair a credential write took, it lands every managed agent as `agent profile add` would.
- **The record has three writers:** the landing after every managed agent wrote, `add` with no credential yet, which records the mode alone, and a settings import with no agent on, which records the bundle's mode alone (`recordUnwiredDefault` in `src/harness/settings_bundle/import.ts`).
- **A proxy-only agent is a type, not a flag:** `AgentAdapter` is a Direct-capable arm or a proxy-only arm (`directCapable`), so the Direct verdict never consults a proxy-only agent, and the arm's `configureProfile` takes the proxy write alone (`ProxyWrite`).

Demonstrated by: [test/store/profile_isolation.e2e.test.ts](../../test/store/profile_isolation.e2e.test.ts), [test/harness/codex/config_named_profile.e2e.test.ts](../../test/harness/codex/config_named_profile.e2e.test.ts).

## The proxy floats; runtime needs are preload shims

```mermaid
flowchart LR
  registry[["GET https://registry.npmjs.org/@jeffreycao%2Fcopilot-api"]]
  prefs[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)")]
  float["src/proxy/float/float.ts<br>floatProxy()<br>src/proxy/float/install.ts<br>ensureShimDependencies()<br>src/proxy/float/select.ts<br>selectProxyVersion()<br>src/proxy/float/home.ts<br>renderProxyManifest()<br>src/proxy/float/record.ts<br>writeResolvedVersionRecord() readResolvedVersionRecord()"]
  shims["src/proxy/float/shims.ts<br>DAEMON_SHIM_DEPENDENCIES shimPath()"]
  spawn["src/proxy/spawn.ts<br>DaemonSpec daemonArgv() daemonEnvironment() launchDaemon()<br>src/proxy/float/entry.ts<br>resolveCopilotApiEntry()"]
  preloads["src/proxy/preload/daemon_lock_preload.ts<br>src/proxy/preload/token_argv_preload.ts<br>src/proxy/preload/daemon_runtime_preload.ts<br>src/proxy/preload/copilot_host_preload.ts<br>src/proxy/preload/client_headers_preload.ts<br>src/proxy/preload/chat_system_text_preload.ts<br>src/proxy/preload/pat_passthrough_preload.ts<br>src/proxy/preload/idle_watchdog_preload.ts<br>src/proxy/preload/log_mute_preload.ts"]
  cache[("~/.local/share/copilot-env/bun/cache<br>bun's download cache for the proxy home")]
  record[("~/.local/share/copilot-env/proxy/resolved-version.json")]
  pcfg[("copilot-env.config, bunfig.toml and package.json, embedded in the binary: PROXY_MIN_VERSION, PROXY_MAX_VERSION, the default cooldown, the shims' dependency ranges")]
  phome[("~/.local/share/copilot-env/proxy/install: package.json, bun.lock, bunfig.toml, node_modules<br>the proxy at the resolved version plus the shims' dependencies; the lock pins the transitive tree; [install] minimumReleaseAge is the cooldown; built in install.next, verified, swapped in by rename")]
  daemonproc[["the daemon: process.execPath run --no-env-file --no-install --preload {proxy home}/daemon_preload.ts {proxy home}/install/node_modules/@jeffreycao/copilot-api/dist/main.js start, BUN_BE_BUN=1, cwd {proxy home}, NODE_PATH {proxy home}/install/node_modules, COPILOT_API_HOME={the profile's daemon home}"]]
  registry -->|"reads versions and publish times"| float
  prefs -->|"reads proxy-version, release-cooldown"| float
  pcfg -->|"reads the version bounds, the default cooldown, and the dependency ranges"| float
  shims -->|"the dependencies every shim imports"| float
  float -->|"stages package.json and bunfig.toml, bun install writes the lock and node_modules, the verified tree is swapped in"| phome
  float -->|"BUN_INSTALL_CACHE_DIR, one dir per version"| cache
  float -->|"writes the version and the time, after the swap; the record follows the tree at every float entry"| record
  phome -->|"reads the installed package's version and bin, through the float's own verifier (floatedProxyEntry)"| spawn
  shims -->|"the subset DaemonSpec derives"| spawn
  spawn -->|"writes daemon_preload.ts in the proxy home, one import per shim in load order, and passes it as the one --preload (daemonPreloadFile, renderDaemonPreload)"| preloads
  spawn -->|"launchDaemon(): COPILOT_ENV_ROOT_HOME, COPILOT_ENV_DAEMON_KEEP_PORT"| daemonproc
  preloads -->|"run inside it before the package's entry"| daemonproc
```

- **The daemon runs from the binary itself:** `process.execPath` spawned as a bun CLI (`BUN_BE_BUN=1` in the child's environment; without it a compiled binary would re-run its own entry). A checkout's execPath is bun already. Nothing else is downloaded.
- **We never patch the package:** every shim wraps a runtime seam (`globalThis.fetch`, `Bun.serve`, `fs.createWriteStream`, `process.argv`) and touches none of copilot-api's files, so none of them pins the floated version.
- **The /responses WebSocket handshake** has no global seam (bun's built-in undici binds `WebSocket` natively), so the client-headers preload re-points the proxy chunks' `undici` import at `src/proxy/preload/undici_identity.ts` through a load hook; the files stay untouched.
- **`--no-install` at spawn gives no second chance,** which is why the float installs the shims' dependencies beside the proxy (and a compiled install running a `COPILOT_API_ENTRY` file installs them alone).
- **Every spawn carries** the token, host, and client-header shims, since a launch without a credential is refused.
- **The secret-carrying shims stay import-free** (`biome/no_shim_imports.grit`): a runtime import would drag CLI modules into the daemon process.

Demonstrated by: [test/proxy/float/float.e2e.test.ts](../../test/proxy/float/float.e2e.test.ts), [test/proxy/spawn.e2e.test.ts](../../test/proxy/spawn.e2e.test.ts), [test/proxy/daemon/daemon_env.test.ts](../../test/proxy/daemon/daemon_env.test.ts).

## The chat wire's system message reaches Copilot as text

```mermaid
flowchart LR
  agy[["agy: POST {gateway}/v1/chat/completions, the system message as one text part"]]
  rendering[("~/.local/share/copilot-env/antigravity/{name}.env.json<br>AGY_LLM_GATEWAY_URL")]
  plan["src/harness/antigravity/launch.ts<br>antigravityLaunch antigravityLiveLaunch"]
  spawners["src/commands/run/launch.ts<br>runLaunch()<br>src/health/probe_deps.ts<br>runLiveCli()"]
  relay["src/copilot/direct_chat_relay.ts<br>LaunchRelay withLaunchRelay() startDirectChatRelay()"]
  flatten["src/copilot/chat_system_text.ts<br>healedChatBody()"]
  shim["src/proxy/preload/chat_system_text_preload.ts"]
  daemon[["the daemon: POST https://{host}/chat/completions through globalThis.fetch"]]
  copilot[["POST https://{host}/chat/completions"]]
  rendering -->|"a Direct URL: LaunchPlan.relay to its host under AGY_LLM_GATEWAY_URL; a proxy URL: none"| plan
  plan -->|"the plan, pure data"| spawners
  spawners -->|"hosts it for the child's lifetime, its origin laid over the env"| relay
  agy -->|"Direct: {gateway} = http://127.0.0.1:{port}, the relay's"| relay
  relay --> flatten
  relay -->|"the client's own headers, the /v1 stripped, the body healed, the answer streamed back"| copilot
  agy -->|"proxy: {gateway} = the daemon's origin"| daemon
  daemon --> shim
  shim --> flatten
  shim -->|"one fetch wrap: a POST to /chat/completions with a string body"| copilot
```

- **Copilot's own quirk, healed at both boundaries:** nothing sits between agy and Copilot on Direct, so the launcher hosts the relay; the daemon already sits there on the proxy route, so a shim heals it for every client of its chat route. One owner joins the parts (`healedChatBody`), and both call it.
- **The relay is the launch's, never a daemon:** an ephemeral loopback port, no credential of its own (agy's headers ride through), no file, no config key. It ends with the child (`withLaunchRelay`), and a dry run names it instead of starting it.
- **The plan stays pure data:** `LaunchPlan.relay` and `LiveLaunch.relay` describe the relay (`upstream`, `variable`); the spawner starts it. The rendering keeps the host's URL, so `agent profile env` and a bare `agy` are unchanged ([the user-facing page says so](../agents/antigravity.md#the-relay-on-direct)).
- **The launcher waits on `Bun.spawn`'s `exited`** rather than in `spawnSync`, so the relay can serve while the agent runs; the exit code and the signal pass through as before. While the child runs the launcher ignores SIGINT (a Ctrl-C the child handles as a turn cancel must not take the relay) and hands SIGTERM and SIGHUP to the child (not on Windows, where a console close reaches the child itself).
- **agy's gateway hop is loopback in both modes,** so its forward proxy and CA (`AGY_LLM_GATEWAY_PROXY_URL`, `AGY_LLM_GATEWAY_CA_CERT`) are taken off every start; on Direct they ride on the relay's Copilot hop (`LaunchRelay.proxy`, `LaunchRelay.caFile`), on the proxy route the daemon's own environment governs that hop.
- **The heal is narrow:** the system role alone, every part `text`, joined in order, on the chat path alone; every other request's bytes pass as sent. User and tool messages pass untouched: agy's `/skill` preload travels there as an array and works.

Demonstrated by: [test/copilot/chat_system_text.test.ts](../../test/copilot/chat_system_text.test.ts), [test/copilot/direct_chat_relay.e2e.test.ts](../../test/copilot/direct_chat_relay.e2e.test.ts), [test/proxy/preload/chat_system_text_preload.e2e.test.ts](../../test/proxy/preload/chat_system_text_preload.e2e.test.ts), [test/commands/run/launch.e2e.test.ts](../../test/commands/run/launch.e2e.test.ts).

## The config store: flag, then stored, then default

```mermaid
flowchart LR
  flag[("an explicit flag or env var: agent update --no-verify here, COPILOT_API_VERSION for the proxy pin")]
  cmd["src/commands/settings/config.ts<br>runConfig()<br>src/commands/settings/config_table.ts<br>configTable()"]
  prefsin[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)<br>as stored (read at the start)")]
  store["src/store/env_config.ts<br>CopilotEnvConfig<br>src/store/config_registry.ts<br>CONFIG_REGISTRY ConfigKeyDef"]
  dflt["src/store/config_registry.ts<br>configDefaultValue() configDefaultBoolean() configDefaultNumber()"]
  site["src/autoupdate/apply.ts<br>resolveProvenanceDecision()"]
  prefsout[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)<br>rewritten whole (written at the end)")]
  cmd -->|"--set, --del, --get"| store
  prefsin -->|"read()"| store
  store -->|"set(), del()"| prefsout
  flag -->|"1. wins when given"| site
  store -->|"2. the stored value"| site
  dflt -->|"3. the built-in default"| site
```

- **Every read site applies the precedence itself;** `resolveProvenanceDecision()` is one of them, taking the flag and the resolved key as two arguments so no stage re-derives the answer.
- **`CopilotEnvConfig.read()` is strict:** an unreadable store throws, because wiring, the proxy pin, and the port knobs must never act on an unproven empty.
- **The three accessors** the daemon-side gates reach read degraded instead (`autoStartEnabled()`, `autoUpdateEnabled()`, `idleTimeoutSeconds()`): a throw there would kill the serving daemon, and their flatten is the safe direction (lifecycle off, default window, no self-update).
- **One registry** (`CONFIG_REGISTRY`) owns each key's CLI name, storage key, parser, default, and description; [docs/reference/configuration.md](../reference/configuration.md) lists the keys by hand, and no test compares the page with the registry.

Demonstrated by: [test/store/env_config.test.ts](../../test/store/env_config.test.ts), [test/autoupdate/apply.e2e.test.ts](../../test/autoupdate/apply.e2e.test.ts).

## Install, update, provenance

```mermaid
flowchart TD
  assets[("the binary's embedded assets<br>materialized: the bin and shell payloads, the daemon shims<br>read in place: copilot-env.config and bunfig.toml, the proxy version bounds and the default cooldown")]
  releases[["GET https://api.github.com/repos/Vivswan/copilot-env/releases?per_page=100"]]
  download[["https://github.com/Vivswan/copilot-env/releases/download/{tag}: copilot-env-{triple} (.exe on Windows), checksums.txt, attestation.json"]]
  tuf[["https://tuf-repo-cdn.sigstore.dev: the Sigstore trust root"]]
  prefs[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)")]
  autostatein[("{top}/.autoupdate/autoupdate.json<br>as stored (read at the start)")]
  root["src/lib/self/root.ts<br>rootMode() RootMode isProtectedRoot()<br>src/install/manifest.ts looksLikeInstallRoot()"]
  install["src/install/installer.ts<br>buildInstallPlan() applyInstallPlan() runInstall() pointCurrentAt()"]
  update["src/commands/maintain/update.ts<br>registerUpdateCommand()"]
  preflight["src/autoupdate/preflight.ts<br>runPreflight()"]
  release["src/install/resolve-release.ts<br>resolveTarget() pickAged()"]
  apply["src/autoupdate/apply.ts<br>applyUpdate() recheckVerdict() resolveProvenanceDecision() ProvenanceDecision"]
  prov["src/install/provenance.ts<br>verifyReleaseProvenance()"]
  att["src/install/attestation.ts<br>RELEASE_SIGNER_POLICY parseStatement() assertSubjectsAttested()"]
  layout[("{top}/versions/vX.Y.Z, {top}/current, {top}/bin/agent and agent.ps1")]
  rcfile[("~/.bashrc, ~/.zshrc, or the PowerShell $PROFILE")]
  autostateout[("{top}/.autoupdate/autoupdate.json<br>rewritten (written at the end)")]
  root -->|"checkout or compiled, decided once"| install
  root -->|"a checkout refuses without --force"| update
  assets -->|"reads at plan time, materializes the payloads into the version root"| install
  prefs -->|"reads auto-update, verify-provenance, and update-cooldown as the release age"| preflight
  autostatein -->|"reads lastCheckMs: due once a day"| preflight
  update --> release
  preflight --> release
  releases -->|"reads tags and publish dates"| release
  release --> apply
  download -->|"reads the binary, checksums.txt, attestation.json"| apply
  apply -->|"sha256 against checksums.txt, then the attestation"| prov
  tuf -->|"reads the trusted root"| prov
  prov --> att
  apply -->|"stage, provision with the new binary's install --assets-only, commit by flipping current"| install
  install -->|"writes versions/vX.Y.Z whole, then flips current"| layout
  install -->|"writes the block that sources agents.bashrc or agents.ps1"| rcfile
  preflight -->|"writes lastCheckMs, lastResult"| autostateout
```

- **Trust on first use:** the installer never verifies the release it was fetched from (that would be circular). `agent update` proves origin with Sigstore and fails closed; `--no-verify` and the `update.verify-provenance` key are the two opt-outs, and the skip warning names the way back.
- **Nothing before the commit is best-effort;** past the `current` flip the install has moved forward, so `agent migrate` and the GC (one previous version kept) may fail without stranding it.

Demonstrated by: [test/install/installer.e2e.test.ts](../../test/install/installer.e2e.test.ts), [test/autoupdate/apply.e2e.test.ts](../../test/autoupdate/apply.e2e.test.ts), [test/install/provenance.test.ts](../../test/install/provenance.test.ts).

## Agents are harnesses in one registry

```mermaid
flowchart LR
  ids["src/harness/harness.ts<br>HARNESS_IDS Harness HarnessLaunch UninstallPlan LaunchPlan"]
  registry["src/harness/registry.ts<br>harnesses() harnessFor() harnessByCli() allAgents() enabledAgents() launchers()"]
  claude["src/harness/claude/harness.ts<br>claudeHarness()"]
  codex["src/harness/codex/harness.ts<br>codexHarness()"]
  antigravity["src/harness/antigravity/harness.ts<br>antigravityHarness()"]
  grok["src/harness/grok/harness.ts<br>grokHarness()"]
  opencode["src/harness/opencode/harness.ts<br>opencodeHarness()"]
  wire["src/harness/wiring/named.ts<br>wireManagedAgents()"]
  defaults["src/harness/landing.ts<br>configureDefaultAgents() runAgentConfig()"]
  wiring["src/harness/wiring/routes.ts<br>defaultSetupNeedsProxy() proxyUnusedEverywhere()"]
  env["src/commands/run/env.ts<br>runEnv()"]
  launch["src/commands/run/launch.ts<br>prepareLaunch()"]
  verbs["src/commands/wire/profile.ts"]
  uninstall["src/commands/maintain/uninstall.ts<br>resolveUninstallContext()"]
  health["src/health/agents/registry.ts<br>AGENT_HEALTH"]
  usage["src/usage/transcripts/sources.ts<br>TRANSCRIPT_SOURCES"]
  ids -->|"one id per harness; every id-keyed record derives from it"| registry
  claude --> registry
  codex --> registry
  antigravity --> registry
  grok --> registry
  opencode --> registry
  registry -->|"every managed adapter"| wire
  registry -->|"every managed adapter"| defaults
  registry -->|"each default route"| wiring
  registry -->|"env directives and launcher letters"| env
  registry -->|"the launch plan by CLI"| launch
  registry -->|"one --id flag per harness"| verbs
  registry -->|"each uninstall plan"| uninstall
  ids -->|"keyed by HarnessId"| health
  ids -->|"keyed by HarnessId"| usage
```

- **A harness is its own folder plus one id and one entry per id-keyed record:** `src/harness/<id>/harness.ts` describes it once (adapter, launch, env, flags, uninstall, default route), `HARNESS_IDS` names it, and `registry.ts` maps the id to the factory.
- **The other records are keyed by the same id:** the Direct User-Agent each harness sends (`DIRECT_USER_AGENTS`, `src/harness/wiring/direct_user_agent.ts`), the health module per agent (`AGENT_HEALTH`), and the transcript reader per agent (`SOURCE_TABLE` in `src/usage/transcripts/sources.ts`, a reader or `null`; `TRANSCRIPT_SOURCES` holds the readers alone), each `Record<HarnessId, ...>` or `satisfies` it, so an id without an entry is a compile error, never a silent gap.
- **No cross-cutting site names an agent:** the wiring, the launchers, the shell env, the profile verbs, the uninstall steps, the health rows and scopes, and the cost report iterate the registry. Narration order is `HARNESS_IDS` order; launcher functions sort alphabetically so the shell's order never depends on it.
- **The Copilot CLI is a launch row, not a harness:** it is installed and launched (`co`), but nothing is wired or profiled for it, so it sits beside the registry as `COPILOT_LAUNCHER`.
- **The contract the compiler cannot check** (a harness answering under its own id, unique launcher letters across the registry and the Copilot CLI, a `static-key` value per Direct-capable harness whose credential follows the preference; an always-static harness such as agy, grok, or OpenCode is outside that scope) is pinned by one test.

Demonstrated by: [test/harness/registry.test.ts](../../test/harness/registry.test.ts), [test/commands/run/env.e2e.test.ts](../../test/commands/run/env.e2e.test.ts), [test/commands/maintain/uninstall.e2e.test.ts](../../test/commands/maintain/uninstall.e2e.test.ts).

## The launch path

```mermaid
flowchart LR
  rcfile[("~/.bashrc, ~/.zshrc, or the PowerShell $PROFILE")]
  prefs[("~/.local/share/copilot-env/state.json (global and profiles.<name>: the settings)")]
  env["src/commands/run/env.ts<br>launcherFunctionLines() runEnv()"]
  rc["shell/agents.bashrc<br>shell/agents.ps1"]
  bin["bin/agent<br>bin/agent.ps1"]
  cli["src/cli.ts"]
  launch["src/commands/run/launch.ts<br>parseLaunchAction() prepareLaunch() rewireNamedProfile() runLaunch()"]
  token["src/commands/run/proxy_token.ts<br>resolveProxyToken() launchProxy()"]
  wire["src/harness/wiring/named.ts<br>wireManagedAgents()"]
  daemonproc[["agent start, a child, when the proxy is down"]]
  configs[("~/.codex/config.toml with ~/.codex/{name}.config.toml, and ~/.claude/settings-{name}.json<br>a default repair rewrites config.toml and settings.json through the agent commands instead")]
  catalog[("~/.local/share/copilot-env/codex-model-catalog.json")]
  agentcli[["the agent CLI: claude, codex, agy, grok, opencode, or copilot, a child with inherited stdio"]]
  rcfile -->|"the copilot-env block sources it"| rc
  prefs -->|"reads codex-home, codex-host, launchers, and the recorded mode: managedCodexHome() in src/harness/codex/home.ts, managedClaudeBaseUrl() in src/harness/claude/launch.ts"| env
  env -->|"the only output the agent function evals: each harness's env directives and launcher functions"| rc
  rc -->|"cl runs agent profile launch claude with the arguments"| bin
  bin --> cli
  cli --> launch
  launch -->|"ensureProxy"| token
  launch -->|"a named launch re-renders every managed harness from the slot; a harness's launch says whether a failed re-render aborts"| wire
  token -->|"launchProxy(): spawns it"| daemonproc
  wire -->|"rewrites every managed agent's files"| configs
  launch -->|"refreshCodexCatalog: a due Codex refresh"| catalog
  launch -->|"LaunchPlan: command, args, env, scrub, and agy's relay on Direct (the section above)"| agentcli
```

- **The managed values are re-read after wiring, never taken from the shell:** the wiring step may have moved a port or built the Codex host farm, and nothing refreshes the shell's env between wiring and exec inside one process. The rest of the environment passes through.
- **No execve:** the agent runs as a child and its exit code (or 128 + signal) passes through; the wiring's write reports are deferred until the agent hands the terminal back.

Demonstrated by: [test/commands/run/launch.e2e.test.ts](../../test/commands/run/launch.e2e.test.ts), [test/commands/run/env.e2e.test.ts](../../test/commands/run/env.e2e.test.ts), [test/shell/shell_integration.e2e.test.ts](../../test/shell/shell_integration.e2e.test.ts).

## The tree guards

Four lints under `test/lint/layout/` read the tree itself, never a hand-kept list, so a move that leaves a name behind fails the unit suite:

- **`architecture.ts`** refuses an import no declared layer edge allows, a declared edge no file draws, and a folder over 12 files.
- **`mirror.ts`** refuses a test whose name mirrors no subject, a helper in `test/helpers/` one folder reaches, and data outside `fixtures/`.
- **`repo_paths.ts`** refuses a repository path named in a comment, a page, a workflow, a config, or a shell script that does not exist.
- **`cli_mirror.ts`** refuses a help group with no folder under `src/commands/`, a folder with no group, and a command registered under another group.

Each lint's test runs it over the real tree and over a planted violation, so a green run proves the lint can see.

## The module map

Each node is one layer, labelled with the paths it owns; an arrow means the layer imports the other.

Rendered from `architecture.json` by `bun run docs:arch` (`--check` reports drift, and no test runs it), and the lint in `test/lint/layout/architecture.test.ts` keeps that declaration equal to the import graph under `src/`:

| Lint message          | What to do                               |
| --------------------- | ---------------------------------------- |
| `forbidden import`    | move the import, or declare the edge     |
| `stale allowance`     | delete the edge no file draws            |
| `belongs to no layer` | add the file to a layer or `exclude`     |
| `owns no file`        | fix the path, or delete it from `layers` |

- **`forbidden import`:** in full, `forbidden import store -> harness: src/store/paths.ts -> src/harness/registry.ts; move it or declare the edge`. Declare the edge by adding `harness` under `edges.store`, when the dependency is right.
- **`stale allowance`:** in full, `stale allowance store -> harness: no file draws it; remove it from architecture.json`. Delete `harness` from `edges.store`; the declaration lists only edges the code draws.
- **`belongs to no layer`:** in full, `src/mcp/server.ts belongs to no layer in architecture.json`. Nothing is dropped silently.
- **`owns no file`:** in full, `layer mcp names src/mcp/, which owns no file of the graph`.

An edge is any relative import: runtime, type-only, re-export, side-effect, or a string-literal `import()`. Imports inside one layer are not edges, and a layer absent from `edges` imports nothing outside itself.

<!-- BEGIN GENERATED: architecture-map (bun run docs:arch; derived from architecture.json) -->

```mermaid
graph TD
  cli["src/cli.ts"]
  commands["src/commands/"]
  harness["src/harness/"]
  claude["src/harness/claude/"]
  codex["src/harness/codex/"]
  antigravity["src/harness/antigravity/"]
  grok["src/harness/grok/"]
  opencode["src/harness/opencode/"]
  copilot["src/copilot/"]
  proxy["src/proxy/"]
  proxy_preload["src/proxy/preload/"]
  store["src/store/"]
  health["src/health/"]
  install["src/install/"]
  autoupdate["src/autoupdate/"]
  usage["src/usage/"]
  shell["src/shell/"]
  mcp["src/mcp/"]
  migrations["src/migrations/"]
  lib["src/lib/"]
  cli --> commands
  cli --> lib
  commands --> autoupdate
  commands --> codex
  commands --> copilot
  commands --> harness
  commands --> health
  commands --> install
  commands --> mcp
  commands --> migrations
  commands --> proxy
  commands --> shell
  commands --> store
  commands --> usage
  commands --> lib
  harness --> antigravity
  harness --> claude
  harness --> codex
  harness --> copilot
  harness --> grok
  harness --> install
  harness --> mcp
  harness --> opencode
  harness --> proxy
  harness --> store
  harness --> lib
  claude --> copilot
  claude --> harness
  claude --> mcp
  claude --> proxy
  claude --> store
  claude --> lib
  codex --> copilot
  codex --> harness
  codex --> proxy
  codex --> store
  codex --> lib
  copilot --> store
  copilot --> lib
  proxy --> copilot
  proxy --> store
  proxy --> lib
  proxy_preload --> copilot
  proxy_preload --> proxy
  proxy_preload --> store
  store --> lib
  health --> antigravity
  health --> autoupdate
  health --> claude
  health --> codex
  health --> copilot
  health --> grok
  health --> opencode
  health --> harness
  health --> proxy
  health --> shell
  health --> store
  health --> lib
  install --> copilot
  install --> store
  install --> shell
  install --> lib
  autoupdate --> install
  autoupdate --> store
  autoupdate --> lib
  usage --> antigravity
  usage --> claude
  usage --> codex
  usage --> copilot
  usage --> grok
  usage --> harness
  usage --> opencode
  usage --> store
  usage --> lib
  shell --> lib
  mcp --> copilot
  mcp --> store
  mcp --> lib
  migrations --> autoupdate
  migrations --> claude
  migrations --> codex
  migrations --> copilot
  migrations --> harness
  migrations --> proxy
  migrations --> shell
  migrations --> store
  migrations --> lib
  antigravity --> copilot
  antigravity --> harness
  antigravity --> proxy
  antigravity --> store
  antigravity --> lib
  grok --> copilot
  grok --> harness
  grok --> proxy
  grok --> store
  grok --> lib
  opencode --> copilot
  opencode --> harness
  opencode --> proxy
  opencode --> store
  opencode --> lib
```

<!-- END GENERATED: architecture-map -->
