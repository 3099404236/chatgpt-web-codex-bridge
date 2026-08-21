import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AttentionNotifier } from "../src/attention-notifier.mjs";

function fixture(config = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "attention-notifier-"));
  const calls = [];
  const notifier = new AttentionNotifier({
    statePath: path.join(directory, "state.json"),
    config: { enabled: true, server_url: "https://relay.invalid/codex-notify", controller_token: "x".repeat(40), grace_ms: 20, ...config },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    logger: { warn() {} },
  });
  return { directory, calls, notifier };
}

async function waitFor(predicate, timeout = 500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("approval waits for grace period and then sends minimal notification", async (context) => {
  const app = fixture();
  context.after(() => {
    app.notifier.close();
    fs.rmSync(app.directory, { recursive: true, force: true });
  });
  app.notifier.handleFrame({ id: 41, method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1" } }, { workspaceName: "示例项目" });
  assert.equal(app.calls.length, 0);
  await waitFor(() => app.calls.length === 1);
  const body = JSON.parse(app.calls[0].options.body);
  assert.equal(body.kind, "approval");
  assert.match(body.body, /示例项目/);
  assert.equal(body.audio_base64, undefined);
});

test("resolved request inside grace period is cancelled locally and never sent", async (context) => {
  const app = fixture({ grace_ms: 100 });
  context.after(() => {
    app.notifier.close();
    fs.rmSync(app.directory, { recursive: true, force: true });
  });
  app.notifier.handleFrame({ id: "req-42", method: "item/tool/requestUserInput", params: { threadId: "thread-2", turnId: "turn-2" } });
  app.notifier.handleFrame({ method: "serverRequest/resolved", params: { threadId: "thread-2", requestId: "req-42" } });
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(app.calls.length, 0);
  assert.equal(app.notifier.status().pendingRequests, 0);
});

test("resolved delivered request emits remote cancellation", async (context) => {
  const app = fixture({ grace_ms: 0 });
  context.after(() => {
    app.notifier.close();
    fs.rmSync(app.directory, { recursive: true, force: true });
  });
  app.notifier.handleFrame({ id: "req-43", method: "item/fileChange/requestApproval", params: { threadId: "thread-3", turnId: "turn-3" } });
  await waitFor(() => app.calls.length === 1);
  app.notifier.handleFrame({ method: "serverRequest/resolved", params: { threadId: "thread-3", requestId: "req-43" } });
  await waitFor(() => app.calls.length === 2);
  assert.match(app.calls[1].url, /\/cancel$/);
});

test("successful turns are opt-in but failed turns notify immediately", async (context) => {
  const app = fixture({ notify_completed: false, grace_ms: 0 });
  context.after(() => {
    app.notifier.close();
    fs.rmSync(app.directory, { recursive: true, force: true });
  });
  app.notifier.handleFrame({ method: "turn/completed", params: { threadId: "thread-4", turn: { id: "turn-ok", status: "completed" } } });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(app.calls.length, 0);
  app.notifier.handleFrame({ method: "turn/completed", params: { threadId: "thread-4", turn: { id: "turn-bad", status: "failed", error: { message: "broken" } } } });
  await waitFor(() => app.calls.length === 1);
  assert.equal(JSON.parse(app.calls[0].options.body).kind, "failed");
});
