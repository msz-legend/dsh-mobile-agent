# Plugin contract

Read this file only when you need the exact source locations behind the learning and replay tools.

## Storage

- `lib/app-memory-store.js:19` — `const FILE = 'recipes.json'`; recipes live in `~/.dsh/dsh-mobile-bridge/app-memory/recipes.json`.
- `lib/skill-store.js:34-37` — default skill data file is `~/.dsh/dsh-mobile-bridge/app-memory/skills.json`.
- `lib/skill-store.js:155-165` — `skillMatchesContext()` strictly matches package, fingerprint, version, and contentHash.

## Record and verify

- `index.js:1177-1188` — `phone_learn(record)` calls `buildFromDemonstration()` and saves a candidate recipe.
- `lib/demonstration-recorder.js:108-160` — converts a demonstration event stream into a v2 recipe.
- `lib/verify-loop.js:25-47` — `evaluate()` uses host evidence to decide `verified`, `uncertain`, or `failed`.
- `index.js:1170-1175` — `phone_learn(finalize)` promotes a recipe with the supplied verification.
- `lib/learning-orchestrator.js:112` — `finalizeLearning()` chains verification and promotion.

## Migrate and replay

- `lib/skill-migration.js:55-95` — `skillFromRecipe()` accepts only a verified v2 recipe, creates a candidate skill, and turns text fields into variables such as `$input_1`.
- `lib/skill-runner.js:58-60` — only skills with `status=verified` are replayed.
