---
title: Cost reporting
group: Use
order: 5
---

# Cost reporting

`agent cost` prices the proxy's usage DBs plus the Codex, Claude, Antigravity, and Grok session logs and OpenCode's session database, at two public price sources and nothing else: no price is built in.

```text
~/.codex/sessions/                                                   Codex rollouts
~/.claude/projects/                                                  Claude transcripts
~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl   agy's steps (the IDE's brain under ~/.gemini/antigravity/ too)
~/.grok/sessions/<cwd>/<session>/updates.jsonl                       grok's turns (a named profile's under <copilot-env home>/grok/<name>/sessions/ too)
~/.local/share/opencode/opencode.db                                  opencode's sessions (a named profile's under <copilot-env home>/opencode/<name>/opencode.db too)
```

```text
OpenRouter's model list        cost.pricing-url          the base rate for every model
GitHub's Copilot rate card     cost.github-pricing-url   wins for every model it names
```

- **The rate card** is the data file behind the docs' models-and-pricing page. A Codex, Antigravity, or OpenCode request on a model whose card has a long-context tier (the OpenAI and xAI rows) with a prompt over 272K tokens is priced at that tier; a Grok turn is when its mean whole prompt per call is over it.
- **An Antigravity step** is one `PLANNER_RESPONSE` line of the conversation's `transcript.jsonl`, counted once by conversation and step index; the `transcript_full.jsonl` and `chunks/` copies beside it are never read.
- **A Grok turn** is one `turn_completed` line of the session's `updates.jsonl`, counted once per prompt and model under the ids Copilot answered with; a dated snapshot prices at its own rate when a source lists it, else at its base's.
- **A Grok turn's input** is the whole prompt with the cache reads and writes folded in, so its input column is the remainder: an approximation.
- **A Grok subagent's session** is counted through the prompt that spawned it and adds nothing of its own.
- **Grok through the proxy** is counted from its session log when that log is read: the merged table then drops the proxy's rows for grok's requests (the daemon records the client), since a turn's record sums its calls and matches no single row; without a grok root the proxy rows stand.
- **Grok's own summary and title requests** sit in no turn record, so once grok's log is read the merged table counts them on neither route; the `--sources` proxy table still lists them.
- **An OpenCode request** is one response, or one compaction, OpenCode made through copilot-env; a response through another provider never counts.
- **An OpenCode request's counts** are OpenCode's own: the input column excludes the cache reads and writes, and the output column folds the reasoning count in.
- **An OpenCode subagent's session** counts on its own; a fork's copied history counts once; a compaction sums its retries, so its whole prompt cuts the long-context tier.
- **OpenCode through the proxy** counts once in the merged table when its response and the proxy row match, as a Claude or Antigravity request does; a compaction OpenCode applies long after the proxy answered counts on both.
- **A live OpenCode session** counts as its usage lands: the next `agent cost` has its latest responses, and its database is left alone, nothing of copilot-env's beside it.
- **The footer** names the models whose price the card changed, the day it was read, and what priced the run.
- **Each source is read on its own;** a card that does not parse whole counts as a failed fetch. The keys are the [`cost.*` group](../reference/configuration.md#cost).
- **A fetched copy** is served for 24 hours, then fetched again; when that fetch fails, the copy prices the run whatever its age.

| Today's fetch of a source | Prices from that source |
| ------------------------- | ----------------------- |
| ok, or a copy under 24h   | that read               |
| fails, a copy cached      | the cached copy         |
| fails, nothing cached     | none                    |

- **Fails, a copy cached:** one stderr line and the footer name the copy's day.
- **Fails, nothing cached:** with both sources out the report is tokens only under one line.

## The usage index

Re-parsing every log on each run is slow, so the readers keep a usage index.

- **What it stores:** per-file facts only. The path, size, mtime, how far it was parsed, and its contribution (token counts, timestamps, model names, hashed dedup keys).
- **What it never stores:** message text or any other session content.
- **Pre-index, not a cache:** every run folds the report fresh from the files that exist right now, so a deleted session drops out of the next report.
- **Where:** `<copilot-api home>/usage-index/index.sqlite`, by default `~/.local/share/copilot-env/usage-index/index.sqlite`.
- **Also there:** the fetched copies of the OpenRouter price list (`pricing-*.json`) and GitHub's rate card (`rate-card-*.json`). `agent uninstall` removes all of it.
- **Verify it:** `agent cost --no-index` parses every file from scratch and leaves the index alone.
- **Rebuild it:** `agent cost --reindex` drops every row and parses every file from scratch, so it takes no `--days` or `--month`; the next run reuses the fresh rows.

## The window and the day columns

- **`--days N`:** a whole number is local calendar days (`1` = today, `7` = today and the six days before); a decimal is an exact span of 24-hour days (`0.5` = the last 12 hours).
- **Active days** are the local calendar days with at least one request in the table's sources.
- **Avg/day** divides each total by their count; **Median/day** takes each column's median across them, so the columns need not sum.

## Credits

`agent credits` reports this month's Copilot AI credits: spent, projected, and paced against the plan and the optional [`cost.credits-target`](../reference/configuration.md#cost). Credits are 100 to the dollar. It is one live read of GitHub's meter; nothing local.
