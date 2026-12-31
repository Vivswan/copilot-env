// `agent cost`: the flags parsed here, the report src/usage/cost.ts's. The report (and the --json
// payload) owns stdout; every consola line from any module the readers reach is narration.
import { type Command, Option } from "commander";
import { redirectConsolaToStderr } from "../../lib/terminal/logger.ts";
import { runCost, type UsageIndexMode } from "../../usage/cost.ts";
import { type DaysWindow, parseDaysWindow } from "../../usage/day_metrics.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";

/** The window `agent cost` prices, from its two flags; neither is all time. */
export function parseWindowFlags(days: string | undefined, month: boolean): DaysWindow | undefined {
  if (month && days !== undefined) {
    throw new Error("--month and --days name two windows; pass one");
  }
  if (month) return { kind: "month" };
  return days === undefined ? undefined : parseDaysWindow(days);
}

/** The index mode from its two flags; Commander refuses the pair. */
function indexMode(opts: Opts): UsageIndexMode {
  // Commander stores a `--no-<name>` flag as `<name>: false`.
  if (opts.index === false) return "none";
  return opts.reindex === true ? "rebuild" : "reuse";
}

export function registerCostCommand(program: Command): void {
  program
    .command("cost")
    .helpGroup(HELP_GROUPS.look)
    .summary("Estimate token spend from proxy and agent logs")
    .description(
      "Estimate your token spend from the proxy's usage databases and the agents' session " +
        "logs, at OpenRouter rates with GitHub's Copilot rate card over them. " +
        "A request both the proxy and a log recorded counts once.",
    )
    .option("--days <days>", "Only the last N days; 0.5 = the last 12 hours.")
    .option("--month", "Only this month, from 00:00 UTC on the 1st.")
    .option("--json", "Print JSON instead of the report.")
    .option("--per-day", "Also print a day-by-day breakdown.")
    .option("--sources", "One table per source instead of the merged one.")
    .option("--pricing-url <url>", "OpenRouter price list URL for this run.")
    .option("--no-index", "Parse every log; never touch the usage index.")
    .addOption(
      // A windowed walk skips the files outside the window, so a rebuild under one would drop
      // rows it never rewrites: the rebuild takes the whole tree or nothing.
      new Option(
        "--reindex",
        "Drop the usage index's rows and rebuild them from every log; no window.",
      ).conflicts(["index", "days", "month"]),
    )
    .action((opts: Opts) => {
      redirectConsolaToStderr();
      return runCost({
        window: parseWindowFlags(opts.days as string | undefined, Boolean(opts.month)),
        json: Boolean(opts.json),
        perDay: Boolean(opts.perDay),
        pricingUrl: opts.pricingUrl === undefined ? undefined : String(opts.pricingUrl),
        sources: Boolean(opts.sources),
        index: indexMode(opts),
      });
    });
}
