---
title: Antigravity
group: Agents
order: 3
---

# Antigravity

Antigravity's CLI (`agy`) reaches Copilot through the proxy alone, in its gateway mode on the OpenAI wire. The key is the [`antigravity.*` group](../reference/configuration.md#antigravity); the file is on the [files page](../reference/files.md#antigravity).

```text
agy -> AGY_LLM_GATEWAY_URL, the profile's proxy daemon -> Copilot
       Direct is not a mode agy can take: the Copilot host serves /chat/completions
       without the /v1 prefix agy always prepends
```

A wiring pass writes one key, `modelProvider = "gateway"`, into `~/.gemini/antigravity-cli/settings.json`, and the rest travels in the environment:

```text
$ agent profile env
export AGY_LLM_GATEWAY_URL='http://127.0.0.1:4141'
export AGY_LLM_GATEWAY_API_KEY='<the daemon's own key>'
export AGY_LLM_GATEWAY_WIRE_PROTOCOL='openai'
export AGY_LLM_GATEWAY_MODELS='claude-haiku-5-5,claude-sonnet-5-5,gpt-5.2'
export AGY_LLM_GATEWAY_TIER_FLASH='gpt-5-mini'
export AGY_LLM_GATEWAY_TIER_FLASH_LITE='gpt-5-mini'
```

- **The default profile** gets these exports in every shell; a named profile gets them from `ag --profile <name>`, since agy has one settings file for every profile.
- **A Direct profile still runs a daemon for agy:** `ag` starts it on demand, as `cl` does on a proxy setup.
- **The models** are the catalog's chat-completions ids under the profile's stored client identity, fetched at the wiring and kept in copilot-env's home (agy never asks the endpoint). Some ids answer `/responses` alone and are left out.
- **Gemini ids** appear only under an id-bearing identity: pin one with `agent profile set identity copilot-developer-cli`, then `agent profile sync --antigravity`.
- **`antigravity.models`** replaces that list with a comma-separated one of your own, as given.
- **The two tier variables** carry `proxy.small-model`. They are agy's gateway knobs for its cheaper internal calls, and none reached the proxy in a print-mode session (an assumption kept for interactive use).
