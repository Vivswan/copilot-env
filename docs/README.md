# copilot-env

copilot-env points the Codex and Claude CLIs at GitHub Copilot, either through a local `@jeffreycao/copilot-api` proxy it manages or straight to Copilot Direct. Everything it does is an `agent` subcommand or an `agent config` key, and these pages cover them by job.

```text
docs/
|-- install/      copilot-env on a machine
|   |-- install.md       one line per OS, the flags, a pinned version
|   |-- clis.md          agent shell --clis: each vendor's installer, --cooldown, what each writes
|   |-- update.md        agent update, provenance, verifying a download by hand
|   `-- uninstall.md     what goes, what stays
|-- wire/         pointing the agents at Copilot
|   |-- first-wiring.md  the first agent profile add: Direct vs proxy, the probe
|   |-- credential.md    providers, the gh-cli pin, PAT passthrough, static key
|   |-- identity.md      the client identity survey, the Copilot host, pinning
|   `-- profiles.md      one credential + one mode, both agents, own daemon
|-- use/          the day-to-day commands
|   |-- commands.md      the command tree, one table per group, --dry-run, width, color
|   |-- launchers.md     shell integration, cl / co / cx / ag, the relaxed variants
|   |-- proxy.md         agent start / stop, the managed lifecycle
|   |-- health.md        agent health, --live
|   `-- cost.md          agent cost, the price sources, the usage index, agent credits
|-- agents/       what each agent gets beyond the wiring
|   |-- codex.md         the model catalog, per-host CODEX_HOME
|   |-- claude.md        web search on Direct, Claude Desktop
|   `-- antigravity.md   agy through the proxy: the gateway environment, the model list
|-- reference/
|   |-- configuration.md every agent config key: scope, default, effect; env overrides
|   `-- files.md         every file written outside copilot-env's homes, per home
`-- internals/
    |-- architecture.md  the decisions as diagrams over real files, the module map
    |-- development.md   a checkout, the tests, the fakes, the release gate
    `-- dry-run-facade.md how a dry run keeps reads and writes on one seam
```

## I want to...

| Goal                                                                          | Read                                                                                     |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Install on macOS, Linux, or Windows                                           | [Install](install/install.md)                                                            |
| Install a specific version, or change the install directory                   | [Install: install flags](install/install.md#install-flags)                               |
| Install or update the Claude, Copilot, and Codex CLIs                         | [Installing the CLIs](install/clis.md)                                                   |
| Understand Direct vs the proxy, and which one `agent profile add` picks       | [First wiring](wire/first-wiring.md)                                                     |
| Update, or check what `agent update` verifies                                 | [Updating](install/update.md)                                                            |
| Verify a downloaded binary against the release attestation                    | [Updating: verifying a download](install/update.md#verifying-a-download-by-hand)         |
| Remove copilot-env from a machine                                             | [Uninstall](install/uninstall.md)                                                        |
| Look up a command and its flags                                               | [Commands](use/commands.md)                                                              |
| See what the shell integration sets up                                        | [Shell integration](use/launchers.md#shell-integration)                                  |
| Check a real launch end-to-end with `agent health --live`                     | [Health checks](use/health.md)                                                           |
| Get the `cl` / `co` / `cx` / `ag` launchers, or their permissive variants     | [Launchers](use/launchers.md#launchers)                                                  |
| Let the proxy start on demand and stop when idle                              | [The proxy daemon: managed lifecycle](use/proxy.md#managed-proxy-lifecycle-auto-start)   |
| Give Claude Code web search on Direct, or register the MCP server elsewhere   | [Claude: web search](agents/claude.md#web-search-for-claude-code)                        |
| See what I spent, and what the usage index stores                             | [Cost reporting](use/cost.md)                                                            |
| Look up any `agent config` key and its default                                | [Configuration](reference/configuration.md)                                              |
| Change a proxy-side setting and know when it applies                          | [Configuration: proxy](reference/configuration.md#proxy)                                 |
| Give Codex Copilot's real context windows                                     | [Codex: model catalog](agents/codex.md#codex-model-catalog)                              |
| Keep one `CODEX_HOME` per host                                                | [Codex: per-host CODEX_HOME](agents/codex.md#per-host-codex_home)                        |
| Wire Claude Desktop, or see which files it touches                            | [Claude: Claude Desktop](agents/claude.md#claude-desktop)                                |
| Run Antigravity (`agy`) through the proxy, or pick the models it lists        | [Antigravity](agents/antigravity.md)                                                     |
| Pin the proxy version or the cooldown with an env var                         | [Configuration: environment overrides](reference/configuration.md#environment-overrides) |
| Store the GitHub Copilot credential, or switch how it is obtained             | [Credential: providers](wire/credential.md#providers)                                    |
| Use a personal access token with the proxy                                    | [Credential: PAT passthrough](wire/credential.md#pat-passthrough)                        |
| See which Copilot client identity each host accepts, or pin one               | [Identity and host](wire/identity.md)                                                    |
| Bake the credential into one agent's config, or both                          | [Credential: static key](wire/credential.md#static-key)                                  |
| Run several sessions under different credentials or modes                     | [Profiles](wire/profiles.md)                                                             |
| See every file copilot-env writes outside its own homes, and what removes it  | [Files copilot-env writes](reference/files.md)                                           |
| Run the CLI from a checkout, or find the tasks, the env init, and the rules   | [Development](internals/development.md)                                                  |
| See the decisions as diagrams over real files, and which module imports which | [Architecture](internals/architecture.md)                                                |
| See how a dry run keeps its reads and writes on one seam                      | [Dry-run filesystem](internals/dry-run-facade.md)                                        |
