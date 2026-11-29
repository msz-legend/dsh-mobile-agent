# SDD ledger — plan: docs/aegis/plans/2026-11-28-android-capability-architecture.md

Spec (binding authority): docs/superpowers/specs/2026-11-28-android-capability-architecture-design.md (user approved m04062).
TDD Route: auto → strict (approval security boundary + shared contract + spec §8 explicit unit tests).
Execution route: inline (shared Kotlin/JS files + approval gate; subagent delegation previously failed).
Commit policy: NO git commits — plan §完成/退休 explicitly says execution produces no commit; user standing preference "no commit unless asked". (Ruling: task-done script's commit-range line is recorded as base==head, no commit created.)

## Pre-flight shared-interface scan

- Task 1 (Capability interface + Registry) → consumed by Tasks 3/4/7. Check: interface fields `id/minSdk/requiredPermissions/riskLevel/probe/execute/fallback`; Registry `register` rejects duplicate id, `get(id)` → nullable. **Found: Task 3 needs `ExecContext`/`CapResult`/`RiskLevel` which Task 1 must define. Ruling: Task 1 produces all four types; Task 3 consumes exactly those signatures.**
- Task 4 (Profile) → consumed by Tasks 5/8/9. Check: profile fields brand/oem/api/accessibility/screenshot/writeSettings/webView/keepAlive/installedApps/uiTreeReadability + manual markers. Ruling: ProfileStore canonical = phone; `lib/phone-profile.js` is a PC read-only mirror with identical field names; a JS test asserts field set.
- Task 3 (capability riskLevel) + Task 6 (PC plan-runner grouping) — DUAL SOURCE risk. Ruling: Kotlin capability classes are canonical for riskLevel; `lib/phone-plan-schema.js` holds a JS mirror `LOW_CAPABILITIES`/`HIGH_CAPABILITIES` used only for approval grouping; a static test asserts the action id sets match (15 ids). Cost if wrong: a capability mislabeled LOW could batch-approve — mitigated by the JS+Kotlin both checked + HIGH list includes all side-effecting actions.
- Task 6 (`run_plan` payload) → consumed by Task 7 Router. Ruling: DSL shape `{intent?,steps:[{cap,args}],on_failure?,max_steps?}`; PC sends it as `payload.plan` on action `run_plan`; Router parses the same shape. JS test + Kotlin test both assert this exact schema.
- Approval gate location: spec §4 says "Router 分级审批" but §7 says "审批门位置不变：仍复用 approval-bridge，Router 只是新的调用入口". Ruling: graded grouping + requestDeviceApproval stay on PC in `lib/plan-runner.js` (bridge lives there); phone Router does precheck/execute/fallback only, no second approval channel. This satisfies §7's more specific constraint.
- Pre-flight conclusion: 5 shared-interface rows ruled above; proceed to Task 1.

## Tasks

- [x] Task 1 — Kotlin Capability 契约 + CapabilityRegistry (GREEN: 6/6 tests; RED confirmed first via unresolved-reference compile failure)
- [x] Task 2 — Kotlin 单元测试基础设施 (kotlin("test") + coroutines-test + isReturnDefaultValues; gradle testDebugUnitTest BUILD SUCCESSFUL)
- [x] Task 3 — 15 原子能力类 + 旧 action 兼容映射 (GREEN: 15/15 Kotlin tests, assembleDebug OK; risk grading HIGH=tap/input/swipe/brightness/volume/call/sms LOW=read/nav; null-safe jstr/jint helpers added for android.jar stubs; CapabilityCatalog + CapabilityMapping identity map)
- [x] Task 4 — CapabilityProbe + DeviceCapabilityProfile + 本地持久化 (GREEN: 20/20 Kotlin tests; toMap() stub-safe mirror; manual override survives re-probe)
- [x] Task 5 — PC 画像同步 + Agent 可读入口 (GREEN: phone-profile 5/5 JS tests; control-plane profile event frame; loopback GET /phone-profile.json; ctx.tools.register readonly phone_profile tool with graceful degrade; npm test/check green)
- [x] Task 6 — DSL schema + 分级审批编排 (GREEN: phone-plan 9/9 + plan-runner 7/7; lib/phone-plan-schema.js validatePlan/groupByRisk/PHONE_RISK_BY_CAP(15 ids); lib/plan-runner.js low-batch merge + high isolation + on_failure; run_plan action in phone-control schema + index.js invoke; npm test/check green)
- [x] Task 7 — 手机端 PlanRouter (GREEN: 26/26 Kotlin tests; PlanRouter on pure-Kotlin PlanModel (android.jar JSON inert under unitTests.isReturnDefaultValues); PlanJsonAdapter thin JSON bridge; re-validates caps/spoof/limit before executing; wired run_plan action into AccessibilityInstructionExecutor.executePlan via CapabilityCatalog+ExecContext; assembleDebug OK)
- [x] Task 8 — 画像可视化 UI (GREEN: ProfileActivity + activity_profile.xml + entry button in MainActivity status card + strings + manifest; ProfilePersistence (SharedPreferences) shared source; reprobe keeps manual overrides via ProfileStore.mergeRefresh; manual toggles; profile reported to PC on WS connect via WebSocketManager.profileProvider; 26/26 Kotlin tests + assembleDebug OK)
- [x] Task 9 — 四品牌降级矩阵 (GREEN: DegradationAdvisor.kt 字段驱动无品牌分支, 6 mock tests, profile 注入 ExecContext, 32/32 Kotlin tests + assembleDebug OK)
- [x] Task 10 — 迁移收尾 / 旧 owner 退休 (旧 handler 保留为兼容 shim; AccessibilityInstructionExecutor.kt:94-98 注释说明 15 action↔15 capability 身份映射; run_plan 走 Registry/PlanRouter; 待真机 E2E 全绿后再移除旧 handler)
- [ ] Task 11 — 真机逐项回归验收 (PARTIAL/BLOCKED: npm test/check exit=0; 32/32 Kotlin tests; assembleDebug+adb install OK. Historical E2E PASS from prior tasks: get_ui_tree/tap/screenshot API29 degraded/make_call high-risk block/reject fail-closed/clean tap. NEW architecture features (profile UI / run_plan / graded approval / degradation advice) NOT runtime-verified: host plugin routes 52611 /plugins/dsh-mobile-bridge/* all 404 after HMR touches; host startup log shows `Error: HMR is disposed` + `config reload at %C failed` — HMR reload capability is gone in the running host PID 1248; `node -e import('./index.js')` loads OK. Recovery requires restarting PID 1248 (owns both Web GUI 52611 and edge 8787) which would terminate this agent session; explicit user consent required.)
