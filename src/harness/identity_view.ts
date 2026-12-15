// The one view behind `agent profile [<name>] identity` and its `models` alias: every surveyed
// identity with the harnesses sending it and its verdict on each host, and every model those
// catalogs list with the identities listing it on each host. The host in use leads.
import {
  type IdentityHostSurvey,
  type IdentitySurvey,
  type IdentityVerdict,
  type SurveyHostRole,
  sameOrigin,
  surveyedNames,
  verdictOf,
} from "../copilot/integration_identity.ts";
import { type ModelListEntry, mergeEntry } from "../copilot/models/model_list.ts";
import { bareId } from "../copilot/models/models.ts";
import { byCodeUnit } from "../lib/text/order.ts";
import type { HarnessId } from "./harness.ts";

/** What is known of a model under an identity on a host: `listed` when its catalog lists it or
 *  discovery verified it servable, `absent` when an answered catalog omits it, `unknown` while
 *  that catalog gave no answer. */
export type Listing = "listed" | "absent" | "unknown";

interface ViewHost {
  /** The API base surveyed. */
  apiBase: string;

  /** Why the host is surveyed. */
  role: SurveyHostRole;
}

interface ViewHarness {
  /** The harness sending the identity. */
  id: HarnessId;

  /** Its own pin puts it there, apart from the profile's identity. */
  pinned: boolean;
}

export interface ViewIdentity {
  /** The id header's value, or CODEX_IDENTITY_NAME for the set that sends none. */
  name: string;

  /** The harnesses sending it, in registry order. */
  harnesses: ViewHarness[];

  /** Its verdict on each host, in `hosts` order; undefined while it was not probed there. */
  verdicts: (IdentityVerdict | undefined)[];
}

export interface ViewModel extends ModelListEntry {
  /** One row per host, the host in use first; one cell per identity, in the view's own order. */
  listings: [Listing[], ...Listing[][]];
}

export interface IdentityView {
  /** The harnesses the view covers (its columns), in registry order: the managed ones. */
  harnesses: readonly HarnessId[];

  /** The host in use first, then the other surveyed hosts in survey order. */
  hosts: [ViewHost, ...ViewHost[]];

  /** Every surveyed identity, in probe order. */
  identities: ViewIdentity[];

  /** Every model a surveyed catalog lists, plus the unlisted ones, in id order. */
  models: ViewModel[];
}

/** The rows verified servable under `identity` on the host in use that its catalog does not list. */
export interface UnlistedModels {
  identity: string;
  rows: ModelListEntry[];
}

export interface ViewSources {
  /** The harnesses the view covers, in registry order: the managed ones. */
  harnesses: readonly HarnessId[];

  /** Every identity's verdict on every host. */
  survey: IdentitySurvey;

  /** Where every request goes; the survey holds a column for it. */
  hostInUse: string;

  /** The identity each harness sends, by name; a harness is absent while its identity is not known. */
  sent: Partial<Record<HarnessId, string>>;

  /** The harnesses whose identity is their own pin. */
  pinned: ReadonlySet<HarnessId>;

  /** What discovery verified beyond the catalogs; null when it did not run. */
  unlisted: UnlistedModels | null;
}

/** The bare ids a verdict's catalog lists (`x` and `x[1m]` are one model to Copilot's inference);
 *  empty for a rejection, null while the catalog gave no answer. */
function listedIds(verdict: IdentityVerdict | undefined): Set<string> | null {
  if (verdict === undefined || verdict.kind === "inconclusive") return null;
  if (verdict.kind === "rejected") return new Set();
  if (verdict.models === null) return null;
  return new Set(verdict.models.map((model) => bareId(model.id)));
}

/** Every row a surveyed catalog lists, then the unlisted ones no catalog names, each with the
 *  labels of the first catalog naming it: the host in use's before another host's. */
function mergedRows(
  columns: IdentityHostSurvey[],
  unlisted: UnlistedModels | null,
): Map<string, ModelListEntry> {
  const rows = new Map<string, ModelListEntry>();
  // Each row is a copy: the merge fills a row in place, and the survey's entries are not the view's.
  for (const column of columns) {
    for (const { verdict } of column.verdicts) {
      if (verdict.kind !== "accepted") continue;
      for (const entry of verdict.models ?? []) mergeEntry(rows, { ...entry });
    }
  }
  // An unlisted row carries its listing fields too; the catalog fields alone are merged.
  for (const { unlisted: _unlisted, identities: _identities, ...fields } of unlisted?.rows ?? []) {
    mergeEntry(rows, fields);
  }
  return rows;
}

export function identityView(sources: ViewSources): IdentityView {
  const { harnesses, survey, hostInUse, sent, pinned, unlisted } = sources;
  const inUse = survey.hosts.find((column) => sameOrigin(column.apiBase, hostInUse));
  if (inUse === undefined) throw new Error(`no surveyed host is the host in use, ${hostInUse}`);
  const others = survey.hosts.filter((column) => column !== inUse);
  const columns = [inUse, ...others];
  const names = surveyedNames(survey);
  const listed = columns.map((column) => names.map((name) => listedIds(verdictOf(column, name))));
  const verified = new Set(unlisted?.rows.map((row) => bareId(row.id)));

  const listing = (bare: string, host: number, identity: number): Listing => {
    const servedUnlisted =
      host === 0 && names[identity] === unlisted?.identity && verified.has(bare);
    if (servedUnlisted) return "listed";
    const ids = listed[host]?.[identity] ?? null;
    if (ids === null) return "unknown";
    return ids.has(bare) ? "listed" : "absent";
  };

  const onHost = (bare: string, host: number): Listing[] =>
    names.map((_name, identity) => listing(bare, host, identity));
  // The `unlisted` mark and the letter it explains share one scope: every row of a verified bare id.
  const models = [...mergedRows(columns, unlisted).values()]
    .sort((a, b) => byCodeUnit(a.id, b.id))
    .map((row): ViewModel => {
      const bare = bareId(row.id);
      return {
        ...row,
        ...(verified.has(bare) ? { unlisted: true } : {}),
        listings: [onHost(bare, 0), ...others.map((_, i) => onHost(bare, i + 1))],
      };
    });
  const hostOf = ({ apiBase, role }: IdentityHostSurvey): ViewHost => ({ apiBase, role });

  return {
    harnesses,
    hosts: [hostOf(inUse), ...others.map(hostOf)],
    identities: names.map((name) => ({
      name,
      harnesses: harnesses
        .filter((id) => sent[id] === name)
        .map((id) => ({
          id,
          pinned: pinned.has(id),
        })),
      verdicts: columns.map((column) => verdictOf(column, name)),
    })),
    models,
  };
}
