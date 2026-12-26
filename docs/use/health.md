---
title: Health checks
group: Use
order: 4
---

# Health checks

`agent health` diagnoses the environment by scope (`agent health --help` lists them); one flag needs more than a line.

## `--live`

`--live` runs one read-only prompt through each CLI as its launcher starts it, minus interactivity: the real settings discovery, hooks, and saved model. Two are pinned: grok to its rendered `[models] default`, the table `gk` runs when no `GROK_DEFAULT_MODEL` or `-m` overrides it, and OpenCode to a `copilot-env/<id>` with `-m`, the project config disabled. One difference from `cx`: Codex runs in its read-only sandbox.

```bash
claude --print --permission-mode plan --verbose --output-format stream-json "<prompt>"
codex exec --json --skip-git-repo-check --sandbox read-only "<prompt>"
agy --mode plan --output-format json -p "<prompt>"
grok -p "<prompt>" -m <rendered default> --output-format json
opencode --standalone run --format json -m copilot-env/<selected model> "<prompt>"
```

- **A named profile, Claude and Codex:** Claude gets `--settings ~/.claude/settings-<name>.json` and a shell `ANTHROPIC_BASE_URL` dropped, as `cl --profile` does; Codex gets `--profile <name>`.
- **A named profile, agy:** agy gets the profile's rendering as its environment, the shell's `AGY_LLM_GATEWAY_*` dropped first (the five rendered ones, and the gateway proxy and CA the relay takes over), as `ag --profile` does.
- **A named profile, grok:** grok gets the profile's `GROK_HOME` and credential, the shell's `GROK_*` and `XAI_*` steering variables dropped first, as `gk --profile` does; a shell `GROK_DEFAULT_MODEL` is dropped here, and `gk` itself refuses one outside the picker.
- **agy on a Direct rendering** runs its prompt through the relay `ag` hosts ([the relay on Direct](../agents/antigravity.md#the-relay-on-direct)), so a pass is the `ag` route's pass.
- **A named profile, OpenCode:** OpenCode gets the profile's home as `OPENCODE_CONFIG_DIR` and its database as `OPENCODE_DB`, the shell's `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CLI_CONFIG_CONTENT`, `OPENCODE_CONFIG_DIR`, and `OPENCODE_DB` dropped first, as `oc --profile` does.
- **OpenCode's pin** is the `model` its `opencode.json` selects, a `copilot-env/<id>` (a `#variant` suffix dropped); an object or a reference selection (`{env:VAR}`) pins the entry's first model; a plain reference to another provider is refused.
- **Exit 0 alone is not a pass:** a `UserPromptSubmit` hook that stops the prompt exits 0 after zero model turns.
- **The pass** is the model's answer in the stream: an `assistant` event from Claude, an `item.completed` `agent_message` from Codex, a `SUCCESS` status from agy, and from grok a `result` with `subtype` `success` and `is_error` false (what 1.0.106 printed) or one JSON object with `stopReason` `end_turn` and a non-empty `text` (the vendor's headless guide documents a single object).
- **The pass from OpenCode** (its rows alone: `agent health --scope opencode --live`) is a `text` event with non-empty text in the `run --format json` stream and no `error` event beside it (a refused credential or an unknown model prints one and exits 1).
- **Short of a pass:** a nonzero exit reports the CLI's reason; exit 0 without the answer shape reports `exit 0 without a model answer` with the stream.
- **agy with no rendering** fails its row by name instead of answering through its own sign-in.
- **grok or OpenCode with no wiring, an empty picker, or a selection outside the picker** fails its row by name too, with the repair: for an OpenCode `model` outside the entry, select a listed `copilot-env/<id>` or remove the key, then sync; otherwise the sync alone.
- **`CLAUDE_CONFIG_DIR` is never added to the child's env** (a value your shell already exports is inherited like the rest). Claude namespaces its keychain entry by that variable, and adding even the default dir hid a keychain-held key a real session reads.
- **The `agent profile add` Direct probe is the other intent:** an isolated throwaway config (`--bare`), and it is unchanged.
