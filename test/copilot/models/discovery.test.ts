import { afterEach } from "bun:test";
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import {
  discoverServableClaudeModels,
  forgetDiscoveryAnswers,
} from "../../../src/copilot/models/discovery.ts";
import { withDryRun } from "../../../src/lib/fs/dry_run.ts";
import type { Fetch } from "../../../src/lib/net/fetch.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, test } from "../../helpers/testing.ts";

// Verification verdicts persist in the shared state store, so every test isolates its own home.
const restoreEnv = envSnapshot();

afterEach(() => {
  restoreEnv();
});

function isolate(): void {
  isolateProxyHome("copilot-discovery-");
}

interface StubOptions {
  /** /models ids per identity; key "none" = no Copilot-Integration-Id header. */
  catalogs: Record<string, string[]>;

  /** The oracle 400's allowlist (absent = the oracle errors unrecognizably). */
  allowlist?: string[];

  /** Models whose 1-token /v1/messages ping returns 200. */
  servable?: string[];

  /** Models whose oversized-prompt probe returns 200 (the 1m verdict). */
  oneM?: string[];

  /** Models whose pings answer 503 (transient trouble, never a verdict). */
  transient?: string[];

  /** Models whose 1m probe ONLY answers 503 (the small ping still succeeds). */
  transient1m?: string[];

  /** Models whose small ping answers 201 (a 2xx that is not the exact 200). */
  odd?: string[];

  /** Candidates whose oracle completion answers 200 (the candidate itself served, one capped completion). */
  oracleServable?: string[];

  /** Candidates whose oracle completion fails outright (a network error). */
  oracleThrows?: string[];

  /** Identities whose /models answers 200 with a body that is not the catalog envelope. */
  malformed?: string[];

  /** Spy log, every request: "catalog:<identity>", "oracle:<id>", "ping:<id>", "probe1m:<id>". */
  calls?: string[];
}

/** GET /models under the identity the header names; 403 for one the stub has no catalog for. */
function catalogAnswer(opts: StubOptions, headers: Headers): Response {
  const identity = headers.get("Copilot-Integration-Id") ?? "none";
  opts.calls?.push(`catalog:${identity}`);
  if (opts.malformed?.includes(identity)) return Response.json({ ok: true });
  const ids = opts.catalogs[identity];
  if (ids === undefined) return new Response("{}", { status: 403 });
  return Response.json({ data: ids.map((id) => ({ id })) });
}

/** POST /responses: the wire's own floor on max_output_tokens first (endpoint_smoke.ts), then 200
 *  for a candidate that serves, else the 400 whose message carries the allowlist, or not. */
function oracleAnswer(
  opts: StubOptions,
  body: { model: string; max_output_tokens?: number },
): Response {
  opts.calls?.push(`oracle:${body.model}`);
  if ((body.max_output_tokens ?? 0) < 16) {
    return new Response(
      JSON.stringify({
        error: { message: "Invalid 'max_output_tokens': Expected a value >= 16." },
      }),
      { status: 400 },
    );
  }
  if (opts.oracleThrows?.includes(body.model)) throw new TypeError("fetch failed");
  if (opts.oracleServable?.includes(body.model)) return new Response("{}", { status: 200 });
  const message =
    opts.allowlist === undefined
      ? "The requested model is not supported."
      : `The requested model is not available for integrator "x". Available models: [${opts.allowlist.join(
          " ",
        )}]`;
  return new Response(JSON.stringify({ error: { message } }), { status: 400 });
}

/** POST /v1/messages: the small ping vs the oversized 1m probe, by prompt size. */
function pingAnswer(
  opts: StubOptions,
  body: { model: string; messages?: { content: string }[] },
): Response {
  const big = (body.messages?.[0]?.content.length ?? 0) > 100_000;
  opts.calls?.push(`${big ? "probe1m" : "ping"}:${body.model}`);
  if (opts.transient?.includes(body.model) || (big && opts.transient1m?.includes(body.model))) {
    return new Response("busy", { status: 503 });
  }
  if (!big && opts.odd?.includes(body.model)) {
    return new Response("{}", { status: 201 });
  }
  const ok = (big ? opts.oneM : opts.servable)?.includes(body.model) ?? false;
  return new Response(ok ? "{}" : JSON.stringify({ error: { message: "nope" } }), {
    status: ok ? 200 : 400,
  });
}

function stubFetch(opts: StubOptions): Fetch {
  return (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    if (url.endsWith("/models")) return Promise.resolve(catalogAnswer(opts, headers));
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      max_output_tokens?: number;
      messages?: { content: string }[];
    };
    if (url.endsWith("/responses")) return Promise.resolve(oracleAnswer(opts, body));
    return Promise.resolve(pingAnswer(opts, body));
  };
}

