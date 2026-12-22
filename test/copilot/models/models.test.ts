import {
  catalogViewOf,
  cheapestClaudeModel,
  claudeCatalogRows,
  generateAliases,
  listedAliases,
  newestClaudeModel,
  pickAliasesOver,
  smallGptAlias,
} from "../../../src/copilot/models/model_ids.ts";
import { mergeDiscoveredModels, parseModelList } from "../../../src/copilot/models/model_list.ts";
import {
  type AvailableModel,
  type CatalogModel,
  type CatalogView,
  catalogModelPick,
  cheapestAvailableModel,
  parseAvailableModels,
  parseCatalogModels,
  RESPONSES_ENDPOINT,
} from "../../../src/copilot/models/models.ts";
import { expect, test } from "../../helpers/testing.ts";

// Each row pins the WHOLE alias map for its catalog, so an absent alias is proven absent; the small picks need the picker fields this list lacks (their own tests are below).
const ALIAS_ROWS: {
  name: string;
  catalog: CatalogModel[];
  aliases: Record<string, string>;
}[] = [
  {
    name: "a dot-form base id gets a dash alias and a [1m] alias that falls back to itself",
    catalog: [{ id: "claude-opus-4.8", is1m: false }],
    aliases: {
      "claude-opus-4-8": "claude-opus-4.8",
      "claude-opus-4-8[1m]": "claude-opus-4.8",
      "claude-opus-4.8[1m]": "claude-opus-4.8",
      opus: "claude-opus-4.8",
      "opus[1m]": "claude-opus-4.8",
      "claude-latest": "claude-opus-4.8",
      "claude-latest[1m]": "claude-opus-4.8",
    },
  },
  {
    name: "[1m] requests resolve to the 1m sibling, and opus prefers it",
    catalog: [
      { id: "claude-opus-4.8", is1m: false },
      { id: "claude-opus-4.8-1m", is1m: true },
    ],
    aliases: {
      "claude-opus-4-8": "claude-opus-4.8",
      "claude-opus-4-8[1m]": "claude-opus-4.8-1m",
      "claude-opus-4.8[1m]": "claude-opus-4.8-1m",
      "claude-opus-4-8-1m": "claude-opus-4.8-1m",
      opus: "claude-opus-4.8-1m",
      "opus[1m]": "claude-opus-4.8-1m",
      "claude-latest": "claude-opus-4.8-1m",
      "claude-latest[1m]": "claude-opus-4.8-1m",
    },
  },
  {
    name: "family shorthand picks the newest version",
    catalog: [
      { id: "claude-sonnet-4.5", is1m: false },
      { id: "claude-sonnet-4.6", is1m: false },
    ],
    aliases: {
      "claude-sonnet-4-5": "claude-sonnet-4.5",
      "claude-sonnet-4-5[1m]": "claude-sonnet-4.5",
      "claude-sonnet-4.5[1m]": "claude-sonnet-4.5",
      "claude-sonnet-4-6": "claude-sonnet-4.6",
      "claude-sonnet-4-6[1m]": "claude-sonnet-4.6",
      "claude-sonnet-4.6[1m]": "claude-sonnet-4.6",
      sonnet: "claude-sonnet-4.6",
      "sonnet[1m]": "claude-sonnet-4.6",
    },
  },
  {
    name: "a qualifier id gets a dash alias and neither a bare base alias nor a [1m] alias",
    catalog: [{ id: "claude-opus-4.7-high", is1m: false }],
    aliases: {
      "claude-opus-4-7-high": "claude-opus-4.7-high",
      opus: "claude-opus-4.7-high",
      "opus[1m]": "claude-opus-4.7-high",
      "claude-latest": "claude-opus-4.7-high",
      "claude-latest[1m]": "claude-opus-4.7-high",
    },
  },
  {
    name: "non-claude models produce no claude aliases, but GPTs get gpt-latest",
    catalog: [
      { id: "gpt-5.5", is1m: false },
      { id: "gemini-2.5-pro", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.5" },
  },
  {
    name: "gpt-latest picks the newest non-mini GPT (mini/nano excluded)",
    catalog: [
      { id: "gpt-5", is1m: false },
      { id: "gpt-5.5", is1m: false },
      { id: "gpt-5-mini", is1m: false },
      { id: "gpt-6-nano", is1m: false },
      { id: "gpt-6", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-6" },
  },
  {
    name: "gpt-latest is absent when every GPT is a mini/nano tier",
    catalog: [
      { id: "gpt-5-mini", is1m: false },
      { id: "gpt-5-nano", is1m: false },
    ],
    aliases: {},
  },
  {
    name: "gpt-latest tiebreak prefers the bare id over a same-version qualifier (bare first)",
    catalog: [
      { id: "gpt-6", is1m: false },
      { id: "gpt-6-foo", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-6" },
  },
  {
    // Reversed order catches a 'last match wins' bug: the bare id must still win.
    name: "gpt-latest tiebreak prefers the bare id even when the qualifier appears first",
    catalog: [
      { id: "gpt-6-foo", is1m: false },
      { id: "gpt-6", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-6" },
  },
  {
    // The live daemon catalog returns dash-form ids (`claude-opus-4-8`), not the dot form; the
    // regex once silently dropped every Claude model because of it.
    name: "dash-form catalog ids still produce the full alias set",
    catalog: [
      { id: "claude-opus-4-8", is1m: true },
      { id: "claude-sonnet-4-6", is1m: true },
      { id: "claude-haiku-4-5", is1m: false },
    ],
    aliases: {
      "claude-opus-4-8[1m]": "claude-opus-4-8",
      "claude-opus-4.8[1m]": "claude-opus-4-8",
      "claude-sonnet-4-6[1m]": "claude-sonnet-4-6",
      "claude-sonnet-4.6[1m]": "claude-sonnet-4-6",
      "claude-haiku-4-5[1m]": "claude-haiku-4-5",
      "claude-haiku-4.5[1m]": "claude-haiku-4-5",
      haiku: "claude-haiku-4-5",
      "haiku[1m]": "claude-haiku-4-5",
      opus: "claude-opus-4-8",
      "opus[1m]": "claude-opus-4-8",
      sonnet: "claude-sonnet-4-6",
      "sonnet[1m]": "claude-sonnet-4-6",
      "claude-latest": "claude-opus-4-8",
      "claude-latest[1m]": "claude-opus-4-8",
    },
  },
  {
    // An alias equal to the catalog id is skipped: the exact id passes through the proxy
    // unchanged anyway.
    name: "dash-form qualifier ids emit no identity alias",
    catalog: [{ id: "claude-opus-4-7-high", is1m: false }],
    aliases: {
      opus: "claude-opus-4-7-high",
      "opus[1m]": "claude-opus-4-7-high",
      "claude-latest": "claude-opus-4-7-high",
      "claude-latest[1m]": "claude-opus-4-7-high",
    },
  },
  {
    name: "dash-form [1m] requests resolve to a distinct dash-form 1m sibling",
    catalog: [
      { id: "claude-opus-4-8", is1m: false },
      { id: "claude-opus-4-8-1m", is1m: true },
    ],
    aliases: {
      "claude-opus-4-8[1m]": "claude-opus-4-8-1m",
      "claude-opus-4.8[1m]": "claude-opus-4-8-1m",
      opus: "claude-opus-4-8-1m",
      "opus[1m]": "claude-opus-4-8-1m",
      "claude-latest": "claude-opus-4-8-1m",
      "claude-latest[1m]": "claude-opus-4-8-1m",
    },
  },
  {
    // Single-number generations (`claude-sonnet-5`, `claude-fable-5`) carry no minor version; the
    // regex must parse them or every alias silently vanishes. Dash and dot forms coincide for a
    // single-number version: no identity alias.
    name: "single-number version wins the family shorthand over an older major.minor",
    catalog: [
      { id: "claude-sonnet-4-6", is1m: true },
      { id: "claude-sonnet-5", is1m: true },
    ],
    aliases: {
      "claude-sonnet-4-6[1m]": "claude-sonnet-4-6",
      "claude-sonnet-4.6[1m]": "claude-sonnet-4-6",
      "claude-sonnet-5[1m]": "claude-sonnet-5",
      sonnet: "claude-sonnet-5",
      "sonnet[1m]": "claude-sonnet-5",
    },
  },
  {
    // `claude-fable-5-1m` must backtrack to version 5 + qualifier `1m`.
    name: "fable links its 1m sibling through the single-number version",
    catalog: [
      { id: "claude-fable-5", is1m: false },
      { id: "claude-fable-5-1m", is1m: true },
    ],
    aliases: {
      "claude-fable-5[1m]": "claude-fable-5-1m",
      fable: "claude-fable-5-1m",
      "fable[1m]": "claude-fable-5-1m",
      "claude-latest": "claude-fable-5-1m",
      "claude-latest[1m]": "claude-fable-5-1m",
    },
  },
  {
    name: "a single-number base without a sibling gets a [1m] alias falling back to itself",
    catalog: [{ id: "claude-fable-5", is1m: true }],
    aliases: {
      "claude-fable-5[1m]": "claude-fable-5",
      fable: "claude-fable-5",
      "fable[1m]": "claude-fable-5",
      "claude-latest": "claude-fable-5",
      "claude-latest[1m]": "claude-fable-5",
    },
  },
  {
    // A [1m] alias only exists when the id parsed with no qualifier, so its presence proves the
    // version group captured `4-5` whole.
    name: "greedy version keeps claude-haiku-4-5 as version 4.5, not qualifier 5",
    catalog: [{ id: "claude-haiku-4-5", is1m: false }],
    aliases: {
      "claude-haiku-4-5[1m]": "claude-haiku-4-5",
      "claude-haiku-4.5[1m]": "claude-haiku-4-5",
      haiku: "claude-haiku-4-5",
      "haiku[1m]": "claude-haiku-4-5",
    },
  },
  {
    // Deliberately out of alphabetical order to exercise the sorted iteration.
    name: "every claude family in the catalog gets a shorthand and a [1m] variant",
    catalog: [
      { id: "claude-sonnet-4-6", is1m: false },
      { id: "claude-fable-5", is1m: true },
      { id: "claude-opus-4-8", is1m: true },
    ],
    aliases: {
      "claude-sonnet-4-6[1m]": "claude-sonnet-4-6",
      "claude-sonnet-4.6[1m]": "claude-sonnet-4-6",
      "claude-fable-5[1m]": "claude-fable-5",
      "claude-opus-4-8[1m]": "claude-opus-4-8",
      "claude-opus-4.8[1m]": "claude-opus-4-8",
      fable: "claude-fable-5",
      "fable[1m]": "claude-fable-5",
      opus: "claude-opus-4-8",
      "opus[1m]": "claude-opus-4-8",
      sonnet: "claude-sonnet-4-6",
      "sonnet[1m]": "claude-sonnet-4-6",
      "claude-latest": "claude-fable-5",
      "claude-latest[1m]": "claude-fable-5",
    },
  },
  {
    name: "claude-latest prefers fable over opus",
    catalog: [
      { id: "claude-opus-4-8", is1m: true },
      { id: "claude-fable-5", is1m: false },
      { id: "claude-fable-5-1m", is1m: true },
    ],
    aliases: {
      "claude-opus-4-8[1m]": "claude-opus-4-8",
      "claude-opus-4.8[1m]": "claude-opus-4-8",
      "claude-fable-5[1m]": "claude-fable-5-1m",
      fable: "claude-fable-5-1m",
      "fable[1m]": "claude-fable-5-1m",
      opus: "claude-opus-4-8",
      "opus[1m]": "claude-opus-4-8",
      "claude-latest": "claude-fable-5-1m",
      "claude-latest[1m]": "claude-fable-5-1m",
    },
  },
  {
    name: "claude-latest falls back to the newest opus when no fable ships",
    catalog: [
      { id: "claude-opus-4-7", is1m: true },
      { id: "claude-opus-4-8", is1m: true },
      { id: "claude-sonnet-5", is1m: true },
    ],
    aliases: {
      "claude-opus-4-7[1m]": "claude-opus-4-7",
      "claude-opus-4.7[1m]": "claude-opus-4-7",
      "claude-opus-4-8[1m]": "claude-opus-4-8",
      "claude-opus-4.8[1m]": "claude-opus-4-8",
      "claude-sonnet-5[1m]": "claude-sonnet-5",
      opus: "claude-opus-4-8",
      "opus[1m]": "claude-opus-4-8",
      sonnet: "claude-sonnet-5",
      "sonnet[1m]": "claude-sonnet-5",
      "claude-latest": "claude-opus-4-8",
      "claude-latest[1m]": "claude-opus-4-8",
    },
  },
  {
    // Sonnet/haiku are excluded from claude-latest; they keep their shorthands.
    name: "claude-latest is absent when only reduced families are present",
    catalog: [
      { id: "claude-sonnet-5", is1m: true },
      { id: "claude-haiku-4-5", is1m: false },
    ],
    aliases: {
      "claude-sonnet-5[1m]": "claude-sonnet-5",
      "claude-haiku-4-5[1m]": "claude-haiku-4-5",
      "claude-haiku-4.5[1m]": "claude-haiku-4-5",
      haiku: "claude-haiku-4-5",
      "haiku[1m]": "claude-haiku-4-5",
      sonnet: "claude-sonnet-5",
      "sonnet[1m]": "claude-sonnet-5",
    },
  },
  {
    // `gpt-latest` always points at a best-of-class model: the reduced sol-era tiers (terra,
    // luna) are excluded outright, like mini/nano.
    name: "gpt-latest picks sol at 5.6 over bare 5.5 and the reduced tiers",
    catalog: [
      { id: "gpt-5.5", is1m: false },
      { id: "gpt-5.6-sol", is1m: false },
      { id: "gpt-5.6-terra", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.6-sol" },
  },
  {
    name: "gpt-latest never picks terra over an older bare flagship",
    catalog: [
      { id: "gpt-5.4", is1m: false },
      { id: "gpt-5.6-terra", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.4" },
  },
  {
    name: "gpt-latest never picks terra, even as the only GPT",
    catalog: [{ id: "gpt-5.6-terra", is1m: false }],
    aliases: {},
  },
  {
    name: "gpt-latest never picks luna over an older bare flagship",
    catalog: [
      { id: "gpt-5.3", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.3" },
  },
  {
    name: "gpt-latest never picks luna, even as the only GPT",
    catalog: [{ id: "gpt-5.6-luna", is1m: false }],
    aliases: {},
  },
  {
    name: "gpt-latest falls back through bare flagships as models are removed: sol first",
    catalog: [
      { id: "gpt-5.6-sol", is1m: false },
      { id: "gpt-5.5", is1m: false },
      { id: "gpt-5.6-terra", is1m: false },
      { id: "gpt-5.4", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
      { id: "gpt-5.3", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.6-sol" },
  },
  {
    name: "gpt-latest falls back through bare flagships as models are removed: then 5.5",
    catalog: [
      { id: "gpt-5.5", is1m: false },
      { id: "gpt-5.6-terra", is1m: false },
      { id: "gpt-5.4", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
      { id: "gpt-5.3", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.5" },
  },
  {
    name: "gpt-latest falls back through bare flagships as models are removed: then 5.4",
    catalog: [
      { id: "gpt-5.6-terra", is1m: false },
      { id: "gpt-5.4", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
      { id: "gpt-5.3", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.4" },
  },
  {
    name: "gpt-latest falls back through bare flagships as models are removed: then 5.3",
    catalog: [
      { id: "gpt-5.6-terra", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
      { id: "gpt-5.3", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.3" },
  },
  {
    // Only reduced tiers remain: no flagship at all.
    name: "gpt-latest falls back through bare flagships as models are removed: none left",
    catalog: [
      { id: "gpt-5.6-terra", is1m: false },
      { id: "gpt-5.6-luna", is1m: false },
    ],
    aliases: {},
  },
  {
    name: "gpt-latest still never picks mini/nano even at the newest version",
    catalog: [
      { id: "gpt-5.6-sol", is1m: false },
      { id: "gpt-6-mini", is1m: false },
      { id: "gpt-6-nano", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.6-sol" },
  },
  {
    name: "a terra qualifier with a suffix is still excluded",
    catalog: [
      { id: "gpt-5.6-terra-preview", is1m: false },
      { id: "gpt-5.4", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.4" },
  },
  {
    name: "a newer version beats an older 1m-capable version for shorthands and claude-latest",
    catalog: [
      { id: "claude-fable-4-8", is1m: false },
      { id: "claude-fable-4-8-1m", is1m: true },
      { id: "claude-fable-5", is1m: false },
    ],
    aliases: {
      "claude-fable-4-8[1m]": "claude-fable-4-8-1m",
      "claude-fable-4.8[1m]": "claude-fable-4-8-1m",
      "claude-fable-5[1m]": "claude-fable-5",
      fable: "claude-fable-5",
      "fable[1m]": "claude-fable-5",
      "claude-latest": "claude-fable-5",
      "claude-latest[1m]": "claude-fable-5",
    },
  },
  {
    // Without the two-digit minor cap, `claude-fable-5-20251001` would parse as version
    // 5.20251001 and hijack the family shorthand.
    name: "a dated snapshot of a single-number version stays a qualifier",
    catalog: [
      { id: "claude-fable-5", is1m: true },
      { id: "claude-fable-5-20251001", is1m: false },
    ],
    aliases: {
      "claude-fable-5[1m]": "claude-fable-5",
      fable: "claude-fable-5",
      "fable[1m]": "claude-fable-5",
      "claude-latest": "claude-fable-5",
      "claude-latest[1m]": "claude-fable-5",
    },
  },
  {
    // `minimax` merely contains `mini`; it is an unknown qualifier, not a tier.
    name: "reduced GPT tiers match whole qualifier tokens: minimax is not the mini tier",
    catalog: [
      { id: "gpt-5.5", is1m: false },
      { id: "gpt-5.6-minimax", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.6-minimax" },
  },
  {
    name: "reduced GPT tiers match whole qualifier tokens: mini-high is the mini tier",
    catalog: [
      { id: "gpt-5.5", is1m: false },
      { id: "gpt-5.6-mini-high", is1m: false },
    ],
    aliases: { "gpt-latest": "gpt-5.5" },
  },
];

test("generateAliases: every catalog shape maps to exactly its alias set", () => {
  for (const row of ALIAS_ROWS) {
    expect({ name: row.name, aliases: generateAliases(row.catalog) }).toEqual({
      name: row.name,
      aliases: row.aliases,
    });
  }
});

// What would drift silently: a harness alias cast by a `[1m]` twin the listing leaves out (the
// bare id shown, its twin on a route the agent never posts to), moving the pick from the
// first-listed id to its sibling, as a review reproduced on an Antigravity listing.
test("pickAliasesOver: the picks over the catalog rows a listing shows, matched on the verbatim id, in catalog order, the small picks among them", () => {
  const catalog = {
    data: [
      pickerEntry("claude-opus-5-high", "powerful", ["/v1/messages"]),
      pickerEntry("claude-opus-5-low", "powerful", ["/v1/messages"]),
      pickerEntry("claude-opus-5-low[1m]", "powerful", ["/v1/messages"]),
      pickerEntry("gpt-6-luna", "lightweight", [RESPONSES_ENDPOINT]),
    ],
  };
  const rows = parseModelList(catalog).filter((row) => row.id !== "claude-opus-5-low[1m]");
  expect(pickAliasesOver(catalog, rows)).toEqual({
    opus: "claude-opus-5-high",
    "opus[1m]": "claude-opus-5-high",
    "claude-latest": "claude-opus-5-high",
    "claude-latest[1m]": "claude-opus-5-high",
    "claude-small": "claude-opus-5-high",
    "gpt-small": "gpt-6-luna",
  });
  // With the twin shown, its 1M sibling wins the family, as the daemon's map has it; a listing
  // that leaves the lightweight GPT out names no gpt-small.
  expect(pickAliasesOver(catalog, parseModelList(catalog)).opus).toBe("claude-opus-5-low");
  expect(
    pickAliasesOver(
      catalog,
      rows.filter((row) => row.id !== "gpt-6-luna"),
    ),
  ).not.toHaveProperty("gpt-small");
});

// What would drift silently: `agent models --proxy --json` naming a target the daemon does not
// resolve (a failed mapping sync leaves it on its previous map), a pick the daemon never received,
// or one of the daemon's own defaults, whose targets its catalog lists once the Codex provider is
// on (a review reproduced `codex-auto-review` in the map).
test("listedAliases: the pick names for the rows at the live map's targets, the small picks among them; a stale target stands, a name the daemon lacks, a spelling, and the daemon's own defaults are left out", () => {
  const live = {
    "gpt-latest": "gpt-5",
    "gpt-small": "gpt-6",
    "claude-latest": "claude-opus-4.8",
    "claude-small": "claude-opus-4.8",
    "claude-opus-4-8": "claude-opus-4.8",
    "codex-auto-review": "codex/codex-auto-review",
    "gpt-reserve": "codex/gpt-reserve",
  };
  const rows = parseModelList({
    data: [
      { id: "gpt-5" },
      { id: "gpt-6" },
      { id: "claude-opus-4.8[1m]" },
      { id: "codex/codex-auto-review" },
      { id: "codex/gpt-reserve" },
    ],
  });
  // `opus` is a pick for these rows and absent from the live map: left out, never recomputed.
  expect(listedAliases(live, rows)).toEqual({
    "gpt-latest": "gpt-5",
    "claude-latest": "claude-opus-4.8",
    "gpt-small": "gpt-6",
    "claude-small": "claude-opus-4.8",
  });
});

// What would drift silently: the Direct probe and `claude-small` landing on a gated frontier family
// (the picker order read forwards, or two of its families swapped), or moving off the first-listed
// id of a version tie to its 1M sibling or back.
test("cheapestClaudeModel: the cheapest family present (haiku, sonnet, opus, fable), the newest within it, the first listed of a version tie whether or not a 1m sibling; null without a claude model", () => {
  const cases: { name: string; catalog: CatalogModel[]; pick: string | null }[] = [
    {
      name: "haiku over every other family",
      catalog: [
        { id: "claude-fable-5", is1m: true },
        { id: "claude-opus-4-8", is1m: false },
        { id: "claude-sonnet-5", is1m: false },
        { id: "claude-haiku-4-5", is1m: false },
      ],
      pick: "claude-haiku-4-5",
    },
    {
      name: "sonnet over opus and fable",
      catalog: [
        { id: "claude-fable-5", is1m: false },
        { id: "claude-opus-4-8", is1m: false },
        { id: "claude-sonnet-5", is1m: false },
      ],
      pick: "claude-sonnet-5",
    },
    {
      name: "opus over fable",
      catalog: [
        { id: "claude-fable-5", is1m: false },
        { id: "claude-opus-4-8", is1m: false },
      ],
      pick: "claude-opus-4-8",
    },
    {
      name: "the newest of the family, the base id listed first",
      catalog: [
        { id: "claude-opus-4.7", is1m: false },
        { id: "claude-opus-4.8", is1m: false },
        { id: "claude-opus-4.8-1m", is1m: true },
      ],
      pick: "claude-opus-4.8",
    },
    {
      name: "the newest of the family, the 1m sibling listed first",
      catalog: [
        { id: "claude-opus-4.7", is1m: false },
        { id: "claude-opus-4.8-1m", is1m: true },
        { id: "claude-opus-4.8", is1m: false },
      ],
      pick: "claude-opus-4.8-1m",
    },
    {
      name: "a family outside the picker order loses to one inside it",
      catalog: [
        { id: "claude-zeta-5", is1m: false },
        { id: "claude-opus-4-8", is1m: false },
      ],
      pick: "claude-opus-4-8",
    },
    { name: "null without a claude model", catalog: [{ id: "gpt-6", is1m: false }], pick: null },
  ];
  for (const c of cases) {
    expect(cheapestClaudeModel(c.catalog), c.name).toBe(c.pick);
  }
});

test("newestClaudeModel: the highest version across families, a dated snapshot over its undated twin, first listed on a full tie, null without a claude model", () => {
  // The probe's second hop must be an id Copilot serves today, so the pick is the newest thing
  // in the catalog, whatever its family; the dated snapshot is the more specific of two twins.
  const catalog: CatalogModel[] = [
    { id: "claude-opus-4.8", is1m: false },
    { id: "claude-haiku-4.5", is1m: false },
    { id: "claude-sonnet-5", is1m: false },
    { id: "claude-fable-5-1", is1m: false },
    { id: "claude-opus-5-20260301", is1m: false },
  ];
  expect(newestClaudeModel(catalog)).toBe("claude-fable-5-1");
  const noFable = catalog.filter((m) => m.id !== "claude-fable-5-1");
  expect(newestClaudeModel(noFable)).toBe("claude-opus-5-20260301");
  expect(
    newestClaudeModel([
      { id: "claude-sonnet-5", is1m: false },
      {
        id: "claude-opus-5",
        is1m: false,
      },
    ]),
  ).toBe("claude-sonnet-5");
  expect(newestClaudeModel([{ id: "gpt-6", is1m: false }])).toBeNull();
});

// parseCatalogModels never throws: the catalog feeds a best-effort alias table, so a malformed body
// reads as an empty catalog and a malformed entry is skipped.

const CATALOG_ROWS: { name: string; body: unknown; models: CatalogModel[] }[] = [
  {
    name: "the [1m] suffix is stripped and flags the entry 1m",
    body: { data: [{ id: "claude-opus-4.8[1m]" }, { id: "claude-opus-4.8" }] },
    models: [
      { id: "claude-opus-4.8", is1m: true },
      { id: "claude-opus-4.8", is1m: false },
    ],
  },
  {
    name: "a 1M context window is read from capabilities.limits",
    body: {
      data: [
        {
          id: "claude-fable-5",
          capabilities: { limits: { max_context_window_tokens: 1_000_000 } },
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { limits: { max_context_window_tokens: 400_000 } },
        },
      ],
    },
    models: [
      { id: "claude-fable-5", is1m: true },
      { id: "gpt-5.6-sol", is1m: false },
    ],
  },
  { name: "no body", body: undefined, models: [] },
  { name: "a string body", body: "nope", models: [] },
  { name: "a data field that is not an array", body: { data: "nope" }, models: [] },
  {
    name: "malformed entries are skipped, the well-formed one kept",
    body: { data: [null, 5, { id: 7 }, { id: "gpt-6" }] },
    models: [{ id: "gpt-6", is1m: false }],
  },
];

test("parseCatalogModels: every body shape maps to its catalog, never throwing", () => {
  for (const row of CATALOG_ROWS) {
    expect({ name: row.name, models: parseCatalogModels(row.body) }).toEqual({
      name: row.name,
      models: row.models,
    });
  }
});

test("claudeCatalogRows: every Claude model, deduped, most capable family first then newest, defaults marked", () => {
  // 1m siblings arrive from parseCatalogModels with the SAME id (the display-only
  // [1m] suffix stripped) and is1m true; the duplicate folds into one row. Desktop takes the
  // first row as its default model, so haiku (alphabetically before opus) lands last.
  const rows = claudeCatalogRows([
    { id: "claude-haiku-4-5", is1m: false },
    { id: "claude-opus-4-7", is1m: false },
    { id: "claude-opus-4-8", is1m: false },
    { id: "claude-opus-4-8", is1m: true },
    { id: "claude-fable-5", is1m: true },
    { id: "claude-sonnet-4-6", is1m: false },
    { id: "gpt-5.6-sol", is1m: false },
  ]);
  expect(rows).toEqual([
    { family: "fable", id: "claude-fable-5", is1m: true, familyDefault: true },
    { family: "opus", id: "claude-opus-4-8", is1m: true, familyDefault: true },
    { family: "opus", id: "claude-opus-4-7", is1m: false, familyDefault: false },
    { family: "sonnet", id: "claude-sonnet-4-6", is1m: false, familyDefault: true },
    { family: "haiku", id: "claude-haiku-4-5", is1m: false, familyDefault: true },
  ]);
  expect(claudeCatalogRows([{ id: "gpt-4o", is1m: false }])).toEqual([]);
});

test("mergeDiscoveredModels: every row carries the identities listing it (matched on the bare id), sibling-only ids join with the first sibling's labels, a verified extra always carries the own identity", () => {
  const merged = mergeDiscoveredModels(
    [
      {
        id: "claude-haiku-4.5",
        name: "Claude Haiku 4.5",
        vendor: "Anthropic",
        type: "chat",
        contextWindow: 200_000,
        maxOutput: 64_000,
        preview: false,
        reasoningEfforts: null,
      },
      {
        id: "claude-opus-4.8[1m]",
        name: "Claude Opus 4.8 (1M)",
        vendor: "Anthropic",
        type: "chat",
        contextWindow: 1_000_000,
        maxOutput: 64_000,
        preview: false,
        reasoningEfforts: null,
      },
    ],
    {
      identity: "codex",
      models: [
        { id: "claude-haiku-4.5", is1m: false },
        { id: "claude-opus-4.8", is1m: true },
        { id: "claude-fable-5", is1m: true },
        { id: "claude-sonnet-5", is1m: false },
      ],
      unlisted: ["claude-fable-5", "claude-sonnet-5"],
      catalogs: [
        // The own catalog: `entries` is its parse; it decides the own slot by bare id.
        {
          identity: "codex",
          kind: "catalog",
          body: { data: [{ id: "claude-haiku-4.5" }, { id: "claude-opus-4.8[1m]" }] },
        },
        // A sibling listing an own row, the bare id of an own `[1m]` row, a verified extra, the
        // `[1m]` variant of a verified bare id, and a Google row ours never lists.
        {
          identity: "copilot-developer-cli",
          kind: "catalog",
          body: {
            data: [
              { id: "claude-haiku-4.5", name: "Claude Haiku 4.5", vendor: "Anthropic" },
              { id: "claude-opus-4.8", name: "Claude Opus 4.8", vendor: "Anthropic" },
              { id: "claude-fable-5", name: "Claude Fable 5", vendor: "Anthropic" },
              { id: "claude-sonnet-5[1m]", name: "Claude Sonnet 5 (1M)", vendor: "Anthropic" },
              {
                id: "gemini-4-carbon",
                name: "Gemini 4 Carbon",
                vendor: "Google",
                capabilities: { type: "chat", limits: { max_context_window_tokens: 1_000_000 } },
              },
            ],
          },
        },
        // A sibling whose fetch failed: it lists nothing and adds no identity.
        { identity: "copilot-developer-sandbox", kind: "unanswered" },
        // A second sibling repeating the Google row under another label: the first listing wins.
        {
          identity: "vscode-chat",
          kind: "catalog",
          body: {
            data: [{ id: "gemini-4-carbon", name: "Gemini 4 Carbon (vscode)", vendor: "Google" }],
          },
        },
      ],
    },
  );
  expect(merged.map((m) => [m.id, m.identities, m.unlisted])).toEqual([
    ["claude-fable-5", ["codex", "copilot-developer-cli"], true],
    ["claude-haiku-4.5", ["codex", "copilot-developer-cli"], undefined],
    // `x` and `x[1m]` are one model to inference, so an identity listing either lists both, and a
    // verification of the bare id covers its `[1m]` variant.
    ["claude-opus-4.8", ["codex", "copilot-developer-cli"], undefined],
    ["claude-opus-4.8[1m]", ["codex", "copilot-developer-cli"], undefined],
    ["claude-sonnet-5", ["codex", "copilot-developer-cli"], true],
    ["claude-sonnet-5[1m]", ["codex", "copilot-developer-cli"], true],
    ["gemini-4-carbon", ["copilot-developer-cli", "vscode-chat"], undefined],
  ]);
  const fable = merged.find((m) => m.id === "claude-fable-5");
  expect(fable?.name).toBe("Claude Fable 5"); // the sibling's label
  expect(fable?.contextWindow).toBe(1_000_000); // the probed 1m verdict fills the window it left out
  expect(merged.find((m) => m.id === "claude-sonnet-5")?.vendor).toBe("Anthropic"); // no catalog lists the bare id
  expect(merged.find((m) => m.id === "gemini-4-carbon")).toEqual({
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    vendor: "Google",
    type: "chat",
    contextWindow: 1_000_000,
    maxOutput: null,
    preview: false,
    reasoningEfforts: null,
    identities: ["copilot-developer-cli", "vscode-chat"],
  });
});

// --- the credential's pickable models and the cheapest pick ------------------------------

/** One entry per rule the availability parse applies, in Copilot's own picker fields. */
const AVAILABILITY_BODY = {
  data: [
    pickerEntry("claude-sonnet-5.5", "versatile", ["/v1/messages", "/chat/completions"]),
    // The first lightweight model listed, yet it serves no Responses call: the picks must tell the
    // endpoint axis from the tier axis.
    pickerEntry("claude-haiku-5.5", "lightweight", ["/v1/messages"]),
    pickerEntry("gpt-6-sol", "powerful", [RESPONSES_ENDPOINT, "ws:/responses"]),
    pickerEntry("gpt-5.6-luna", "lightweight", [RESPONSES_ENDPOINT]),
    pickerEntry("gpt-6-luna", "lightweight", [RESPONSES_ENDPOINT]),
    // No policy and no category, as Copilot lists grok: pickable, sorted after every tier.
    {
      id: "grok-4.7",
      model_picker_enabled: true,
      capabilities: { type: "chat" },
      supported_endpoints: [RESPONSES_ENDPOINT],
    },
    {
      ...pickerEntry("gpt-5-mini", "lightweight", [RESPONSES_ENDPOINT]),
      policy: { state: "disabled" },
    },
    // Skipped: no picker (the legacy ids), embeddings, a blank id, junk.
    { id: "gpt-4o", model_picker_enabled: false, capabilities: { type: "chat" } },
    {
      id: "text-embedding-3-small",
      model_picker_enabled: true,
      capabilities: { type: "embeddings" },
    },
    { id: "", model_picker_enabled: true, capabilities: { type: "chat" } },
    "junk",
  ],
};

function pickerEntry(id: string, category: string, endpoints: string[]): Record<string, unknown> {
  return {
    id,
    model_picker_enabled: true,
    model_picker_category: category,
    policy: { state: "enabled", terms: "" },
    capabilities: { type: "chat" },
    supported_endpoints: endpoints,
  };
}

test("parseAvailableModels keeps the picker-enabled chat models in catalog order, whatever their policy flag says; the picks follow Copilot's picker tiers, the first listed on a tie, within the wire the key needs", () => {
  const models = parseAvailableModels(AVAILABILITY_BODY);
  expect(models).toEqual([
    {
      id: "claude-sonnet-5.5",
      category: "versatile",
      endpoints: ["/v1/messages", "/chat/completions"],
    },
    { id: "claude-haiku-5.5", category: "lightweight", endpoints: ["/v1/messages"] },
    { id: "gpt-6-sol", category: "powerful", endpoints: [RESPONSES_ENDPOINT, "ws:/responses"] },
    { id: "gpt-5.6-luna", category: "lightweight", endpoints: [RESPONSES_ENDPOINT] },
    { id: "gpt-6-luna", category: "lightweight", endpoints: [RESPONSES_ENDPOINT] },
    { id: "grok-4.7", category: null, endpoints: [RESPONSES_ENDPOINT] },
    { id: "gpt-5-mini", category: "lightweight", endpoints: [RESPONSES_ENDPOINT] },
  ]);
  expect(parseAvailableModels({})).toEqual([]);
  expect(parseAvailableModels(null)).toEqual([]);

  // The wire axis: any chat model takes the first lightweight listed (the haiku); the Responses
  // wire skips it for the first lightweight model serving /responses.
  expect(cheapestAvailableModel(models, "any")).toBe("claude-haiku-5.5");
  expect(cheapestAvailableModel(models, "responses")).toBe("gpt-5.6-luna");
  expect(cheapestAvailableModel(models.slice(0, 2), "responses")).toBeNull();
  // Without tiers the catalog's order decides; an untiered model loses to any tiered one.
  const untiered: AvailableModel[] = [
    { id: "first", category: null, endpoints: [] },
    { id: "second", category: null, endpoints: [] },
  ];
  expect(cheapestAvailableModel(untiered, "any")).toBe("first");
  expect(
    cheapestAvailableModel(
      [...untiered, { id: "tiered", category: "powerful", endpoints: [] }],
      "any",
    ),
  ).toBe("tiered");
  expect(cheapestAvailableModel([], "any")).toBeNull();

  // The pick over a view: an alias's target when the catalog lists it and it serves the wire;
  // else the cheapest serving the wire; null when nothing does.
  const view: CatalogView = {
    models,
    aliases: { "gpt-small": "gpt-6-luna", "claude-small": "claude-haiku-5.5" },
  };
  expect(catalogModelPick(view, "gpt-small", "responses")).toEqual({
    model: "gpt-6-luna",
    source: "alias",
  });
  expect(catalogModelPick(view, "claude-small", "any")).toEqual({
    model: "claude-haiku-5.5",
    source: "alias",
  });
  // The haiku serves no Responses call: the alias falls to the cheapest Responses model.
  expect(catalogModelPick(view, "claude-small", "responses")).toEqual({
    model: "gpt-5.6-luna",
    source: "fallback",
  });
  // An alias the map lacks, or whose target no pickable row carries, falls back the same way.
  expect(catalogModelPick(view, "gpt-latest", "any")).toEqual({
    model: "claude-haiku-5.5",
    source: "fallback",
  });
  expect(
    catalogModelPick({ models, aliases: { "gpt-small": "gpt-4o" } }, "gpt-small", "responses"),
  ).toEqual({ model: "gpt-5.6-luna", source: "fallback" });
  expect(catalogModelPick({ models: [], aliases: {} }, "gpt-small", "responses")).toBeNull();
  expect(
    catalogModelPick(
      { models: models.slice(0, 2), aliases: view.aliases },
      "gpt-small",
      "responses",
    ),
  ).toBeNull();
});

// GitHub's models-and-pricing page files Luna under Lightweight and Terra under Versatile
// (https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing), so the id
// grammar's reduced tiers (isReducedGpt) would pick the mid tier for "small"; Copilot's tier field
// is what the alias reads.
test("smallGptAlias: the newest lightweight GPT by Copilot's tier, fewer qualifier tokens on a version tie, the first listed on a full tie; absent without a lightweight GPT", () => {
  const row = (id: string, category: string | null): AvailableModel => ({
    id,
    category,
    endpoints: [RESPONSES_ENDPOINT],
  });
  const cases: { name: string; available: AvailableModel[]; alias?: string }[] = [
    {
      name: "the newest lightweight over newer versatile and powerful ids",
      available: [
        row("gpt-6.3-astra", "powerful"),
        row("gpt-6.1-terra", "versatile"),
        row("gpt-5.6-luna", "lightweight"),
        row("gpt-6-luna", "lightweight"),
        row("gpt-5.4-nano", "lightweight"),
      ],
      alias: "gpt-6-luna",
    },
    {
      name: "fewer qualifier tokens win a version tie, whichever is listed first",
      available: [row("gpt-6-luna-utility", "lightweight"), row("gpt-6-luna", "lightweight")],
      alias: "gpt-6-luna",
    },
    {
      name: "the first listed wins a full tie",
      available: [row("gpt-6-nano", "lightweight"), row("gpt-6-luna", "lightweight")],
      alias: "gpt-6-nano",
    },
    {
      name: "a lightweight model of another vendor never qualifies",
      available: [row("claude-haiku-5.5", "lightweight"), row("gpt-6-sol", "powerful")],
    },
    {
      name: "a GPT without a tier never qualifies",
      available: [row("gpt-6-luna", null)],
    },
  ];
  for (const c of cases) {
    expect(smallGptAlias(c.available), c.name).toEqual(
      c.alias === undefined ? {} : { "gpt-small": c.alias },
    );
  }
});

// What would drift silently: a hidden (picker-disabled) haiku becoming `claude-small`.
test("catalogViewOf: the small picks are read over the pickable rows alone, while the alias map still covers every catalog row", () => {
  // A picker-disabled lightweight GPT and a picker-disabled newer haiku are in the catalog's alias
  // input (gpt-latest skips the GPT as a reduced tier; the haiku takes the family alias) and out
  // of the pickable rows, so neither small pick names them; a picker-disabled frontier Claude
  // model still gets its family alias and claude-latest.
  const hidden = (entry: Record<string, unknown>) => ({ ...entry, model_picker_enabled: false });
  const body = {
    data: [
      pickerEntry("gpt-6-luna", "lightweight", [RESPONSES_ENDPOINT]),
      hidden(pickerEntry("gpt-7-luna", "lightweight", [RESPONSES_ENDPOINT])),
      pickerEntry("gpt-6-sol", "powerful", [RESPONSES_ENDPOINT]),
      pickerEntry("claude-haiku-5.5", "lightweight", ["/v1/messages"]),
      hidden(pickerEntry("claude-haiku-6", "lightweight", ["/v1/messages"])),
      hidden(pickerEntry("claude-fable-5", "powerful", ["/v1/messages"])),
    ],
  };
  const view = catalogViewOf(body);
  expect(view.models.map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6-sol", "claude-haiku-5.5"]);
  expect(view.aliases).toMatchObject({
    "gpt-small": "gpt-6-luna",
    "gpt-latest": "gpt-6-sol",
    "claude-small": "claude-haiku-5.5",
    "claude-latest": "claude-fable-5",
    fable: "claude-fable-5",
    haiku: "claude-haiku-6",
  });
  // Hidden rows alone still alias and name no small pick.
  expect(
    catalogViewOf({
      data: [
        hidden(pickerEntry("gpt-7-luna", "lightweight", [RESPONSES_ENDPOINT])),
        hidden(pickerEntry("claude-haiku-6", "lightweight", ["/v1/messages"])),
      ],
    }),
  ).toEqual({
    models: [],
    aliases: {
      "claude-haiku-6[1m]": "claude-haiku-6",
      haiku: "claude-haiku-6",
      "haiku[1m]": "claude-haiku-6",
    },
  });
  expect(catalogViewOf({}).aliases).toEqual({});
});
