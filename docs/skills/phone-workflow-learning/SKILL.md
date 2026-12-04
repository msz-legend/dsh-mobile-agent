---
name: phone-workflow-learning
display_name: "Phone Workflow Learning"
description: "Guide an agent to learn an unfamiliar Android app workflow on a paired phone and turn it into deterministic, replayable phone steps. Use when the user asks to learn or teach a phone workflow, record a phone process, produce replayable steps, or diagnose why a learned phone workflow failed to replay. This is the meta-learning process, not a single app task."
---

# Phone Workflow Learning

## Outcome

Produce a set of `{cap, args}` steps that replay deterministically on the same package and page fingerprint, backed by before/after evidence. Keep app-specific business logic out of this skill.

## Operating constraints

- Start with `phone_profile`, then `phone_get_state` and `phone_observe`.
- Drive the phone through `phone_control` or `phone_flow`. Use adb only when the user explicitly authorizes it in the current request.
- Stop at C2/C3 blocks: C2 covers sensitive pages and personal data; C3 covers destructive or high-risk actions. Never attempt deletion, payment, shutdown, screen lock, or factory reset.
- Keep calls out of the workflow. When a call arrives, wait for it to end.
- Keep credentials, OTPs, tokens, and personal data out of recipes and skills; store non-sensitive variables only.
- When accessibility or the connection drops, ask the user to restore it. Do not bypass permission gates.

## Workflow

### 1. Frame the workflow

- Write the learning goal as one `intent` sentence.
- Identify the target package from the UI, the installed-app list, or page text.
- Call `phone_learn(action="plan", intent=..., package=..., pageText=..., pageSignature=...)`.
- Treat `explore-manual-fallback` as a signal to explore step by step with human confirmation.
- Record the package, page fingerprint, and first safe action.
- **Completion criterion:** the intent, package, page fingerprint, and first safe action are recorded.

### 2. Explore and collect evidence

- Read the UI with `phone_observe` or `phone_get_ui_tree`. When a page is sensitive, stop instead of forcing it.
- Take a screenshot and cross-check coordinates against the UI tree.
- Prefer stable selectors (`description`, `text`, `resourceId`); use coordinates as a fallback.
- Record why a selector wins, for example: `matchIndex: 0` opens the wrong page, while `matchIndex: 1` opens the target.
- Record interaction feel: swipe distance, duration, one wheel notch in pixels, and whether the screen inherits defaults.
- Capture before/after state for every explored step.
- **Completion criterion:** every step has a selector or coordinate, a rationale, and before/after evidence.

### 3. Record and verify

- Pass the verified steps as `events` to `phone_learn(action="record", package=..., fingerprint=..., intent=..., events=...)`. This returns a candidate recipe.
- Finalize with `phone_learn(action="finalize", recipeId=..., verification=...)`.
- Include at least `beforeTree`, `afterTree`, `fingerprint`, `windowChanged`, and `errors` in verification.
- Promote to `verified` only when `errors=[]` and `afterTree` proves the target state.
- **Completion criterion:** the recipe is `verified` with host evidence, not a model claim.

### 4. Persist and replay

- List existing skills with `skill_run(action="list")` before creating a duplicate.
- Migrate a verified v2 recipe with `skill_run(action="migrate", recipeId=..., skillId=..., description=...)`. Text fields become variables such as `$input_1`.
- Promote with `skill_run(action="promote", skillId=...)`.
- Replay with `skill_run(action="run", skillId=..., variables={...}, context={packageName, fingerprint})`.
- Match the declared package, fingerprint, version, and contentHash. Keep the context check enabled.
- After replay, verify the end state with `phone_observe`. When it differs, return to exploration and record a new candidate.
- **Completion criterion:** a verified skill replays under the declared context and the observed end state matches the recorded target.

## Runtime contract

- `phone_learn(record)` creates a candidate recipe; `phone_learn(finalize)` promotes it to verified.
- `skill_run(migrate)` accepts verified v2 recipes only; `skill_run(run)` accepts verified skills only.
- For exact source locations and call paths, read `references/plugin-contract.md`.

## Done criteria

- A `{cap, args}` sequence exists and replays under the same package and page fingerprint.
- Every step comes from real UI observation and has before/after evidence.
- Unlearned or unsupported branches are marked explicitly, never written as deterministic steps.
