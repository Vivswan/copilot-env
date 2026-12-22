# web-search

Web search for AI coding agents through GitHub Copilot's Responses API, backed by the copilot-env MCP server (`agent profile mcp --serve`).

Claude Code wired directly to `api.githubcopilot.com` cannot use its builtin WebSearch: the Copilot host rejects Anthropic's server-side search tool with a 400.

Copilot's own `/responses` endpoint executes web search server-side, so the copilot-env MCP server exposes it as a `web_search` tool that any MCP client can call.

The skill in this folder teaches an agent when and how to use it, with a fallback workflow for sessions where the tool is missing.

## Setup

The server ships with [copilot-env](https://github.com/Vivswan/copilot-env). A Direct default wiring (`agent init --direct`, `agent profile add` / `sync`) registers it in every managed agent's own config: Claude Code, Codex, Antigravity, Grok, and OpenCode, each behind its `<agent>.wire-mcp` key. The JSON below is for another MCP client, or a named profile's second server; in those five, pick a name other than `copilot-env`, which copilot-env's own passes reclaim:

```jsonc
// see .mcp.json.example; in Claude Code use a name other than copilot-env
{
  "mcpServers": {
    "copilot-search": {
      "type": "stdio",
      "command": "/path/to/copilot-env/bin/agent",
      "args": ["profile", "mcp", "--serve"]
    }
  }
}
```

On Windows, run the PowerShell launcher instead: `powershell -NoProfile -ExecutionPolicy Bypass -File <checkout>/bin/agent.ps1 profile mcp --serve`.

In a dev checkout the launcher self-bootstraps: the FIRST spawn installs the locked dependencies before the server answers, which can outlast an MCP client's startup window. If the first connection times out, run `bin/agent --help` once to warm the checkout, then reconnect. An installed copilot-env is a single binary and has no such warm-up.

## Credentials

The server resolves the copilot-env credential (`agent profile auth`). Without one it reads `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, or `GITHUB_TOKEN` from the environment, so a bare clone works with `GH_TOKEN=... bin/agent profile mcp --serve`. The registered server always uses the default credential; a named profile that needs its own can register a second entry running `agent profile <name> mcp --serve`.

## Configuration

- `agent config set proxy.message-websearch-model <id>` picks the search model (read on every call; default `gpt-small`, the newest lightweight GPT in the catalog, the same default the proxy uses).
- `agent mcp --remove` unregisters the server from every managed agent, restores Claude Code's builtin WebSearch permission, and stores a durable opt-out (`<agent>.wire-mcp false`).
