// The first daemon shim launchDaemon (src/proxy/spawn.ts) loads, so the lock is taken
// before anything else touches the home. Only the daemon loads this entry; tests import
// daemon_lock.ts.
//
// The throw aborts the launch before the proxy serves; the message lands in the daemon log the
// start pipeline tails on failure.

import { resolveHome } from "../../store/paths.ts";
import { acquireDaemonLockForLife, daemonLockPath } from "../daemon/daemon_lock.ts";

const home = resolveHome();
if (!acquireDaemonLockForLife(home)) {
  throw new Error(
    `another process holds ${daemonLockPath(home)}; refusing to run two daemons in one home`,
  );
}
