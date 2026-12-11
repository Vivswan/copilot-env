// `agent init --<id>` and the default's `agent profile add --<id>`: the named harnesses render
// alone, under the profile's one recorded mode. Pinned here through the CLI: the plan names the
// selected harnesses' files and no other, a real run leaves the others' bytes and says so in the
// summary, a mode that differs from the record is refused under a selection, a named profile
// refuses the flags with nothing written, and the flag set is the registry's, so a fourth harness
// appears in it with no edit here. In process, on the real adapters: a selected Direct rewire runs
// on the stored pair, and a selected first landing initialises it.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addProfile, selectionOf } from "../../../src/commands/wire/add.ts";
import { syncProfile } from "../../../src/commands/wire/sync.ts";
import {
  INTEGRATION_ID_HEADER,
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { CLAUDE_DESKTOP_DIR_ENV } from "../../../src/harness/claude/desktop/library.ts";
import { HARNESS_IDS } from "../../../src/harness/harness.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { withColumns } from "../../helpers/columns.ts";
import { contentTree, plannedPaths } from "../../helpers/dry_run.ts";
import { type AgentHomes, envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { freePort } from "../../helpers/net.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";
import {
  expectIdentical,
  observe,
  type ScratchHome,
  SEEDED_AGY_MODELS,
  SEEDED_GROK_MODELS,
  scratchHome as scratchHomeOf,
} from "./scratch_home.ts";

/** This file's own daemon port: the files run as concurrent processes, so a shared literal would collide. */
const PORT = await freePort();

/** A Direct host the probe stub never picks (it accepts the first candidate, on the default host), so a pair carrying it can only come from the store. */
const PLANTED_HOST = "https://api.individual.githubcopilot.com";

/** A fresh data home and agent homes, pinned to PORT (test/commands/wire/scratch_home.ts). */
const scratchHome = () => scratchHomeOf("copilot-add-only-", PORT);

/** The files one default wiring writes under `scratch`, by harness, plus the store. */
function files(scratch: ScratchHome) {
  return {
    store: join(scratch.home, "state.json"),
    claude: join(scratch.home, ".claude", "settings.json"),
    codex: join(scratch.home, ".codex", "config.toml"),
    antigravity: join(scratch.home, "antigravity", "default.env.json"),
    grok: join(scratch.home, ".grok", "config.toml"),
    grokEnv: join(scratch.home, "grok", "default.env.json"),
    opencode: join(scratch.home, ".config", "opencode", "opencode.json"),
    opencodeKey: join(scratch.home, "opencode", "default.key"),
  };
}

/** A stored token and the Antigravity and Grok pickers by key, so every wiring runs offline. */
function seedCredential(scratch: ScratchHome): void {
  for (const args of [
    ["config", "set", "antigravity.models", SEEDED_AGY_MODELS],
    ["config", "set", "grok.models", SEEDED_GROK_MODELS],
    ["auth", "--set", "ghu_test"],
  ]) {
    expect(observe(args, scratch).exitCode, args.join(" ")).toBe(0);
  }
}

/** Isolated homes for an in-process Direct landing on the real adapters: a stored token, the
 *  Antigravity picker by key, and the identity probe stubbed to accept the first candidate on the
 *  default host, offline. The caller restores the environment and the stub. */
function directHomes(prefix: string): AgentHomes {
  const homes = isolateAgentHomes(prefix, { mkdirs: true });
  setIntegrationProbeFetch(() =>
    Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
  );
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "ghu_test",
  });
  new CopilotEnvConfig().set({
    "antigravity.models": SEEDED_AGY_MODELS,
    "grok.models": SEEDED_GROK_MODELS,
  });
  return homes;
}

function restoreDirectHomes(restoreEnv: () => void): void {
  setIntegrationProbeFetch(null);
  resetIntegrationIdentityCache();
  restoreEnv();
}

