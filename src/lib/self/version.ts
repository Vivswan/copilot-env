import pkg from "../../../package.json" with { type: "json" };

/** Statically imported so the compile step embeds the manifest in the binary. */
export function packageVersion(): string {
  return typeof pkg.version === "string" ? pkg.version : "0.0.0";
}
