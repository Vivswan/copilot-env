import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import * as fs from "../../../src/lib/fs/facade.ts";
import {
  deferWriteReports,
  flushWriteReports,
  hideWritesUnder,
  reportDisclosedWrite,
  reportValueWrite,
} from "../../../src/lib/fs/report_write.ts";
import { JsonStore } from "../../../src/store/json_store.ts";
import { CopilotApiPaths, resolveRootHome } from "../../../src/store/paths.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import {
  CHILD_VALUES,
  childValuesEnv,
  importSpecifier,
  ROOT,
  runScript,
} from "../../helpers/run.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

/** Taken at load; the case that moves the homes restores through it. */
const restoreEnv = envSnapshot();

/** The module under test, by path: the child programs import it as source. */
const SEAM = join(ROOT, "src", "lib", "fs", "report_write.ts");

/** The facade the child writes through, so the reports come from the real seam. */
const FACADE = join(ROOT, "src", "lib", "fs", "facade.ts");

/** An mtime a write would move, so the unchanged case proves the write was skipped. */
const OLD_MTIME = new Date("2020-01-01T00:00:00Z");

// The seam's contract is per PROCESS (dedup, stderr-only, immune to the consola level),
// so it is pinned from outside: one child runs every kind and the parent reads what
// reached which stream.
test("every kind prints once per process, on stderr only, and a delete re-arms the path", () => {
  const dir = tempDir("copilot-report-");
  try {
    mkdirSync(join(dir, "occupied"));
    const script = join(dir, "worker.ts");
    writeFileSync(
      script,
      [
        `import { join } from "node:path";`,
        `import { reportWrite } from ${importSpecifier(SEAM)};`,
        `import * as fs from ${importSpecifier(FACADE)};`,
        `const write = (p, text, detail) => fs.writeText(p, text, { atomic: false, detail });`,
        `const remove = (p, detail) => fs.rm(p, { force: true, detail });`,
        `const dir = ${CHILD_VALUES}.dir;`,
        `const a = join(dir, "a.txt");`,
        `write(a, "1");`, // created
        `write(a, "2");`, // a rewrite of a path already announced: silent
        `reportWrite("rewritten", a);`, // silent too
        `remove(a);`, // deleted
        `remove(a);`, // absent: nothing happened, nothing said
        `write(a, "3");`, // re-created after the delete: announced again
        `remove(a);`, // and the second delete is a new epoch too
        `const b = join(dir, "b.txt");`,
        `write(b, "");`,
        `fs.rename(b, join(dir, "c.txt"));`, // moved
        // A directory target: on Windows only a junction needs no privilege, and a
        // junction is removed like a directory.
        `const target = join(dir, "target"); fs.mkdir(target);`,
        // A write refused by the OS (the path is a directory) changed nothing: no line. The
        // directory is one the seam never saw, so dedup cannot be what keeps it quiet.
        `try { write(join(dir, "occupied"), "x"); } catch { /* EISDIR / EPERM */ }`,
        `const type = process.platform === "win32" ? "junction" : undefined;`,
        `const unlink = process.platform === "win32" ? fs.rmdir : remove;`,
        `const link = join(dir, "link");`,
        `fs.symlink(target, link, type);`, // linked
        `fs.symlink(target, link + "2", type); unlink(link); fs.symlink(target, link, type);`,
        // A writer's meaning rides as the line's detail; mkdir's lands on the leaf only.
        `const d = join(dir, "d.txt");`,
        `write(d, "", "why it was written");`,
        `fs.mkdir(join(dir, "n", "leaf"), { detail: "leaf only" });`,
        `remove(d, "why it went");`,
        `console.log("stdout-untouched");`,
      ].join("\n"),
    );
    // CONSOLA_LEVEL 0 silences every consola logger: the report lines must not be.
    const result = runScript(script, [], {
      env: { ...process.env, ...childValuesEnv({ dir }), CONSOLA_LEVEL: "0" },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("stdout-untouched\n");
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    const link = join(dir, "link");
    const target = join(dir, "target");
    // Deno's own permissions-config notice is the one line on stderr that is not ours.
    const ours = result.stderr.split("\n").filter((l) => !l.includes("Permissions in the config"));
    expect(ours).toEqual([
      `created -> ${a}`,
      `deleted -> ${a}`,
      `created -> ${a}`,
      `deleted -> ${a}`,
      `created -> ${b}`,
      `moved -> ${join(dir, "c.txt")} (from ${b})`,
      `created -> ${target}`,
      `linked -> ${link} (to ${target})`,
      `linked -> ${link}2 (to ${target})`,
      `deleted -> ${link}`,
      `linked -> ${link} (to ${target})`,
      `created -> ${join(dir, "d.txt")} (why it was written)`,
      `created -> ${join(dir, "n")}`,
      `created -> ${join(dir, "n", "leaf")} (leaf only)`,
      `deleted -> ${join(dir, "d.txt")} (why it went)`,
      "",
    ]);
  } finally {
    removeDir(dir);
  }
});

interface ContractCase {
  name: string;
  skip?: boolean;
  setup?: (dir: string) => void;
  run: (dir: string) => void;
  lines: (dir: string) => string[];
}

const CONTRACTS: ContractCase[] = [
  {
    name: "an atomic write whose temp path is occupied by a directory changes nothing: silent",
    setup: (dir) => mkdirSync(join(dir, `target.tmp.${process.pid}`)),
    run: (dir) => {
      expect(() => fs.writeText(join(dir, "target"), "x")).toThrow();
    },
    lines: () => [],
  },
  {
    name: "a stale permissive temp under this pid never publishes its old mode",
    skip: process.platform === "win32",
    setup: (dir) => writeFileSync(join(dir, `secret.tmp.${process.pid}`), "old", { mode: 0o644 }),
    run: (dir) => {
      fs.writeText(join(dir, "secret"), "new", { mode: 0o600 });
      expect(statSync(join(dir, "secret")).mode & 0o777).toBe(0o600);
    },
    lines: (dir) => [
      `deleted -> ${join(dir, `secret.tmp.${process.pid}`)} (stale temp file)`,
      `created -> ${join(dir, "secret")}`,
    ],
  },
  {
    name: "a stale staging file at the link's staging path is named before the link lands",
    // Creating a symlink needs a privilege Windows does not grant by default.
    skip: process.platform === "win32",
    setup: (dir) =>
      writeFileSync(join(dir, `.current-next-${process.pid}`), "left by a crashed run"),
    run: (dir) => {
      fs.atomicSymlink("versions/v1", join(dir, "current"));
      expect(readlinkSync(join(dir, "current"))).toBe("versions/v1");
    },
    lines: (dir) => [
      `deleted -> ${join(dir, `.current-next-${process.pid}`)} (stale staging file)`,
      `linked -> ${join(dir, "current")} (to versions/v1)`,
    ],
  },
  // A byte-identical re-render of Claude's settings-<name>.json read as `rewritten` on 2026-12-11:
  // the in-place write landed the same bytes and the ledger judged by the file's existence.
  {
    name: "an in-place write of the bytes a file already holds is not written: unchanged, and the mtime stands",
    setup: (dir) => {
      writeFileSync(join(dir, "same.json"), "{}\n");
      utimesSync(join(dir, "same.json"), OLD_MTIME, OLD_MTIME);
    },
    run: (dir) => {
      fs.writeText(join(dir, "same.json"), "{}\n", { atomic: false, detail: "the same bytes" });
      expect(statSync(join(dir, "same.json")).mtimeMs).toBe(OLD_MTIME.getTime());
    },
    lines: (dir) => [`unchanged -> ${join(dir, "same.json")} (the same bytes)`],
  },
  {
    name: "the same bytes under another mode are a rewrite, as the dry run plans one",
    skip: process.platform === "win32",
    // chmod after the create: the requested mode is subject to the umask, the chmod is not.
    setup: (dir) => {
      writeFileSync(join(dir, "mode.txt"), "x");
      chmodSync(join(dir, "mode.txt"), 0o644);
    },
    run: (dir) => {
      fs.writeText(join(dir, "mode.txt"), "x", { atomic: false, mode: 0o600 });
      expect(statSync(join(dir, "mode.txt")).mode & 0o777).toBe(0o600);
    },
    lines: (dir) => [`rewritten -> ${join(dir, "mode.txt")}`],
  },
  {
    name: "on Windows, the same bytes asked for a mode the platform folds to the file's own are unchanged, as the dry run plans them",
    skip: process.platform !== "win32",
    setup: (dir) => writeFileSync(join(dir, "folded.txt"), "x"),
    run: (dir) => fs.writeText(join(dir, "folded.txt"), "x", { atomic: false, mode: 0o600 }),
    lines: (dir) => [`unchanged -> ${join(dir, "folded.txt")}`],
  },
];

// A disclosure speaks for an installer's write, one line each as the dry run's plan prints one
// row: the per-path dedup swallowed the second and third installer's append to ~/.bashrc on a
// live `agent shell clis` while the dry run named all three (2026-12-11). A registry value is no
// path: resolved against cwd it could fall under a home and vanish, so it takes the value road.
test("a disclosed write prints per disclosure, before and after the seam's own write of that path, which prints too, and a value write (the Windows User PATH) prints each time, as rewritten, whatever the cwd", () => {
  let dir = tempDir("copilot-report-");
  try {
    const rc = join(dir, ".bashrc");
    deferWriteReports();
    reportDisclosedWrite("created", rc, "a PATH block it appends, by the Codex CLI installer");
    reportDisclosedWrite("rewritten", rc, "a PATH line it appends, by the OpenCode CLI installer");
    fs.writeText(rc, "", { atomic: false, detail: "shell integration wired" });
    reportDisclosedWrite(
      "rewritten",
      rc,
      "a PATH line it appends, by the Antigravity CLI installer",
    );
    reportValueWrite("HKCU\\Environment\\Path", "the User PATH, by the Codex CLI installer");
    reportValueWrite("HKCU\\Environment\\Path", "the User PATH, by the Grok CLI installer");
    expect(flushWriteReports()).toEqual([
      `created -> ${rc} (a PATH block it appends, by the Codex CLI installer)`,
      `rewritten -> ${rc} (a PATH line it appends, by the OpenCode CLI installer)`,
      `created -> ${rc} (shell integration wired)`,
      `rewritten -> ${rc} (a PATH line it appends, by the Antigravity CLI installer)`,
      "rewritten -> HKCU\\Environment\\Path (the User PATH, by the Codex CLI installer)",
      "rewritten -> HKCU\\Environment\\Path (the User PATH, by the Grok CLI installer)",
    ]);
  } finally {
    dir = removeDir(dir);
  }
});

test("the seam's write contracts: a transient's cleanup names only a proven change, the same bytes in place are not written", () => {
  for (const c of CONTRACTS) {
    if (c.skip) continue;
    const dir = tempDir("copilot-report-");
    try {
      c.setup?.(dir);
      deferWriteReports();
      c.run(dir);
      expect(flushWriteReports(), c.name).toEqual(c.lines(dir));
    } finally {
      removeDir(dir);
    }
  }
});

test("scratch dirs are silent, and deferred reports come out at the flush in order", () => {
  const dir = tempDir("copilot-report-");
  try {
    deferWriteReports();
    const scratch = fs.scratchDir(join(dir, "scratch-"));
    fs.writeText(join(scratch, "probe.json"), "{}", { atomic: false });
    fs.removeScratchDir(scratch);
    // A root this process never minted is not scratch: refused, never removed silently.
    expect(() => fs.removeScratchDir(join(dir, "permanent") as fs.ScratchDir)).toThrow(
      "not a scratch dir",
    );
    const kept = join(dir, "kept.txt");
    fs.writeText(kept, "", { atomic: false });
    expect(flushWriteReports()).toEqual([`created -> ${kept}`]);
    expect(flushWriteReports()).toEqual([]);

    // Deferred and never flushed by hand (the launch path): the lines reach stderr at
    // process exit, after everything else the process printed.
    const script = join(dir, "deferred.ts");
    writeFileSync(
      script,
      [
        `import { join } from "node:path";`,
        `import { deferWriteReports } from ${importSpecifier(SEAM)};`,
        `import { writeText } from ${importSpecifier(FACADE)};`,
        `deferWriteReports();`,
        `writeText(join(${CHILD_VALUES}.dir, "late.txt"), "", { atomic: false });`,
        `console.error("before-exit");`,
      ].join("\n"),
    );
    const result = runScript(script, [], {
      env: { ...process.env, ...childValuesEnv({ dir }), CONSOLA_LEVEL: "0" },
    });
    expect(result.exitCode).toBe(0);
    const ours = result.stderr.split("\n").filter((l) => !l.includes("Permissions in the config"));
    expect(ours).toEqual(["before-exit", `created -> ${join(dir, "late.txt")}`, ""]);
  } finally {
    removeDir(dir);
  }
});

test("a real store update into a fresh data home names the home and its parents, and nothing inside", () => {
  const dir = tempDir("copilot-report-fresh-");
  const restore = envSnapshot();
  try {
    const rootHome = join(dir, "nested", "deeper", "copilot-env");
    process.env.COPILOT_API_HOME = rootHome;
    delete process.env.COPILOT_ENV_ROOT_HOME;
    const paths = new CopilotApiPaths();
    deferWriteReports();
    // The lock sidecar's directory is made first (inside the home: silent), then the store.
    new JsonStore(paths.stateStoreFile, paths.stateStoreLock).update((d) => {
      d.global = { "daemon.port": 4141 };
    });
    expect(flushWriteReports()).toEqual([
      `created -> ${join(dir, "nested")}`,
      `created -> ${join(dir, "nested", "deeper")}`,
      `created -> ${rootHome}`,
    ]);
    expect(JSON.parse(readFileSync(paths.stateStoreFile, "utf8"))).toEqual({
      global: { "daemon.port": 4141 },
    });
  } finally {
    restore();
    removeDir(dir);
  }
});

test("writes inside copilot-env's own homes print nothing; the same write outside does", () => {
  const { dir: home, proxyHome } = isolateAgentHomes("copilot-report-scope-");
  try {
    const rootHome = resolveRootHome();
    expect(rootHome).toBe(proxyHome);
    deferWriteReports();
    // The home itself is a path the user sees appear: named.
    fs.mkdir(rootHome);
    // Inside it: a store, a lock sidecar's directory, a profile home -- bookkeeping.
    fs.writeText(join(rootHome, "state.json"), "{}", { atomic: false });
    fs.mkdir(join(rootHome, "profiles", "work"));
    const codexConfig = join(home, ".codex", "config.toml");
    fs.mkdir(join(home, ".codex"));
    fs.writeText(codexConfig, "", { atomic: false });
    expect(flushWriteReports()).toEqual([
      `created -> ${rootHome}`,
      `created -> ${join(home, ".codex")}`,
      `created -> ${codexConfig}`,
    ]);
    // A home nested inside another (the data home under the install root) still prints
    // itself: a root is never a descendant, whatever it sits under.
    const nested = join(rootHome, "data");
    hideWritesUnder(() => nested);
    deferWriteReports();
    fs.mkdir(nested);
    fs.writeText(join(nested, "store.json"), "{}", { atomic: false });
    expect(flushWriteReports()).toEqual([`created -> ${nested}`]);
    // A registered home spelled with a trailing separator hides its descendants all the
    // same (the shape a filesystem root resolves to).
    hideWritesUnder(() => `${join(home, "hidden")}${sep}`);
    deferWriteReports();
    fs.mkdir(join(home, "hidden", "inner"));
    expect(flushWriteReports()).toEqual([`created -> ${join(home, "hidden")}`]);
    // On POSIX a trailing backslash is part of the name, never a separator: a home named
    // `keep\` hides nothing under its sibling `keep`.
    if (process.platform !== "win32") {
      hideWritesUnder(() => join(home, "keep\\"));
      deferWriteReports();
      fs.mkdir(join(home, "keep", "inner"));
      expect(flushWriteReports()).toEqual([
        `created -> ${join(home, "keep")}`,
        `created -> ${join(home, "keep", "inner")}`,
      ]);
    }
  } finally {
    restoreEnv();
    removeDir(home);
  }
});
