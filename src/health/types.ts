// Shared types for `agent health`, plus the two helpers every check family spells its identity
// and named-profile fix with. The per-agent scopes, groups, and rows derive from the harness
// registry, so a new agent names nothing here. Nothing else is imported, so the pure
// aggregation/evaluation layers import only from here.
import { HARNESS_IDS, type HarnessId } from "../harness/harness.ts";
import { harnesses, launcherNames } from "../harness/registry.ts";
import type { ProfileName } from "../store/profile.ts";

export type CheckStatus = "ok" | "warn" | "fail";

/** The surfaces `agent health` targets; declaration order is the help order, the agents last. */
export const HEALTH_SCOPES = ["full", "runtime", "proxy", "setup", "auth", ...HARNESS_IDS] as const;

export type HealthScope = (typeof HEALTH_SCOPES)[number];

// SINGLE SOURCE for scope membership, shared by the fact-gatherer (probe.ts gates which facts to
// collect) and the check descriptors below (which stamp CheckResult.scopes), so the two cannot
// drift. Every set includes "full".

/** The daemon rows; `runtime` is the fast probe, whose row set and exit code are a contract. */
export const RUNTIME_SCOPES: readonly HealthScope[] = ["full", "proxy", "runtime"];

/** The version, dependency, and proxy-package rows; the identity probe fires only in these. */
export const BOOTSTRAP_SCOPES: readonly HealthScope[] = ["full", "proxy"];

/** The account-wide setup rows: shell, launchers, the CLI census, the host farm, autoupdate. */
export const SETUP_SCOPES: readonly HealthScope[] = ["full", "setup"];

/** The GitHub credential backs every agent's Direct: a section of its own, not a per-agent one. */
export const AUTH_SCOPES: readonly HealthScope[] = ["full", "auth", "setup"];

/** An agent's wiring row renders under `setup` too, so that scope shows every agent at once. */
export function agentScopes(id: HarnessId): readonly HealthScope[] {
  return ["full", "setup", id];
}

/** `--live` end-to-end prompts run only in the agent-focused scopes (never setup). */
export function agentLiveScopes(id: HarnessId): readonly HealthScope[] {
  return ["full", id];
}

/** Section a check renders under (fixed render order lives in report.ts); one per agent. */
export type CheckGroup = "bootstrap" | "proxy" | "runtime" | "setup" | "auth" | HarnessId;

/** One row of CHECK_DESCRIPTORS. The ids and labels are external contracts, so never rename them:
 *  `--json` consumers key on the ids, and the labels are the report's row headers.
 *
 *   setup.auth          -> checkAuth: one credential line per target (the default, a named profile)
 *   setup.<id>, <id>.live -> every agent's wiring and live rows, derived from the registry
 *   setup.cli.<command> -> the one id minted outside this table; the CLI list is runtime data */
interface CheckDescriptor {
  readonly label: string;
  readonly group: CheckGroup;
  readonly scopes: readonly HealthScope[];
}

// The derived agent rows are agentDescriptor's; an agent's extra row (Codex's host farm, the Claude
// Desktop library) sits here under the agent's group. CheckDescriptor says why nothing is renamed.

/** Every registered check by id but the derived agent rows. */
const CHECK_DESCRIPTORS = {
  "bootstrap.version": {
    label: "copilot-env version",
    group: "bootstrap",
    scopes: BOOTSTRAP_SCOPES,
  },
  "bootstrap.runtime": { label: "Runtime", group: "bootstrap", scopes: BOOTSTRAP_SCOPES },
  "bootstrap.nodeModules": {
    label: "Dependencies (node_modules)",
    group: "bootstrap",
    scopes: BOOTSTRAP_SCOPES,
  },
  "proxy.package": { label: "Proxy package", group: "proxy", scopes: BOOTSTRAP_SCOPES },
  "proxy.resolved": {
    label: "Proxy resolved + installed",
    group: "proxy",
    scopes: BOOTSTRAP_SCOPES,
  },
  "runtime.port": { label: "Proxy port reachable", group: "runtime", scopes: RUNTIME_SCOPES },
  "runtime.pid": { label: "Tracked proxy process", group: "runtime", scopes: RUNTIME_SCOPES },
  // Informational rows: full-scope only (paths), or full+proxy; never the fast `runtime` probe
  // scope, whose row set and exit code are a contract.
  "runtime.paths": { label: "Paths", group: "runtime", scopes: ["full"] },
  "runtime.watchdog": { label: "Idle watchdog", group: "runtime", scopes: ["full", "proxy"] },
  "runtime.identity": { label: "Proxy identity", group: "runtime", scopes: ["full", "proxy"] },
  "runtime.orphan": { label: "Proxy port ownership", group: "runtime", scopes: ["full", "proxy"] },
  "profile.consistency": {
    label: "Profile consistency",
    group: "runtime",
    scopes: RUNTIME_SCOPES,
  },
  "setup.shell": { label: "Shell integration", group: "setup", scopes: SETUP_SCOPES },
  "setup.auth": { label: "Authentication", group: "auth", scopes: AUTH_SCOPES },
  "setup.codex-host": { label: "Per-host CODEX_HOME", group: "codex", scopes: SETUP_SCOPES },
  "setup.claude-desktop": {
    label: "Claude Desktop wiring",
    group: "claude",
    scopes: agentScopes("claude"),
  },
  "setup.grok-alias": { label: "Grok agent alias", group: "grok", scopes: agentScopes("grok") },
  "setup.opencode-overlay": {
    label: "OpenCode overlay (opencode.jsonc)",
    group: "opencode",
    scopes: agentScopes("opencode"),
  },
  "setup.autoupdate": { label: "Autoupdate", group: "setup", scopes: SETUP_SCOPES },
} as const satisfies Record<string, CheckDescriptor>;