const UA = "codex_exec/0.152.0";

/** The catalog GETs one discovery issues: its own identity first, then every other candidate in
 *  identityCandidates' probe order. */
function catalogGets(own: string): string[] {
  const others = ["none", "copilot-developer-cli", "copilot-developer-sandbox", "vscode-chat"];
  return [own, ...others.filter((id) => id !== own)].map((id) => `catalog:${id}`);
}

/** The billed requests of a spy log: the oracle completions and the pings. */
function billed(calls: string[]): string[] {
  return calls.filter((call) => !call.startsWith("catalog:"));
}

function pings(calls: string[]): string[] {
  return calls.filter((call) => call.startsWith("ping:") || call.startsWith("probe1m:"));
}

test("identical catalogs across identities: advertised only, zero oracle/ping traffic", async () => {
  isolate();
  const calls: string[] = [];
  const same = ["claude-haiku-4.5", "gpt-5.6-sol"];
  const result = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({
      catalogs: {
        none: same,
        "vscode-chat": same,
        "copilot-developer-cli": same,
        "copilot-developer-sandbox": same,
      },
      calls,
    }),
  });
  expect(result.models.map((m) => m.id)).toEqual(same);
  expect(calls).toEqual(catalogGets("none")); // no gated candidate -> no oracle, no pings
  // Every known identity answered, the own one in its probe slot, so the listing can show each.
  expect(result.identity).toBe("codex");
  expect(result.catalogs).toEqual(
    ["codex", "copilot-developer-cli", "copilot-developer-sandbox", "vscode-chat"].map(
      (identity) => ({ identity, kind: "catalog", body: { data: same.map((id) => ({ id })) } }),
    ),
  );
});

test("full pipeline: oracle extras verified one by one, 1m probed, failures excluded", async () => {
  isolate();
  const calls: string[] = [];
  const result = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({
      catalogs: {
        none: ["claude-haiku-4.5"],
        "vscode-chat": ["claude-haiku-4.5"],
        // A cli-only id becomes the oracle trigger.
        "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6"],
        "copilot-developer-sandbox": ["claude-haiku-4.5"],
      },
      allowlist: [
        "gpt-5.6-sol", // non-claude: ignored
        "claude-haiku-4.5", // already advertised: ignored
        "claude-fable-5", // verifiable, 1m-capable
        "claude-opus-4.5", // verifiable, NOT 1m
        "claude-ghost-9", // fails verification: excluded
      ],
      servable: ["claude-fable-5", "claude-opus-4.5"],
      oneM: ["claude-fable-5"],
      calls,
    }),
  });
  expect(billed(calls)[0]).toBe("oracle:claude-sonnet-4.6"); // trigger derived, not hand-kept
  expect(result.models).toEqual([
    { id: "claude-haiku-4.5", is1m: false },
    { id: "claude-fable-5", is1m: true },
    { id: "claude-opus-4.5", is1m: false },
  ]);
  // Ghost pinged once and never 1m-probed; opus-4.5 probed and denied.
  expect(calls).toContain("ping:claude-ghost-9");
  expect(calls).not.toContain("probe1m:claude-ghost-9");
  expect(calls).toContain("probe1m:claude-opus-4.5");
});

test("an unrecognizable oracle error degrades to catalog-only, never a guess", async () => {
  isolate();
  const calls: string[] = [];
  const result = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({
      catalogs: {
        none: ["claude-haiku-4.5"],
        "vscode-chat": ["claude-haiku-4.5", "claude-sonnet-4.6"],
        "copilot-developer-cli": ["claude-haiku-4.5"],
        "copilot-developer-sandbox": ["claude-haiku-4.5"],
      },
      // no allowlist -> the oracle 400 has no "Available models" list
      calls,
    }),
  });
  expect(result.models.map((m) => m.id)).toEqual(["claude-haiku-4.5"]);
  expect(calls.some((c) => c.startsWith("ping:"))).toBe(false);
});

test("the own-identity catalog failing is a hard throw (the caller falls back)", async () => {
  isolate();
  await expect(
    discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
      fetchImpl: () => Promise.resolve(new Response("{}", { status: 500 })),
    }),
  ).rejects.toThrow("returned 500");
});

