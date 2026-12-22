// The WebSearch deny and the MCP registration behind it: on Direct, Copilot's host 400s the builtin
// tool, so the deny stands only while the copilot-env MCP server is registered to replace it.
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { scannable } from "../../lib/terminal/message.ts";
import { isRecord } from "../../lib/text/json.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import type { ProfileMode } from "../../store/env_state.ts";
import { type OwnedArtifact, OwnershipLedger } from "../../store/ownership.ts";
import type { McpRemovalOutcome } from "../wiring/mcp_entry.ts";
import { prepareMcpJsonRemoval, registerMcpJsonServer } from "../wiring/mcp_json_file.ts";
import { CLAUDE_MCP_FILE, claudeJsonPath } from "./mcp_registration.ts";

// Warnings go to stderr.
const logger = createStderrLogger();

/** The builtin tool denied on Direct (Copilot's host 400s it; the MCP tool replaces it). */
export const WEBSEARCH_DENY_RULE = "WebSearch";

/** The settings.json files whose `permissions.deny` WE gave the WebSearch entry (the ledger's JSON key: never rename). */
export const WEB_SEARCH_DENY_CLAIM: OwnedArtifact = { key: "webSearchDenyPaths" };

/** A step of the pair, run for its effect alone. */
type WebSearchPairStep = () => void;

/** `after` answers what the registration's take-back found, null where the pair took nothing back. */
type WebSearchAfterStep = () => McpRemovalOutcome | null;

/**
 * The web-search pair around the settings save: `before` runs once the home exists and before the
 * save (the registration, whose answer the deny depends on), `after` a file write the save must
 * precede (the registration removal on take-back), `commit` the ledger record or release (store
 * bookkeeping). `after` and `commit` run only after a successful save, so a failed write leaves
 * ledger and files consistent and a retry can still recover.
 */
export interface WebSearchPair {
  before: WebSearchPairStep;
  commit: WebSearchPairStep;
  after: WebSearchAfterStep;
}

/** A half with nothing to do. */
const NO_STEP: WebSearchPairStep = () => {};

/** An `after` that took nothing back. */
const NO_AFTER: WebSearchAfterStep = () => null;

/** The pair of a write with no web-search work. */
export const NO_PAIR: WebSearchPair = { before: NO_STEP, commit: NO_STEP, after: NO_AFTER };

/**
 * Ownership is the exact settings PATH the entry was added to: a deny the user already had, or one
 * in a different CLAUDE_CONFIG_DIR, is never claimed, so removal can only take back ours. A
 * malformed `permissions`/`deny` is warned about and left alone.
 */
function applyManagedWebSearchDeny(
  doc: Record<string, unknown>,
  settingsPath: string,
): WebSearchPair {
  if (doc.permissions !== undefined && !isRecord(doc.permissions)) {
    logger.warn("settings.json permissions is not an object; leaving it alone (no WebSearch deny)");
    return NO_PAIR;
  }
  const permissions = isRecord(doc.permissions) ? doc.permissions : {};
  if (permissions.deny !== undefined && !Array.isArray(permissions.deny)) {
    logger.warn("settings.json permissions.deny is not an array; leaving permissions alone");
    return NO_PAIR;
  }
  const deny: unknown[] = Array.isArray(permissions.deny) ? permissions.deny : [];
  // Present already: the user's own (never claimed) or ours from an earlier write (already
  // recorded).
  if (deny.includes(WEBSEARCH_DENY_RULE)) return NO_PAIR;
  doc.permissions = permissions;
  permissions.deny = [...deny, WEBSEARCH_DENY_RULE];
  return {
    before: NO_STEP,
    // Post-save on purpose: a record without a saved deny would make a deny the USER adds later
    // ours to delete. The inverse (saved, record failed) merely orphans our one line: the
    // acceptable direction.
    commit: () => new OwnershipLedger().record(WEB_SEARCH_DENY_CLAIM, settingsPath),
    after: NO_AFTER,
  };
}

/** Whether the document denies the builtin (ours or the user's). */
export function hasWebSearchDeny(doc: Record<string, unknown>): boolean {
  const permissions = isRecord(doc.permissions) ? doc.permissions : null;
  return (
    permissions !== null &&
    Array.isArray(permissions.deny) &&
    permissions.deny.includes(WEBSEARCH_DENY_RULE)
  );
}

export function stripManagedWebSearchDeny(
  doc: Record<string, unknown>,
  settingsPath: string,
): WebSearchPair {
  const ledger = new OwnershipLedger();
  if (!ledger.owns(WEB_SEARCH_DENY_CLAIM, settingsPath)) return NO_PAIR;
  const permissions = isRecord(doc.permissions) ? doc.permissions : null;
  if (permissions !== null && Array.isArray(permissions.deny)) {
    const filtered = permissions.deny.filter((rule) => rule !== WEBSEARCH_DENY_RULE);
    const denyAlone = Object.keys(permissions).every((k) => k === "deny");
    if (filtered.length > 0) permissions.deny = filtered;
    else delete permissions.deny;
    if (filtered.length === 0 && denyAlone) delete doc.permissions;
  }
  return {
    before: NO_STEP,
    commit: () => ledger.release(WEB_SEARCH_DENY_CLAIM, settingsPath),
    after: NO_AFTER,
  };
}

/**
 * The deny stands only while the registration is confirmed, so a machine is never left with the
 * builtin denied and no replacement; the proxy serves web search itself and takes both back.
 *
 *   default profile only       -> `~/.claude.json` is global and deny rules UNION across layers, so
 *                                 a named proxy profile could never un-deny a direct default's rule
 *   proxy removal in `after`   -> a failed settings save keeps deny and server together
 */
export function prepareWebSearchPair(
  doc: Record<string, unknown>,
  mode: ProfileMode,
  settingsPath: string,
): WebSearchPair {
  if (mode === "direct" && new CopilotEnvConfig().wireMcpEnabled("claude.wire-mcp")) {
    let landed: WebSearchPair = NO_PAIR;
    return {
      before() {
        if (registerMcpJsonServer(CLAUDE_MCP_FILE)) {
          landed = applyManagedWebSearchDeny(doc, settingsPath);
          return;
        }
        logger.warn(
          scannable({
            headline: "copilot-env MCP registration failed.",
            evidence: [
              "managed WebSearch deny removed",
              "builtin WebSearch still reachable",
              "a 400 on Copilot Direct",
            ],
            lead: "Fix:",
            actions: [["agent init --direct", `rewire once ${claudeJsonPath()} is fixed`]],
          }),
        );
        landed = stripManagedWebSearchDeny(doc, settingsPath);
      },
      after: () => landed.after(),
      commit: () => landed.commit(),
    };
  }
  const strip = stripManagedWebSearchDeny(doc, settingsPath);
  const remove = prepareMcpJsonRemoval(CLAUDE_MCP_FILE);
  return { before: NO_STEP, commit: strip.commit, after: remove };
}
