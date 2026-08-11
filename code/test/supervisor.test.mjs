import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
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

