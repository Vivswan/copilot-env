// Every spelling of a path under its deepest existing ancestor goes through this file: the
// comparison key (canonical_path.ts), the install planners' write paths (harness/cli/vendors.ts),
// the self-install target guard (install/installer.ts), the overlay's Windows realpath
// (overlay.ts), and the usage profiler's target (scripts/usage/profile.ts). A caller injects its
// probes, an exists probe of its own or the realpath-succeeds probe (realpathProbes), and its
// path flavour, and keeps only its own step.
import nodePath from "node:path";

/** What the walk asks of a filesystem view: whether an ancestor is there, and its real spelling. */
interface PathProbes {
  exists(path: string): boolean;
  realpath(path: string): string;
}

/** The probes of a view with no existence test of its own: an ancestor is there when `realpath`
 *  resolves it (the disk under the overlay's Windows spelling, a script's node:fs). */
export function realpathProbes(realpath: (path: string) => string): PathProbes {
  const exists = (path: string): boolean => {
    try {
      realpath(path);
      return true;
    } catch {
      return false;
    }
  };

  return { exists, realpath };
}

/** `path` spelled under the realpath of its deepest existing ancestor (`probes.exists` on the way
 *  up, `probes.realpath` once), the missing tail rejoined lexically by `paths` (the platform's
 *  unless given): a symlinked home names the home whether the file exists yet or not. A leaf the
 *  probe calls absent is climbed past; the root is asked of realpath all the same, so an absent
 *  root throws (ENOENT). */
export function underRealAncestor(
  path: string,
  probes: PathProbes,
  paths: typeof nodePath = nodePath,
): string {
  const tail: string[] = [];
  let ancestor = path;
  while (!probes.exists(ancestor) && paths.dirname(ancestor) !== ancestor) {
    tail.unshift(paths.basename(ancestor));
    ancestor = paths.dirname(ancestor);
  }

  return paths.join(probes.realpath(ancestor), ...tail);
}
