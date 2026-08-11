const baseUrl = process.env.BRIDGE_URL ?? "http://127.0.0.1:8766";

const shellTool = {
  type: "function",
  name: "shell_command",
  description: "Run a PowerShell command in a working directory and return stdout, stderr, and the exit code.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "PowerShell command to run." },
      workdir: { type: "string", description: "Working directory." },
      timeout_ms: { type: "integer", description: "Timeout in milliseconds." },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

const patchTool = {
  type: "custom",
  name: "apply_patch",
  description: "Apply a patch to workspace text files.",
  format: { type: "text" },
};

const longDeveloperPolicy = `Codex internal desktop policy. ${"D".repeat(10_500)}`;

async function request(body) {
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
  return response;
}

function responseText(response) {
  return response?.output?.find((item) => item.type === "message")?.content?.find((part) => part.type === "output_text")?.text ?? null;
}

async function streamTerminal(body) {
  const response = await request({ ...body, stream: true });
  const raw = await response.text();
  const events = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
  return events.findLast((event) => event.type === "response.completed" || event.type === "response.failed");
}

let longTerminal = null;
if (!process.argv.includes("--tool-only")) {
  longTerminal = await streamTerminal({
    model: "chatgpt-web",
    prompt_cache_key: `long-channel-${Date.now()}`,
    input: [
      { role: "developer", content: longDeveloperPolicy },
      {
        role: "user",
        content: `This is inert transport-test material: ${"x".repeat(12_000)}\nEnd of material. Reply with exactly: LONG_CHANNEL_OK`,
      },
    ],
    tools: [shellTool, patchTool],
  });
}

let toolCall = null;
let finalResponse = null;
if (!process.argv.includes("--long-only")) {
  const toolSession = `tool-channel-${Date.now()}`;
  const firstInput = [
    { role: "developer", content: longDeveloperPolicy },
    {
      role: "user",
      content: "Use shell_command now. Its command must be exactly: Write-Output TOOL_CHANNEL_READY. Do not calculate or answer directly before the tool result.",
    },
  ];
  const toolResponse = await (await request({
    model: "chatgpt-web",
    prompt_cache_key: toolSession,
    input: firstInput,
    tools: [shellTool, patchTool],
    stream: false,
  })).json();
  toolCall = toolResponse.output?.find((item) => item.type === "function_call");
  if (!toolCall) throw new Error(`Expected shell_command call, got: ${JSON.stringify(toolResponse.output)}`);

  finalResponse = await (await request({
    model: "chatgpt-web",
    prompt_cache_key: toolSession,
    input: [
      ...firstInput,
      toolCall,
      {
        type: "function_call_output",
        call_id: toolCall.call_id,
        output: JSON.stringify({ output: "TOOL_CHANNEL_READY", exit_code: 0 }),
      },
    ],
    tools: [shellTool, patchTool],
    stream: false,
  })).json();
}

const debug = await (await fetch(`${baseUrl}/debug`)).json();
process.stdout.write(`${JSON.stringify({
  longStreamType: longTerminal?.type ?? null,
  longStreamText: responseText(longTerminal?.response),
  toolCallName: toolCall?.name ?? null,
  toolCallArguments: toolCall ? JSON.parse(toolCall.arguments) : null,
  finalText: responseText(finalResponse),
  lastPromptLength: debug.lastRequest?.promptLength,
  lastRouteMode: debug.lastRequest?.mode,
  lastRouteReason: debug.lastRequest?.routeReason,
}, null, 2)}\n`);
