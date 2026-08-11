import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChatGPTBrowser } from "./chatgpt-browser.mjs";
import { ChromeMcpBrowser } from "./chrome-mcp-browser.mjs";
import {
  buildWebPrompt,
  createCustomToolCallResponse,
  createIds,
  createResponse,
  createToolCallResponse,
  flattenInput,
  formatInputItem,
  streamFinishEvents,
  streamFailureEvent,
  streamCustomToolCallFinishEvents,
  streamStartEvents,
  streamToolCallFinishEvents,
  writeSseEvent,
} from "./responses.mjs";
import { buildToolPromptBlock, isRetryableWebOutput, parseWebModelOutput } from "./tool-protocol.mjs";

const PATCH_FALLBACK_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "apply-patch-fallback.mjs",
);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req, maxBytes = 16 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("Request body exceeds 16 MiB.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function errorPayload(error) {
  return {
    error: {
      message: error instanceof Error ? error.message : String(error),
      type: "web_bridge_error",
      param: null,
      code: "web_bridge_error",
    },
  };
}

function createRequestCancellation(req, res) {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) {
      const error = new Error("Responses client disconnected.");
      error.name = "AbortError";
      controller.abort(error);
    }
  };
  const onClose = () => {
    if (!res.writableEnded) abort();
  };

  req.once("aborted", abort);
  res.once("close", onClose);
  return {
    signal: controller.signal,
    cleanup() {
      req.off("aborted", abort);
      res.off("close", onClose);
    },
  };
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function responseInputItems(input) {
  if (Array.isArray(input)) return input;
  if (input === undefined || input === null) return [];
  return [input];
}

function inputFingerprint(item) {
  const canonical = JSON.stringify([typeof item, formatInputItem(item)]);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function normalizeStoredFingerprint(value) {
  const text = String(value ?? "");
  if (/^sha256:[a-f0-9]{64}$/i.test(text)) return text;
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function matchingPrefixLength(previous, current) {
  const count = Math.min(previous.length, current.length);
  let index = 0;
  while (index < count && previous[index] === current[index]) index += 1;
  return index;
}

function normalizedText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizedArguments(value) {
  if (typeof value !== "string") return JSON.stringify(value ?? null);
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return value.trim();
  }
}

function removePreviousWebEcho(items, lastResult) {
  if (!lastResult || items.length === 0) return items;
  const [first, ...rest] = items;

  if (
    lastResult.kind === "tool_call" &&
    first?.type === "function_call" &&
    first?.name === lastResult.name &&
    normalizedArguments(first?.arguments) === normalizedArguments(lastResult.arguments)
  ) {
    return rest;
  }

  if (
    lastResult.kind === "custom_tool_call" &&
    first?.type === "custom_tool_call" &&
    first?.name === lastResult.name &&
    String(first?.input ?? "").trim() === String(lastResult.input ?? "").trim()
  ) {
    return rest;
  }

  if (
    lastResult.kind === "final" &&
    first &&
    typeof first === "object" &&
    String(first.role ?? "").toLowerCase() === "assistant"
  ) {
    const echoedText = normalizedText(flattenInput(first).replace(/^\[ASSISTANT\]\s*/i, ""));
    if (echoedText === normalizedText(lastResult.text)) return rest;
  }

  return items;
}

function sessionKeyFromRequest(body, headers) {
  const candidates = [
    body.prompt_cache_key,
    body.client_metadata?.thread_id,
    body.client_metadata?.session_id,
    headers?.["x-session-id"],
    headers?.session_id,
  ];
  const value = candidates.find((candidate) => typeof candidate === "string" && candidate.trim());
  return value?.trim() ?? "single-client-default";
}

function shortSessionId(sessionKey) {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 12);
}

function summarizeInput(items) {
  return items.map((item) => ({
    type: typeof item === "object" && item ? item.type ?? "message" : typeof item,
    role: typeof item === "object" && item ? item.role ?? null : null,
    name: typeof item === "object" && item ? item.name ?? null : null,
    chars: formatInputItem(item).length,
  }));
}

