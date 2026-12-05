// The float's home under the root home: the record, the install tree the daemon runs from, the
// stage and retired trees a swap moves through, bun's caches, and the manifests written there.
import { join } from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import * as fs from "../../lib/fs/facade.ts";
import { stringifyToml } from "../../lib/text/toml.ts";
import { resolveRootHome } from "../../store/paths.ts";
import { DAEMON_SHIM_DEPENDENCIES } from "./shims.ts";
import { PROXY_PACKAGE_NAME } from "./version.ts";

/** The float's home, `<rootHome>/proxy/`: the record, and the install tree the daemon runs from.
 *  The daemon's cwd (src/proxy/spawn.ts): bun's own discovery then finds nothing of the
 *  caller's, and a running daemon never pins the tree that a later float swaps out. */
export function proxyHome(rootHome: string): string {
  return join(rootHome, "proxy");
}

/**
 * The installed tree: package.json, bunfig.toml, bun.lock, node_modules. A directory that exists
 * only because an install COMPLETED and was verified: every install is built beside it
 * (`install.next`), checked, and swapped in by rename, so no half-state ever carries this name
 * (installIntoProxyHome). `install.prev` is the tree a swap retired, removed after it.
 */
export function proxyInstallDir(rootHome: string): string {
  return join(proxyHome(rootHome), "install");
}

export function stagingDir(rootHome: string): string {
  return join(proxyHome(rootHome), "install.next");
}

export function retiredDir(rootHome: string): string {
  return join(proxyHome(rootHome), "install.prev");
}

/** bun's download caches for the proxy home's installs, one per installed version (the shims-only
 *  tree under `shims`), under the root home so no float writes into the user's own `~/.bun`. A
 *  completed install prunes every other version's. */
export function proxyBunCacheDir(rootHome: string): string {
  return join(rootHome, "bun", "cache");
}

export function installCacheDir(rootHome: string, version: string | null): string {
  return join(proxyBunCacheDir(rootHome), version ?? "shims");
}

export function resolvedVersionFile(rootHome: string): string {
  return join(proxyHome(rootHome), "resolved-version.json");
}

export function proxyManifestFile(rootHome: string): string {
  return join(proxyInstallDir(rootHome), "package.json");
}

/** `bun install` writes it; it pins TRANSITIVE resolution between floats (the proxy's own ranges
 *  would otherwise re-resolve on every warm), which is why a reinstall of the tree in place copies
 *  it into the stage and runs `--frozen-lockfile` against it. */
export function proxyLockFile(rootHome: string): string {
  return join(proxyInstallDir(rootHome), "bun.lock");
}

/** The install's own bunfig: `[install] minimumReleaseAge` is how the cooldown reaches bun's
 *  resolver, and `auto = "disable"` keeps bun from fetching a missing import on its own. */
export function daemonBunfigFile(rootHome: string): string {
  return join(proxyInstallDir(rootHome), "bunfig.toml");
}

export function renderDaemonBunfig(cooldownSeconds: number): string {
  return stringifyToml({
    install: { auto: "disable", minimumReleaseAge: cooldownSeconds },
  });
}

/** `dependencies` alone: the proxy daemon's import map (renderProxyManifest) is rendered from these
 *  ranges, so a package the preload shims import at run time must be a runtime dependency. */
function packageDependencies(): Record<string, string> {
  // The import is typed from the manifest's current text; the read is of the field by name.
  const manifest = pkg as unknown as { dependencies?: Record<string, string> };
  return { ...manifest.dependencies };
}

/** The proxy home's package.json: the proxy at one EXACT version (none for a daemon whose entry
 *  is a file of its own, which still needs the shims' packages), plus the preload shims'
 *  dependencies at this build's ranges (`dependencies` is the test seam; the default is the
 *  embedded manifest's). An aliased entry (`"semver": "npm:@jsr/std__semver@^1"`) is taken as
 *  written: the alias is the name the shims import. */
export function renderProxyManifest(
  version: string | null,
  dependencies: Record<string, string> = packageDependencies(),
): string {
  const shimDependencies: Record<string, string> = {};
  for (const name of DAEMON_SHIM_DEPENDENCIES) {
    const range = dependencies[name];
    if (range === undefined) {
      throw new Error(
        `package.json does not list ${name} under dependencies, which the daemon's preload shims import`,
      );
    }
    shimDependencies[name] = range;
  }
  const manifest = {
    name: "copilot-env-proxy",
    private: true,
    dependencies: {
      ...(version === null ? {} : { [PROXY_PACKAGE_NAME]: version }),
      ...shimDependencies,
    },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function removeProxyFloatArtifacts(
  rootHome: string = resolveRootHome(),
  paths: readonly string[] = proxyFloatArtifactPaths(rootHome),
): void {
  for (const path of paths) fs.rm(path, { recursive: true, force: true });
}

/** The uninstall plan resolves this once and renders it both as the dry run and the live removal.
 */
export function proxyFloatArtifactPaths(rootHome: string): string[] {
  return [proxyBunCacheDir(rootHome), proxyHome(rootHome)].filter(
    (path) => fs.readTextResult(path).kind !== "absent",
  );
}
