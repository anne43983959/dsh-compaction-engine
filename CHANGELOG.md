# Changelog

## 0.4.0 — 2026-12-30

First public release of the `dsh-compaction-engine-040` generation, published as the successor in the original `dsh-compaction-engine` repository. The legacy 0.2.13 tree is preserved in history and tagged `v0.2.13`; this generation targets DSH 0.4.0-rc.2 only.

### Activated summary prompt routes

- Routing table / runtime manifest advanced to **r0.4.0**, status `active`.
- All eight ChatGPT/Codex rows now select `chatgpt-compact-v1.md` with `generic` profile.
- Gemini brand-shared row now selects `gemini-continuation-summary-v1.md` with `generic` profile.
- Claude brand-shared row now selects `claude-summary-v1.md` with `generic` profile.
- DeepSeek remains on `deepseek-ptc-v3.md` with `ptc-v3` profile and keeps the replay-only validation, optional bounded review, deterministic suffix and embedded bridge.
- Model identity metadata updated to mark the Claude route as active; recognition algorithm unchanged.
- Active routing regression coverage expanded: table version/status, exact row counts for each prompt, raw template selection, and generic profile assertions.

### Included engine capabilities

- PTC-only override of rc.2 Basic `summarize`; non-PTC sessions delegate to the host.
- Replay-only prompt enrichment with bounded timeline/evidence anchors and topology/state boundaries.
- Temporal Facts local verification and Fact Audit with fail-closed handling of failed tools, multiline citations and out-of-replay evidence.
- Optional single constrained review pass with cancellation propagation and draft fallback.
- Embedded bridge inside summary blocks, stale-tail sanitization and budget-tier shedding.
- Bounded read-only `memory_read(seq)` tool.

### Validation and accepted boundaries

- Release test suite: 20/20 passing.
- Same-backend real rc.2 `/compact` trials: ChatGPT-route 10/10, DeepSeek 10/10, Gemini-route 5/5, Claude-route 5/5 commit success on one synthetic technical handoff (~18k shadowed tokens); no first-attempt hard failures.
- Accepted quality limitations: ChatGPT output exceeded its soft token target; DeepSeek output was long/English-dominant and below its self-stated compression ratios; Gemini formatting/language varied; Claude stored a long analysis block and was the largest output. These are documented in README and are not represented as universal success.

## Legacy line (before 0.4.0)

- `0.2.13` — engine revision v3.11 for DSH 0.2.1-rc.5 / 0.2.2-rc.1; last commit before the 0.4 generation. See tag `v0.2.13` and the repository history.