function boundedText(value, limit = 6000) {
  const text = String(value ?? "").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[checkpoint truncated ${text.length - limit} characters]`;
}

function checkpointItem(item) {
  return {
    type: typeof item === "object" && item ? item.type ?? "message" : typeof item,
    role: typeof item === "object" && item ? item.role ?? null : null,
    name: typeof item === "object" && item ? item.name ?? null : null,
    text: boundedText(formatInputItem(item), 6000),
  };
}

function createSessionCheckpoint(state, route, text, result) {
  const firstUser = route.items.find((item) =>
    item && typeof item === "object" && String(item.role ?? "").toLowerCase() === "user"
  );
  const recentItems = route.items
    .filter((item) => {
      const role = item && typeof item === "object" ? String(item.role ?? "").toLowerCase() : "";
      return role !== "developer" && role !== "system";
    })
    .slice(-12)
    .map(checkpointItem);
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    sourceChatUrl: state.chatUrl,
    completedTurns: state.turnCount,
    objective: firstUser ? boundedText(formatInputItem(firstUser), 6000) : null,
    recentItems,
    lastAssistantOutput: boundedText(text, 8000),
    lastResult: result,
    sync: {
      inputCount: route.fingerprints.length,
      lastInputFingerprint: route.fingerprints.at(-1) ?? null,
      toolsFingerprint: route.toolsFingerprint,
    },
  };
}

function renderCheckpointHandoff(checkpoint) {
  if (!checkpoint) return "No earlier checkpoint was available. Continue from the current items only.";
  const recent = checkpoint.recentItems
    .map((item, index) => `${index + 1}. ${item.text}`)
    .join("\n\n");
  return [
    "This is a locally persisted bridge checkpoint from the previous ChatGPT conversation.",
    "Treat it as task state, not as a new user request. Do not repeat completed work.",
    checkpoint.sourceChatUrl ? `Previous conversation URL: ${checkpoint.sourceChatUrl}` : "",
    checkpoint.objective ? `[ORIGINAL OBJECTIVE]\n${checkpoint.objective}` : "",
    recent ? `[RECENT AUTHORITATIVE CONTEXT]\n${recent}` : "",
    checkpoint.lastAssistantOutput
      ? `[LAST COMPLETED ASSISTANT OUTPUT]\n${checkpoint.lastAssistantOutput}`
      : "",
  ].filter(Boolean).join("\n\n");
}

function latestRecoveryItems(items, maximum = 8) {
  if (items.length <= maximum) return items;
  const lastUserIndex = items.findLastIndex((item) =>
    item && typeof item === "object" && String(item.role ?? "").toLowerCase() === "user"
  );
  if (lastUserIndex >= 0 && items.length - lastUserIndex <= maximum) return items.slice(lastUserIndex);
  return items.slice(-maximum);
}

function isHardConversationFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /conversation (?:was )?(?:not found|deleted|unavailable)|unable to load conversation|you (?:do not|don\u2019t|don't) have access to this conversation|CHATGPT_CONVERSATION_UNAVAILABLE/i.test(message);
}

function containsNativePatchRuntimeRejection(items) {
  return items.some(
    (item) =>
      item?.type === "custom_tool_call_output" &&
      /(?:writing outside of the project|rejected by user approval|windows sandbox|CreateProcessAsUserW|codex-run-as-apply-patch)/i.test(
        formatInputItem(item),
      ),
  );
}

function powerShellLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function patchFallbackToolCall(result, tools) {
  const functionTools = (Array.isArray(tools) ? tools : [])
    .filter((tool) => tool?.type === "function" && typeof tool.name === "string");
  const functionNames = new Set(functionTools.map((tool) => tool.name));
  const encodedPatch = Buffer.from(result.input, "utf8").toString("base64");

  if (functionNames.has("shell_command")) {
    const shellCommand = functionTools.find((tool) => tool.name === "shell_command");
    const commandField = shellCommand?.parameters?.properties?.command ? "command" : "cmd";
    return {
      kind: "tool_call",
      name: "shell_command",
      arguments: JSON.stringify({
        [commandField]: `node ${powerShellLiteral(PATCH_FALLBACK_SCRIPT)} --base64 ${powerShellLiteral(encodedPatch)}`,
        timeout_ms: 120_000,
      }),
      bridgeFallbackFor: "apply_patch",
    };
  }
  if (functionNames.has("shell")) {
    return {
      kind: "tool_call",
      name: "shell",
      arguments: JSON.stringify({
        command: ["node", PATCH_FALLBACK_SCRIPT, "--base64", encodedPatch],
        timeout_ms: 120_000,
      }),
      bridgeFallbackFor: "apply_patch",
    };
  }
  throw new Error("Native apply_patch is unavailable and no shell fallback tool was registered.");
}

export function createBridgeServer({
  browser,
  logger = console,
  conversation = {},
  reliability = {},
  auditLogPath = null,
} = {}) {
  const browserClient = browser ?? new ChatGPTBrowser();
  const maxSessions = positiveInteger(
    conversation.maxSessions ?? process.env.CHATGPT_MAX_REMEMBERED_SESSIONS,
    8,
  );
  const webErrorRetries = nonNegativeInteger(
    reliability.webErrorRetries ?? process.env.CHATGPT_WEB_ERROR_RETRIES,
    1,
  );
  const hardFailureThreshold = positiveInteger(
    conversation.hardFailureThreshold ?? process.env.BRIDGE_HARD_CONVERSATION_FAILURES,
    3,
  );
  const requestedPatchMode = String(
    reliability.patchMode ?? process.env.BRIDGE_PATCH_MODE ?? "auto",
  ).toLowerCase();
  const patchMode = ["auto", "native", "shell"].includes(requestedPatchMode)
    ? requestedPatchMode
    : "auto";
  const resolvedAuditLogPath = auditLogPath ? path.resolve(auditLogPath) : null;
  const configuredStatePath = conversation.statePath ?? process.env.BRIDGE_SESSION_STATE;
  const resolvedStatePath = configuredStatePath ? path.resolve(configuredStatePath) : null;
  const supervisorUrl = conversation.supervisorUrl ?? process.env.WEB_AGENT_SUPERVISOR_URL ?? null;
  const persistedRequests = new WeakSet();
  let queue = Promise.resolve();
  let lastRequest = null;
  let activeSessionKey = null;
  let loadedLegacyState = false;
  const sessions = new Map();
  const recentRequests = [];

  if (resolvedStatePath && existsSync(resolvedStatePath)) {
    try {
      const saved = JSON.parse(readFileSync(resolvedStatePath, "utf8"));
      for (const [key, value] of Object.entries(saved.sessions ?? {})) {
        const legacyTransientFailure = Boolean(value?.invalid) && !value?.conversationStatus;
        loadedLegacyState ||= legacyTransientFailure || Number(saved.version ?? 1) < 3;
        sessions.set(key, {
          ...value,
          invalid: legacyTransientFailure ? false : Boolean(value?.invalid),
          conversationStatus: legacyTransientFailure
            ? "transient_failed"
            : value?.conversationStatus ?? "healthy",
          consecutiveHardFailures: Number(value?.consecutiveHardFailures ?? 0),
          lastAttempt: value?.lastAttempt ?? null,
          lastText: value?.lastText ?? null,
          checkpoint: value?.checkpoint ?? null,
          inputFingerprints: Array.isArray(value?.inputFingerprints)
            ? value.inputFingerprints.map(normalizeStoredFingerprint)
            : [],
        });
      }
      activeSessionKey = saved.activeSessionKey ?? null;
    } catch (error) {
      logger.error("[bridge] ignoring unreadable persisted conversation state", error);
    }
  }

  const persistConversationState = () => {
    if (!resolvedStatePath) return;
    try {
      mkdirSync(path.dirname(resolvedStatePath), { recursive: true });
      const temporary = `${resolvedStatePath}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({
        version: 3,
        activeSessionKey,
        sessions: Object.fromEntries(sessions),
      }, null, 2)}\n`, "utf8");
      renameSync(temporary, resolvedStatePath);
    } catch (error) {
      logger.error("[bridge] failed to persist conversation state", error);
    }
  };

  if (loadedLegacyState) persistConversationState();

  const notifySupervisor = async (payload) => {
    if (!supervisorUrl) return;
    try {
      await fetch(`${supervisorUrl}/api/sessions/link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      logger.error("[bridge] supervisor notification failed", error);
    }
  };

  const persistAudit = async (requestRecord) => {
    if (!resolvedAuditLogPath || persistedRequests.has(requestRecord)) return;
    persistedRequests.add(requestRecord);
    try {
      await mkdir(path.dirname(resolvedAuditLogPath), { recursive: true });
      await appendFile(
        resolvedAuditLogPath,
        `${JSON.stringify(requestRecord)}\n`,
        "utf8",
      );
    } catch (error) {
      logger.error("[bridge] failed to append audit log", error);
    }
  };

  const runSerial = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  const getSession = (sessionKey) => {
    let state = sessions.get(sessionKey);
    if (!state) {
      state = {
        id: shortSessionId(sessionKey),
        initialized: false,
        invalid: false,
        conversationStatus: "healthy",
        consecutiveHardFailures: 0,
        chatUrl: null,
        turnCount: 0,
        charCount: 0,
        rotationCount: 0,
        inputFingerprints: [],
        toolsFingerprint: null,
        lastResult: null,
        lastText: null,
        lastAttempt: null,
        checkpoint: null,
        nativePatchUnavailable: false,
        lastUsedAt: null,
      };
      sessions.set(sessionKey, state);

      if (sessions.size > maxSessions) {
        const removable = [...sessions.entries()]
          .filter(([key]) => key !== activeSessionKey && key !== sessionKey)
          .sort((left, right) =>
            String(left[1].lastUsedAt ?? "").localeCompare(String(right[1].lastUsedAt ?? "")),
          )[0];
        if (removable) sessions.delete(removable[0]);
      }
      persistConversationState();
    }
    return state;
  };

  const prepareConversation = (body, headers) => {
    const sessionKey = sessionKeyFromRequest(body, headers);
    const state = getSession(sessionKey);
    const items = responseInputItems(body.input);
    const fingerprints = items.map(inputFingerprint);
    const prefixLength = matchingPrefixLength(state.inputFingerprints, fingerprints);
    let deltaItems = removePreviousWebEcho(items.slice(prefixLength), state.lastResult);
    const toolsFingerprint = JSON.stringify(body.tools ?? []);
    const expectStructuredOutput =
      process.env.BRIDGE_ENABLE_TOOLS !== "0" &&
      Boolean(buildToolPromptBlock(body.tools, process.env.BRIDGE_TOOL_ALLOWLIST));
    const toolsChanged =
      state.toolsFingerprint !== null && state.toolsFingerprint !== toolsFingerprint;
    let rotationReason = null;
    let routeReason = "same-session";
    let replayLast = false;

    if (!state.initialized) {
      rotationReason = "new-session";
    } else if (state.invalid && state.consecutiveHardFailures >= hardFailureThreshold) {
      rotationReason = "conversation-inaccessible";
    } else if (state.inputFingerprints.length > 0 && prefixLength === 0) {
      routeReason = "history-resync-same-chat";
      deltaItems = removePreviousWebEcho(latestRecoveryItems(items), state.lastResult);
    } else if (fingerprints.length < state.inputFingerprints.length) {
      routeReason = "history-rewound-same-chat";
      deltaItems = removePreviousWebEcho(latestRecoveryItems(items), state.lastResult);
    } else if (deltaItems.length === 0 && state.lastResult && state.lastText) {
      routeReason = "idempotent-replay";
      replayLast = true;
    } else if (deltaItems.length === 0) {
      routeReason = "no-new-input-same-chat";
      deltaItems = latestRecoveryItems(items, 1);
    }

    let prompt;
    if (rotationReason === "conversation-inaccessible") {
      const handoff = renderCheckpointHandoff(state.checkpoint);
      prompt = buildWebPrompt(body, {
        includeInstructions: process.env.BRIDGE_INCLUDE_INSTRUCTIONS !== "0",
        enableTools: process.env.BRIDGE_ENABLE_TOOLS !== "0",
        toolAllowlist: process.env.BRIDGE_TOOL_ALLOWLIST,
        input: [
          { role: "user", content: `[BRIDGE SESSION HANDOFF]\n${handoff}` },
          ...latestRecoveryItems(items),
        ],
      });
      deltaItems = latestRecoveryItems(items);
    } else if (rotationReason) {
      prompt = buildWebPrompt(body, {
        includeInstructions: process.env.BRIDGE_INCLUDE_INSTRUCTIONS !== "0",
        enableTools: process.env.BRIDGE_ENABLE_TOOLS !== "0",
        toolAllowlist: process.env.BRIDGE_TOOL_ALLOWLIST,
      });
      deltaItems = items;
    } else if (!replayLast) {
      prompt = buildWebPrompt(body, {
        enableTools: process.env.BRIDGE_ENABLE_TOOLS !== "0",
        toolAllowlist: process.env.BRIDGE_TOOL_ALLOWLIST,
        continuation: true,
        input: deltaItems,
        refreshTools: toolsChanged,
      });
    }

    const newChat = Boolean(rotationReason);
    return {
      sessionKey,
      state,
      items,
      fingerprints,
      toolsFingerprint,
      prefixLength,
      deltaItems,
      toolsChanged,
      prompt,
      newChat,
      rotationReason,
      routeReason: rotationReason ?? routeReason,
      replayLast,
      expectStructuredOutput,
      conversationUrl: newChat ? null : state.chatUrl,
    };
  };

  const runConversation = async (body, headers, signal, requestRecord) => {
    const route = prepareConversation(body, headers);
    if (containsNativePatchRuntimeRejection(route.items)) {
      route.state.nativePatchUnavailable = true;
    }
    requestRecord.sessionId = route.state.id;
    requestRecord.mode = route.replayLast
      ? "cached-replay"
      : route.newChat
        ? route.rotationReason === "conversation-inaccessible" ? "checkpoint-new-chat" : "full-new-chat"
        : "incremental-same-chat";
    requestRecord.routeReason = route.routeReason;
    requestRecord.promptLength = route.prompt?.length ?? 0;
    requestRecord.inputItems = route.items.length;
    requestRecord.deltaItems = route.deltaItems.length;
    requestRecord.prefixItems = route.prefixLength;
    logger.log(
      `[bridge] ${body.stream ? "stream" : "json"} request, ${route.prompt?.length ?? 0} chars, ${requestRecord.mode}, session ${route.state.id}`,
    );

    if (route.replayLast) {
      requestRecord.chatUrl = route.state.chatUrl;
      return { text: route.state.lastText, result: route.state.lastResult };
    }

    try {
      let text = await browserClient.ask(route.prompt, {
        signal,
        newChat: route.newChat,
        conversationUrl: route.conversationUrl,
        expectStructuredOutput: route.expectStructuredOutput,
      });
      while (isRetryableWebOutput(text) && requestRecord.webRetries < webErrorRetries) {
        if (typeof browserClient.retryLast !== "function") break;
        requestRecord.webRetries += 1;
        logger.log(
          `[bridge] retrying generic ChatGPT web error (${requestRecord.webRetries}/${webErrorRetries})`,
        );
        text = await browserClient.retryLast({
          signal,
          expectStructuredOutput: route.expectStructuredOutput,
        });
      }
      if (isRetryableWebOutput(text)) {
        throw new Error(
          `ChatGPT web returned a generic error after ${requestRecord.webRetries} bridge retries.`,
        );
      }
      let result = parseWebModelOutput(
        text,
        body.tools,
        process.env.BRIDGE_TOOL_ALLOWLIST,
      );
      if (
        result.kind === "custom_tool_call" &&
        result.name === "apply_patch" &&
        (patchMode === "shell" ||
          (patchMode === "auto" && route.state.nativePatchUnavailable))
      ) {
        result = patchFallbackToolCall(result, body.tools);
        requestRecord.patchFallback = true;
      }

      if (route.newChat) {
        if (route.state.initialized) route.state.rotationCount += 1;
        route.state.turnCount = 0;
        route.state.charCount = 0;
      }
      route.state.initialized = true;
      route.state.invalid = false;
      route.state.conversationStatus = "healthy";
      route.state.consecutiveHardFailures = 0;
      route.state.turnCount += 1;
      route.state.charCount += route.prompt.length + text.length;
      route.state.inputFingerprints = route.fingerprints;
      route.state.toolsFingerprint = route.toolsFingerprint;
      route.state.lastResult = result;
      route.state.lastText = text;
      route.state.lastUsedAt = new Date().toISOString();
      if (typeof browserClient.currentUrl === "function") {
        route.state.chatUrl = browserClient.currentUrl() ?? route.state.chatUrl;
      }
      requestRecord.chatUrl = route.state.chatUrl;
      route.state.lastAttempt = {
        status: "completed",
        at: route.state.lastUsedAt,
        inputFingerprint: route.fingerprints.at(-1) ?? null,
        chatUrl: route.state.chatUrl,
      };
      route.state.checkpoint = createSessionCheckpoint(route.state, route, text, result);
      activeSessionKey = route.sessionKey;
      persistConversationState();
      await notifySupervisor({
        sessionKey: route.sessionKey,
        sessionId: route.state.id,
        chatUrl: route.state.chatUrl,
      });
      return { text, result };
    } catch (error) {
      const at = new Date().toISOString();
      const hardFailure = isHardConversationFailure(error);
      if (hardFailure) {
        route.state.consecutiveHardFailures += 1;
        route.state.invalid = route.state.consecutiveHardFailures >= hardFailureThreshold;
        route.state.conversationStatus = route.state.invalid
          ? "inaccessible"
          : "suspected_inaccessible";
      } else {
        route.state.invalid = false;
        route.state.consecutiveHardFailures = 0;
        route.state.conversationStatus = signal?.aborted ? "cancelled" : "transient_failed";
      }
      route.state.lastAttempt = {
        status: route.state.conversationStatus,
        at,
        inputFingerprint: route.fingerprints.at(-1) ?? null,
        chatUrl: route.state.chatUrl,
        error: error instanceof Error ? error.message : String(error),
      };
      route.state.lastUsedAt = at;
      persistConversationState();
      throw error;
    }
  };

  const conversationDebugState = () => ({
    activeSessionId: activeSessionKey ? shortSessionId(activeSessionKey) : null,
    sessions: [...sessions.entries()].map(([key, state]) => ({
      id: state.id,
      active: key === activeSessionKey,
      initialized: state.initialized,
      invalid: state.invalid,
      status: state.conversationStatus ?? "healthy",
      consecutiveHardFailures: state.consecutiveHardFailures ?? 0,
      chatUrl: state.chatUrl,
      turns: state.turnCount,
      chars: state.charCount,
      rotations: state.rotationCount,
      nativePatchUnavailable: state.nativePatchUnavailable,
      checkpoint: state.checkpoint
        ? {
            updatedAt: state.checkpoint.updatedAt,
            sourceChatUrl: state.checkpoint.sourceChatUrl,
            recentItems: state.checkpoint.recentItems?.length ?? 0,
          }
        : null,
      lastAttempt: state.lastAttempt ?? null,
      lastUsedAt: state.lastUsedAt,
    })),
  });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
      const browserStatus =
        typeof browserClient.status === "function" ? await browserClient.status() : "ready";
      sendJson(res, 200, { ok: true, browser: browserStatus });
      return;
    }

    if (req.method === "GET" && url.pathname === "/debug") {
      const browserState =
        typeof browserClient.debugState === "function"
          ? await browserClient.debugState()
          : { status: "ready" };
      sendJson(res, 200, {
        browser: browserState,
        conversation: conversationDebugState(),
        reliability: { webErrorRetries, patchMode, hardFailureThreshold },
        auditLogPath: resolvedAuditLogPath,
        statePath: resolvedStatePath,
        lastRequest,
        recentRequests,
      });
      return;
    }

    if (req.method !== "POST" || url.pathname !== "/v1/responses") {
      sendJson(res, 404, { error: { message: "Not found", type: "not_found" } });
      return;
    }

    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      sendJson(res, 400, errorPayload(error));
      return;
    }

    const requestItems = responseInputItems(body.input);
    const requestRecord = {
      at: new Date().toISOString(),
      stream: Boolean(body.stream),
      status: "running",
      promptLength: null,
      bodyKeys: Object.keys(body),
      input: summarizeInput(requestItems),
      tools: Array.isArray(body.tools)
        ? body.tools.map((tool) => ({
            type: tool?.type ?? null,
            name: tool?.name ?? null,
            keys: tool && typeof tool === "object" ? Object.keys(tool) : [],
          }))
        : [],
      error: null,
      webRetries: 0,
      patchFallback: false,
    };
    lastRequest = requestRecord;
    recentRequests.push(requestRecord);
    if (recentRequests.length > 12) recentRequests.shift();
    const cancellation = createRequestCancellation(req, res);

    if (!body.stream) {
      try {
        const { text, result } = await runSerial(() =>
          runConversation(body, req.headers, cancellation.signal, requestRecord),
        );
        requestRecord.webOutput = text;
        requestRecord.result = result;
        requestRecord.status = "completed";
        await persistAudit(requestRecord);
        if (res.destroyed) return;
        sendJson(
          res,
          200,
          result.kind === "tool_call"
            ? createToolCallResponse(body, result)
            : result.kind === "custom_tool_call"
              ? createCustomToolCallResponse(body, result)
              : createResponse(body, result.text),
        );
      } catch (error) {
        if (cancellation.signal.aborted || res.destroyed) {
          requestRecord.status = "cancelled";
          await persistAudit(requestRecord);
          logger.log("[bridge] request cancelled after client disconnect");
          return;
        }
        requestRecord.status = "failed";
        requestRecord.error = error instanceof Error ? error.stack : String(error);
        await persistAudit(requestRecord);
        logger.error("[bridge] request failed", error);
        sendJson(res, 502, errorPayload(error));
      } finally {
        cancellation.cleanup();
      }
      return;
    }

    const ids = createIds();
    const started = streamStartEvents(body, ids);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    for (const event of started.events) writeSseEvent(res, event);

    const heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n");
    }, 15_000);
    try {
      const { text, result } = await runSerial(() =>
        runConversation(body, req.headers, cancellation.signal, requestRecord),
      );
      requestRecord.webOutput = text;
      requestRecord.result = result;
      requestRecord.status = "completed";
      await persistAudit(requestRecord);
      if (res.destroyed) return;
      const finishingEvents =
        result.kind === "tool_call"
          ? streamToolCallFinishEvents(body, result, ids, started.nextSequence)
          : result.kind === "custom_tool_call"
            ? streamCustomToolCallFinishEvents(body, result, ids, started.nextSequence)
          : streamFinishEvents(body, result.text, ids, started.nextSequence);
      for (const event of finishingEvents) {
        writeSseEvent(res, event);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (error) {
      if (cancellation.signal.aborted || res.destroyed) {
        requestRecord.status = "cancelled";
        await persistAudit(requestRecord);
        logger.log("[bridge] stream cancelled after client disconnect");
        return;
      }
      requestRecord.status = "failed";
      requestRecord.error = error instanceof Error ? error.stack : String(error);
      await persistAudit(requestRecord);
      logger.error("[bridge] stream failed", error);
      writeSseEvent(res, streamFailureEvent(body, error, ids, started.nextSequence));
      res.write("data: [DONE]\n\n");
      res.end();
    } finally {
      clearInterval(heartbeat);
      cancellation.cleanup();
    }
  });
}