test("sibling-identity catalog failures do not sink discovery", async () => {
  isolate();
  const result = await discoverServableClaudeModels(
    "ghu_x",
    UA,
    "vscode-chat",
    DEFAULT_COPILOT_API_BASE,
    {
      fetchImpl: stubFetch({
        // Only the own identity's catalog answers; the cli one answers 200 with no catalog
        // envelope, the rest 403 (absent from the map).
        catalogs: { "vscode-chat": ["claude-haiku-4.5"] },
        malformed: ["copilot-developer-cli"],
      }),
    },
  );
  expect(result.models.map((m) => m.id)).toEqual(["claude-haiku-4.5"]);
  // A failed sibling, a 2xx that is not the envelope included, is kept as unanswered (its cause
  // narrated on stderr), so a listing can tell "lists nothing" from "never answered".
  expect(result.catalogs.map((c) => [c.identity, c.kind])).toEqual([
    ["codex", "unanswered"],
    ["copilot-developer-cli", "unanswered"],
    ["copilot-developer-sandbox", "unanswered"],
    ["vscode-chat", "catalog"],
  ]);
});

test("a sibling-only Claude id the oracle served is verified on its own wire once, even when a later allowlist names it too", async () => {
  isolate();
  const calls: string[] = [];
  const result = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({
      catalogs: {
        none: ["claude-haiku-4.5"],
        "copilot-developer-cli": [
          "claude-haiku-4.5",
          "claude-sonnet-5", // its own /responses completion answers 200
          "claude-opus-4.1", // prints the allowlist, which names claude-sonnet-5 again
        ],
        "copilot-developer-sandbox": ["claude-haiku-4.5"],
        "vscode-chat": ["claude-haiku-4.5"],
      },
      oracleServable: ["claude-sonnet-5"],
      allowlist: ["claude-sonnet-5", "claude-fable-5"],
      servable: ["claude-sonnet-5", "claude-fable-5"],
      oneM: ["claude-sonnet-5"],
      calls,
    }),
  });
  // The /responses 200 is Codex's wire; Claude's is /v1/messages, so the ping and the 1m probe
  // still run (the 1m verdict is what Desktop writes), once, whatever else names the id.
  expect(result.models).toEqual([
    { id: "claude-haiku-4.5", is1m: false },
    { id: "claude-sonnet-5", is1m: true },
    { id: "claude-fable-5", is1m: false },
  ]);
  expect(result.unlisted).toEqual(["claude-sonnet-5", "claude-fable-5"]);
  expect(pings(calls)).toEqual([
    "ping:claude-sonnet-5",
    "probe1m:claude-sonnet-5",
    "ping:claude-fable-5",
    "probe1m:claude-fable-5",
  ]);
});

test("an oracle ask that fails ends the asking but keeps what the earlier asks proved", async () => {
  isolate();
  const calls: string[] = [];
  const result = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({
      catalogs: {
        none: ["claude-haiku-4.5"],
        "copilot-developer-cli": ["claude-haiku-4.5", "gpt-5.6-sol", "gpt-6-sol"],
        "copilot-developer-sandbox": ["claude-haiku-4.5"],
        "vscode-chat": ["claude-haiku-4.5"],
      },
      oracleServable: ["gpt-5.6-sol"],
      oracleThrows: ["gpt-6-sol"],
      calls,
    }),
  });
  // A non-Claude candidate has no wire of ours to probe: the 200 itself is its proof.
  expect(result.unlisted).toEqual(["gpt-5.6-sol"]); // not lost to the failure after it
  expect(billed(calls)).toEqual(["oracle:gpt-5.6-sol", "oracle:gpt-6-sol"]);
});

test("verification verdicts are cached: a rerun pays zero pings until the TTL lapses", async () => {
  isolate();
  const opts = {
    catalogs: {
      none: ["claude-haiku-4.5"],
      "vscode-chat": ["claude-haiku-4.5"],
      "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6"],
      "copilot-developer-sandbox": ["claude-haiku-4.5"],
    },
    allowlist: ["claude-fable-5"],
    servable: ["claude-fable-5"],
    oneM: ["claude-fable-5"],
  };
  const day = 24 * 60 * 60 * 1000;
  const t0 = 1_700_000_000_000;
  const first: string[] = [];
  await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({ ...opts, calls: first }),
    nowMs: () => t0,
  });
  expect(pings(first)).toEqual(["ping:claude-fable-5", "probe1m:claude-fable-5"]);

  // Same day: the cached verdict answers; only the oracle re-runs.
  const second: string[] = [];
  const result = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({ ...opts, calls: second }),
    nowMs: () => t0 + 1000,
  });
  expect(pings(second)).toEqual([]);
  expect(result.models).toContainEqual({ id: "claude-fable-5", is1m: true });
  expect(result.unlisted).toEqual(["claude-fable-5"]);

  // TTL lapsed: the probes re-run (a revoked model heals within a day).
  const third: string[] = [];
  await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({ ...opts, calls: third }),
    nowMs: () => t0 + day + 1000,
  });
  expect(third).toContain("ping:claude-fable-5");
});

