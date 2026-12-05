// The backend an agent's config selects, shared by the Codex and Claude writers so the type, the
import { assertNever } from "../lib/errors/assert.ts";
import { proxyStatus } from "../proxy/daemon.ts";
import { agentStartCommand, type Profile } from "../store/profile.ts";
// `--check` exit code (a `cl`/`cx` launcher contract), and the two managed-mode detail strings
// cannot drift apart. The `other` and `none` details stay in each writer; those differ per agent.
//   direct -> GitHub Copilot directly           proxy -> the local copilot-api proxy
//   other  -> a foreign config we do not manage  none  -> unconfigured (the proxy is the default)

/** The settings-bundle schema's runtime list; the type derives from it, so the two cannot drift. */
export const AGENT_PROVIDER_MODES = ["direct", "proxy", "other", "none"] as const;

export type AgentProviderMode = (typeof AGENT_PROVIDER_MODES)[number];

/** The two modes copilot-env actively manages (writes). */
export type ManagedAgentMode = Extract<AgentProviderMode, "direct" | "proxy">;

/** What `--check` says a managed mode is, the same words for both agents. */
export const MANAGED_MODE_DETAIL: Record<ManagedAgentMode, string> = {
  direct: "GitHub Copilot Direct",
  proxy: "local copilot-api proxy",
};

/** The ONLY shape the `--direct`/`--proxy` pair takes past the CLI boundary, so "both flags"
 *  is unrepresentable downstream. What "auto" means stays per-command (init/codex/claude probe
 *  live, models prefers a running proxy, profile <name> add is sticky). */
export type RequestedMode = ManagedAgentMode | "auto";

/** The single place the `--direct --proxy` conflict is rejected. `message` lets a command keep
 *  its own wording. */
export function parseModeFlags(
  opts: { direct?: unknown; proxy?: unknown },
  message = "--direct and --proxy are mutually exclusive",
): RequestedMode {
  if (opts.direct && opts.proxy) throw new Error(message);
  if (opts.direct) return "direct";
  if (opts.proxy) return "proxy";
  return "auto";
}

/** A launcher contract the `cl`/`cx` wrappers read:
 *    0 -> direct: launch as-is
 *    1 -> other: a custom config the launcher must NOT take over
 *    2 -> proxy or none: the proxy is the default backend, so the launcher ensures it */
export function providerModeExitCode(mode: AgentProviderMode): 0 | 1 | 2 {
  if (mode === "direct") return 0;
  if (mode === "other") return 1;
  return 2;
}

/** The `check --<agent>` line for a wiring verdict, the same words for every agent. */
export function providerModeDetail(mode: "direct" | "proxy" | "other" | "none"): string {
  switch (mode) {
    case "direct":
    case "proxy":
      return `${mode} (${MANAGED_MODE_DETAIL[mode]})`;
    case "other":
      return "other (a provider copilot-env does not manage)";
    case "none":
      return "none (not wired)";
    default:
      return assertNever(mode);
  }
}

/** Where a catalog listing reads from: Copilot directly, or the profile's running proxy. */
export type ResolvedSource = { source: "direct" } | { source: "proxy"; port: number };

/** On "auto" the proxy wins when it is up, so the listing reflects what the proxy-wired agents see.
 */
export async function resolveSource(
  mode: RequestedMode,
  profile: Profile,
): Promise<ResolvedSource> {
  if (mode === "direct") {
    return { source: "direct" };
  }
  const status = await proxyStatus(profile);
  if (mode === "proxy") {
    if (!status.up) {
      const whose = profile === null ? "" : ` for profile '${profile}'`;
      const start = agentStartCommand(profile);
      throw new Error(`the local proxy${whose} is not running (run \`${start}\`, or use --direct)`);
    }
    return { source: "proxy", port: status.port };
  }
  return status.up ? { source: "proxy", port: status.port } : { source: "direct" };
}
