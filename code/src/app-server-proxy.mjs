import { WebSocket, WebSocketServer } from "ws";

const listenHost = process.env.APP_PROXY_HOST ?? "127.0.0.1";
const listenPort = Number(process.env.APP_PROXY_PORT ?? 8772);
const upstreamUrl = process.env.CODEX_APP_SERVER_URL ?? "ws://127.0.0.1:8771";
const supervisorUrl = process.env.WEB_AGENT_SUPERVISOR_URL ?? "http://127.0.0.1:8770";

async function record(frame) {
  if (!frame?.method) return;
  try {
    await fetch(`${supervisorUrl}/api/codex/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(frame),
    });
  } catch (error) {
    console.error("[app-proxy] dashboard event failed", error.message);
  }
}

const server = new WebSocketServer({ host: listenHost, port: listenPort });
server.on("connection", (downstream) => {
  const upstream = new WebSocket(upstreamUrl);
  const pending = [];
  upstream.on("open", () => {
    for (const item of pending.splice(0)) upstream.send(item.binary ? item.data : item.data.toString("utf8"), { binary: item.binary });
  });
  downstream.on("message", (data, binary) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(binary ? data : data.toString("utf8"), { binary });
    else pending.push({ data, binary });
  });
  upstream.on("message", (data, binary) => {
    if (!binary) {
      try { void record(JSON.parse(data.toString("utf8"))); } catch {}
    }
    if (downstream.readyState === WebSocket.OPEN) downstream.send(binary ? data : data.toString("utf8"), { binary });
  });
  upstream.on("close", (code, reason) => downstream.close(code, reason.toString()));
  upstream.on("error", (error) => {
    console.error("[app-proxy] upstream error", error.message);
    downstream.close(1011, "Codex app server unavailable");
  });
  downstream.on("close", () => upstream.close());
  downstream.on("error", () => upstream.close());
});

console.log(`[app-proxy] ws://${listenHost}:${listenPort} -> ${upstreamUrl}`);
