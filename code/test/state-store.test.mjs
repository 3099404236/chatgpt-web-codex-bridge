import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StateStore } from "../src/state-store.mjs";

test("persists workspaces, tasks, manual gates, and session links", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-state-"));
  try {
    const statePath = path.join(directory, "state.json");
    const store = new StateStore(statePath);
    const workspace = await store.registerWorkspace(directory, "Demo");
    const task = await store.ensureTask({ workspaceId: workspace.id, title: "Task", sessionKey: "session-1" });
    await store.addEntry(task.id, "discussion", "Keep this", "decision");
    await store.advance(task.id, "User approved specification.");
    await store.linkSession({ sessionKey: "session-1", sessionId: "bridge-1", chatUrl: "https://chatgpt.com/c/example" });

    const restored = new StateStore(statePath).snapshot();
    assert.equal(restored.tasks[task.id].stage, "specification");
    assert.equal(restored.tasks[task.id].sections[0].entries[0].text, "Keep this");
    assert.equal(restored.sessions["session-1"].chatUrl, "https://chatgpt.com/c/example");
    assert.ok((await readFile(statePath, "utf8")).includes("User approved"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("does not skip stages and can move back or pause", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-state-"));
  try {
    const store = new StateStore(path.join(directory, "state.json"));
    const workspace = await store.registerWorkspace(directory);
    const task = await store.ensureTask({ workspaceId: workspace.id });
    await store.advance(task.id, "approved");
    assert.equal(store.state.tasks[task.id].stage, "specification");
    await store.back(task.id, "revise");
    assert.equal(store.state.tasks[task.id].stage, "discussion");
    await store.pause(task.id, true);
    await assert.rejects(() => store.advance(task.id, "approved"), /paused/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

