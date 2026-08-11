import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const STAGES = [
  "discussion",
  "specification",
  "decomposition",
  "execution",
  "review",
  "completed",
];

function now() {
  return new Date().toISOString();
}

function freshState() {
  return { version: 1, workspaces: {}, tasks: {}, sessions: {}, workers: {}, events: [] };
}

function normalizePath(value) {
  return path.resolve(String(value)).replace(/[\\/]+$/, "").toLowerCase();
}

export class StateStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this.state = freshState();
    this.listeners = new Set();
    this.load();
  }

  load() {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
      this.state = { ...freshState(), ...parsed };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      renameSync(this.filePath, backup);
      this.state = freshState();
    }
  }

  async save() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(temporary, this.filePath);
  }

  snapshot() {
    return structuredClone(this.state);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async emit(type, payload = {}) {
    const event = { id: randomUUID(), at: now(), type, ...payload };
    this.state.events.push(event);
    if (this.state.events.length > 2000) this.state.events.splice(0, 500);
    await this.save();
    for (const listener of this.listeners) listener(event);
    return event;
  }

  async registerWorkspace(workspacePath, displayName = null) {
    const normalized = normalizePath(workspacePath);
    let workspace = Object.values(this.state.workspaces).find(
      (candidate) => candidate.normalizedPath === normalized,
    );
    if (!workspace) {
      const unreferencedCorrupt = Object.values(this.state.workspaces).filter(
        (candidate) => candidate.path.includes("?") &&
          !Object.values(this.state.tasks).some((task) => task.workspaceId === candidate.id),
      );
      if (unreferencedCorrupt.length === 1) workspace = unreferencedCorrupt[0];
    }
    if (!workspace) {
      workspace = {
        id: `ws_${randomUUID()}`,
        path: path.resolve(workspacePath),
        normalizedPath: normalized,
        name: displayName || path.basename(path.resolve(workspacePath)),
        createdAt: now(),
        lastOpenedAt: now(),
      };
      this.state.workspaces[workspace.id] = workspace;
    } else {
      workspace.path = path.resolve(workspacePath);
      workspace.normalizedPath = normalized;
      workspace.name = displayName || path.basename(path.resolve(workspacePath));
      workspace.lastOpenedAt = now();
    }
    await this.emit("workspace.registered", { workspaceId: workspace.id, path: workspace.path });
    return workspace;
  }

  async ensureTask({ workspaceId, taskId, title, sessionKey } = {}) {
    let task = taskId ? this.state.tasks[taskId] : null;
    if (!task && sessionKey) {
      const session = this.state.sessions[sessionKey];
      if (session?.taskId) task = this.state.tasks[session.taskId] ?? null;
    }
    if (!task) {
      const resolvedWorkspaceId = workspaceId ?? Object.values(this.state.workspaces)
        .sort((a, b) => String(b.lastOpenedAt).localeCompare(String(a.lastOpenedAt)))[0]?.id ?? null;
      task = {
        id: taskId || `task_${randomUUID()}`,
        workspaceId: resolvedWorkspaceId,
        title: title || "未命名任务",
        stage: STAGES[0],
        status: "active",
        paused: false,
        createdAt: now(),
        updatedAt: now(),
        sections: STAGES.map((stage, index) => ({
          stage,
          status: index === 0 ? "active" : "pending",
          entries: [],
        })),
      };
      this.state.tasks[task.id] = task;
      await this.emit("task.created", { taskId: task.id, workspaceId: task.workspaceId });
    }
    if (sessionKey) {
      this.state.sessions[sessionKey] = {
        ...(this.state.sessions[sessionKey] ?? {}),
        taskId: task.id,
        workspaceId: task.workspaceId,
        updatedAt: now(),
      };
      await this.save();
    }
    return task;
  }

  async linkSession({ sessionKey, chatUrl = null, sessionId = null, title = null }) {
    const task = await this.ensureTask({ sessionKey, title });
    this.state.sessions[sessionKey] = {
      ...(this.state.sessions[sessionKey] ?? {}),
      taskId: task.id,
      workspaceId: task.workspaceId,
      bridgeSessionId: sessionId,
      chatUrl,
      updatedAt: now(),
    };
    await this.emit("session.linked", { taskId: task.id, sessionKey, chatUrl, sessionId });
    return { task, session: this.state.sessions[sessionKey] };
  }

  async addEntry(taskId, stage, text, kind = "note", metadata = {}) {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const section = task.sections.find((candidate) => candidate.stage === stage);
    if (!section) throw new Error(`Unknown stage: ${stage}`);
    const entry = { id: randomUUID(), at: now(), kind, text: String(text), metadata };
    section.entries.push(entry);
    task.updatedAt = now();
    await this.emit("task.entry", { taskId, stage, entry });
    return entry;
  }

  async advance(taskId, note = "") {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (task.paused) throw new Error("Task is paused. Resume it before advancing.");
    const index = STAGES.indexOf(task.stage);
    if (index < 0 || index === STAGES.length - 1) return task;
    task.sections[index].status = "completed";
    if (note) task.sections[index].entries.push({ id: randomUUID(), at: now(), kind: "gate", text: note });
    task.stage = STAGES[index + 1];
    task.sections[index + 1].status = task.stage === "completed" ? "completed" : "active";
    task.status = task.stage === "completed" ? "completed" : "active";
    task.updatedAt = now();
    await this.emit("workflow.advanced", { taskId, from: STAGES[index], to: task.stage });
    return task;
  }

  async back(taskId, note = "") {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const index = STAGES.indexOf(task.stage);
    if (index <= 0) return task;
    task.sections[index].status = "pending";
    task.stage = STAGES[index - 1];
    task.sections[index - 1].status = "active";
    task.status = "active";
    task.updatedAt = now();
    if (note) task.sections[index - 1].entries.push({ id: randomUUID(), at: now(), kind: "gate", text: note });
    await this.emit("workflow.back", { taskId, from: STAGES[index], to: task.stage });
    return task;
  }

  async pause(taskId, paused, note = "") {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    task.paused = Boolean(paused);
    task.status = task.paused ? "paused" : task.stage === "completed" ? "completed" : "active";
    task.updatedAt = now();
    if (note) await this.addEntry(taskId, task.stage, note, "gate");
    await this.emit(task.paused ? "workflow.paused" : "workflow.resumed", { taskId });
    return task;
  }

  async createWorker({ taskId, objective, files, testCommand, model }) {
    const worker = {
      id: `worker_${randomUUID()}`,
      taskId,
      objective,
      files,
      testCommand,
      model,
      status: "queued",
      attempts: 1,
      output: [],
      createdAt: now(),
      startedAt: null,
      completedAt: null,
      result: null,
    };
    this.state.workers[worker.id] = worker;
    await this.emit("worker.queued", { taskId, workerId: worker.id, model });
    return worker;
  }

  async updateWorker(workerId, patch) {
    const worker = this.state.workers[workerId];
    if (!worker) throw new Error(`Unknown worker: ${workerId}`);
    Object.assign(worker, patch);
    await this.emit("worker.updated", { taskId: worker.taskId, workerId, patch });
    return worker;
  }
}

export { STAGES };
