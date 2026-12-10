// The harness registry's contract: what every cross-cutting site assumes of a harness and what
// the compiler cannot check (a harness answering under its own id, unique launcher letters across
// the registry and the Copilot CLI, env families the Direct probe can strip, a `static-key` value
// per Direct-capable harness). A new harness that breaks one fails here, with the harness named,
// before any command runs.
import { HARNESS_IDS } from "../../src/harness/harness.ts";
import { harnesses, harnessFor, launchers, managedAgents } from "../../src/harness/registry.ts";
import { configKeyDef } from "../../src/store/config_registry.ts";
import { expect, test } from "../helpers/testing.ts";

/** The names that collide in a list, so the failure names the duplicate rather than a count. */
function duplicates(names: readonly string[]): string[] {
  return names.filter((name, i) => names.indexOf(name) !== i);
}

test("the registry answers for exactly HARNESS_IDS, in order, each harness naming its own id", () => {
  expect(harnesses().map((h) => h.id)).toEqual([...HARNESS_IDS]);
  for (const id of HARNESS_IDS) {
    const harness = harnessFor(id);
    expect(harness.id).toBe(id);
    expect(harness.adapter.id).toBe(id);
  }
});

test("launcher letters are unique across the harnesses and the Copilot CLI", () => {
  expect(duplicates(launchers().map((launcher) => launcher.name))).toEqual([]);
});

test("negative control: the duplicate finder names a repeated letter", () => {
  expect(duplicates(["cl", "cx", "cl"])).toEqual(["cl"]);
});

test("provider env families are upper-case prefixes ending in an underscore", () => {
  for (const harness of harnesses()) {
    expect(harness.providerEnvPrefixes.length).toBeGreaterThan(0);
    for (const prefix of harness.providerEnvPrefixes) {
      expect(prefix).toMatch(/^[A-Z][A-Z0-9]*_$/);
    }
  }
});

test("every Direct-capable harness whose credential follows the `static-key` preference is a scope value naming itself", () => {
  const staticKey = configKeyDef("static-key");
  if (staticKey === undefined) throw new Error("the static-key config key is unregistered");
  for (const adapter of managedAgents()) {
    if (!adapter.directCapable || adapter.credentialPolicy.kind !== "preference") continue;
    expect(adapter.credentialPolicy.agent).toBe(adapter.id);
    expect(staticKey.parse(adapter.id)).toBe(adapter.id);
  }
});

test("an always-static harness (its value is baked whatever the preference says) is REJECTED as a `static-key` scope", () => {
  const staticKey = configKeyDef("static-key");
  if (staticKey === undefined) throw new Error("the static-key config key is unregistered");
  const alwaysStatic = managedAgents().filter(
    (adapter) => adapter.directCapable && adapter.credentialPolicy.kind === "always-static",
  );
  expect(alwaysStatic.map((adapter) => adapter.id).sort()).toEqual(["antigravity", "grok"]);
  for (const adapter of alwaysStatic) {
    expect(() => staticKey.parse(adapter.id), adapter.id).toThrow(/expected one of/);
  }
});
