# Changelog

## [0.1.5] — 2026-12-13

### Fixed

- Generated tool descriptions no longer count as upstream drift. The codemode description is rebuilt per session from the active tool set — its `Nested tools:` catalog, `models` line and install paths change when the loadout changes. Those parts are now stripped before comparing (`stableOf`), and their baseline is kept per session (`sessionBaseline`) instead of in the shared baseline file. Two sessions with different tool sets no longer keep marking each other as upstream changes; a real change to the contract section still drifts.
- Generated-surface stale entries are dropped at session start, where the old behavior had no persisted baseline to verify them and left codemode overrides suspended forever.
- Drift records now keep a window around the first difference (with an `…(N identical chars)…` marker) instead of two identical 1,000-character prefixes, so `prompt-diet-drift.jsonl` shows what actually changed.

## [0.1.4] — 2026-12-03

### Fixed

- `/prompt-diet` now writes its config to `<agentDir>/prompt-diet.json` instead of the package
  checkout. `pi update --extensions` resets the package directory, so the old location silently
  discarded the user's tuning on every update.
- A config left in the old package location is migrated to the agent directory on first load.
  The old file is kept as a backup; if migration fails, it remains readable and the self-check
  tells the user to move it manually. The read order is now env → agent → legacy package → local
  override → bundled example.

## [0.1.3] — 2026-12-02

### Fixed

- Drift warnings only fire for keys this configuration actually rewrites. Surfaces that change
  every turn on their own — the codemode tool list, guidelines registered by other extensions —
  are no longer reported as "upstream changed", and never enter the suspension ledger.
- No double announcement on the first turn: drift is summarised once by the self-check
  ("suspended …"), and the per-turn notice only appears after that first check.

## [0.1.2] — 2026-12-02

### Fixed

- `settings.json` written by PowerShell 5.1 (`Set-Content -Encoding UTF8`) carries a BOM, and
  `JSON.parse` refuses it — the order check then silently saw no packages at all. BOM is stripped
  before parsing.

## [0.1.1] — 2026-12-02

### Added

- Load-order self-check. The extension has to run *after* skill-latch (which clears
  `systemPromptOptions.skills`, so rewriting skill descriptions before it is wasted) and *before*
  ACP/billion-context (which freezes a full `systemPrompt` snapshot in the same hook). Both fail
  silently, so the first turn of each session now compares the `packages` order in
  `settings.json` and, when everything sits behind a single entry, checks the symptom: skill
  descriptions configured while the native skill list is still in the prompt.

## [0.1.0] — 2026-12-02

First release. This is the extension as it runs inside its own repository, minus the tuning that
repository has accumulated: what ships here is the machinery, not somebody else's opinion about
which tool description is too long.

### Added

- `before_agent_start` rewrites tool snippets, tool guidelines, prompt guidelines, sections, skill
  descriptions and the appended prompt. `before_provider_request` rewrites tool descriptions,
  parameter descriptions, and literal anchors inside the request text.
- Five configuration levels (env → package → agent → local → bundled example). `/prompt-diet`
  writes to `<package>/prompt-diet.json`; the bundled `prompt-diet.example.json` is read-only so a
  fresh install reports "still the example" instead of pretending to be tuned.
- `/prompt-diet` with no arguments hands the model a task: read the guide and the example, look at
  which tools this run actually has, propose a first cut, write it after you agree.
- Drift suspension: if upstream changes the text a rule rewrote, that key falls back to the
  upstream wording and stays paused until the text changes back or you edit that key yourself. A
  tool that gains a capability must not keep a description of the capability it used to have.
- Whole-file rejection: one invalid rule rejects the config entirely. Budgets are enforced per
  surface (10 KB snippets plus rules, 4 KB per tool description, 600 B per parameter, 20 KB for
  text replacements).
- A self-check on the first turn of each session: configuration errors, missing configuration, and
  suspended keys are reported once with the file to look at; the drift ledger is referenced so the
  model can read what changed rather than guess.
- `/prompt-diet status | check | diff | export | rollback | on | off`.
