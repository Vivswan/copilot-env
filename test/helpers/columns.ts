// A message that reads its width at the render (terminalWidth over stderr, src/lib/terminal/wrap.ts)
// sees COLUMNS: the launcher pipes stderr, and preload/node_env.ts starts every test process without
// the variable, so a layout row sets it for the call alone.

/** One spelling of the width variable, so the per-call override and the preload's removal cannot drift apart. */
export const COLUMNS_ENV = "COLUMNS";

/** `fn` runs with COLUMNS set to `columns`; the variable goes back to what it was, unset included. */
export async function withColumns<T>(columns: number, fn: () => T | Promise<T>): Promise<T> {
  const saved = process.env[COLUMNS_ENV];
  process.env[COLUMNS_ENV] = String(columns);
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[COLUMNS_ENV];
    else process.env[COLUMNS_ENV] = saved;
  }
}
