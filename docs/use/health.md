---
title: Health checks
group: Use
order: 4
---

# Health checks

`agent health` diagnoses the environment by scope ([commands](commands.md#every-profile-the-store-and-copilot-env-itself)); one flag needs more than a line.

## `--live`

`--live` runs one read-only prompt through each CLI as its launcher starts it, minus interactivity: the real settings discovery, hooks, and saved model, with nothing pinned. One difference from `cx`: Codex runs in its read-only sandbox.

| CLI    | What `--live` runs                                                                       |
| ------ | ---------------------------------------------------------------------------------------- |
| Claude | `claude --print --permission-mode plan --verbose --output-format stream-json "<prompt>"` |
| Codex  | `codex exec --json --skip-git-repo-check --sandbox read-only "<prompt>"`                 |

- **A named profile** adds `--settings ~/.claude/settings-<name>.json` to Claude and drops a shell `ANTHROPIC_BASE_URL`, as `cl --profile` does; Codex gets `--profile <name>`.
- **Exit 0 alone is not a pass:** a `UserPromptSubmit` hook that stops the prompt exits 0 after zero model turns. The check passes only when the stream carries the model's answer (an `assistant` event from Claude, an `item.completed` `agent_message` from Codex); otherwise it reports `exit 0 without a model answer` with the stream.
- **`CLAUDE_CONFIG_DIR` is never added to the child's env** (a value your shell already exports is inherited like the rest): Claude namespaces its keychain entry by that variable, and adding even the default dir hid a keychain-held key a real session reads.
- **The `agent profile add` Direct probe is the other intent:** an isolated throwaway config (`--bare`), and it is unchanged.
