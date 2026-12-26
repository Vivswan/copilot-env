// The env vars the spawn sets and the preload shims read. The import-free shims (the four
// biome.local.jsonc names) re-declare their keys as literals, since a runtime import would drag
// CLI modules into the daemon, and test/proxy/daemon/daemon_env.test.ts pins the pairs; the other
// shims import the constants from here.

/** token_argv_preload.ts splices it onto process.argv as `--github-token`: the secret stays off the command line. */
export const DAEMON_GH_TOKEN_ENV = "COPILOT_ENV_DAEMON_GH_TOKEN";

/** client_headers_preload.ts reads it (daemonClientHeaders); not a secret, so plain env, no argv splice. */
export const DAEMON_CLIENT_HEADERS_ENV = "COPILOT_ENV_DAEMON_CLIENT_HEADERS";

/** copilot_host_preload.ts rewrites the daemon's learned `endpoints.api` to it: proxy and Direct share one host. */
export const DAEMON_COPILOT_HOST_ENV = "COPILOT_ENV_DAEMON_COPILOT_HOST";

/** "1"/"0" on EVERY spawn: DaemonPolicy.releasesPortOnStop, carried so the idle watchdog never re-derives it. */
export const DAEMON_KEEP_PORT_ENV = "COPILOT_ENV_DAEMON_KEEP_PORT";
