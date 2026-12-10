// The credential value grok's managed tables name by `env_key`, rendered by the write owner
// (config.ts) into the profile's env file and read back by `agent profile env`, the `gk` start,
// and health: the readers resolve nothing and request nothing. grok 1.0.106 ran its
// `[auth_provider]` command in none of the probe's five starts, and `api_key` would bake the value
// into the user's file, so the value rides here under every mode (the GitHub credential on
// Direct, the daemon's own API key on the proxy), never in config.toml.
import * as v from "valibot";
import type { Profile } from "../../store/profile.ts";
import { type RenderingRead, readRendering, writeRendering } from "../wiring/rendering.ts";
import { grokEnvPath } from "./paths.ts";

/** The variable every managed `[model.<id>]` table names by `env_key`; grok reads it at start. */
export const GROK_API_KEY_ENV = "COPILOT_ENV_GROK_API_KEY";

/** A rendering as stored and read back; an empty value is no credential (grok would send none),
 *  so it reads malformed, never as a rendering. */
const GROK_ENV_SCHEMA = v.object({ [GROK_API_KEY_ENV]: v.pipe(v.string(), v.minLength(1)) });

export type GrokEnv = v.InferOutput<typeof GROK_ENV_SCHEMA>;

export type GrokEnvRead = RenderingRead<GrokEnv>;

export function renderGrokEnv(token: string): GrokEnv {
  return { [GROK_API_KEY_ENV]: token };
}

/** The rendering stored for `profile`, three-way, through the facade. */
export function readGrokEnv(profile: Profile): GrokEnvRead {
  return readRendering(grokEnvPath(profile), GROK_ENV_SCHEMA);
}

export function writeGrokEnv(profile: Profile, env: GrokEnv): void {
  writeRendering(grokEnvPath(profile), env, [GROK_API_KEY_ENV]);
}
