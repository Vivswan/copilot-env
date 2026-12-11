// `agent profile sync --<id> ...` on the default: the named harnesses re-render alone, and the one
// landing a missing record or Direct pair forces (runAgentConfig's rule) takes the named harnesses
// alone too, as `agent init --<id>` would, never the whole registry. In process, on the real
// adapters, the identity probe stubbed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addProfile } from "../../../src/commands/wire/add.ts";
import { syncProfile } from "../../../src/commands/wire/sync.ts";
import {
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { antigravityEnvPath } from "../../../src/harness/antigravity/paths.ts";
import { forgetReported } from "../../../src/lib/fs/report_write.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { changedPaths, fingerprintTree, plannedPaths } from "../../helpers/dry_run.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";
import { SEEDED_AGY_MODELS } from "./scratch_home.ts";

/** The paths under `home` a run changed, filtered to `dir`. */
function changedUnder(
  before: Map<string, string>,
  after: Map<string, string>,
  dir: string,
): string[] {
  return [...changedPaths(before, after)].filter((path) => path.startsWith(dir)).sort();
}

// What would drift silently: a selected sync whose landing (the pair cleared by a credential
// landing) writes the unselected harness too. Controls: the same selection over a complete pair
// writes the same two files and plans no third; the all-agent sync over the cleared pair writes
// Codex, so the cleared pair is what made the first write a landing.
test("`profile sync --claude --antigravity` over a cleared Direct pair lands those two alone and stores the pair; the all-agent sync lands Codex too", async () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-sync-only-", { mkdirs: true });
  setIntegrationProbeFetch(() =>
    Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
  );
  const state = new CopilotEnvState();
  const credential = (token: string) =>
    state.setCredential(null, { kind: "stored", provider: "gh-token", token });
  try {
    credential("ghu_test");
    new CopilotEnvConfig().set({ "antigravity.models": SEEDED_AGY_MODELS });
    await captureChannels(() => addProfile(null, { mode: "direct" }));
    expect(state.readProfileDirectPair(null).host).toBeDefined();
    const codex = join(homes.codexHome, "config.toml");
    const claude = join(homes.claudeHome, "settings.json");
    const rendering = antigravityEnvPath(null);
    expect(readFileSync(rendering, "utf8")).toContain("ghu_test");

    // A credential landing clears the pair, as `agent auth` does.
    credential("ghu_next");
    expect(state.readProfileDirectPair(null)).toEqual({});
    resetIntegrationIdentityCache();
    // The selection's writes, witnessed by the ledger: Claude's bytes are the same under the new
    // credential, so its in-place write is `unchanged` and the mtime stands; Codex, unselected, is
    // not visited, so its line is absent (its saver would say `unchanged` too, which the tree
    // compare could not tell from a skipped writer). Both paths' earlier epochs in this process
    // are forgotten first, so a line prints again.
    const before = fingerprintTree(homes.dir);
    forgetReported(claude);
    forgetReported(codex);
    const selected = await captureChannels(
      () => syncProfile(null, ["claude", "antigravity"], false),
      { writeReports: true },
    );
    const after = fingerprintTree(homes.dir);
    expect(changedUnder(before, after, homes.codexHome)).toEqual([]);
    expect(selected.stderr).toContain(`unchanged -> ${claude}`);
    expect(selected.stderr).not.toContain(codex);
    // Both selected harnesses carry the new credential, and the landing stored both halves.
    expect(readFileSync(rendering, "utf8")).toContain("ghu_next");
    expect(readFileSync(rendering, "utf8")).not.toContain("ghu_test");
    // The selected landing stores the pair the all-agent landing selects under the same
    // credential (ghu_next) and probe.
    const selectedPair = state.readProfileDirectPair(null);
    await captureChannels(() => addProfile(null, { mode: "direct" }));
    expect(state.readProfileDirectPair(null)).toEqual(selectedPair);

    // The control over a complete pair: the same two files, and the plan names no third.
    const { stdout } = await captureChannels(() =>
      syncProfile(null, ["claude", "antigravity"], true),
    );
    const planned = plannedPaths(stdout);
    expect(planned).toContain(claude);
    expect(planned.filter((path) => path.startsWith(homes.codexHome))).toEqual([]);
    // A following all-agent sync keeps the pair the selection stored.
    await captureChannels(() => syncProfile(null, [], false));
    expect(state.readProfileDirectPair(null)).toEqual(selectedPair);

    // The control over the cleared pair with no selection: the landing takes every harness, and
    // the saver names Codex's file in the ledger (unchanged: its bytes are the same under the new
    // credential), its earlier epoch in this process forgotten first so the line prints again.
    credential("ghu_third");
    expect(state.readProfileDirectPair(null)).toEqual({});
    resetIntegrationIdentityCache();
    forgetReported(codex);
    const landing = await captureChannels(() => syncProfile(null, [], false), {
      writeReports: true,
    });
    expect(landing.stderr).toContain(`unchanged -> ${codex}`);
  } finally {
    setIntegrationProbeFetch(null);
    resetIntegrationIdentityCache();
    restoreEnv();
  }
}, 120_000);
