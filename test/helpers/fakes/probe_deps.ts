// The health probe's I/O seams answered offline: no proxy reach, no pid scan, no gh spawn, so a
// gatherFacts run reads the files and the store alone and stays deterministic on any runner.
import type { ProbeDeps } from "../../../src/health/probe_deps.ts";

/** The offline overrides, `extra` laid over them. */
export function offlineProbeDeps(extra: Partial<ProbeDeps> = {}): Partial<ProbeDeps> {
  return {
    reach: async () => false,
    proxyIdentity: async () => null,
    classifyTrackedPid: async () => "no" as const,
    directAuth: () => Promise.resolve({ kind: "absent", command: null }),
    ghActiveLogin: () => Promise.resolve(null),
    ...extra,
  };
}
