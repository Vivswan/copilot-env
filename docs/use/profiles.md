---
title: Profiles
group: Use
order: 1
---

# Profiles

A profile is ONE credential + ONE mode, wired into every agent you use ([the agents you use](../reference/configuration.md#the-agents-you-use)). The default setup is a profile too: `agent profile <verb>` with no name addresses it, and `agent init`, `agent auth`, and the other shortcuts are its verbs.

```bash
agent profile add        # the first wiring: asks for the credential, picks the mode, wires every managed agent
agent profile            # every profile: NAME  MODE  PROVIDER  DAEMON
agent profile --help     # every verb
```

## The mode

|                 | Direct         | Proxy             |
| --------------- | -------------- | ----------------- |
| Talks to        | GitHub Copilot | a local daemon    |
| Runs locally    | nothing        | the daemon        |
| Claude's search | an MCP tool    | builtin WebSearch |

- **No mode flag:** on the default profile, `add` probes whether the credential can use Direct, and picks the proxy when it cannot. A rerun keeps the recorded mode unless you accept the switch. A new named profile needs `--direct`, `--proxy`, or `--auto`.
- **`--direct` and `--proxy`** skip the probe and force one mode for every managed agent.
- **Switch mode:** re-run `add` with the other flag.
- **The daemon** is [`@jeffreycao/copilot-api`](https://www.npmjs.com/package/@jeffreycao/copilot-api), fetched on first use. Run it with `agent start` / `agent stop`, or let the [managed lifecycle](proxy.md) do it.
- **Search on Direct:** an MCP tool replaces Claude Code's WebSearch ([web search](../agents/claude.md#web-search-for-claude-code)).

## The credential

`agent profile auth` stores one GitHub Copilot credential. With none stored, it asks which way in a terminal. `--provider` names one, to switch or to run headless.

| `--provider` | The credential is     |
| ------------ | --------------------- |
| `copilot`    | GitHub's device flow  |
| `gh-cli`     | the `gh` login        |
| `gh-token`   | a token you paste     |
| `gh-env`     | a token in an env var |

- **`--set <token>`** stores a token with no prompt.
- **`gh-env`** reads `$COPILOT_GITHUB_TOKEN`, `$GH_TOKEN`, or `$GITHUB_TOKEN`.

## Named profiles

Several sessions run at once, each under its own credential and mode, without touching the default setup.

```bash
agent profile work add --proxy                # the mode, then the credential step (it asks how)
agent profile work add --proxy --no-auth      # headless: the mode alone, then
agent profile work auth --provider gh-env     # the credential; wires every managed agent
cl --profile work        # Claude under the profile (its own proxy daemon, own port)
cx --profile work        # Codex under the same profile
ag --profile work        # Antigravity under the same profile
gk --profile work        # Grok under the same profile (its own GROK_HOME)
oc --profile work        # OpenCode under the same profile (its own config dir and database)
agent profile work del --yes  # stop its daemon, clear its credential, strip every agent's wiring
```

- **No fallback:** a named profile hard-fails rather than falling back to the default credential. Re-authenticate one with `agent profile <name> auth`.
- **Own daemon:** a proxy-mode profile runs its own daemon on its own port: `agent profile <name> start` / `stop`.
- **Own files:** Claude and Codex each read the profile's own config file, `ag --profile <name>` hands Antigravity its own, `gk --profile <name>` runs Grok in a home of its own, and `oc --profile <name>` OpenCode in its own. All are on the [files page](../reference/files.md). Your own keys in Codex's profile file survive a rewire.
- **Nothing of OpenCode's in `agent profile env`:** it never activates a named OpenCode profile; the named config dir and database follow the profile's launch alone (`oc --profile <name>`, `ocx --profile <name>`, `agent profile <name> launch opencode`).
- **Web-search caveat:** a DIRECT profile over a PROXY default has no search path in Claude. The builtin 400s on Direct, and the machine-global MCP server is only registered while the default wiring is direct ([web search](../agents/claude.md#web-search-for-claude-code)).
- **Workaround:** register the server by hand there, under a name other than `copilot-env`. A hand-written entry under that name would stop a later default wiring from registering its own.
