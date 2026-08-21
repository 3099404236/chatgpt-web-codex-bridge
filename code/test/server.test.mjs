import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBridgeServer } from "../src/server.mjs";
import { BrowserLanePool } from "../src/browser-lane-pool.mjs";

const silentLogger = { log() {}, error() {} };

async function withServer(run) {
  const browser = {
    async ask(prompt) {
      assert.match(prompt, /hello/);
      return "mock answer";
    },
    async status() {
      return "ready";
    },
  };
  const server = createBridgeServer({ browser, logger: silentLogger });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

async function withCustomServer(
  { browser, browserPool, observer, conversation, reliability, auditLogPath },
  run,
) {
  const server = createBridgeServer({
    browser,
    browserPool,
    observer,
    conversation,
    reliability,
    auditLogPath,
    logger: silentLogger,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

async function postResponse(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  return response.json();
}

test("serves a non-streaming Responses request", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "chatgpt-web", input: "hello" }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.output[0].content[0].text, "mock answer");
  });
});

test("sends each completed work round to the observer and serves its dashboard", async () => {
  const observed = [];
  const observer = {
    observeRound(event) { observed.push(event); },
    debugState() { return { enabled: true, queued: 0 }; },
    snapshot() { return { status: this.debugState(), events: observed }; },
    dashboardHtml() { return "<!doctype html><title>observer test</title>"; },
    subscribe() { return () => {}; },
  };
  const browser = {
    async ask() { return "plain worker answer"; },
    async status() { return "ready"; },
  };

  await withCustomServer({ browser, observer }, async (baseUrl) => {
    await postResponse(baseUrl, {
      model: "chatgpt-web",
      prompt_cache_key: "observed-thread",
      input: [{ role: "user", content: "inspect the project" }],
    });

    assert.equal(observed.length, 1);
    assert.equal(observed[0].outcome, "completed");
    assert.equal(observed[0].round, 1);
    assert.match(observed[0].input, /inspect the project/);
    assert.equal(observed[0].workerOutput, "plain worker answer");

    const api = await (await fetch(`${baseUrl}/observer/api`)).json();
    assert.equal(api.events.length, 1);
    const page = await fetch(`${baseUrl}/observer`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /observer test/);
    const debug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(debug.observer.enabled, true);
  });
});

test("releases Research requests when idle but retains interactive sessions", async () => {
  const browser = {
    async ask() { return "mock answer"; },
    async status() { return "ready"; },
  };
  const browserPool = new BrowserLanePool({
    browsers: [browser],
    affinityTtlMs: 60_000,
  });

  await withCustomServer({ browserPool }, async (baseUrl) => {
    await postResponse(baseUrl, {
      model: "chatgpt-web",
      prompt_cache_key: "research-web-report",
      client_metadata: {
        client: "research-codex",
        affinity_policy: "release-when-idle",
      },
      input: "research batch",
    });

    const researchDebug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(researchDebug.lastRequest.requestClass, "research-batch");
    assert.equal(researchDebug.lastRequest.affinityPolicy, "release-when-idle");
    assert.equal(researchDebug.browser.lanes[0].ownerSessionKey, null);

    await postResponse(baseUrl, {
      model: "chatgpt-web",
      prompt_cache_key: "interactive-thread",
      input: "interactive turn",
    });

    const interactiveDebug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(interactiveDebug.lastRequest.requestClass, "interactive");
    assert.equal(interactiveDebug.lastRequest.affinityPolicy, "interactive");
    assert.equal(interactiveDebug.browser.lanes[0].ownerSessionKey, "interactive-thread");
    assert.equal(interactiveDebug.browser.lanes[0].ownerAffinityTtlMs, 60_000);
  });
});

test("preserves citations collected from the ChatGPT webpage", async () => {
  const browser = {
    async ask() { return "answer with a source"; },
    async latestAssistantCitations() {
      return [{
        type: "url_citation",
        url: "https://example.com/paper",
        title: "Paper",
        start_index: 0,
        end_index: 0,
      }];
    },
    async status() { return "ready"; },
  };
  await withCustomServer({ browser }, async (baseUrl) => {
    const response = await postResponse(baseUrl, { model: "chatgpt-web", input: "find sources" });
    assert.equal(response.output[0].content[0].annotations[0].url, "https://example.com/paper");
  });
});

