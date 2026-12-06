---
title: Health checks
group: Use
order: 4
---

# Health checks

`agent health` diagnoses the environment by scope ([commands](commands.md#every-profile-the-store-and-copilot-env-itself)); one flag needs more than a line.

## `--live`

`--live` runs one read-only prompt through each CLI as its launcher starts it, minus interactivity: the real settings discovery, hooks, and saved model, with nothing pinned. One difference from `cx`: Codex runs in its read-only sandbox.

```bash
claude --print --permission-mode plan --verbose --output-format stream-json "<prompt>"
codex exec --json --skip-git-repo-check --sandbox read-only "<prompt>"
agy --mode plan --output-format json -p "<prompt>"
```

- **A named profile** adds `--settings ~/.claude/settings-<name>.json` to Claude and drops a shell `ANTHROPIC_BASE_URL`, as `cl --profile` does; Codex gets `--profile <name>`; agy gets the profile's rendering as its environment, the shell's five `AGY_LLM_GATEWAY_*` dropped first, as `ag --profile` does.
- **Exit 0 alone is not a pass:** a `UserPromptSubmit` hook that stops the prompt exits 0 after zero model turns.
- **The pass** is the model's answer in the stream: an `assistant` event from Claude, an `item.completed` `agent_message` from Codex, a `SUCCESS` status from agy. Otherwise the row reports `exit 0 without a model answer` with the stream.
- **agy with no rendering** fails its row by name instead of answering through its own sign-in; a 404 through a Direct rendering is named as the [`#` quirk](../agents/antigravity.md#the-fragment-in-the-direct-url) breaking.
- **`CLAUDE_CONFIG_DIR` is never added to the child's env** (a value your shell already exports is inherited like the rest). Claude namespaces its keychain entry by that variable, and adding even the default dir hid a keychain-held key a real session reads.
- **The `agent profile add` Direct probe is the other intent:** an isolated throwaway config (`--bare`), and it is unchanged.
