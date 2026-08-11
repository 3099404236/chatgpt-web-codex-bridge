---
name: microtask-delegator
description: Prepare, optionally delegate, and verify very small coding tasks through the OMP DeepSeek V4 Flash worker. Use only when the user explicitly asks for or approves OMP/V4 delegation; otherwise keep execution with the main GPT agent.
---

# Microtask Delegator

OMP is an optional worker, never the default executor. The main GPT agent owns architecture, task splitting, review, and the final answer.

## Delegation gate

Do not call `delegate_to_omp` unless the user explicitly assigns the work to V4 Flash or approves a recommendation to do so. Merely reaching the execution stage is not approval.

## Valid microtask

A worker request must contain:

- exactly one objective with a concrete output;
- one or two allowed files;
- explicit forbidden paths or the default prohibition on all other paths;
- one exact verification command;
- named functions or sections when relevant;
- no unresolved product or architecture decision;
- a soft limit of 150 changed lines, except a clearly mechanical batch.

If the task does not fit, split it before delegating. Never ask the worker to “fix the project,” investigate an open-ended problem, or choose an architecture.

## Review loop

1. Record the microtask in the `decomposition` section with `workflow_publish`.
2. After explicit approval, call `delegate_to_omp` once.
3. Inspect the actual diff and run the stated test independently after the worker completes.
4. Classify the result as accepted, reworked, or failed and publish that classification to `review`.
5. Permit at most one retry. A retry must add diagnostic context or split the objective smaller; never send the identical task again.
6. If the retry fails, the main GPT agent takes over or reports the blocker.

Never accept a worker's success claim without local diff and test evidence. Cancel with `worker_cancel` if it edits outside scope, runs an unsafe command, or drifts from the objective.

