---
title: Claude
group: Agents
order: 2
---

# Claude

What Claude gets beyond the wiring: web search on Direct, telemetry off, and Claude Desktop wired beside Claude Code. The keys are the [`claude.*` group](../reference/configuration.md#claude); the files are on the [files page](../reference/files.md#claude-code).

## Web search for Claude Code

Claude Code wired to GitHub Copilot Direct cannot use its builtin WebSearch: Copilot's Anthropic-compatible endpoint rejects the server-side search tool with a 400.

```text
Direct:  Claude Code -> copilot-env's MCP server (agent profile mcp --serve) -> web_search -> Copilot's Responses API
         the builtin WebSearch is denied; the answer comes back cited, with a Sources: list
Proxy:   Claude Code -> the builtin WebSearch, as shipped
```

- **Wiring Claude direct sets this up by itself,** in Claude Code's user scope. The [files page](../reference/files.md#claude-code) names the commands that add the pair and the ones that take it back.
- **`agent mcp`** prints every managed agent's registration and its key.
- **The pair is opt-out:**

```bash
agent mcp --remove                       # unregister from every managed agent + restore the builtin + remember the opt-out
agent config set claude.wire-mcp true    # opt Claude back in (applies on the next direct wiring)
```

- **Every managed agent gets the same server on a Direct default,** in its own config file under its own `<agent>.wire-mcp` key: the [Codex](codex.md#web-search), [Antigravity](antigravity.md#how-agy-is-wired), [Grok](grok.md#how-grok-is-wired), and [OpenCode](opencode.md#how-opencode-is-wired) pages name the file. A proxy default removes it: the proxy serves web search itself.
- **A server you provide another way** (an MCP client's own server list, say) wants the key off for that agent. For Claude the deny goes with it, so the builtin WebSearch stays reachable and 400s on Direct until you add `"WebSearch"` to `permissions.deny` in `settings.json` yourself.

- **The search model** follows the [`proxy.message-websearch-model`](../reference/configuration.md#proxy) key, shared with the proxy; when a change applies to each is on that page.
- **With nothing stored,** the tool searches with `gpt-small`: the newest lightweight GPT the credential's catalog lists, else the cheapest Responses model it does list, said on stderr. The [model aliases](../reference/configuration.md#model-aliases) it and the proxy accept are on the configuration page.

```bash
agent config set proxy.message-websearch-model gpt-5.6-sol   # one override, both surfaces
```

The server is client-agnostic. Register it in Cursor or any other MCP client by pointing at the launcher; Codex itself needs no MCP for search, since it speaks the Responses API natively.

```jsonc
{
  "mcpServers": {
    "copilot-env": {
      "type": "stdio",
      "command": "/path/to/copilot-env/bin/agent",
      "args": ["profile", "mcp", "--serve"]
    }
  }
}
```

- **Credential:** it resolves the `agent profile auth` credential. Only when no provider is stored at all does it fall back to `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, so a bare clone works:

```bash
GH_TOKEN=... bin/agent profile mcp --serve
```

- **A stored provider that no longer resolves** is an error, never a silent switch to the env.
- **Profiles:** the registered server uses the default credential. A named profile that needs its own registers a second entry running `agent profile <name> mcp --serve`; the [profiles page](../use/profiles.md#named-profiles) has the Direct-over-proxy caveat.
- **Plugin + skill:** the repo doubles as a Claude Code plugin (`.claude-plugin/`, which bundles the MCP server inline) and a skills collection. The companion [`web-search` skill](../../skills/web-search) installs with:

```bash
npx skills add Vivswan/copilot-env
```

- **Windows:** the plugin's bundled registration runs `bin/agent`, a POSIX script. Wire through `agent profile add` or register `bin\agent.ps1` by hand instead.

## Telemetry

Every Claude Code wiring pass turns Claude Code's own telemetry off in the settings file it writes, `settings.json` for the default and `settings-<name>.json` for a profile. The model requests to Copilot are untouched. The [files page](../reference/files.md#claude-code) names the keys.

- **Off:** usage metrics, error reports, `/feedback` (with `/bug` and `/share`), the session quality surveys, the rest of Claude Code's nonessential traffic, and the WebFetch hostname check against Anthropic.
- **WebFetch then fetches without Anthropic's blocklist check.** A `WebFetch` permission rule in `settings.json` is yours to add if you want a domain list.
- **Side effect:** Claude Code's own auto-updater and its feature-flag fetch stop with the nonessential traffic, so a feature behind a flag (Remote Control among them) is unavailable in a wired session. Update Claude Code yourself.
- **A switch you set by hand** becomes copilot-env's at the next pass: it is rewritten to the off value, and `agent uninstall` removes it with the wiring.
- **Claude Desktop:** the entry a wiring pass writes has all telemetry off too (below).

## Claude Desktop

`claude.desktop` applies at the next `agent profile [<name>] add` / `sync` or `agent sync` wiring; setting the key writes no Desktop file itself. After a wiring pass, quit and reopen Claude Desktop: it reads everything below at launch only, and lands on the GitHub Copilot gateway with no sign-in chooser.

One exception: a configuration you applied in the app yourself stays applied, since a wire never displaces it. `agent profile check --claude` names it, and the switch is `Developer > Configure Third-Party Inference...`.

What a wiring pass sets, and why:

- **The gateway entry, one per wired default or profile:** provider `gateway`, and the credential from the `agent` launcher run as the helper script with its arguments (`agent profile [<name>] auth --get` or `proxy-token --yes`), or the [static key](../reference/configuration.md#profile).
- **In the entry too:** the model list (first row = default model, newest of the most capable family), and the `copilot-env` MCP server.
- **`"defaultModelEffort": "high"`:** the default model starts at high effort in Chat, Cowork, and Code. `agent config set claude.desktop-effort <level>` (`low`, `medium`, `high`, `xhigh`, `max`) changes it at the next wiring pass.
- **`"builtinBrowserEnabled": true` and the other switches the app ships off:** as many capabilities as possible. The built-in browser in Cowork and Code, desktop extensions, file analysis, Auto mode in Cowork, cost display, the 1M window, import/export; all telemetry off.
- **`"deploymentMode": "3p"`:** the app boots third-party instead of asking "Continue with Gateway" or "sign in with Claude.ai"; other keys in the file are kept.
- **`{"allowDevTools": true}`:** the Developer menu, where saved entries are switched (`Developer > Configure Third-Party Inference...`).

A wiring pass writes only the keys whose app default differs from what copilot-env wants. A switch the app already ships on (Cowork, Code, skill creation, plugins, scheduled tasks, keep-awake, Developer Mode) is not written, so a change you make to it in the app stands.

The files these land in, what writes and removes them, and where they sit on each platform are on the [files page](../reference/files.md#claude-desktop).

- **On:** a wiring pass ends with `Claude Desktop is ready to use.` once the default entry is wired, applied, and the app boots third-party.
- **Off:** the default entry stays in place as yours, named once and never rewritten; only `agent uninstall` removes it. Profile entries go.
- **Drift:** `agent profile check --claude` and `agent health` report an entry missing or stale with the key on, profile entries left behind after turning it off, which entry the app applies, and whether it will show the sign-in chooser or lacks the Developer menu.
