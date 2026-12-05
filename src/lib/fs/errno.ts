// The errno predicates every reader shares and the one error class the seam's staged writers
// throw, with no facade dependency, so the facade and the disk side can import them.
import { isRecord } from "../text/json.ts";
import { sleepSync } from "../time/time.ts";

export function isEnoent(e: unknown): boolean {
  return isRecord(e) && e.code === "ENOENT";
}

/** ENOTDIR is what a lookup under a non-directory parent produces; callers read both as "nothing
 *  there". */
export function isEnoentOrNotdir(e: unknown): boolean {
  return isRecord(e) && (e.code === "ENOENT" || e.code === "ENOTDIR");
}

/** Windows' answer while another process holds the file open: the daemon, antivirus, an indexer. */
const OPEN_HANDLE_REFUSAL_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

export function isOpenHandleRefusal(e: unknown): boolean {
  return isRecord(e) && typeof e.code === "string" && OPEN_HANDLE_REFUSAL_CODES.has(e.code);
}

/** A POSIX rename or unlink over an open file always succeeds; Windows transiently refuses it while
 *  another process holds the handle (a scanner on a just-released lock marker, say), so `op` gets a
 *  few more chances there. */
export function retryOpenHandleRefusal(op: () => void, attempts = 5): void {
  for (let i = 0; ; i++) {
    try {
      op();
      return;
    } catch (err) {
      if (i >= attempts || !isOpenHandleRefusal(err)) throw err;
      sleepSync(50);
    }
  }
}

/** A staged write's rename over a live file was refused (Windows, the file held open): the live
 *  file is untouched, the staged copy dropped where removal succeeded, a leftover reported. Thrown
 *  by disk.ts and mirrored by overlay.ts; the one failure a caller may answer with a direct
 *  write (the installer's launcher shims), every other failure propagates as itself. */
export class RenameRefusedError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`rename over ${path} refused (the file is held open)`, { cause });
    this.name = "RenameRefusedError";
  }
}
