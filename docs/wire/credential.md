---
title: Credential
group: Wire
order: 2
---

# Credential

`agent profile auth` is the credential front door: one GitHub Copilot credential, resolved at fetch time. Agent configs never store a copy, and `gh-cli` holds no token of its own; `static-key` ([below](#static-key)) is the one opt-out.

This page is about the credential alone:

- **The wiring commands that ask for one:** the [first wiring page](first-wiring.md).
- **The profiles that carry one each:** the [profiles page](profiles.md).
- **The client identity and host it is sent under:** the [identity page](identity.md).

## Providers

| `--provider` | Where the credential comes from                                               |
| ------------ | ----------------------------------------------------------------------------- |
| `copilot`    | GitHub device flow (`read:user` scope)                                        |
| `gh-cli`     | the machine's existing `gh` login, pinned to one account at auth time (below) |
| `gh-token`   | paste a GitHub token; `--set <token>` stores one non-interactively            |
| `gh-env`     | copy a token from `$COPILOT_GITHUB_TOKEN` / `$GH_TOKEN` / `$GITHUB_TOKEN`     |

- **`copilot`** runs GitHub's device flow in copilot-env itself (VS Code Copilot's OAuth app, `read:user`), printing the URL and code on stderr. The token goes straight into the credential store; no proxy-side token file is written.
- **`gh-cli`** pins an account when you run `agent profile auth`, or records `auto` when you ask for it by name (the pin, below).
- **`gh-env`** in a terminal always shows the var and its GitHub account first: one set asks yes/no, several set get a menu. Headless takes the most specific (servers).
- **Every pasted or copied token** is labelled with the account GitHub reports for it (GraphQL `viewer`, no `gh` needed); a lookup miss only changes the label.
- **`--get` / `--del` / `--check`** print, clear, or check that a credential resolves.
- **`--dry-run`** runs no login: it plans the slot write from `--set` or `--gh-user` (a device flow is named, not run). With no credential resolving it needs `--provider`, `--set <token>`, or `--gh-user <login|auto>`.
- **`agent profile <name> auth`** addresses one [profile](profiles.md)'s slot; bare `agent profile` lists every profile with its provider.

### The `gh-cli` pin

| `gh-cli` slot       | Chosen when                                             | Resolves through                                                        | After `gh auth switch` or `gh auth login`          |
| ------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------- |
| pinned to `<login>` | `--gh-user <login>` names it, or the no-flag rule below | `gh auth token --user <login> --hostname github.com` (gh 2.40 or newer) | stays pinned until you re-run `agent profile auth` |
| `auto`              | `--gh-user auto`, or that prompt's last option          | `gh auth token --hostname github.com`                                   | follows the new active account                     |

- **Without `--gh-user`,** a single saved login or a headless run pins the active account. A terminal asks when there are several logins, or when the only one comes from a token env var.
- **Nothing else records `auto`,** and neither call follows a `GH_HOST` override.
- **A pin fails only when gh cannot serve it by name:** logged out, a `hosts.yml` written before gh 2.40 with no `users:` map, or gh older than 2.40.
- **A pin never falls back** to another account's token, and an env token (`$GH_TOKEN`, `$GITHUB_TOKEN`) is never adopted for one.

The refusal is three things to scan: what failed, gh's own answer, and the ways out.

```text
gh cannot serve account 'octocat' by name.
  `gh auth token --user octocat --hostname github.com` exited 1: no oauth token found for github.com account octocat
Pick one:
  gh auth login              re-login on gh 2.40 or newer, then retry
  agent auth --gh-user auto  follow gh's active account (switches with gh)
```

- **For a single saved login on the old `hosts.yml`,** the ways out are `gh auth login` on gh 2.40 or newer (it rewrites `hosts.yml` so the next `agent profile auth` pins), or `--gh-user auto` to follow gh's active account on purpose.
- **In a terminal** the message is red, with cyan on what you act on: the login, gh's quoted command, and the two commands under "Pick one:".

## PAT passthrough

Classic and fine-grained PATs can't perform the proxy's editor token exchange. So `agent start` transparently enables a passthrough shim for PAT-shaped tokens, using the PAT as the bearer directly.

- **Force it either way:** `agent profile set passthrough on|off` ([key](../reference/configuration.md#profile)).
- **Passthrough decides only the exchange;** the proxy's [client identity](identity.md) is the credential's whatever the decision.

## Static key

`static-key` names which agent's config carries the credential value itself instead of a resolver command: `none` (the default), `claude`, `codex`, or `all`. An agent in scope runs no copilot-env process at request time.

Antigravity is always in scope and never named: agy has no command slot, so its [rendering](../agents/antigravity.md#how-agy-is-wired) carries the value under every setting.

```bash
agent profile set static-key codex   # bake Codex's config only; Claude keeps its helper
agent profile set static-key all     # Claude, Codex, and Claude Desktop (Antigravity always)
```

| `static-key`     | Claude Code `settings.json`                   | Codex `config.toml`, managed provider                  | Claude Desktop entry                                                       |
| ---------------- | --------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| `none` (default) | `apiKeyHelper` command                        | `auth.command`                                         | `inferenceCredentialHelper` + `inferenceCredentialHelperArgs`              |
| `claude`         | `env.ANTHROPIC_AUTH_TOKEN`; no `apiKeyHelper` | `auth.command`                                         | `inferenceCredentialKind = "static"` + `inferenceGatewayApiKey`; no helper |
| `codex`          | `apiKeyHelper` command                        | `http_headers.Authorization = "Bearer ..."`; no `auth` | `inferenceCredentialHelper` + `inferenceCredentialHelperArgs`              |
| `all`            | `env.ANTHROPIC_AUTH_TOKEN`; no `apiKeyHelper` | `http_headers.Authorization = "Bearer ..."`; no `auth` | `inferenceCredentialKind = "static"` + `inferenceGatewayApiKey`; no helper |

- **Claude Desktop** follows Claude's scope (`claude` or `all`).
- **Direct** bakes the GitHub credential (`gh-cli` is resolved once, at write time); **proxy** bakes the daemon's own API key.
- **The value does not follow a credential change.** A named profile's `agent profile <name> auth` rewires every agent itself, so its baked value is fresh at once.
- **The default's `agent auth`** only stores the credential: re-run `agent init` after it, which notes that the agents in scope keep their baked value until that rewire.
- **Proxy mode loses the resolver's side effects** for the agent in scope: the daemon is not auto-started and no idle heartbeat is recorded. Start it with `agent start`, or launch through `cl` / `cx`, which do.
- **`agent profile check`** (`--claude` / `--codex` / `--antigravity`) and `agent health` report the static shape as wired.
- **`agent health`** also warns when the baked value no longer matches the store (or the daemon's key), naming the rewire.