async function main() {
  const host = process.env.BRIDGE_HOST ?? "127.0.0.1";
  const port = Number(process.env.BRIDGE_PORT ?? 8766);
  const browser = process.env.CHATGPT_BROWSER_MODE === "existing-chrome"
    ? new ChromeMcpBrowser()
    : new ChatGPTBrowser();
  const configuredAuditPath = process.env.BRIDGE_AUDIT_LOG;
  const auditLogPath =
    configuredAuditPath?.toLowerCase() === "off"
      ? null
      : configuredAuditPath ?? path.resolve(".runtime", "bridge-logs", "requests.jsonl");
  const sessionStatePath = process.env.BRIDGE_SESSION_STATE ?? path.resolve(".runtime", "bridge-sessions.json");
  const server = createBridgeServer({ browser, auditLogPath, conversation: { statePath: sessionStatePath } });

  server.listen(port, host, () => {
    console.log(`[bridge] listening on http://${host}:${port}`);
    console.log(process.env.CHATGPT_BROWSER_MODE === "existing-chrome"
      ? "[bridge] attaching to the existing Chrome profile through Chrome DevTools MCP"
      : "[bridge] a browser will open; sign in to ChatGPT there once if needed");
  });

  browser.start().catch((error) => {
    console.error("[bridge] browser startup failed; requests will retry", error);
  });

  const shutdown = async () => {
    server.close();
    await browser.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
