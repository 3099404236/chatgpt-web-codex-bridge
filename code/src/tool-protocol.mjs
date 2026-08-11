import { parse as parseYaml } from "yaml";

function requestedAllowlist(value) {
  const raw =
    value ??
    process.env.BRIDGE_TOOL_ALLOWLIST ??
    "shell,shell_command,apply_patch,update_plan";
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return new Set(names);
}

export function selectableFunctionTools(tools, allowlistValue) {
  const allowlist = requestedAllowlist(allowlistValue);
  return (Array.isArray(tools) ? tools : []).filter(
    (tool) =>
      tool &&
      tool.type === "function" &&
      typeof tool.name === "string" &&
      (allowlist.has("*") || allowlist.has(tool.name)),
  );
}

export function selectableCustomTools(tools, allowlistValue) {
  const allowlist = requestedAllowlist(allowlistValue);
  return (Array.isArray(tools) ? tools : []).filter(
    (tool) =>
      tool &&
      tool.type === "custom" &&
      typeof tool.name === "string" &&
      (allowlist.has("*") || allowlist.has(tool.name)),
  );
}

function selectableTools(tools, allowlistValue) {
  return [
    ...selectableFunctionTools(tools, allowlistValue),
    ...selectableCustomTools(tools, allowlistValue),
  ];
}

function shortened(value, limit) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function compactSchema(value, key = "") {
  if (Array.isArray(value)) return value.map((item) => compactSchema(item));
  if (!value || typeof value !== "object") {
    return key === "description" && typeof value === "string" ? shortened(value, 240) : value;
  }
  const dropped = new Set(["title", "examples", "example", "default", "deprecated", "readOnly", "writeOnly"]);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([childKey]) => !dropped.has(childKey))
      .map(([childKey, childValue]) => [childKey, compactSchema(childValue, childKey)]),
  );
}

export function buildToolPromptBlock(tools, allowlistValue) {
  const selected = selectableTools(tools, allowlistValue);
  if (selected.length === 0) return "";

  const compactTools = selected.map((tool) =>
    tool.type === "custom"
      ? {
          type: "custom",
          name: tool.name,
          description: shortened(tool.description, 480),
          format: compactSchema(tool.format ?? { type: "text" }),
        }
      : {
          type: "function",
          name: tool.name,
          description: shortened(tool.description, 480),
          parameters: compactSchema(tool.parameters ?? { type: "object", properties: {} }),
        },
  );

  const hasApplyPatch = selected.some(
    (tool) => tool.type === "custom" && tool.name === "apply_patch",
  );
  const hasLegacyShell = selected.some(
    (tool) => tool.type === "function" && tool.name === "shell",
  );
  const shellCommandTool = selected.find(
    (tool) => tool.type === "function" && tool.name === "shell_command",
  );
  const shellCommandField = shellCommandTool?.parameters?.properties?.command
    ? "command"
    : shellCommandTool?.parameters?.properties?.cmd
      ? "cmd"
      : "command";

  return [
    "You are the reasoning model inside a Codex coding-agent client.",
    "The Codex client, not this web page, owns the filesystem and terminal tools.",
    "Reply with EXACTLY one fenced YAML code block and no prose before or after it. The ```yaml fence is mandatory so indentation survives the web UI.",
    "To finish:\n```yaml\ntype: final\ntext: |-\n  your answer\n```",
    "To ask Codex to run one tool:\n```yaml\ntype: function_call\nname: tool_name\narguments:\n  argument_name: value\n```",
    ...(hasApplyPatch
      ? [
          "For the native apply_patch custom tool, use this exact shape:\n```yaml\ntype: custom_tool_call\nname: apply_patch\ninput: |-\n  *** Begin Patch\n  *** Update File: path/to/file\n  @@\n  -old line\n  +new line\n  *** End Patch\n```",
          "Prefer apply_patch for creating, editing, moving, or deleting text files. Send the complete patch DSL as input; do not wrap it in JSON or a shell command.",
          "If the native apply_patch result reports a client permission or Windows sandbox rejection, correct any path mistake and retry the same apply_patch call once. The bridge may route that retry through its workspace-checked shell fallback.",
        ]
      : []),
    "For any argument containing quotes, backslashes, or newlines, use a YAML block scalar (|-).",
    ...(hasLegacyShell
      ? [
          "For the legacy shell tool, put a PowerShell command in the third command array item as a YAML block scalar; Windows paths may use normal single backslashes.",
        ]
      : []),
    ...(shellCommandTool
      ? [
          `For shell_command, pass the command as the schema's ${shellCommandField} string. Use a YAML block scalar for multiline PowerShell and always inspect its exit code and output.`,
        ]
      : []),
    "Before sending, silently verify that the complete YAML document parses to one mapping.",
    "Use a tool whenever you need to inspect, create, edit, or test files. Never claim a tool action succeeded until a later TOOL RESULT is present in the conversation input.",
    "Treat a nonzero exit code, traceback, syntax error, invalid patch, or a BRIDGE TOOL STATUS failure marker as failure. Fix the cause before continuing; do not report success from mixed output.",
    "Only use a tool name and argument shape from AVAILABLE TOOLS.",
    `[AVAILABLE TOOLS]\n${JSON.stringify(compactTools)}`,
  ].join("\n\n");
}

function extractFirstJsonObject(text) {
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }

      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(start, index + 1);
      }
    }
  }
  return null;
}

function quoteCanEndJsonString(text, quoteIndex) {
  let index = quoteIndex + 1;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return true;
  return ",:}]".includes(text[index]);
}

