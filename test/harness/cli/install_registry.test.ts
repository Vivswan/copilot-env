// The OpenCode installer (https://opencode.ai/v2/install, read 2027-01-02, lines 217-234) takes
// its registry from NPM_CONFIG_REGISTRY, then npm_config_registry, trailing slashes stripped and
// nothing else, a value that is no http(s) URL replaced by its default, and reads no npmrc. Where
// that default did not answer while npm's configured registry did, `agent shell clis` warned
// "Could not install OpenCode CLI (the installer exited 1)" (2027-01-02). The plan's hand-over,
// the cooldown's build check, and the Windows steps must agree on one registry.
import { AGENT_CLIS } from "../../../src/harness/cli/clis.ts";
import { planCliInstall, registryEvidence } from "../../../src/harness/cli/install.ts";
import {
  type InstallerNpmRegistry,
  type InstallHost,
  VENDORS,
} from "../../../src/harness/cli/vendors.ts";
import { host } from "../../helpers/fakes/install_host.ts";
import { expect, test } from "../../helpers/testing.ts";

const [, , , , , OPENCODE] = AGENT_CLIS;

/** A host whose npm answers `url` for `npm config get registry`, or whose ~/.npmrc names it (`via`). */
function configured(
  url: string,
  via: "npm" | "npmrc" = "npm",
): InstallHost["npmConfiguredRegistry"] {
  return () => ({ url, via });
}

/** What the OpenCode plan decides per host (the test below says the rule): the registry, and the child's variables over this process's. */
const OPENCODE_REGISTRY_ROWS: Array<
  [string, InstallHost, InstallerNpmRegistry, Record<string, string>]
