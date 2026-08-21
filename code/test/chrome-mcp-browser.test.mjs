import assert from "node:assert/strict";
import test from "node:test";
import {
  ChromeMcpBrowser,
  conversationIdFromUrl,
  isConversationUnavailableAtRoute,
  looksCompleteStructuredOutput,
  looksLikeConversationUnavailablePage,
  looksLikeInterimPlaceholder,
  looksLikeTransientGatewayPage,
  parseComposerUid,
  parseConversationLinkUid,
  parseEvaluation,
  parseOpenSidebarButtonUid,
  parsePages,
  parseSendButtonUid,
  splitTextChunks,
} from "../src/chrome-mcp-browser.mjs";

test("parses Chrome DevTools MCP page listings", () => {
  const pages = parsePages("## Pages\n0: https://example.com/\n2: https://chatgpt.com/c/abc [selected]\n9: 备用方案 (https://chatgpt.com/c/titled)");
  assert.deepEqual(pages, [
    { id: 0, url: "https://example.com/" },
    { id: 2, url: "https://chatgpt.com/c/abc" },
    { id: 9, url: "https://chatgpt.com/c/titled" },
  ]);
});

test("reasserts the pinned Chrome page before a lane uses it", async () => {
  const browser = new ChromeMcpBrowser({ laneId: "browser-2" });
  browser.client = {};
  browser.pageId = 7;
  const calls = [];
  browser.call = async (name, args) => {
    calls.push({ name, args });
    if (name === "list_pages") {
      return "## Pages\n3: https://chatgpt.com/c/first\n7: https://chatgpt.com/c/second";
    }
    return "ok";
  };

  const selected = await browser.ensureSelectedPage("https://chatgpt.com/c/second");
  assert.equal(selected.id, 7);
  assert.deepEqual(calls.at(-1), {
    name: "select_page",
    args: { pageId: 7, bringToFront: false },
  });
});

