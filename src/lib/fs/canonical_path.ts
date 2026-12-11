// A comparison key for a path, what a ledger claim and a managed-home test name a file by: the
// deepest existing ancestor through realpath, the rest lexically, then folded.
import { basename, dirname, join, resolve } from "node:path";
import * as fs from "./facade.ts";
import { foldPath } from "./report_write.ts";

/** One path as the filesystem reaches it: the deepest existing ancestor through realpath (a
 *  symlink alias of a home names the home), the rest lexically, then folded as the platform
 *  compares paths (foldPath). The claim paths and the managed-home comparison share it, so a
 *  spelling through an alias, a `..`, or another case is the same file. A realpath the OS refuses
 *  falls back to the folded spelling. */
export function canonicalPath(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  while (!fs.exists(head)) {
    const parent = dirname(head);
    if (parent === head) return foldPath(path);
    tail.unshift(basename(head));
    head = parent;
  }
  try {
    return foldPath(join(fs.realpath(head), ...tail));
  } catch {
    return foldPath(path);
  }
}
