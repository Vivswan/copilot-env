// Fake copilot-api proxy for CI / local lifecycle testing.
//
// Spawned by the daemon launcher (src/proxy/spawn.ts) in place of the real
// proxy when COPILOT_API_ENTRY points here. It binds the requested port,
// answers the admin endpoints that `start` calls (so model-alias sync succeeds
// with an empty catalog), prints the exact "Listening on:" marker that `start`
// waits for in the daemon log, and stays alive until killed -- exercising
// start -> wait-for-listen -> stop without GitHub Copilot auth. Invoked as:
// bun run copilot-api.mjs start --port N
// The "Runtime:" line is the installer smoke's proof (.github/scripts/installer-smoke.ts) that a
// compiled install spawns the daemon from the binary itself.
//
// The filename MUST have a basename starting with "copilot-api": isCopilotApiPid
// (src/proxy/process_scan.ts) matches the daemon signature -- a runtime process whose entry token
// carries a copilot-api path segment, immediately followed by `start` -- so `stop`
// only recognizes (and signals) this process when its launch path reads as that
// entry. Do not rename it to something without the "copilot-api" prefix.
import { createServer } from "node:http";
import { parseArgs } from "node:util";

// Non-strict with positionals, as the real proxy's parser takes them: `start` and `--verbose` pass.
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { port: { type: "string" } },
  allowPositionals: true,
  strict: false,
});
const port = values.port === undefined ? 4141 : Number(values.port);

function json(res, status, obj) {
  // The real copilot-api stamps every response with an x-trace-id header;
  // `agent health` uses it as the proxy-identity marker, so the fake must too.
  res.writeHead(status, { "content-type": "application/json", "x-trace-id": "copilot-api-fake" });
  res.end(JSON.stringify(obj));
}

const server = createServer((req, res) => {
  const path = (req.url || "").split("?")[0];
  if (path === "/models" || path === "/v1/models") {
    json(res, 200, { data: [] }); // empty catalog -> no aliases to sync
  } else if (path === "/admin/config/model-mappings") {
    json(res, 200, { modelMappings: {} }); // GET (read) and POST (write) both OK
  } else {
    json(res, 200, {});
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Runtime: ${process.execPath}`);
  // src/proxy/launch.ts detects readiness by grepping the daemon log for this substring.
  console.log(`Listening on: http://127.0.0.1:${port}`);
});

// Exit cleanly when `copilot-api stop` sends SIGTERM.
process.on("SIGTERM", () => process.exit(0));