test("serves an SSE Responses request", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "chatgpt-web", input: "hello", stream: true }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const body = await response.text();
    assert.match(body, /response\.output_text\.delta/);
    assert.match(body, /mock answer/);
    assert.match(body, /data: \[DONE\]/);
  });
});

test("ends a failed SSE request with response.failed", async () => {
  const browser = {
    async ask() { throw new Error("selected page has been closed"); },
    async status() { return "ready"; },
  };
  await withCustomServer({ browser }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "chatgpt-web", input: "hello", stream: true }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"type":"response\.failed"/);
    assert.match(text, /"status":"failed"/);
    assert.match(text, /selected page has been closed/);
    assert.match(text, /data: \[DONE\]/);
  });
});

test("cancels browser work when the Responses client disconnects", async () => {
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  let markCancelled;
  const cancelled = new Promise((resolve) => {
    markCancelled = resolve;
  });
  const browser = {
    async ask(_prompt, { signal }) {
      markStarted();
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            markCancelled();
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
    async status() {
      return "ready";
    },
  };
  const server = createBridgeServer({ browser, logger: silentLogger });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  const request = http.request({
    host: "127.0.0.1",
    port,
    path: "/v1/responses",
    method: "POST",
    headers: { "content-type": "application/json" },
  });
  request.on("error", () => {});
  request.end(JSON.stringify({ model: "chatgpt-web", input: "hello", stream: true }));

  await started;
  request.destroy();
  await cancelled;

  server.close();
  await once(server, "close");
});

test("keeps one ChatGPT conversation for a Codex tool loop and sends only the delta", async () => {
  const calls = [];
  let chatNumber = 0;
  let currentUrl = "https://chatgpt.com/";
  const browser = {
    async ask(prompt, options) {
      if (options.newChat) {
        chatNumber += 1;
        currentUrl = `https://chatgpt.com/c/mock-${chatNumber}`;
      }
      calls.push({ prompt, ...options, url: currentUrl });
      if (calls.length === 1) {
        return [
          "type: function_call",
          "name: shell",
          "arguments:",
          "  command: pwd",
        ].join("\n");
      }
      return "type: final\ntext: tool loop complete";
    },
    currentUrl() {
      return currentUrl;
    },
    async status() {
      return "ready";
    },
  };
  const tools = [
    {
      type: "function",
      name: "shell",
      description: "run a command",
      parameters: { type: "object" },
    },
  ];

  await withCustomServer({ browser }, async (baseUrl) => {
    const first = await postResponse(baseUrl, {
      model: "chatgpt-web",
      prompt_cache_key: "codex-thread-1",
      input: [{ type: "message", role: "user", content: "inspect the project" }],
      tools,
    });
    const call = first.output[0];
    assert.equal(call.type, "function_call");

    const second = await postResponse(baseUrl, {
      model: "chatgpt-web",
      prompt_cache_key: "codex-thread-1",
      input: [
        { type: "message", role: "user", content: "inspect the project" },
        {
          type: "function_call",
          name: "shell",
          arguments: call.arguments,
          call_id: call.call_id,
        },
        { type: "function_call_output", call_id: call.call_id, output: "exit 0\nproject ok" },
      ],
      tools,
    });
    assert.equal(second.output[0].content[0].text, "tool loop complete");

    assert.equal(calls.length, 2);
    assert.equal(calls[0].newChat, true);
    assert.equal(calls[1].newChat, false);
    assert.equal(calls[0].expectStructuredOutput, true);
    assert.equal(calls[1].expectStructuredOutput, true);
    assert.equal(calls[1].conversationUrl, "https://chatgpt.com/c/mock-1");
    assert.match(calls[1].prompt, /\[NEW CONVERSATION ITEMS\]/);
    assert.match(calls[1].prompt, /project ok/);
    assert.doesNotMatch(calls[1].prompt, /inspect the project|\[TOOL CALL shell\]/);

    const debug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(debug.conversation.sessions[0].turns, 2);
    assert.equal(debug.conversation.sessions[0].rotations, 0);
    assert.deepEqual(
      debug.recentRequests.map((request) => request.mode),
      ["full-new-chat", "incremental-same-chat"],
    );
  });
});

test("restores a persisted Codex-to-ChatGPT conversation after bridge restart", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "chatgpt-bridge-session-"));
  const statePath = path.join(tempDir, "sessions.json");
  try {
    const firstBrowser = {
      async ask() { return "first answer"; },
      currentUrl() { return "https://chatgpt.com/c/persisted"; },
      async status() { return "ready"; },
    };
    await withCustomServer({ browser: firstBrowser, conversation: { statePath } }, async (baseUrl) => {
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "persisted-thread",
        input: [{ role: "user", content: "first question" }],
      });
    });
    const firstSaved = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(firstSaved.version, 5);
    assert.equal(firstSaved.sessions["persisted-thread"].preferredLaneId, "browser-1");

    let restoredOptions;
    let restoredPrompt;
    const secondBrowser = {
      async ask(prompt, options) {
        restoredPrompt = prompt;
        restoredOptions = options;
        return "second answer";
      },
      currentUrl() { return "https://chatgpt.com/c/persisted"; },
      async status() { return "ready"; },
    };
    await withCustomServer({ browser: secondBrowser, conversation: { statePath } }, async (baseUrl) => {
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "persisted-thread",
        input: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second question" },
        ],
      });
    });
    assert.equal(restoredOptions.newChat, false);
    assert.equal(restoredOptions.conversationUrl, "https://chatgpt.com/c/persisted");
    assert.match(restoredPrompt, /second question/);
    assert.doesNotMatch(restoredPrompt, /first question|first answer/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("restores two Codex sessions to their preferred browser lanes after restart", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "chatgpt-bridge-lanes-"));
  const statePath = path.join(tempDir, "sessions.json");
  const makeBrowser = (name, calls) => {
    let url = "https://chatgpt.com/";
    return {
      name,
      async ask(_prompt, options) {
        calls.push(name);
        if (options.newChat) url = `https://chatgpt.com/c/${name}`;
        else if (options.conversationUrl) url = options.conversationUrl;
        return `answer-${name}`;
      },
      currentUrl() { return url; },
      async status() { return "ready"; },
    };
  };

  try {
    const firstCalls = [];
    const firstPool = new BrowserLanePool({
      browsers: [makeBrowser("lane-a", firstCalls), makeBrowser("lane-b", firstCalls)],
      affinityTtlMs: 60_000,
    });
    await withCustomServer(
      { browserPool: firstPool, conversation: { statePath } },
      async (baseUrl) => {
        await postResponse(baseUrl, {
          model: "chatgpt-web",
          prompt_cache_key: "thread-a",
          input: [{ role: "user", content: "first a" }],
        });
        await postResponse(baseUrl, {
          model: "chatgpt-web",
          prompt_cache_key: "thread-b",
          input: [{ role: "user", content: "first b" }],
        });
      },
    );
    assert.deepEqual(firstCalls, ["lane-a", "lane-b"]);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(saved.sessions["thread-a"].preferredLaneId, "browser-1");
    assert.equal(saved.sessions["thread-b"].preferredLaneId, "browser-2");

    const secondCalls = [];
    const secondPool = new BrowserLanePool({
      browsers: [makeBrowser("lane-a", secondCalls), makeBrowser("lane-b", secondCalls)],
      affinityTtlMs: 60_000,
    });
    await withCustomServer(
      { browserPool: secondPool, conversation: { statePath } },
      async (baseUrl) => {
        await postResponse(baseUrl, {
          model: "chatgpt-web",
          prompt_cache_key: "thread-b",
          input: [
            { role: "user", content: "first b" },
            { role: "assistant", content: "answer-lane-b" },
            { role: "user", content: "second b" },
          ],
        });
        await postResponse(baseUrl, {
          model: "chatgpt-web",
          prompt_cache_key: "thread-a",
          input: [
            { role: "user", content: "first a" },
            { role: "assistant", content: "answer-lane-a" },
            { role: "user", content: "second a" },
          ],
        });
      },
    );
    assert.deepEqual(secondCalls, ["lane-b", "lane-a"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("retains every durable ChatGPT URL while compacting only old hot session state", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "chatgpt-bridge-retention-"));
  const statePath = path.join(tempDir, "sessions.json");
  const calls = [];
  let currentUrl = "https://chatgpt.com/";
  let created = 0;
  const browser = {
    async ask(prompt, options) {
      if (options.newChat) {
        created += 1;
        currentUrl = `https://chatgpt.com/c/retained-${created}`;
      } else if (options.conversationUrl) {
        currentUrl = options.conversationUrl;
      }
      calls.push({ prompt, ...options, currentUrl });
      return `answer ${calls.length}`;
    },
    currentUrl() { return currentUrl; },
    async status() { return "ready"; },
  };

  try {
    await withCustomServer(
      { browser, conversation: { statePath, maxHotSessions: 2 } },
      async (baseUrl) => {
        for (let index = 0; index < 10; index += 1) {
          await postResponse(baseUrl, {
            model: "chatgpt-web",
            prompt_cache_key: `retained-thread-${index}`,
            client_metadata: { client: "research-codex" },
            input: [{ role: "user", content: `question ${index}` }],
          });
        }

        const beforeResume = await (await fetch(`${baseUrl}/debug`)).json();
        assert.equal(beforeResume.conversation.durableSessions, 10);
        assert.equal(beforeResume.conversation.fullHotSessions, 2);
        assert.equal(beforeResume.conversation.sessions.filter((item) => item.hotState === "compacted").length, 8);

        await postResponse(baseUrl, {
          model: "chatgpt-web",
          prompt_cache_key: "retained-thread-0",
          input: [
            { role: "user", content: "question 0" },
            { role: "assistant", content: "answer 1" },
            { role: "user", content: "continue the first task" },
          ],
        });

        const resumed = calls.at(-1);
        assert.equal(resumed.newChat, false);
        assert.equal(resumed.conversationUrl, "https://chatgpt.com/c/retained-1");
        const afterResume = await (await fetch(`${baseUrl}/debug`)).json();
        assert.equal(afterResume.lastRequest.routeReason, "history-resync-same-chat");
      },
    );

    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(persisted.version, 5);
    assert.equal(Object.keys(persisted.sessions).length, 10);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("does not abandon the saved URL after a transient web failure", async () => {
  const calls = [];
  let currentUrl = "https://chatgpt.com/";
  const browser = {
    async ask(prompt, options) {
      if (options.newChat) currentUrl = "https://chatgpt.com/c/transient-old";
      calls.push({ prompt, ...options });
      if (calls.length === 1) return "first answer";
      if (calls.length === 2) {
        throw new Error("ChatGPT remained on an interim Thinking state after one automatic refresh; no final answer was returned.");
      }
      return "recovered answer";
    },
    currentUrl() { return currentUrl; },
    async status() { return "ready"; },
  };
  const body = {
    model: "chatgpt-web",
    prompt_cache_key: "transient-thread",
    input: [{ role: "user", content: "first" }],
  };

  await withCustomServer({ browser }, async (baseUrl) => {
    await postResponse(baseUrl, body);
    const continued = {
      ...body,
      input: [
        ...body.input,
        { role: "assistant", content: "first answer" },
        { role: "user", content: "second" },
      ],
    };
    const failed = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(continued),
    });
    assert.equal(failed.status, 502);
    let debug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(debug.conversation.sessions[0].invalid, false);
    assert.equal(debug.conversation.sessions[0].status, "transient_failed");
    assert.equal(debug.conversation.sessions[0].chatUrl, "https://chatgpt.com/c/transient-old");

    const recovered = await postResponse(baseUrl, continued);
    assert.equal(recovered.output[0].content[0].text, "recovered answer");
    assert.equal(calls[1].newChat, false);
    assert.equal(calls[2].newChat, false);
    assert.equal(calls[2].conversationUrl, "https://chatgpt.com/c/transient-old");
    assert.match(calls[2].prompt, /second/);
    assert.doesNotMatch(calls[2].prompt, /\[CONVERSATION INPUT\]/);
    debug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(debug.conversation.sessions[0].rotations, 0);
    assert.equal(debug.conversation.sessions[0].status, "healthy");
  });
});

test("replays an identical completed request without sending it to ChatGPT again", async () => {
  let calls = 0;
  const browser = {
    async ask() { calls += 1; return "cached answer"; },
    currentUrl() { return "https://chatgpt.com/c/idempotent"; },
    async status() { return "ready"; },
  };
  await withCustomServer({ browser }, async (baseUrl) => {
    const body = {
      model: "chatgpt-web",
      prompt_cache_key: "idempotent-thread",
      input: [{ role: "user", content: "do this once" }],
    };
    await postResponse(baseUrl, body);
    const replayed = await postResponse(baseUrl, body);
    assert.equal(replayed.output[0].content[0].text, "cached answer");
    assert.equal(calls, 1);
    const debug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(debug.lastRequest.mode, "cached-replay");
    assert.equal(debug.lastRequest.routeReason, "idempotent-replay");
  });
});

test("migrates a legacy invalid flag as a transient failure and resumes the old URL", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "chatgpt-bridge-legacy-invalid-"));
  const statePath = path.join(tempDir, "sessions.json");
  try {
    const browser1 = {
      async ask() { return "first answer"; },
      currentUrl() { return "https://chatgpt.com/c/legacy-old"; },
      async status() { return "ready"; },
    };
    await withCustomServer({ browser: browser1, conversation: { statePath } }, async (baseUrl) => {
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "legacy-invalid-thread",
        input: [{ role: "user", content: "first" }],
      });
    });
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    const session = saved.sessions["legacy-invalid-thread"];
    session.invalid = true;
    delete session.conversationStatus;
    delete session.consecutiveHardFailures;
    await writeFile(statePath, `${JSON.stringify(saved, null, 2)}\n`, "utf8");

    let options;
    const browser2 = {
      async ask(_prompt, received) { options = received; return "resumed"; },
      currentUrl() { return "https://chatgpt.com/c/legacy-old"; },
      async status() { return "ready"; },
    };
    await withCustomServer({ browser: browser2, conversation: { statePath } }, async (baseUrl) => {
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "legacy-invalid-thread",
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "continue" },
        ],
      });
    });
    assert.equal(options.newChat, false);
    assert.equal(options.conversationUrl, "https://chatgpt.com/c/legacy-old");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reserves source-conversation compression handoff without opening a new conversation", async () => {
  const calls = [];
  let currentUrl = "https://chatgpt.com/";
  const browser = {
    async ask(prompt, options) {
      calls.push({ prompt, ...options });
      if (calls.length === 1) {
        currentUrl = "https://chatgpt.com/c/hard-old";
        return "first answer";
      }
      if (calls.length <= 4) {
        throw new Error("CHATGPT_CONVERSATION_UNAVAILABLE: Conversation not found");
      }
      throw new Error("the browser should not be called after handoff is reserved");
    },
    currentUrl() { return currentUrl; },
    async status() { return "ready"; },
  };
  await withCustomServer(
    { browser, conversation: { hardFailureThreshold: 3 } },
    async (baseUrl) => {
      const firstInput = [{ role: "user", content: `original-${"x".repeat(10000)}` }];
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "hard-failure-thread",
        input: firstInput,
      });
      const continued = {
        model: "chatgpt-web",
        prompt_cache_key: "hard-failure-thread",
        input: [
          ...firstInput,
          { role: "assistant", content: "first answer" },
          { role: "user", content: "continue after failure" },
        ],
      };
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const response = await fetch(`${baseUrl}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(continued),
        });
        assert.equal(response.status, 502);
      }
      const reserved = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(continued),
      });
      assert.equal(reserved.status, 502);
      const reservedBody = await reserved.json();
      assert.match(reservedBody.error.message, /CHATGPT_CONVERSATION_HANDOFF_RESERVED/);
      assert.equal(calls.length, 4);
      const debug = await (await fetch(`${baseUrl}/debug`)).json();
      assert.equal(debug.lastRequest.mode, "handoff-reserved");
      assert.equal(debug.conversation.sessions[0].chatUrl, "https://chatgpt.com/c/hard-old");
      assert.equal(debug.conversation.sessions[0].rotations, 0);
      assert.equal(debug.conversation.sessions[0].status, "handoff_reserved");
      assert.deepEqual(debug.conversation.sessions[0].handoff, {
        status: "reserved-not-enabled",
        implemented: false,
        sourceConversationUrl: "https://chatgpt.com/c/hard-old",
        strategy: "compress-in-source-conversation-then-seed-new-conversation",
      });
      assert.ok(debug.conversation.sessions[0].checkpoint);
    },
  );
});

test("rejects a continuation completed in another ChatGPT conversation and preserves the durable URL", async () => {
  const calls = [];
  let currentUrl = "https://chatgpt.com/";
  const browser = {
    async ask(prompt, options) {
      calls.push({ prompt, ...options });
      if (calls.length === 1) {
        currentUrl = "https://chatgpt.com/c/original-chat";
        return "first answer";
      }
      currentUrl = "https://chatgpt.com/c/wrong-chat";
      return "plausible answer from the wrong conversation";
    },
    currentUrl() { return currentUrl; },
    async status() { return "ready"; },
  };

  await withCustomServer({ browser }, async (baseUrl) => {
    await postResponse(baseUrl, {
      model: "chatgpt-web",
      prompt_cache_key: "route-guard-thread",
      input: [{ role: "user", content: "first" }],
    });
    const continued = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chatgpt-web",
        prompt_cache_key: "route-guard-thread",
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "continue" },
        ],
      }),
    });
    assert.equal(continued.status, 502);
    const body = await continued.json();
    assert.match(body.error.message, /CHATGPT_CONVERSATION_ROUTE_MISMATCH/);
    const debug = await (await fetch(`${baseUrl}/debug`)).json();
    assert.equal(debug.conversation.sessions[0].chatUrl, "https://chatgpt.com/c/original-chat");
    assert.equal(debug.conversation.sessions[0].rotations, 0);
    assert.equal(debug.conversation.sessions[0].status, "transient_failed");
    assert.equal(debug.conversation.sessions[0].lastAttempt.chatUrl, "https://chatgpt.com/c/original-chat");
  });
});

test("keeps the same ChatGPT chat regardless of accumulated turn count", async () => {
  const calls = [];
  let chatNumber = 0;
  let currentUrl = "https://chatgpt.com/";
  const browser = {
    async ask(prompt, options) {
      if (options.newChat) {
        chatNumber += 1;
        currentUrl = `https://chatgpt.com/c/threshold-${chatNumber}`;
      }
      calls.push({ prompt, ...options });
      return calls.length === 1 ? "first answer" : "second answer";
    },
    currentUrl() {
      return currentUrl;
    },
    async status() {
      return "ready";
    },
  };

  await withCustomServer(
    { browser, conversation: { maxTurns: 1 } },
    async (baseUrl) => {
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "codex-thread-threshold",
        input: [{ role: "user", content: "first" }],
      });
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "codex-thread-threshold",
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second" },
        ],
      });

      assert.equal(calls[0].newChat, true);
      assert.equal(calls[1].newChat, false);
      assert.equal(calls[1].conversationUrl, "https://chatgpt.com/c/threshold-1");
      const debug = await (await fetch(`${baseUrl}/debug`)).json();
      assert.equal(debug.lastRequest.routeReason, "same-session");
      assert.equal(debug.conversation.sessions[0].rotations, 0);
      assert.equal(debug.conversation.sessions[0].chatUrl, "https://chatgpt.com/c/threshold-1");
    },
  );
});

