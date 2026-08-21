import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_BIN = path.join(ROOT, "node_modules", "chrome-devtools-mcp", "build", "src", "bin", "chrome-devtools-mcp.js");

function delay(milliseconds, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function chromeConnectionArgs() {
  const browserUrl = process.env.CHROME_DEVTOOLS_BROWSER_URL;
  if (browserUrl) return ["--browserUrl", browserUrl];
  const configured = process.env.CHROME_DEVTOOLS_WS_ENDPOINT;
  if (configured) return ["--wsEndpoint", configured];
  const activePort = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data", "DevToolsActivePort")
    : null;
  if (activePort && existsSync(activePort)) {
    const [port, browserPath] = readFileSync(activePort, "utf8").trim().split(/\r?\n/);
    if (/^\d+$/.test(port) && browserPath?.startsWith("/")) {
      return ["--wsEndpoint", `ws://127.0.0.1:${port}${browserPath}`];
    }
  }
  return ["--autoConnect"];
}

function resultText(result) {
  return (result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

export function parsePages(text) {
  const pages = [];
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s*:\s*(.*)$/);
    if (!match) continue;
    const direct = match[2].match(/^(https?:\/\/\S+)/);
    const titled = match[2].match(/\((https?:\/\/[^)]+)\)(?:\s*\[selected\])?$/);
    const url = (direct?.[1] ?? titled?.[1])?.replace(/\s*\[selected\].*$/, "");
    if (url) pages.push({ id: Number(match[1]), url });
  }
  return pages;
}

function samePageUrl(left, right) {
  if (!left || !right) return false;
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.origin === b.origin && a.pathname.replace(/\/$/, "") === b.pathname.replace(/\/$/, "");
  } catch {
    return String(left) === String(right);
  }
}

