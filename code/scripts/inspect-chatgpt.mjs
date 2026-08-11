import { ChromeMcpBrowser } from "../src/chrome-mcp-browser.mjs";

const browser = new ChromeMcpBrowser({ requireExisting: true });
try {
  await browser.start();
  const state = await browser.evaluate(`() => {
    const promptSelector = "#prompt-textarea, textarea[data-id='root'], div[contenteditable='true'][data-lexical-editor='true'], div.ProseMirror[contenteditable='true'], textarea[placeholder]";
    const prompt = document.querySelector(promptSelector);
    const visibleButtons = [...document.querySelectorAll("button")]
      .filter((node) => node.offsetParent !== null)
      .map((node) => ({
        text: (node.innerText || "").trim(),
        aria: node.getAttribute("aria-label"),
        testid: node.getAttribute("data-testid"),
        disabled: node.disabled,
      }))
      .filter((item) => item.text || item.aria || item.testid)
      .slice(-40);
    return {
      url: location.href,
      title: document.title,
      prompt: prompt ? {
        tag: prompt.tagName,
        text: prompt.innerText || prompt.value || "",
        html: prompt.innerHTML?.slice(0, 500) || "",
      } : null,
      users: [...document.querySelectorAll("[data-message-author-role='user']")].map((node) => node.innerText?.trim()).slice(-3),
      assistants: [...document.querySelectorAll("[data-message-author-role='assistant']")].map((node) => node.innerText?.trim()).slice(-3),
      alerts: [...document.querySelectorAll("[role='alert'], [data-testid='conversation-turn-error']")].filter((node) => node.offsetParent !== null).map((node) => node.innerText?.trim()),
      visibleButtons,
    };
  }`);
  process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
  const snapshot = await browser.call("take_snapshot", { verbose: false });
  process.stdout.write("\nSNAPSHOT MATCHES\n");
  process.stdout.write(`${snapshot.split(/\r?\n/).filter((line) => /textbox|prompt|message|send|voice|rocket/i.test(line)).slice(-80).join("\n")}\n`);
} finally {
  await browser.close();
}
