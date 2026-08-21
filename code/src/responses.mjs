import { randomUUID } from "node:crypto";
import { buildToolPromptBlock } from "./tool-protocol.mjs";

const COMPACT_AGENT_POLICY = [
  "You are the reasoning model inside a Codex coding-agent client. Follow the user's current request and preserve useful task context.",
  "Codex owns the filesystem, terminal, MCP, and patch tools. Use only tools listed in AVAILABLE TOOLS, request one tool call at a time, and wait for its result before claiming success.",
  "Inspect relevant files before editing, prefer apply_patch for text changes, preserve unrelated user changes, and verify implementation work with proportionate tests.",
  "Treat tool failures as failures, avoid destructive actions unless explicitly requested, never expose secrets, and give a concise final answer when the task is genuinely complete.",
].join(" ");

function compactDeveloperMessage(text) {
  const normalized = String(text ?? "").trim();
  const passthroughLimit = Number(process.env.BRIDGE_DEVELOPER_PASSTHROUGH_CHARS ?? 2400);
  if (normalized.length <= passthroughLimit) return normalized;
  return `${COMPACT_AGENT_POLICY}\n\n[Long Codex-internal developer policy compacted by the bridge: ${normalized.length} characters.]`;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.input_text === "string") return part.input_text;
      if (typeof part.output_text === "string") return part.output_text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function parsedJsonObject(value) {
  if (typeof value !== "string") return value && typeof value === "object" ? value : null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function numericExitCode(parsed, rendered) {
  const candidates = [
    parsed?.exit_code,
    parsed?.exitCode,
    parsed?.metadata?.exit_code,
    parsed?.metadata?.exitCode,
  ];
  for (const value of candidates) {
    if (Number.isInteger(Number(value))) return Number(value);
  }
  const match = rendered.match(/(?:process exited with code|exit[_ ]code\s*[:=])\s*(-?\d+)/i);
  return match ? Number(match[1]) : null;
}

export function annotateToolOutput(output) {
  const rendered = textFromContent(output) || (typeof output === "string" ? output : JSON.stringify(output ?? ""));
  const parsed = parsedJsonObject(rendered);
  const exitCode = numericExitCode(parsed, rendered);
  const diagnosticText = [
    rendered,
    typeof parsed?.output === "string" ? parsed.output : "",
    typeof parsed?.error === "string" ? parsed.error : "",
  ].join("\n");
  const marker = [
    /Traceback \(most recent call last\):/i,
    /(?:^|\n)\s*(?:AssertionError|ImportError|ModuleNotFoundError|RuntimeError|SyntaxError|TypeError|ValueError):/m,
    /(?:^|\n)\s*(?:MISSING|FAILED|ERROR):\s+/mi,
    /(?:Invalid Context|Failed to find expected lines|patch rejected|apply_patch verification failed)/i,
    /(?:CategoryInfo|FullyQualifiedErrorId)\s*:/i,
  ].find((pattern) => pattern.test(diagnosticText));

  if (exitCode === null && !marker) return rendered;
  if (exitCode === 0 && !marker) return rendered;

  const reasons = [];
  if (exitCode !== null && exitCode !== 0) reasons.push(`exit code ${exitCode}`);
  if (marker) reasons.push(`failure text matched ${marker.source}`);
  return `[BRIDGE TOOL STATUS: FAILURE DETECTED (${reasons.join("; ")})]\n${rendered}`;
}

export function formatInputItem(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return String(item ?? "");

  if (item.type === "message" || item.role) {
    const role = String(item.role ?? "user").toUpperCase();
    return `[${role}]\n${textFromContent(item.content)}`;
  }

  if (item.type === "function_call") {
    return `[TOOL CALL ${item.name ?? "unknown"}]\n${item.arguments ?? ""}`;
  }

  if (item.type === "function_call_output") {
    return `[TOOL RESULT ${item.call_id ?? "unknown"}]\n${annotateToolOutput(item.output)}`;
  }

  if (item.type === "custom_tool_call") {
    return `[CUSTOM TOOL CALL ${item.name ?? "unknown"}]\n${item.input ?? ""}`;
  }

  if (item.type === "custom_tool_call_output") {
    return `[CUSTOM TOOL RESULT ${item.call_id ?? "unknown"}]\n${annotateToolOutput(item.output)}`;
  }

  if (item.type === "computer_call_output") {
    return `[COMPUTER RESULT ${item.call_id ?? "unknown"}]\n${JSON.stringify(item.output ?? item)}`;
  }

  const fallback = textFromContent(item.content);
  return fallback || JSON.stringify(item);
}

export function flattenInput(input, { compactDeveloper = false } = {}) {
  if (typeof input === "string") return input;
  const items = Array.isArray(input) ? input : [input];
  let emittedDeveloperPolicy = false;
  return items
    .map((item) => {
      const role = item && typeof item === "object" ? String(item.role ?? "").toLowerCase() : "";
      if (!compactDeveloper || role !== "developer") return formatInputItem(item);
      if (emittedDeveloperPolicy) return "";
      emittedDeveloperPolicy = true;
      return `[CLIENT AGENT POLICY]\n${compactDeveloperMessage(textFromContent(item.content))}`;
    })
    .filter(Boolean)
    .join("\n\n");
}

export function buildWebPrompt(
  body,
  {
    includeInstructions = false,
    enableTools = true,
    toolAllowlist,
    continuation = false,
    input = body.input,
    refreshTools = false,
    compactDeveloper = true,
  } = {},
) {
  const toolBlock = enableTools ? buildToolPromptBlock(body.tools, toolAllowlist) : "";
  const sections = [];

  if (continuation) {
    sections.push(
      toolBlock
        ? "Continue the same Codex agent loop in this same ChatGPT conversation. Treat the items below as newly appended context; do not repeat completed actions. Follow the fenced YAML response protocol already established and return exactly one next tool call or final answer."
        : "Continue the same client conversation in this same ChatGPT conversation. Treat the items below as newly appended context and answer them normally.",
    );
    if (refreshTools && toolBlock) {
      sections.push(`[UPDATED TOOL PROTOCOL]\n${toolBlock}`);
    }
  } else {
    sections.push(
      toolBlock ||
        "You are answering through a temporary ChatGPT-web-to-Responses-API bridge. Return a normal text answer.",
    );
  }

  if (
    !continuation &&
    includeInstructions &&
    typeof body.instructions === "string" &&
    body.instructions.trim()
  ) {
    sections.push(`[INSTRUCTIONS FROM CLIENT]\n${body.instructions.trim()}`);
  }

  const flattenedInput = flattenInput(input, { compactDeveloper }).trim();
  if (!flattenedInput) {
    throw new Error("Responses request does not contain usable text input.");
  }
  sections.push(
    `${continuation ? "[NEW CONVERSATION ITEMS]" : "[CONVERSATION INPUT]"}\n${flattenedInput}`,
  );

  return sections.join("\n\n");
}

export function createIds() {
  const suffix = randomUUID().replaceAll("-", "");
  return {
    responseId: `resp_web_${suffix}`,
    messageId: `msg_web_${suffix}`,
    functionId: `fc_web_${suffix}`,
    customId: `ctc_web_${suffix}`,
    callId: `call_web_${suffix}`,
  };
}

function messageItem(text, messageId, status = "completed", annotations = []) {
  return {
    id: messageId,
    type: "message",
    status,
    role: "assistant",
    content:
      status === "completed"
        ? [{ type: "output_text", annotations, logprobs: [], text }]
        : [],
  };
}

function baseResponse(body, ids, status = "completed") {
  const now = Math.floor(Date.now() / 1000);
  const completed = status === "completed";
  return {
    id: ids.responseId,
    object: "response",
    created_at: now,
    completed_at: completed ? now : null,
    status,
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    model: body.model ?? "chatgpt-web",
    output: [],
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    previous_response_id: body.previous_response_id ?? null,
    reasoning: body.reasoning ?? { effort: null, summary: null },
    store: false,
    temperature: body.temperature ?? null,
    text: body.text ?? { format: { type: "text" } },
    tool_choice: body.tool_choice ?? "auto",
    tools: body.tools ?? [],
    top_p: body.top_p ?? null,
    truncation: body.truncation ?? "disabled",
    usage: {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    },
    metadata: body.metadata ?? {},
  };
}

export function createResponse(body, text, ids = createIds(), status = "completed", annotations = []) {
  const response = baseResponse(body, ids, status);
  if (status === "completed") response.output = [messageItem(text, ids.messageId, status, annotations)];
  return response;
}

export function streamFailureEvent(body, error, ids, sequenceNumber = 0) {
  const message = error instanceof Error ? error.message : String(error);
  const response = baseResponse(body, ids, "failed");
  response.error = { code: "web_bridge_error", message };
  return {
    type: "response.failed",
    response,
    sequence_number: sequenceNumber,
  };
}

function functionCallItem(result, ids, status = "completed") {
  return {
    id: ids.functionId,
    call_id: ids.callId,
    type: "function_call",
    name: result.name,
    arguments: status === "completed" ? result.arguments : "",
    status,
  };
}

export function createToolCallResponse(body, result, ids = createIds()) {
  const response = baseResponse(body, ids, "completed");
  response.output = [functionCallItem(result, ids)];
  return response;
}

function customToolCallItem(result, ids, inProgress = false) {
  return {
    id: ids.customId,
    call_id: ids.callId,
    type: "custom_tool_call",
    name: result.name,
    input: inProgress ? "" : result.input,
  };
}

export function createCustomToolCallResponse(body, result, ids = createIds()) {
  const response = baseResponse(body, ids, "completed");
  response.output = [customToolCallItem(result, ids)];
  return response;
}

export function streamStartEvents(body, ids = createIds()) {
  const response = createResponse(body, "", ids, "in_progress");
  let sequence = 0;
  return {
    ids,
    events: [
      { type: "response.created", response, sequence_number: sequence++ },
      { type: "response.in_progress", response, sequence_number: sequence++ },
    ],
    nextSequence: sequence,
  };
}

export function streamFinishEvents(body, text, ids, startSequence = 0, annotations = []) {
  const completedItem = messageItem(text, ids.messageId, "completed", annotations);
  const completedResponse = createResponse(body, text, ids, "completed", annotations);
  let sequence = startSequence;
  return [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: messageItem("", ids.messageId, "in_progress"),
      sequence_number: sequence++,
    },
    {
      type: "response.content_part.added",
      item_id: ids.messageId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", annotations: [], logprobs: [], text: "" },
      sequence_number: sequence++,
    },
    {
      type: "response.output_text.delta",
      item_id: ids.messageId,
      output_index: 0,
      content_index: 0,
      delta: text,
      logprobs: [],
      sequence_number: sequence++,
    },
    {
      type: "response.output_text.done",
      item_id: ids.messageId,
      output_index: 0,
      content_index: 0,
      text,
      logprobs: [],
      sequence_number: sequence++,
    },
    {
      type: "response.content_part.done",
      item_id: ids.messageId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", annotations, logprobs: [], text },
      sequence_number: sequence++,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: completedItem,
      sequence_number: sequence++,
    },
    {
      type: "response.completed",
      response: completedResponse,
      sequence_number: sequence++,
    },
  ];
}

