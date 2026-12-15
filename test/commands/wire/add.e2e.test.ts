// `<id>.enabled` on `agent init` and the default's `agent profile add`: the managed harnesses
// render, under the profile's one recorded mode, and an agent that is off is left alone. Pinned
// here through the CLI: the plan names the managed harnesses' files and no other, a real run
// leaves the others' bytes and names them off in the summary, a verb naming an agent that is off
// is refused with the switch, and the shell env defines no launcher for it. In process, on the
// real adapters: the closing box's rows for a harness that rendered no model or accepted no identity.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addProfile } from "../../../src/commands/wire/add.ts";
import {
  INTEGRATION_ID_HEADER,
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { CLAUDE_DESKTOP_DIR_ENV } from "../../../src/harness/claude/desktop/library.ts";
import { HARNESS_IDS, type HarnessId } from "../../../src/harness/harness.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { withColumns } from "../../helpers/columns.ts";
import { contentTree, plannedPaths } from "../../helpers/dry_run.ts";
import { type AgentHomes, envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { freePort } from "../../helpers/net.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";
import {
  observe,
  type ScratchHome,
  SEEDED_AGY_MODELS,
  SEEDED_GROK_MODELS,
  scratchHome as scratchHomeOf,
} from "./scratch_home.ts";

/** This file's own daemon port: the files run as concurrent processes, so a shared literal would collide. */
const PORT = await freePort();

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

/** `<id>.enabled` set to `value` for each of `ids`, through the CLI. */
function setEnabled(
  scratch: ScratchHome,
  ids: readonly HarnessId[],
  value: "true" | "false",
): void {
  for (const id of ids) {
    const args = ["config", "set", `${id}.enabled`, value];
    expect(observe(args, scratch).exitCode, args.join(" ")).toBe(0);
  }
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

// What would drift silently: an agent that is off still planned, written, or reported as wired
// by `init`, still reached by a verb naming it, or still given a launcher.
test("`<id>.enabled` off: `agent init` plans and writes the managed harnesses' files alone, names the others off, and a verb naming one is refused; the shell env leaves it out", () => {
  const seam = scratchHome();
  // Claude Desktop installed (its seam dir), so the Claude pass writes an entry there.
  const desktop = join(seam.home, "claude-desktop");
  mkdirSync(join(desktop, "configLibrary"), { recursive: true });
  const scratch = { ...seam, env: { ...seam.env, [CLAUDE_DESKTOP_DIR_ENV]: desktop } };
  const { store, claude, codex, antigravity, grok, grokEnv, opencode, opencodeKey } =
    files(scratch);
  seedCredential(scratch);
  const others = HARNESS_IDS.filter((id) => id !== "codex");
  setEnabled(scratch, others, "false");

  // Every agent off: the pass is refused with every switch, before any step, nothing written.
  setEnabled(scratch, ["codex"], "false");
  const none = observe(["init", "--proxy"], scratch);
  expect(none.exitCode).toBe(1);
  expect(none.stderr).toContain("no agent is on");
  expect(none.stderr).toContain("agent config set codex.enabled true");
  expect(existsSync(codex)).toBe(false);
  setEnabled(scratch, ["codex"], "true");

  // A fresh default with Codex alone managed: Codex lands, the record is the profile's, the box
  // rows Codex alone and names the others off with the keys, and the other files do not come
  // into being.
  const first = observe(["init", "--proxy"], scratch);
  expect(first.exitCode).toBe(0);
  expect([
    existsSync(codex),
    existsSync(claude),
    existsSync(antigravity),
    existsSync(grok),
    existsSync(opencode),
  ]).toEqual([true, false, false, false, false]);
  expect(first.stderr).toContain("Codex  cx / cxx  →  the local proxy");
  expect(first.stderr).not.toContain("cl / clx");
  expect(first.stderr).toContain(
    "Off: Claude, Antigravity, Grok, OpenCode (claude.enabled, antigravity.enabled, grok.enabled, opencode.enabled).",
  );
  expect(observe(["profile", "check"], scratch).exitCode).toBe(2);

  // A verb naming an agent that is off is refused with the switch.
  for (const args of [
    ["profile", "check", "--claude"],
    ["health", "--scope", "claude"],
    ["profile", "launch", "claude"],
  ]) {
    const refused = observe(args, scratch);
    expect(refused.exitCode, args.join(" ")).toBe(1);
    expect(refused.stderr, args.join(" ")).toContain("Claude is off");
    expect(refused.stderr, args.join(" ")).toContain("agent config set claude.enabled true");
  }
  // The shell env: Codex's launchers, and no directive or launcher of Claude's.
  expect(observe(["config", "set", "shell.launchers", "true"], scratch).exitCode).toBe(0);
  const env = observe(["profile", "env"], scratch);
  expect(env.exitCode).toBe(0);
  expect(env.stdout).toContain("cx()");
  expect(env.stdout).not.toContain("cl()");
  expect(env.stdout).not.toContain("ANTHROPIC_BASE_URL");

  // The rest switched on: `init` wires them under the record; the Claude pass writes the Desktop
  // entry, and the env now carries Claude's directive and launchers.
  setEnabled(scratch, others, "true");
  expect(observe(["init", "--proxy"], scratch).exitCode).toBe(0);
  expect([
    existsSync(claude),
    existsSync(antigravity),
    existsSync(grok),
    existsSync(grokEnv),
    existsSync(opencode),
    existsSync(opencodeKey),
  ]).toEqual([true, true, true, true, true, true]);
  expect([...contentTree(desktop).values()].some((entry) => entry !== "d")).toBe(true);
  const on = observe(["profile", "env"], scratch);
  expect(on.stdout).toContain("cl()");
  expect(on.stdout).toContain("ANTHROPIC_BASE_URL");

  // Grok and OpenCode off again: the plans name the managed harnesses' files and no other, and a
  // real run leaves the two agents' files byte for byte.
  setEnabled(scratch, ["grok", "opencode"], "false");
  const rows: [string[], string[]][] = [
    [
      ["init", "--proxy", "--dry-run"],
      [store, claude, codex, antigravity],
    ],
    [
      ["profile", "sync", "--dry-run"],
      [claude, codex, antigravity],
    ],
  ];
  for (const [args, named] of rows) {
    const proc = observe(args, scratch);
    expect(proc.exitCode, args.join(" ")).toBe(0);
    expect(plannedPaths(proc.stdout).sort(), args.join(" ")).toEqual([...named].sort());
  }
  const left = [grok, grokEnv, opencode, opencodeKey];
  const before = left.map((file) => readFileSync(file, "utf8"));
  expect(observe(["init", "--proxy"], scratch).exitCode).toBe(0);
  expect(left.map((file) => readFileSync(file, "utf8"))).toEqual(before);
  // Twenty-eight cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 540_000);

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
    expect(all).toContain("Every managed agent uses GitHub Copilot Direct");
    expect(all).toContain("Antigravity  ag / agx  →  GitHub Copilot Direct");
    expect(all).toContain("Grok         gk / gkx  →  grok is not wired for this profile");
    expect(unboxed).toContain(
      "the default profile's Grok picker is empty. Fix: agent profile sync",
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
      `${boxLead}  agent profile sync                         fetch the picker, then launch`,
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
    expect(refused.all).toContain("Every managed agent uses GitHub Copilot Direct");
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