export function conversationIdFromUrl(value) {
  if (!value) return null;
  try {
    const parsed = new URL(String(value), "https://chatgpt.com/");
    const match = parsed.pathname.match(/^\/c\/([^/?#]+)/i);
    return match?.[1] ? decodeURIComponent(match[1]).toLowerCase() : null;
  } catch {
    const match = String(value).match(/(?:^|\/)c\/([^/?#]+)/i);
    return match?.[1] ? match[1].toLowerCase() : null;
  }
}

function sameConversation(left, right) {
  const leftId = conversationIdFromUrl(left);
  const rightId = conversationIdFromUrl(right);
  return Boolean(leftId && rightId && leftId === rightId);
}

export function parseEvaluation(text) {
  const source = String(text ?? "");
  const fenced = source.match(/```json\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim();
  if (candidate) {
    try { return JSON.parse(candidate); } catch {}
  }
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try { return JSON.parse(lines[index]); } catch {}
  }
  return source.trim();
}

export function parseComposerUid(snapshot) {
  const lines = String(snapshot ?? "").split(/\r?\n/);
  const textboxes = lines.flatMap((line) => {
    const match = line.match(/\buid=([^\s]+)\s+textbox\b(.*)$/i);
    return match ? [{ uid: match[1], description: match[2] }] : [];
  });
  const preferred = textboxes.findLast(({ description }) => /chat with chatgpt|message|ask anything|prompt/i.test(description));
  const multiline = textboxes.findLast(({ description }) => /multiline/i.test(description));
  return preferred?.uid ?? multiline?.uid ?? textboxes.at(-1)?.uid ?? null;
}

export function parseSendButtonUid(snapshot) {
  const lines = String(snapshot ?? "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = lines[index].match(/\buid=([^\s]+)\s+button\s+"([^"]+)"/i);
    if (match && /send(?: prompt| message)?|submit|发送|提交/i.test(match[2]) && !/disabled/i.test(lines[index])) return match[1];
  }
  return null;
}

export function parseConversationLinkUid(snapshot, conversationUrl) {
  const expectedId = conversationIdFromUrl(conversationUrl);
  if (!expectedId) return null;
  for (const line of String(snapshot ?? "").split(/\r?\n/)) {
    const link = line.match(/\buid=([^\s]+)\s+link\b/i);
    const url = line.match(/\burl="([^"]+)"/i);
    if (link && url && conversationIdFromUrl(url[1]) === expectedId) return link[1];
  }
  return null;
}

export function parseOpenSidebarButtonUid(snapshot) {
  for (const line of String(snapshot ?? "").split(/\r?\n/)) {
    const match = line.match(/\buid=([^\s]+)\s+button\s+"([^"]+)"/i);
    if (match && /open sidebar|show sidebar|expand sidebar|打开侧边栏|展开侧边栏/i.test(match[2])) return match[1];
  }
  return null;
}

export function splitTextChunks(text, maxCharacters = 2000) {
  const limit = Number.isFinite(Number(maxCharacters)) && Number(maxCharacters) > 0
    ? Math.floor(Number(maxCharacters))
    : 2000;
  const chunks = [];
  let chunk = "";
  for (const character of String(text ?? "")) {
    if (chunk.length + character.length > limit && chunk) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function looksCompleteStructuredOutput(text) {
  const value = String(text ?? "").replace(/^\s*(?:YAML|JSON)\s*/i, "").trim();
  if (!value) return false;
  if (/^\{[\s\S]*\}$/.test(value)) {
    try {
      const parsed = JSON.parse(value);
      return ["final", "function_call", "tool_call", "custom_tool_call"].includes(parsed?.type ?? parsed?.kind);
    } catch {}
  }
  if (/^type:\s*final\b/im.test(value)) {
    const match = value.match(/^text:\s*(?:\|-)?\s*([\s\S]*)$/im);
    return Boolean(match?.[1]?.trim());
  }
  if (/^type:\s*(?:function_call|tool_call)\b/im.test(value)) {
    return /^name:\s*\S+/im.test(value) && /^arguments:\s*(?:\n[ \t]+\S[\s\S]*|\{[\s\S]*\})/im.test(value);
  }
  if (/^type:\s*custom_tool_call\b/im.test(value)) {
    const name = value.match(/^name:\s*(\S+)/im)?.[1];
    const hasInput = /^input:\s*(?:\|-)?\s*\n[ \t]+\S/im.test(value);
    if (!name || !hasInput) return false;
    if (name === "apply_patch") {
      return /\*\*\* Begin Patch\b/.test(value) && /\*\*\* End Patch\s*$/.test(value);
    }
    return true;
  }
  return false;
}

export function looksLikeInterimPlaceholder(text) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return /^(?:thinking|working|thinking hard|思考中|正在思考|正在处理)(?:[.…]{0,3})$/i.test(value);
}

export function looksLikeTransientGatewayPage(text) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return [
    /upstream connect error or disconnect\/reset before headers/i,
    /latest reset reason:\s*connection timeout/i,
    /gateway time-?out/i,
    /error reference number:\s*50[234]/i,
    /cloudflare location:/i,
  ].some((pattern) => pattern.test(value));
}

export function looksLikeConversationUnavailablePage(text) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return [
    /conversation (?:was )?(?:not found|deleted|unavailable)/i,
    /unable to load conversation/i,
    /you (?:do not|don\u2019t|don't) have access to this conversation/i,
  ].some((pattern) => pattern.test(value));
}

export function isConversationUnavailableAtRoute(expectedUrl, currentUrl, { hasEditor = false, errorText = "" } = {}) {
  return !hasEditor && sameConversation(expectedUrl, currentUrl) && looksLikeConversationUnavailablePage(errorText);
}

function conversationUnavailableError(url) {
  const error = new Error(`CHATGPT_CONVERSATION_UNAVAILABLE: ChatGPT reported that the saved conversation cannot be accessed at ${url}.`);
  error.code = "CHATGPT_CONVERSATION_UNAVAILABLE";
  return error;
}

function retryDelays(value, fallback = [30_000, 120_000, 180_000]) {
  const parsed = String(value ?? "")
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item) && item >= 0);
  return parsed.length ? parsed : fallback;
}

function isRecoverablePageError(error) {
  return /selected page has been closed|target closed|session closed|no page selected|detached|disconnected|execution context was destroyed|cannot find context with specified id|inspected target navigated or closed|frame was detached|extension rpc ['"](?:send|attach|detach)['"] timed out|protocol error \(runtime\.(?:evaluate|callfunctionon)\).*timed out/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

function conversationErrorTextBrowserSource() {
  return `
    const main = document.querySelector("main, [role='main']");
    const visible = node => Boolean(node) && node.offsetParent !== null;
    const explicitConversationErrors = main
      ? [...main.querySelectorAll("[role='alert'], [data-testid*='error'], [class*='error']")]
          .filter(visible)
          .map(node => node.innerText?.trim() || "")
          .filter(Boolean)
      : [];
    const mainText = main?.innerText?.trim() || "";
    const conversationErrorText = explicitConversationErrors.join("\\n") || (mainText.length <= 600 ? mainText : "");
  `;
}

export class ChromeMcpBrowser {
  constructor(options = {}) {
    this.laneId = options.laneId ?? "browser-1";
    this.existingPageOffset = Math.max(0, Number(options.existingPageOffset ?? 0));
    this.baseUrl = options.baseUrl ?? process.env.CHATGPT_WEB_URL ?? "https://chatgpt.com/";
    this.requireExisting = options.requireExisting ?? process.env.CHATGPT_REQUIRE_EXISTING_TAB === "1";
    this.answerTimeoutMs = options.answerTimeoutMs ?? 10 * 60 * 1000;
    this.callTimeoutMs = Math.max(60_000, Number(options.callTimeoutMs ?? process.env.CHROME_MCP_CALL_TIMEOUT_MS ?? 180_000));
    this.inputChunkChars = options.inputChunkChars ?? Number(process.env.BRIDGE_INPUT_CHUNK_CHARS ?? 2000);
    this.staleReloadMs = options.staleReloadMs ?? Number(process.env.BRIDGE_STALE_RELOAD_MS ?? 180_000);
    this.interimRefreshMs = options.interimRefreshMs ?? Number(process.env.BRIDGE_INTERIM_REFRESH_MS ?? 180_000);
    this.interimFailureMs = options.interimFailureMs ?? Number(process.env.BRIDGE_INTERIM_FAILURE_MS ?? 300_000);
    this.startupReadyTimeoutMs = options.startupReadyTimeoutMs ?? Number(process.env.BRIDGE_LANE_READY_TIMEOUT_MS ?? 30_000);
    this.gatewayRetryDelaysMs = options.gatewayRetryDelaysMs ?? retryDelays(process.env.BRIDGE_GATEWAY_RETRY_DELAYS_MS);
    this.structuredForceStopMs = options.structuredForceStopMs ?? Number(process.env.BRIDGE_STRUCTURED_FORCE_STOP_MS ?? 15_000);
    this.sidebarScrollAttempts = Math.max(1, Number(options.sidebarScrollAttempts ?? process.env.BRIDGE_SIDEBAR_SCROLL_ATTEMPTS ?? 20));
    this.sidebarScrollDelayMs = Math.max(0, Number(options.sidebarScrollDelayMs ?? process.env.BRIDGE_SIDEBAR_SCROLL_DELAY_MS ?? 350));
    this.conversationRestoreTimeoutMs = Math.max(1_000, Number(options.conversationRestoreTimeoutMs ?? process.env.BRIDGE_CONVERSATION_RESTORE_TIMEOUT_MS ?? 20_000));
    this.transportRecoveryRetries = Math.max(0, Number(options.transportRecoveryRetries ?? process.env.BRIDGE_TRANSPORT_RECOVERY_RETRIES ?? 2));
    this.client = null;
    this.transport = null;
    this.pageId = null;
    this.url = null;
    this.startedAt = null;
    this.startCount = 0;
    this.newChatCount = 0;
    this.conversationSwitchCount = 0;
    this.sidebarConversationSwitchCount = 0;
    this.directConversationSwitchCount = 0;
    this.gatewayRecoveryCount = 0;
  }

  async call(name, args = {}) {
    let result;
    try {
      result = await this.client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: this.callTimeoutMs },
      );
    } catch (error) {
      throw new Error(`Chrome DevTools MCP ${name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (result?.isError) throw new Error(resultText(result) || `${name} failed.`);
    return resultText(result);
  }

  async start(preferredUrl = null) {
    if (this.client) return;
    this.client = new Client({ name: `chatgpt-web-bridge-${this.laneId}`, version: "0.2.0" });
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_BIN, ...chromeConnectionArgs(), "--categoryPerformance=false", "--categoryNetwork=false", "--performanceCrux=false", "--usageStatistics=false"],
      stderr: "ignore",
    });
    try {
      await this.client.connect(this.transport);
      const listed = await this.call("list_pages");
      const pages = parsePages(listed);
      const chatGptPages = pages.filter((page) => /^https:\/\/(?:www\.)?chatgpt\.com\//i.test(page.url));
      const existing =
        chatGptPages.find((page) => samePageUrl(page.url, preferredUrl)) ??
        chatGptPages.at(-(this.existingPageOffset + 1));
      if (existing) {
        this.pageId = existing.id;
        this.url = existing.url;
        await this.call("select_page", { pageId: existing.id, bringToFront: false });
      } else if (this.requireExisting) {
        throw new Error("No existing ChatGPT tab was found in the connected Chrome profile.");
      } else {
        const beforeIds = new Set(pages.map((page) => page.id));
        await this.call("new_page", {
          url: this.baseUrl,
          background: this.existingPageOffset > 0,
          timeout: 60_000,
        });
        const refreshed = parsePages(await this.call("list_pages"));
        const created = refreshed.findLast((page) =>
          !beforeIds.has(page.id) && /^https:\/\/(?:www\.)?chatgpt\.com\//i.test(page.url)
        ) ?? refreshed.findLast((page) => /^https:\/\/(?:www\.)?chatgpt\.com\//i.test(page.url));
        if (!created) throw new Error("Chrome DevTools MCP could not open a ChatGPT tab.");
        this.pageId = created.id;
        this.url = created.url;
        await this.call("select_page", { pageId: created.id, bringToFront: false });
      }
      this.startedAt = new Date().toISOString();
      this.startCount += 1;
      const readyDeadline = Date.now() + this.startupReadyTimeoutMs;
      let status = await this.status();
      while (status === "login_required" && Date.now() < readyDeadline) {
        await delay(500);
        status = await this.status();
      }
      if (status !== "ready") {
        throw new Error(
          `Browser lane ${this.laneId} did not become ready within ${this.startupReadyTimeoutMs} ms (status: ${status}).`,
        );
      }
    } catch (error) {
      await this.close().catch(() => {});
      throw new Error(`Unable to attach to existing Chrome. Enable remote debugging at chrome://inspect/#remote-debugging and allow the connection. ${error.message}`);
    }
  }

  async reconnect(preferredUrl) {
    await this.close().catch(() => {});
    await this.start(preferredUrl);
  }

  async ensureSelectedPage(preferredUrl = null) {
    await this.start(preferredUrl);
    const pages = parsePages(await this.call("list_pages"));
    let selected = pages.find((page) => page.id === this.pageId);
    if (!selected && preferredUrl) {
      selected = pages.find((page) => samePageUrl(page.url, preferredUrl));
    }
    if (!selected) {
      throw new Error(
        `The pinned page for ${this.laneId} is unavailable; reconnect this lane before continuing.`,
      );
    }
    this.pageId = selected.id;
    this.url = selected.url;
    await this.call("select_page", { pageId: selected.id, bringToFront: false });
    return selected;
  }

  async close() {
    await this.transport?.close().catch(() => {});
    this.client = null;
    this.transport = null;
    this.pageId = null;
    this.url = null;
  }

  async evaluate(fn) {
    const text = await this.call("evaluate_script", { function: fn });
    return parseEvaluation(text);
  }

  async evaluateWithPageRecovery(fn, preferredUrl = null, attempts = 12) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.evaluate(fn);
      } catch (error) {
        lastError = error;
        if (!isRecoverablePageError(error) || attempt === attempts - 1) throw error;
        await delay(250);
        await this.ensureSelectedPage(preferredUrl).catch(() => {});
      }
    }
    throw lastError;
  }

  async conversationPageState(conversationUrl) {
    const state = await this.evaluateWithPageRecovery(`() => {
      const editor = [...document.querySelectorAll("#prompt-textarea, textarea[data-id='root'], div[contenteditable='true'][data-lexical-editor='true'], div.ProseMirror[contenteditable='true'], textarea[placeholder]")]
        .find(node => node.offsetParent !== null && !node.disabled);
      ${conversationErrorTextBrowserSource()}
      return { url: location.href, hasEditor: Boolean(editor), conversationErrorText };
    }`, conversationUrl);
    return {
      ...state,
      routeMatches: sameConversation(conversationUrl, state?.url),
      conversationUnavailable: isConversationUnavailableAtRoute(conversationUrl, state?.url, {
        hasEditor: state?.hasEditor,
        errorText: state?.conversationErrorText,
      }),
    };
  }

  async waitForConversationReady(conversationUrl) {
    const deadline = Date.now() + this.conversationRestoreTimeoutMs;
    let lastState = { url: this.url, hasEditor: false, routeMatches: sameConversation(conversationUrl, this.url), conversationUnavailable: false };
    do {
      lastState = await this.conversationPageState(conversationUrl);
      this.url = lastState?.url ?? this.url;
      if (lastState.conversationUnavailable || (lastState.routeMatches && lastState.hasEditor)) return lastState;
      if (Date.now() < deadline) await delay(250);
    } while (Date.now() < deadline);
    return lastState;
  }

  async openSidebarIfCollapsed() {
    const snapshot = await this.call("take_snapshot", { verbose: false });
    const openButtonUid = parseOpenSidebarButtonUid(snapshot);
    if (openButtonUid) {
      await this.call("click", { uid: openButtonUid, includeSnapshot: false });
      if (this.sidebarScrollDelayMs) await delay(this.sidebarScrollDelayMs);
      return true;
    }
    const result = await this.evaluate(`() => {
      const button = [...document.querySelectorAll("button")].find(node => {
        if (node.offsetParent === null || node.disabled) return false;
        const label = ((node.getAttribute("aria-label") || "") + " " + (node.innerText || "")).trim();
        return /open sidebar|show sidebar|expand sidebar|打开侧边栏|展开侧边栏/i.test(label);
      });
      button?.click();
      return { opened: Boolean(button), url: location.href };
    }`);
    if (result?.opened && this.sidebarScrollDelayMs) await delay(this.sidebarScrollDelayMs);
    return Boolean(result?.opened);
  }

  async probeSidebarConversation(conversationUrl, mode = "check") {
    const expectedId = conversationIdFromUrl(conversationUrl);
    if (!expectedId) return { found: false, canScroll: false };
    return this.evaluate(`() => {
      const expectedId = ${JSON.stringify(expectedId)};
      const conversationId = value => {
        try {
          return new URL(value, location.href).pathname.match(/^\\/c\\/([^/?#]+)/i)?.[1]?.toLowerCase() || null;
        } catch {
          return null;
        }
      };
      const visible = node => Boolean(node) && node.offsetParent !== null;
      const allConversationAnchors = [...document.querySelectorAll("a[href]")]
        .filter(anchor => conversationId(anchor.href));
      const sidebarHosts = [...document.querySelectorAll("nav, aside, [data-testid*='sidebar'], [aria-label*='history' i], [aria-label*='聊天' i]")]
        .filter(visible);
      const sidebarAnchors = allConversationAnchors.filter(anchor =>
        sidebarHosts.some(host => host.contains(anchor))
      );
      const anchors = sidebarAnchors.length ? sidebarAnchors : allConversationAnchors;
      const target = anchors.find(anchor => conversationId(anchor.href) === expectedId);
      if (target) {
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
        return {
          found: true,
          href: target.href,
          title: target.getAttribute("aria-label") || target.getAttribute("title") || target.innerText?.trim() || "",
          url: location.href,
        };
      }

      const scrollCandidates = [];
      for (const anchor of anchors) {
        for (let node = anchor.parentElement; node && node !== document.body; node = node.parentElement) {
          if (node.scrollHeight > node.clientHeight + 8) scrollCandidates.push(node);
        }
      }
      for (const host of sidebarHosts) {
        if (host.scrollHeight > host.clientHeight + 8) scrollCandidates.push(host);
        for (const node of host.querySelectorAll("*")) {
          if (node.scrollHeight > node.clientHeight + 8) scrollCandidates.push(node);
        }
      }
      const uniqueCandidates = [...new Set(scrollCandidates)].filter(visible);
      const scroller = uniqueCandidates.sort((left, right) =>
        (right.scrollHeight - right.clientHeight) - (left.scrollHeight - left.clientHeight)
      )[0] || null;

      if (${JSON.stringify(mode)} === "restore") {
        const saved = globalThis.__codexBridgeSidebarScroll;
        if (saved?.node?.isConnected) saved.node.scrollTop = saved.top;
        delete globalThis.__codexBridgeSidebarScroll;
        return { found: false, restored: Boolean(saved?.node?.isConnected), url: location.href };
      }
      if (!scroller) return { found: false, canScroll: false, url: location.href };
      if (${JSON.stringify(mode)} === "reset") {
        globalThis.__codexBridgeSidebarScroll = { node: scroller, top: scroller.scrollTop };
        scroller.scrollTop = 0;
        return { found: false, canScroll: true, reset: true, url: location.href };
      }
      if (${JSON.stringify(mode)} === "advance") {
        const before = scroller.scrollTop;
        const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTop = Math.min(maximum, before + Math.max(420, scroller.clientHeight * 0.85));
        return {
          found: false,
          canScroll: maximum > 0,
          didScroll: scroller.scrollTop > before + 1,
          atEnd: scroller.scrollTop >= maximum - 1,
          url: location.href,
        };
      }
      return { found: false, canScroll: true, url: location.href };
    }`);
  }

  async clickSidebarConversation(conversationUrl) {
    if (this.sidebarScrollDelayMs) await delay(Math.min(150, this.sidebarScrollDelayMs));
    const snapshot = await this.call("take_snapshot", { verbose: false });
    const uid = parseConversationLinkUid(snapshot, conversationUrl);
    let clicked = false;
    if (uid) {
      try {
        await this.call("click", { uid, includeSnapshot: false });
        clicked = true;
      } catch {}
    }
    if (!clicked) {
      const expectedId = conversationIdFromUrl(conversationUrl);
      const result = await this.evaluate(`() => {
        const expectedId = ${JSON.stringify(expectedId)};
        const anchor = [...document.querySelectorAll("a[href]")].find(node => {
          try { return new URL(node.href, location.href).pathname.match(/^\\/c\\/([^/?#]+)/i)?.[1]?.toLowerCase() === expectedId; }
          catch { return false; }
        });
        anchor?.click();
        return { clicked: Boolean(anchor), url: location.href };
      }`);
      clicked = Boolean(result?.clicked);
    }
    if (!clicked) return false;
    const state = await this.waitForConversationReady(conversationUrl);
    if (state.conversationUnavailable) throw conversationUnavailableError(state.url);
    return Boolean(state.routeMatches);
  }

  async restoreConversationFromSidebar(conversationUrl) {
    if (!conversationIdFromUrl(conversationUrl)) return false;
    await this.openSidebarIfCollapsed();
    let state = await this.probeSidebarConversation(conversationUrl, "check");
    if (state?.found) return this.clickSidebarConversation(conversationUrl);

    await this.probeSidebarConversation(conversationUrl, "reset");
    if (this.sidebarScrollDelayMs) await delay(this.sidebarScrollDelayMs);
    for (let attempt = 0; attempt <= this.sidebarScrollAttempts; attempt += 1) {
      state = await this.probeSidebarConversation(conversationUrl, "check");
      if (state?.found) return this.clickSidebarConversation(conversationUrl);
      if (attempt === this.sidebarScrollAttempts) break;
      const advanced = await this.probeSidebarConversation(conversationUrl, "advance");
      if (!advanced?.canScroll || !advanced?.didScroll) break;
      if (this.sidebarScrollDelayMs) await delay(this.sidebarScrollDelayMs);
    }
    await this.probeSidebarConversation(conversationUrl, "restore").catch(() => {});
    return false;
  }

  async status() {
    if (!this.client) return "not_started";
    try {
      const value = await this.evaluate(`() => ({ url: location.href, ready: Boolean(document.querySelector("#prompt-textarea, textarea[data-id='root'], div[contenteditable='true'][data-lexical-editor='true']")) })`);
      this.url = value?.url ?? this.url;
      return value?.ready ? "ready" : "login_required";
    } catch {
      return "disconnected";
    }
  }

  currentUrl() {
    return this.url;
  }

  async debugState() {
    const status = await this.status();
    let composer = null;
    try {
      composer = await this.evaluate(`() => {
        const visible = node => node.offsetParent !== null && !node.disabled;
        const buttons = [...document.querySelectorAll("button")].filter(visible);
        const stop = buttons.find(node => /stop answering|stop streaming|stop generating|停止/i.test((node.getAttribute("aria-label") || "") + " " + (node.innerText || "")) || node.getAttribute("data-testid") === "stop-button");
        const voice = buttons.find(node => /start voice|voice mode|开始.*语音|语音模式/i.test((node.getAttribute("aria-label") || "") + " " + (node.innerText || "")) || /^(?:composer-speech-button|voice-mode-button)$/i.test(node.getAttribute("data-testid") || ""));
        return {
          stopVisible: Boolean(stop),
          voiceVisible: Boolean(voice),
          relevantButtons: buttons.map(node => ({
            label: node.getAttribute("aria-label") || node.innerText?.trim() || "",
            testId: node.getAttribute("data-testid") || "",
          })).filter(item => /send|stop|voice|发送|停止|语音/i.test(item.label + " " + item.testId)).slice(-12),
        };
      }`);
    } catch {}
    return {
      mode: "existing-chrome-mcp",
      laneId: this.laneId,
      existingPageOffset: this.existingPageOffset,
      status,
      url: this.url,
      pageId: this.pageId,
      composer,
      startedAt: this.startedAt,
      startCount: this.startCount,
      newChatCount: this.newChatCount,
      conversationSwitchCount: this.conversationSwitchCount,
      sidebarConversationSwitchCount: this.sidebarConversationSwitchCount,
      directConversationSwitchCount: this.directConversationSwitchCount,
      gatewayRecoveryCount: this.gatewayRecoveryCount,
    };
  }

  async navigate(url) {
    await this.call("navigate_page", { type: "url", url, timeout: 60_000 });
    this.url = url;
    const state = await this.evaluateWithPageRecovery(`() => ({ url: location.href })`, url);
    this.url = state?.url ?? this.url;
    return this.url;
  }

  async selectConversationOnce({ newChat = true, conversationUrl } = {}) {
    if (newChat) {
      this.newChatCount += 1;
      if (!samePageUrl(this.url, this.baseUrl)) await this.navigate(this.baseUrl);
      return;
    }
    if (!conversationUrl || sameConversation(this.url, conversationUrl)) return;

    if (await this.restoreConversationFromSidebar(conversationUrl)) {
      this.conversationSwitchCount += 1;
      this.sidebarConversationSwitchCount += 1;
      return;
    }

    await this.navigate(conversationUrl);
    const state = await this.waitForConversationReady(conversationUrl);
    if (state.conversationUnavailable) throw conversationUnavailableError(state.url);
    if (!state.routeMatches) {
      const error = new Error(`CHATGPT_CONVERSATION_RESTORE_FAILED: ChatGPT did not remain on the saved conversation ${conversationUrl}; current page is ${state.url ?? this.url}.`);
      error.code = "CHATGPT_CONVERSATION_RESTORE_FAILED";
      throw error;
    }
    this.conversationSwitchCount += 1;
    this.directConversationSwitchCount += 1;
  }

  async selectConversation(options = {}) {
    try {
      return await this.selectConversationOnce(options);
    } catch (error) {
      if (!isRecoverablePageError(error)) throw error;
      const preferredUrl = options.newChat === false ? options.conversationUrl : this.baseUrl;
      await this.reconnect(preferredUrl);
      return this.selectConversationOnce(options);
    }
  }

  async stopActiveGeneration() {
    try {
      await this.evaluate(`() => {
        const selector = "button[data-testid='stop-button'], button[aria-label='Stop answering'], button[aria-label='Stop streaming'], button[aria-label='Stop generating'], button[aria-label*='停止']";
        const button = [...document.querySelectorAll(selector)].find(node => node.offsetParent !== null);
        if (button) button.click();
        return { stopped: Boolean(button), url: location.href };
      }`);
    } catch {}
  }

  async reloadCurrentPage() {
    await this.call("navigate_page", { type: "reload", ignoreCache: false, timeout: 60_000 });
  }

  async latestAssistantCitations() {
    return this.evaluate(`() => {
      const assistantSelector = "[data-message-author-role='assistant'], article[data-turn='assistant'], [data-testid^='conversation-turn-'] .markdown";
      const node = [...document.querySelectorAll(assistantSelector)].at(-1);
      if (!node) return [];
      const seen = new Set();
      return [...node.querySelectorAll("a[href]")].flatMap(anchor => {
        try {
          const parsed = new URL(anchor.href, location.href);
          if (!["http:", "https:"].includes(parsed.protocol)) return [];
          if (parsed.hostname === "chatgpt.com" && /^\\/c\\//.test(parsed.pathname)) return [];
          parsed.searchParams.delete("utm_source");
          const url = parsed.toString();
          if (seen.has(url)) return [];
          seen.add(url);
          return [{
            type: "url_citation",
            url,
            title: anchor.getAttribute("aria-label") || anchor.getAttribute("title") || anchor.textContent?.trim() || parsed.hostname,
            start_index: 0,
            end_index: 0,
          }];
        } catch {
          return [];
        }
      });
    }`);
  }

  async ask(prompt, {
    signal,
    newChat = true,
    conversationUrl,
    gatewayRetries = 0,
    expectStructuredOutput,
  } = {}) {
    if (signal?.aborted) throw signal.reason;
    const structuredOutputRequired = expectStructuredOutput ?? (
      prompt.includes("[AVAILABLE TOOLS]") ||
      prompt.includes("fenced YAML response protocol already established") ||
      prompt.includes("[UPDATED TOOL PROTOCOL]")
    );
    await this.start(newChat ? null : conversationUrl);
    try {
      await this.ensureSelectedPage(newChat ? null : conversationUrl);
    } catch (error) {
      if (!isRecoverablePageError(error) && !/pinned page/i.test(error.message)) throw error;
      await this.reconnect(newChat ? this.baseUrl : conversationUrl);
      await this.ensureSelectedPage(newChat ? null : conversationUrl);
    }
    if (await this.status() === "disconnected") {
      await this.reconnect(newChat ? this.baseUrl : conversationUrl);
    }
    await this.selectConversation({ newChat, conversationUrl });
    const promptSelector = "#prompt-textarea, textarea[data-id='root'], div[contenteditable='true'][data-lexical-editor='true'], div.ProseMirror[contenteditable='true'], textarea[placeholder]";
    const gatewayRecoveryBudget = this.gatewayRetryDelaysMs.reduce((sum, value) => sum + value, 0);
    const editorDeadline = Date.now() + Math.max(60_000, Math.min(this.answerTimeoutMs, gatewayRecoveryBudget + 60_000));
    const editorWaitStartedAt = Date.now();
    let editorReady = false;
    let editorReloaded = false;
    let gatewayReloads = gatewayRetries;
    while (!editorReady && Date.now() < editorDeadline) {
      const check = await this.evaluateWithPageRecovery(`() => {
        const editor = [...document.querySelectorAll(${JSON.stringify(promptSelector)})]
          .find(node => node.offsetParent !== null && !node.disabled);
        const stopSelector = "button[data-testid='stop-button'], button[aria-label='Stop answering'], button[aria-label='Stop streaming'], button[aria-label='Stop generating'], button[aria-label*='停止']";
        const generating = [...document.querySelectorAll(stopSelector)].some(node => node.offsetParent !== null);
        const pageText = ((document.title || "") + "\\n" + (document.body?.innerText || "")).toLowerCase();
        const gatewayError = !editor && [
          "upstream connect error or disconnect/reset before headers",
          "latest reset reason: connection timeout",
          "gateway time-out",
          "gateway timeout",
          "error reference number: 502",
          "error reference number: 503",
          "error reference number: 504",
          "cloudflare location:",
        ].some(marker => pageText.includes(marker));
        const conversationUnavailable = !editor && [
          "conversation not found",
          "conversation was deleted",
          "conversation unavailable",
          "unable to load conversation",
          "you do not have access to this conversation",
          "you don't have access to this conversation",
          "you don\u2019t have access to this conversation",
        ].some(marker => pageText.includes(marker));
        ${conversationErrorTextBrowserSource()}
        return { ready: Boolean(editor) && !generating, hasEditor: Boolean(editor), generating, gatewayError, conversationErrorText, url: location.href };
      }`, conversationUrl);
      editorReady = Boolean(check?.ready);
      this.url = check?.url ?? this.url;
      if (isConversationUnavailableAtRoute(conversationUrl, this.url, {
        hasEditor: check?.hasEditor,
        errorText: check?.conversationErrorText,
      })) throw conversationUnavailableError(this.url);
      if (check?.gatewayError) {
        if (gatewayReloads >= this.gatewayRetryDelaysMs.length) {
          throw new Error(`ChatGPT gateway remained unavailable after ${gatewayReloads} same-conversation recovery attempts at ${this.url}.`);
        }
        this.gatewayRecoveryCount += 1;
        const waitMs = this.gatewayRetryDelaysMs[gatewayReloads];
        gatewayReloads += 1;
        await delay(waitMs, signal);
        await this.reloadCurrentPage();
        await delay(1500, signal);
        continue;
      }
      if (!editorReady && check?.hasEditor && check?.generating && !editorReloaded && Date.now() - editorWaitStartedAt >= this.staleReloadMs) {
        editorReloaded = true;
        await this.reloadCurrentPage();
        await delay(1500);
        continue;
      }
      if (!editorReady) await delay(500, signal);
    }
    if (!editorReady) throw new Error(`ChatGPT prompt box did not become idle after waiting at ${this.url}; sign in or refresh the page.`);

    const submitted = await this.evaluate(`() => {
      const assistantSelector = "[data-message-author-role='assistant'], article[data-turn='assistant'], [data-testid^='conversation-turn-'] .markdown";
      const before = [...document.querySelectorAll(assistantSelector)];
      const beforeCount = before.length;
      const beforeText = before.at(-1)?.innerText?.trim() || "";
      return { beforeCount, beforeText, url: location.href };
    }`);

    const composerSnapshot = await this.call("take_snapshot", { verbose: false });
    const composerUid = parseComposerUid(composerSnapshot);
    if (!composerUid) throw new Error("ChatGPT composer was visible in the DOM but absent from the DevTools accessibility snapshot.");
    const reset = await this.evaluate(`() => {
      const editor = [...document.querySelectorAll(${JSON.stringify(promptSelector)})]
        .find(node => node.offsetParent !== null && !node.disabled);
      editor?.focus();
      if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editor), "value")?.set;
        setter ? setter.call(editor, "") : editor.value = "";
      } else if (editor) {
        editor.textContent = "";
      }
      globalThis.__codexBridgePromptText = "";
      return {
        focused: document.activeElement === editor,
        prepared: Boolean(editor) && (editor.value ?? editor.innerText ?? "") === "",
        tag: editor?.tagName || null,
        valueLength: (editor?.value ?? editor?.innerText ?? "").length,
        expectedLength: 0,
        url: location.href,
      };
    }`);
    if (!reset?.prepared) throw new Error(`ChatGPT composer ${composerUid} could not be reset for keyboard input: ${JSON.stringify(reset)}.`);

    let expectedLength = 0;
    for (const chunk of splitTextChunks(prompt, this.inputChunkChars)) {
      expectedLength += chunk.length;
      const appended = await this.evaluate(`() => {
        const chunk = ${JSON.stringify(chunk)};
        const editor = [...document.querySelectorAll(${JSON.stringify(promptSelector)})]
          .find(node => node.offsetParent !== null && !node.disabled);
        if (!editor) return { appended: false, valueLength: -1, url: location.href };
        const next = String(globalThis.__codexBridgePromptText ?? "") + chunk;
        globalThis.__codexBridgePromptText = next;
        if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editor), "value")?.set;
          setter ? setter.call(editor, next) : editor.value = next;
        } else {
          editor.textContent = next;
        }
        editor.focus();
        return { appended: true, valueLength: (editor.value ?? editor.innerText ?? "").length, url: location.href };
      }`);
      if (!appended?.appended || appended.valueLength !== expectedLength) {
        throw new Error(`ChatGPT composer ${composerUid} stopped accepting a long prompt at ${appended?.valueLength ?? -1}/${expectedLength} characters.`);
      }
    }
    await this.call("press_key", { key: "End", includeSnapshot: false });
    await this.call("type_text", { text: " " });
    await this.call("press_key", { key: "Backspace", includeSnapshot: false });
    let sendButtonUid = null;
    const sendDeadline = Date.now() + 5_000;
    while (!sendButtonUid && Date.now() < sendDeadline) {
      const readySnapshot = await this.call("take_snapshot", { verbose: false });
      sendButtonUid = parseSendButtonUid(readySnapshot);
      if (!sendButtonUid) await delay(250, signal);
    }
    if (!sendButtonUid) throw new Error("ChatGPT did not enable its send button after receiving a trusted keyboard input event.");
    await this.call("press_key", { key: "Enter", includeSnapshot: false });

    const deadline = Date.now() + this.answerTimeoutMs;
    let lastText = "";
    let stableSince = 0;
    let sawNew = false;
    let lastProgressAt = Date.now();
    let reloadCount = 0;
    let transportRecoveryCount = 0;
    let interimReloadedAt = 0;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await this.stopActiveGeneration();
        throw signal.reason;
      }
      let snapshot;
      try {
        snapshot = await this.evaluate(`() => {
          const assistantSelector = "[data-message-author-role='assistant'], article[data-turn='assistant'], [data-testid^='conversation-turn-'] .markdown";
          const stopSelector = "button[data-testid='stop-button'], button[aria-label='Stop answering'], button[aria-label='Stop streaming'], button[aria-label='Stop generating'], button[aria-label*='停止']";
          const nodes = [...document.querySelectorAll(assistantSelector)];
          const text = nodes.at(-1)?.innerText?.trim() || "";
          const generating = [...document.querySelectorAll(stopSelector)].some(node => node.offsetParent !== null);
          const alert = [...document.querySelectorAll("[role='alert'], [data-testid='conversation-turn-error']")].find(node => node.offsetParent !== null)?.innerText?.trim() || "";
          const editor = [...document.querySelectorAll(${JSON.stringify(promptSelector)})]
            .find(node => node.offsetParent !== null && !node.disabled);
          const voiceButton = [...document.querySelectorAll("button")].find(node => {
            if (node.offsetParent === null || node.disabled) return false;
            const label = ((node.getAttribute("aria-label") || "") + " " + (node.innerText || "")).trim();
            const testId = node.getAttribute("data-testid") || "";
            return /^(?:composer-speech-button|voice-mode-button)$/i.test(testId) || /start voice|voice mode|开始.*语音|语音模式/i.test(label);
          });
          const pageText = ((document.title || "") + "\\n" + (document.body?.innerText || "")).toLowerCase();
          const gatewayError = !editor && [
            "upstream connect error or disconnect/reset before headers",
            "latest reset reason: connection timeout",
            "gateway time-out",
            "gateway timeout",
            "error reference number: 502",
            "error reference number: 503",
            "error reference number: 504",
            "cloudflare location:",
          ].some(marker => pageText.includes(marker));
          const conversationUnavailable = !editor && [
            "conversation not found",
            "conversation was deleted",
            "conversation unavailable",
            "unable to load conversation",
            "you do not have access to this conversation",
            "you don't have access to this conversation",
            "you don\u2019t have access to this conversation",
          ].some(marker => pageText.includes(marker));
          ${conversationErrorTextBrowserSource()}
          return {
            count: nodes.length,
            text,
            generating,
            alert,
            gatewayError,
            conversationErrorText,
            hasEditor: Boolean(editor),
            composerIdle: Boolean(editor) && Boolean(voiceButton) && !generating,
            url: location.href,
          };
        }`);
      } catch (error) {
        if (!isRecoverablePageError(error) || transportRecoveryCount >= this.transportRecoveryRetries) throw error;
        transportRecoveryCount += 1;
        const recoveryUrl = conversationUrl ?? this.url;
        await delay(Math.min(1_000, 250 * transportRecoveryCount), signal);
        await this.reconnect(recoveryUrl);
        if (conversationIdFromUrl(recoveryUrl)) {
          await this.selectConversation({ newChat: false, conversationUrl: recoveryUrl });
        }
        lastProgressAt = Date.now();
        continue;
      }
      this.url = snapshot?.url ?? this.url;
      if (isConversationUnavailableAtRoute(conversationUrl, this.url, {
        hasEditor: snapshot?.hasEditor,
        errorText: snapshot?.conversationErrorText,
      })) throw conversationUnavailableError(this.url);
      if (snapshot?.gatewayError) {
        if (gatewayReloads >= this.gatewayRetryDelaysMs.length) {
          throw new Error(`ChatGPT gateway remained unavailable after ${gatewayReloads} same-conversation recovery attempts at ${this.url}.`);
        }
        this.gatewayRecoveryCount += 1;
        const waitMs = this.gatewayRetryDelaysMs[gatewayReloads];
        gatewayReloads += 1;
        await delay(waitMs, signal);
        await this.reloadCurrentPage();
        lastProgressAt = Date.now();
        await delay(1500, signal);
        continue;
      }
      if (snapshot?.alert && !snapshot.generating) throw new Error(snapshot.alert);
      if (snapshot?.count > submitted.beforeCount || (snapshot?.text && snapshot.text !== submitted.beforeText)) sawNew = true;
      if (snapshot?.text && snapshot.text !== lastText) {
        lastText = snapshot.text;
        stableSince = Date.now();
        lastProgressAt = stableSince;
      }
      const stableForMs = stableSince ? Date.now() - stableSince : 0;
      const stable = stableForMs >= 2500;
      const interimPlaceholder = looksLikeInterimPlaceholder(lastText);
      const structuredComplete = structuredOutputRequired && looksCompleteStructuredOutput(lastText);
      if (structuredComplete && snapshot?.generating && stableForMs >= this.structuredForceStopMs) {
        await this.stopActiveGeneration();
        lastProgressAt = Date.now();
        await delay(750, signal);
        continue;
      }
      const idleFallback =
        !snapshot?.generating &&
        snapshot?.hasEditor &&
        stableForMs >= this.structuredForceStopMs;
      const pageIdle = Boolean(snapshot?.composerIdle || idleFallback);
      if (
        structuredOutputRequired &&
        sawNew &&
        lastText &&
        stable &&
        !interimPlaceholder &&
        pageIdle &&
        !structuredComplete
      ) {
        const copiedText = await this.evaluate(`async () => {
          const assistants = [...document.querySelectorAll("[data-message-author-role='assistant']")];
          const assistant = assistants.at(-1);
          if (!assistant) return "";
          const copyButton = [...assistant.querySelectorAll("button")].reverse().find((button) =>
            /copy/i.test(
              [
                button.getAttribute("aria-label") || "",
                button.getAttribute("title") || "",
                button.innerText || ""
              ].join(" ")
            )
          );
          if (!copyButton) return "";
          copyButton.click();
          await new Promise((resolve) => setTimeout(resolve, 150));
          try {
            return await navigator.clipboard.readText();
          } catch {
            return "";
          }
        }`).catch(() => "");
        if (copiedText && looksCompleteStructuredOutput(copiedText)) {
          return copiedText;
        }
      }
      const completionReady = structuredOutputRequired
        ? structuredComplete && pageIdle
        : pageIdle;
      if (sawNew && lastText && stable && !interimPlaceholder && completionReady) {
        return lastText;
      }
      if (interimPlaceholder && stableForMs >= this.interimRefreshMs && !interimReloadedAt) {
        interimReloadedAt = Date.now();
        await this.reloadCurrentPage();
        lastText = "";
        stableSince = 0;
        sawNew = false;
        lastProgressAt = Date.now();
        await delay(1500, signal);
        continue;
      }
      if (interimReloadedAt && Date.now() - interimReloadedAt >= this.interimFailureMs) {
        throw new Error("ChatGPT remained on an interim Thinking state after one automatic refresh; no final answer was returned.");
      }
      const stableTextStall = lastText && stableSince && Date.now() - stableSince >= this.staleReloadMs;
      const noTextStall = !lastText && Date.now() - lastProgressAt >= this.staleReloadMs;
      if (snapshot?.generating && reloadCount === 0 && (stableTextStall || noTextStall)) {
        reloadCount += 1;
        await this.reloadCurrentPage();
        lastProgressAt = Date.now();
        await delay(1500);
        continue;
      }
      await delay(500);
    }
    const timeoutDiagnostic = await this.evaluate(`() => {
      const assistantSelector = "[data-message-author-role='assistant'], article[data-turn='assistant'], [data-testid^='conversation-turn-'] .markdown";
      const stopSelector = "button[data-testid='stop-button'], button[aria-label='Stop answering'], button[aria-label='Stop streaming'], button[aria-label='Stop generating'], button[aria-label*='停止']";
      const nodes = [...document.querySelectorAll(assistantSelector)];
      const text = nodes.at(-1)?.innerText?.trim() || "";
      const editor = [...document.querySelectorAll("#prompt-textarea, textarea[data-id='root'], div[contenteditable='true'][data-lexical-editor='true']")]
        .find(node => node.offsetParent !== null && !node.disabled);
      const voiceButton = [...document.querySelectorAll("button")]
        .find(node =>
          node.offsetParent !== null &&
          /start voice|voice mode|语音/i.test(
            (node.getAttribute("aria-label") || "") + " " + (node.innerText || "")
          )
        );
      const generating = [...document.querySelectorAll(stopSelector)]
        .some(node => node.offsetParent !== null);
      return {
        count: nodes.length,
        textLength: text.length,
        textTail: text.slice(-300),
        generating,
        hasEditor: Boolean(editor),
        composerIdle: Boolean(editor) && Boolean(voiceButton) && !generating,
        url: location.href,
      };
    }`).catch((error) => ({
      diagnosticError: error instanceof Error ? error.message : String(error),
    }));

    const timeoutState = {
      beforeCount: submitted.beforeCount,
      beforeTextLength: submitted.beforeText?.length ?? 0,
      count: timeoutDiagnostic?.count ?? null,
      textLength: timeoutDiagnostic?.textLength ?? null,
      textTail: timeoutDiagnostic?.textTail ?? "",
      sawNew,
      generating: timeoutDiagnostic?.generating ?? null,
      hasEditor: timeoutDiagnostic?.hasEditor ?? null,
      composerIdle: timeoutDiagnostic?.composerIdle ?? null,
      stableForMs: stableSince ? Date.now() - stableSince : 0,
      structuredComplete: structuredOutputRequired
        ? looksCompleteStructuredOutput(lastText)
        : null,
      interimPlaceholder: looksLikeInterimPlaceholder(lastText),
      url: timeoutDiagnostic?.url ?? this.url,
      diagnosticError: timeoutDiagnostic?.diagnosticError ?? null,
    };
    console.error(
      `[chrome-mcp-browser] assistant detection timeout ${JSON.stringify(timeoutState)}`,
    );
    throw new Error(
      `Timed out before ChatGPT produced a detectable assistant message. Diagnostic: ${JSON.stringify(timeoutState)}`,
    );
 }

  async retryLast({ signal, expectStructuredOutput } = {}) {
    if (signal?.aborted) throw signal.reason;
    await this.ensureSelectedPage(this.url);
    const value = await this.evaluate(`async () => {
      const button = [...document.querySelectorAll("button")].reverse().find(node => /retry|regenerate|try again|重试|重新生成/i.test(node.innerText || node.getAttribute("aria-label") || ""));
      if (!button) throw new Error("No Retry or Regenerate button was found.");
      button.click();
      return { clicked: true };
    }`);
    if (!value?.clicked) throw new Error("Retry click failed.");
    return this.ask("Continue from the retry above. Return only the intended response.", {
      signal,
      newChat: false,
      conversationUrl: this.url,
      expectStructuredOutput,
    });
  }
}