// An import's confirmation runs the apply on the fs overlay first, where the verdict's store write
// lands nowhere: the real run after it must not fetch a catalog or pay the oracle's billed
// completion or the pings again, and must persist what the preview learned.
test("answers got on the fs overlay are reused by the real run in the same process, which persists the verdicts", async () => {
  isolate();
  const opts = {
    catalogs: {
      none: ["claude-haiku-4.5"],
      "vscode-chat": ["claude-haiku-4.5"],
      "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6", "claude-opus-4.1"],
      "copilot-developer-sandbox": ["claude-haiku-4.5"],
    },
    // The first candidate turns out servable (one capped completion); the second prints the allowlist.
    oracleServable: ["claude-sonnet-4.6"],
    allowlist: ["claude-fable-5"],
    servable: ["claude-fable-5"],
    oneM: ["claude-fable-5"],
  };
  const t0 = 1_700_000_000_000;
  const asked = async (nowMs: number): Promise<string[]> => {
    const calls: string[] = [];
    await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
      fetchImpl: stubFetch({ ...opts, calls }),
      nowMs: () => nowMs,
    });
    return calls;
  };
  const preview = await withDryRun(() => asked(t0));
  expect(preview.status === "done" && preview.result).toEqual([
    ...catalogGets("none"),
    "oracle:claude-sonnet-4.6",
    "oracle:claude-opus-4.1",
    "ping:claude-sonnet-4.6", // served on /responses, still verified on its own wire: denied there
    "ping:claude-fable-5",
    "probe1m:claude-fable-5",
  ]);
  expect(new CopilotEnvState().read().claudeModelVerdicts).toEqual({});

  // The real run: no request, and the store now holds both verdicts (keyed by model, id order).
  expect(await asked(t0 + 1000)).toEqual([]);
  expect(Object.values(new CopilotEnvState().read().claudeModelVerdicts)).toEqual([
    { servable: true, is1m: true, atMs: t0 },
    { servable: false, is1m: false, atMs: t0 },
  ]);

  // A fresh process fetches the catalogs and asks the oracle again, and reads the verdict from the
  // store.
  forgetDiscoveryAnswers();
  expect(await asked(t0 + 2000)).toEqual([
    ...catalogGets("none"),
    "oracle:claude-sonnet-4.6",
    "oracle:claude-opus-4.1",
  ]);
});

// Only the exact 200 is a "yes" and only a 400 a "no"; anything else is "unknown": the model is
// excluded THIS run, but no verdict is written -- a wedged-out-for-a-day servable model is the
// failure mode this stops.
test("an inconclusive ping (a 503, a non-200 2xx) is never servable and never cached: the next run probes again", async () => {
  const rows: { ping: string; first: Pick<StubOptions, "transient" | "odd"> }[] = [
    { ping: "transient 503", first: { transient: ["claude-fable-5"] } },
    { ping: "odd 201", first: { odd: ["claude-fable-5"] } },
  ];
  for (const row of rows) {
    isolate();
    const opts = {
      catalogs: {
        none: ["claude-haiku-4.5"],
        "vscode-chat": ["claude-haiku-4.5"],
        "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6"],
        "copilot-developer-sandbox": ["claude-haiku-4.5"],
      },
      allowlist: ["claude-fable-5"],
    };
    const t0 = 1_700_000_000_000;
    const first = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
      fetchImpl: stubFetch({ ...opts, ...row.first }),
      nowMs: () => t0,
    });
    expect({ ping: row.ping, unlisted: first.unlisted }).toEqual({ ping: row.ping, unlisted: [] });

    // Seconds later (same TTL window) the probes run again and the verdict lands.
    const calls: string[] = [];
    const second = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
      fetchImpl: stubFetch({
        ...opts,
        servable: ["claude-fable-5"],
        oneM: ["claude-fable-5"],
        calls,
      }),
      nowMs: () => t0 + 1000,
    });
    expect({ ping: row.ping, pinged: calls.includes("ping:claude-fable-5") }).toEqual({
      ping: row.ping,
      pinged: true,
    });
    expect(second.models, row.ping).toContainEqual({ id: "claude-fable-5", is1m: true });
  }
});

