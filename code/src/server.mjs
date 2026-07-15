import http from "node:http";
import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChatGPTBrowser } from "./chatgpt-browser.mjs";
import {
  buildWebPrompt,
  createCustomToolCallResponse,
  createIds,
  createResponse,
  createToolCallResponse,
  flattenInput,
  formatInputItem,
  streamFinishEvents,
  streamCustomToolCallFinishEvents,
  streamStartEvents,
  streamToolCallFinishEvents,
  writeSseEvent,
} from "./responses.mjs";
import { isRetryableWebOutput, parseWebModelOutput } from "./tool-protocol.mjs";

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
  return JSON.stringify([typeof item, formatInputItem(item)]);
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
  const functionNames = new Set(
    (Array.isArray(tools) ? tools : [])
      .filter((tool) => tool?.type === "function" && typeof tool.name === "string")
      .map((tool) => tool.name),
  );
  const encodedPatch = Buffer.from(result.input, "utf8").toString("base64");

  if (functionNames.has("shell_command")) {
    return {
      kind: "tool_call",
      name: "shell_command",
      arguments: JSON.stringify({
        cmd: `node ${powerShellLiteral(PATCH_FALLBACK_SCRIPT)} --base64 ${powerShellLiteral(encodedPatch)}`,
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
  const maxTurns = positiveInteger(
    conversation.maxTurns ?? process.env.CHATGPT_MAX_TURNS_PER_CHAT,
    24,
  );
  const maxChars = positiveInteger(
    conversation.maxChars ?? process.env.CHATGPT_MAX_CHARS_PER_CHAT,
    180_000,
  );
  const maxSessions = positiveInteger(
    conversation.maxSessions ?? process.env.CHATGPT_MAX_REMEMBERED_SESSIONS,
    8,
  );
  const webErrorRetries = nonNegativeInteger(
    reliability.webErrorRetries ?? process.env.CHATGPT_WEB_ERROR_RETRIES,
    1,
  );
  const requestedPatchMode = String(
    reliability.patchMode ?? process.env.BRIDGE_PATCH_MODE ?? "auto",
  ).toLowerCase();
  const patchMode = ["auto", "native", "shell"].includes(requestedPatchMode)
    ? requestedPatchMode
    : "auto";
  const resolvedAuditLogPath = auditLogPath ? path.resolve(auditLogPath) : null;
  const persistedRequests = new WeakSet();
  let queue = Promise.resolve();
  let lastRequest = null;
  let activeSessionKey = null;
  const sessions = new Map();
  const recentRequests = [];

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
        chatUrl: null,
        turnCount: 0,
        charCount: 0,
        rotationCount: 0,
        inputFingerprints: [],
        toolsFingerprint: null,
        lastResult: null,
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
    const toolsChanged =
      state.toolsFingerprint !== null && state.toolsFingerprint !== toolsFingerprint;
    let rotationReason = null;

    if (!state.initialized) rotationReason = "new-session";
    else if (state.invalid) rotationReason = "previous-request-failed";
    else if (state.inputFingerprints.length > 0 && prefixLength === 0) {
      rotationReason = "history-diverged";
    } else if (fingerprints.length < state.inputFingerprints.length) {
      rotationReason = "history-rewound";
    } else if (deltaItems.length === 0) {
      rotationReason = "no-new-input";
    } else if (state.turnCount >= maxTurns) {
      rotationReason = "max-turns";
    }

    let prompt;
    if (rotationReason) {
      prompt = buildWebPrompt(body, {
        includeInstructions: process.env.BRIDGE_INCLUDE_INSTRUCTIONS !== "0",
        enableTools: process.env.BRIDGE_ENABLE_TOOLS !== "0",
        toolAllowlist: process.env.BRIDGE_TOOL_ALLOWLIST,
      });
      deltaItems = items;
    } else {
      prompt = buildWebPrompt(body, {
        enableTools: process.env.BRIDGE_ENABLE_TOOLS !== "0",
        toolAllowlist: process.env.BRIDGE_TOOL_ALLOWLIST,
        continuation: true,
        input: deltaItems,
        refreshTools: toolsChanged,
      });
      if (state.charCount + prompt.length > maxChars) {
        rotationReason = "max-chars";
        prompt = buildWebPrompt(body, {
          includeInstructions: process.env.BRIDGE_INCLUDE_INSTRUCTIONS !== "0",
          enableTools: process.env.BRIDGE_ENABLE_TOOLS !== "0",
          toolAllowlist: process.env.BRIDGE_TOOL_ALLOWLIST,
        });
        deltaItems = items;
      }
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
      conversationUrl: newChat ? null : state.chatUrl,
    };
  };

  const runConversation = async (body, headers, signal, requestRecord) => {
    const route = prepareConversation(body, headers);
    if (containsNativePatchRuntimeRejection(route.items)) {
      route.state.nativePatchUnavailable = true;
    }
    requestRecord.sessionId = route.state.id;
    requestRecord.mode = route.newChat ? "full-new-chat" : "incremental-same-chat";
    requestRecord.routeReason = route.rotationReason ?? "same-session";
    requestRecord.promptLength = route.prompt.length;
    requestRecord.inputItems = route.items.length;
    requestRecord.deltaItems = route.deltaItems.length;
    requestRecord.prefixItems = route.prefixLength;
    logger.log(
      `[bridge] ${body.stream ? "stream" : "json"} request, ${route.prompt.length} chars, ${requestRecord.mode}, session ${route.state.id}`,
    );

    try {
      let text = await browserClient.ask(route.prompt, {
        signal,
        newChat: route.newChat,
        conversationUrl: route.conversationUrl,
      });
      while (isRetryableWebOutput(text) && requestRecord.webRetries < webErrorRetries) {
        if (typeof browserClient.retryLast !== "function") break;
        requestRecord.webRetries += 1;
        logger.log(
          `[bridge] retrying generic ChatGPT web error (${requestRecord.webRetries}/${webErrorRetries})`,
        );
        text = await browserClient.retryLast({ signal });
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
      route.state.turnCount += 1;
      route.state.charCount += route.prompt.length + text.length;
      route.state.inputFingerprints = route.fingerprints;
      route.state.toolsFingerprint = route.toolsFingerprint;
      route.state.lastResult = result;
      route.state.lastUsedAt = new Date().toISOString();
      if (typeof browserClient.currentUrl === "function") {
        route.state.chatUrl = browserClient.currentUrl() ?? route.state.chatUrl;
      }
      requestRecord.chatUrl = route.state.chatUrl;
      activeSessionKey = route.sessionKey;
      return { text, result };
    } catch (error) {
      route.state.invalid = true;
      throw error;
    }
  };

  const conversationDebugState = () => ({
    maxTurns,
    maxChars,
    activeSessionId: activeSessionKey ? shortSessionId(activeSessionKey) : null,
    sessions: [...sessions.entries()].map(([key, state]) => ({
      id: state.id,
      active: key === activeSessionKey,
      initialized: state.initialized,
      invalid: state.invalid,
      chatUrl: state.chatUrl,
      turns: state.turnCount,
      chars: state.charCount,
      rotations: state.rotationCount,
      nativePatchUnavailable: state.nativePatchUnavailable,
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
        reliability: { webErrorRetries, patchMode },
        auditLogPath: resolvedAuditLogPath,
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
      writeSseEvent(res, {
        type: "error",
        code: "web_bridge_error",
        message: error instanceof Error ? error.message : String(error),
        param: null,
        sequence_number: started.nextSequence,
      });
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
  const browser = new ChatGPTBrowser();
  const configuredAuditPath = process.env.BRIDGE_AUDIT_LOG;
  const auditLogPath =
    configuredAuditPath?.toLowerCase() === "off"
      ? null
      : configuredAuditPath ?? path.resolve(".runtime", "bridge-logs", "requests.jsonl");
  const server = createBridgeServer({ browser, auditLogPath });

  server.listen(port, host, () => {
    console.log(`[bridge] listening on http://${host}:${port}`);
    console.log("[bridge] a browser will open; sign in to ChatGPT there once if needed");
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
