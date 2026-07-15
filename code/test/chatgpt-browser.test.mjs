import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ChatGPTBrowser, findBrowserExecutable } from "../src/chatgpt-browser.mjs";

const mockPage = `<!doctype html>
<html><body>
  <div id="prompt-textarea" contenteditable="true"></div>
  <button data-testid="send-button">Send</button>
  <button data-testid="regenerate-button">Regenerate</button>
  <div data-testid="error-message" hidden></div>
  <button aria-label="Stop sharing">Unrelated stop button</button>
  <main id="messages"><div data-message-author-role="assistant">previous answer</div></main>
  <script>
    document.querySelector('[data-testid="send-button"]').addEventListener('click', () => {
      const value = document.querySelector('#prompt-textarea').textContent;
      if (!location.pathname.startsWith('/c/')) history.replaceState({}, '', '/c/mock-chat');
      const stop = document.createElement('button');
      stop.dataset.testid = 'stop-button';
      document.body.appendChild(stop);
      setTimeout(() => {
        const answer = document.querySelector('[data-message-author-role="assistant"]');
        if (value === 'trigger web error') {
          const error = document.querySelector('[data-testid="error-message"]');
          error.hidden = false;
          error.textContent = 'Something went wrong. Please try again.';
          stop.remove();
          return;
        }
        if (value === 'abort request') {
          answer.textContent = 'partial answer';
          return;
        }
        answer.textContent = 'mock web answer for: ' + value;
        stop.remove();
      }, 80);
    });
    document.querySelector('[data-testid="regenerate-button"]').addEventListener('click', () => {
      document.querySelector('[data-testid="error-message"]').hidden = true;
      const stop = document.createElement('button');
      stop.dataset.testid = 'stop-button';
      document.body.appendChild(stop);
      setTimeout(() => {
        document.querySelector('[data-message-author-role="assistant"]').textContent = 'mock retry answer';
        stop.remove();
      }, 80);
    });
  </script>
</body></html>`;

test("drives a ChatGPT-shaped page through the installed browser", async (t) => {
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    t.skip("Chrome or Edge is not installed");
    return;
  }

  let pageLoads = 0;
  const fixture = http.createServer((req, res) => {
    if (req.headers["sec-fetch-dest"] === "document") pageLoads += 1;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(mockPage);
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const { port } = fixture.address();

  const profileDir = await mkdtemp(path.join(os.tmpdir(), "chatgpt-web-bridge-test-"));
  const browser = new ChatGPTBrowser({
    baseUrl: `http://127.0.0.1:${port}`,
    profileDir,
    executablePath,
    headless: true,
    loginTimeoutMs: 5000,
    answerTimeoutMs: 5000,
    stableForMs: 100,
    pollMs: 25,
  });

  try {
    const answer = await browser.ask("hello browser");
    assert.equal(answer, "mock web answer for: hello browser");

    const continued = await browser.ask("second turn", { newChat: false });
    assert.equal(continued, "mock web answer for: second turn");
    assert.equal(pageLoads, 1);

    const webError = await browser.ask("trigger web error", { newChat: false });
    assert.equal(webError, "Something went wrong. Please try again.");
    const retried = await browser.retryLast();
    assert.equal(retried, "mock retry answer");

    const rotated = await browser.ask("fresh chat", { newChat: true });
    assert.equal(rotated, "mock web answer for: fresh chat");
    assert.equal(pageLoads, 2);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(
      browser.ask("abort request", { signal: controller.signal, newChat: false }),
      (error) => error?.name === "AbortError",
    );
    const debug = await browser.debugState();
    assert.equal(debug.startCount, 1);
    assert.equal(debug.newChatCount, 2);
  } finally {
    await browser.close();
    fixture.close();
    await once(fixture, "close");
    await rm(profileDir, { recursive: true, force: true });
  }
});
