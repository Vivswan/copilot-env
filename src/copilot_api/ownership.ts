// Which entries copilot-env ITSELF wrote into external config artifacts, so a removal takes back exactly
// what we added and never an entry the user or another program put there. It names THIS machine's files,
// so it is never part of the `agent settings` bundle.
//   webSearchDeny  -> settings.json files whose `permissions.deny` WE gave the `WebSearch` entry (src/claude/config.ts)
//   claudeDesktop  -> Claude Desktop config-library entries WE created or adopted (src/claude/desktop.ts)
//   codexCatalog   -> Codex config.toml files WE wrote the `model_catalog_json` reference into (src/codex/config.ts)
//   antigravityGateway -> agy settings files WE set `modelProvider = "gateway"` in (src/antigravity/config.ts)
// Ordering doctrine for every kind, so a crash or a bad read lands on the safe side of a claim:
//   record AFTER the write                      -> a crash leaves the entry we wrote UNCLAIMED, never a false claim
//   release AFTER the take-back                 -> a crash leaves a claim on an entry already gone; a take-back
//                                                  that selects it finds nothing to strip and releases the claim
//   one exception, the Codex catalog reference  -> claims BEFORE its write (record(), src/codex/catalog_reference.ts),
//                                                  so a crash there claims an unwritten path
//   unreadable store                            -> loadStrict THROWS; "owns nothing" is a verdict, never a default
//   mutations under the store's lock, reads on none -> read-only commands write nothing; the lock covers
//                                                  the ledger write alone, never a take-back's owns() decision
// The ledger is the `ownership` map of the one account-wide store (src/copilot_api/state_store.ts).
import * as v from "valibot";
import { isRecord } from "../utils/json.ts";
import { CopilotApiConfig, ensureDict } from "./config.ts";
import type { CopilotApiPaths } from "./paths.ts";
import { rootStateStore } from "./state_store.ts";

/** The ledger's JSON key per ownership kind (external contracts: never rename). */
const LEDGER_KEYS = {
  webSearchDeny: "webSearchDenyPaths",
  claudeDesktop: "claudeDesktopPaths",
  codexCatalog: "codexCatalogConfigPaths",
  antigravityGateway: "antigravityGatewayPaths",
} as const;

type OwnedArtifactKind = keyof typeof LEDGER_KEYS;

/** The ledger's keys as stored: what `agent config` refuses to set by name (src/commands/config.ts). */
export const LEDGER_KEY_NAMES: readonly string[] = Object.values(LEDGER_KEYS);

/** Junk entries are dropped INDIVIDUALLY, never the whole list, and survivors come back TRIMMED so a
 *  hand-padded entry still matches the exact-path checks. The read schema and every in-place update
 *  share it, so the two can never disagree about the entry shape. */
function ownedPathList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim())
        .filter((p) => p !== "")
    : [];
}

// Each list falls back independently, so a hand-mangled file degrades to owning less.
const LEDGER_SCHEMA = v.object({
  webSearchDenyPaths: v.fallback(v.pipe(v.unknown(), v.transform(ownedPathList)), []),
  claudeDesktopPaths: v.fallback(v.pipe(v.unknown(), v.transform(ownedPathList)), []),
  codexCatalogConfigPaths: v.fallback(v.pipe(v.unknown(), v.transform(ownedPathList)), []),
  antigravityGatewayPaths: v.fallback(v.pipe(v.unknown(), v.transform(ownedPathList)), []),
});

/** The store's `ownership` map (external contract: never rename). */
const LEDGER_MAP = "ownership";

export class OwnershipLedger {
  private readonly store: CopilotApiConfig;

  constructor(paths?: CopilotApiPaths) {
    this.store =
      paths === undefined
        ? rootStateStore()
        : new CopilotApiConfig(paths.stateStoreFile, paths.stateStoreLock);
  }

  /** STRICT: this feeds owns(), the predicate every take-back gates on, and an unreadable store must
   *  surface rather than read as owns-nothing (which would strip a deny's replacement while leaving the
   *  deny). An absent map, or one that is not an object, owns nothing. Lock-free: it writes nothing. */
  ownedPaths(kind: OwnedArtifactKind): string[] {
    const map = this.store.loadStrict()[LEDGER_MAP];
    return v.parse(LEDGER_SCHEMA, isRecord(map) ? map : {})[LEDGER_KEYS[kind]];
  }

  /** Under the store's one lock. */
  private update(mutate: (map: Record<string, unknown>) => void): void {
    this.store.update((doc) => {
      const map = ensureDict(doc, LEDGER_MAP);
      mutate(map);
      if (Object.keys(map).length === 0) delete doc[LEDGER_MAP];
    });
  }

  owns(kind: OwnedArtifactKind, artifactPath: string): boolean {
    return this.ownedPaths(kind).includes(artifactPath);
  }

  /** Call AFTER the successful artifact write. The one exception is a claim reserved BEFORE a best-effort
   *  write that must never leave an unrecorded artifact behind (the Codex catalog reference's wiring-time
   *  sync); the next cleanup sweep releases a claim on an unwritten path. */
  record(kind: OwnedArtifactKind, artifactPath: string): void {
    this.update((d) => {
      const key = LEDGER_KEYS[kind];
      const list = ownedPathList(d[key]).filter((p) => p !== artifactPath);
      list.push(artifactPath);
      d[key] = list;
    });
  }

  /** The early return keeps steady-state sweeps write-free; the list is re-read under the lock,
   *  so a record() landing in between is kept. */
  release(kind: OwnedArtifactKind, artifactPath: string): void {
    if (!this.ownedPaths(kind).includes(artifactPath)) return;
    const key = LEDGER_KEYS[kind];
    this.update((d) => {
      const list = ownedPathList(d[key]).filter((p) => p !== artifactPath);
      if (list.length === 0) delete d[key];
      else d[key] = list;
    });
  }
}