function repairInvalidJsonStrings(text) {
  let repaired = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (!inString) {
      repaired += char;
      if (char === '"') inString = true;
      continue;
    }

    if (escaped) {
      repaired += char;
      escaped = false;
      continue;
    }

    if (char === '"') {
      if (quoteCanEndJsonString(text, index)) {
        repaired += char;
        inString = false;
      } else {
        repaired += '\\"';
      }
      continue;
    }

    if (char === "\\") {
      const next = text[index + 1];
      if (next && '"\\/bfnrtu'.includes(next)) {
        repaired += char;
        escaped = true;
      } else {
        repaired += "\\\\";
      }
      continue;
    }

    repaired += char;
  }

  return repaired;
}

function parseJsonWithStringRepair(candidate) {
  try {
    return JSON.parse(candidate);
  } catch {
    return JSON.parse(repairInvalidJsonStrings(candidate));
  }
}

function unwrapStructuredFence(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = trimmed.match(/^```(?:yaml|yml|json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenced) return fenced[1].trim();

  const marker = trimmed.search(/(?:^|\n)\s*(?:type|kind)\s*:/i);
  if (marker < 0) return trimmed;
  return trimmed.slice(marker).replace(/^\s+/, "").trim();
}

function parseYamlMapping(text) {
  try {
    const parsed = parseYaml(unwrapStructuredFence(text), {
      maxAliasCount: 0,
      prettyErrors: false,
    });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
  }
  return null;
}

export function parseWebModelOutput(text, tools, allowlistValue) {
  const selectedFunctions = selectableFunctionTools(tools, allowlistValue);
  const selectedCustom = selectableCustomTools(tools, allowlistValue);
  const allowedFunctionNames = new Set(selectedFunctions.map((tool) => tool.name));
  const allowedCustomNames = new Set(selectedCustom.map((tool) => tool.name));
  const rawText = String(text ?? "");
  let parsed = null;
  const yamlEnvelope = rawText.search(/(?:^|\n)\s*(?:type|kind)\s*:/i);
  const firstJsonObject = rawText.indexOf("{");
  if (yamlEnvelope >= 0 && (firstJsonObject < 0 || yamlEnvelope < firstJsonObject)) {
    parsed = parseYamlMapping(rawText);
  }

  const candidate = parsed ? null : extractFirstJsonObject(rawText);
  if (!parsed && candidate) {
    try {
      parsed = parseJsonWithStringRepair(candidate);
    } catch {
    }
  }
  parsed ??= parseYamlMapping(rawText);

  if (!parsed) {
    const looksLikeToolCall =
      /"(?:type|kind)"\s*:\s*"(?:function_call|tool_call|custom_tool_call)"/.test(rawText) ||
      /(?:^|\n)\s*(?:type|kind)\s*:\s*(?:function_call|tool_call|custom_tool_call)\b/i.test(rawText);
    return {
      kind: "final",
      text: looksLikeToolCall
        ? "Web bridge rejected a malformed tool call instead of executing it. Please retry the task."
        : rawText.trim(),
    };
  }

  const type = parsed?.type ?? parsed?.kind;
  if (type === "function_call" || type === "tool_call") {
    if (typeof parsed.name !== "string" || !allowedFunctionNames.has(parsed.name)) {
      return {
        kind: "final",
        text: `Web bridge rejected an unavailable tool call: ${String(parsed.name ?? "unknown")}`,
      };
    }

    let argumentsText;
    if (typeof parsed.arguments === "string") {
      try {
        argumentsText = JSON.stringify(JSON.parse(parsed.arguments));
      } catch {
        return {
          kind: "final",
          text: `Web bridge rejected invalid JSON arguments for tool: ${parsed.name}`,
        };
      }
    } else if (parsed.arguments && typeof parsed.arguments === "object") {
      argumentsText = JSON.stringify(parsed.arguments);
    } else {
      argumentsText = "{}";
    }

    return { kind: "tool_call", name: parsed.name, arguments: argumentsText };
  }

  if (type === "custom_tool_call") {
    if (typeof parsed.name !== "string" || !allowedCustomNames.has(parsed.name)) {
      return {
        kind: "final",
        text: `Web bridge rejected an unavailable custom tool call: ${String(parsed.name ?? "unknown")}`,
      };
    }
    if (typeof parsed.input !== "string" || !parsed.input.trim()) {
      return {
        kind: "final",
        text: `Web bridge rejected empty custom tool input for: ${parsed.name}`,
      };
    }
    return { kind: "custom_tool_call", name: parsed.name, input: parsed.input };
  }

  if (type === "final" && typeof parsed.text === "string") {
    return { kind: "final", text: parsed.text };
  }

  const looksLikeToolCall =
    /"(?:type|kind)"\s*:\s*"(?:function_call|tool_call|custom_tool_call)"/.test(rawText) ||
    /(?:^|\n)\s*(?:type|kind)\s*:\s*(?:function_call|tool_call|custom_tool_call)\b/i.test(rawText);
  return {
    kind: "final",
    text: looksLikeToolCall
      ? "Web bridge rejected a malformed or unavailable tool call instead of exposing it as ordinary text. Please retry the task."
      : rawText.trim(),
  };
}

export function isRetryableWebOutput(text) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 600) return false;
  return [
    /\bsomething went wrong\b/i,
    /\bthere was an error (?:generating|producing) (?:a |the )?response\b/i,
    /\bnetwork error\b.*\btry again\b/i,
    /\bupstream connect error\b.*\bconnection timeout\b/i,
    /\bgateway time-?out\b/i,
    /\berror reference number:\s*50[234]\b/i,
    /(?:出了点问题|发生了?错误|生成(?:回复|回答)时出错).*(?:重试|再试)/i,
  ].some((pattern) => pattern.test(normalized));
}
