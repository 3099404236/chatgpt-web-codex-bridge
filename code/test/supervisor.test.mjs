import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.mjs";

test("maps Codex App Server events into a persistent dashboard task", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-supervisor-"));
  const { server } = createSupervisor({ statePath: path.join(directory, "state.json"), logger: { error() {} } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (frame) => fetch(`${base}/api/codex/event`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(frame),
  });
  try {
    assert.equal((await post({ method: "thread/started", params: { thread: { id: "thread-1", cwd: directory, name: "Demo task" } } })).status, 200);
    assert.equal((await post({ method: "item/started", params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "commandExecution", command: "npm test" } } })).status, 200);
    assert.equal((await post({ method: "item/commandExecution/outputDelta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: "34 tests passed" } })).status, 200);
    assert.equal((await post({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { id: "item-1", type: "commandExecution", status: "completed", aggregatedOutput: "34 tests passed", exitCode: 0 } } })).status, 200);
    const state = await fetch(`${base}/api/state`).then((response) => response.json());
    const task = Object.values(state.tasks)[0];
    assert.equal(task.title, "Demo task");
    assert.equal(task.sections.find((section) => section.stage === "execution").entries.length, 2);
    assert.equal(state.sessions["thread-1"].taskId, task.id);
  } finally {
    server.close();
    await once(server, "close");
    await rm(directory, { recursive: true, force: true });
  }
});

test("drops ten thousand streaming deltas without growing persistent state", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-supervisor-"));
  const { server } = createSupervisor({ statePath: path.join(directory, "state.json"), logger: { error() {} } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/api/codex/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "thread/started", params: { thread: { id: "thread-load", cwd: directory, name: "Load test" } } }),
    });
    for (let offset = 0; offset < 10_000; offset += 100) {
      const events = Array.from({ length: 100 }, (_, index) => ({
        method: "item/commandExecution/outputDelta",
        params: { threadId: "thread-load", turnId: "turn-load", itemId: "item-load", delta: `x-${offset + index}` },
      }));
      const response = await fetch(`${base}/api/codex/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events }),
      });
      assert.equal(response.status, 200);
    }
    const ready = await fetch(`${base}/ready`).then((response) => response.json());
    const task = await fetch(`${base}/api/overview`).then((response) => response.json());
    const databaseSize = (await stat(path.join(directory, "state.sqlite"))).size;
    assert.equal(ready.metrics.ignoredCodexEvents, 10_000);
    assert.equal(Object.values(task.tasks)[0].sections.every((section) => section.entries.length === 0), true);
    assert.ok(databaseSize < 1024 * 1024);
  } finally {
    server.close();
    await once(server, "close");
    await rm(directory, { recursive: true, force: true });
  }
});

test("forwards structured approval and resolution events to the attention notifier", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-web-supervisor-"));
  const frames = [];
  const notifier = {
    handleFrame(frame, context) { frames.push({ frame, context }); },
    status() { return { configured: true, queuedOperations: 0 }; },
    reloadConfig() { return this.status(); },
    enqueueTest() { return { ok: true, id: "test-id" }; },
    close() {},
  };
  const { server } = createSupervisor({ statePath: path.join(directory, "state.json"), logger: { error() {}, warn() {} }, notifier });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (frame) => fetch(`${base}/api/codex/event`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(frame),
  });
  try {
    await post({ method: "thread/started", params: { thread: { id: "thread-attention", cwd: directory, name: "Attention task" } } });
    await post({ id: 51, method: "item/commandExecution/requestApproval", params: { threadId: "thread-attention", turnId: "turn-1", itemId: "item-1" } });
    await post({ method: "serverRequest/resolved", params: { threadId: "thread-attention", requestId: 51 } });
    assert.equal(frames.some(({ frame }) => frame.method === "item/commandExecution/requestApproval"), true);
    assert.equal(frames.some(({ frame }) => frame.method === "serverRequest/resolved"), true);
    const approval = frames.find(({ frame }) => frame.method === "item/commandExecution/requestApproval");
    assert.equal(approval.context.taskTitle, "Attention task");
    const ready = await fetch(`${base}/ready`).then((response) => response.json());
    assert.equal(ready.attention.configured, true);
  } finally {
    server.close();
    await once(server, "close");
    await rm(directory, { recursive: true, force: true });
  }
});
