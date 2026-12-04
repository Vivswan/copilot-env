---
title: Claude
group: Agents
order: 2
---

# Claude

What Claude gets beyond the wiring: web search on Direct, and Claude Desktop wired beside Claude Code. The keys are the [`claude.*` group](../reference/configuration.md#claude); the files are on the [files page](../reference/files.md#claude-code).

## Web search for Claude Code

Claude Code wired to GitHub Copilot Direct cannot use its builtin WebSearch. Copilot's Anthropic-compatible endpoint rejects the server-side search tool with a 400.

Copilot's own Responses API does serve web search, so copilot-env ships an MCP stdio server. `agent profile mcp --serve` runs it, and its `web_search` tool proxies through that API and returns a cited answer with a `Sources:` list. Bare `agent profile mcp` prints the wiring status.

Wiring Claude direct sets this up by itself: it registers the server in Claude Code's user scope and denies the broken builtin. The [files page](../reference/files.md#claude-code) names the commands that add the pair and the ones that take it back. Through the local proxy the builtin WebSearch works, so nothing is needed there.

The pair is opt-out:

```bash
agent profile mcp --remove          # unregister + restore the builtin + remember the opt-out
agent config set claude.wire-mcp true    # opt back in (applies on the next direct wiring)
```

The search model follows the [`proxy.message-websearch-model`](../reference/configuration.md#proxy) key, shared with the proxy; when a change applies to each is on that page. With nothing stored, the tool searches with `gpt-5-mini` while the credential's catalog lists it, else with the cheapest Responses model it does list, and says so on stderr.

```bash
agent config set proxy.message-websearch-model gpt-5.6-sol   # one override, both surfaces
```

The server is client-agnostic. Register it in Cursor or any other MCP client by pointing at the launcher. Codex itself needs no MCP for search, since it speaks the Responses API natively.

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

- **Credential:** it resolves the `agent profile auth` credential. Only when no provider is stored at all does it fall back to `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, so a bare clone works: `GH_TOKEN=... bin/agent profile mcp --serve`. A stored provider that no longer resolves is an error, never a silent switch to the env.
- **Profiles:** the registered server uses the default credential. A named profile that needs its own registers a second entry running `agent profile <name> mcp --serve`; the [profiles page](../wire/profiles.md) has the Direct-over-proxy caveat.
- **Plugin + skill:** the repo doubles as a Claude Code plugin (`.claude-plugin/`, which bundles the MCP server inline) and a skills collection. `npx skills add Vivswan/copilot-env` installs the companion [`web-search` skill](../../skills/web-search).
- **Windows:** the plugin's bundled registration runs `bin/agent`, a POSIX script. Wire through `agent profile add` or register `bin\agent.ps1` by hand instead.

## Claude Desktop

`claude.desktop` applies at the next `agent profile [<name>] add` / `sync` or `agent sync` wiring. Setting the key writes no Desktop file itself. After a wiring pass, quit and reopen Claude Desktop: it reads everything below at launch only, and lands on the GitHub Copilot gateway with no sign-in chooser.

One exception: a configuration you applied in the app yourself stays applied, since a wire never displaces it. `agent profile check --claude` names it, and the switch is `Developer > Configure Third-Party Inference...`.

What a wiring pass sets, and why:

- **The gateway entry, one per wired default or profile:** provider `gateway`, credential from the `agent` launcher run as the helper script with its arguments (`agent profile [<name>] auth --get` or `proxy-token --yes`) or the [static key](../wire/credential.md#static-key), the model list (first row = default model, newest of the most capable family), the `copilot-env` MCP server.
- **`"defaultModelEffort": "high"`:** the default model starts at high effort in Chat, Cowork, and Code; `agent config set claude.desktop-effort <level>` (`low`, `medium`, `high`, `xhigh`, `max`) changes it at the next wiring pass.
- **`"builtinBrowserEnabled": true` and the other switches the app ships off:** as many capabilities as possible: the built-in browser in Cowork and Code, desktop extensions, file analysis, Auto mode in Cowork, cost display, the 1M window, import/export; all telemetry off.
- **`"deploymentMode": "3p"`:** the app boots third-party instead of asking "Continue with Gateway" or "sign in with Claude.ai"; other keys in the file are kept.
- **`{"allowDevTools": true}`:** the Developer menu, where saved entries are switched (`Developer > Configure Third-Party Inference...`).

A wiring pass writes only the keys whose app default differs from what copilot-env wants. A switch the app already ships on (Cowork, Code, skill creation, plugins, scheduled tasks, keep-awake, Developer Mode) is not written, so a change you make to it in the app stands.

The files these land in, what writes and removes them, and where they sit on each platform are on the [files page](../reference/files.md#claude-desktop).

- **On:** a wiring pass ends with `Claude Desktop is ready to use.` once the default entry is wired, applied, and the app boots third-party; which passes write what is on the [files page](../reference/files.md#claude-desktop).
- **Off:** the default entry stays in place as yours, named once and never rewritten; only `agent uninstall` removes it. Profile entries go; what the same writes remove is on the [files page](../reference/files.md#claude-desktop).
- **Drift:** `agent profile check --claude` and `agent health` report an entry missing or stale with the key on, profile entries left behind after turning it off, which entry the app applies, and whether it will show the sign-in chooser or lacks the Developer menu.
