// Loaded into the daemon by launchDaemon (src/proxy/spawn.ts) only when the `daemon.auto-start`
// key is on. Only the daemon loads this entry; tests import idle_watchdog.ts.
import { armIdleWatchdog } from "../daemon/idle_watchdog.ts";

armIdleWatchdog();
