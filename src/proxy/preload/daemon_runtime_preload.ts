// Loaded into the daemon by launchDaemon (src/proxy/spawn.ts) on every start: the
// observer's Bun.serve wrap is also what captures the server handle for SIGTERM and the
// idle-watchdog drain. test/proxy/daemon/inference_activity.e2e.test.ts preloads this entry the same way.
import { installTerminationHandler } from "../daemon/daemon_shutdown.ts";
import { installInferenceObserver } from "../daemon/inference_activity.ts";

installInferenceObserver();
installTerminationHandler();
