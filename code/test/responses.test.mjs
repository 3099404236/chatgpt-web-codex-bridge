import assert from "node:assert/strict";
import test from "node:test";
import {
  annotateToolOutput,
  buildWebPrompt,
  createCustomToolCallResponse,
  createResponse,
  flattenInput,
  streamFinishEvents,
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

test("creates a completed Responses object", () => {
  const response = createResponse({ model: "chatgpt-web" }, "answer");
  assert.equal(response.object, "response");
  assert.equal(response.status, "completed");
  assert.equal(response.output[0].content[0].text, "answer");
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
