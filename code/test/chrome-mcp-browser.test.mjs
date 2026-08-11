import assert from "node:assert/strict";
import test from "node:test";
import { looksCompleteStructuredOutput, looksLikeConversationUnavailablePage, looksLikeInterimPlaceholder, looksLikeTransientGatewayPage, parseComposerUid, parseEvaluation, parsePages, parseSendButtonUid, splitTextChunks } from "../src/chrome-mcp-browser.mjs";

test("parses Chrome DevTools MCP page listings", () => {
  const pages = parsePages("## Pages\n0: https://example.com/\n2: https://chatgpt.com/c/abc [selected]\n9: 备用方案 (https://chatgpt.com/c/titled)");
  assert.deepEqual(pages, [
    { id: 0, url: "https://example.com/" },
    { id: 2, url: "https://chatgpt.com/c/abc" },
    { id: 9, url: "https://chatgpt.com/c/titled" },
  ]);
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
