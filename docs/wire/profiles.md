---
title: Profiles
group: Wire
order: 4
---

# Profiles

A profile is an atomic unit: ONE credential + ONE mode (direct or proxy, never both), always wired into EVERY agent. The mode is Codex's and Claude's; Antigravity rides the profile's proxy under either. Several sessions then run at once without touching the default setup.

```bash
agent profile work add --proxy                # the mode, then the credential step (it asks how)
agent profile work add --proxy --no-auth      # headless: the mode alone, then
agent profile work auth --provider gh-env     # the credential; wires every agent
cl --profile work        # Claude under the profile (its own proxy daemon, own port)
cx --profile work        # Codex under the same profile
ag --profile work        # Antigravity under the same profile, through its daemon
agent list               # NAME  MODE  PROVIDER  DAEMON
agent profile work del --yes  # stop its daemon, clear its credential, strip every agent's wiring
```

- **No fallback:** a named profile hard-fails rather than falling back to the default credential. Re-authenticate one with `agent profile <name> auth`.
- **Own daemon:** a proxy-mode profile runs in an isolated home (`<copilot-api home>/profiles/<name>`) on a stable reserved port, managed via `agent profile <name> start` / `stop`.
- **Own files:** Claude reads `~/.claude/settings-<name>.json`; Codex reads `~/.codex/<name>.config.toml`, whose top-level `model_provider` selects the `[model_providers.copilot-env-<name>]` table in `config.toml`. Both are on the [files page](../reference/files.md).
- **`codex --profile <name>`** layers that file over `config.toml`, and your own keys in the profile file survive a rewire.
- **Antigravity has no file of its own:** `ag --profile <name>` carries the profile in its environment.
- **Switch mode:** re-run `add` with the other mode flag.
- **Web-search caveat:** a DIRECT profile over a PROXY default has no search path in Claude. The builtin 400s on Direct, and the machine-global MCP server is only registered while the default wiring is direct ([web search](../agents/claude.md#web-search-for-claude-code)).
- **Workaround:** register the server by hand there, under a name other than `copilot-env`. A hand-written entry under that name reads as foreign, so a later default wiring leaves it alone and cannot register its own.

The default is a profile too: `agent profile [<name>] <verb>` with no name addresses it, and `agent init`, `agent auth`, and the other shortcuts are its verbs ([commands](../use/commands.md#the-default-profiles-shortcuts)).
