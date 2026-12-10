// The evaluator vocabulary every agent's wiring check shares: the Direct-auth verdict (both
// Direct-capable agents mint the bearer via `gh auth token`), the baked-credential clause, the
// mode-mismatch line, the identity row of an own-User-Agent harness (agy, grok), and the `--live`
// row. The per-agent evaluators live beside their gatherers in <id>.ts; registry.ts registers
// them. No I/O, like checks.ts.
import type { HarnessId } from "../../harness/harness.ts";
import { harnessFor } from "../../harness/registry.ts";
import {
  credentialRefusalRemedy,
  type DirectIdentityRefusal,
} from "../../harness/wiring/direct.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { CODEX_IDENTITY_NAME } from "../../store/config_registry.ts";
import type { AuthProvider, ProfileMode } from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentAuthCommand,
  agentProfileVerbCommand,
  type Profile,
} from "../../store/profile.ts";
import type {
  BakedCredentialFreshness,
  BakedIdentity,
  DirectAuthFacts,
  LiveProbeFacts,
  OwnIdentity,
} from "../facts.ts";
import { type CheckOutcome, type CheckResult, meta, profileAddFix } from "../types.ts";

/** The one could-not-check line for every gh-cli verdict (the default, a named profile, both
 *  agents' Direct checks). `detail` is the look's own account of what happened: the completed
 *  calls' answers and the call that did not complete, so a killed fallback status probe is never
 *  reported as "`gh auth token` did not run" when that call did. Absent detail keeps the generic
 *  line. */
export function ghCouldNotCheck(detail: string | undefined, accountClause: string): string {
  const why = detail ?? "`gh auth token` did not run to completion";
  return `could not check gh authentication (${why}; ${accountClause})`;
}

/** The account note for a gh-cli verdict line, on the failing and unproven lines too (no hidden
 *  information): the pinned login, or the account an auto slot follows right now (bare AUTO when
 *  the list was unreadable). */
export function ghAccountClause(pin: string | null, followed: string | null): string {
  if (pin !== null) return `account '${pin}'`;
  if (followed !== null) return `AUTO - currently account ${followed}`;
  return "AUTO - follows gh's active account";
}

/**
 * Shared by the Codex and Claude Direct checks: both mint the bearer via `gh auth token`.
 * Callers wrap `ghFix` in their own fix selection (a base-URL/provider fix takes precedence). An
 * UNPROVEN probe keeps the warn direction but wears could-not-check words: "not found" / "not
 * authenticated" and their advice would be false claims about a check that never happened.
 */
function describeDirectGhAuth(a: DirectAuthFacts): {
  ok: boolean;
  detail: string;
  ghFix: string;
} {
  // The account is part of the verdict: a pinned slot's verdict is about THAT account (gh's
  // active login is exactly what it did NOT check), and ghActiveLogin is its own probe, so an
  // auto slot names its account even on the unproven line.
  const accountClause = ghAccountClause(a.ghUser ?? null, a.ghActiveLogin ?? null);
  const pinned = (a.ghUser ?? null) !== null;
  const account = pinned ? ` as ${accountClause}` : ` (${accountClause})`;
  switch (a.kind) {
    case "unproven":
      return {
        ok: false,
        detail: `gh auth: ${ghCouldNotCheck(a.ghDetail, accountClause)}`,
        ghFix: "re-run `agent health` (the gh check did not run to completion)",
      };
    case "absent":
      return a.command === null
        ? {
            ok: false,
            detail: "gh auth: GitHub CLI not found",
            ghFix: "install gh and run gh auth login",
          }
        : {
            ok: false,
            detail: `gh auth: ${a.command} is not authenticated${account}`,
            ghFix: "gh auth login",
          };
    case "found":
      return {
        ok: true,
        detail: `gh auth: authenticated via ${a.command}${account}`,
        ghFix: "gh auth login",
      };
    default:
      return assertNever(a);
  }
}

/** The `directAuth` row of the health JSON. Its field presence and key order are the report's
 *  contract, so the row is projected here rather than serialized from the facts union. */
export interface DirectAuthJson {
  command: string | null;
  authenticated: boolean;
  unproven?: true;
  ghUser?: string | null;
  ghCommand?: string;
  ghDetail?: string;
  ghActiveLogin?: string | null;
}

/** The JSON `directAuth` of `harness`'s row: null for a harness whose credential is always the
 *  value in its rendering (the registry's always-static policy: agy, grok), since it runs no
 *  command slot, so there is no gh verdict to report and the static shape's unprobed row would
 *  read `authenticated: false` beside an ok status; the verdict row for every other harness. */
