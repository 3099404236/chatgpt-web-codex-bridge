import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChatGPTBrowser } from "./chatgpt-browser.mjs";
import { ChromeMcpBrowser, conversationIdFromUrl } from "./chrome-mcp-browser.mjs";
import { BrowserLanePool } from "./browser-lane-pool.mjs";
import { ObserverService } from "./observer-service.mjs";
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

function requestClass(body) {
  const client = String(body?.client_metadata?.client ?? "").toLowerCase();
  const key = String(body?.prompt_cache_key ?? "").toLowerCase();
  if (
    client === "research-codex-search-agent" ||
    client === "research-codex-native-web-search" ||
    key.startsWith("research-search-") ||
    key.startsWith("research-native-web-search-")
  ) {
    return "research-search";
  }
  if (client.startsWith("research-codex") || key.startsWith("research-web-")) {
    return "research-batch";
  }
  return "interactive";
}

function requestAffinityTtlMs(body) {
  const policy = String(body?.client_metadata?.affinity_policy ?? "").toLowerCase();
  if (policy === "release-when-idle") return 0;
  if (policy === "interactive" || policy === "retain") return undefined;
  return requestClass(body).startsWith("research-") ? 0 : undefined;
}

function requestPriority(body) {
  switch (requestClass(body)) {
    case "research-search": return 60;
    case "research-batch": return 40;
    default: return 100;
  }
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

function sameConversationUrl(left, right) {
  const leftId = conversationIdFromUrl(left);
  const rightId = conversationIdFromUrl(right);
  return Boolean(leftId && rightId && leftId === rightId);
}

function conversationRouteMismatchError(expectedUrl, observedUrl) {
  const error = new Error(
    `CHATGPT_CONVERSATION_ROUTE_MISMATCH: A continuation completed on ${observedUrl || "an unknown page"}, ` +
    `but the durable session is bound to ${expectedUrl}. The response was rejected and the saved mapping was preserved.`,
  );
  error.code = "CHATGPT_CONVERSATION_ROUTE_MISMATCH";
  return error;
}

function reservedConversationHandoff(state) {
  return {
    status: "reserved-not-enabled",
    implemented: false,
    sourceConversationUrl: state.chatUrl,
    strategy: "compress-in-source-conversation-then-seed-new-conversation",
  };
}

function conversationHandoffReservedError(reservation) {
  const error = new Error(
    `CHATGPT_CONVERSATION_HANDOFF_RESERVED: Automatic conversation switching is disabled. ` +
    `The reserved future strategy is to compress inside ${reservation.sourceConversationUrl || "the source conversation"} ` +
    `and seed a new conversation with that result.`,
  );
  error.code = "CHATGPT_CONVERSATION_HANDOFF_RESERVED";
  return error;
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
  browserPool,
  observer = null,
  logger = console,
  conversation = {},
  reliability = {},
  auditLogPath = null,
} = {}) {
  const lanePool = browserPool ?? new BrowserLanePool({
    browsers: [browser ?? new ChatGPTBrowser()],
    logger,
  });
  const maxHotSessions = positiveInteger(
    conversation.maxHotSessions ??
      process.env.BRIDGE_MAX_HOT_SESSIONS ??
      conversation.maxSessions ??
      process.env.CHATGPT_MAX_REMEMBERED_SESSIONS,
    64,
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
  let lastRequest = null;
  let activeSessionKey = null;
  let loadedLegacyState = false;
  const sessions = new Map();
  const recentRequests = [];

  const observeRound = (route, lease, payload) => {
    if (!observer || typeof observer.observeRound !== "function") return;
    try {
      observer.observeRound({
        at: new Date().toISOString(),
        taskId: route.state.id,
        round: payload.outcome === "completed"
          ? route.state.turnCount
          : route.state.turnCount + 1,
        laneId: lease?.laneId ?? null,
        outcome: payload.outcome,
        routeReason: route.routeReason,
        input: route.deltaItems.map((item) => formatInputItem(item)).join("\n\n"),
        workerOutput: payload.workerOutput ?? "",
        resultKind: payload.result?.kind ?? null,
        toolName: payload.result?.name ?? null,
        error: payload.error ?? "",
      });
    } catch (error) {
      logger.error("[observer] failed to enqueue a work round", error);
    }
  };

  if (resolvedStatePath && existsSync(resolvedStatePath)) {
    try {
      const saved = JSON.parse(readFileSync(resolvedStatePath, "utf8"));
      for (const [key, value] of Object.entries(saved.sessions ?? {})) {
        const legacyTransientFailure = Boolean(value?.invalid) && !value?.conversationStatus;
        loadedLegacyState ||= legacyTransientFailure || Number(saved.version ?? 1) < 5;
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
          retentionClass: value?.retentionClass ?? "interactive",
          hotState: value?.hotState ?? "full",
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
        version: 5,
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

  const compactHotSessions = (protectedSessionKey = null) => {
    const full = [...sessions.entries()].filter(([, state]) => state.hotState !== "compacted");
    if (full.length <= maxHotSessions) return false;
    const retentionWeight = { "research-batch": 0, "research-search": 1, interactive: 2 };
    const candidates = full
      .filter(([key]) => key !== protectedSessionKey)
      .sort((left, right) => {
        const classDifference =
          (retentionWeight[left[1].retentionClass] ?? 1) -
          (retentionWeight[right[1].retentionClass] ?? 1);
        if (classDifference !== 0) return classDifference;
        return String(left[1].lastUsedAt ?? "").localeCompare(String(right[1].lastUsedAt ?? ""));
      });
    let remaining = full.length;
    let changed = false;
    for (const [, state] of candidates) {
      if (remaining <= maxHotSessions) break;
      state.inputFingerprints = [];
      state.toolsFingerprint = null;
      state.lastResult = null;
      state.lastText = null;
      state.hotState = "compacted";
      remaining -= 1;
      changed = true;
    }
    return changed;
  };

  const getSession = (sessionKey, body) => {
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
        preferredLaneId: null,
        lastLeaseEpoch: null,
        retentionClass: requestClass(body),
        hotState: "full",
        lastUsedAt: null,
      };
      sessions.set(sessionKey, state);
      compactHotSessions(sessionKey);
      persistConversationState();
    } else {
      const incomingClass = requestClass(body);
      if (!state.retentionClass || incomingClass === "interactive") {
        state.retentionClass = incomingClass;
      }
    }
    return state;
  };

  const prepareConversation = (body, headers) => {
    const sessionKey = sessionKeyFromRequest(body, headers);
    const state = getSession(sessionKey, body);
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

    let handoffReservation = null;
    if (!state.initialized) {
      rotationReason = "new-session";
    } else if (state.invalid && state.consecutiveHardFailures >= hardFailureThreshold) {
      routeReason = "conversation-handoff-reserved";
      handoffReservation = reservedConversationHandoff(state);
    } else if (state.hotState === "compacted") {
      routeReason = "history-resync-same-chat";
      deltaItems = latestRecoveryItems(items);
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
    if (handoffReservation) {
      prompt = null;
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
      handoffReservation,
      routeReason: rotationReason ?? routeReason,
      replayLast,
      expectStructuredOutput,
      conversationUrl: newChat ? null : state.chatUrl,
    };
  };

  const runConversation = async (body, headers, signal, requestRecord, browserClient, lease) => {
    const route = prepareConversation(body, headers);
    if (containsNativePatchRuntimeRejection(route.items)) {
      route.state.nativePatchUnavailable = true;
    }
    requestRecord.sessionId = route.state.id;
    requestRecord.laneId = lease?.laneId ?? null;
    requestRecord.leaseEpoch = lease?.leaseEpoch ?? null;
    requestRecord.queueWaitMs = lease?.queueWaitMs ?? 0;
    if (lease?.laneId) {
      const laneChanged = route.state.preferredLaneId !== lease.laneId;
      route.state.preferredLaneId = lease.laneId;
      route.state.lastLeaseEpoch = lease.leaseEpoch ?? route.state.lastLeaseEpoch ?? null;
      if (laneChanged) persistConversationState();
    }
    requestRecord.mode = route.handoffReservation
      ? "handoff-reserved"
      : route.replayLast
      ? "cached-replay"
      : route.newChat
        ? "full-new-chat"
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
      if (route.handoffReservation) {
        throw conversationHandoffReservedError(route.handoffReservation);
      }
      let text = await browserClient.ask(route.prompt, {
        signal,
        newChat: route.newChat,
        conversationUrl: route.conversationUrl,
        expectStructuredOutput: route.expectStructuredOutput,
      });
      let observedChatUrl = typeof browserClient.currentUrl === "function"
        ? browserClient.currentUrl()
        : null;
      if (
        !route.newChat &&
        route.conversationUrl &&
        !sameConversationUrl(route.conversationUrl, observedChatUrl)
      ) {
        throw conversationRouteMismatchError(route.conversationUrl, observedChatUrl);
      }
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
        observedChatUrl = typeof browserClient.currentUrl === "function"
          ? browserClient.currentUrl()
          : null;
        if (
          route.conversationUrl &&
          !sameConversationUrl(route.conversationUrl, observedChatUrl)
        ) {
          throw conversationRouteMismatchError(route.conversationUrl, observedChatUrl);
        }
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
      if (result.kind === "final" && typeof browserClient.latestAssistantCitations === "function") {
        const annotations = await browserClient.latestAssistantCitations().catch(() => []);
        result = { ...result, annotations };
        requestRecord.citationCount = annotations.length;
      }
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
      route.state.hotState = "full";
      route.state.lastUsedAt = new Date().toISOString();
      if (route.newChat && observedChatUrl) {
        route.state.chatUrl = observedChatUrl;
      } else if (!route.newChat && route.conversationUrl) {
        route.state.chatUrl = route.conversationUrl;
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
      compactHotSessions(route.sessionKey);
      persistConversationState();
      await notifySupervisor({
        sessionKey: route.sessionKey,
        sessionId: route.state.id,
        chatUrl: route.state.chatUrl,
      });
      observeRound(route, lease, {
        outcome: "completed",
        workerOutput: text,
        result,
      });
      return { text, result };
    } catch (error) {
      const at = new Date().toISOString();
      const handoffReserved = error?.code === "CHATGPT_CONVERSATION_HANDOFF_RESERVED";
      const hardFailure = isHardConversationFailure(error);
      if (handoffReserved) {
        route.state.invalid = true;
        route.state.conversationStatus = "handoff_reserved";
      } else if (hardFailure) {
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
      observeRound(route, lease, {
        outcome: signal?.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const conversationDebugState = () => ({
    activeSessionId: activeSessionKey ? shortSessionId(activeSessionKey) : null,
    durableSessions: sessions.size,
    fullHotSessions: [...sessions.values()].filter((state) => state.hotState !== "compacted").length,
    maxHotSessions,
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
      preferredLaneId: state.preferredLaneId ?? null,
      lastLeaseEpoch: state.lastLeaseEpoch ?? null,
      retentionClass: state.retentionClass ?? "interactive",
      hotState: state.hotState ?? "full",
      checkpoint: state.checkpoint
        ? {
            updatedAt: state.checkpoint.updatedAt,
            sourceChatUrl: state.checkpoint.sourceChatUrl,
            recentItems: state.checkpoint.recentItems?.length ?? 0,
          }
        : null,
      handoff: reservedConversationHandoff(state),
      lastAttempt: state.lastAttempt ?? null,
      lastUsedAt: state.lastUsedAt,
    })),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
      const browserStatus = await lanePool.status();
      sendJson(res, 200, { ok: true, browser: browserStatus });
      return;
    }

    if (req.method === "GET" && url.pathname === "/debug") {
      const browserState = await lanePool.debugState();
      const observerState = await observer?.debugState?.() ?? null;
      sendJson(res, 200, {
        browser: browserState,
        observer: observerState,
        conversation: conversationDebugState(),
        reliability: { webErrorRetries, patchMode, hardFailureThreshold, maxHotSessions },
        auditLogPath: resolvedAuditLogPath,
        statePath: resolvedStatePath,
        lastRequest,
        recentRequests,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/observer" && observer) {
      const body = observer.dashboardHtml();
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
      });
      res.end(body);
      return;
    }

    if (req.method === "GET" && url.pathname === "/observer/api" && observer) {
      sendJson(res, 200, observer.snapshot());
      return;
    }

    if (req.method === "GET" && url.pathname === "/observer/events" && observer) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      const unsubscribe = observer.subscribe(res);
      const heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n");
      }, 15_000);
      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      req.once("aborted", cleanup);
      res.once("close", cleanup);
      return;
    }

    if (req.method === "POST" && url.pathname === "/debug/release-session") {
      try {
        const body = await readJson(req, 64 * 1024);
        if (!body.sessionKey || typeof body.sessionKey !== "string") throw new Error("sessionKey is required.");
        sendJson(res, 200, { ok: true, released: lanePool.releaseSession(body.sessionKey) });
      } catch (error) {
        sendJson(res, 400, errorPayload(error));
      }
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
    const sessionKey = sessionKeyFromRequest(body, req.headers);
    const priority = requestPriority(body);
    const affinityTtlMs = requestAffinityTtlMs(body);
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
      priority,
      requestClass: requestClass(body),
      affinityPolicy: affinityTtlMs === 0 ? "release-when-idle" : "interactive",
      affinityTtlMs: affinityTtlMs ?? lanePool.affinityTtlMs,
      laneId: null,
      leaseEpoch: null,
      queueWaitMs: null,
    };
    lastRequest = requestRecord;
    recentRequests.push(requestRecord);
    if (recentRequests.length > 12) recentRequests.shift();
    const cancellation = createRequestCancellation(req, res);

    if (!body.stream) {
      try {
        const { text, result } = await lanePool.run(
          {
            sessionKey,
            priority,
            preferredLaneId: sessions.get(sessionKey)?.preferredLaneId ?? null,
            affinityTtlMs,
            signal: cancellation.signal,
            onLease: (lease) => {
              requestRecord.laneId = lease.laneId;
              requestRecord.leaseEpoch = lease.leaseEpoch;
              requestRecord.queueWaitMs = lease.queueWaitMs;
            },
          },
          (browserClient, lease) =>
            runConversation(body, req.headers, cancellation.signal, requestRecord, browserClient, lease),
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
              : createResponse(body, result.text, undefined, "completed", result.annotations ?? []),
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
      const { text, result } = await lanePool.run(
        {
          sessionKey,
          priority,
          preferredLaneId: sessions.get(sessionKey)?.preferredLaneId ?? null,
          affinityTtlMs,
          signal: cancellation.signal,
          onLease: (lease) => {
            requestRecord.laneId = lease.laneId;
            requestRecord.leaseEpoch = lease.leaseEpoch;
            requestRecord.queueWaitMs = lease.queueWaitMs;
          },
        },
        (browserClient, lease) =>
          runConversation(body, req.headers, cancellation.signal, requestRecord, browserClient, lease),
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
          : streamFinishEvents(
              body,
              result.text,
              ids,
              started.nextSequence,
              result.annotations ?? [],
            );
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
  return server;
}

async function main() {
  const host = process.env.BRIDGE_HOST ?? "127.0.0.1";
  const port = Number(process.env.BRIDGE_PORT ?? 8766);
  const existingChrome = process.env.CHATGPT_BROWSER_MODE === "existing-chrome";
  const configuredLaneCount = positiveInteger(process.env.BRIDGE_BROWSER_LANES, 2);
  const laneCount = existingChrome ? configuredLaneCount : 1;
  const observerEnabled = existingChrome && laneCount >= 2 && process.env.BRIDGE_OBSERVER_ENABLED !== "0";
  const workerLaneCount = observerEnabled ? laneCount - 1 : laneCount;
  const browsers = existingChrome
    ? Array.from({ length: workerLaneCount }, (_, index) => new ChromeMcpBrowser({
        laneId: `browser-${index + 1}`,
        existingPageOffset: index,
      }))
    : [new ChatGPTBrowser()];
  const browserPool = new BrowserLanePool({
    browsers,
    logger: console,
    startBeforeUse: true,
    affinityTtlMs: existingChrome
      ? nonNegativeInteger(process.env.BRIDGE_LANE_AFFINITY_TTL_MS, 20 * 60 * 1000)
      : 0,
  });
  const configuredAuditPath = process.env.BRIDGE_AUDIT_LOG;
  const auditLogPath =
    configuredAuditPath?.toLowerCase() === "off"
      ? null
      : configuredAuditPath ?? path.resolve(".runtime", "bridge-logs", "requests.jsonl");
  const sessionStatePath = process.env.BRIDGE_SESSION_STATE ?? path.resolve(".runtime", "bridge-sessions.json");
  const observerStatePath = process.env.BRIDGE_OBSERVER_STATE ??
    path.join(path.dirname(sessionStatePath), "observer-state.json");
  const observerEventLogPath = process.env.BRIDGE_OBSERVER_LOG ??
    path.join(path.dirname(sessionStatePath), "observer-events.jsonl");
  const observerBrowser = observerEnabled
    ? new ChromeMcpBrowser({
        laneId: "observer",
        existingPageOffset: laneCount - 1,
      })
    : null;
  const observer = new ObserverService({
    browser: observerBrowser,
    configured: true,
    enabled: observerEnabled,
    statePath: observerStatePath,
    eventLogPath: observerEventLogPath,
    logger: console,
  });
  const server = createBridgeServer({
    browserPool,
    observer,
    auditLogPath,
    conversation: { statePath: sessionStatePath },
  });

  server.listen(port, host, () => {
    console.log(`[bridge] listening on http://${host}:${port}`);
    console.log(existingChrome
      ? `[bridge] attaching ${workerLaneCount} work lane(s)${observerEnabled ? " plus one persistent observer lane" : ""} to the existing Chrome profile through Chrome DevTools MCP`
      : "[bridge] a browser will open; sign in to ChatGPT there once if needed");
  });

  browserPool.start().then(async ({ ready, total }) => {
    console.log(`[bridge] browser lanes ready: ${ready}/${total}`);
    if (observerEnabled) {
      try {
        const status = await observer.start();
        console.log(`[bridge] persistent observer lane: ${status}`);
      } catch (error) {
        console.error("[bridge] observer startup failed; work lanes remain available", error);
      }
    }
  }).catch((error) => {
    console.error("[bridge] browser startup failed; requests will retry", error);
  });

  const shutdown = async () => {
    server.close();
    await browserPool.close().catch(() => {});
    await observer.close().catch(() => {});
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
