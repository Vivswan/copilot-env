import os from "node:os";

function normalizeHostnameValue(hostnameValue: string): string {
  return hostnameValue
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64)
    .replace(/[._-]+$/, "");
}

export function getSanitizedHostname(): string {
  // os.hostname() returns the FQDN on some systems; the short form matches `hostname -s`.
  const raw = os.hostname().split(".")[0] ?? "";
  return normalizeHostnameValue(raw) || "host";
}
