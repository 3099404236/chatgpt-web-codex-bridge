import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ObserverService, observerDashboardHtml } from "../src/observer-service.mjs";

const silentLogger = { log() {}, error() {} };

test("keeps one persistent observer conversation and redacts recorded secrets", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "web-observer-"));
  const statePath = path.join(directory, "state.json");
  const eventLogPath = path.join(directory, "events.jsonl");
  const calls = [];
  const browser = {
    async ask(prompt, options) {
      calls.push({ prompt, options });
      return calls.length === 1 ? "它正在检查配置，过程正常。" : "它已经收到结果并继续推进。";
    },
    currentUrl() {
      return "https://chatgpt.com/c/observer-conversation";
    },
    async close() {},
  };

  try {
    const observer = new ObserverService({
      browser,
      statePath,
      eventLogPath,
      logger: silentLogger,
    });
    observer.observeRound({
      taskId: "task-one",
      round: 1,
      laneId: "browser-1",
      outcome: "completed",
      input: "password=very-secret-value",
      workerOutput: "读取配置文件",
      resultKind: "tool_call",
      toolName: "shell_command",
    });
    await observer.waitForIdle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.newChat, true);
    assert.match(calls[0].prompt, /只读的 Codex 工作循环旁白/);
    assert.doesNotMatch(calls[0].prompt, /very-secret-value/);
    assert.equal(observer.snapshot().events[0].status, "explained");
    assert.equal(observer.debugState().chatUrl, "https://chatgpt.com/c/observer-conversation");
    await observer.close();

    const resumedCalls = [];
    const resumed = new ObserverService({
      browser: {
        async ask(prompt, options) {
          resumedCalls.push({ prompt, options });
          return "它正在执行下一步。";
        },
        currentUrl() { return "https://chatgpt.com/c/unexpected-new-chat"; },
        async close() {},
      },
      statePath,
      eventLogPath,
      logger: silentLogger,
    });
    resumed.observeRound({
      taskId: "task-one",
      round: 2,
      outcome: "completed",
      input: "工具执行成功",
      workerOutput: "继续下一步",
    });
    await resumed.waitForIdle();

    assert.equal(resumedCalls.length, 1);
    assert.equal(resumedCalls[0].options.newChat, false);
    assert.equal(
      resumedCalls[0].options.conversationUrl,
      "https://chatgpt.com/c/observer-conversation",
    );
    const log = await readFile(eventLogPath, "utf8");
    assert.doesNotMatch(log, /very-secret-value/);
    assert.match(log, /password=\*\*\*/);
    await resumed.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a transient observer failure is queued and retried before later explanations", async () => {
  let attempts = 0;
  const observer = new ObserverService({
    browser: {
      async ask() {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary observer failure");
        return "第二轮仍然可以正常解释。";
      },
      currentUrl() { return "https://chatgpt.com/c/observer"; },
      async close() {},
    },
    logger: silentLogger,
    recoveryBaseDelayMs: 1,
    recoveryMaximumDelayMs: 2,
  });
  observer.observeRound({ taskId: "task", round: 1, error: "worker failed" });
  observer.observeRound({ taskId: "task", round: 2, workerOutput: "retry" });
  await observer.waitForIdle();

  const events = observer.snapshot().events;
  assert.equal(events[0].status, "explained");
  assert.equal(events[1].status, "explained");
  assert.equal(attempts, 3);
  assert.match(events[1].explanation, /正常解释/);
  await observer.close();
});

test("a configured observer without a lane persists work until a later restart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "web-observer-offline-"));
  const statePath = path.join(directory, "state.json");
  const eventLogPath = path.join(directory, "events.jsonl");
  try {
    const offline = new ObserverService({
      configured: true,
      enabled: false,
      statePath,
      eventLogPath,
      logger: silentLogger,
    });
    offline.observeRound({
      taskId: "offline-task",
      round: 7,
      workerOutput: "work completed while observer was offline",
    });
    await offline.waitForIdle();
    assert.equal(offline.snapshot().events[0].status, "waiting_for_channel");
    assert.equal(offline.debugState().queued, 1);
    await offline.close();

    const calls = [];
    const recovered = new ObserverService({
      browser: {
        async ask(prompt) { calls.push(prompt); return "已补充解释离线期间的回合。"; },
        currentUrl() { return "https://chatgpt.com/c/recovered-observer"; },
        async close() {},
      },
      configured: true,
      enabled: true,
      statePath,
      eventLogPath,
      logger: silentLogger,
    });
    await recovered.waitForIdle();
    assert.equal(calls.length, 1);
    assert.equal(recovered.snapshot().events[0].status, "explained");
    assert.match(recovered.snapshot().events[0].explanation, /补充解释/);
    await recovered.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("dashboard is a self-contained live observer page", () => {
  const html = observerDashboardHtml();
  assert.match(html, /Codex 工作旁白/);
  assert.match(html, /EventSource\('\/observer\/events'\)/);
  assert.match(html, /查看这一轮的原始内容/);
});