test("gives concurrent Chrome MCP operations a three-minute request budget", async () => {
  const browser = new ChromeMcpBrowser({ callTimeoutMs: 180_000 });
  let received;
  browser.client = {
    async callTool(...args) {
      received = args;
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  assert.equal(await browser.call("take_snapshot", { verbose: false }), "ok");
  assert.equal(received[0].name, "take_snapshot");
  assert.equal(received[2].timeout, 180_000);
});

test("recovers a missing page index by its durable conversation URL", async () => {
  const browser = new ChromeMcpBrowser({ laneId: "browser-1" });
  browser.client = {};
  browser.pageId = 99;
  browser.call = async (name) => {
    if (name === "list_pages") {
      return "## Pages\n4: https://chatgpt.com/c/recovered?model=auto\n8: https://chatgpt.com/c/other";
    }
    return "ok";
  };

  const selected = await browser.ensureSelectedPage("https://chatgpt.com/c/recovered");
  assert.equal(selected.id, 4);
  assert.equal(browser.pageId, 4);
});

test("parses evaluate_script JSON output", () => {
  assert.deepEqual(parseEvaluation("Script ran successfully:\n```json\n{\"ready\":true}\n```"), { ready: true });
});

test("finds the ChatGPT composer and active send button in a DevTools snapshot", () => {
  const snapshot = `
uid=1_10 textbox "Search" focusable
uid=1_167 textbox "Chat with ChatGPT" focusable focused multiline
uid=1_172 button "Start Voice"
uid=1_173 button "Send prompt"
`;
  assert.equal(parseComposerUid(snapshot), "1_167");
  assert.equal(parseSendButtonUid(snapshot), "1_173");
  assert.equal(parseSendButtonUid('uid=1_173 button "Send prompt" disabled'), null);
});

test("reads exact ChatGPT conversation links and the sidebar toggle from a DevTools snapshot", () => {
  const snapshot = `
uid=4_1 button "Open sidebar"
uid=4_2 link "unrelated title" url="https://chatgpt.com/c/other-id"
uid=4_3 link "saved task" url="https://chatgpt.com/c/Target-ID?model=auto"
`;
  assert.equal(conversationIdFromUrl("https://chatgpt.com/c/Target-ID?model=auto"), "target-id");
  assert.equal(parseConversationLinkUid(snapshot, "https://chatgpt.com/c/target-id"), "4_3");
  assert.equal(parseConversationLinkUid(snapshot, "https://chatgpt.com/c/missing"), null);
  assert.equal(parseOpenSidebarButtonUid(snapshot), "4_1");
});

test("only marks a missing conversation on the exact saved conversation route", () => {
  const expected = "https://chatgpt.com/c/abc-123";
  assert.equal(isConversationUnavailableAtRoute(expected, "https://chatgpt.com/", {
    hasEditor: false,
    errorText: "Unable to load conversation abc-123",
  }), false);
  assert.equal(isConversationUnavailableAtRoute(expected, "https://chatgpt.com/c/abc-123?model=auto", {
    hasEditor: false,
    errorText: "Unable to load conversation abc-123",
  }), true);
  assert.equal(isConversationUnavailableAtRoute(expected, "https://chatgpt.com/c/abc-123", {
    hasEditor: true,
    errorText: "Unable to load conversation abc-123",
  }), false);
});

test("prefers an exact sidebar conversation click over direct navigation", async () => {
  const browser = new ChromeMcpBrowser();
  browser.url = "https://chatgpt.com/";
  let sidebarCalls = 0;
  let navigationCalls = 0;
  browser.restoreConversationFromSidebar = async () => { sidebarCalls += 1; return true; };
  browser.navigate = async () => { navigationCalls += 1; };

  await browser.selectConversationOnce({ newChat: false, conversationUrl: "https://chatgpt.com/c/saved-id" });

  assert.equal(sidebarCalls, 1);
  assert.equal(navigationCalls, 0);
  assert.equal(browser.sidebarConversationSwitchCount, 1);
  assert.equal(browser.directConversationSwitchCount, 0);
});

test("uses direct navigation only after the sidebar scan is exhausted", async () => {
  const browser = new ChromeMcpBrowser();
  browser.url = "https://chatgpt.com/";
  const target = "https://chatgpt.com/c/saved-id";
  const calls = [];
  browser.restoreConversationFromSidebar = async () => { calls.push("sidebar"); return false; };
  browser.navigate = async (url) => { calls.push(`navigate:${url}`); browser.url = url; };
  browser.waitForConversationReady = async () => ({ url: target, routeMatches: true, conversationUnavailable: false });

  await browser.selectConversationOnce({ newChat: false, conversationUrl: target });

  assert.deepEqual(calls, ["sidebar", `navigate:${target}`]);
  assert.equal(browser.directConversationSwitchCount, 1);
});

test("retries evaluation after Chrome destroys the old navigation context", async () => {
  const browser = new ChromeMcpBrowser();
  let evaluations = 0;
  let reselections = 0;
  browser.evaluate = async () => {
    evaluations += 1;
    if (evaluations === 1) throw new Error("Protocol error (Runtime.evaluate): Cannot find context with specified id");
    return { url: "https://chatgpt.com/c/recovered" };
  };
  browser.ensureSelectedPage = async () => { reselections += 1; };

  const value = await browser.evaluateWithPageRecovery("() => location.href", "https://chatgpt.com/c/recovered", 2);

  assert.equal(value.url, "https://chatgpt.com/c/recovered");
  assert.equal(reselections, 1);
});

test("reconnects after an extension RPC timeout without submitting the prompt twice", async () => {
  const prompt = "Continue the task and return a fenced YAML response protocol already established.";
  const conversationUrl = "https://chatgpt.com/c/recover-relay";
  const browser = new ChromeMcpBrowser({
    answerTimeoutMs: 6_000,
    transportRecoveryRetries: 2,
  });
  browser.url = conversationUrl;
  browser.start = async () => {};
  browser.ensureSelectedPage = async () => {};
  browser.status = async () => "ready";
  let selections = 0;
  browser.selectConversation = async () => { selections += 1; };
  let reconnects = 0;
  browser.reconnect = async () => { reconnects += 1; browser.url = conversationUrl; };

  const structured = "type: final\ntext: recovered after relay retry";
  let responsePolls = 0;
  browser.evaluate = async (source) => {
    if (source.includes("return { ready:")) {
      return { ready: true, hasEditor: true, generating: false, gatewayError: false, url: conversationUrl };
    }
    if (source.includes("const beforeCount")) {
      return { beforeCount: 1, beforeText: "old", url: conversationUrl };
    }
    if (source.includes("expectedLength: 0")) {
      return { focused: true, prepared: true, valueLength: 0, url: conversationUrl };
    }
    if (source.includes("const chunk =")) {
      return { appended: true, valueLength: prompt.length, url: conversationUrl };
    }
    if (source.includes("const nodes =") && source.includes("composerIdle")) {
      responsePolls += 1;
      if (responsePolls === 1) {
        throw new Error("Protocol error (Runtime.evaluate): extension rpc 'send' timed out after 20000ms");
      }
      return {
        count: 2,
        text: structured,
        generating: false,
        alert: "",
        gatewayError: false,
        conversationErrorText: "",
        hasEditor: true,
        composerIdle: true,
        url: conversationUrl,
      };
    }
    throw new Error(`unexpected evaluation: ${source.slice(0, 80)}`);
  };

  let enterPresses = 0;
  browser.call = async (name, args) => {
    if (name === "take_snapshot") {
      return [
        'uid=1_167 textbox "Chat with ChatGPT" focusable focused multiline',
        'uid=1_173 button "Send prompt"',
      ].join("\n");
    }
    if (name === "press_key" && args.key === "Enter") enterPresses += 1;
    return "ok";
  };

  const result = await browser.ask(prompt, {
    newChat: false,
    conversationUrl,
    expectStructuredOutput: true,
  });

  assert.equal(result, structured);
  assert.equal(reconnects, 1);
  assert.equal(selections, 2);
  assert.equal(enterPresses, 1);
});

test("splits long prompts without breaking surrogate pairs", () => {
  const chunks = splitTextChunks(`ab😀cd😀ef`, 4);
  assert.equal(chunks.join(""), `ab😀cd😀ef`);
  assert.ok(chunks.every((chunk) => chunk.length <= 4));
  assert.ok(chunks.every((chunk) => !chunk.includes("�")));
});

test("recognizes complete structured agent output without accepting partial YAML", () => {
  assert.equal(looksCompleteStructuredOutput("YAML\ntype: function_call\nname: shell_command\narguments:\n  command: Write-Output ok"), true);
  assert.equal(looksCompleteStructuredOutput("type: final\ntext: |-\n  done"), true);
  assert.equal(looksCompleteStructuredOutput("type: function_call\nname: shell_command\narguments:"), false);
  assert.equal(looksCompleteStructuredOutput("type: custom_tool_call\nname: apply_patch\ninput: |-\n  *** Begin Patch\n  +partial"), false);
  assert.equal(looksCompleteStructuredOutput("type: custom_tool_call\nname: apply_patch\ninput: |-\n  *** Begin Patch\n  +done\n  *** End Patch"), true);
  assert.equal(looksCompleteStructuredOutput("ordinary partial prose"), false);
});

test("does not treat visible reasoning placeholders as final answers", () => {
  assert.equal(looksLikeInterimPlaceholder("Thinking"), true);
  assert.equal(looksLikeInterimPlaceholder("正在思考……"), true);
  assert.equal(looksLikeInterimPlaceholder("Thinking through the implementation details"), false);
  assert.equal(looksLikeInterimPlaceholder("任务已经完成"), false);
});

test("recognizes transient ChatGPT gateway pages", () => {
  assert.equal(looksLikeTransientGatewayPage("Gateway time-out\nError reference number: 504\nCloudflare Location: Singapore"), true);
  assert.equal(looksLikeTransientGatewayPage("upstream connect error or disconnect/reset before headers. latest reset reason: connection timeout"), true);
  assert.equal(looksLikeTransientGatewayPage("Normal ChatGPT conversation"), false);
});

test("distinguishes a missing conversation from a transient gateway page", () => {
  assert.equal(looksLikeConversationUnavailablePage("Unable to load conversation 123"), true);
  assert.equal(looksLikeConversationUnavailablePage("Conversation not found"), true);
  assert.equal(looksLikeConversationUnavailablePage("Gateway time-out 504"), false);
  assert.equal(looksLikeConversationUnavailablePage("Thinking"), false);
});