// What would drift silently: a selection whose plan or real write still reaches an unselected
// harness's file, or whose summary reports that harness as wired.
test("`agent init --<id>` plans and writes the named harnesses' files alone; the others keep their bytes and read `unchanged`", () => {
  const seam = scratchHome();
  // Claude Desktop installed (its seam dir), so the Claude pass writes an entry there.
  const desktop = join(seam.home, "claude-desktop");
  mkdirSync(join(desktop, "configLibrary"), { recursive: true });
  const scratch = { ...seam, env: { ...seam.env, [CLAUDE_DESKTOP_DIR_ENV]: desktop } };
  const { store, claude, codex, antigravity, grok, grokEnv, opencode, opencodeKey } =
    files(scratch);
  seedCredential(scratch);
  const twin = scratchHome();
  seedCredential(twin);
  // A fresh default under a selection, as `agent init` and as the default's `add` in twin homes
  // (one code path: same exit, output, and files): the selected harness lands, the record is the
  // profile's, and the unselected harnesses' files do not come into being.
  const first = expectIdentical(
    { args: ["init", "--codex", "--proxy"], scratch },
    { args: ["profile", "add", "--codex", "--proxy"], scratch: twin },
  );
  expect(first.exitCode).toBe(0);
  expect([
    existsSync(codex),
    existsSync(claude),
    existsSync(antigravity),
    existsSync(grok),
    existsSync(opencode),
  ]).toEqual([true, false, false, false, false]);
  expect(first.stderr).toContain("Claude       cl / clx  →  unchanged (not selected)");
  expect(first.stderr).toContain("Antigravity  ag / agx  →  unchanged (not selected)");
  expect(first.stderr).toContain("Grok         gk / gkx  →  unchanged (not selected)");
  expect(first.stderr).toContain("OpenCode     oc / ocx  →  unchanged (not selected)");
  expect(first.stderr).toContain("Codex        cx / cxx  →  the local proxy");
  expect(observe(["profile", "check"], scratch).exitCode).toBe(2);

  // The rest, one at a time, under the record; the Claude pass writes the Desktop entry.
  expect(
    observe(["init", "--claude", "--antigravity", "--grok", "--opencode", "--proxy"], scratch)
      .exitCode,
  ).toBe(0);
  expect([
    existsSync(claude),
    existsSync(antigravity),
    existsSync(grok),
    existsSync(grokEnv),
    existsSync(opencode),
    existsSync(opencodeKey),
  ]).toEqual([true, true, true, true, true, true]);
  const desktopEntries = contentTree(desktop);
  expect([...desktopEntries.values()].some((entry) => entry !== "d")).toBe(true);

  // The plan names the selection's files and no other; several flags select several.
  const rows: [string[], string[]][] = [
    [
      ["init", "--codex", "--proxy", "--dry-run"],
      [store, codex],
    ],
    [
      ["init", "--claude", "--antigravity", "--proxy", "--dry-run"],
      [store, claude, antigravity],
    ],
    [
      ["init", "--proxy", "--dry-run"],
      [store, claude, codex, antigravity, grok, grokEnv, opencode, opencodeKey],
    ],
  ];
  for (const [args, named] of rows) {
    const proc = observe(args, scratch);
    expect(proc.exitCode, args.join(" ")).toBe(0);
    expect(plannedPaths(proc.stdout).sort(), args.join(" ")).toEqual([...named].sort());
  }

  // A real selected write leaves the others byte for byte, Claude Desktop's entry included: no
  // Claude pass runs, so neither its write nor its reconcile touches the library.
  const others = [claude, antigravity, grok, grokEnv, opencode, opencodeKey];
  const before = others.map((file) => readFileSync(file, "utf8"));
  expect(observe(["init", "--codex", "--proxy"], scratch).exitCode).toBe(0);
  expect(others.map((file) => readFileSync(file, "utf8"))).toEqual(before);
  expect(contentTree(desktop)).toEqual(desktopEntries);
  // Twelve cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);

// What would drift silently: a selection that moves the one mode every harness shares (a flag, or
// --yes on a probe verdict), leaving the unselected harnesses on the old one; or a named profile's
// add taking the flags, whose slot commits before the writes.
test("under a selection a mode that differs from the record is refused naming `agent init --<mode>`, --yes included; a named profile's add refuses the flags naming its sync, dry run included, with nothing written", () => {
  const scratch = scratchHome();
  seedCredential(scratch);
  expect(observe(["init", "--proxy"], scratch).exitCode).toBe(0);
  const before = contentTree(scratch.home);
  const refusals: [string[], string[]][] = [
    [
      ["init", "--codex", "--direct"],
      ["records proxy", "agent init --direct"],
    ],
    [
      ["init", "--codex", "--direct", "--yes"],
      ["records proxy", "agent init --direct"],
    ],
    [["profile", "work", "add", "--codex", "--proxy"], ["agent profile work sync --codex"]],
    [
      ["profile", "work", "add", "--codex", "--proxy", "--dry-run"],
      ["agent profile work sync --codex"],
    ],
  ];
  for (const [args, needles] of refusals) {
    const proc = observe(args, scratch);
    expect(proc.exitCode, args.join(" ")).toBe(1);
    for (const needle of needles) expect(proc.stderr, args.join(" ")).toContain(needle);
  }
  // Refused before anything landed: no byte of any file or the store moved, the record still
  // proxy (contentTree hashes every file; the twin-home comparison folds minted keys and would
  // miss a rewritten one).
  expect(contentTree(scratch.home)).toEqual(before);
  expect(observe(["profile", "check"], scratch).exitCode).toBe(2);
}, 180_000);

// What would drift silently: a fourth harness in HARNESS_IDS with no `--<id>` flag on init or add.
test("`init --help` and `profile add --help` list one `--<id>` flag per harness in HARNESS_IDS", () => {
  const scratch = scratchHome();
  for (const args of [
    ["init", "--help"],
    ["profile", "add", "--help"],
  ]) {
    const help = observe(args, scratch);
    expect(help.exitCode, args.join(" ")).toBe(0);
    for (const id of HARNESS_IDS) expect(help.stdout, args.join(" ")).toContain(`--${id}`);
  }
}, 60_000);

// What would drift silently: a selected Direct rewire resolving and storing a fresh identity/host
// pair, leaving the unselected agents on the old one. Named incident:
// a complete Direct default on the individual host, then `agent init --codex --direct` stored the
// other host.
test("a selected Direct rewire runs on the stored pair: the pair and the unselected files stay, the selected file bakes it; an all-agent pass replaces it", async () => {
  const restoreEnv = envSnapshot();
  const homes = directHomes("copilot-add-pair-");
  try {
    const state = new CopilotEnvState();
    await captureChannels(() => addProfile(null, { mode: "direct" }));
    const settings = join(homes.claudeHome, "settings.json");
    const config = join(homes.codexHome, "config.toml");
    const probed = state.readProfileDirectPair(null);
    expect(probed.host).not.toBe(PLANTED_HOST);
    // The default as it stands on the other host: the pair says so, the files still carry the
    // probed one.
    state.setProfileDirectPair(null, { ...probed, host: PLANTED_HOST });
    const claudeBefore = readFileSync(settings, "utf8");
    resetIntegrationIdentityCache();

    // The selected rewire: Codex bakes the stored host; the pair and Claude's file stay.
    await captureChannels(() =>
      addProfile(null, { mode: "direct", selection: selectionOf(["codex"]) }),
    );
    expect(readFileSync(config, "utf8")).toContain(PLANTED_HOST);
    expect(readFileSync(settings, "utf8")).toBe(claudeBefore);
    expect(state.readProfileDirectPair(null).host).toBe(PLANTED_HOST);

    // The control: the all-agent pass probes again and replaces the pair everywhere.
    await captureChannels(() => addProfile(null, { mode: "direct" }));
    expect(state.readProfileDirectPair(null).host).toBe(probed.host);
    expect(readFileSync(config, "utf8")).not.toContain(PLANTED_HOST);
  } finally {
    restoreDirectHomes(restoreEnv);
  }
}, 120_000);

// What would drift silently: `agent init --direct` closing with a Direct row for a grok that
// rendered no table (the live incident: grok rendered nothing yet reported success, the hint
// printed, then `gk` refused), or for an agy no identity accepted. A row takes its harness's own
// start judgment and this run's own identity refusals in place of the mode.
test("`agent init --direct` rows a harness that rendered no model with its start refusal in place of the mode, and one no identity accepted with the refusal naming the proxy", async () => {
  const restoreEnv = envSnapshot();
  const homes = directHomes("copilot-add-no-table-");
  try {
    // No `grok.models` key under the live-lookup seam: the catalog is not asked and nothing is
    // stored, so grok renders no table; agy's picker is seeded by key.
    new CopilotEnvConfig().del("grok.models");
    new CopilotEnvConfig().del("opencode.models");
    // An 80-column terminal: the box body is narrower than a refusal line.
    const { all } = await withColumns(80, () =>
      captureChannels(() => addProfile(null, { mode: "direct" })),
    );
    // The box alone, from the first harness row on: the Grok write's warning above it names the
    // same sync command and must not stand in for the box's repair.
    const captured = all.split("\n");
    const boxLines = captured.slice(
      captured.findIndex((line) => line.includes("Claude       cl / clx  →")),
    );
    const rowAt = boxLines.findIndex((line) => line.includes("OpenCode     oc / ocx  →  "));
    const row = boxLines[rowAt] ?? "";
    // The reporter's own lead on every box line, and the status column, both read off the row.
    const boxLead = row.slice(0, row.indexOf("OpenCode"));
    const column = " ".repeat(row.indexOf("opencode is not wired") - boxLead.length);
    const unboxed = boxLines
      .map((line) => (line.startsWith(boxLead) ? line.slice(boxLead.length) : line))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(all).toContain("Every agent uses GitHub Copilot Direct");
    expect(all).toContain("Antigravity  ag / agx  →  GitHub Copilot Direct");
    expect(all).toContain("Grok         gk / gkx  →  grok is not wired for this profile");
    expect(unboxed).toContain(
      "the default profile's Grok picker is empty. Fix: agent profile sync --grok",
    );
    // A file-carrier harness gets the same readiness check: OpenCode rendered no entry, so its row
    // carries the refusal, wrapped under the status column, and `Fix:` follows the headline there
    // directly (the evidence between them is the health row's); the command rows the column cannot
    // hold stand at the table's own indent under the row, each command whole, its meaning wrapped
    // under itself.
    expect(row).toContain("OpenCode     oc / ocx  →  opencode is not wired for this profile");
    expect(boxLines.slice(rowAt + 1, rowAt + 6)).toEqual([
      `${boxLead}${column}profile's OpenCode picker is empty.`,
      `${boxLead}${column}Fix:`,
      `${boxLead}  agent profile sync --opencode              fetch the picker, then launch`,
      `${boxLead}                                             again`,
      `${boxLead}  agent config set opencode.models <id,...>  or name the models`,
    ]);
    expect(existsSync(join(homes.grokHome, "config.toml"))).toBe(true);
    expect(new CopilotEnvState().readProfileSlot(null).mode).toBe("direct");

    // A seat accepting the codex identity for the profile and no header-formed id under
    // antigravity/cli or grok-shell: Claude and Codex land Direct, agy renders no model and grok
    // no table, and the box carries the reason this run resolved for each with the proxy as the
    // remedy, "no local proxy needed" withheld.
    setIntegrationProbeFetch((_url, init) => {
      const id = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
      return Promise.resolve(
        id === null ? Response.json({ data: [] }) : new Response("refused", { status: 400 }),
      );
    });
    const refused = await withColumns(300, () =>
      captureChannels(() => addProfile(null, { mode: "direct" })),
    );
    expect(refused.all).toContain("Every agent uses GitHub Copilot Direct");
    expect(refused.all).not.toContain("no local proxy needed");
    expect(refused.all).toContain(
      "Grok         gk / gkx  →  no identity accepted under its User-Agent; run `agent init --proxy`",
    );
    expect(refused.all).toContain(
      "Antigravity  ag / agx  →  no identity accepted under its User-Agent; run `agent init --proxy`",
    );
    expect(refused.all).not.toContain("picker is empty");
  } finally {
    restoreDirectHomes(restoreEnv);
  }
}, 120_000);

// What would drift silently: a selected first landing on a fresh default leaving the Direct pair
// unstored (the next launch would probe again), or reaching an unselected harness.
test("a selected Direct landing on a fresh default initialises the pair as the all-agent landing would, and leaves the unselected files unwritten", async () => {
  const restoreEnv = envSnapshot();
  const homes = directHomes("copilot-add-fresh-pair-");
  try {
    const state = new CopilotEnvState();
    expect(state.readProfileDirectPair(null)).toEqual({});
    const { all } = await captureChannels(() =>
      addProfile(null, { mode: "direct", selection: selectionOf(["codex"]) }),
    );
    // The box claims the selection alone: the unselected agents were neither written nor read.
    expect(all).toContain("Every selected agent uses GitHub Copilot Direct");
    expect(all).not.toContain("Every agent uses GitHub Copilot Direct");
    const selectedPair = state.readProfileDirectPair(null);
    expect([selectedPair.integrationId !== undefined, selectedPair.host !== undefined]).toEqual([
      true,
      true,
    ]);
    expect(state.readProfileSlot(null).mode).toBe("direct");
    expect(existsSync(join(homes.codexHome, "config.toml"))).toBe(true);
    expect(existsSync(join(homes.claudeHome, "settings.json"))).toBe(false);
    // The pair the selection initialised is the one the all-agent landing selects under the same
    // credential and probe, and a following all-agent sync keeps it.
    await captureChannels(() => addProfile(null, { mode: "direct" }));
    expect(state.readProfileDirectPair(null)).toEqual(selectedPair);
    await captureChannels(() => syncProfile(null, [], false));
    expect(state.readProfileDirectPair(null)).toEqual(selectedPair);
  } finally {
    restoreDirectHomes(restoreEnv);
  }
}, 120_000);
