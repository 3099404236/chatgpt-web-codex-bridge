import http from "node:http";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runOmpWorker } from "./omp-worker.mjs";
import { StateStore, STAGES } from "./state-store.mjs";
import { AttentionNotifier } from "./attention-notifier.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}

function validateMicrotask(body, task) {
  if (!task) throw new Error("A valid dashboard task is required.");
  if (!body.objective?.trim()) throw new Error("objective is required.");
  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 2) {
    throw new Error("A microtask must name one or two allowed files.");
  }
  if (!body.testCommand?.trim()) throw new Error("One explicit testCommand is required.");
  const workspace = task.workspaceId && body.store.state.workspaces[task.workspaceId];
  if (!workspace) throw new Error("The task is not linked to a workspace.");
  return workspace;
}

function acquireProcessLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const descriptor = openSync(lockPath, "wx");
      writeFileSync(descriptor, String(process.pid), "utf8");
      closeSync(descriptor);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { unlinkSync(lockPath); } catch {}
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let ownerAlive = false;
      try {
        const ownerPid = Number(readFileSync(lockPath, "utf8").trim());
        if (ownerPid > 0) {
          process.kill(ownerPid, 0);
          ownerAlive = true;
        }
      } catch {}
      if (ownerAlive) throw new Error(`Workflow supervisor is already running (lock: ${lockPath}).`);
      try { unlinkSync(lockPath); } catch {}
    }
  }
  throw new Error(`Unable to acquire workflow supervisor lock: ${lockPath}`);
}