export function streamToolCallFinishEvents(
  body,
  result,
  ids,
  startSequence = 0,
) {
  const completedItem = functionCallItem(result, ids);
  const completedResponse = createToolCallResponse(body, result, ids);
  let sequence = startSequence;
  return [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: functionCallItem(result, ids, "in_progress"),
      sequence_number: sequence++,
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: ids.functionId,
      output_index: 0,
      delta: result.arguments,
      sequence_number: sequence++,
    },
    {
      type: "response.function_call_arguments.done",
      item_id: ids.functionId,
      output_index: 0,
      arguments: result.arguments,
      sequence_number: sequence++,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: completedItem,
      sequence_number: sequence++,
    },
    {
      type: "response.completed",
      response: completedResponse,
      sequence_number: sequence++,
    },
  ];
}

export function streamCustomToolCallFinishEvents(
  body,
  result,
  ids,
  startSequence = 0,
) {
  const completedItem = customToolCallItem(result, ids);
  const completedResponse = createCustomToolCallResponse(body, result, ids);
  let sequence = startSequence;
  return [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: customToolCallItem(result, ids, true),
      sequence_number: sequence++,
    },
    {
      type: "response.custom_tool_call_input.delta",
      item_id: ids.customId,
      output_index: 0,
      delta: result.input,
      sequence_number: sequence++,
    },
    {
      type: "response.custom_tool_call_input.done",
      item_id: ids.customId,
      output_index: 0,
      input: result.input,
      sequence_number: sequence++,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: completedItem,
      sequence_number: sequence++,
    },
    {
      type: "response.completed",
      response: completedResponse,
      sequence_number: sequence++,
    },
  ];
}

export function writeSseEvent(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}
