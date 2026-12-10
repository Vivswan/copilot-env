---
title: Health checks
group: Use
order: 4
---

# Health checks

`agent health` diagnoses the environment by scope (`agent health --help` lists them); one flag needs more than a line.

## `--live`

`--live` runs one read-only prompt through each CLI as its launcher starts it, minus interactivity: the real settings discovery, hooks, and saved model, with nothing pinned. grok alone is pinned to its rendered `[models] default`, the table `gk` runs when no `GROK_DEFAULT_MODEL` or `-m` overrides it. One difference from `cx`: Codex runs in its read-only sandbox.

```bash
claude --print --permission-mode plan --verbose --output-format stream-json "<prompt>"
codex exec --json --skip-git-repo-check --sandbox read-only "<prompt>"
agy --mode plan --output-format json -p "<prompt>"
grok -p "<prompt>" -m <rendered default> --output-format json
```

- **A named profile, Claude and Codex:** Claude gets `--settings ~/.claude/settings-<name>.json` and a shell `ANTHROPIC_BASE_URL` dropped, as `cl --profile` does; Codex gets `--profile <name>`.
- **A named profile, agy and grok:** agy gets the profile's rendering as its environment, the shell's five `AGY_LLM_GATEWAY_*` dropped first, as `ag --profile` does. grok gets the profile's `GROK_HOME` and credential, the shell's `GROK_*` and `XAI_*` steering variables dropped first, as `gk --profile` does; a shell `GROK_DEFAULT_MODEL` is dropped here, and `gk` itself refuses one outside the picker.
- **Exit 0 alone is not a pass:** a `UserPromptSubmit` hook that stops the prompt exits 0 after zero model turns.
- **The pass** is the model's answer in the stream: an `assistant` event from Claude, an `item.completed` `agent_message` from Codex, a `SUCCESS` status from agy, and from grok a `result` with `subtype` `success` and `is_error` false (what 1.0.106 printed) or one JSON object with `stopReason` `end_turn` and a non-empty `text` (the vendor's headless guide documents a single object).
- **Short of a pass:** a nonzero exit reports the CLI's reason; exit 0 without the answer shape reports `exit 0 without a model answer` with the stream.
- **agy with no rendering** fails its row by name instead of answering through its own sign-in; a 404 through a Direct rendering is named as the [`#` quirk](../agents/antigravity.md#the-fragment-in-the-direct-url) breaking.
- **grok with no wiring, an empty picker, or a selection of your own** fails its row by name too, with the sync that repairs it.
- **`CLAUDE_CONFIG_DIR` is never added to the child's env** (a value your shell already exports is inherited like the rest). Claude namespaces its keychain entry by that variable, and adding even the default dir hid a keychain-held key a real session reads.
- **The `agent profile add` Direct probe is the other intent:** an isolated throwaway config (`--bare`), and it is unchanged.