export function createSupervisor({ statePath, logger = console, notifier: suppliedNotifier } = {}) {
  const resolvedStatePath = statePath ?? process.env.WEB_AGENT_STATE_PATH ?? path.join(process.env.USERPROFILE ?? ROOT, ".web-agent", "state.json");
  const store = new StateStore(resolvedStatePath);
  const notifier = suppliedNotifier ?? new AttentionNotifier({
    statePath: path.join(path.dirname(resolvedStatePath), "notifier-state.json"),
    configPath: process.env.CODEX_NOTIFY_CONFIG ?? path.join(path.dirname(resolvedStatePath), "notifier.json"),
    logger,
  });
  const streams = new Set();
  const workers = new Map();
  const metrics = {
    startedAt: new Date().toISOString(),
    acceptedCodexEvents: 0,
    ignoredCodexEvents: 0,
    failedRequests: 0,
  };
  store.subscribe((event) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const response of streams) {
      if (response.destroyed || response.writableEnded || !response.write(line)) {
        streams.delete(response);
        response.destroy();
      }
    }
  });

  async function handleCodexFrame(frame) {
    const method = frame?.method;
    const params = frame?.params ?? {};
    const threadId = params.threadId ?? params.thread?.id ?? params.turn?.threadId ?? null;
    if (method?.endsWith("/delta") || method === "item/commandExecution/outputDelta") {
      metrics.ignoredCodexEvents += 1;
      return { ok: true, ignored: true, reason: "high-frequency delta" };
    }
    if (!method || !threadId) {
      if (method) {
        try { notifier.handleFrame(frame); } catch (error) { logger.warn?.("[supervisor] attention event was not recorded", error); }
      }
      metrics.ignoredCodexEvents += 1;
      return { ok: true, linked: false };
    }

    let workspaceId = null;
    if (params.thread?.cwd) workspaceId = (await store.registerWorkspace(params.thread.cwd)).id;
    const task = await store.ensureTask({
      sessionKey: threadId,
      workspaceId,
      title: params.thread?.name || `Codex ${threadId.slice(0, 8)}`,
    });
    if (workspaceId && task.workspaceId !== workspaceId) await store.updateTask(task.id, { workspaceId });
    const workspace = store.state.workspaces[workspaceId ?? task.workspaceId] ?? null;
    try {
      notifier.handleFrame(frame, {
        taskTitle: task.title,
        workspaceName: workspace?.name,
        workspacePath: workspace?.path,
      });
    } catch (error) {
      logger.warn?.("[supervisor] attention event was not recorded", error);
    }

    if (method === "thread/name/updated" && params.name) {
      await store.updateTask(task.id, { title: params.name });
    } else if (method === "turn/plan/updated") {
      const plan = (params.plan ?? []).map((entry) => `[${entry.status}] ${entry.step}`).join("\n");
      if (plan) await store.addEntry(task.id, "decomposition", plan, "codex-plan", { threadId, turnId: params.turnId });
    } else if (method === "turn/diff/updated" && params.diff) {
      await store.addEntry(task.id, "execution", String(params.diff).slice(0, 40_000), "codex-diff", { threadId, turnId: params.turnId });
    } else if (method === "item/started") {
      const item = params.item ?? {};
      if (["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"].includes(item.type)) {
        const text = item.command || `${item.server ? `${item.server}.` : ""}${item.tool || item.type}`;
        await store.addEntry(task.id, "execution", text, `codex-${item.type}-started`, { threadId, turnId: params.turnId, itemId: item.id });
      }
    } else if (method === "item/completed") {
      const item = params.item ?? {};
      if (["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"].includes(item.type)) {
        const value = item.aggregatedOutput ?? item.result ?? item.error ?? item;
        const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
        await store.addEntry(task.id, "execution", text.slice(0, 40_000), `codex-${item.type}-completed`, {
          threadId,
          turnId: params.turnId,
          itemId: item.id,
          status: item.status,
          exitCode: item.exitCode,
        });
      } else if (item.type === "agentMessage" && item.text) {
        await store.addEntry(task.id, task.stage, String(item.text).slice(0, 40_000), "codex-agentMessage-completed", {
          threadId,
          turnId: params.turnId,
          itemId: item.id,
          phase: item.phase,
        });
      } else if (item.type === "userMessage") {
        const text = (item.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
        if (text) await store.addEntry(task.id, task.stage, text.slice(0, 40_000), "codex-userMessage-completed", {
          threadId,
          turnId: params.turnId,
          itemId: item.id,
        });
      } else if (item.type === "plan" && item.text) {
        await store.addEntry(task.id, "decomposition", String(item.text).slice(0, 40_000), "codex-plan", {
          threadId,
          turnId: params.turnId,
          itemId: item.id,
        });
      }
    } else if (method === "turn/completed") {
      const turn = params.turn ?? {};
      await store.addEntry(task.id, "review", `Codex turn ${turn.status || "completed"}${turn.error?.message ? `: ${turn.error.message}` : ""}`, "codex-turn", { threadId, turnId: turn.id });
    }
    metrics.acceptedCodexEvents += 1;
    store.publish("codex.event", {
      taskId: task.id,
      threadId,
      method,
      turnId: params.turnId ?? params.turn?.id ?? null,
      itemId: params.itemId ?? params.item?.id ?? null,
    });
    return { ok: true, taskId: task.id };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/live") {
        sendJson(res, 200, { ok: true, pid: process.pid, startedAt: metrics.startedAt });
        return;
      }
      if (req.method === "GET" && ["/health", "/ready"].includes(url.pathname)) {
        sendJson(res, 200, { ...store.health(), pid: process.pid, stages: STAGES, metrics, attention: notifier.status() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/attention/status") {
        sendJson(res, 200, notifier.status());
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        sendJson(res, 200, store.snapshot({ includeEvents: false }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/overview") {
        sendJson(res, 200, store.overviewSnapshot());
        return;
      }
      const taskReadMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (req.method === "GET" && taskReadMatch) {
        const task = store.taskSnapshot(decodeURIComponent(taskReadMatch[1]), {
          entryLimit: url.searchParams.get("entryLimit"),
          textLimit: url.searchParams.get("textLimit"),
        });
        sendJson(res, task ? 200 : 404, task ?? { error: "Task not found" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ type: "snapshot.ready", at: new Date().toISOString() })}\n\n`);
        streams.add(res);
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n");
        }, 15_000);
        const cleanup = () => {
          clearInterval(heartbeat);
          streams.delete(res);
        };
        req.once("aborted", cleanup);
        res.once("close", cleanup);
        res.once("error", cleanup);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workspaces/register") {
        const body = await readJson(req);
        sendJson(res, 200, await store.registerWorkspace(body.path, body.name));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/tasks/ensure") {
        sendJson(res, 200, await store.ensureTask(await readJson(req)));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/sessions/link") {
        sendJson(res, 200, await store.linkSession(await readJson(req)));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/codex/event") {
        const frame = await readJson(req, 8 * 1024 * 1024);
        sendJson(res, 200, await handleCodexFrame(frame));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/codex/events") {
        const body = await readJson(req, 16 * 1024 * 1024);
        if (!Array.isArray(body.events) || body.events.length > 100) throw new Error("events must contain at most 100 frames.");
        const results = [];
        for (const frame of body.events) results.push(await handleCodexFrame(frame));
        sendJson(res, 200, { ok: true, accepted: results.filter((result) => result.taskId).length, results });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/attention/reload") {
        sendJson(res, 200, notifier.reloadConfig());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/attention/test") {
        const body = await readJson(req);
        sendJson(res, 202, notifier.enqueueTest({
          taskTitle: body.taskTitle,
          workspaceName: body.workspaceName,
          workspacePath: body.workspacePath,
        }));
        return;
      }
      const workflowMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(advance|back|pause|entry)$/);
      if (req.method === "POST" && workflowMatch) {
        const [, taskId, action] = workflowMatch;
        const body = await readJson(req);
        const result = action === "advance"
          ? await store.advance(taskId, body.note)
          : action === "back"
            ? await store.back(taskId, body.note)
            : action === "pause"
              ? await store.pause(taskId, body.paused !== false, body.note)
              : await store.addEntry(taskId, body.stage, body.text, body.kind, body.metadata);
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/workers/delegate") {
        const body = await readJson(req);
        body.store = store;
        const task = store.state.tasks[body.taskId];
        const workspace = validateMicrotask(body, task);
        const worker = await store.createWorker({
          taskId: task.id,
          objective: body.objective.trim(),
          files: body.files,
          testCommand: body.testCommand.trim(),
          model: body.model || "opencode-go/deepseek-v4-flash:max",
        });
        const controller = new AbortController();
        workers.set(worker.id, controller);
        await store.updateWorker(worker.id, { status: "running", startedAt: new Date().toISOString() });
        const runner = runOmpWorker({
          cwd: workspace.path,
          objective: worker.objective,
          files: worker.files,
          forbiddenPaths: body.forbiddenPaths ?? [],
          testCommand: worker.testCommand,
          model: worker.model,
          signal: controller.signal,
          onEvent: async (frame) => {
            const current = store.state.workers[worker.id];
            current.output.push({ at: new Date().toISOString(), frame });
            if (current.output.length > 500) current.output.shift();
            await store.emit("worker.event", { taskId: task.id, workerId: worker.id, frame });
          },
        });
        runner.completion.then(
          async (result) => {
            workers.delete(worker.id);
            await store.updateWorker(worker.id, { status: "completed", completedAt: new Date().toISOString(), result });
            await store.addEntry(task.id, "execution", result.text || "OMP worker completed.", "worker-result", { workerId: worker.id });
          },
          async (error) => {
            workers.delete(worker.id);
            await store.updateWorker(worker.id, { status: controller.signal.aborted ? "cancelled" : "failed", completedAt: new Date().toISOString(), result: { error: error.message } });
            await store.addEntry(task.id, "execution", error.message, "worker-error", { workerId: worker.id });
          },
        );
        sendJson(res, 202, worker);
        return;
      }
      const cancelMatch = url.pathname.match(/^\/api\/workers\/([^/]+)\/cancel$/);
      if (req.method === "POST" && cancelMatch) {
        const controller = workers.get(cancelMatch[1]);
        if (!controller) throw new Error("Worker is not running.");
        controller.abort();
        sendJson(res, 200, { ok: true });
        return;
      }

      const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = path.resolve(PUBLIC, requested);
      if (req.method === "GET" && file.startsWith(PUBLIC) && existsSync(file)) {
        const body = readFileSync(file);
        res.writeHead(200, { "content-type": contentType(file), "content-length": body.length });
        res.end(body);
        return;
      }
      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      metrics.failedRequests += 1;
      logger.error("[supervisor] request failed", error);
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.on("close", () => {
    notifier.close();
    store.close();
  });
  return { server, store, notifier };
}

async function main() {
  const host = process.env.SUPERVISOR_HOST ?? "127.0.0.1";
  const port = Number(process.env.SUPERVISOR_PORT ?? 8770);
  const statePath = process.env.WEB_AGENT_STATE_PATH ?? path.join(process.env.USERPROFILE ?? ROOT, ".web-agent", "state.json");
  mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
  const releaseLock = acquireProcessLock(`${path.resolve(statePath)}.supervisor.lock`);
  process.once("exit", releaseLock);
  const { server, store } = createSupervisor();
  const compaction = await store.compact();
  if (compaction.changed) console.log(`[supervisor] compacted persisted dashboard state ${JSON.stringify(compaction)}`);
  server.once("error", releaseLock);
  server.listen(port, host, () => console.log(`[supervisor] dashboard on http://${host}:${port}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
