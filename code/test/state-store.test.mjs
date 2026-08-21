import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StateStore } from "../src/state-store.mjs";

test("persists workspaces, tasks, manual gates, and session links", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-state-"));
  let store;
  let restoredStore;
  try {
    const statePath = path.join(directory, "state.json");
    store = new StateStore(statePath);
    const workspace = await store.registerWorkspace(directory, "Demo");
    const task = await store.ensureTask({ workspaceId: workspace.id, title: "Task", sessionKey: "session-1" });
    await store.addEntry(task.id, "discussion", "Keep this", "decision");
    await store.advance(task.id, "User approved specification.");
    await store.linkSession({ sessionKey: "session-1", sessionId: "bridge-1", chatUrl: "https://chatgpt.com/c/example" });

    restoredStore = new StateStore(statePath);
    const restored = restoredStore.snapshot();
    assert.equal(restored.tasks[task.id].stage, "specification");
    assert.equal(restored.tasks[task.id].sections[0].entries[0].text, "Keep this");
    assert.equal(restored.sessions["session-1"].chatUrl, "https://chatgpt.com/c/example");
    assert.ok(existsSync(path.join(directory, "state.sqlite")));
  } finally {
    restoredStore?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("does not skip stages and can move back or pause", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-state-"));
  let store;
  try {
    store = new StateStore(path.join(directory, "state.json"));
    const workspace = await store.registerWorkspace(directory);
    const task = await store.ensureTask({ workspaceId: workspace.id });
    await store.advance(task.id, "approved");
    assert.equal(store.state.tasks[task.id].stage, "specification");
    await store.back(task.id, "revise");
    assert.equal(store.state.tasks[task.id].stage, "discussion");
    await store.pause(task.id, true);
    await assert.rejects(() => store.advance(task.id, "approved"), /paused/);
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("migrates and compacts a legacy JSON state into SQLite", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-state-"));
  const statePath = path.join(directory, "state.json");
  const taskId = "task-legacy";
  const outputEntries = Array.from({ length: 1_000 }, (_, index) => ({
    id: `output-${index}`,
    at: new Date(1_700_000_000_000 + index).toISOString(),
    kind: "codex-command-output",
    text: `fragment-${index}\n`,
    metadata: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1" },
  }));
  const completed = {
    id: "completed-1",
    at: new Date(1_700_000_002_000).toISOString(),
    kind: "codex-commandExecution-completed",
    text: "final output",
    metadata: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1" },
  };
  const sections = ["discussion", "specification", "decomposition", "execution", "review", "completed"]
    .map((stage, index) => ({ stage, status: index === 0 ? "active" : "pending", entries: stage === "execution" ? [...outputEntries, completed] : [] }));
  await writeFile(statePath, JSON.stringify({
    version: 1,
    workspaces: {},
    tasks: { [taskId]: { id: taskId, workspaceId: null, title: "Legacy", stage: "discussion", status: "active", paused: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sections } },
    sessions: {},
    workers: {},
    events: [],
  }), "utf8");

  let store;
  try {
    store = new StateStore(statePath);
    const execution = store.state.tasks[taskId].sections.find((section) => section.stage === "execution");
    assert.equal(execution.entries.length, 1);
    assert.equal(execution.entries[0].text, "final output");
    assert.ok(existsSync(`${statePath}.pre-sqlite.bak`));
    assert.ok(existsSync(path.join(directory, "state.sqlite")));
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
