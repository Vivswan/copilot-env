# copilot-env

copilot-env points the Codex, Claude, Antigravity, Grok, and OpenCode CLIs at GitHub Copilot, either through a local `@jeffreycao/copilot-api` proxy it manages or straight to Copilot Direct. Everything it does is an `agent` subcommand or an `agent config` key, and these pages cover them by job. `agent <command> --help` has every command and flag.

```text
docs/
|-- install/      copilot-env on a machine
|   |-- install.md       one line per OS, the flags, a pinned version
|   |-- clis.md          agent shell clis: each vendor's installer, --cooldown, what each writes
|   |-- update.md        agent update, provenance, verifying a download by hand
|   `-- uninstall.md     what goes, what stays
|-- use/          the day-to-day commands
|   |-- profiles.md      one credential + one mode, every agent: Direct or proxy, named profiles
|   |-- launchers.md     shell integration, ag / cl / co / cx / gk / oc, the relaxed variants
|   |-- proxy.md         agent start / stop, the managed lifecycle
|   |-- health.md        agent health, --live
|   `-- cost.md          agent cost, the price sources, the usage index, agent credits
|-- agents/       what each agent gets beyond the wiring
|   |-- codex.md         the model catalog, per-host CODEX_HOME
|   |-- claude.md        web search on Direct, Claude Desktop
|   |-- antigravity.md   the gateway env, the `#` URL, the model picker
|   |-- grok.md          the model tables, the credential in the environment, the picker
|   `-- opencode.md      the provider entry in opencode.json, the key file, the picker
|-- reference/
|   |-- configuration.md every agent config key: scope, default, effect; env overrides
|   `-- files.md         every file written outside copilot-env's homes, per home
`-- internals/
    |-- architecture.md  the decisions as diagrams over real files, the module map
    |-- development.md   a checkout, the tests, the fakes, the release gate
    `-- dry-run-facade.md how a dry run keeps reads and writes on one seam
```

## I want to...

- Install on macOS, Linux, or Windows: [Install](install/install.md)
- Install a specific version, or change the install directory: [Install: install flags](install/install.md#install-flags)
- Install or update the Claude, Copilot, Codex, Antigravity, Grok, and OpenCode CLIs: [Installing the CLIs](install/clis.md)
- Understand Direct vs the proxy, and which one `agent profile add` picks: [Profiles: the mode](use/profiles.md#the-mode)
- Update, or check what `agent update` verifies: [Updating](install/update.md)
- Verify a downloaded binary against the release attestation: [Updating: verifying a download](install/update.md#verifying-a-download-by-hand)
- Remove copilot-env from a machine: [Uninstall](install/uninstall.md)
- See what the shell integration sets up: [Shell integration](use/launchers.md#shell-integration)
- Check a real launch end-to-end with `agent health --live`: [Health checks](use/health.md)
- Get the `ag` / `cl` / `co` / `cx` / `gk` / `oc` launchers, or their permissive variants: [Launchers](use/launchers.md#launchers)
- Let the proxy start on demand and stop when idle: [The proxy daemon: managed lifecycle](use/proxy.md#managed-proxy-lifecycle-auto-start)
- Give Claude Code web search on Direct, or register the MCP server elsewhere: [Claude: web search](agents/claude.md#web-search-for-claude-code)
- See what I spent, and what the usage index stores: [Cost reporting](use/cost.md)
- Look up any `agent config` key and its default: [Configuration](reference/configuration.md)
- Change a proxy-side setting and know when it applies: [Configuration: proxy](reference/configuration.md#proxy)
- Give Codex Copilot's real context windows: [Codex: model catalog](agents/codex.md#codex-model-catalog)
- Keep one `CODEX_HOME` per host: [Codex: per-host CODEX_HOME](agents/codex.md#per-host-codex_home)
- Wire Claude Desktop, or see which files it touches: [Claude: Claude Desktop](agents/claude.md#claude-desktop)
- See how agy is wired, why its Direct URL ends in `#`, or set its model picker: [Antigravity](agents/antigravity.md)
- See how grok is wired, where its credential comes from, or set its model picker: [Grok](agents/grok.md)
- See how OpenCode is wired, where its key file sits, or set its model picker: [OpenCode](agents/opencode.md)
- Pin the proxy version or the cooldown with an env var: [Configuration: environment overrides](reference/configuration.md#environment-overrides)
- Store the GitHub Copilot credential, or switch how it is obtained: [Profiles: the credential](use/profiles.md#the-credential)
- Use a personal access token with the proxy: [Configuration: profile](reference/configuration.md#profile)
- Bake the credential into one agent's config, or both: [Configuration: profile](reference/configuration.md#profile)
- Run several sessions under different credentials or modes: [Profiles: named profiles](use/profiles.md#named-profiles)
- See every file copilot-env writes outside its own homes, and what removes it: [Files copilot-env writes](reference/files.md)
- Run the CLI from a checkout, or find the tasks, the env init, and the rules: [Development](internals/development.md)
- See the decisions as diagrams over real files, and which module imports which: [Architecture](internals/architecture.md)
- See how a dry run keeps its reads and writes on one seam: [Dry-run filesystem](internals/dry-run-facade.md)
