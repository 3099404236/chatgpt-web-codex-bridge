import assert from "node:assert/strict";
import test from "node:test";
import {
  annotateToolOutput,
  buildWebPrompt,
  createCustomToolCallResponse,
  createResponse,
  flattenInput,
  streamFinishEvents,
  streamFailureEvent,
  streamCustomToolCallFinishEvents,
  streamStartEvents,
  streamToolCallFinishEvents,
} from "../src/responses.mjs";

test("flattens Responses message input", () => {
  const text = flattenInput([
    { role: "user", content: [{ type: "input_text", text: "hello" }] },
    { type: "function_call_output", call_id: "call_1", output: "done" },
  ]);
  assert.match(text, /\[USER\]\nhello/);
  assert.match(text, /\[TOOL RESULT call_1\]\ndone/);
});

test("marks masked tool failures even when the reported exit code is zero", () => {
  const output = JSON.stringify({
    output: "Traceback (most recent call last):\nRuntimeError: boom",
    metadata: { exit_code: 0 },
  });
  assert.match(annotateToolOutput(output), /BRIDGE TOOL STATUS: FAILURE DETECTED/);
});

test("builds a web prompt with instructions and input", () => {
  const prompt = buildWebPrompt(
    { instructions: "be concise", input: "hi" },
    { includeInstructions: true },
  );
  assert.match(prompt, /be concise/);
  assert.match(prompt, /\[CONVERSATION INPUT\]\nhi/);
});

test("builds a compact continuation prompt for the same web chat", () => {
  const prompt = buildWebPrompt(
    {
      instructions: "large repeated instructions",
      input: "old input",
      tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
    },
    { continuation: true, input: [{ type: "function_call_output", output: "exit 0" }] },
  );
  assert.match(prompt, /same ChatGPT conversation/);
  assert.match(prompt, /\[NEW CONVERSATION ITEMS\]/);
  assert.match(prompt, /exit 0/);
  assert.doesNotMatch(prompt, /large repeated instructions|old input|AVAILABLE TOOLS/);
});

test("compacts a long Codex developer policy without removing user input or tools", () => {
  const longPolicy = `internal desktop policy ${"x".repeat(12_000)}`;
  const prompt = buildWebPrompt({
    input: [
      { role: "developer", content: longPolicy },
      { role: "user", content: "inspect app.py and run its tests" },
    ],
    tools: [
      {
        type: "function",
        name: "shell_command",
        description: "Run a command",
        parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    ],
  });
  assert.match(prompt, /CLIENT AGENT POLICY/);
  assert.match(prompt, /shell_command/);
  assert.match(prompt, /inspect app\.py and run its tests/);
  assert.ok(prompt.length < 5_000, `expected compact prompt, got ${prompt.length}`);
});

test("creates a completed Responses object", () => {
  const annotations = [{
    type: "url_citation",
    url: "https://example.com/source",
    title: "Example source",
    start_index: 0,
    end_index: 0,
  }];
  const response = createResponse(
    { model: "chatgpt-web" },
    "answer",
    undefined,
    "completed",
    annotations,
  );
  assert.equal(response.object, "response");
  assert.equal(response.status, "completed");
  assert.equal(response.output[0].content[0].text, "answer");
  assert.deepEqual(response.output[0].content[0].annotations, annotations);
});

test("creates a coherent minimal SSE event sequence", () => {
  const body = { model: "chatgpt-web", stream: true };
  const started = streamStartEvents(body);
  const finished = streamFinishEvents(body, "answer", started.ids, started.nextSequence);
  const types = [...started.events, ...finished].map((event) => event.type);
  assert.deepEqual(types, [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
    "response.completed",
  ]);
});

test("creates a terminal response.failed event", () => {
  const body = { model: "chatgpt-web", stream: true };
  const started = streamStartEvents(body);
  const failed = streamFailureEvent(body, new Error("browser target closed"), started.ids, started.nextSequence);
  assert.equal(failed.type, "response.failed");
  assert.equal(failed.response.status, "failed");
  assert.equal(failed.response.error.code, "web_bridge_error");
  assert.match(failed.response.error.message, /target closed/);
});

test("creates a streaming function call event sequence", () => {
  const body = {
    model: "chatgpt-web",
    stream: true,
    tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
  };
  const started = streamStartEvents(body);
  const finished = streamToolCallFinishEvents(
    body,
    { kind: "tool_call", name: "shell", arguments: '{"command":"pwd"}' },
    started.ids,
    started.nextSequence,
  );
  assert.deepEqual(
    [...started.events, ...finished].map((event) => event.type),
    [
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ],
  );
});

test("creates native custom tool responses and streaming events", () => {
  const body = {
    model: "chatgpt-web",
    stream: true,
    tools: [{ type: "custom", name: "apply_patch", format: { type: "text" } }],
  };
  const result = {
    kind: "custom_tool_call",
    name: "apply_patch",
    input: "*** Begin Patch\n*** End Patch",
  };
  const response = createCustomToolCallResponse(body, result);
  assert.equal(response.output[0].type, "custom_tool_call");
  assert.equal(response.output[0].input, result.input);

  const started = streamStartEvents(body);
  const finished = streamCustomToolCallFinishEvents(
    body,
    result,
    started.ids,
    started.nextSequence,
  );
  assert.deepEqual(
    finished.map((event) => event.type),
    [
      "response.output_item.added",
      "response.custom_tool_call_input.delta",
      "response.custom_tool_call_input.done",
      "response.output_item.done",
      "response.completed",
    ],
  );
});
