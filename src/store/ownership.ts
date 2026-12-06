// Which entries copilot-env ITSELF wrote into external config artifacts, so a removal takes back exactly
// what we added and never an entry the user or another program put there. It names THIS machine's files,
// so it is never part of the `agent settings` bundle.
// Each kind is an OwnedArtifact its writer declares beside the write (src/harness/<id>/): the
// ledger holds the lists by the artifact's JSON key and names no agent.
// Ordering doctrine for every kind, so a crash or a bad read lands on the safe side of a claim:
//   record AFTER the write                      -> a crash leaves the entry we wrote UNCLAIMED, never a false claim
//   release AFTER the take-back                 -> a crash leaves a claim on an entry already gone; a take-back
//                                                  that selects it finds nothing to strip and releases the claim
//   one exception, the Codex catalog reference  -> claims BEFORE its write (record(), src/harness/codex/catalog/reference.ts),
//                                                  so a crash there claims an unwritten path
//   unreadable store                            -> loadStrict THROWS; "owns nothing" is a verdict, never a default
//   mutations under the store's lock, reads on none -> read-only commands write nothing; the lock covers
//                                                  the ledger write alone, never a take-back's owns() decision
// The ledger is the `ownership` map of the one account-wide store (state_store.ts).
import { isRecord } from "../lib/text/json.ts";
import { ensureDict, JsonStore } from "./json_store.ts";
import type { CopilotApiPaths } from "./paths.ts";
import { rootStateStore } from "./state_store.ts";

/** One kind of external entry copilot-env claims: the JSON key of its path list in the store's
 *  `ownership` map (an external contract: never rename). Declared by the writer that lands the entries. */
export interface OwnedArtifact {
  readonly key: string;
}

/** Junk entries are dropped INDIVIDUALLY, never the whole list, and survivors come back TRIMMED so a
 *  hand-padded entry still matches the exact-path checks. The read and every in-place update share
 *  it, so the two can never disagree about the entry shape. */
function ownedPathList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim())
        .filter((p) => p !== "")
    : [];
}

/** The store's `ownership` map (external contract: never rename). */
const LEDGER_MAP = "ownership";

export class OwnershipLedger {
  private readonly store: JsonStore;

  constructor(paths?: CopilotApiPaths) {
    this.store =
      paths === undefined
        ? rootStateStore()
        : new JsonStore(paths.stateStoreFile, paths.stateStoreLock);
  }

  /** STRICT: this feeds owns(), the predicate every take-back gates on, and an unreadable store must
   *  surface rather than read as owns-nothing (which would strip a deny's replacement while leaving the
   *  deny). An absent map, or one that is not an object, owns nothing. Lock-free: it writes nothing. */
  ownedPaths(kind: OwnedArtifact): string[] {
    const map = this.store.loadStrict()[LEDGER_MAP];
    return ownedPathList(isRecord(map) ? map[kind.key] : undefined);
  }

  /** Under the store's one lock. */
  private update(mutate: (map: Record<string, unknown>) => void): void {
    this.store.update((doc) => {
      const map = ensureDict(doc, LEDGER_MAP);
      mutate(map);
      if (Object.keys(map).length === 0) delete doc[LEDGER_MAP];
    });
  }

  owns(kind: OwnedArtifact, artifactPath: string): boolean {
    return this.ownedPaths(kind).includes(artifactPath);
  }

  /** Call AFTER the successful artifact write. The one exception is a claim reserved BEFORE a best-effort
   *  write that must never leave an unrecorded artifact behind (the Codex catalog reference's wiring-time
   *  sync); the next cleanup sweep releases a claim on an unwritten path. */
  record(kind: OwnedArtifact, artifactPath: string): void {
    this.update((d) => {
      const { key } = kind;
      const list = ownedPathList(d[key]).filter((p) => p !== artifactPath);
      list.push(artifactPath);
      d[key] = list;
    });
  }

  /** The early return keeps steady-state sweeps write-free; the list is re-read under the lock,
   *  so a record() landing in between is kept. */
  release(kind: OwnedArtifact, artifactPath: string): void {
    if (!this.ownedPaths(kind).includes(artifactPath)) return;
    const { key } = kind;
    this.update((d) => {
      const list = ownedPathList(d[key]).filter((p) => p !== artifactPath);
      if (list.length === 0) delete d[key];
      else d[key] = list;
    });
  }
}
