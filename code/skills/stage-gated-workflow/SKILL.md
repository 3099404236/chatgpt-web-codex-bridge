---
name: stage-gated-workflow
description: Run substantial coding tasks as a persistent, manually approved sequence of discussion, specification, decomposition, execution, review, and completion. Use when the user wants visible stages, durable task history, or explicit control over when work advances.
---

# Stage-gated Workflow

Keep one persistent dashboard task and append information to it throughout the conversation. Never replace or hide completed sections.

## Start

1. Call `workflow_create_task` with the absolute workspace path and a short title.
2. Publish the useful discussion summary with `workflow_publish` in `discussion`.
3. Record the returned `task_id` and reuse it for every later workflow call.

## Gates

The stage order is:

1. `discussion`
2. `specification`
3. `decomposition`
4. `execution`
5. `review`
6. `completed`

Do not advance merely because a stage looks complete. Ask whether the user wants to move on, then wait. Call `workflow_advance` only after an explicit approval in the current conversation. The approval note must briefly quote or paraphrase that approval. One call advances one stage only.

Use `workflow_back` when the user asks to revisit the preceding stage. Use `workflow_pause` when the user asks to stop and later resume. Pausing is a deliberate end of the current work loop; explain that the task remains saved.

## Stage outputs

- Discussion: goals, constraints, open questions, and decisions.
- Specification: agreed behavior, boundaries, acceptance checks, and security choices.
- Decomposition: small ordered tasks, executor choice, files, and validation.
- Execution: tool activity, diffs, tests, optional worker events, and blockers.
- Review: GPT inspection of changes and evidence, including any rework.
- Completed: final result, verification, limitations, and how to resume.

Append meaningful updates with `workflow_publish`; do not flood the dashboard with internal reasoning. If a required choice would materially change the result, remain in the current stage and ask the user.

