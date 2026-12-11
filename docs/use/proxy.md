---
title: The proxy daemon
group: Use
order: 3
---

# The proxy daemon

By default you manage the proxy yourself with `agent start` / `agent stop`.

- **Its keys:** the [`daemon.*` group](../reference/configuration.md#daemon).
- **The settings it projects into its own `config.json`:** the [`proxy.*` group](../reference/configuration.md#proxy).
- **What the daemon writes outside copilot-env's homes:** its device id, one file on Linux and macOS and a registry value on Windows, on the [files page](../reference/files.md#the-proxy-daemon).

## Managed proxy lifecycle (auto-start)

Opt in to the managed lifecycle instead:

```bash
agent config set daemon.auto-start true
```

With `daemon.auto-start` on:

- **Auto-start:** whenever Codex, Claude, or the `cl` / `cx` launchers need a downed proxy, the shared credential resolver starts it. No manual `agent start`.
- **Idle auto-stop:** a watchdog inside the daemon stops the proxy after an idle window. Inference requests and session heartbeats count as activity; health and liveness pings never do.
- **Window:** `agent config set daemon.idle-timeout <seconds>` ([default and the `0` case](../reference/configuration.md#daemon)) or the [`COPILOT_API_IDLE_TIMEOUT`](../reference/configuration.md#environment-overrides) env var.

With `daemon.auto-start` off, the launchers prompt before starting a downed proxy. Headless callers, such as the Codex and Claude config hooks, never start it implicitly.
