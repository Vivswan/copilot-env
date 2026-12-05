// The proxy's API keys: minted once under the store's lock and read back silently.
import { afterEach } from "bun:test";
import { join } from "node:path";
import { ProxyConfig } from "../../src/proxy/proxy_config.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";

let dir = "";
afterEach(() => {
  dir = removeDir(dir);
});

interface Auth {
  adminApiKey: string;
  apiKeys: string[];
}

test("ensureApiKey and ensureAdminApiKey each generate a 64-hex key once, stable across calls, distinct from each other, landing under auth", () => {
  dir = tempDir("copilot-config-");
  const cfg = new ProxyConfig(join(dir, "config.json"));
  // Admin first: its write lands on an auth object with no apiKeys yet.
  const keys: { name: string; ensure: () => string; landed: (auth: Auth) => string }[] = [
    { name: "admin", ensure: () => cfg.ensureAdminApiKey(), landed: (auth) => auth.adminApiKey },
    { name: "api", ensure: () => cfg.ensureApiKey(), landed: (auth) => auth.apiKeys[0] as string },
  ];
  const minted: string[] = [];
  for (const key of keys) {
    const first = key.ensure();
    expect(first, key.name).toMatch(/^[0-9a-f]{64}$/);
    expect(key.ensure(), key.name).toBe(first);
    expect(key.landed(cfg.load().auth as Auth), key.name).toBe(first);
    minted.push(first);
  }
  expect(new Set(minted).size).toBe(keys.length);
  // Neither generation clobbered the other's key.
  expect(keys.map((key) => key.landed(cfg.load().auth as Auth))).toEqual(minted);
});
