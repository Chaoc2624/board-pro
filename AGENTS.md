# Agent Guardrails & Invariant Rule Table

Keep changes aligned with Path B SSOT (`src/domain/*`). Every rule below is paired with the code/type/test guardrail that enforces it — do not add ad-hoc workarounds in UI or collector layers that bypass these owners.

| Mistake Class / Rule | Authoritative Owner | Enforcement (Type / Invariant / Test) |
| :--- | :--- | :--- |
| **Dedicated cross-Bot subtasks (`question` / `handoff`) must stay grouped under their live parent and never detach as standalone `[Subtask]` roots — even after an earlier `bot_request_outcomes.ended_at` followed by same-thread resume or while supervising workers** | `src/domain/graph.ts` (`isDedicatedCrossBotTargetActive`, `isCrossBotEdgeClosedForTarget`, `buildExecutionDAG`) + `src/domain/projection.ts` (`buildWorkingExecutionTree`) | Type: `ExecutionTreeNode.attachment: WorkingTreeAttachment` (`src/domain/types.ts`). Invariant: **I13** in `src/domain/__tests__/invariantChecker.ts` (runs across all unit, matrix & 500-sequence fuzz suites). Regression: `src/domain/__tests__/crossBotDelegationSubtask.test.ts` (Real incident `3f092a4e -> 5799875c`). |
| **Single-track authoritative facts: `CollectedWorldFacts` → `collectedFactsToRawWorldSnapshot` is the sole entry into `engine.ts` — never fall back to lossy `LiveSession[]` adapters and never null out `lastCollectedFacts` on local mutations** | `src/domain/adapter.ts` (`collectedFactsToRawWorldSnapshot`) + `src/worker.ts` (`patchCollectedSessionFact`, `buildCurrentWorldSnapshot`) + `src/orcaCli.ts` (`OrcaCliAdapter.listSessionsWithMeta`) | Structural guard & regression: `src/domain/__tests__/crossBotDelegationSubtask.test.ts` + `src/worker.test.ts` (6 local mutation entrypoints + cold-boot safety). |
| **Never set `orphanParentLabel` when the parent session is present in the live snapshot** | `src/domain/adapter.ts` (`collectedFactsToRawWorldSnapshot`) | Regression: `Adapter guard` in `src/domain/__tests__/crossBotDelegationSubtask.test.ts` + **I13** in `invariantChecker.ts`. |
| **Dedicated non-home cross-Bot (`question` & `handoff`) subtasks must converge silently (`acked`) after reporting back instead of popping into Pending, while preserving escape valves (`Needs-you`, `blocked_on_human`, human takeover, unreplied orphan, hard failure whose parent is gone)** | `src/domain/graph.ts` (`isDedicatedCrossBotTopic`, `isDedicatedCrossBotSubtaskDone`, `hasTargetStartedNewerTurnAfterClose`) + `src/domain/engine.ts` (`isDelegatedBotSubtaskSession`) | Regression: `src/domain/__tests__/crossBotDelegationSubtask.test.ts` (Samples 1–3, Escape valves, Orphan delegations). |
| **Shared Bot Home Chats (`isHomeChat === true`) and human-taken-over topics must never be swallowed by stale/concurrent cross-Bot callers** | `src/domain/graph.ts` (`canAttachHomeChatTarget`, `isCrossBotEdgeClosedForTarget`, `hasTargetStartedNewerTurnAfterClose`) | Invariant: **I12** in `invariantChecker.ts`. Regression: `src/domain/__tests__/crossBotHomeSubtree.test.ts` & Item #405 in `src/domain/__tests__/invariants.test.ts`. |
| **One failure, one place: a subtask's hard failure shows only inside its parent task, and chats stopped by the same cause share one Pending card** | `src/domain/engine.ts` (`failureOwnerById`) + `src/domain/projection.ts` (`collapseSameCauseCards`) | Invariant: **I14** in `invariantChecker.ts` (runs in the 500-sequence fuzz suite). Regression: `src/recoveryWorker.test.ts`. |
| **Never wake a task twice: every automatic action is recorded before it runs, capped per task lineage and per hour, and skipped when Orca already continued the turn, the task was withdrawn / reassigned / finished, or that cannot be told. Never call `orca account select` automatically** | `src/recovery.ts` (`planRecovery`) + `src/recoveryFacts.ts` (`readRecoveryFacts`) + `src/worker.ts` (`withRecoveryLock`, `runRecoveryAction`) | Regression: `src/recovery.test.ts`, `src/recoveryFacts.test.ts`, `src/recoveryWorker.test.ts`. |
| **A continue message always carries the interrupted turn's own task — never a bare「继续」** | `src/recovery.ts` (`buildContinuePrompt`) + `src/worker.ts` (`executeResumeInPlace`) | Regression: `src/recoveryWorker.test.ts`, `src/worker.test.ts`. |
| **Subtree completion watermarks wake parents on `NO_REPLY` without resurrecting pre-upgrade legacy Done cards** | `src/domain/graph.ts` (`computeSubtreeCompletionWatermarkById`) + `src/domain/engine.ts` (`resolveEffectiveAckedAt`) | Regression: `src/domain/__tests__/crossBotSubtreeRollup.test.ts`. |
| **UI Working tab must consume `workingTree` (`attachment` / `roots` / `orphanRoots` / `nodesById`) directly — zero secondary parent/child graph construction** | `src/domain/projection.ts` + `src/ui/runningGrouping.ts` (`buildRunningHierarchy`) | Invariant: **I11** & **I13** in `invariantChecker.ts`. Regression: `src/ui/polymorphicViews.test.ts`, `src/ui/runningGrouping.test.ts`. |

## Verification Gate (Run Before Merge)

```bash
orca plugin types .
orca plugin validate .
orca plugin check .
orca plugin test .
bunx tsc -p tsconfig.json --noEmit
```
