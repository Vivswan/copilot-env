// The one knob that turns every live lookup off: the installed CLIs' versions, the catalog probe,
// and Copilot's model catalog for a rendering. The test suite sets it, so no test depends on the
// developer's network or installed agents.

/** Any non-empty value turns the live lookups off. */
export const CI_NO_LIVE_LOOKUPS_ENV = "COPILOT_ENV_CI_NO_LIVE_LOOKUPS";

/** Off, a version reads as unavailable, a catalog probe as unverifiable, a rendering keeps its stored list. */
export function liveLookupsDisabled(): boolean {
  return Boolean(process.env[CI_NO_LIVE_LOOKUPS_ENV]);
}
