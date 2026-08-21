import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REQUEST_METHODS = new Map([
  ["item/commandExecution/requestApproval", { kind: "approval", title: "Codex 等待命令确认", body: "有一条命令需要你批准或拒绝。" }],
  ["item/fileChange/requestApproval", { kind: "approval", title: "Codex 等待文件修改确认", body: "有一项文件修改需要你批准或拒绝。" }],
  ["item/permissions/requestApproval", { kind: "permission", title: "Codex 等待权限确认", body: "当前任务需要额外权限。" }],
  ["item/tool/requestUserInput", { kind: "user_input", title: "Codex 等待你的输入", body: "当前任务提出了一个需要你回答的问题。" }],
  ["tool/requestUserInput", { kind: "user_input", title: "Codex 等待你的输入", body: "当前任务提出了一个需要你回答的问题。" }],
  ["mcpServer/elicitation/request", { kind: "user_input", title: "Codex 等待 MCP 确认", body: "外部工具需要你补充信息或确认操作。" }],
]);

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

function cleanText(value, maxLength) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function requestId(frame) {
  const params = frame?.params ?? {};
  return cleanText(frame?.id ?? params.requestId ?? params.request_id ?? params.id, 160);
}

function requestKey(frame) {
  const params = frame?.params ?? {};
  const threadId = params.threadId ?? params.thread_id ?? "thread";
  const turnId = params.turnId ?? params.turn_id ?? params.turn?.id ?? "turn";
  const id = requestId(frame) || params.itemId || params.item?.id || frame.method;
  return `${threadId}|${turnId}|${id}`;
}

function notificationId(key) {
  return `codex:${crypto.createHash("sha256").update(key).digest("hex").slice(0, 40)}`;
}

function defaultState() {
  return { outbox: [], requests: {}, delivered: {}, lastError: null, lastSuccessAt: null };
}

function normalizedConfig(raw = {}) {
  return {
    enabled: raw.enabled !== false,
    serverUrl: cleanText(raw.server_url ?? raw.serverUrl, 500).replace(/\/+$/, ""),
    controllerToken: cleanText(raw.controller_token ?? raw.controllerToken, 500),
    fishKey: cleanText(raw.fish_key ?? raw.fishKey, 500),
    fishUrl: cleanText(raw.fish_url ?? raw.fishUrl, 500) || "https://api.fish.audio/v1/tts",
    fishModel: cleanText(raw.fish_model ?? raw.fishModel, 100) || "s2.1-pro-free",
    fishReferenceId: cleanText(raw.fish_reference_id ?? raw.fishReferenceId, 100) || "0f08cacd3e354471a4b94dd00b4cc4a3",
    graceMs: Math.max(0, Math.min(120_000, Number(raw.grace_ms ?? raw.graceMs ?? 12_000))),
    notifyCompleted: raw.notify_completed === true || raw.notifyCompleted === true,
  };
}

export class AttentionNotifier {
  constructor({ statePath, configPath, config, fetchImpl = fetch, logger = console } = {}) {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? process.cwd();
    this.statePath = statePath ?? path.join(home, ".web-agent", "notifier-state.json");
    this.configPath = configPath ?? path.join(home, ".web-agent", "notifier.json");
    this.explicitConfig = config;
    this.config = normalizedConfig(config ?? readJson(this.configPath, {}));
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.state = { ...defaultState(), ...readJson(this.statePath, defaultState()) };
    this.state.outbox = Array.isArray(this.state.outbox) ? this.state.outbox : [];
    this.state.requests = this.state.requests && typeof this.state.requests === "object" ? this.state.requests : {};
    this.state.delivered = this.state.delivered && typeof this.state.delivered === "object" ? this.state.delivered : {};
    this.timer = null;
    this.running = false;
    this.closed = false;
    this.schedule(50);
  }

  reloadConfig() {
    this.config = normalizedConfig(this.explicitConfig ?? readJson(this.configPath, {}));
    this.schedule(0);
    return this.status();
  }