test("keeps the same ChatGPT chat regardless of accumulated character count", async () => {
  const calls = [];
  let currentUrl = "https://chatgpt.com/";
  const browser = {
    async ask(prompt, options) {
      if (options.newChat) currentUrl = "https://chatgpt.com/c/no-char-rotation";
      calls.push({ prompt, ...options });
      return calls.length === 1 ? "first answer" : "second answer";
    },
    currentUrl() {
      return currentUrl;
    },
    async status() {
      return "ready";
    },
  };

  await withCustomServer(
    { browser, conversation: { maxTurns: 24, maxChars: 1 } },
    async (baseUrl) => {
      const firstQuestion = "first-" + "x".repeat(500);
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "codex-thread-no-char-rotation",
        input: [{ role: "user", content: firstQuestion }],
      });
      await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "codex-thread-no-char-rotation",
        input: [
          { role: "user", content: firstQuestion },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second" },
        ],
      });

      assert.equal(calls[0].newChat, true);
      assert.equal(calls[1].newChat, false);
      assert.equal(calls[1].conversationUrl, "https://chatgpt.com/c/no-char-rotation");
      assert.match(calls[1].prompt, /second/);
      assert.doesNotMatch(calls[1].prompt, /first-x{20}/);
      const debug = await (await fetch(`${baseUrl}/debug`)).json();
      assert.equal(debug.lastRequest.routeReason, "same-session");
      assert.equal(debug.conversation.sessions[0].rotations, 0);
    },
  );
});

