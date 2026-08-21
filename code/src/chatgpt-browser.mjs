import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { isRetryableWebOutput } from "./tool-protocol.mjs";

const PROMPT_SELECTOR = [
  "#prompt-textarea",
  "textarea[data-id='root']",
  "div[contenteditable='true'][data-lexical-editor='true']",
].join(", ");

const SEND_SELECTOR = [
  "button[data-testid='send-button']",
  "button[aria-label*='Send']",
  "button[aria-label*='发送']",
].join(", ");

const STOP_SELECTOR = [
  "button[data-testid='stop-button']",
  "button[aria-label='Stop streaming']",
  "button[aria-label='Stop generating']",
  "button[aria-label='停止生成']",
  "button[aria-label='停止回答']",
].join(", ");

const RETRY_SELECTOR = [
  "button[data-testid='retry-button']",
  "button[data-testid='regenerate-button']",
  "button[aria-label*='Retry']",
  "button[aria-label*='Regenerate']",
  "button[aria-label*='重试']",
  "button[aria-label*='重新生成']",
  "button:has-text('Try again')",
  "button:has-text('Retry')",
  "button:has-text('Regenerate')",
  "button:has-text('重试')",
  "button:has-text('重新生成')",
].join(", ");

const ASSISTANT_SELECTORS = [
  "[data-message-author-role='assistant']",
  "article[data-turn='assistant']",
  "[data-testid^='conversation-turn-'] .markdown",
];

const ERROR_SELECTORS = [
  "[data-testid='conversation-turn-error']",
  "[data-testid='error-message']",
  "[role='alert']",
];

