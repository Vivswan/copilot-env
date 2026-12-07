// Away from 5.0.5, one fix-up.
//
// The Antigravity wiring set `modelProvider = "gateway"` in agy's shared settings.json and claimed
// the file in the ledger. agy 1.5.25 reads its gateway wiring from the environment alone, and its
// interactive start refuses a settings file carrying that key as an unrecognized value, so the key
// goes out of every file WE set it in (the file too, when nothing else is in it) and the claim is
// released. A file never claimed (the user's own key) is left alone. A claimed file that cannot be
// read or parsed is named and left, its claim kept, and the step fails after the others are done,
// so the runner says it did not complete and a re-run of `agent migrate` reaches it.

import { consola } from "consola";
import * as fs from "../lib/fs/facade.ts";
import { caught } from "../lib/terminal/message.ts";
import { loadJsonForUpdate } from "../store/json_store.ts";
import { type OwnedArtifact, OwnershipLedger } from "../store/ownership.ts";
import type { Migration } from "./index.ts";

/** The ledger's JSON key of the retired claim (an external contract: the stored spelling). */
const RETIRED_GATEWAY_CLAIM: OwnedArtifact = { key: "antigravityGatewayPaths" };

/** agy's settings key the wiring set. */
const RETIRED_MODEL_PROVIDER_KEY = "modelProvider";

/** The value the wiring set it to: agy's gateway mode. */
const RETIRED_GATEWAY_PROVIDER = "gateway";

/** In place, as agy itself rewrites the file, so a symlinked settings.json stays a link. */
function saveOrRemoveSettings(path: string, doc: Record<string, unknown>): void {
  if (Object.keys(doc).length > 0) {
    fs.writeText(path, `${JSON.stringify(doc, null, 2)}\n`, {
      atomic: false,
      detail: "the retired Antigravity gateway key removed",
    });
    return;
  }
  fs.assertNotDirectory(path);
  fs.rm(path, { force: true, detail: "held only the retired Antigravity gateway key" });
}

/** The key out of one claimed file. Throws when the file refused the read, the parse, or the
 *  rewrite; the caller names it and goes on to the next claim. */
function stripGatewayKey(path: string): void {
  const doc = loadJsonForUpdate(path);
  if (doc[RETIRED_MODEL_PROVIDER_KEY] !== RETIRED_GATEWAY_PROVIDER) {
    consola.info(
      `  left ${path} as it is (its ${RETIRED_MODEL_PROVIDER_KEY} is no longer ours); claim released`,
    );
    return;
  }
  delete doc[RETIRED_MODEL_PROVIDER_KEY];
  saveOrRemoveSettings(path, doc);
  consola.info(
    `  removed ${RETIRED_MODEL_PROVIDER_KEY} from ${path} (agy reads its gateway wiring from the environment alone)`,
  );
}

/** One claim handled: stripped and released, or named and kept (false) for the re-run. */
function migrateClaim(ledger: OwnershipLedger, path: string): boolean {
  try {
    if (fs.readTextResult(path).kind !== "absent") stripGatewayKey(path);
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) =>
          `  could not update ${path} (${message}); remove its ${RETIRED_MODEL_PROVIDER_KEY} key yourself, then re-run \`agent migrate <from> <to>\` with the versions this update named`,
      ),
    );
    return false;
  }
  ledger.release(RETIRED_GATEWAY_CLAIM, path);
  return true;
}

/** Exported for the migration test; `ledger` isolates. A claimed path that is gone releases its
 *  claim with nothing to strip. Throws once every path was tried when any file could not be
 *  migrated: the runner's non-fatal failure names the re-run, where a quiet return would read as
 *  done. */
export function removeAntigravityGatewayKey(ledger: OwnershipLedger = new OwnershipLedger()): void {
  const left = ledger
    .ownedPaths(RETIRED_GATEWAY_CLAIM)
    .filter((path) => !migrateClaim(ledger, path));
  if (left.length > 0) {
    throw new Error(
      `${left.length} claimed agy settings file(s) could not be migrated and keep their claim: ${left.join(", ")}`,
    );
  }
}

export const v505AntigravityGatewayKey: Migration = {
  version: "5.0.5",
  description:
    "take the retired modelProvider key out of agy's settings.json; the env alone wires agy",
  run: () => removeAntigravityGatewayKey(),
};