export function directAuthJsonFor(harness: HarnessId, a: DirectAuthFacts): DirectAuthJson | null {
  const { adapter } = harnessFor(harness);
  const noCommandSlot = adapter.directCapable && adapter.credentialPolicy.kind === "always-static";
  return noCommandSlot ? null : directAuthJson(a);
}

export function directAuthJson(a: DirectAuthFacts): DirectAuthJson {
  const ghUser = a.ghUser === undefined ? {} : { ghUser: a.ghUser };
  const ghActiveLogin = a.ghActiveLogin === undefined ? {} : { ghActiveLogin: a.ghActiveLogin };
  switch (a.kind) {
    case "found":
      return {
        command: a.command,
        authenticated: true,
        ...ghUser,
        ghCommand: a.ghCommand,
        ...ghActiveLogin,
      };
    case "absent":
      return {
        command: a.command,
        authenticated: false,
        ...ghUser,
        ...(a.command === null ? {} : { ghDetail: a.ghDetail }),
        ...ghActiveLogin,
      };
    case "unproven":
      return {
        command: a.command,
        authenticated: false,
        unproven: true,
        ...ghUser,
        ghDetail: a.ghDetail,
        ...ghActiveLogin,
      };
    default:
      return assertNever(a);
  }
}

type DirectAuthVerdict =
  | { status: "ok"; authLine: string }
  | { status: "warn"; authLine: string; fix: string };

/** How a static wiring's baked value stands against what a rewire would bake; the stale arm names
 *  the rewire because nothing else refreshes a baked value. */
export function bakedCredentialClause(
  freshness: BakedCredentialFreshness | undefined,
  rewire: string,
): { stale: boolean; clause: string } {
  switch (freshness) {
    case "stale":
      return { stale: true, clause: `; out of step with the store, re-run \`${rewire}\`` };
    case "unchecked":
      return { stale: false, clause: "; freshness not checked" };
    case "fresh":
    case undefined:
      return { stale: false, clause: "" };
    default:
      return assertNever(freshness);
  }
}

/** The identity row of a Direct outcome, and the rewire when the file is a stale rendering (a
 *  pin that did not land); null while unjudged. */
export function bakedIdentityLine(
  identity: BakedIdentity,
  harness: HarnessId,
  profile: Profile,
): { line: string; fix: string | null } | null {
  if (identity.kind === "unjudged") return null;
  const name = (id: string | null): string => id ?? CODEX_IDENTITY_NAME;
  if (identity.baked === identity.expected) {
    return { line: `identity: ${name(identity.baked)}`, fix: null };
  }
  return {
    line: `identity: ${name(identity.baked)}, the slot says ${name(identity.expected)} (stale rendering)`,
    fix: `${agentProfileVerbCommand(profile, "sync")} --${harness}`,
  };
}

/** The identity row of an own-User-Agent harness's Direct outcome (agy, grok): the id the file
 *  sends, and, when a conclusive re-render would resolve another under the harness's User-Agent,
 *  the sync that re-renders it; the id alone, marked, when Copilot could not be asked; null while
 *  unjudged. A file with no id sends none (such a harness cannot form the codex identity), so the
 *  row says so rather than naming that identity. */
export function ownIdentityLine(
  identity: OwnIdentity,
  harness: HarnessId,
  profile: Profile,
): { line: string; fix: string | null } | null {
  if (identity.kind === "unjudged") return null;
  const name = (id: string | null): string => id ?? "no integration id";
  if (identity.kind === "unverified") {
    return {
      line: `identity: ${name(identity.baked)} (not verified: Copilot unreachable)`,
      fix: null,
    };
  }
  if (identity.baked === identity.expected) {
    return { line: `identity: ${name(identity.baked)}`, fix: null };
  }
  return {
    line: `identity: ${name(identity.baked)}, the credential now accepts ${name(identity.expected)} under ${harness}'s User-Agent (stale rendering)`,
    fix: `${agentProfileVerbCommand(profile, "sync")} --${harness}`,
  };
}

/** The proxy landing, the remedy when no identity accepts a harness's User-Agent on this credential. */
function proxyFix(profile: Profile): string {
  return `${agentAddCommand(profile)} --proxy`;
}

/** What a refusal's remedy is spelled with. */
interface RefusalRemedy {
  /** The profile the commands are spelled for. */
  profile: Profile;

  /** The harness's own re-render (`agent [profile <name>] sync --<id>`). */
  sync: string;

  /** Whether the file's baked credential is what a rewire would bake now (bakedCredentialFacts); absent for the command shape. */
  bakedCredential?: BakedCredentialFreshness;
}