test("returns a native custom apply_patch call", async () => {
  const browser = {
    async ask() {
      return [
        "type: custom_tool_call",
        "name: apply_patch",
        "input: |-",
        "  *** Begin Patch",
        "  *** Add File: probe.txt",
        "  +native patch",
        "  *** End Patch",
      ].join("\n");
    },
    async status() {
      return "ready";
    },
  };

  await withCustomServer({ browser }, async (baseUrl) => {
    const response = await postResponse(baseUrl, {
      model: "chatgpt-web",
      input: "create probe.txt",
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          description: "Apply a patch",
          format: { type: "text" },
        },
      ],
    });
    assert.equal(response.output[0].type, "custom_tool_call");
    assert.equal(response.output[0].name, "apply_patch");
    assert.match(response.output[0].input, /Add File: probe\.txt/);
  });
});

test("retries a generic web error and writes a persistent audit record", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "chatgpt-bridge-audit-"));
  const auditLogPath = path.join(tempDir, "requests.jsonl");
  let retries = 0;
  const browser = {
    async ask() {
      return "Something went wrong. Please try again.";
    },
    async retryLast() {
      retries += 1;
      return "type: final\ntext: recovered";
    },
    async status() {
      return "ready";
    },
  };

  try {
    await withCustomServer(
      { browser, reliability: { webErrorRetries: 1 }, auditLogPath },
      async (baseUrl) => {
        const response = await postResponse(baseUrl, {
          model: "chatgpt-web",
          input: "recover this request",
        });
        assert.equal(response.output[0].content[0].text, "recovered");
      },
    );
    assert.equal(retries, 1);
    const records = (await readFile(auditLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].status, "completed");
    assert.equal(records[0].webRetries, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("routes a repeated native patch through the checked shell fallback after rejection", async () => {
  const browser = {
    async ask() {
      return [
        "type: custom_tool_call",
        "name: apply_patch",
        "input: |-",
        "  *** Begin Patch",
        "  *** Update File: probe.txt",
        "  @@",
        "  -before",
        "  +after",
        "  *** End Patch",
      ].join("\n");
    },
    async status() {
      return "ready";
    },
  };
  const tools = [
    {
      type: "function",
      name: "shell_command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
    {
      type: "custom",
      name: "apply_patch",
      format: { type: "text" },
    },
  ];

  await withCustomServer(
    { browser, reliability: { patchMode: "auto" } },
    async (baseUrl) => {
      const first = await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "patch-fallback-thread",
        input: [{ role: "user", content: "patch probe.txt" }],
        tools,
      });
      assert.equal(first.output[0].type, "custom_tool_call");

      const second = await postResponse(baseUrl, {
        model: "chatgpt-web",
        prompt_cache_key: "patch-fallback-thread",
        input: [
          { role: "user", content: "patch probe.txt" },
          first.output[0],
          {
            type: "custom_tool_call_output",
            call_id: first.output[0].call_id,
            output: "patch rejected: writing outside of the project; rejected by user approval settings",
          },
        ],
        tools,
      });
      assert.equal(second.output[0].type, "function_call");
      assert.equal(second.output[0].name, "shell_command");
      const args = JSON.parse(second.output[0].arguments);
      assert.match(args.command, /apply-patch-fallback\.mjs/);
      assert.equal(args.timeout_ms, 120000);

      const debug = await (await fetch(`${baseUrl}/debug`)).json();
      assert.equal(debug.lastRequest.patchFallback, true);
      assert.equal(debug.conversation.sessions[0].nativePatchUnavailable, true);
    },
  );
});
