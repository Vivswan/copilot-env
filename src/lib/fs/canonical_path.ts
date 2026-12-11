// A comparison key for a path, what a ledger claim and a managed-home test name a file by: the
// deepest existing ancestor through realpath, the rest lexically, then folded.
import { resolve } from "node:path";
import * as fs from "./facade.ts";
import { underRealAncestor } from "./real_ancestor.ts";
import { foldPath } from "./report_write.ts";

/** One path as the filesystem reaches it: resolved against the cwd, spelled under its real
 *  ancestor (underRealAncestor, the facade's probes), then folded as the platform compares paths
 *  (foldPath). The claim paths and the managed-home comparison share it, so a spelling through an
 *  alias, a `..`, or another case is the same file. A realpath the OS refuses falls back to the
 *  folded spelling. */
export function canonicalPath(path: string): string {
  try {
    return foldPath(underRealAncestor(resolve(path), fs));
  } catch {
    return foldPath(path);
  }
}