  status() {
    const configured = Boolean(this.config.serverUrl && this.config.controllerToken.length >= 32);
    return {
      enabled: this.config.enabled,
      configured,
      audioConfigured: Boolean(this.config.fishKey),
      graceMs: this.config.graceMs,
      notifyCompleted: this.config.notifyCompleted,
      pendingRequests: Object.keys(this.state.requests).length,
      queuedOperations: this.state.outbox.length,
      deliveredRequests: Object.keys(this.state.delivered).length,
      lastSuccessAt: this.state.lastSuccessAt,
      lastError: this.state.lastError,
    };
  }

  persist() {
    writeJsonAtomic(this.statePath, this.state);
  }

  contextPayload(context, details) {
    const workspace = cleanText(context.workspaceName ?? context.workspacePath ?? "", 160);
    const taskTitle = cleanText(context.taskTitle ?? "Codex 任务", 160);
    return {
      kind: details.kind,
      title: details.title,
      body: workspace ? `${workspace}：${details.body}` : `${taskTitle}：${details.body}`,
      workspace,
      priority: details.priority ?? "high",
      created_at: Date.now(),
    };
  }

  handleFrame(frame, context = {}) {
    const method = frame?.method;
    const details = REQUEST_METHODS.get(method);
    if (details) {
      const key = requestKey(frame);
      if (!this.state.requests[key] && !this.state.delivered[key]) {
        const id = notificationId(key);
        this.state.requests[key] = { id, requestId: requestId(frame), createdAt: Date.now() };
        this.state.outbox.push({
          operation: "notify",
          id,
          requestKey: key,
          dueAt: Date.now() + this.config.graceMs,
          attempts: 0,
          payload: { id, ...this.contextPayload(context, details) },
          audioAttempted: false,
          audioBase64: null,
        });
        this.persist();
        this.schedule(this.config.graceMs);
      }
      return;
    }

    if (method === "serverRequest/resolved") {
      const resolvedId = requestId(frame);
      const matches = Object.entries(this.state.requests).filter(([key, item]) => item.requestId === resolvedId || key.endsWith(`|${resolvedId}`));
      for (const [key, item] of matches) {
        const queuedIndex = this.state.outbox.findIndex((entry) => entry.operation === "notify" && entry.id === item.id);
        if (queuedIndex >= 0) this.state.outbox.splice(queuedIndex, 1);
        if (this.state.delivered[key] && !this.state.outbox.some((entry) => entry.operation === "cancel" && entry.id === item.id)) {
          this.state.outbox.push({ operation: "cancel", id: item.id, requestKey: key, dueAt: Date.now(), attempts: 0 });
        }
        delete this.state.requests[key];
      }
      if (matches.length) {
        this.persist();
        this.schedule(0);
      }
      return;
    }

    if (method === "turn/completed") {
      const params = frame.params ?? {};
      const turn = params.turn ?? {};
      const status = turn.status ?? params.status ?? "completed";
      if (status === "completed" && !this.config.notifyCompleted) return;
      if (!["completed", "failed", "interrupted"].includes(status)) return;
      const key = `${params.threadId ?? "thread"}|${turn.id ?? params.turnId ?? "turn"}|turn-${status}`;
      const id = notificationId(key);
      if (this.state.outbox.some((entry) => entry.id === id) || Object.values(this.state.delivered).some((entry) => entry.id === id)) return;
      const message = status === "completed"
        ? { kind: "completed", title: "Codex 任务已完成", body: "任务已经结束，可以回来查看结果。", priority: "normal" }
        : { kind: "failed", title: status === "failed" ? "Codex 任务失败" : "Codex 任务已中断", body: cleanText(turn.error?.message, 240) || "任务已停止，需要你回来处理。", priority: "high" };
      this.state.outbox.push({
        operation: "notify",
        id,
        requestKey: key,
        dueAt: Date.now(),
        attempts: 0,
        payload: { id, ...this.contextPayload(context, message) },
        audioAttempted: false,
        audioBase64: null,
      });
      this.persist();
      this.schedule(0);
    }
  }

