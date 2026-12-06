---
title: Uninstall
group: Install
order: 4
---

# Uninstall

`agent uninstall` removes everything copilot-env manages: daemons, profiles, agent wiring, shell integration, credentials, data, and the install itself. It leaves the agent CLIs (`claude` / `copilot` / `codex` / `agy`) alone.

- **Flags:** `--yes` headless, `--dry-run`, `--force` ([commands](../use/commands.md)).
- **What it removes, file by file:** the "Removed by" column of every table on the [files page](../reference/files.md).
