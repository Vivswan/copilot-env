---
title: Cost reporting
group: Use
order: 5
---

# Cost reporting

`agent cost` prices the proxy's usage DBs plus the Codex and Claude session logs. Two public price sources and nothing else: no price is built in. A fetched copy is served for 24 hours, then fetched again; when that fetch fails, the copy prices the run whatever its age.

- **OpenRouter's model list** ([`cost.pricing-url`](../reference/configuration.md#cost)): the base rate for every model.
- **GitHub's published Copilot rate card** ([`cost.github-pricing-url`](../reference/configuration.md#cost), the data file behind the docs' models-and-pricing page): its rate wins for every model it names, and a Codex request on a model whose card has a long-context tier (the OpenAI and xAI rows) with a prompt over 272K tokens is priced at that tier. The report's footer names the models whose price the card changed and the day it was read.

Each source is read on its own, and the footer says what priced the run. Where both price, the card's rate wins for every model it names. A card that does not parse whole counts as a failed fetch.

| Today's fetch of a source | Prices from that source                                              |
| ------------------------- | -------------------------------------------------------------------- |
| ok, or a copy under 24h   | that read                                                            |
| fails, a copy cached      | the cached copy; one stderr line and the footer name the copy's day  |
| fails, nothing cached     | none; with both sources out the report is tokens only under one line |

## The usage index

Re-parsing every log on each run is slow, so the readers keep a usage index.

- **What it stores:** per-file facts only. The path, size, mtime, how far it was parsed, and its contribution (token counts, timestamps, model names, hashed dedup keys).
- **What it never stores:** message text or any other session content.
- **Pre-index, not a cache:** every run folds the report fresh from the files that exist right now, so a deleted session drops out of the next report.
- **Where:** `<copilot-api home>/usage-index/index.sqlite`, by default `~/.local/share/copilot-env/usage-index/index.sqlite`.
- **Also there:** the fetched copies of the public OpenRouter price list (`pricing-*.json`) and GitHub's rate card (`rate-card-*.json`), each served for 24 hours after its fetch so the runs in between skip the network. `agent uninstall` removes all of it.
- **Verify it:** `agent cost --no-index` parses every file from scratch.

## The window and the day columns

`--days N` takes a whole number as local calendar days (`1` = today, `7` = today and the six days before) and a decimal as an exact span of 24-hour days (`0.5` = the last 12 hours).

Active days are the local calendar days with at least one request in the table's sources; Avg/day divides each total by their count, and Median/day takes each column's median across them, so the columns need not sum.

## Credits

`agent credits` reports this month's Copilot AI credits: spent, projected, and paced against the plan and the optional [`cost.credits-target`](../reference/configuration.md#cost). Credits are 100 to the dollar. It is one live read of GitHub's meter; nothing local.