  enqueueTest(context = {}) {
    const key = `manual|${Date.now()}|${crypto.randomUUID()}`;
    const id = notificationId(key);
    this.state.outbox.push({
      operation: "notify",
      id,
      requestKey: key,
      dueAt: Date.now(),
      attempts: 0,
      payload: { id, ...this.contextPayload(context, { kind: "test", title: "Codex 曼波通知测试", body: "通知链路工作正常。", priority: "normal" }) },
      audioAttempted: false,
      audioBase64: null,
    });
    this.persist();
    this.schedule(0);
    return { ok: true, id };
  }

  schedule(delayMs = 0) {
    if (this.closed || this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }

  async synthesize(text) {
    const response = await this.fetchImpl(this.config.fishUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.fishKey}`,
        "Content-Type": "application/json",
        model: this.config.fishModel,
      },
      body: JSON.stringify({ text, reference_id: this.config.fishReferenceId, format: "mp3" }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`voice HTTP ${response.status}`);
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length < 3 || !(audio.subarray(0, 3).toString("ascii") === "ID3" || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0))) {
      throw new Error("voice response was not MP3");
    }
    return audio.toString("base64");
  }

  async sendOperation(entry) {
    const headers = { Authorization: `Bearer ${this.config.controllerToken}`, "Content-Type": "application/json" };
    if (entry.operation === "cancel") {
      const response = await this.fetchImpl(`${this.config.serverUrl}/v1/notifications/${entry.id}/cancel`, {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok && response.status !== 404) throw new Error(`cancel HTTP ${response.status}`);
      return;
    }

    if (this.config.fishKey && !entry.audioAttempted) {
      entry.audioAttempted = true;
      try {
        entry.audioBase64 = await this.synthesize(`${entry.payload.title}。${entry.payload.body}`);
      } catch (error) {
        entry.audioError = cleanText(error?.message, 120);
      }
      this.persist();
    }
    const response = await this.fetchImpl(`${this.config.serverUrl}/v1/notifications`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...entry.payload, audio_base64: entry.audioBase64 || undefined }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`notify HTTP ${response.status}`);
  }

  async drain() {
    if (this.running || this.closed) return;
    this.reloadConfig();
    const configured = this.config.enabled && this.config.serverUrl && this.config.controllerToken.length >= 32;
    if (!configured) {
      this.schedule(60_000);
      return;
    }
    this.running = true;
    try {
      while (!this.closed) {
        const now = Date.now();
        const index = this.state.outbox.findIndex((entry) => Number(entry.dueAt ?? 0) <= now);
        if (index < 0) break;
        const entry = this.state.outbox[index];
        try {
          await this.sendOperation(entry);
          this.state.outbox.splice(index, 1);
          if (entry.operation === "notify") {
            this.state.delivered[entry.requestKey] = { id: entry.id, sentAt: Date.now() };
          } else {
            delete this.state.delivered[entry.requestKey];
          }
          this.state.lastSuccessAt = new Date().toISOString();
          this.state.lastError = null;
          this.persist();
        } catch (error) {
          entry.attempts = Number(entry.attempts ?? 0) + 1;
          entry.dueAt = Date.now() + Math.min(300_000, 2_000 * (2 ** Math.min(entry.attempts - 1, 7)));
          this.state.lastError = cleanText(error?.message ?? error, 200);
          this.persist();
          this.logger.warn?.(`[attention] delivery deferred: ${this.state.lastError}`);
          break;
        }
      }
    } finally {
      this.running = false;
      if (!this.closed && this.state.outbox.length) {
        const next = Math.min(...this.state.outbox.map((entry) => Number(entry.dueAt ?? Date.now())));
        this.schedule(Math.max(25, next - Date.now()));
      }
    }
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