/** The fix a refusal names. No id accepted: the proxy landing. The credential refused: the
 *  harness's `sync` alone when the store already holds a newer credential (`stale`: a landing
 *  since re-rendered another harness and left this file with the old token), else the credential
 *  landing then the `sync`. */
function refusalFix(refusal: DirectIdentityRefusal, remedy: RefusalRemedy): string {
  if (refusal.kind === "identity") return proxyFix(remedy.profile);
  if (remedy.bakedCredential === "stale") return remedy.sync;
  return credentialRefusalRemedy(remedy.profile, remedy.sync);
}

/** No identity for this credential under the harness's own User-Agent is a wiring that cannot
 *  serve a prompt: red, with the fix the refusal names (refusalFix). */
export function directRefusalOutcome(
  detail: string,
  refusal: DirectIdentityRefusal,
  remedy: RefusalRemedy,
): CheckOutcome {
  return {
    status: "fail",
    detail: `${detail}\n${refusal.reason}`,
    fix: refusalFix(refusal, remedy),
  };
}

/** The identical decision (static value -> stored token -> gh-cli -> nothing resolves) for
 *  checkCodex and checkClaude. `wiringOk` is each agent's "rest of the wiring is right" signal
 *  (Codex: providerWired; Claude: base URL matches); `directFix` its `agent <cli> --direct` repair. */
export function directAuthVerdict(
  f: {
    directUsesToken: boolean;
    provider?: AuthProvider | null;
    directAuth: DirectAuthFacts;
    credential?: "command" | "static" | "none" | null;
    bakedCredential?: BakedCredentialFreshness;
  },
  wiringOk: boolean,
  directFix: string,
  profile: Profile,
): DirectAuthVerdict {
  const getCommand = `${agentAuthCommand(profile)} --get`;
  const authFix = agentAuthCommand(profile);
  if (f.credential === "static") {
    const baked = bakedCredentialClause(f.bakedCredential, directFix);
    const authLine = `auth: GitHub token baked into the config (static-key${baked.clause})`;
    return wiringOk && !baked.stale
      ? { status: "ok", authLine }
      : { status: "warn", authLine, fix: directFix };
  }
  if (f.directUsesToken) {
    const authLine = `auth: stored GitHub token (${getCommand}, no gh CLI)`;
    return wiringOk ? { status: "ok", authLine } : { status: "warn", authLine, fix: directFix };
  }
  if (f.provider === "gh-cli") {
    const { ok: authOk, detail: authLine, ghFix } = describeDirectGhAuth(f.directAuth);
    return wiringOk && authOk
      ? { status: "ok", authLine }
      : { status: "warn", authLine, fix: wiringOk ? ghFix : directFix };
  }
  // A scoped report (`agent health --scope codex`) has no auth row of its own, so a missing
  // credential names its login here even when the rewire is also due.
  return {
    status: "warn",
    authLine: `auth: no credential resolves via \`${getCommand}\``,
    fix: wiringOk ? authFix : `${authFix}, then ${directFix}`,
  };
}

/** A NAMED profile's wiring is DERIVED from its slot's recorded mode; a managed wiring in the
 *  OTHER mode is an interrupted rewire (`profile <name> add` switched the slot but not this agent)
 *  and must not read green. Null when the modes agree, or there is no recorded mode to compare. */
export function modeMismatch(
  profile: Profile,
  f: { providerMode: string; expectedMode?: ProfileMode | null },
): { line: string; fix: string } | null {
  if (profile === null || f.expectedMode == null) return null;
  if (f.providerMode !== "direct" && f.providerMode !== "proxy") return null;
  if (f.providerMode === f.expectedMode) return null;
  return {
    line: `wired ${f.providerMode}, but the profile's recorded mode is ${f.expectedMode} (out of step with the store slot)`,
    fix: profileAddFix(profile),
  };
}

/** Shared by every agent: only the ids/labels/group/scopes/fix differ. */
export function checkAgentLive(agent: HarnessId, f: LiveProbeFacts, profile: Profile): CheckResult {
  const base = {
    ...meta(`${agent}.live`),
    profile,
    value: { kind: f.kind },
  };
  switch (f.kind) {
    case "skipped":
      return { ...base, status: "ok", detail: `skipped (${agent} CLI not installed)` };
    case "ok":
      return { ...base, status: "ok", detail: `read-only prompt responded via ${f.cli}` };
    case "failed":
      return {
        ...base,
        status: "warn",
        detail: `read-only prompt failed (${f.cli})\n${f.detail}`,
        fix: profile === null ? `agent profile sync --${agent}` : profileAddFix(profile),
      };
    default:
      return assertNever(f);
  }
}
