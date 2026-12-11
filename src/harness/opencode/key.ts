// The credential value OpenCode's managed entry names by `{file:<path>}` in `settings.apiKey`,
// rendered by the write owner (config.ts) into a key file of copilot-env's own and read back by
// the start, health, and the inspector, which resolve nothing and request nothing. OpenCode 2.5.1
// has no command slot, a literal `apiKey` would bake the value into the user's opencode.json, and
// `{env:}` is read once by the shared background service (its first start's environment), while
// `{file:}` is read at every config load, service alive or not (observed 2026-12-10).
import { dirname, resolve } from "node:path";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { RenderingRead } from "../wiring/rendering.ts";
import { opencodeKeyPath } from "./paths.ts";

/** The key file three-way, as the inspector and the readers classify it. */
export type OpencodeKeyRead =
  | { kind: "key"; token: string }
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "unreadable" };

/** The spelling of a key file's path inside a `{file:}` reference: absolute, so OpenCode resolves
 *  it from no config dir, with forward slashes, which OpenCode's path resolution takes on every
 *  platform and which the JSON text carries unescaped (a backslash would be doubled in the file
 *  and read raw by OpenCode's substitution). */
export function keyFileReference(path: string): string {
  return resolve(path).split("\\").join("/");
}

/** `{file:<path>}` as OpenCode's config substitutes it: the file's content, trimmed, at config load. */
export function fileReference(path: string): string {
  return `{file:${keyFileReference(path)}}`;
}

/** The `Authorization` value a messages-wire model carries on Direct: the bearer form of the same
 *  reference (OpenCode substitutes `{file:}` anywhere in the text, a header value included). */
export function bearerReference(path: string): string {
  return `Bearer ${fileReference(path)}`;
}

/** The path a `{file:<path>}` reference names, or null for any other `apiKey` shape (a literal, `{env:}`). */
export function referencedFile(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^\{file:([^}]+)\}$/.exec(value);
  return match?.[1] ?? null;
}

/** A read that holds one token (OpenCode trims the content) is the key; an empty file, or one
 *  with whitespace inside the value, is malformed (OpenCode would send no or a broken bearer); an
 *  unreadable file stays unreadable. */
function parseKeyRead(read: TextReadResult): OpencodeKeyRead {
  if (read.kind === "unreadable") return { kind: "unreadable" };
  if (read.kind === "absent") return { kind: "absent" };
  const token = read.text.trim();
  return token === "" || /\s/.test(token) ? { kind: "malformed" } : { kind: "key", token };
}

/** The key file for `profile`, read through the facade (a dry run's plan answers). */
export function readOpencodeKey(profile: Profile): OpencodeKeyRead {
  return parseKeyRead(fs.readTextResult(opencodeKeyPath(profile)));
}

/** Owner-only, as the store files are: the raw value, one line. A dry run prints the verdict alone. */
export function writeOpencodeKey(profile: Profile, token: string): void {
  const path = opencodeKeyPath(profile);
  fs.mkdir(dirname(path));
  fs.writeText(path, `${token}\n`, { mode: 0o600, secret: true });
}

/** The key read in the shape the shared write report takes (reportRendering), the token as its one field. */
export function keyAsRendering(read: OpencodeKeyRead): RenderingRead<{ token: string }> {
  return read.kind === "key" ? { kind: "env", env: { token: read.token } } : read;
}

type Profile = import("../../store/profile.ts").Profile;