test("servable-yes with a transient 1m probe: listed without 1m, verdict uncached, the ping's yes kept for the process", async () => {
  isolate();
  const opts = {
    catalogs: {
      none: ["claude-haiku-4.5"],
      "vscode-chat": ["claude-haiku-4.5"],
      "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6"],
      "copilot-developer-sandbox": ["claude-haiku-4.5"],
    },
    allowlist: ["claude-fable-5"],
    servable: ["claude-fable-5"],
    oneM: ["claude-fable-5"],
  };
  const t0 = 1_700_000_000_000;
  // An import's preview: the ping said yes but the 1m probe 503'd. The model is listed THIS run
  // (without the 1m window), and no verdict is cached -- a 503 must not deny 1m for a day.
  const preview = await withDryRun(() =>
    discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
      fetchImpl: stubFetch({ ...opts, transient1m: ["claude-fable-5"] }),
      nowMs: () => t0,
    }),
  );
  const first = preview.status === "done" ? preview.result : null;
  expect(first?.models).toContainEqual({ id: "claude-fable-5", is1m: false });
  expect(first?.unlisted).toEqual(["claude-fable-5"]);
  expect(new CopilotEnvState().read().claudeModelVerdicts).toEqual({});

  // The real run, same TTL window: only the 1m probe re-runs (the small ping's yes was billed
  // once and is kept in the process), and the full verdict lands, timed at that ping.
  const calls: string[] = [];
  const second = await discoverServableClaudeModels("ghu_x", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({ ...opts, calls }),
    nowMs: () => t0 + 1000,
  });
  expect(pings(calls)).toEqual(["probe1m:claude-fable-5"]);
  expect(second.models).toContainEqual({ id: "claude-fable-5", is1m: true });
  expect(Object.values(new CopilotEnvState().read().claudeModelVerdicts)).toEqual([
    { servable: true, is1m: true, atMs: t0 },
  ]);
});

test("verdicts are credential-exact: a different token probes for itself", async () => {
  isolate();
  const opts = {
    catalogs: {
      none: ["claude-haiku-4.5"],
      "vscode-chat": ["claude-haiku-4.5"],
      "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6"],
      "copilot-developer-sandbox": ["claude-haiku-4.5"],
    },
    allowlist: ["claude-fable-5"],
    servable: ["claude-fable-5"],
    oneM: ["claude-fable-5"],
  };
  const t0 = 1_700_000_000_000;
  await discoverServableClaudeModels("ghu_a", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({ ...opts }),
    nowMs: () => t0,
  });
  // A profile's credential must never inherit the default credential's verdicts:
  // entitlements differ per account, so token B pays its own probes.
  const calls: string[] = [];
  await discoverServableClaudeModels("ghu_b", UA, null, DEFAULT_COPILOT_API_BASE, {
    fetchImpl: stubFetch({ ...opts, calls }),
    nowMs: () => t0 + 1000,
  });
  expect(calls).toContain("ping:claude-fable-5");
  // Nor one host's verdicts for another's: the same token on the account's host probes again.
  const elsewhere: string[] = [];
  await discoverServableClaudeModels(
    "ghu_a",
    UA,
    null,
    "https://api.enterprise.githubcopilot.com",
    { fetchImpl: stubFetch({ ...opts, calls: elsewhere }), nowMs: () => t0 + 2000 },
  );
  expect(elsewhere).toContain("ping:claude-fable-5");
});

// `default` is a header-safe token the registry accepts as a pin; only `codex` (the no-header
// identity's own name) is refused, so that name keys the no-header answers and the two never share one.
test("the no-header identity's answers never stand in for an identity pinned `default`", async () => {
  isolate();
  const opts = {
    catalogs: {
      none: ["claude-haiku-4.5"],
      default: ["claude-haiku-4.5"],
      "vscode-chat": ["claude-haiku-4.5"],
      "copilot-developer-cli": ["claude-haiku-4.5", "claude-sonnet-4.6"],
      "copilot-developer-sandbox": ["claude-haiku-4.5"],
    },
    oracleServable: ["claude-sonnet-4.6"],
  };
  const asked = async (integrationId: string | null): Promise<string[]> => {
    const calls: string[] = [];
    await discoverServableClaudeModels("ghu_x", UA, integrationId, DEFAULT_COPILOT_API_BASE, {
      fetchImpl: stubFetch({ ...opts, calls }),
    });
    return calls;
  };
  expect(await asked(null)).toEqual([
    ...catalogGets("none"),
    "oracle:claude-sonnet-4.6",
    "ping:claude-sonnet-4.6",
  ]);
  // The pinned identity's own catalog is new; the other four were fetched above for the same
  // credential, so only the oracle and the ping (both keyed per identity) ask again.
  expect(await asked("default")).toEqual([
    "catalog:default",
    "oracle:claude-sonnet-4.6",
    "ping:claude-sonnet-4.6",
  ]);
});
