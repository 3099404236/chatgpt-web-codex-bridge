import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBridgeServer } from "../src/server.mjs";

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
  { browser, conversation, reliability, auditLogPath },
  run,
) {
  const server = createBridgeServer({
    browser,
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

test("rotates to a new ChatGPT chat after the configured turn threshold", async () => {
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
    { browser, conversation: { maxTurns: 1, maxChars: 100_000 } },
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
      assert.equal(calls[1].newChat, true);
      const debug = await (await fetch(`${baseUrl}/debug`)).json();
      assert.equal(debug.lastRequest.routeReason, "max-turns");
      assert.equal(debug.conversation.sessions[0].rotations, 1);
      assert.equal(debug.conversation.sessions[0].chatUrl, "https://chatgpt.com/c/threshold-2");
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
      parameters: { type: "object" },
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
      assert.match(args.cmd, /apply-patch-fallback\.mjs/);
      assert.equal(args.timeout_ms, 120000);

      const debug = await (await fetch(`${baseUrl}/debug`)).json();
      assert.equal(debug.lastRequest.patchFallback, true);
      assert.equal(debug.conversation.sessions[0].nativePatchUnavailable, true);
    },
  );
});
