import { WebSocket, WebSocketServer } from "ws";

const listenHost = process.env.APP_PROXY_HOST ?? "127.0.0.1";
const listenPort = Number(process.env.APP_PROXY_PORT ?? 8772);
const upstreamUrl = process.env.CODEX_APP_SERVER_URL ?? "ws://127.0.0.1:8771";
const supervisorUrl = process.env.WEB_AGENT_SUPERVISOR_URL ?? "http://127.0.0.1:8770";
const recordedMethods = new Set([
  "thread/started",
  "thread/name/updated",
  "turn/plan/updated",
  "turn/diff/updated",
  "item/started",
  "item/completed",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "tool/requestUserInput",
  "mcpServer/elicitation/request",
  "serverRequest/resolved",
  "turn/completed",
  "error",
]);
const recordQueue = [];
const MAX_RECORD_QUEUE = Number(process.env.APP_PROXY_RECORD_QUEUE ?? 512);
const RECORD_BATCH_SIZE = Number(process.env.APP_PROXY_RECORD_BATCH ?? 50);
const RECORD_TIMEOUT_MS = Number(process.env.APP_PROXY_RECORD_TIMEOUT_MS ?? 1_500);
const CIRCUIT_COOLDOWN_MS = Number(process.env.APP_PROXY_CIRCUIT_COOLDOWN_MS ?? 10_000);
let recordDrainRunning = false;
let drainTimer = null;
let consecutiveFailures = 0;
let circuitOpenUntil = 0;
let lastFailureLogAt = 0;

function coalescingKey(frame) {
  if (!["turn/plan/updated", "turn/diff/updated"].includes(frame?.method)) return null;
  const params = frame.params ?? {};
  return `${frame.method}:${params.threadId ?? params.thread?.id ?? ""}:${params.turnId ?? params.turn?.id ?? ""}`;
}

function enqueueRecord(frame) {
  if (!recordedMethods.has(frame?.method)) return;
  const key = coalescingKey(frame);
  if (key) {
    const queuedIndex = recordQueue.findLastIndex((item) => item.key === key);
    if (queuedIndex >= 0) {
      recordQueue[queuedIndex] = { key, frame };
    } else {
      recordQueue.push({ key, frame });
    }
  } else {
    recordQueue.push({ key: null, frame });
  }
  while (recordQueue.length > MAX_RECORD_QUEUE) {
    const replaceable = recordQueue.findIndex((item) => item.key || item.frame?.method === "item/started");
    recordQueue.splice(replaceable >= 0 ? replaceable : 0, 1);
  }
  scheduleDrain();
}

function scheduleDrain(delayMs = 25) {
  if (recordDrainRunning || drainTimer) return;
  const circuitDelay = Math.max(0, circuitOpenUntil - Date.now());
  drainTimer = setTimeout(() => {
    drainTimer = null;
    void drainRecords();
  }, Math.max(delayMs, circuitDelay));
}

function logDashboardFailure(message) {
  const timestamp = Date.now();
  if (timestamp - lastFailureLogAt < CIRCUIT_COOLDOWN_MS) return;
  lastFailureLogAt = timestamp;
  console.error(`[app-proxy] dashboard telemetry degraded: ${message}; Codex traffic is unaffected`);
}

async function drainRecords() {
  if (recordDrainRunning) return;
  if (Date.now() < circuitOpenUntil) {
    scheduleDrain(circuitOpenUntil - Date.now());
    return;
  }
  recordDrainRunning = true;
  try {
    while (recordQueue.length) {
      const batch = recordQueue.splice(0, RECORD_BATCH_SIZE);
      try {
        const response = await fetch(`${supervisorUrl}/api/codex/events`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ events: batch.map((item) => item.frame) }),
          signal: AbortSignal.timeout(RECORD_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        recordQueue.unshift(...batch);
        while (recordQueue.length > MAX_RECORD_QUEUE) recordQueue.pop();
        circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
        logDashboardFailure(error.message);
        break;
      }
    }
  } finally {
    recordDrainRunning = false;
    if (recordQueue.length) scheduleDrain(consecutiveFailures ? CIRCUIT_COOLDOWN_MS : 25);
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
    else {
      pending.push({ data, binary });
      if (pending.length > 1_000) downstream.close(1013, "Codex app server is not accepting traffic");
    }
  });
  upstream.on("message", (data, binary) => {
    if (downstream.readyState === WebSocket.OPEN) downstream.send(binary ? data : data.toString("utf8"), { binary });
    if (!binary) {
      try { enqueueRecord(JSON.parse(data.toString("utf8"))); } catch {}
    }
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
