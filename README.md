# pi-prompt-diet

Reduce what the model reads: rewrite tool descriptions and instructions, then report exactly how many bytes were saved.

Context is the most expensive resource in a session. Most of its content is prose written by the host — tool snippets, tool descriptions, parameter docs, section text — and much of it is longer than necessary. This extension lets you replace that text without touching any capability: no tools added, no schema changed, nothing hidden from the model.

## Install

```bash
pi install git:github.com/cai7199/pi-prompt-diet
```

Requires Pi ≥ 1.5.0 and Node ≥ 22.19.

## See where you stand

```
/prompt-diet
```

With no configuration yet, this hands the model a task: read the guide and the bundled example, look at which tools this run actually has, propose a first cut, and — after you agree — write the config. Afterwards it reports what it changed and how many bytes that saved.

```
/prompt-diet status    # current source, level, byte count, per-surface summary
/prompt-diet check     # validate the config against the contract
/prompt-diet diff      # write a before/after table for every rule that replaced text
/prompt-diet export    # dump the config that is actually in force
/prompt-diet rollback  # restore everything to upstream text
```

## Where the config lives

The first one that exists wins:

| Level | Path |
| --- | --- |
| env | `PROMPT_DIET_CONFIG` (used as-is; a typo is an error, not a silent fallback) |
| agent | `<agentDir>/prompt-diet.json` — where `/prompt-diet` writes |
| package | `<package>/prompt-diet.json` — legacy location; read only, migrated to the agent directory on first load |
| local | `<package>/prompt-diet.local.json` (gitignored; for working on the extension itself) |
| preset | `<package>/prompt-diet.example.json` — the bundled example |

`/prompt-diet` writes to the agent directory, not the package: `pi update --extensions` resets the package checkout, so a config stored there would be overwritten. A config left in the old package location is copied to `<agentDir>/prompt-diet.json` on load; the old file is left untouched as a backup.

The extension never rewrites an existing config. The only automatic write is that one-time legacy migration. `prompt-diet.example.json` is read-only on purpose: it shows the format, so a first-time install reports "this is still the bundled example" instead of pretending to be tuned.

## What it can rewrite

Two hooks, two halves of the same prompt:

- `before_agent_start` → tool snippets, tool guidelines, prompt guidelines, sections, skill descriptions, appended prompt.
- `before_provider_request` → tool descriptions, parameter descriptions, and literal anchors inside the request text.

## Why it is safe to try

- **All or nothing.** One invalid rule rejects the whole file — a half-applied config is worse than none.
- **Budgeted.** 10 KB for snippets plus rules, 4 KB per tool description, 600 B per parameter, 20 KB for text replacements.
- **Drift-aware.** If upstream changes the text you rewrote, that key is suspended and the upstream wording is used until it changes back — a tool that gains a capability must not keep your old, wrong description.
- **Reversible.** `/prompt-diet rollback` restores the original text immediately.

## Requirements

The extension only edits text the host already sends. Tools exposed through `codemode` or `deferred` never appear in the request's tool list, so they are out of scope by construction.

## Development

```bash
node scripts/pack-check.mjs   # metadata, imports, secrets, and what npm pack would ship
```

`AGENTS.md` documents the file layout, the invariants, and the ledgers this extension keeps.

## License

MIT