function createAbortError() {
  const error = new Error("ChatGPT web request was cancelled.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : createAbortError();
}

function waitWithSignal(milliseconds, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, milliseconds));
  throwIfAborted(signal);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function findBrowserExecutable() {
  const candidates = [
    process.env.CHATGPT_BROWSER_EXECUTABLE,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
      : null,
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);

  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export class ChatGPTBrowser {
  constructor(options = {}) {
    this.baseUrl = options.baseUrl ?? process.env.CHATGPT_WEB_URL ?? "https://chatgpt.com/";
    this.profileDir = path.resolve(
      options.profileDir ?? process.env.CHATGPT_PROFILE_DIR ?? "data/chatgpt-profile",
    );
    this.artifactsDir = path.resolve(options.artifactsDir ?? "artifacts");
    this.executablePath = options.executablePath ?? findBrowserExecutable();
    this.headless = options.headless ?? process.env.CHATGPT_HEADLESS === "1";
    this.loginTimeoutMs = options.loginTimeoutMs ?? 5 * 60 * 1000;
    this.answerTimeoutMs = options.answerTimeoutMs ?? 10 * 60 * 1000;
    this.stableForMs = options.stableForMs ?? 2500;
    this.pollMs = options.pollMs ?? 500;
    this.maxPromptChars = options.maxPromptChars ?? 500_000;
    this.context = null;
    this.page = null;
    this.startedAt = null;
    this.startCount = 0;
    this.newChatCount = 0;
    this.conversationSwitchCount = 0;
  }

  async start() {
    if (this.context) return;
    if (!this.executablePath) {
      throw new Error(
        "No Chrome or Edge executable found. Set CHATGPT_BROWSER_EXECUTABLE to its full path.",
      );
    }

    await mkdir(this.profileDir, { recursive: true });
    await mkdir(this.artifactsDir, { recursive: true });

    this.context = await chromium.launchPersistentContext(this.profileDir, {
      executablePath: this.executablePath,
      headless: this.headless,
      viewport: this.headless ? { width: 1440, height: 1000 } : null,
      args: this.headless ? [] : ["--start-maximized"],
    });

    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.page.setDefaultTimeout(30_000);
    await this.page.goto(this.baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    this.startedAt = new Date().toISOString();
    this.startCount += 1;
  }

  async close() {
    if (this.context) await this.context.close();
    this.context = null;
    this.page = null;
    this.startedAt = null;
  }

  async status() {
    if (!this.context || !this.page) return "not_started";
    try {
      const visible = await this.page.locator(PROMPT_SELECTOR).first().isVisible({ timeout: 1000 });
      return visible ? "ready" : "login_required";
    } catch {
      return "login_required";
    }
  }

  async debugState() {
    if (!this.page) {
      return {
        status: "not_started",
        url: null,
        title: null,
        startedAt: this.startedAt,
        startCount: this.startCount,
        newChatCount: this.newChatCount,
        conversationSwitchCount: this.conversationSwitchCount,
      };
    }
    const status = await this.status();
    const url = this.page.url();
    const title = await this.page.title().catch(() => "");
    const promptMatches = await this.page.locator(PROMPT_SELECTOR).count().catch(() => 0);
    const assistantMatches = await this.page
      .locator(ASSISTANT_SELECTORS.join(", "))
      .count()
      .catch(() => 0);
    const generating = await this.isGenerating().catch(() => false);
    return {
      status,
      url,
      title,
      promptMatches,
      assistantMatches,
      generating,
      startedAt: this.startedAt,
      startCount: this.startCount,
      newChatCount: this.newChatCount,
      conversationSwitchCount: this.conversationSwitchCount,
    };
  }

  currentUrl() {
    return this.page?.url() ?? null;
  }

  isBasePage(url) {
    try {
      const current = new URL(url);
      const base = new URL(this.baseUrl);
      return current.origin === base.origin && current.pathname === base.pathname;
    } catch {
      return url === this.baseUrl;
    }
  }

  async selectConversation({ newChat = true, conversationUrl } = {}) {
    const currentUrl = this.currentUrl();
    if (newChat) {
      this.newChatCount += 1;
      if (!currentUrl || !this.isBasePage(currentUrl)) {
        await this.page.goto(this.baseUrl, {
          waitUntil: "domcontentloaded",
          timeout: 60_000,
        });
      }
      return;
    }

    if (conversationUrl && currentUrl !== conversationUrl) {
      await this.page.goto(conversationUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      this.conversationSwitchCount += 1;
    }
  }

  async waitForPrompt() {
    const prompt = this.page.locator(PROMPT_SELECTOR).first();
    try {
      await prompt.waitFor({ state: "visible", timeout: this.loginTimeoutMs });
      return prompt;
    } catch {
      throw new Error(
        "ChatGPT prompt box was not found. Complete sign-in in the opened browser, then retry.",
      );
    }
  }

  async latestAssistantLocator() {
    for (const selector of ASSISTANT_SELECTORS) {
      const locator = this.page.locator(selector);
      if ((await locator.count()) > 0) return locator;
    }
    return this.page.locator(ASSISTANT_SELECTORS[0]);
  }

  async latestAssistantText() {
    const locator = await this.latestAssistantLocator();
    const count = await locator.count();
    if (count === 0) return "";
    return (await locator.last().innerText()).trim();
  }

  async latestAssistantCitations() {
    const locator = await this.latestAssistantLocator();
    const count = await locator.count();
    if (count === 0) return [];
    return locator.last().evaluate((node) => {
      const seen = new Set();
      return [...node.querySelectorAll("a[href]")].flatMap((anchor) => {
        try {
          const parsed = new URL(anchor.href, location.href);
          if (!["http:", "https:"].includes(parsed.protocol)) return [];
          if (parsed.hostname === "chatgpt.com" && /^\/c\//.test(parsed.pathname)) return [];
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
    });
  }

  async visibleGenericErrorText() {
    for (const selector of ERROR_SELECTORS) {
      const locator = this.page.locator(selector);
      const count = await locator.count().catch(() => 0);
      for (let index = count - 1; index >= 0; index -= 1) {
        const node = locator.nth(index);
        if (!(await node.isVisible().catch(() => false))) continue;
        const text = (await node.innerText().catch(() => "")).trim();
        if (isRetryableWebOutput(text)) return text;
      }
    }

    const textPatterns = [
      /^Something went wrong(?:[.!].*)?$/i,
      /^There was an error (?:generating|producing) (?:a |the )?response(?:[.!].*)?$/i,
      /^(?:出了点问题|发生了?错误|生成(?:回复|回答)时出错).*重试.*$/i,
    ];
    for (const pattern of textPatterns) {
      const locator = this.page.getByText(pattern);
      const count = await locator.count().catch(() => 0);
      for (let index = count - 1; index >= 0; index -= 1) {
        const node = locator.nth(index);
        if (!(await node.isVisible().catch(() => false))) continue;
        const text = (await node.innerText().catch(() => "")).trim();
        if (isRetryableWebOutput(text)) return text;
      }
    }
    return "";
  }

  async isGenerating() {
    const stopButtons = this.page.locator(STOP_SELECTOR);
    const count = await stopButtons.count();
    for (let index = 0; index < count; index += 1) {
      if (await stopButtons.nth(index).isVisible().catch(() => false)) return true;
    }
    return false;
  }

  async stopGeneration() {
    const stopButtons = this.page.locator(STOP_SELECTOR);
    const count = await stopButtons.count();
    for (let index = 0; index < count; index += 1) {
      const button = stopButtons.nth(index);
      if (!(await button.isVisible().catch(() => false))) continue;
      await button.click({ timeout: 1000 }).catch(() => {});
      return true;
    }
    return false;
  }

  async waitForAssistantResponse({ beforeCount, beforeText, signal }) {
    const deadline = Date.now() + this.answerTimeoutMs;
    let lastText = "";
    let stableSince = 0;
    let sawNewAnswer = false;
    let sawGenerating = false;

    while (Date.now() < deadline) {
      throwIfAborted(signal);
      const currentLocator = await this.latestAssistantLocator();
      const currentCount = await currentLocator.count();
      const text = await this.latestAssistantText().catch(() => "");
      const generating = await this.isGenerating();

      if (!generating) {
        const webError = await this.visibleGenericErrorText().catch(() => "");
        if (webError) return webError;
      }

      if (generating) sawGenerating = true;
      if (
        currentCount > beforeCount ||
        (text && text !== beforeText) ||
        (beforeCount === 0 && text) ||
        sawGenerating
      ) {
        sawNewAnswer = true;
      }

      if (text && text !== lastText) {
        lastText = text;
        stableSince = Date.now();
      }

      if (
        sawNewAnswer &&
        lastText &&
        stableSince &&
        Date.now() - stableSince >= this.stableForMs &&
        !generating
      ) {
        return lastText;
      }

      await waitWithSignal(this.pollMs, signal);
    }

    if (sawNewAnswer && lastText) return lastText;
    throw new Error("Timed out before ChatGPT produced a detectable assistant message.");
  }

  async retryLast({ signal } = {}) {
    throwIfAborted(signal);
    await this.start();
    const beforeLocator = await this.latestAssistantLocator();
    const beforeCount = await beforeLocator.count();
    const beforeText = await this.latestAssistantText().catch(() => "");
    const retryButtons = this.page.locator(RETRY_SELECTOR);
    const count = await retryButtons.count();

    for (let index = count - 1; index >= 0; index -= 1) {
      const button = retryButtons.nth(index);
      if (!(await button.isVisible().catch(() => false))) continue;
      await button.click();
      return this.waitForAssistantResponse({ beforeCount, beforeText, signal });
    }

    await this.saveDebugArtifact("bridge-retry-missing");
    throw new Error("ChatGPT returned a generic error, but no Retry/Regenerate button was found.");
  }

  async saveDebugArtifact(prefix = "bridge-error") {
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const base = path.join(this.artifactsDir, `${prefix}-${stamp}`);
    await this.page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
    const html = await this.page.content().catch(() => "");
    if (html) await writeFile(`${base}.html`, html, "utf8").catch(() => {});
  }

  async ask(prompt, { signal, newChat = true, conversationUrl } = {}) {
    if (prompt.length > this.maxPromptChars) {
      throw new Error(
        `Flattened prompt is ${prompt.length} characters; limit is ${this.maxPromptChars}.`,
      );
    }

    throwIfAborted(signal);
    await this.start();
    throwIfAborted(signal);

    try {
      await this.selectConversation({ newChat, conversationUrl });
      const editor = await this.waitForPrompt();
      const beforeLocator = await this.latestAssistantLocator();
      const beforeCount = await beforeLocator.count();
      const beforeText = await this.latestAssistantText().catch(() => "");

      await editor.click();
      try {
        await editor.fill(prompt);
      } catch {
        await editor.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await editor.pressSequentially(prompt, { delay: 0 });
      }

      const send = this.page.locator(SEND_SELECTOR).first();
      if (await send.isVisible({ timeout: 3000 }).catch(() => false)) {
        await send.click();
      } else {
        await editor.press("Enter");
      }
      return await this.waitForAssistantResponse({ beforeCount, beforeText, signal });
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) {
        await this.stopGeneration().catch(() => {});
      } else {
        await this.saveDebugArtifact();
      }
      throw error;
    }
  }
}
