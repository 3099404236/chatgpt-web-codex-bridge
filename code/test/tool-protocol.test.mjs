import assert from "node:assert/strict";
import test from "node:test";
import {
  buildToolPromptBlock,
  isRetryableWebOutput,
  parseWebModelOutput,
  selectableCustomTools,
  selectableFunctionTools,
} from "../src/tool-protocol.mjs";

const tools = [
  {
    type: "function",
    name: "shell",
    description: "Run a shell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  { type: "function", name: "dangerous", parameters: { type: "object" } },
  { type: "web_search" },
  {
    type: "custom",
    name: "apply_patch",
    description: "Apply a patch",
    format: { type: "text" },
  },
];

test("selects only allowlisted function tools", () => {
  assert.deepEqual(
    selectableFunctionTools(tools, "shell").map((tool) => tool.name),
    ["shell"],
  );
});

test("selects and documents the native apply_patch custom tool", () => {
  assert.deepEqual(
    selectableCustomTools(tools, "apply_patch").map((tool) => tool.name),
    ["apply_patch"],
  );
  const prompt = buildToolPromptBlock(tools, "apply_patch");
  assert.match(prompt, /type: custom_tool_call/);
  assert.match(prompt, /\*\*\* Begin Patch/);
});

test("builds strict YAML tool instructions", () => {
  const prompt = buildToolPromptBlock(tools, "shell");
  assert.match(prompt, /EXACTLY one fenced YAML code block/);
  assert.match(prompt, /"name":"shell"/);
  assert.doesNotMatch(prompt, /dangerous/);
});

test("keeps every allowed tool and required parameter while removing schema noise", () => {
  const prompt = buildToolPromptBlock([
    {
      type: "function",
      name: "first_tool",
      description: "d".repeat(1000),
      parameters: {
        title: "noisy title",
        type: "object",
        properties: {
          path: { title: "Path", type: "string", description: "p".repeat(500) },
        },
        required: ["path"],
      },
    },
    { type: "function", name: "second_tool", parameters: { type: "object", properties: {} } },
  ], "*");
  assert.match(prompt, /first_tool/);
  assert.match(prompt, /second_tool/);
  assert.match(prompt, /"required":\["path"\]/);
  assert.doesNotMatch(prompt, /noisy title/);
  assert.ok(prompt.length < 3000, `expected compact tool protocol, got ${prompt.length}`);
});

test("parses a fenced function call and validates its name", () => {
  const result = parseWebModelOutput(
    '```json\n{"type":"function_call","name":"shell","arguments":{"command":"pwd"}}\n```',
    tools,
    "shell",
  );
  assert.deepEqual(result, {
    kind: "tool_call",
    name: "shell",
    arguments: '{"command":"pwd"}',
  });

  const rejected = parseWebModelOutput(
    '{"type":"function_call","name":"dangerous","arguments":{}}',
    tools,
    "shell",
  );
  assert.equal(rejected.kind, "final");
  assert.match(rejected.text, /rejected/);
});

test("parses a final JSON answer", () => {
  assert.deepEqual(
    parseWebModelOutput('{"type":"final","text":"done"}', tools, "shell"),
    { kind: "final", text: "done" },
  );
});

test("repairs unescaped Windows path backslashes in a tool call", () => {
  const result = parseWebModelOutput(
    String.raw`{"type":"function_call","name":"shell","arguments":{"command":"pwd","workdir":"D:\项目"}}`,
    tools,
    "shell",
  );
  assert.equal(result.kind, "tool_call");
  assert.deepEqual(JSON.parse(result.arguments), {
    command: "pwd",
    workdir: "D:\\项目",
  });
});

test("repairs unescaped quotes inside a PowerShell command", () => {
  const malformed = String.raw`{"type":"function_call","name":"shell","arguments":{"command":["powershell.exe","-Command","Set-Content -LiteralPath '.\add.py' -Encoding UTF8 -Value "result = 3 + 5__BACKTICK__nprint(f'3 + 5 = {result}')"; python .\add.py"],"workdir":"D:\大四上学期\网页版接入api","timeout_ms":120000}}`.replace(
    "__BACKTICK__",
    "`",
  );
  const result = parseWebModelOutput(malformed, tools, "shell");
  assert.equal(result.kind, "tool_call");
  assert.deepEqual(JSON.parse(result.arguments), {
    command: [
      "powershell.exe",
      "-Command",
      "Set-Content -LiteralPath '.\\add.py' -Encoding UTF8 -Value \"result = 3 + 5`nprint(f'3 + 5 = {result}')\"; python .\\add.py",
    ],
    workdir: "D:\\大四上学期\\网页版接入api",
    timeout_ms: 120000,
  });
});

test("parses a YAML tool call with block command text", () => {
  const result = parseWebModelOutput(
    [
      "type: function_call",
      "name: shell",
      "arguments:",
      "  command:",
      "    - powershell.exe",
      "    - -Command",
      "    - |-",
      "      Set-Content -LiteralPath '.\\add.py' -Value \"print('3 + 5 = 8')\"",
      "      python .\\add.py",
      "  workdir: D:\\大四上学期\\网页版接入api",
      "  timeout_ms: 120000",
    ].join("\n"),
    tools,
    "shell",
  );
  assert.equal(result.kind, "tool_call");
  assert.deepEqual(JSON.parse(result.arguments), {
    command: [
      "powershell.exe",
      "-Command",
      "Set-Content -LiteralPath '.\\add.py' -Value \"print('3 + 5 = 8')\"\npython .\\add.py",
    ],
    workdir: "D:\\大四上学期\\网页版接入api",
    timeout_ms: 120000,
  });
});

test("parses a YAML final answer", () => {
  assert.deepEqual(
    parseWebModelOutput("type: final\ntext: |-\n  completed", tools, "shell"),
    { kind: "final", text: "completed" },
  );
});

test("parses a native custom apply_patch call", () => {
  const result = parseWebModelOutput(
    [
      "```yaml",
      "type: custom_tool_call",
      "name: apply_patch",
      "input: |-",
      "  *** Begin Patch",
      "  *** Update File: sample.txt",
      "  @@",
      "  -old",
      "  +new",
      "  *** End Patch",
      "```",
    ].join("\n"),
    tools,
    "apply_patch",
  );
  assert.equal(result.kind, "custom_tool_call");
  assert.equal(result.name, "apply_patch");
  assert.match(result.input, /\+new/);
});

test("parses a large YAML patch before JSON objects inside the patch body", () => {
  const result = parseWebModelOutput(
    [
      "YAML",
      "type: custom_tool_call",
      "name: apply_patch",
      "input: |-",
      "  *** Begin Patch",
      "  *** Add File: sample.py",
      "  +settings = {\"enabled\": True}",
      "  +print(settings)",
      "  *** End Patch",
    ].join("\n"),
    tools,
    "apply_patch",
  );
  assert.equal(result.kind, "custom_tool_call");
  assert.equal(result.name, "apply_patch");
  assert.match(result.input, /settings = \{"enabled": True\}/);
});

test("recognizes generic ChatGPT web error cards", () => {
  assert.equal(isRetryableWebOutput("Something went wrong. Please try again."), true);
  assert.equal(isRetryableWebOutput("出了点问题，请重试。"), true);
  assert.equal(isRetryableWebOutput("Gateway time-out. Error reference number: 504"), true);
  assert.equal(isRetryableWebOutput("upstream connect error or disconnect/reset before headers. latest reset reason: connection timeout"), true);
  assert.equal(isRetryableWebOutput("The requested code change is complete."), false);
});