> = [
  [
    "NPM_CONFIG_REGISTRY in the shell, ahead of npm's configuration, its slashes stripped",
    host("linux", {
      env: { NPM_CONFIG_REGISTRY: "https://shell.example.com//" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "shell", variable: "NPM_CONFIG_REGISTRY", url: "https://shell.example.com" },
    { HOME: "/home/user" },
  ],
  [
    "npm_config_registry in the shell, the second name the script reads",
    host("linux", {
      env: { npm_config_registry: "http://mirror.example.com" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "shell", variable: "npm_config_registry", url: "http://mirror.example.com" },
    { HOME: "/home/user" },
  ],
  [
    "NPM_CONFIG_REGISTRY ahead of npm_config_registry",
    host("linux", {
      env: {
        NPM_CONFIG_REGISTRY: "https://shell.example.com",
        npm_config_registry: "http://mirror.example.com",
      },
    }),
    { source: "shell", variable: "NPM_CONFIG_REGISTRY", url: "https://shell.example.com" },
    { HOME: "/home/user" },
  ],
  [
    "an empty NPM_CONFIG_REGISTRY is unset, as the script's colon-dash default reads it",
    host("linux", {
      env: { NPM_CONFIG_REGISTRY: "" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "configured", via: "npm", url: "https://npm.example.com" },
    { HOME: "/home/user", NPM_CONFIG_REGISTRY: "https://npm.example.com" },
  ],
  [
    "a shell value that is no http(s) URL is the script's default, the variable named as ignored",
    host("linux", {
      env: { NPM_CONFIG_REGISTRY: "npm.example.com" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "default", ignored: "NPM_CONFIG_REGISTRY", url: "https://registry.npmjs.org" },
    { HOME: "/home/user" },
  ],
  [
    "a shell value with a leading space is no URL to the script either, so it is not trimmed",
    host("linux", { env: { NPM_CONFIG_REGISTRY: " https://shell.example.com/" } }),
    { source: "default", ignored: "NPM_CONFIG_REGISTRY", url: "https://registry.npmjs.org" },
    { HOME: "/home/user" },
  ],
  [
    "npm's configured registry, handed as NPM_CONFIG_REGISTRY",
    host("linux", { npmConfiguredRegistry: configured("https://npm.example.com/") }),
    { source: "configured", via: "npm", url: "https://npm.example.com" },
    { HOME: "/home/user", NPM_CONFIG_REGISTRY: "https://npm.example.com" },
  ],
  [
    "~/.npmrc's registry, with npm answering none",
    host("linux", { npmConfiguredRegistry: configured("https://npmrc.example.com/", "npmrc") }),
    { source: "configured", via: "npmrc", url: "https://npmrc.example.com" },
    { HOME: "/home/user", NPM_CONFIG_REGISTRY: "https://npmrc.example.com" },
  ],
  [
    "nothing named or configured is the script's default, with nothing handed over",
    host("darwin"),
    { source: "default", ignored: null, url: "https://registry.npmjs.org" },
    { HOME: "/home/user" },
  ],
  [
    "Windows: the same rule, over USERPROFILE",
    host("win32", { npmConfiguredRegistry: configured("https://npm.example.com/") }),
    { source: "configured", via: "npm", url: "https://npm.example.com" },
    { USERPROFILE: "C:\\Users\\user", NPM_CONFIG_REGISTRY: "https://npm.example.com" },
  ],
];

/** The two narration arms whose URL the user did not type, each over a hand-written registry with a credential in it, and the line the run prints. */
const REGISTRY_EVIDENCE_ROWS: Array<[InstallerNpmRegistry, string]> = [
  [
    {
      source: "shell",
      variable: "npm_config_registry",
      url: "https://example-user:secret@shell.example.com/npm",
    },
    "downloads from https://shell.example.com/npm, the npm registry npm_config_registry names in this shell",
  ],
  [
    { source: "configured", via: "npmrc", url: "https://example-user:secret@npmrc.example.com" },
    "downloads from https://npmrc.example.com/, the npm registry ~/.npmrc names (npm answered none), handed to it as NPM_CONFIG_REGISTRY",
  ],
];

/** The URL the cooldown's build check asks for version 2.4.4 on `at`: the tarball the installer would download. */
function buildCheckUrl(at: InstallHost): string[] {
  return VENDORS.opencode.releases.artifacts("2.4.4", at).urls;
}

test("the OpenCode plan hands its installer the shell's registry variable as it is, else npm's configured registry as NPM_CONFIG_REGISTRY in the child's env, else nothing; the build check and the Windows steps take the same", () => {
  for (const [name, at, registry, env] of OPENCODE_REGISTRY_ROWS) {
    const plan = planCliInstall(OPENCODE, null, at, false);
    if (plan.kind !== "run") throw new Error(`${name}: the OpenCode plan runs on every host`);
    const command = plan.command;
    expect({ registry: command.registry, env: command.env }, name).toEqual({ registry, env });
    // The Windows steps build the download from the variable the plan hands over, never from a
    // registry spelled into the line.
    if (at.platform === "win32") {
      expect(command.line, name).toContain("$r = $env:NPM_CONFIG_REGISTRY");
      expect(/-Uri \(([^)]*)\)/.exec(command.line)?.[1], name).toMatch(/^\$r \+ /);
    }
  }

  const npm = configured("https://npm.example.com/");
  expect(buildCheckUrl(host("linux", { npmConfiguredRegistry: npm }))).toEqual([
    "https://npm.example.com/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz",
  ]);
  expect(buildCheckUrl(host("win32", { npmConfiguredRegistry: npm }))).toEqual([
    "https://npm.example.com/@opencode/cli-windows-x64/-/cli-windows-x64-2.4.4.tgz",
  ]);
  expect(buildCheckUrl(host("linux", { env: { NPM_CONFIG_REGISTRY: "npm.example.com" } }))).toEqual(
    ["https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz"],
  );
});

// A registry URL can carry a credential (an npmrc may hold `https://user:secret@host/`), and the
// narration is printed where anyone may read it: the destination alone survives, as displayUrl
// shows one (https://url.spec.whatwg.org/: origin and pathname carry no userinfo).
test("registryEvidence prints the registry's destination and never a credential its URL carries", () => {
  for (const [registry, line] of REGISTRY_EVIDENCE_ROWS) {
    expect(registryEvidence(registry), registry.source).toEqual([line]);
  }
});