/** The launcher row's label names every launcher letter, the Copilot CLI's `co` among them. */
const LAUNCHERS_CHECK_ID = "setup.launchers";

/** Each agent's two rows: `setup.<id>` (its wiring) and `<id>.live` (its `--live` prompt). The
 *  live row keeps the full agent scope set; its FACTS are gathered only under --live in
 *  agentLiveScopes, which is what gates it. */
type AgentCheckId = `setup.${HarnessId}` | `${HarnessId}.live`;

type RegisteredCheckId = keyof typeof CHECK_DESCRIPTORS | typeof LAUNCHERS_CHECK_ID | AgentCheckId;

/** The descriptor's label, every letter; the check renders the gathered managed ones (checkLaunchers). */
function launchersLabel(): string {
  return `Launchers (${launcherNames("/")})`;
}

/** The descriptor of an agent row, from the registry: the label is the harness's own. */
function agentDescriptor(id: AgentCheckId): CheckDescriptor {
  for (const harness of harnesses()) {
    if (id === `setup.${harness.id}`) {
      return {
        label: `${harness.label} wiring`,
        group: harness.id,
        scopes: agentScopes(harness.id),
      };
    }
    if (id === `${harness.id}.live`) {
      return {
        label: `${harness.label} live prompt`,
        group: harness.id,
        scopes: agentScopes(harness.id),
      };
    }
  }
  throw new Error(`no harness owns the health check ${id}`);
}

function isAgentCheckId(id: RegisteredCheckId): id is AgentCheckId {
  return HARNESS_IDS.some((h) => id === `setup.${h}` || id === `${h}.live`);
}

function descriptorOf(id: RegisteredCheckId): CheckDescriptor {
  if (id === LAUNCHERS_CHECK_ID) {
    return { label: launchersLabel(), group: "setup", scopes: SETUP_SCOPES };
  }
  if (isAgentCheckId(id)) return agentDescriptor(id);
  return CHECK_DESCRIPTORS[id];
}

/** The strings are external contracts (`--json` consumers key on them). */
export type CheckId = RegisteredCheckId | `setup.cli.${string}`;

/** `fix?: never` keeps the property readable as undefined without narrowing, so neither the
 *  renderer nor the --json builder needs a fix-presence guard. */
export type CheckOutcome =
  | { status: "ok"; detail: string; fix?: never }
  | { status: "warn" | "fail"; detail: string; fix: string };

/** `scopes` always includes "full"; `profile` names the runtime target (null = the default
 *  target; environment-wide checks are always null); `value` carries structured data for `--json`. */
export type CheckResult = {
  id: CheckId;
  label: string;
  group: CheckGroup;
  profile: ProfileName | null;
  scopes: readonly HealthScope[];
  value?: Record<string, unknown>;
} & CheckOutcome;

export interface HealthJson {
  /** The scope the run was asked for (`--scope`), as HEALTH_SCOPES spells it. */
  scope: HealthScope;

  /** The profile the run was narrowed to (null = the default/whole environment). */
  profile: string | null;

  /** No check failed; a warn keeps it true. */
  ok: boolean;

  /** The worst status across the checks. */
  status: CheckStatus;

  /** The process exit code the run ends with: 1 on any `fail`. */
  exitCode: 0 | 1;

  /** The scope-filtered checks, each minus its `scopes`: a filter input, not report data. */
  checks: {
    id: string;
    label: string;
    group: CheckGroup;
    profile: ProfileName | null;
    status: CheckStatus;
    detail: string;
    fix?: string;
    value?: Record<string, unknown>;
  }[];
}

export function meta(id: RegisteredCheckId): {
  id: RegisteredCheckId;
  label: string;
  group: CheckGroup;
  scopes: readonly HealthScope[];
} {
  const d = descriptorOf(id);
  return { id, label: d.label, group: d.group, scopes: d.scopes };
}

/** The re-wire fix for a NAMED profile (mode is sticky from the store on a re-add). */
export function profileAddFix(name: ProfileName): string {
  return `agent profile ${name} add`;
}
