# Feature Proposals

Ideas surfaced by the Builder during daily improvement rounds, for the user to consider.

## 2026-07-19 — Auto-retry for failed scheduled rounds ✅ (implemented 2026-07-19 in `orchestrator/src/routines.ts`)

When a daily improvement round errors (it happened on both 2026-07-19 and 2026-07-20 —
`claude exited with code 1`, visible in the tasks table), nothing retries until the next
day, so the village silently loses a whole round. Add a one-shot retry in the scheduler:
if `runImprovementRound()`'s task lands in `status='error'`, requeue it once ~10 minutes
later, and prepend the previous error text to the prompt so the round can diagnose itself.
Rough approach: in `orchestrator/src/index.ts`, after submitting the round's task, poll or
hook its completion and call `submitTask` again with the failure context on error.
