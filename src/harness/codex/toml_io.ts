// The Codex config.toml save: the bearer a static-key write bakes is the secret the shared saver
// (../toml_config.ts) redacts from the write ledger's line, the file's current bearers too.
import { dottedKey, isRecord } from "../../lib/text/json.ts";
import { isTomlTable, stringifyToml } from "../../lib/text/toml.ts";
import { saveTomlConfig } from "../toml_config.ts";
import { mcpTomlEnvSecretLeaves } from "../wiring/mcp_toml_file.ts";

/** The leaf the static-key write bakes the bearer into. */
export function codexBearerLeaf(providerId: string): string {
  return `model_providers.${providerId}.http_headers.Authorization`;
}

/** The dotted keys of the authorization headers in one `http_headers` table at `path`.
 *  Case-insensitive, as HTTP reads the header name (a user's own `authorization` spelling is a
 *  bearer too). */
function bearerHeaderLeaves(headers: Record<string, unknown>, path: readonly string[]): string[] {
  return Object.keys(headers)
    .filter((header) => header.toLowerCase() === "authorization")
    .map((header) => dottedKey([...path, header]));
}

/** Every table is walked, not just the managed providers: a legacy `[profiles.<name>]` table a
 *  migration still moves carries one too. */
export function codexBearerLeaves(doc: Record<string, unknown>): string[] {
  const leaves: string[] = [];
  const walk = (value: unknown, path: readonly string[]): void => {
    if (!isTomlTable(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "http_headers" && isRecord(child)) {
        leaves.push(...bearerHeaderLeaves(child, [...path, key]));
      }
      walk(child, [...path, key]);
    }
  };
  walk(doc, []);
  return leaves;
}

/** The Codex save: the shared saver with the bearer leaves and a user's env keys on our MCP
 *  server table as its secrets. */
export function saveCodexToml(path: string, doc: Record<string, unknown>, detail?: string): void {
  const secretLeaves = (d: Record<string, unknown>): string[] => [
    ...codexBearerLeaves(d),
    ...mcpTomlEnvSecretLeaves(d),
  ];
  saveTomlConfig(path, doc, stringifyToml(doc), secretLeaves, detail);
}
