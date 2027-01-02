# Changelog

## [5.1.1](https://github.com/Vivswan/copilot-env/compare/v5.1.0...v5.1.1) (2027-01-02)


### Bug Fixes

* **clis:** hand the OpenCode installer the npm registry this machine is configured for ([#700](https://github.com/Vivswan/copilot-env/issues/700)) ([952e3c7](https://github.com/Vivswan/copilot-env/commit/952e3c78a93d42acbce709535ff7e7306dfec148))

## [5.1.0](https://github.com/Vivswan/copilot-env/compare/v5.0.14...v5.1.0) (2026-12-31)


### Features

* **cost:** add --reindex to rebuild the usage index from every log ([#696](https://github.com/Vivswan/copilot-env/issues/696)) ([710a335](https://github.com/Vivswan/copilot-env/commit/710a3355633dda6d7a5729048293f9bb39f8e2a6))

## [5.0.14](https://github.com/Vivswan/copilot-env/compare/v5.0.13...v5.0.14) (2026-12-26)


### Bug Fixes

* **antigravity:** agy's system prompt reaches Claude models on both routes to Copilot ([#683](https://github.com/Vivswan/copilot-env/issues/683)) ([cb1ed25](https://github.com/Vivswan/copilot-env/commit/cb1ed2561819965c988e4d12642fb624d80cedf7))

## [5.0.13](https://github.com/Vivswan/copilot-env/compare/v5.0.12...v5.0.13) (2026-12-22)


### Features

* **telemetry:** turn off each agent's telemetry where it has a switch ([#682](https://github.com/Vivswan/copilot-env/issues/682)) ([7016dc7](https://github.com/Vivswan/copilot-env/commit/7016dc7137837bbb38a71b24ab5f56ce91e2c180))


### Bug Fixes

* **claude:** direct mode leaves CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS unset, so MCP tool search stays on ([#679](https://github.com/Vivswan/copilot-env/issues/679)) ([a0d4006](https://github.com/Vivswan/copilot-env/commit/a0d40065d28ab88a12dac6cd29302e7e98028e8f))
* **usage:** the generator budgets an archived Codex session by its inflated bytes ([#681](https://github.com/Vivswan/copilot-env/issues/681)) ([d49b60f](https://github.com/Vivswan/copilot-env/commit/d49b60f597f5fb6461d524b4c2eea83c803afad5))

## [5.0.12](https://github.com/Vivswan/copilot-env/compare/v5.0.11...v5.0.12) (2026-12-22)


### Features

* **config:** the listing is one line per key ([#673](https://github.com/Vivswan/copilot-env/issues/673)) ([431717e](https://github.com/Vivswan/copilot-env/commit/431717ed3a9e2190beece320e91b12407dc4cce0))
* **config:** the small-model defaults follow the catalog's lightweight tier as gpt-small; claude-small joins the aliases ([#672](https://github.com/Vivswan/copilot-env/issues/672)) ([1e0a9dc](https://github.com/Vivswan/copilot-env/commit/1e0a9dcb2074ca7a88378f996e06879dd22f4682))
* **mcp:** web-search MCP server in every agent; agent mcp replaces agent claude mcp ([#674](https://github.com/Vivswan/copilot-env/issues/674)) ([97ba9c5](https://github.com/Vivswan/copilot-env/commit/97ba9c55d1c25ac45343e752b861c8c0a53f892d))
* **models:** the listings show each alias beside the model it resolves to, and --json carries the map ([#670](https://github.com/Vivswan/copilot-env/issues/670)) ([e3bb761](https://github.com/Vivswan/copilot-env/commit/e3bb761368352112d2710069261f1de28b8443ed))


### Bug Fixes

* **models:** claude-small picks only pickable models, as gpt-small does ([#675](https://github.com/Vivswan/copilot-env/issues/675)) ([82a5851](https://github.com/Vivswan/copilot-env/commit/82a5851dc7ccec46e0e3178e580136c51e62df94))
* **probe:** a named profile's probe.* override reaches its Direct probe ([#677](https://github.com/Vivswan/copilot-env/issues/677)) ([0e7ccea](https://github.com/Vivswan/copilot-env/commit/0e7ccea4790cf3fbdcbe35ccdb1bed120ddc1a9a))

## [5.0.11](https://github.com/Vivswan/copilot-env/compare/v5.0.10...v5.0.11) (2026-12-15)


### Features

* **config:** `<agent>.enabled` picks the agents copilot-env manages; the selection flags on init, add, sync, and check go ([#668](https://github.com/Vivswan/copilot-env/issues/668)) ([390ec65](https://github.com/Vivswan/copilot-env/commit/390ec6550f4b56361d5646017c41d0163d4b1c38))

## [5.0.10](https://github.com/Vivswan/copilot-env/compare/v5.0.9...v5.0.10) (2026-12-14)


### Bug Fixes

* **identity:** the models view ends with the switch hint; the count line and the table indent go ([#665](https://github.com/Vivswan/copilot-env/issues/665)) ([a471513](https://github.com/Vivswan/copilot-env/commit/a471513b0040f2a4d908475892c71f866588bd73))
* **update:** the release lookup carries the GitHub token at hand and retries a refused read ([#666](https://github.com/Vivswan/copilot-env/issues/666)) ([b953c5d](https://github.com/Vivswan/copilot-env/commit/b953c5ded22291ac6dd135481848e534559b8d60))

## [5.0.9](https://github.com/Vivswan/copilot-env/compare/v5.0.8...v5.0.9) (2026-12-11)


### Features

* **clis:** install and probe the OpenCode CLI ([#646](https://github.com/Vivswan/copilot-env/issues/646)) ([ae7fb85](https://github.com/Vivswan/copilot-env/commit/ae7fb85ae84c9226129f665b6136d3b7becac153))
* **cost:** fold OpenCode sessions into agent cost ([#651](https://github.com/Vivswan/copilot-env/issues/651)) ([3ea363a](https://github.com/Vivswan/copilot-env/commit/3ea363a5cbaf1319503258dfa94b2fd1f6d9ced6))
* **grok:** every table declares the reasoning efforts Copilot lists for its model ([#642](https://github.com/Vivswan/copilot-env/issues/642)) ([6a7750c](https://github.com/Vivswan/copilot-env/commit/6a7750cac3976599ede9bc980e8388a9c1bdaf4b))
* **opencode:** wire OpenCode to Copilot as a fifth harness, Direct or proxy ([#647](https://github.com/Vivswan/copilot-env/issues/647)) ([2598778](https://github.com/Vivswan/copilot-env/commit/2598778116ac1e77a93d58ef2c35f297f0223011))


### Bug Fixes

* **auth:** an already-authenticated profile prints the fact, not a flag menu ([#662](https://github.com/Vivswan/copilot-env/issues/662)) ([e4af2b8](https://github.com/Vivswan/copilot-env/commit/e4af2b8e69b77c290e09ea343b20085712b52442))
* **clis:** the Copilot and Grok rc rows plan from the login shell when SHELL is unset ([#649](https://github.com/Vivswan/copilot-env/issues/649)) ([080b580](https://github.com/Vivswan/copilot-env/commit/080b5808e705fb01d1fc0d672dc34bd0fb973173))
* **clis:** the live ledger names every installer's rc append, as the dry run plans them ([#657](https://github.com/Vivswan/copilot-env/issues/657)) ([fa217e9](https://github.com/Vivswan/copilot-env/commit/fa217e9b88b78ea8bf39075eecec519f4ea35d0d))
* **cost:** the report ends at the disclaimer; the sources explanation and the flag hint go ([#661](https://github.com/Vivswan/copilot-env/issues/661)) ([92526b3](https://github.com/Vivswan/copilot-env/commit/92526b3a5c15c63431e95b0c3e642e019c150f66))
* **grok:** a wired shell stops grok re-linking agent, and health reports the link ([#643](https://github.com/Vivswan/copilot-env/issues/643)) ([f9e01d0](https://github.com/Vivswan/copilot-env/commit/f9e01d06952a95c7c4f9d0a9f04cfe0f14b9a728))
* **identity:** the identity view drops its three mechanism notes ([#664](https://github.com/Vivswan/copilot-env/issues/664)) ([cba0acd](https://github.com/Vivswan/copilot-env/commit/cba0acd23779b010af6822932f473d7dbe15db42))
* **init:** the closing box lists each agent's launchers on its row and drops the run, cost, and profile sections ([#655](https://github.com/Vivswan/copilot-env/issues/655)) ([896f6f0](https://github.com/Vivswan/copilot-env/commit/896f6f043f86769fad654b58589b59e20a3b707d))
* **models:** the models listing names the route the profile is wired to ([#652](https://github.com/Vivswan/copilot-env/issues/652)) ([866638d](https://github.com/Vivswan/copilot-env/commit/866638d53963bec7764bf2573aaf35b50873ff16))
* **profile:** a named check or health on a Direct profile never resolves a proxy port ([#659](https://github.com/Vivswan/copilot-env/issues/659)) ([758967f](https://github.com/Vivswan/copilot-env/commit/758967f2241327dfc1401efd059f6a1db5fd530b))
* **proxy:** agent start names the device id file the proxy creates on its first start ([#656](https://github.com/Vivswan/copilot-env/issues/656)) ([30a6005](https://github.com/Vivswan/copilot-env/commit/30a6005758c5a5e90ee9c3c310cfe0aaf25f2743))
* **wire:** named launches heal, identical in-place writes read unchanged, one OpenCode key order ([#658](https://github.com/Vivswan/copilot-env/issues/658)) ([b2044fa](https://github.com/Vivswan/copilot-env/commit/b2044fa79bca1498e6a680a42bbf01c176741fbb))
* **wire:** the next-step line after add and init names the auth command without its flags ([#663](https://github.com/Vivswan/copilot-env/issues/663)) ([0383588](https://github.com/Vivswan/copilot-env/commit/0383588aacb31f8c8db12ec275b56458832fb50d))

## [5.0.8](https://github.com/Vivswan/copilot-env/compare/v5.0.7...v5.0.8) (2026-12-11)


### Features

* **clis:** install and probe the Grok CLI ([#626](https://github.com/Vivswan/copilot-env/issues/626)) ([904c60d](https://github.com/Vivswan/copilot-env/commit/904c60d3cc09cc8f6f55ce76fa165c9cbc2d0245))
* **cost:** fold Grok sessions into agent cost ([#627](https://github.com/Vivswan/copilot-env/issues/627)) ([b5215bb](https://github.com/Vivswan/copilot-env/commit/b5215bbc3a3f7af79455a31a8a554654d369ab89))
* **grok:** every Copilot chat model as a table, on the route it lists ([#638](https://github.com/Vivswan/copilot-env/issues/638)) ([ef899c4](https://github.com/Vivswan/copilot-env/commit/ef899c49e6cd0963017bfb4edb72126de7b41dbf))
* **grok:** wire grok to Copilot as a fourth harness, Direct or proxy ([#628](https://github.com/Vivswan/copilot-env/issues/628)) ([590fb0e](https://github.com/Vivswan/copilot-env/commit/590fb0ef948c8f0b630a0d837470b56c22f7a16c))


### Bug Fixes

* **antigravity:** form agy's Direct identity under its own User-Agent ([#635](https://github.com/Vivswan/copilot-env/issues/635)) ([90b18b5](https://github.com/Vivswan/copilot-env/commit/90b18b559df6a4a276547601a4b43d1ca9d54827))
* **clis:** copilot-env removes grok's second name "agent" after installing grok ([#640](https://github.com/Vivswan/copilot-env/issues/640)) ([b401433](https://github.com/Vivswan/copilot-env/commit/b40143368a992c5f456a902649f204dedf644292))
* **clis:** the Claude and Antigravity disclosures match their installers ([#630](https://github.com/Vivswan/copilot-env/issues/630)) ([9dd476b](https://github.com/Vivswan/copilot-env/commit/9dd476b906a6739be6f529874ee153a4c3477975))
* **dry-run:** the plan names what each installer would write ([#629](https://github.com/Vivswan/copilot-env/issues/629)) ([62c036b](https://github.com/Vivswan/copilot-env/commit/62c036b7eca5292eb68e066acb9915ebd694b366))
* **health:** health and init find grok at its install dir, one look for every site ([#641](https://github.com/Vivswan/copilot-env/issues/641)) ([7c127e2](https://github.com/Vivswan/copilot-env/commit/7c127e2955cae84e73fc5faf441377b913cfa4d8))
* **identity:** the view shows the identity each harness sends ([#634](https://github.com/Vivswan/copilot-env/issues/634)) ([3e44c7c](https://github.com/Vivswan/copilot-env/commit/3e44c7c3e3c9945e0a4b2829eb755be004476d62))
* **launch:** grok is found at its install dir when PATH lacks it ([#637](https://github.com/Vivswan/copilot-env/issues/637)) ([71d190c](https://github.com/Vivswan/copilot-env/commit/71d190cd61284cc7123a8794e4f4d69beb694569))
* **shell:** a launcher takes its name over a bash or zsh alias of the same name ([#636](https://github.com/Vivswan/copilot-env/issues/636)) ([6a23324](https://github.com/Vivswan/copilot-env/commit/6a23324a9972a12ec9596b6f5f8e13e6d0c13070))

## [5.0.7](https://github.com/Vivswan/copilot-env/compare/v5.0.6...v5.0.7) (2026-12-08)


### Features

* **identity:** one view in place of three tables ([#614](https://github.com/Vivswan/copilot-env/issues/614)) ([d10c441](https://github.com/Vivswan/copilot-env/commit/d10c44128192ce31c8ed44ae5abbc02f5866b302))
* **identity:** pick the identity from a menu when --set has no value ([#615](https://github.com/Vivswan/copilot-env/issues/615)) ([92be2e1](https://github.com/Vivswan/copilot-env/commit/92be2e1677e45a248de9ccc5acdb94fcf91bed3b))
* **models:** the per-agent list shows only what that agent can call ([#624](https://github.com/Vivswan/copilot-env/issues/624)) ([cabeeff](https://github.com/Vivswan/copilot-env/commit/cabeefff3b33b8084a27387eb03a17f5b45c173c))
* **shell:** clis --no-rc installs the CLIs and writes no shell block ([#620](https://github.com/Vivswan/copilot-env/issues/620)) ([df6ccf1](https://github.com/Vivswan/copilot-env/commit/df6ccf1ef0f5176dfdc274d5ca5201f3578901a1))


### Bug Fixes

* **cli:** refuse a second agent flag at the parse on a one-agent verb ([#623](https://github.com/Vivswan/copilot-env/issues/623)) ([7493871](https://github.com/Vivswan/copilot-env/commit/7493871357f1ecd05353f26fdb43dbd95ad2e1b0))
* **models:** no model rule reads the catalog's policy flag ([0ba652e](https://github.com/Vivswan/copilot-env/commit/0ba652e41b90f73b000dd254a68b8bac5c6b179f))
* **terminal:** paint colors with the built-in styleText, not hand-written escapes ([#613](https://github.com/Vivswan/copilot-env/issues/613)) ([6a85a01](https://github.com/Vivswan/copilot-env/commit/6a85a01b6e6f566452089ad0daba9d4ab9bee23a))


### Performance Improvements

* **identity:** the view asks Copilot for each catalog once ([0ba652e](https://github.com/Vivswan/copilot-env/commit/0ba652e41b90f73b000dd254a68b8bac5c6b179f))

## [5.0.6](https://github.com/Vivswan/copilot-env/compare/v5.0.5...v5.0.6) (2026-12-07)


### Features

* **init:** wire one agent at a time with --claude, --codex, --antigravity ([#607](https://github.com/Vivswan/copilot-env/issues/607)) ([5bfbd9b](https://github.com/Vivswan/copilot-env/commit/5bfbd9b36cd2b705464f96c0eb9fdb3771126863))
* **profile:** a Copilot identity per agent on Direct ([#609](https://github.com/Vivswan/copilot-env/issues/609)) ([65eb0a2](https://github.com/Vivswan/copilot-env/commit/65eb0a2c6a6ea9d1a052e1c7d91e605a107939bb))


### Bug Fixes

* **antigravity:** wire agy by its environment alone, and say so ([#608](https://github.com/Vivswan/copilot-env/issues/608)) ([41241b0](https://github.com/Vivswan/copilot-env/commit/41241b016924f3f92c42acead56c16520db38d61))
* **os:** settle a child wait when bun drops the exit on macOS ([#610](https://github.com/Vivswan/copilot-env/issues/610)) ([e7889f3](https://github.com/Vivswan/copilot-env/commit/e7889f3e207ccf6f86d10230de61152cdec64755))

## [5.0.5](https://github.com/Vivswan/copilot-env/compare/v5.0.4...v5.0.5) (2026-12-07)


### Features

* **agents:** register each agent CLI as one harness ([#590](https://github.com/Vivswan/copilot-env/issues/590)) ([c81249c](https://github.com/Vivswan/copilot-env/commit/c81249c6fc1ce87096469f2710685c24b53318fc))
* **antigravity:** wire agy to Copilot as a third harness, Direct or proxy ([#604](https://github.com/Vivswan/copilot-env/issues/604)) ([9f66d61](https://github.com/Vivswan/copilot-env/commit/9f66d61688a10bb3e71ef228087803e5fcb4bbff))
* **cli:** group the help by what the reader does and name the agent commands by their tree ([#599](https://github.com/Vivswan/copilot-env/issues/599)) ([784f99f](https://github.com/Vivswan/copilot-env/commit/784f99fe4d236164e83e9a3d9bfafd191ad6cfac))
* **clis:** install and probe the Antigravity CLI ([#603](https://github.com/Vivswan/copilot-env/issues/603)) ([57daac5](https://github.com/Vivswan/copilot-env/commit/57daac554a829aa50d4ee081ee4ba365853b4ca8))
* **cost:** fold Antigravity transcripts into agent cost ([#605](https://github.com/Vivswan/copilot-env/issues/605)) ([cd0dc7e](https://github.com/Vivswan/copilot-env/commit/cd0dc7e5cd769dc258ab8534300e68452a95a264))
* **lint:** mirror tests to their subjects, refuse stale repository paths, and keep the help groups and the command folders equal ([#600](https://github.com/Vivswan/copilot-env/issues/600)) ([2741df9](https://github.com/Vivswan/copilot-env/commit/2741df9b578c52a23457d24c4febb94fa4054c68))


### Bug Fixes

* **commands:** land the start's heartbeats through recordHeartbeat, and fold the source helpers onto their libraries and the registry ([#602](https://github.com/Vivswan/copilot-env/issues/602)) ([ff10289](https://github.com/Vivswan/copilot-env/commit/ff10289ea88e720c28943f95c33a995cb3b4890c))
* **lint:** resolve a file to its longest layer prefix, cap folder width, and ban e2e helpers by basename ([#591](https://github.com/Vivswan/copilot-env/issues/591)) ([0905680](https://github.com/Vivswan/copilot-env/commit/090568062365af6122655521de6a42232bbac11d))

## [5.0.4](https://github.com/Vivswan/copilot-env/compare/v5.0.3...v5.0.4) (2026-11-30)


### Bug Fixes

* **cli:** paint help and hint text in a grey a dark terminal can show ([#562](https://github.com/Vivswan/copilot-env/issues/562)) ([6f01cd5](https://github.com/Vivswan/copilot-env/commit/6f01cd5115a2461a35940fad9cc07520613c7a30))
* **models:** show which client identity lists each model in the Direct listing ([#580](https://github.com/Vivswan/copilot-env/issues/580)) ([f0f36e8](https://github.com/Vivswan/copilot-env/commit/f0f36e86034a30240823e3904371c8e6430bc443))
* tell knip that bun provides undici, and drop the dead pgrep ignore ([#578](https://github.com/Vivswan/copilot-env/issues/578)) ([6b74c01](https://github.com/Vivswan/copilot-env/commit/6b74c0141f554f22cdc3ab78302853a457e8cce5))

## [5.0.3](https://github.com/Vivswan/copilot-env/compare/v5.0.2...v5.0.3) (2026-10-28)


### Features

* **claude:** a Claude Desktop entry names the agent launcher and its arguments as the credential helper, and the generated helper scripts go ([#534](https://github.com/Vivswan/copilot-env/issues/534)) ([65200e7](https://github.com/Vivswan/copilot-env/commit/65200e7848dc8f7abc3bd4aef8dcb4ab57bda6a8))
* **lint:** a literal message-shape lint holds scannable headlines under 72 columns and a lead to its actions ([#524](https://github.com/Vivswan/copilot-env/issues/524)) ([3461bf1](https://github.com/Vivswan/copilot-env/commit/3461bf17b607ed119433a8e5d800417f7a5b5231))
* **proxy:** a model default the daemon's catalog lacks gives way to its cheapest listed model, and small-model lands on smallModels.copilot ([#527](https://github.com/Vivswan/copilot-env/issues/527)) ([c710eb1](https://github.com/Vivswan/copilot-env/commit/c710eb18b6ae959227a6f198e1c124f92170d1f2))


### Bug Fixes

* **ci:** main passes the fleet's standard-checks: the member-shape sweep, a type-only child_process import, and two CVE bumps ([#530](https://github.com/Vivswan/copilot-env/issues/530)) ([83a362e](https://github.com/Vivswan/copilot-env/commit/83a362eeaa81d6ed03609fb29fcf547fea8438ae))
* **cli:** seven prose instruction tails take the scannable shape, two inherited header comments shrink, and the table test uses withColumns ([#523](https://github.com/Vivswan/copilot-env/issues/523)) ([f465caf](https://github.com/Vivswan/copilot-env/commit/f465caf5ce233b72b955e3f6a1fd29bb7df17379))

## [5.0.2](https://github.com/Vivswan/copilot-env/compare/v5.0.1...v5.0.2) (2026-10-18)


### ⚠ BREAKING CHANGES

* the health ids bootstrap.deno and proxy.sidecar are gone: bootstrap.runtime replaces bootstrap.deno, and proxy.resolved's value carries installed; proxy.responses.websocket defaults to false

### Features

* **auth:** every auth surface names the GitHub account ([#468](https://github.com/Vivswan/copilot-env/issues/468)) ([e97553b](https://github.com/Vivswan/copilot-env/commit/e97553bd09d9b596b2f228d235cdbe7974c61068))
* **claude:** the Claude Desktop entries set only what the app's default does not: high default effort and the built-in browser ([#506](https://github.com/Vivswan/copilot-env/issues/506)) ([9f032fc](https://github.com/Vivswan/copilot-env/commit/9f032fc739464d8656cca1e312acddfad06d6d9e))
* **shell:** agent shell --clis installs the agent CLIs through their vendors' installers and turns the launchers on ([#520](https://github.com/Vivswan/copilot-env/issues/520)) ([8190a7e](https://github.com/Vivswan/copilot-env/commit/8190a7ef46d3bdc9a755bcc49264fcdc9dbab131))
* the CLI and the proxy daemon run on bun ([25dc6b3](https://github.com/Vivswan/copilot-env/commit/25dc6b3d4674291e7e3befa24bd23a4b4c2583d8))


### Bug Fixes

* **auth:** gh-cli follows gh's active account only when the user picks auto ([#490](https://github.com/Vivswan/copilot-env/issues/490)) ([abc2d75](https://github.com/Vivswan/copilot-env/commit/abc2d755889f58e59eef5ce2fafa439c9bf30804))
* **auth:** the remaining auth messages take the scannable shape ([#515](https://github.com/Vivswan/copilot-env/issues/515)) ([7dde3f9](https://github.com/Vivswan/copilot-env/commit/7dde3f90a34990b74085f1c326b702bb5d2ca14d))
* **ci:** the live-probe jobs install the agent CLIs through their vendors' installers ([#521](https://github.com/Vivswan/copilot-env/issues/521)) ([46f3bca](https://github.com/Vivswan/copilot-env/commit/46f3bca0f2aa026cf7005cb2de7796847442f253))
* **ci:** the PowerShell lint retries the gallery registration, and agent shell --clis names npm's error when its listing fails ([#508](https://github.com/Vivswan/copilot-env/issues/508)) ([5732e3a](https://github.com/Vivswan/copilot-env/commit/5732e3a5d65bf7ec294a4dd7189606d45d66d0d2))
* **cli:** a scannable message is laid out by the printer at its stream's width ([#519](https://github.com/Vivswan/copilot-env/issues/519)) ([375f91d](https://github.com/Vivswan/copilot-env/commit/375f91d253a9a29ffc68b258039785056344f3fb))
* **cli:** every yes/no and secret prompt draws through @clack/prompts, imported from one module ([#505](https://github.com/Vivswan/copilot-env/issues/505)) ([8251769](https://github.com/Vivswan/copilot-env/commit/82517692061fb8f2ea8778d5c8ca97d0c3ff1d18))
* **cli:** one scannable shape for multi-part messages, and the auth refusals use it ([#509](https://github.com/Vivswan/copilot-env/issues/509)) ([d9db232](https://github.com/Vivswan/copilot-env/commit/d9db232ad2041d779037846be5b583dcc3bacb69))
* **cli:** the 5.0.1 migration names the host's kill command, and the message-shape tests share their helpers ([#516](https://github.com/Vivswan/copilot-env/issues/516)) ([cdbecfe](https://github.com/Vivswan/copilot-env/commit/cdbecfebe3eeebd35d66f888cd8b85a32372d697))
* **cli:** the agent wiring and config messages take the scannable shape ([#514](https://github.com/Vivswan/copilot-env/issues/514)) ([55498b3](https://github.com/Vivswan/copilot-env/commit/55498b3b234d2349dfffa2a1c4edced9b474cffe))
* **cli:** the install, update, uninstall, and shell messages take the scannable shape ([#510](https://github.com/Vivswan/copilot-env/issues/510)) ([40924a9](https://github.com/Vivswan/copilot-env/commit/40924a90e72fbafb4fbb5936dd9003562bd786c6))
* **cli:** the log keeps its fancy format on a piped stderr, as before the bun move ([#500](https://github.com/Vivswan/copilot-env/issues/500)) ([c12cf9a](https://github.com/Vivswan/copilot-env/commit/c12cf9a384bd3acc2e40f3ebc4271599471f93e0))
* **cli:** the logger prints a scannable command row on one line ([#517](https://github.com/Vivswan/copilot-env/issues/517)) ([e5d1871](https://github.com/Vivswan/copilot-env/commit/e5d18719314cc33633042173f4e5ee6635581c12))
* **cli:** the profile wiring and cost messages take the scannable shape ([#512](https://github.com/Vivswan/copilot-env/issues/512)) ([58ded7f](https://github.com/Vivswan/copilot-env/commit/58ded7fa31c7abf90a9337f790e12928eec31d17))
* **cli:** the remaining paragraph messages take the scannable shape, and the cost headlines drop their prefixes ([#518](https://github.com/Vivswan/copilot-env/issues/518)) ([bdd7403](https://github.com/Vivswan/copilot-env/commit/bdd740317ebfadb021cda1fda11930c8c1e08d55))
* **cli:** the select prompt redraws cleanly on arrow keys under bun ([#489](https://github.com/Vivswan/copilot-env/issues/489)) ([ddff500](https://github.com/Vivswan/copilot-env/commit/ddff50099203061e39c632c1898fe739d8170e3e))
* **codex:** the dump budget starts once codex is found ([#480](https://github.com/Vivswan/copilot-env/issues/480)) ([545e5ed](https://github.com/Vivswan/copilot-env/commit/545e5edd1f2aa88f094e09e070d57e0a45f481c3))
* command looks get 30 s before they read as unproven ([#491](https://github.com/Vivswan/copilot-env/issues/491)) ([c5634d9](https://github.com/Vivswan/copilot-env/commit/c5634d993db7514e320d1c53353d8230a4ec5d29))
* **config:** the proxy floor rises to 2.2.2, the first release that writes config.json atomically, so the reader stops retrying ([4d10a2c](https://github.com/Vivswan/copilot-env/commit/4d10a2c03b247ab2cfc5087efeecac5d5b39ccf0))
* **cost:** a failed fetch prices from the last cached copy and names its day; no price is built in ([#495](https://github.com/Vivswan/copilot-env/issues/495)) ([f4068d2](https://github.com/Vivswan/copilot-env/commit/f4068d23e046423f090e18fa5fae11b8d97f2c33))
* **cost:** price from GitHub's rate card first, OpenRouter for the rest, no built-in table ([#456](https://github.com/Vivswan/copilot-env/issues/456)) ([4ff4d47](https://github.com/Vivswan/copilot-env/commit/4ff4d471746c3ebcb4dac3985f9be676264a481c))
* **daemon:** the start, stop, and float messages take the scannable shape ([#513](https://github.com/Vivswan/copilot-env/issues/513)) ([2c9df27](https://github.com/Vivswan/copilot-env/commit/2c9df276c847c7de85f6e1cfeea9385a58a2a9e6))
* **deps:** refresh the lock so the transitive advisories clear ([#467](https://github.com/Vivswan/copilot-env/issues/467)) ([25db7e4](https://github.com/Vivswan/copilot-env/commit/25db7e44859c5d0194687dd5070faea0540e9b72))
* every look or scan the CLI spawns returns within a bound ([#486](https://github.com/Vivswan/copilot-env/issues/486)) ([46d12d3](https://github.com/Vivswan/copilot-env/commit/46d12d30efbe8af73488a981cf17606f910eaf4e))
* **hooks:** the pre-commit hook installs nothing and names the bootstrap when a tool is missing ([#438](https://github.com/Vivswan/copilot-env/issues/438)) ([d8f6888](https://github.com/Vivswan/copilot-env/commit/d8f6888b27c2c720ddcbdc24442bff7ca9bb8cca))
* **install:** install.ps1 downloads through PowerShell's web cmdlets when curl.exe is absent ([#492](https://github.com/Vivswan/copilot-env/issues/492)) ([4db8c4e](https://github.com/Vivswan/copilot-env/commit/4db8c4e93ef3ba54389efb6f79aac0d982d87378))
* **install:** install.sh reads the release tag without the URL's query, fragment, or trailing slash ([#496](https://github.com/Vivswan/copilot-env/issues/496)) ([8ea8135](https://github.com/Vivswan/copilot-env/commit/8ea8135b330b6190f803a3e059938f97ab7d7137))
* **migrate:** the 5.0.1 step signals the lock's pid only when its command is the deno daemon ([#507](https://github.com/Vivswan/copilot-env/issues/507)) ([718cfd8](https://github.com/Vivswan/copilot-env/commit/718cfd88bfafed65d1cf3105f42489dc57db8858))
* pre-commit hook only checks, never restages ([#408](https://github.com/Vivswan/copilot-env/issues/408)) ([0c4b871](https://github.com/Vivswan/copilot-env/commit/0c4b8718cb3b967782e2a20fce8c0a2c255d8228))
* **probe:** the Direct probe settles on the child's exit and stream ends, never on a close event bun can drop ([#497](https://github.com/Vivswan/copilot-env/issues/497)) ([fe83e51](https://github.com/Vivswan/copilot-env/commit/fe83e51bd246aa15c998f3665038a588ca9545d4))
* **profile:** reserve prototype and constructor as profile names ([#420](https://github.com/Vivswan/copilot-env/issues/420)) ([6acd248](https://github.com/Vivswan/copilot-env/commit/6acd2483417888c3621a9704668d2dc2b9dc5aaf))
* **proxy:** the responses websocket handshake carries the resolved client identity, websocket on by default again ([#493](https://github.com/Vivswan/copilot-env/issues/493)) ([261cce8](https://github.com/Vivswan/copilot-env/commit/261cce8900a3c92d9dbdeaf38e8ea4cfcb29f3dd))
* **shell:** the bashrc evals nothing when the startup resolution fails, like the PowerShell twin ([#424](https://github.com/Vivswan/copilot-env/issues/424)) ([94680d7](https://github.com/Vivswan/copilot-env/commit/94680d71bf58b7be1014420c162943a8c516f4a4))
* **shell:** the PowerShell rc re-enters its own host for the nested agent call ([#426](https://github.com/Vivswan/copilot-env/issues/426)) ([8bcc719](https://github.com/Vivswan/copilot-env/commit/8bcc719f3f2b8346877cc203b1597d79fb8cfd4c))
* **shell:** the PowerShell spawn recipe owns PSModulePath for a 5.1 child ([#432](https://github.com/Vivswan/copilot-env/issues/432)) ([719e9c0](https://github.com/Vivswan/copilot-env/commit/719e9c06c302f5ce3baa7e80edcdd011dcee0b53))
* **test:** a test process and its children have no terminal width unless the test sets one ([#504](https://github.com/Vivswan/copilot-env/issues/504)) ([713c9e7](https://github.com/Vivswan/copilot-env/commit/713c9e7217edc38a617ab840aaf07cb963fa5333))
* **test:** the launcher fails a child that ends before bun:test reports, and the idle watchdog test awaits the exit it stubs ([#502](https://github.com/Vivswan/copilot-env/issues/502)) ([7ff7879](https://github.com/Vivswan/copilot-env/commit/7ff7879046ac1fd36f0cf0a5647c7a524e851242))
* **test:** the launcher retries a file after any bun panic, not only the main thread's ([#487](https://github.com/Vivswan/copilot-env/issues/487)) ([4966d4e](https://github.com/Vivswan/copilot-env/commit/4966d4e40169cfc4d62573236c9ff8149d900583))
* **test:** two CI flakes, the pwsh rc deadline and the Windows fail-fast rerun ([#501](https://github.com/Vivswan/copilot-env/issues/501)) ([8ba3a43](https://github.com/Vivswan/copilot-env/commit/8ba3a43c47078e43f80dc4e2fb1d5fdcf673c3d6))
* **toml:** a leading BOM is encoding noise and a table is any object but a datetime, whatever smol-toml hands back ([#453](https://github.com/Vivswan/copilot-env/issues/453)) ([eb93090](https://github.com/Vivswan/copilot-env/commit/eb93090b35b2f7af66fe2205c37e46c0c32c8ce5))
* **transfer:** the import confirmation lists the apply's own change set, not a hand-kept mirror ([95aff96](https://github.com/Vivswan/copilot-env/commit/95aff9627299e010f7ea9beff12ba18cf6edc1a5))
* **windows:** the PowerShell side matches the POSIX side on PATH edits and tokenless release lookup ([#411](https://github.com/Vivswan/copilot-env/issues/411)) ([3f91a4c](https://github.com/Vivswan/copilot-env/commit/3f91a4ce35a4312d709747d96d51e453993917d9))

## [5.0.1](https://github.com/Vivswan/copilot-env/compare/v5.0.0...v5.0.1) (2026-09-30)


### Features

* **launch:** cxx bypasses codex approvals, sandbox, and hook trust ([#391](https://github.com/Vivswan/copilot-env/issues/391)) ([f21924b](https://github.com/Vivswan/copilot-env/commit/f21924bcd1fcb3ef26143314331fced224531321))


### Bug Fixes

* **auth:** a sole gh login that gh cannot serve by name follows the active account instead of failing ([#395](https://github.com/Vivswan/copilot-env/issues/395)) ([277b7b8](https://github.com/Vivswan/copilot-env/commit/277b7b8bc1ba363e94d5b3015c0b794b6bf84911))
* **cost:** keep the rate card's fetch stamp under runtime so two runs over one tree agree ([#390](https://github.com/Vivswan/copilot-env/issues/390)) ([9152841](https://github.com/Vivswan/copilot-env/commit/9152841b34be2c2d360678255c84478e6b6193a9))
* **docker:** .dvmrc is the only Deno pin; the Dockerfile ARG has no default ([#384](https://github.com/Vivswan/copilot-env/issues/384)) ([9e6478f](https://github.com/Vivswan/copilot-env/commit/9e6478fff60f5ac021719955a1d6cec8e287ac6e))
* **test:** read codex's answer as the agent_message item, not the first completed item ([#394](https://github.com/Vivswan/copilot-env/issues/394)) ([2a6df7a](https://github.com/Vivswan/copilot-env/commit/2a6df7afe0e82f7aca560281d97fff6bb07ed0d7))

## [5.0.0](https://github.com/Vivswan/copilot-env/compare/v4.0.9...v5.0.0) (2026-09-20)


### ⚠ BREAKING CHANGES

* **compat:** an install older than 4.0.0 is no longer migrated; reinstall.
* **state:** the root home holds state.json ({ global, profiles.<name>, ownership }: settings and state keys side by side, the ledger as its own map) instead of credentials.json, preferences.json, and ownership.json, under one lock; a 4.0.9 migration folds the three files, removes their lock sidecars, opencode/github_token, and codex-model-catalog.json.bak, and renames .autoupdate/state.json to .autoupdate/autoupdate.json; agent config --set/--del refuse a state key by name.
* **update:** the update verifier no longer pins the signing workflow file, the source repository id (Fulcio extension 15), or the source repository ref (Fulcio extension 14); any workflow of any repository under Vivswan's GitHub account, at any ref, may sign a release. The FAILED log markers "not signed by the release workflow" and "the download is not what GitHub Actions built from Vivswan/copilot-env" are replaced by "not signed by a GitHub Actions workflow of Vivswan's account"; the message names only the checks the verifier performs.
* **identity:** credentials.json profile slots lose integrationIdentity, copilotHost, copilotHostIdentity, and copilotHostSource (a 4.0.9 migration drops all four; the next Direct rewire probes once and stores the probed identity and host as state); the settings bundle's profile slots no longer carry integrationIdentity; no command reads config.toml or settings.json to learn a profile's mode, identity, or host (agent env, the launchers, the Claude Desktop targets, the bundle's modes, and the web-search sync read the state file); health JSON loses the slot identity fields and the expected-host drift note.
* **config:** the settings bundle is formatVersion 2 (config.global + config.profiles); v1 bundles are rejected
* an install older than 4.0.0 is no longer migrated; run agent install fresh
* **build:** allow every network host and drop the copilot-host grant warning ([#261](https://github.com/Vivswan/copilot-env/issues/261))

### Features

* **auth:** color the identities survey like agent config ([#294](https://github.com/Vivswan/copilot-env/issues/294)) ([c603c5e](https://github.com/Vivswan/copilot-env/commit/c603c5ee5cf1c8d28f8d505df7cc5037b1ea07dd))
* **auth:** list vscode-chat again, mark the would-be pick, and wrap the survey to the terminal width ([#288](https://github.com/Vivswan/copilot-env/issues/288)) ([a30b15f](https://github.com/Vivswan/copilot-env/commit/a30b15f9ee69b79d91ae997ded7f841a2e3244b3))
* **auth:** survey every Copilot client identity and pin one with --identities / --identity ([#228](https://github.com/Vivswan/copilot-env/issues/228)) ([9db1b4e](https://github.com/Vivswan/copilot-env/commit/9db1b4e524dd5f6053588df4b39b21e77ef0f37e))
* **build:** allow every network host and drop the copilot-host grant warning ([#261](https://github.com/Vivswan/copilot-env/issues/261)) ([c2253a2](https://github.com/Vivswan/copilot-env/commit/c2253a279714c0e2b9ed4d06c6ec6f6b703a96e8))
* **cli:** --dry-run on the remaining writers: shell, migrate, proxy-token, auth --del, settings --export, stop, launch, update, install ([#310](https://github.com/Vivswan/copilot-env/issues/310)) ([25f2eea](https://github.com/Vivswan/copilot-env/commit/25f2eead870797abbeaf75d5bae84f43405fc8f5))
* **cli:** --dry-run prints the attribute-level plan for every writing command ([#303](https://github.com/Vivswan/copilot-env/issues/303)) ([38b0769](https://github.com/Vivswan/copilot-env/commit/38b0769d53d3f09359360f78450c7019ad7322ed))
* **cli:** agent config set|get|unset are verbs for machine keys and shared defaults; profile keys live under profile ([#330](https://github.com/Vivswan/copilot-env/issues/330)) ([632fc13](https://github.com/Vivswan/copilot-env/commit/632fc133d081f04500b30a44c772ba40d1bc8b42))
* **cli:** agent models and agent identity are the default profile's verbs at the top level ([#377](https://github.com/Vivswan/copilot-env/issues/377)) ([a5b1620](https://github.com/Vivswan/copilot-env/commit/a5b16209fd92dddadaa115620516c0f04e13423a))
* **cli:** agent profile [&lt;name&gt;] &lt;verb&gt; routes every per-profile command; no name means the default profile ([#323](https://github.com/Vivswan/copilot-env/issues/323)) ([52f39ae](https://github.com/Vivswan/copilot-env/commit/52f39aefa11e0359cc4844530272d5b5535f36f6))
* **cli:** color every table and report with agent config's palette ([#308](https://github.com/Vivswan/copilot-env/issues/308)) ([2c294a5](https://github.com/Vivswan/copilot-env/commit/2c294a5f2fe180bd359267ffd17bd28e71636bf5))
* **cli:** every per-profile command is a profile verb; health, credits, settings are all-scope at the top ([#327](https://github.com/Vivswan/copilot-env/issues/327)) ([c3c9714](https://github.com/Vivswan/copilot-env/commit/c3c97145afd3b896c87b7d2ea7016a8c1fb7663a))
* **cli:** one-line command summaries and the profile verbs in the top-level help ([#363](https://github.com/Vivswan/copilot-env/issues/363)) ([748a380](https://github.com/Vivswan/copilot-env/commit/748a3806181514cc2db32d6cd788c521ac0beabc))
* **cli:** wrap tables to the terminal width ([#239](https://github.com/Vivswan/copilot-env/issues/239)) ([ad68a41](https://github.com/Vivswan/copilot-env/commit/ad68a412f397bd543b4e3e6e04fb23f633061111))
* **codex:** pin the Codex home copilot-env wrote and add codex-home to choose it ([#244](https://github.com/Vivswan/copilot-env/issues/244)) ([cddb14a](https://github.com/Vivswan/copilot-env/commit/cddb14afa14ee4fdf4e155ad009a046c9c58d348))
* **config:** accept key=value in agent config set and agent profile set ([#370](https://github.com/Vivswan/copilot-env/issues/370)) ([38ced2d](https://github.com/Vivswan/copilot-env/commit/38ced2de44836508323c229d29127c43e42d7de4))
* **config:** add copilot-host to choose the Copilot API host for every mode ([#252](https://github.com/Vivswan/copilot-env/issues/252)) ([e0cb286](https://github.com/Vivswan/copilot-env/commit/e0cb28698b170cea01cc3b2d0bb9586aecfcd856))
* **config:** render profile and global keys under two banners derived from each key's scope ([#276](https://github.com/Vivswan/copilot-env/issues/276)) ([85a2fef](https://github.com/Vivswan/copilot-env/commit/85a2fef68fdd44235acedfb0962c53c007b1c92c))
* **config:** scope keys to profile or global, group them by dotted name, and resolve with one precedence rule ([58f9a00](https://github.com/Vivswan/copilot-env/commit/58f9a008201a3f5707bb4e5428d5234121c84fdb))
* **config:** scope static-key to none, claude, codex, or all ([#245](https://github.com/Vivswan/copilot-env/issues/245)) ([b0abef2](https://github.com/Vivswan/copilot-env/commit/b0abef266065c0d6bd4ca0069cec97649fa3f6a8))
* **cost:** price from GitHub's published rate card, fetched and cached like the OpenRouter list ([#368](https://github.com/Vivswan/copilot-env/issues/368)) ([6adbc51](https://github.com/Vivswan/copilot-env/commit/6adbc51d7ed399624d9e23d5e8bef38c3280b904))
* **dry-run:** overlay filesystem facade and tree-diff report ([#318](https://github.com/Vivswan/copilot-env/issues/318)) ([e280859](https://github.com/Vivswan/copilot-env/commit/e280859b4e2df617a686f481b38473c4b88683d8))
* **identity:** one probed client identity per credential for Direct and the proxy alike ([#267](https://github.com/Vivswan/copilot-env/issues/267)) ([e80bc63](https://github.com/Vivswan/copilot-env/commit/e80bc6357080644521f54692f21cb2405d1d0932))
* **init:** enter accepts the probe's verdict when it differs from the recorded mode ([#379](https://github.com/Vivswan/copilot-env/issues/379)) ([a7ef840](https://github.com/Vivswan/copilot-env/commit/a7ef8404b6c9c106b3a3d61942208fd9be0ba4a1))
* **install:** --yes and --no answer the shell-reload prompt; --no replaces --no-exec-shell ([#371](https://github.com/Vivswan/copilot-env/issues/371)) ([bfec716](https://github.com/Vivswan/copilot-env/commit/bfec7162ef5d473bf1929120564889e9f5c9b2ec))


### Bug Fixes

* **agents:** pin the Direct smoke probe to the cheapest Copilot catalog model ([#226](https://github.com/Vivswan/copilot-env/issues/226)) ([c939829](https://github.com/Vivswan/copilot-env/commit/c939829e1521325326d13e16cae2e27cbb5dad76))
* **agents:** probe from the throwaway home under the agents' own identity ([#237](https://github.com/Vivswan/copilot-env/issues/237)) ([b0d47e3](https://github.com/Vivswan/copilot-env/commit/b0d47e3c4eca3b3f9f7c5da3c4b2d9d10eb3be67))
* **auth:** run the device flow in copilot-env and land its token in the credential slot ([#292](https://github.com/Vivswan/copilot-env/issues/292)) ([73bce6b](https://github.com/Vivswan/copilot-env/commit/73bce6bc10accda3bbbe236face65a07315c6223))
* **auth:** serve a pinned gh login through the plain token when --user cannot, and quote gh's refusal ([#289](https://github.com/Vivswan/copilot-env/issues/289)) ([7c9affc](https://github.com/Vivswan/copilot-env/commit/7c9affc5fc1d60747372bcfbaee5314858b895e5))
* **auth:** token-returning commands never write agent files; the catalog sync runs from wiring and launch ([#302](https://github.com/Vivswan/copilot-env/issues/302)) ([0ff0a1f](https://github.com/Vivswan/copilot-env/commit/0ff0a1f5cd9eb4155824e019a1f005be30c1fc32))
* **bench:** the usage index bench typechecks again and stays covered ([#333](https://github.com/Vivswan/copilot-env/issues/333)) ([6a7eafb](https://github.com/Vivswan/copilot-env/commit/6a7eafbd4fc08aa94795f861fbce7ba4347d046a))
* **cli:** every command's --help says the necessary things only ([#372](https://github.com/Vivswan/copilot-env/issues/372)) ([d37a62b](https://github.com/Vivswan/copilot-env/commit/d37a62bf2e0f5871c2cf484b3ca7b1d2e8c065a2))
* **cli:** every prose line wraps to the terminal width at the logger ([#299](https://github.com/Vivswan/copilot-env/issues/299)) ([8707b19](https://github.com/Vivswan/copilot-env/commit/8707b19fa935a091d927e7a77713213d23d99d22))
* **cli:** every table wraps to the terminal width through the one table renderer ([#290](https://github.com/Vivswan/copilot-env/issues/290)) ([d3a3e67](https://github.com/Vivswan/copilot-env/commit/d3a3e67aca7d7c559f43e56576f19d5f567e62a4))
* **cli:** the remaining commands' --help says the necessary things only ([#375](https://github.com/Vivswan/copilot-env/issues/375)) ([0f583bb](https://github.com/Vivswan/copilot-env/commit/0f583bb62d737369e83cc0046dd597200a587ec2))
* **codex:** resolve the Direct User-Agent version as a chain, the baked version last ([#243](https://github.com/Vivswan/copilot-env/issues/243)) ([0efc1c7](https://github.com/Vivswan/copilot-env/commit/0efc1c78a87af412981fd83bff1ce9b47066243d))
* **codex:** write named profiles as &lt;name&gt;.config.toml (Codex profile v2) ([#241](https://github.com/Vivswan/copilot-env/issues/241)) ([678700a](https://github.com/Vivswan/copilot-env/commit/678700a95854a82749cb0f7ee8c0e09fd2117d68))
* **cost:** count a request once when the proxy DB and a client log both record it ([#366](https://github.com/Vivswan/copilot-env/issues/366)) ([4b2f372](https://github.com/Vivswan/copilot-env/commit/4b2f37287a93de2306aa6ba8f73f098a18f10505))
* **cost:** price Codex usage at GitHub's rates, with the long-context tier and a UTC month window ([#365](https://github.com/Vivswan/copilot-env/issues/365)) ([d7eebfa](https://github.com/Vivswan/copilot-env/commit/d7eebfae6d0aff40d3dc67071565c1d03413bbf0))
* **docs:** drop the migrations edges and box symbol the no-compat sweep removed ([#269](https://github.com/Vivswan/copilot-env/issues/269)) ([c4e5d2b](https://github.com/Vivswan/copilot-env/commit/c4e5d2bed8d0998b74d8936bb04401d5a4eb783c))
* **health:** name the explicit migrate command in the legacy profile-table repair ([#251](https://github.com/Vivswan/copilot-env/issues/251)) ([0483f7c](https://github.com/Vivswan/copilot-env/commit/0483f7cf9083e7fa1505632f9fa2e7f12158caeb))
* **health:** run the live probe the way the launchers start the CLIs ([#233](https://github.com/Vivswan/copilot-env/issues/233)) ([001e168](https://github.com/Vivswan/copilot-env/commit/001e1682610034ce776d656f05962121126a3345))
* **init:** agent init probes Copilot Direct every run and asks before moving a recorded mode ([#373](https://github.com/Vivswan/copilot-env/issues/373)) ([0c894fe](https://github.com/Vivswan/copilot-env/commit/0c894fe6faa607b338d0c9603c3051f833c942a0))
* **install:** run the due migrations when agent install replaces a prior version ([#272](https://github.com/Vivswan/copilot-env/issues/272)) ([068a902](https://github.com/Vivswan/copilot-env/commit/068a902ca17086a4475c26d2808d7125982ab4b1))
* **lock:** a leftover marker no longer holds writers hostage, and a bounded wait never writes unlocked ([#337](https://github.com/Vivswan/copilot-env/issues/337)) ([03bc678](https://github.com/Vivswan/copilot-env/commit/03bc678131ecba481d072c42a5ce047b62e7ddf9))
* **lock:** the bounded wait measures holder progress, not total queueing ([#356](https://github.com/Vivswan/copilot-env/issues/356)) ([4f6fd03](https://github.com/Vivswan/copilot-env/commit/4f6fd03e0f03df5122c827841d3a42284f117df8))
* **probe:** the claude smoke uses the CLI's haiku alias, a configurable probe model per agent, and surfaces the error text ([#317](https://github.com/Vivswan/copilot-env/issues/317)) ([8f9855e](https://github.com/Vivswan/copilot-env/commit/8f9855e1f726e164cc3e5ba5a28478ec7495004f))
* **scripts:** mark setup-env.sh executable ([#278](https://github.com/Vivswan/copilot-env/issues/278)) ([92b661d](https://github.com/Vivswan/copilot-env/commit/92b661d7855e7629f2835037cb3b5bc73be5d74c))
* **start:** refuse to start the proxy without a stored credential; the daemon never logs in on its own ([#306](https://github.com/Vivswan/copilot-env/issues/306)) ([c8cc91e](https://github.com/Vivswan/copilot-env/commit/c8cc91eec3dbb3c33aecc2ef2dc9c0cc8542c290))
* **test:** the fake model endpoint exits with its parent ([#329](https://github.com/Vivswan/copilot-env/issues/329)) ([ac11f56](https://github.com/Vivswan/copilot-env/commit/ac11f566c26252346deb5b0fa41bc7022b4ba324))
* **test:** the test deadline alone bounds the MCP client's reads ([#273](https://github.com/Vivswan/copilot-env/issues/273)) ([63c95e9](https://github.com/Vivswan/copilot-env/commit/63c95e929ab76dffd97cfca792ee2e4838f64c87))
* **update:** accept a release signed by any GitHub Actions workflow of Vivswan's account ([555a8fb](https://github.com/Vivswan/copilot-env/commit/555a8fbc646894253d3ff3f2e60434f4f1c0736b))
* **update:** look up releases without a token ([#242](https://github.com/Vivswan/copilot-env/issues/242)) ([1454906](https://github.com/Vivswan/copilot-env/commit/1454906e479d467ec52c416941197824b17b1d77))


### Miscellaneous Chores

* release the next version as 5.0.0 ([4f9b325](https://github.com/Vivswan/copilot-env/commit/4f9b325aa2157faf534b65fbb9bf3c5810d642a6))


### Code Refactoring

* **compat:** drop the pre-4.0 readers and the 3.5.6 migration ([b7a9b9a](https://github.com/Vivswan/copilot-env/commit/b7a9b9a180013b08dd9a42c22ae1c9c021a3bbbb))
* delete every pre-4.0 compatibility path outside src/migrations ([b4f424e](https://github.com/Vivswan/copilot-env/commit/b4f424ede53f2908708118555f3d43b0d21586f1))
* **identity:** the slot holds the probed identity and host as state; rewires never re-derive ([dd4eb83](https://github.com/Vivswan/copilot-env/commit/dd4eb83ee36c98104e0ec72ea2e776cf12c1410b))
* **state:** fold credentials.json, preferences.json, and ownership.json into one state.json ([3d9b144](https://github.com/Vivswan/copilot-env/commit/3d9b1447e0e1ee8d44c8f81ba0e43d229bef6776))

## [4.0.9](https://github.com/Vivswan/copilot-env/compare/v4.0.8...v4.0.9) (2026-09-15)


### Features

* **agents:** decide Direct at the endpoint when no agent CLI is installed ([#225](https://github.com/Vivswan/copilot-env/issues/225)) ([72d8c1f](https://github.com/Vivswan/copilot-env/commit/72d8c1f6d553d58e29856a0f4a3b246e0887af4d))
* **config:** add static-key to bake the credential into agent configs ([#222](https://github.com/Vivswan/copilot-env/issues/222)) ([4f08be3](https://github.com/Vivswan/copilot-env/commit/4f08be326304730df7f9ba9c2bd8bdf6dd77dfac))


### Bug Fixes

* **auth:** every wiring command logs in first, auto probes the stored credential ([#218](https://github.com/Vivswan/copilot-env/issues/218)) ([8444fb7](https://github.com/Vivswan/copilot-env/commit/8444fb750f68ec767651005138b5fd442fe3b719))
* **claude:** make agent init alone wire a working Claude Desktop ([#221](https://github.com/Vivswan/copilot-env/issues/221)) ([d553ef9](https://github.com/Vivswan/copilot-env/commit/d553ef9c354ce2eeb3fa36b28d6394e205783025))

## [4.0.8](https://github.com/Vivswan/copilot-env/compare/v4.0.7...v4.0.8) (2026-09-15)


### Features

* **auth:** split gh-token into paste and gh-env, label tokens with their GitHub account ([#214](https://github.com/Vivswan/copilot-env/issues/214)) ([6e457fb](https://github.com/Vivswan/copilot-env/commit/6e457fb9be978be2536fd6ce237004436111a75c))

## [4.0.7](https://github.com/Vivswan/copilot-env/compare/v4.0.6...v4.0.7) (2026-09-12)


### Features

* **credits:** this month's Copilot AI credits as their own command ([#196](https://github.com/Vivswan/copilot-env/issues/196)) ([d63bc71](https://github.com/Vivswan/copilot-env/commit/d63bc7186347a174f2a4e745bd6d6f2982ff81ec))


### Bug Fixes

* **mcp:** give the Claude Code server entry gh's directory in front of PATH ([#192](https://github.com/Vivswan/copilot-env/issues/192)) ([1f31fe6](https://github.com/Vivswan/copilot-env/commit/1f31fe6788142f653e75dad93b41913075678b6d))

## [4.0.6](https://github.com/Vivswan/copilot-env/compare/v4.0.5...v4.0.6) (2026-09-11)


### Bug Fixes

* **auth:** name the recorded provider and gh's own reason when no credential resolves ([c081f44](https://github.com/Vivswan/copilot-env/commit/c081f44be8605b00937d0f6060b26488035a9610))

## [4.0.5](https://github.com/Vivswan/copilot-env/compare/v4.0.3...v4.0.5) (2026-09-11)


### Bug Fixes

* **update:** accept the fleet publish workflow as a release signer ([#182](https://github.com/Vivswan/copilot-env/issues/182)) ([198ea0f](https://github.com/Vivswan/copilot-env/commit/198ea0fea6bc83a71d413e25afa03168381e5373))
* **update:** pin the release signer by workflow, at any ref ([#184](https://github.com/Vivswan/copilot-env/issues/184)) ([1851278](https://github.com/Vivswan/copilot-env/commit/185127800bb5fba7d3d8e869473f04dfe07ea1f6))
* **windows:** quote the program on the cmd.exe hop so a path with spaces launches ([#186](https://github.com/Vivswan/copilot-env/issues/186)) ([5389b84](https://github.com/Vivswan/copilot-env/commit/5389b84e715e51c5ead76b71d68c7f60fc260e08))

## [4.0.3](https://github.com/Vivswan/copilot-env/compare/v4.0.2...v4.0.3) (2026-09-10)


### Bug Fixes

* **auth:** let gh-cli pin one of gh's logged-in accounts ([#173](https://github.com/Vivswan/copilot-env/issues/173)) ([17d0bb9](https://github.com/Vivswan/copilot-env/commit/17d0bb945916347b8027f0779f7862f99a24892f))
* **auth:** pinning is the only default; auto only by explicit choice ([#177](https://github.com/Vivswan/copilot-env/issues/177)) ([dcc5056](https://github.com/Vivswan/copilot-env/commit/dcc50561423a23dc74a349bb80ee91bd7fa0d001))
* **deno:** a PATH deno wins; install the latest only when none exists ([#174](https://github.com/Vivswan/copilot-env/issues/174)) ([1b961b1](https://github.com/Vivswan/copilot-env/commit/1b961b15e2770eebda259be8ee312fb89ac42d8a))
* **home:** honest store names; locks and helpers get their own dirs ([#178](https://github.com/Vivswan/copilot-env/issues/178)) ([b094204](https://github.com/Vivswan/copilot-env/commit/b094204703a9812297ab5436e03cc16453ea7a90))

## [4.0.2](https://github.com/Vivswan/copilot-env/compare/v4.0.1...v4.0.2) (2026-09-08)


### Features

* agent config takes the terminal width like agent --help ([#168](https://github.com/Vivswan/copilot-env/issues/168)) ([8ac15a8](https://github.com/Vivswan/copilot-env/commit/8ac15a88fc8d7afb2a2002c18aa5c1ccdeacb5fb))
* agent shell --clis updates an outdated npm-installed CLI ([#169](https://github.com/Vivswan/copilot-env/issues/169)) ([c18f759](https://github.com/Vivswan/copilot-env/commit/c18f759d03a10c6fd9cf6a872cc363325f2e83a7))
* proxy-logs defaults to off ([#167](https://github.com/Vivswan/copilot-env/issues/167)) ([6f3e9e9](https://github.com/Vivswan/copilot-env/commit/6f3e9e94b16b1b256dc4d579407fdcb9094a46e2))


### Bug Fixes

* bootstrap deno from the pinned copy and keep the installer out of shell rc files ([#166](https://github.com/Vivswan/copilot-env/issues/166)) ([8bc67d0](https://github.com/Vivswan/copilot-env/commit/8bc67d009792c97bbe9ed4d9178f3b067bfc8119))
* the shell integration puts the pinned deno first, not merely on PATH ([#170](https://github.com/Vivswan/copilot-env/issues/170)) ([e7aae09](https://github.com/Vivswan/copilot-env/commit/e7aae09d220938b283c215b01a39e759b42dbd93))

## [4.0.1](https://github.com/Vivswan/copilot-env/compare/v4.0.0...v4.0.1) (2026-09-06)


### Features

* agent config and its --help share one 80-column table of key=value, type, default, and description ([#154](https://github.com/Vivswan/copilot-env/issues/154)) ([72a2e12](https://github.com/Vivswan/copilot-env/commit/72a2e12e32756dbe09b96afb68953d182a990417))
* cost-metrics comment as base | head | diff rows, triggered only by cost files ([#143](https://github.com/Vivswan/copilot-env/issues/143)) ([ac6a849](https://github.com/Vivswan/copilot-env/commit/ac6a849b8838de2cf6aad5ee83d64c4d5dfc7b4e))
* drive the Claude Desktop wiring from the claude-desktop config key ([#133](https://github.com/Vivswan/copilot-env/issues/133)) ([4763df6](https://github.com/Vivswan/copilot-env/commit/4763df6f16f4dda491f5fefc8b3472a11aa42719))
* drive the per-host CODEX_HOME farm, autoupdate and launchers from config keys ([#135](https://github.com/Vivswan/copilot-env/issues/135)) ([80ec378](https://github.com/Vivswan/copilot-env/commit/80ec3789f3728d2da1c978e114418fac1645771c))
* group the agent config keys into sections in --help ([#140](https://github.com/Vivswan/copilot-env/issues/140)) ([f7391b6](https://github.com/Vivswan/copilot-env/commit/f7391b62f1ae5af7dbf259acf9cea6fe79b3a3be))
* index session logs so agent cost answers in under a second ([#132](https://github.com/Vivswan/copilot-env/issues/132)) ([5a17e64](https://github.com/Vivswan/copilot-env/commit/5a17e64a32fcfc00d0037b2671bddb1becda25ed))
* name every file a command writes or removes outside copilot-env's own homes ([#144](https://github.com/Vivswan/copilot-env/issues/144)) ([0aed833](https://github.com/Vivswan/copilot-env/commit/0aed833217414260a0f03109043443832079b8f5))
* verify release provenance in agent update ([#130](https://github.com/Vivswan/copilot-env/issues/130)) ([3e3040f](https://github.com/Vivswan/copilot-env/commit/3e3040f06933f78095b0448933629f0d24a007c2))


### Bug Fixes

* drop the release-as pin left by the 4.0.0 release ([48384ea](https://github.com/Vivswan/copilot-env/commit/48384eaa9352b90c5d9f80894add828937d042e2))
* identify Claude Desktop entries by uuid path and leave the default in place when claude-desktop is off ([#138](https://github.com/Vivswan/copilot-env/issues/138)) ([74cb360](https://github.com/Vivswan/copilot-env/commit/74cb3608e9b7474fe80235dd0e2fd635057c74bc))
* make the Codex model catalog a probed superset that adds Copilot-only models ([#136](https://github.com/Vivswan/copilot-env/issues/136)) ([abba146](https://github.com/Vivswan/copilot-env/commit/abba146a7b990a9300dbe7485186de0b24f84324))
* one built-in web-search model default, gpt-5-mini, for the proxy and the MCP tool ([#153](https://github.com/Vivswan/copilot-env/issues/153)) ([f84f9ab](https://github.com/Vivswan/copilot-env/commit/f84f9abd32f4bcaace26f391d69c2fcd849aabf3))
* read only ledger records for ownership, the migration owns the legacy ones ([#141](https://github.com/Vivswan/copilot-env/issues/141)) ([f68b866](https://github.com/Vivswan/copilot-env/commit/f68b86626af65f6997e0a4c3f07acb300f55fc60))
* readers know only the current wiring shape; retired shapes convert in src/migrations ([#150](https://github.com/Vivswan/copilot-env/issues/150)) ([f1c3358](https://github.com/Vivswan/copilot-env/commit/f1c335840a779361f6d399145f04b01c2daff2ec))
* run the autoupdate preflight inside agent start so every install self-updates ([#142](https://github.com/Vivswan/copilot-env/issues/142)) ([f7c14bc](https://github.com/Vivswan/copilot-env/commit/f7c14bc8d9c997e9003d093c8b07853212eca64c))
* test fixtures live under one temp root per test module that is always removed ([#147](https://github.com/Vivswan/copilot-env/issues/147)) ([2d1d542](https://github.com/Vivswan/copilot-env/commit/2d1d5420cc5da7d6a38d16e8bc810aa51fe1613e))

## [4.0.0](https://github.com/Vivswan/copilot-env/compare/v3.5.6...v4.0.0) (2026-09-04)


### ⚠ BREAKING CHANGES

* install and update from compiled release binaries
* drop every shipped migration step, keep the framework
* resolve the install root from the run mode, not a .git probe
* run the daemon, preloads, and launchers on deno end to end
* adopt deno as the runtime and toolchain

### Features

* add the `agent proxy-token` subcommand (the in-CLI proxy credential resolver) ([609b7b8](https://github.com/Vivswan/copilot-env/commit/609b7b8bde0d8c2d5627198ba233d950d2e6162d))
* adopt deno as the runtime and toolchain ([13fd1a3](https://github.com/Vivswan/copilot-env/commit/13fd1a3e24ebcba829992814390ec5e1ebd8de17))
* **claude:** manage Claude Desktop third-party inference and unify Copilot model discovery ([e7ff101](https://github.com/Vivswan/copilot-env/commit/e7ff101b594461dbeb7b0cf33ca2209eb3e461d9))
* commit profiles atomically and parse the credential into a sum type ([3f6a53f](https://github.com/Vivswan/copilot-env/commit/3f6a53f2eb8e8313cd7124d0e95b49b6062f84c9))
* float the proxy from agent start instead of only at install ([0f4d932](https://github.com/Vivswan/copilot-env/commit/0f4d932d2ed9b26453e5f149cd8a63f31eaa18ab))
* hold a daemon lock for life and consult it before pid classification ([2a55d80](https://github.com/Vivswan/copilot-env/commit/2a55d80f3b6056cb9ea28da6630db9ff25d4600d))
* install and update from compiled release binaries ([5dc43c1](https://github.com/Vivswan/copilot-env/commit/5dc43c19fc598109ab3b802acda5b29b8f630492))
* launch agents through the binary and collapse the launcher rc ([8c34e31](https://github.com/Vivswan/copilot-env/commit/8c34e317798e6efc7e32f76b4fd9395020fd66d0))
* make the default wiring a reserved profile slot ([fbcbdf6](https://github.com/Vivswan/copilot-env/commit/fbcbdf6284bc5b4760cc2ae0a996e88fdfc2eefa))
* move the default daemon home into profiles/default ([b050dda](https://github.com/Vivswan/copilot-env/commit/b050ddab2c81990b727eb725e2e9e7538fad4c62))
* provision the pinned deno sidecar so compiled installs can spawn the proxy ([2b5097d](https://github.com/Vivswan/copilot-env/commit/2b5097dd8a9a5b487c51735ae75fde76a24d9895))
* reach the migration runner through a hidden __migrate subcommand ([db7607d](https://github.com/Vivswan/copilot-env/commit/db7607d15731a90eb2ed8e4c034830b5ee74cb35))
* record the default mode on launch auto-wires and host switches ([4dca9f9](https://github.com/Vivswan/copilot-env/commit/4dca9f9f20fba033f715fecb4ecf3aa77a6d873f))
* record the default mode on single-agent rewires ([f75ff80](https://github.com/Vivswan/copilot-env/commit/f75ff8048014c21da76a975dfc9125dad32722ba))
* rename the data home to copilot-env and expand managed Claude Desktop settings ([867e033](https://github.com/Vivswan/copilot-env/commit/867e033f7c2ce3bcf7ce80bfb33e045c429206af))
* report the holder stop in dry runs and demand the start lock for cleanup ([235595f](https://github.com/Vivswan/copilot-env/commit/235595fac03c1fe93c85dd38b0033a17ebd7ba9d))
* report the proxy version that will actually run in agent health ([4d6468f](https://github.com/Vivswan/copilot-env/commit/4d6468f88d04fcf97e007ee72749efee8e34c766))
* resolve the install root from the run mode, not a .git probe ([f5f2dca](https://github.com/Vivswan/copilot-env/commit/f5f2dca9aa63484ef35dc1d98d4379642efc6075))
* resolve the proxy through a registry float and a deno sidecar ([0cf6c94](https://github.com/Vivswan/copilot-env/commit/0cf6c943c549cb5ef5c0c61e5ef6205ce28cc725))
* run the daemon from the float's resolved version and its own config ([7145b4a](https://github.com/Vivswan/copilot-env/commit/7145b4a63c15cf70fe8aa25b9a5c29ff2c911ee6))
* run the daemon, preloads, and launchers on deno end to end ([7b91ad8](https://github.com/Vivswan/copilot-env/commit/7b91ad8faadd522ebe4063f3011acb6edb0fecb4))
* run the test suite in containers with a container-only lifecycle smoke ([910ed62](https://github.com/Vivswan/copilot-env/commit/910ed62ab50d0fab6bb5787372516a5ba717b82e))
* surface an unfinished default-home migration in agent health ([e432998](https://github.com/Vivswan/copilot-env/commit/e43299883450cc1dce3501895a232ca22c67a74f))
* surface the migration runner as a visible `agent migrate` subcommand ([bb54bc0](https://github.com/Vivswan/copilot-env/commit/bb54bc0c95f667051313781afcaec0fe9c40a543))
* version installs behind a current link with prepare-then-commit updates ([9510d74](https://github.com/Vivswan/copilot-env/commit/9510d7472eee492b84831b97785837b66a5d59c3))
* write Claude's apiKeyHelper as an inline agent command (no helper files) ([8955825](https://github.com/Vivswan/copilot-env/commit/89558250dcb4b95083339a42b76fe4f7424db05d))


### Bug Fixes

* align the install root with the floated daemon's real needs ([f2fda2c](https://github.com/Vivswan/copilot-env/commit/f2fda2cc0df050f47db675cec716382d27fe2b9d))
* allow the host GitHub release downloads actually redirect to ([823b9ec](https://github.com/Vivswan/copilot-env/commit/823b9ece4ed48cb3999058fcefe2a42c7cfafa97))
* anchor shell integration rc blocks at $HOME ([8d2bb14](https://github.com/Vivswan/copilot-env/commit/8d2bb14dc92722e2b404601a1f8a9be9b50118a6))
* bound rc block removal by the block's own extent ([853962b](https://github.com/Vivswan/copilot-env/commit/853962b56958661b8506a7bb346f8f4f285e7630))
* branch health's codex other states and harden the write union ([5224d02](https://github.com/Vivswan/copilot-env/commit/5224d02455c39e5bf50a7e8ef9c487dec0d044fa))
* branch the unknown-profile hints and refresh the migration docs ([a936254](https://github.com/Vivswan/copilot-env/commit/a936254145956ce1bd34387b39a8c50dc062c4ca))
* carry read and other-classification reasons instead of reconstructing them ([add0364](https://github.com/Vivswan/copilot-env/commit/add03647e2c4fecc2382865b0c456fa0f8633eca))
* classify and repair the probe-swallow candidates repo-wide ([f8ef522](https://github.com/Vivswan/copilot-env/commit/f8ef5229efae228ed02a2f3500ebba2fcdeaefc1))
* close the wave's integration-review seams ([f9d4902](https://github.com/Vivswan/copilot-env/commit/f9d490284aa096753d31af14dcc1afa5ecc785e8))
* contain per-CLI install failures so shell wiring completes ([5e45236](https://github.com/Vivswan/copilot-env/commit/5e4523628115d53a33286407d18482f865f68073))
* correct the readline-disqualifier comment and decode stdin as utf8 in the answer reader ([59f948a](https://github.com/Vivswan/copilot-env/commit/59f948a179ff38125f91708dab7d6e34b4d9599a))
* count whole-number --days as local calendar days and decimals as exact spans ([dbac130](https://github.com/Vivswan/copilot-env/commit/dbac130ae64afec1d6ed8ac567948f5edbd27f93))
* derive the config store schema from the key registry ([15d38e2](https://github.com/Vivswan/copilot-env/commit/15d38e23b8e3ebf95dd33584fcbe3cba3ea4f6bf))
* distinguish unreadable agent configs from absent ones at the read sites ([bfa3da9](https://github.com/Vivswan/copilot-env/commit/bfa3da9643be75e12174da06af00db1b4f7732a4))
* encode every slash in the proxy registry URL ([7dbba2a](https://github.com/Vivswan/copilot-env/commit/7dbba2a1834eca2c82945b5b69d7f968d18c9a8f))
* give the floated proxy a lockfile and verify the whole cached graph ([769bc14](https://github.com/Vivswan/copilot-env/commit/769bc1430a70b3a94d5cd5b5ce4fae1576d2d962))
* green the migration on windows and harden the lock, mute, and bootstrap seams ([ba0d125](https://github.com/Vivswan/copilot-env/commit/ba0d125edc82bc3cc4c0445eaa8ce6f7c352dbd8))
* guard the shell installers against writing into a git checkout ([4379a48](https://github.com/Vivswan/copilot-env/commit/4379a4816b738311364f6da5b1b2a0a134d93e1c))
* keep store reads honest at the ownership boundary ([4616d53](https://github.com/Vivswan/copilot-env/commit/4616d53c36384e53488aa76af9e553927598d2a9))
* keep the per-day cost total consistent with its dated rows ([89a095b](https://github.com/Vivswan/copilot-env/commit/89a095be7942d55b320cea299940cdcc30f3c3f8))
* keep the real proxy startable on linux ([b8a3e16](https://github.com/Vivswan/copilot-env/commit/b8a3e16e5031708e59ae9bca74d68b0faaea3b6e))
* make install.ps1 architecture detection powershell 5.1 safe ([fe413e6](https://github.com/Vivswan/copilot-env/commit/fe413e6c3237e98354b79ca2403d6db5b1c68c1d))
* make install.ps1 fully powershell 5.1 compatible and lint for it ([2cf4bd7](https://github.com/Vivswan/copilot-env/commit/2cf4bd7400b0064f519009d39b754a459bcba602))
* narrow the fs compat shim to the permission error it exists for ([c621989](https://github.com/Vivswan/copilot-env/commit/c6219891d08704a8bd8574eab92a3fb730da346b))
* order the float inside the start lock and harden lock evidence ([4a2c793](https://github.com/Vivswan/copilot-env/commit/4a2c7936328b48998895855ddcd8b161904af2ec))
* parse proxy version bounds and migration versions at the boundary ([c49fb0d](https://github.com/Vivswan/copilot-env/commit/c49fb0d09de5060c7f4b688d10830ada38721baa))
* pass -z where git can still parse it in the staged-lint helper ([5280eb0](https://github.com/Vivswan/copilot-env/commit/5280eb003b616a14d269d8b097709453f1b20c90))
* pin fast-uri and qs past their advisories ([f7c5b5c](https://github.com/Vivswan/copilot-env/commit/f7c5b5ce7408eabaec8d8452e8d0637a2f53c440))
* point the child env tests' PS-Documents seam at the isolated home ([a6b9aed](https://github.com/Vivswan/copilot-env/commit/a6b9aed3c4c02dd46d610ca2743c14f8fa9774c9))
* re-prove daemon identity before the SIGKILL escalation ([9b1f605](https://github.com/Vivswan/copilot-env/commit/9b1f60570398e7fe4b5ef6fdfac8a89c119538c3))
* read an unprovable pid check as unproven, not dead ([44d9631](https://github.com/Vivswan/copilot-env/commit/44d9631f7a712dda517c58882b478f22675b1cc8))
* read copilot-env.config from the bundled assets, not the install root ([98fba9d](https://github.com/Vivswan/copilot-env/commit/98fba9d167a3329919b0da224e78a61e16807516))
* read the deno version pin from the bundled assets ([3cefda4](https://github.com/Vivswan/copilot-env/commit/3cefda417b25dec7b9003cd6da8f0e73105c4a37))
* read the dvmrc pin lazily in ensureSidecar ([81d8026](https://github.com/Vivswan/copilot-env/commit/81d802671ecfc734e9e067ac1e789ab537119aad))
* read the legacy claude helper body before classifying wiring ([d1a15db](https://github.com/Vivswan/copilot-env/commit/d1a15db01cd6c1ab4fa09babc8fd372e13a2e44a))
* recover the start path when a lock holder has no run state ([ad5505c](https://github.com/Vivswan/copilot-env/commit/ad5505c154a1624593dd2b84323bf053d7232c04))
* refuse installed-mode plans into a checkout without an install manifest ([1678f55](https://github.com/Vivswan/copilot-env/commit/1678f559004a4884aac3a444a4a9e615c0d73603))
* regenerate the daemon config when the build behind a young float record changes ([af1c53f](https://github.com/Vivswan/copilot-env/commit/af1c53fe808ecf4ef0a075f3f2a02cd1d12dca9e))
* report compiled installs healthy and never classify one as a dev deno ([829b98a](https://github.com/Vivswan/copilot-env/commit/829b98af781dd5f606bf3c1d318b53061ee8277c))
* report failed environment probes honestly across the census tail ([14403bc](https://github.com/Vivswan/copilot-env/commit/14403bcdae754cec18343d6c4848df0caccdf4c9))
* report the failed orphan scan and home the owner-gated classifier ([4ed7eaf](https://github.com/Vivswan/copilot-env/commit/4ed7eaf995e96bb7571fc39c2edfed2f07a31f65))
* report unproven scans honestly instead of flattening them ([5153b63](https://github.com/Vivswan/copilot-env/commit/5153b632e4d5893cb49887f9bac89398d99e2c8c))
* resolve the provisioned deno sidecar in compiled installs ([5628a63](https://github.com/Vivswan/copilot-env/commit/5628a631202c2058d3f7ede01642557db0624069))
* resolve the Windows Documents folder unverified ([f290173](https://github.com/Vivswan/copilot-env/commit/f2901731469587752da978bd28aae9568fa024ce))
* retire the bunfig-era release-cooldown default label ([1e3eedf](https://github.com/Vivswan/copilot-env/commit/1e3eedfcb85ca7d3d1163fc25ccc56ce83f1551d))
* return the kill verdict so refused stops report honestly ([b6a8abe](https://github.com/Vivswan/copilot-env/commit/b6a8abe360d728fd2453f9b6e337282abff3932c))
* round usage costs once at the render boundary ([bc4fe51](https://github.com/Vivswan/copilot-env/commit/bc4fe519c24f99ec0500c1f9634cb2e6c5c26cba))
* say could-not-check when the gh and CLI probes fail to run ([803e664](https://github.com/Vivswan/copilot-env/commit/803e664b1a5111112e5c7b715ba666cb87f01c7a))
* separate the shell integration block with a trailing blank line ([dbeb8d7](https://github.com/Vivswan/copilot-env/commit/dbeb8d74eeba13631ba183579625d22b9d0b702e))
* shield install.ps1 from an inherited pwsh module path ([0d7a314](https://github.com/Vivswan/copilot-env/commit/0d7a314ed3288b510cb4bc02bf571dff3c8e1383))
* source the daemon import map from embedded assets in compiled installs ([0aa9a8e](https://github.com/Vivswan/copilot-env/commit/0aa9a8e21122f46058bea0feb52c7fd3b9fc0ece))
* stop materializing assets that are read from the bundle ([a860dd8](https://github.com/Vivswan/copilot-env/commit/a860dd88f35b7c200381df680a4a90295ded12e5))
* strip claude wiring conditionally and warn on broken legacy helpers ([538c957](https://github.com/Vivswan/copilot-env/commit/538c957a50b74a50dc1724145f9da5858ca5a434))
* strip service tiers from the generated codex model catalog ([70f0d35](https://github.com/Vivswan/copilot-env/commit/70f0d35cad3c5f654df8b76b1af70297a5679bb7))
* strip stale direct headers and align four status messages ([c5c343c](https://github.com/Vivswan/copilot-env/commit/c5c343ce362051b534ef76b7d751fe2c7d18ae82))
* suppress the PSReviewUnusedParameter false positive on install.ps1's -Version ([3daa12c](https://github.com/Vivswan/copilot-env/commit/3daa12c0538b23b93574f72338cd4b61664e04b9))
* sweep the float's cache on uninstall even when it lives outside the home ([83ed9e8](https://github.com/Vivswan/copilot-env/commit/83ed9e851392de21e8a28082ab190450b9beccb4))
* treat a dangling symlink as unreadable in the claude wiring readers ([31df562](https://github.com/Vivswan/copilot-env/commit/31df562d2455bda5d74945638e57b60c8589f512))
* treat a failed app scan as unproven in the mobile config swap ([87e17ce](https://github.com/Vivswan/copilot-env/commit/87e17ce0d96fa1f471d95cf2ce2f02dfa53cceaf))
* write rc blocks as "$HOME/..." when the tail needs no escaping ([a0e1b18](https://github.com/Vivswan/copilot-env/commit/a0e1b18c1b8d3f9217a653c190aac882c122e9fa))


### Code Refactoring

* drop every shipped migration step, keep the framework ([36aaccf](https://github.com/Vivswan/copilot-env/commit/36aaccfcb8b2f1506a9b3e11a1d8f4c028ac9b59))

## [3.5.6](https://github.com/Vivswan/copilot-env/compare/v3.5.5...v3.5.6) (2026-08-10)


### Features

* add agent settings export/import bundle and grouped help ([aa36e26](https://github.com/Vivswan/copilot-env/commit/aa36e26a3d33f87efab393e9f5744ad6132f1379))
* expose alpha-search and claude auto-model/token-multiplier proxy config keys ([59ca768](https://github.com/Vivswan/copilot-env/commit/59ca7689bc831e8f2f1b8241ab0302f7573eb31d))


### Bug Fixes

* assert the installed proxy matches the float target, not just the bounds ([8d308a6](https://github.com/Vivswan/copilot-env/commit/8d308a64c641c44efd9cb59b4f3934c061b9d8a8))
* count alpha-search and image endpoints as daemon inference activity ([af1f423](https://github.com/Vivswan/copilot-env/commit/af1f42322dcc7c8723c8dfb7dd162b3530422d21))
* harden integration-id input and surface restart hints on settings import ([41c079b](https://github.com/Vivswan/copilot-env/commit/41c079b85e1f911fca1ebd56835e1f45f9970954))
* project responses-context-management into the proxy's nested contextManagement ([b144b39](https://github.com/Vivswan/copilot-env/commit/b144b3910017c4322eaf63cbb8b17670e8351e6d))

## [3.5.5](https://github.com/Vivswan/copilot-env/compare/v3.5.4...v3.5.5) (2026-08-09)


### Bug Fixes

* serve MCP 2026-07-28 alongside the legacy protocol ([92e823e](https://github.com/Vivswan/copilot-env/commit/92e823e4f190bdfc7ebc04a4a51b4926bb968bb6))

## [3.5.4](https://github.com/Vivswan/copilot-env/compare/v3.5.3...v3.5.4) (2026-08-06)


### Bug Fixes

* add --profile to agent env and agent models ([5e53155](https://github.com/Vivswan/copilot-env/commit/5e531558d703ccd0c8e4a8653064f95f0acac93e))
* derive the uninstall dry-run from the real step registry ([cd1183d](https://github.com/Vivswan/copilot-env/commit/cd1183d5bd3ff005383dc4980cc9b1e6112ba8d3))
* do not warn about foreign listeners no agent routes to ([3373923](https://github.com/Vivswan/copilot-env/commit/33739232888ab54f6b337b2afb68ca300793135d))
* hide the idle watchdog countdown when no agent routes to the proxy ([5ebd277](https://github.com/Vivswan/copilot-env/commit/5ebd277ad0c43f602fb1b4b0a89c0e0ecfbe44ee))
* lint the proxy-token resolvers and harden their arg loops ([c905cdf](https://github.com/Vivswan/copilot-env/commit/c905cdfe9a01e43921c27631bea54cfb4657d06d))
* profile-aware agent health with --profile ([0b3ebfc](https://github.com/Vivswan/copilot-env/commit/0b3ebfc77638753e03d61bea53cfea1ecc1d8418))
* restore stream and exit-code parity in the launchers and bin wrappers ([bbc5378](https://github.com/Vivswan/copilot-env/commit/bbc5378e9d2f3b42d1cfff6cf7960d9b1feb53b5))
* scope the installer auth header to api.github.com in install.sh ([a9a6bf0](https://github.com/Vivswan/copilot-env/commit/a9a6bf03092b74513af20611e049821ff46b0fc8))
* treat a proxy-pointing Claude base URL as needing the proxy ([7f7eab9](https://github.com/Vivswan/copilot-env/commit/7f7eab9777721af144fc8895f1eb58011a97f495))

## [3.5.3](https://github.com/Vivswan/copilot-env/compare/v3.5.2...v3.5.3) (2026-07-30)


### Features

* reshape agent mcp around --serve and resolve web-search model aliases ([da57ba5](https://github.com/Vivswan/copilot-env/commit/da57ba562cf133f300457ffe4fbcfa75cb827f91))
* web search for Claude Code on Copilot Direct via agent mcp ([a18c9ac](https://github.com/Vivswan/copilot-env/commit/a18c9ac2f958845e0ff9a7bda2a5ec337a5d4dce))


### Bug Fixes

* bucket agent cost per-day usage by the user's local timezone ([d7b0bac](https://github.com/Vivswan/copilot-env/commit/d7b0bacf282ad382190083de5e2f95cc2a1e3a93))
* derive gh-token env-var help from the resolver registry ([6cfcc77](https://github.com/Vivswan/copilot-env/commit/6cfcc77efa18df84ad1dcb6ccf5107724518c4f6))
* exempt the proxy version bounds from health when the float itself skips ([ecfad36](https://github.com/Vivswan/copilot-env/commit/ecfad36b64282f1c7ab4202861e986ff2ae7c60d))
* feature-match the POSIX/PowerShell launcher and prompt pairs ([7321170](https://github.com/Vivswan/copilot-env/commit/732117024bc2b3b53bcf358a78ff25bb4217818f))
* reject empty mcp --profile and single-source MCP feature helpers ([6c965fe](https://github.com/Vivswan/copilot-env/commit/6c965feb918f55d07e026c3a11e54279ce4906eb))

## [3.5.2](https://github.com/Vivswan/copilot-env/compare/v3.5.1...v3.5.2) (2026-07-25)


### Features

* probe the Copilot client integration id per credential ([e510e19](https://github.com/Vivswan/copilot-env/commit/e510e192e73b4753387de56405247935eca9ba81))

## [3.5.1](https://github.com/Vivswan/copilot-env/compare/v3.5.0...v3.5.1) (2026-07-25)


### Features

* add agent uninstall command ([1e9ec71](https://github.com/Vivswan/copilot-env/commit/1e9ec71fb8a1f08151af8ed061b56c40c2ac0797))
* **codex:** fall back to the newest npm release for the codex_exec User-Agent version ([b6fcfc5](https://github.com/Vivswan/copilot-env/commit/b6fcfc5d9aea62c1b98f75f41fbf3ee1aaad290a))

## [3.5.0](https://github.com/Vivswan/copilot-env/compare/v3.4.3...v3.5.0) (2026-07-21)


### Features

* named profiles for concurrent per-credential agent sessions ([8c4aa26](https://github.com/Vivswan/copilot-env/commit/8c4aa2638a4133a4f64db1d98f259ee588e0045f))

## [3.4.3](https://github.com/Vivswan/copilot-env/compare/v3.4.2...v3.4.3) (2026-07-17)


### Bug Fixes

* **cli:** add agent models to list the Copilot model catalog ([222c20d](https://github.com/Vivswan/copilot-env/commit/222c20d9d70995cd539a6a640d7b964bdeb2063b))

## [3.4.2](https://github.com/Vivswan/copilot-env/compare/v3.4.1...v3.4.2) (2026-07-15)


### Bug Fixes

* **cost:** merge model id spellings and price dated snapshot ids ([401abb3](https://github.com/Vivswan/copilot-env/commit/401abb3095735e102d5c0086c6c2356426a26b70))

## [3.4.1](https://github.com/Vivswan/copilot-env/compare/v3.4.0...v3.4.1) (2026-07-15)


### Bug Fixes

* **cost:** count Claude Code usage from local transcripts ([b4b45a6](https://github.com/Vivswan/copilot-env/commit/b4b45a65edd3c0b1be1727291aa9baa611b38d62))
* **cost:** count Codex usage from local session rollout logs ([25dda2a](https://github.com/Vivswan/copilot-env/commit/25dda2ab69d1333ef0f3285f84645dbdec53b16c))

## [3.4.0](https://github.com/Vivswan/copilot-env/compare/v3.3.20...v3.4.0) (2026-07-14)


### Features

* **codex:** make the model catalog opt-in via the codex-model-catalog config key ([2190c24](https://github.com/Vivswan/copilot-env/commit/2190c24549f364a2f03bff0f1a5f149829ba5147))
* **config:** configurable proxy port range (min-port/max-port) and strict-port ([8cc54eb](https://github.com/Vivswan/copilot-env/commit/8cc54eb275af65a75916656d3cc49f26a51f11e5))


### Bug Fixes

* **codex:** stop destroying the user's config.toml and OPENAI_API_KEY ([a9d947e](https://github.com/Vivswan/copilot-env/commit/a9d947ec9086a3bc9fc1f69aa1ea1d0640c4410d))
* **config:** add a proxy-logs key that mutes the daemon's handler logs ([a5c11b5](https://github.com/Vivswan/copilot-env/commit/a5c11b5b625a80a75c21431e3d9bc360e810d6a8))
* **config:** serialize the JSON store's update() across processes ([38d5a66](https://github.com/Vivswan/copilot-env/commit/38d5a66b2c197a8295533606e5ba28c5b21fbd0a))
* **daemon:** correct pid identity, config-read race, and Windows owner scope ([ed8143d](https://github.com/Vivswan/copilot-env/commit/ed8143dd37cc32e4bee6daea1b3f307238e86aad))
* **daemon:** serialize concurrent agent start so they don't reap each other's daemon ([3a1b687](https://github.com/Vivswan/copilot-env/commit/3a1b687f433a487fa6a1f8487b8b3990feec0646))
* **float:** make the proxy float a no-op when both agents are wired Direct ([160b10e](https://github.com/Vivswan/copilot-env/commit/160b10e82511b67f76d90f1170c7ab3a85f65249))
* **health:** validate Claude proxy URL, correct orphan detail, read WAL usage rows ([cf98f71](https://github.com/Vivswan/copilot-env/commit/cf98f710c12af984e27ae10276b2ef9bd0f5d9b9))
* **install:** fail closed when a release has no verifiable SHA256 ([25af603](https://github.com/Vivswan/copilot-env/commit/25af603bf17a108ce45f11099ea73cbf5f2eb58b))
* **install:** prevent home-directory deletion and preserve .env on update ([0c4a504](https://github.com/Vivswan/copilot-env/commit/0c4a5042e0c84f453a63c8e2c1f219ffd88cc642))
* **install:** use CDPATH='' prefix to satisfy shellcheck SC1007 ([0b75e57](https://github.com/Vivswan/copilot-env/commit/0b75e5711cac1b6a20432e83cd69fceea4eb7f49))
* **scripts:** resolver prompt visibility/parity, negative idle-timeout, Claude home ([19185e3](https://github.com/Vivswan/copilot-env/commit/19185e39edcb44a92d0715cd1cc7f7a341d40041))
* **security:** keep the GitHub token off process listings and tighten teardown ([4fef374](https://github.com/Vivswan/copilot-env/commit/4fef374b464cc662d7f2cf1933a73fc1db1b4bca))
* **setup:** a failed CLI install no longer aborts shell integration wiring ([ae1b4fd](https://github.com/Vivswan/copilot-env/commit/ae1b4fd8e1a7d3de4ca9eca581b81c19498997bb))
* **update:** run due migrations on install failure, honor live cooldown, lock manual updates ([873daf3](https://github.com/Vivswan/copilot-env/commit/873daf3c96f2a0e6648dea45ff775910fef96643))
* **watchdog:** observe inference requests directly instead of handler-log mtimes ([43760b2](https://github.com/Vivswan/copilot-env/commit/43760b21577a309b17764548223e4782cb12ed8c))

## [3.3.20](https://github.com/Vivswan/copilot-env/compare/v3.3.19...v3.3.20) (2026-07-10)


### Bug Fixes

* **deps:** remove patch-package entirely ([874edc4](https://github.com/Vivswan/copilot-env/commit/874edc4f8e169d2c7d8456ab47d6243d8cdde039))

## [3.3.19](https://github.com/Vivswan/copilot-env/compare/v3.3.18...v3.3.19) (2026-07-10)


### Bug Fixes

* **codex:** serve Copilot's real context windows via a generated model catalog ([0da824f](https://github.com/Vivswan/copilot-env/commit/0da824f36a6bf3cca923ca7dc081a956e23d1b05))

## [3.3.18](https://github.com/Vivswan/copilot-env/compare/v3.3.17...v3.3.18) (2026-07-10)


### Bug Fixes

* **codex:** drop the Direct image-generation disable and its init caveat ([08fc1ad](https://github.com/Vivswan/copilot-env/commit/08fc1ada551c2dd526aa52ac5f6d96424d5de41c))

## [3.3.17](https://github.com/Vivswan/copilot-env/compare/v3.3.16...v3.3.17) (2026-07-09)


### Bug Fixes

* **launchers:** activate cl/co/cx in the current shell after enabling ([d7e8704](https://github.com/Vivswan/copilot-env/commit/d7e870482c9ac37b0a24876d749471b189814b40))
* **models:** handle single-number claude versions and best-of-class latest aliases ([b93d45f](https://github.com/Vivswan/copilot-env/commit/b93d45f2bcdfcc2001c1533e45f55f80634a5129))
* **test:** wire PowerShell profile on Windows for launchers-wired env test ([#62](https://github.com/Vivswan/copilot-env/issues/62)) ([9e608b5](https://github.com/Vivswan/copilot-env/commit/9e608b5a1213d06376624ccbf9037923d1f3a2cb))

## [3.3.16](https://github.com/Vivswan/copilot-env/compare/v3.3.15...v3.3.16) (2026-06-30)


### Bug Fixes

* **setup:** pin nvm default alias to the installed version, not lts/* ([00c255d](https://github.com/Vivswan/copilot-env/commit/00c255dcffff395f05bf1ebbc9e259511dd9f907))
* **setup:** run patch-package under bun in postinstall ([2183107](https://github.com/Vivswan/copilot-env/commit/218310712d02b614c73dc9d1e84fdeedbca4a521))

## [3.3.15](https://github.com/Vivswan/copilot-env/compare/v3.3.14...v3.3.15) (2026-06-29)


### Bug Fixes

* **launchers:** run clx under IS_SANDBOX=1 ([255fadb](https://github.com/Vivswan/copilot-env/commit/255fadbe65ed8c747173cf00fe4b60470231e915))
* **setup:** put node on PATH when running nvm-resolved npm ([6cfdc4a](https://github.com/Vivswan/copilot-env/commit/6cfdc4a11949fcd5df7f2096b1c6b4129c6da123))

## [3.3.14](https://github.com/Vivswan/copilot-env/compare/v3.3.13...v3.3.14) (2026-06-29)


### Bug Fixes

* materialize doc symlinks as copies so Windows install/update works ([#52](https://github.com/Vivswan/copilot-env/issues/52)) ([807ce59](https://github.com/Vivswan/copilot-env/commit/807ce592a43fa9db575ad12d9817f413ec2b9959))

## [3.3.13](https://github.com/Vivswan/copilot-env/compare/v3.3.12...v3.3.13) (2026-06-28)


### Bug Fixes

* send Copilot editor-client headers in Claude direct mode ([8ed3330](https://github.com/Vivswan/copilot-env/commit/8ed33305d8fd3816e87afb022e672f6930c5f37e))

## [3.3.12](https://github.com/Vivswan/copilot-env/compare/v3.3.11...v3.3.12) (2026-06-28)


### Bug Fixes

* measure idle-watchdog activity from inference logs so health cannot perturb it ([5e75b85](https://github.com/Vivswan/copilot-env/commit/5e75b854b4b4e0953b353631265d21e6876127a3))

## [3.3.11](https://github.com/Vivswan/copilot-env/compare/v3.3.10...v3.3.11) (2026-06-26)


### Bug Fixes

* add proxy identity and port-ownership checks to agent health ([5861ffd](https://github.com/Vivswan/copilot-env/commit/5861ffde0874b179c756ef41885d232b9a787fef))
* expose tunable proxy config scalars via agent config ([461173d](https://github.com/Vivswan/copilot-env/commit/461173dc6b3669b1428861edeb9376ce192105b7))
* report idle watchdog status in agent health ([35cb720](https://github.com/Vivswan/copilot-env/commit/35cb7208fb8bddd889e73a61b0526302682eb26c))
* retry the release lookup so a transient GitHub API failure does not abort installs ([01aa5df](https://github.com/Vivswan/copilot-env/commit/01aa5dfdf6f9cc569ae720820d83870d0bf14c3b))

## [3.3.10](https://github.com/Vivswan/copilot-env/compare/v3.3.9...v3.3.10) (2026-06-26)


### Bug Fixes

* generate model aliases for dash-form catalog ids ([2d0d7dd](https://github.com/Vivswan/copilot-env/commit/2d0d7ddc88d704ffd3a192c2a96fc8f31ecbd4da))

## [3.3.9](https://github.com/Vivswan/copilot-env/compare/v3.3.8...v3.3.9) (2026-06-22)


### Bug Fixes

* add Median/day, active-day coverage, and cost --per-day breakdown ([8b1d083](https://github.com/Vivswan/copilot-env/commit/8b1d0838ec5eb02a7032cefa066488332694ec0e))

## [3.3.8](https://github.com/Vivswan/copilot-env/compare/v3.3.7...v3.3.8) (2026-06-14)


### Bug Fixes

* make `agent start` idempotent in the managed lifecycle ([594066f](https://github.com/Vivswan/copilot-env/commit/594066f016d28bfecd7da46ba3a9aca947ac66c0))
* make the local proxy work for Codex on Windows ([219b80f](https://github.com/Vivswan/copilot-env/commit/219b80fd9ff193ae1f3ffb1c1f54fd667e21fcf1))
* route gh-cli/gho_ credentials through the token passthrough ([c38f5c1](https://github.com/Vivswan/copilot-env/commit/c38f5c1be29108db5e9bbe04eab31dfe21a1cd42))

## [3.3.7](https://github.com/Vivswan/copilot-env/compare/v3.3.6...v3.3.7) (2026-06-14)


### Bug Fixes

* migrate existing configs from localhost to 127.0.0.1 on update ([9617977](https://github.com/Vivswan/copilot-env/commit/9617977783d8a77d5717ae5b9d7d1959edec4db1))
* probe both loopback families concurrently in the liveness check ([54cfeda](https://github.com/Vivswan/copilot-env/commit/54cfeda5ff200011ce76d2ae59ca8060dfb73186))

## [3.3.6](https://github.com/Vivswan/copilot-env/compare/v3.3.5...v3.3.6) (2026-06-13)


### Bug Fixes

* backfill test coverage for the untested subsystems ([470b368](https://github.com/Vivswan/copilot-env/commit/470b3686c2f6b3d1a657824cdb76961f3f041210))
* drop the redundant `agent update --cooldown` flag ([4765471](https://github.com/Vivswan/copilot-env/commit/476547170fbb0fcc6411290f1cecd8e14893cb31))
* make the start --check probe activity-neutral for the idle watchdog ([0f621ac](https://github.com/Vivswan/copilot-env/commit/0f621ace21f692bd681c4f0777c237a172789a6d))
* print a human-readable status from start --check ([d8658e9](https://github.com/Vivswan/copilot-env/commit/d8658e946d86cc5ca383e8a0d3bdfd67005b3f37))
* reach the proxy at 127.0.0.1 and consolidate child-env PATH handling ([d450f91](https://github.com/Vivswan/copilot-env/commit/d450f9142a36128504a8071b62062123bc60b064))
* several Windows incompatibilities (Claude helper, health probe, paths) ([897fcbd](https://github.com/Vivswan/copilot-env/commit/897fcbd2c0a8d4a321227f5ed59f457876362e19))

## [3.3.5](https://github.com/Vivswan/copilot-env/compare/v3.3.4...v3.3.5) (2026-06-13)


### Bug Fixes

* add `agent config` and route the scattered knobs through it ([5520b4e](https://github.com/Vivswan/copilot-env/commit/5520b4edb385cc6cc92981033d6558e10ee3d5f6))
* add a gpt-latest alias for the newest non-mini GPT ([53982ea](https://github.com/Vivswan/copilot-env/commit/53982ea63a899b7cb3f6fbff3aec894d72ad83ae))
* auto-start the proxy on demand in agent proxy mode ([de6c654](https://github.com/Vivswan/copilot-env/commit/de6c6549878d5d462ece27bf98ce6fbb09343cf6))
* opt-in managed proxy lifecycle (auto-start + idle auto-stop) ([c9442c5](https://github.com/Vivswan/copilot-env/commit/c9442c541a56b89458f49123c4c7d4015c156aa1))

## [3.3.4](https://github.com/Vivswan/copilot-env/compare/v3.3.3...v3.3.4) (2026-06-12)


### Bug Fixes

* add --gh-token for headless Direct mode without the gh CLI ([c8beda5](https://github.com/Vivswan/copilot-env/commit/c8beda5b1b3f1aef949b953cdc2e054e9ee17d8e))
* consolidate the CLI surface and share the gh-token store ([1586274](https://github.com/Vivswan/copilot-env/commit/1586274cefc946de09f776a86941009a806d73cb))
* drive the proxy with a PAT via a fetch-preload shim, not opencode ([8b8980a](https://github.com/Vivswan/copilot-env/commit/8b8980a823f3b98b5d5d2b4a0fc1e456b2ab430d))
* prompt for gh-token when GH_TOKEN/GITHUB_TOKEN are unset ([916f62b](https://github.com/Vivswan/copilot-env/commit/916f62b916a5fcc67fe4a77792d03e75a6c7a1e5))
* provider-driven credential behind a Credential class, with semver + valibot ([ef49ec7](https://github.com/Vivswan/copilot-env/commit/ef49ec75cef1d4273dfab27e76fae24cb54b88ec))
* run the proxy in passthrough mode for PAT credentials ([8955d57](https://github.com/Vivswan/copilot-env/commit/8955d57219f2786e43af2348a37d52758b84cd0c))
* unify the Codex model provider under a single copilot-env id ([7bae708](https://github.com/Vivswan/copilot-env/commit/7bae70840c6d2eeaeb2a3ee0c7b2d487af6c1de2))
* write the proxy log tail raw and export the passthrough constant ([602e04d](https://github.com/Vivswan/copilot-env/commit/602e04d3380297b34ac2008c6790d70b346a718e))

## [3.3.3](https://github.com/Vivswan/copilot-env/compare/v3.3.2...v3.3.3) (2026-06-11)


### Bug Fixes

* load the Claude Direct-probe apiKeyHelper by pairing --bare with --settings ([09d952f](https://github.com/Vivswan/copilot-env/commit/09d952f6449db4ccede4f86da67f9b3f9308976b))

## [3.3.2](https://github.com/Vivswan/copilot-env/compare/v3.3.1...v3.3.2) (2026-06-11)


### Bug Fixes

* make codex Direct detection work outside a git repo and show the full live error ([f5cd2ea](https://github.com/Vivswan/copilot-env/commit/f5cd2ea8c3cbf8a6b6bda97ab0a292882f1784b6))

## [3.3.1](https://github.com/Vivswan/copilot-env/compare/v3.3.0...v3.3.1) (2026-06-11)


### Bug Fixes

* surface why agent init falls back to the proxy and sanitize the probe env ([ec5c7e4](https://github.com/Vivswan/copilot-env/commit/ec5c7e4ad388bad57259523e28cbfb892828e946))

## [3.3.0](https://github.com/Vivswan/copilot-env/compare/v3.2.0...v3.3.0) (2026-06-10)


### Features

* **codex:** add --mobile to pair the Codex app with phone remote-control ([6449597](https://github.com/Vivswan/copilot-env/commit/6449597b6e15cd10923902708577c6262355b54d))
* **codex:** disable image_generation in Direct mode, drop it for proxy ([dba197e](https://github.com/Vivswan/copilot-env/commit/dba197ecab388cc2274b3512b0a38dd6642f4fe8))
* **codex:** drive the Codex app on Windows for --mobile; gate Linux ([a5a61c1](https://github.com/Vivswan/copilot-env/commit/a5a61c1eb4ec981b67bc4e77a2e6d5655e5e8aa5))
* rename the local service from 'gateway' to 'proxy' and polish CLI output ([421fc07](https://github.com/Vivswan/copilot-env/commit/421fc07f1e7c7aa9de0f6c8f67bbe5e3737c3a2d))


### Bug Fixes

* add clx/cox/cxx permissive launcher variants ([d5117cd](https://github.com/Vivswan/copilot-env/commit/d5117cda9c46b8bed35043d840729ce30c91f29d))
* added on auto-detect to README; warn on Direct ([0520dd5](https://github.com/Vivswan/copilot-env/commit/0520dd50454ea501dc11edc4bfa7d01c97b32c3d))
* align agent cost bullet in init guidance box ([ec0565e](https://github.com/Vivswan/copilot-env/commit/ec0565e3ac0afc8e131e85fb6bbe6898096881f0))
* harden Direct auto-detect probe with retry + env sanitization ([8ca98b6](https://github.com/Vivswan/copilot-env/commit/8ca98b6fee39bff60c250634a33704014f4e6d62))

## [3.2.0](https://github.com/Vivswan/copilot-env/compare/v3.1.2...v3.2.0) (2026-06-10)


### Features

* add Claude Code provider wiring (GitHub Copilot Direct + gateway proxy) ([57c736a](https://github.com/Vivswan/copilot-env/commit/57c736a74f62d61abaa09522f4bccfb3e734c904))
* agent init + codex/claude provider commands with live auto-detect ([c4518bc](https://github.com/Vivswan/copilot-env/commit/c4518bcf7ad1ebee5cadb8a01c30dcfe532527d8))
* configure agents via their own config files; agent env exports CODEX_HOME only ([e7d250f](https://github.com/Vivswan/copilot-env/commit/e7d250f6b67321232a2b7c7f451b35a825a6dd5a))
* support direct Copilot provider mode ([76ad1c8](https://github.com/Vivswan/copilot-env/commit/76ad1c858e999473073c2953e46787cfc62b9144))
* support setup-codex-host on macOS and render CLI errors as friendly messages ([ae3d726](https://github.com/Vivswan/copilot-env/commit/ae3d726ff2d1fa8d93cfa0926f176ba10d4525b0))


### Bug Fixes

* launch agent CLI shims via cmd.exe on Windows for Direct auto-detect ([aa5ec55](https://github.com/Vivswan/copilot-env/commit/aa5ec551398534877471918c72fcf57de8780036))
* make error and warning messages clearer and more actionable ([a7d97d7](https://github.com/Vivswan/copilot-env/commit/a7d97d755537591ac2e9a9e078cccadb0a14252b))
* probe gh auth once per health run to avoid a double-spawn timeout ([77f48ac](https://github.com/Vivswan/copilot-env/commit/77f48ace2e59c7a03e438c70263a624834a2f0b8))
* probe gh auth without blocking health; widen health smoke-test budgets ([1c65fe2](https://github.com/Vivswan/copilot-env/commit/1c65fe2e16e9c04855d4243f7f18e0502083e4ec))

## [3.1.2](https://github.com/Vivswan/copilot-env/compare/v3.1.1...v3.1.2) (2026-06-09)


### Bug Fixes

* add opt-in autoupdate for the copilot-env checkout ([d327078](https://github.com/Vivswan/copilot-env/commit/d3270789a90205324bbd68041942cb45ed15045c))
* add per-category cost breakdown to agent cost ([ab70dcb](https://github.com/Vivswan/copilot-env/commit/ab70dcbce04f56346e6eaaa74c56b243e295fe04))
* mark CodeQL env export alerts as false positives ([9250090](https://github.com/Vivswan/copilot-env/commit/9250090f94d59157caba08a50e172a30be055479))
* raise the gateway version floor to 1.11.0 ([5afd663](https://github.com/Vivswan/copilot-env/commit/5afd6638e3410904655bac37c94fa57a2b715805))
* replace COPILOT_API_NO_FLOAT with COPILOT_API_MIN_RELEASE_AGE ([a0485bb](https://github.com/Vivswan/copilot-env/commit/a0485bbfac181f9a93b5ff1a2bb2303328045534))
* surface autoupdate and gateway float cooldown in agent health ([d37dee3](https://github.com/Vivswan/copilot-env/commit/d37dee35d2b5d5374516dd7909156d84afb9c7f6))

## [3.1.1](https://github.com/Vivswan/copilot-env/compare/v3.1.0...v3.1.1) (2026-06-09)


### Bug Fixes

* expand agent health into a scoped diagnostic command ([271b21b](https://github.com/Vivswan/copilot-env/commit/271b21b5413dff3629792d055e5fc0abc019ecf6))

## [3.1.0](https://github.com/Vivswan/copilot-env/compare/v3.0.0...v3.1.0) (2026-06-08)


### Features

* flatten CLI commands and add custom root help ([8ae6c53](https://github.com/Vivswan/copilot-env/commit/8ae6c53b0535a2f046aaa3ade02995ed7f85440f))


### Bug Fixes

* use GitHub asset digests for release installs ([bc32c84](https://github.com/Vivswan/copilot-env/commit/bc32c847c9c058e5b7ae26be128fc782c942ac64))
* use singular PowerShell helper noun ([4dd9797](https://github.com/Vivswan/copilot-env/commit/4dd9797ba525fc9c54a3a54ff55479cdb097a8db))

## [3.0.0](https://github.com/Vivswan/copilot-env/compare/v2.0.0...v3.0.0) (2026-06-08)


### ⚠ BREAKING CHANGES

* v2.0.0 was skipped for installer assets; v3.0.0 is the supported installer release.
* bootstrap installers now only install bun, fetch the selected release, run the bundled installer, and leave optional CLIs and launchers to agent setup.

### Features

* harden release installer assets ([d7c37c7](https://github.com/Vivswan/copilot-env/commit/d7c37c74b111d63533428fee998d17388020cb82))
* make install + update fully git-free via release tarballs ([5945526](https://github.com/Vivswan/copilot-env/commit/594552655a57d1013c843998ffba610025de53ca))
* opt-in cl/co/cx launchers, shell/ folder, and update migrations ([acffd84](https://github.com/Vivswan/copilot-env/commit/acffd8480aea50e7d9455604e492c4a613a7868e))
* publish v3 installer release ([0ab58b8](https://github.com/Vivswan/copilot-env/commit/0ab58b8ed9045251c937b1d2ad48c488f4ed2a78))
* release-based install with agent update / shell-integration ([857ef36](https://github.com/Vivswan/copilot-env/commit/857ef3641d5755fe714a9dba8e027976756039e5))
* rename codex_config/host_codex to codex-config/host-codex ([c37a834](https://github.com/Vivswan/copilot-env/commit/c37a83410b4cdbf89404a5e9a74ee3497ec24eab))
* show the release version while installing ([e492f73](https://github.com/Vivswan/copilot-env/commit/e492f736e5185ef1adc17a10a0696067b7933c3d))
* simplify installer bootstrap and setup flow ([01c72b4](https://github.com/Vivswan/copilot-env/commit/01c72b4fc9746a72a20e4a35c166b8cb11c16684))


### Bug Fixes

* allow release smoke to resolve draft assets ([0e9d787](https://github.com/Vivswan/copilot-env/commit/0e9d787061bea5a926d65c82db32b173d986f484))
* correct gateway float and env loading ([2d4bae1](https://github.com/Vivswan/copilot-env/commit/2d4bae14cbb64901d49bd597c7e83e55aec2e45a))
* download draft release assets through API ([6a00313](https://github.com/Vivswan/copilot-env/commit/6a00313725d7386ac0d42d02a5718c472aa5932c))
* harden installer CI against transient downloads ([#17](https://github.com/Vivswan/copilot-env/issues/17)) ([bb82ec0](https://github.com/Vivswan/copilot-env/commit/bb82ec0205186d6265fa6b61908a4deba352a215))
* install.sh installs deps even with --no-shell-integration ([55f3b3d](https://github.com/Vivswan/copilot-env/commit/55f3b3d1dc41c56e3b4adbf421b6a3731bd5caeb))
* make Codex .env writes non-destructive ([c49bc73](https://github.com/Vivswan/copilot-env/commit/c49bc7321618c8bd0911ebfc1a7a0e8c424cc87d))
* pin release installer assets ([0b1a0f7](https://github.com/Vivswan/copilot-env/commit/0b1a0f7f492dbaecdbe8c416b68dccf33f04c049))
* PR Title validation ([941fc14](https://github.com/Vivswan/copilot-env/commit/941fc14a86b702ac5dea1aff8019c28eb5eedbb3))
* resolve draft release archive assets ([c479b43](https://github.com/Vivswan/copilot-env/commit/c479b4386fb8eb0f4d0998a67415a2113849d122))
* skip unavailable execution policy cmdlets ([b688ce5](https://github.com/Vivswan/copilot-env/commit/b688ce50d636653675526db54f23f1883e5a1985))
* unify the Codex gateway key as OPENAI_API_KEY and enforce managed provider fields ([b96ca71](https://github.com/Vivswan/copilot-env/commit/b96ca7155bf2fe2eecb4c3c460abd3b6a53c55da))

## [2.0.0](https://github.com/Vivswan/copilot-env/compare/v1.3.0...v2.0.0) (2026-06-08)


### ⚠ BREAKING CHANGES

* bootstrap installers now only install bun, fetch the selected release, run the bundled installer, and leave optional CLIs and launchers to agent setup.

### Features

* harden release installer assets ([d7c37c7](https://github.com/Vivswan/copilot-env/commit/d7c37c74b111d63533428fee998d17388020cb82))
* simplify installer bootstrap and setup flow ([01c72b4](https://github.com/Vivswan/copilot-env/commit/01c72b4fc9746a72a20e4a35c166b8cb11c16684))


### Bug Fixes

* correct gateway float and env loading ([2d4bae1](https://github.com/Vivswan/copilot-env/commit/2d4bae14cbb64901d49bd597c7e83e55aec2e45a))
* harden installer CI against transient downloads ([#17](https://github.com/Vivswan/copilot-env/issues/17)) ([bb82ec0](https://github.com/Vivswan/copilot-env/commit/bb82ec0205186d6265fa6b61908a4deba352a215))
* pin release installer assets ([0b1a0f7](https://github.com/Vivswan/copilot-env/commit/0b1a0f7f492dbaecdbe8c416b68dccf33f04c049))
* skip unavailable execution policy cmdlets ([b688ce5](https://github.com/Vivswan/copilot-env/commit/b688ce50d636653675526db54f23f1883e5a1985))

## [1.3.0](https://github.com/Vivswan/copilot-env/compare/v1.2.2...v1.3.0) (2026-06-07)


### Features

* opt-in cl/co/cx launchers, shell/ folder, and update migrations ([acffd84](https://github.com/Vivswan/copilot-env/commit/acffd8480aea50e7d9455604e492c4a613a7868e))

## [1.2.2](https://github.com/Vivswan/copilot-env/compare/v1.2.1...v1.2.2) (2026-06-07)


### Bug Fixes

* make Codex .env writes non-destructive ([c49bc73](https://github.com/Vivswan/copilot-env/commit/c49bc7321618c8bd0911ebfc1a7a0e8c424cc87d))
* PR Title validation ([941fc14](https://github.com/Vivswan/copilot-env/commit/941fc14a86b702ac5dea1aff8019c28eb5eedbb3))
* unify the Codex gateway key as OPENAI_API_KEY and enforce managed provider fields ([b96ca71](https://github.com/Vivswan/copilot-env/commit/b96ca7155bf2fe2eecb4c3c460abd3b6a53c55da))

## [1.2.1](https://github.com/Vivswan/copilot-env/compare/v1.2.0...v1.2.1) (2026-06-06)


### Bug Fixes

* install.sh installs deps even with --no-shell-integration ([55f3b3d](https://github.com/Vivswan/copilot-env/commit/55f3b3d1dc41c56e3b4adbf421b6a3731bd5caeb))

## [1.2.0](https://github.com/Vivswan/copilot-env/compare/v1.1.0...v1.2.0) (2026-06-06)


### Features

* rename codex_config/host_codex to codex-config/host-codex ([c37a834](https://github.com/Vivswan/copilot-env/commit/c37a83410b4cdbf89404a5e9a74ee3497ec24eab))
* show the release version while installing ([e492f73](https://github.com/Vivswan/copilot-env/commit/e492f736e5185ef1adc17a10a0696067b7933c3d))

## [1.1.0](https://github.com/Vivswan/copilot-env/compare/v1.0.0...v1.1.0) (2026-06-06)


### Features

* make install + update fully git-free via release tarballs ([5945526](https://github.com/Vivswan/copilot-env/commit/594552655a57d1013c843998ffba610025de53ca))

## [1.0.0](https://github.com/Vivswan/copilot-env/compare/v0.1.0...v1.0.0) (2026-06-06)


### Features

* release-based install with agent update / shell-integration ([857ef36](https://github.com/Vivswan/copilot-env/commit/857ef3641d5755fe714a9dba8e027976756039e5))
