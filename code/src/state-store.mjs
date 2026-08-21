import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const STAGES = [
  "discussion",
  "specification",
  "decomposition",
  "execution",
  "review",
  "completed",
];

const ENTITY_COLLECTIONS = {
  workspace: "workspaces",
  task: "tasks",
  session: "sessions",
  worker: "workers",
};

function now() {
  return new Date().toISOString();
}

function freshState() {
  return { version: 2, workspaces: {}, tasks: {}, sessions: {}, workers: {}, events: [] };
}

function normalizePath(value) {
  return path.resolve(String(value)).replace(/[\\/]+$/, "").toLowerCase();
}

function automatedEntry(entry) {
  return String(entry?.kind ?? "").startsWith("codex-");
}

function entryItemKey(entry) {
  const metadata = entry?.metadata ?? {};
  return [metadata.threadId, metadata.turnId, metadata.itemId].filter(Boolean).join(":");
}

function entryTurnKey(entry) {
  const metadata = entry?.metadata ?? {};
  return [metadata.threadId, metadata.turnId].filter(Boolean).join(":");
}

function taskRecord(task) {
  return {
    ...task,
    sections: task.sections.map((section) => ({
      stage: section.stage,
      status: section.status,
      entries: [],
    })),
  };
}

function restoreTask(value) {
  const task = { ...value };
  const sections = new Map((task.sections ?? []).map((section) => [section.stage, section]));
  task.sections = STAGES.map((stage, index) => ({
    stage,
    status: sections.get(stage)?.status ?? (index === 0 ? "active" : "pending"),
    entries: [],
  }));
  return task;
}

function compactTaskEntries(state) {
  let removedOutputFragments = 0;
  let removedDiffSnapshots = 0;
  let removedPlanSnapshots = 0;
  let trimmedAutomatedEntries = 0;
  for (const task of Object.values(state.tasks ?? {})) {
    const completedItems = new Set(
      task.sections
        .flatMap((section) => section.entries ?? [])
        .filter((entry) => entry.kind === "codex-commandExecution-completed")
        .map(entryItemKey)
        .filter(Boolean),
    );
    for (const section of task.sections ?? []) {
      const outputGroups = new Map();
      const lastReplaceableIndex = new Map();
      for (let index = 0; index < section.entries.length; index += 1) {
        const entry = section.entries[index];
        if (!["codex-diff", "codex-plan"].includes(entry.kind)) continue;
        const key = `${entry.kind}:${entryTurnKey(entry)}`;
        if (entryTurnKey(entry)) lastReplaceableIndex.set(key, index);
      }

      const compacted = [];
      for (let index = 0; index < section.entries.length; index += 1) {
        const entry = section.entries[index];
        if (entry.kind === "codex-command-output") {
          removedOutputFragments += 1;
          const key = entryItemKey(entry) || `unkeyed:${entry.id}`;
          if (!completedItems.has(key)) {
            const group = outputGroups.get(key) ?? { ...entry, kind: "codex-command-output-summary", text: "" };
            group.at = entry.at;
            group.text = `${group.text}${entry.text ?? ""}`;
            if (group.text.length > 40_000) {
              group.text = `[older command output compacted]\n${group.text.slice(-40_000)}`;
            }
            outputGroups.set(key, group);
          }
          continue;
        }
        if (["codex-diff", "codex-plan"].includes(entry.kind)) {
          const turnKey = entryTurnKey(entry);
          const key = `${entry.kind}:${turnKey}`;
          if (turnKey && lastReplaceableIndex.get(key) !== index) {
            if (entry.kind === "codex-diff") removedDiffSnapshots += 1;
            else removedPlanSnapshots += 1;
            continue;
          }
        }
        compacted.push(entry);
      }
      compacted.push(...outputGroups.values());
      compacted.sort((left, right) => String(left.at ?? "").localeCompare(String(right.at ?? "")));

      if (compacted.length > 2_000) {
        let excess = compacted.length - 2_000;
        section.entries = compacted.filter((entry) => {
          if (excess > 0 && automatedEntry(entry)) {
            excess -= 1;
            trimmedAutomatedEntries += 1;
            return false;
          }
          return true;
        });
      } else {
        section.entries = compacted;
      }
    }
  }
  return { removedOutputFragments, removedDiffSnapshots, removedPlanSnapshots, trimmedAutomatedEntries };
}

export class StateStore {
  constructor(filePath, { flushDelayMs = 25 } = {}) {
    this.legacyPath = path.resolve(filePath);
    this.databasePath = this.legacyPath.endsWith(".sqlite")
      ? this.legacyPath
      : this.legacyPath.replace(/\.json$/i, "") + ".sqlite";
    this.filePath = this.databasePath;
    this.flushDelayMs = flushDelayMs;
    this.state = freshState();
    this.listeners = new Set();
    this.pendingWrites = [];
    this.flushTimer = null;
    this.closed = false;

    mkdirSync(path.dirname(this.databasePath), { recursive: true });
    this.database = new DatabaseSync(this.databasePath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS entities (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS task_entries (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_entries_task_sequence
        ON task_entries(task_id, sequence);
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.statements = {
      upsertEntity: this.database.prepare(`
        INSERT INTO entities(entity_type, entity_id, data_json, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(entity_type, entity_id) DO UPDATE SET
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `),
      upsertEntry: this.database.prepare(`
        INSERT INTO task_entries(entry_id, task_id, stage, at, kind, text, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entry_id) DO UPDATE SET
          task_id = excluded.task_id,
          stage = excluded.stage,
          at = excluded.at,
          kind = excluded.kind,
          text = excluded.text,
          metadata_json = excluded.metadata_json
      `),
      deleteEntry: this.database.prepare("DELETE FROM task_entries WHERE entry_id = ?"),
      setMetadata: this.database.prepare(`
        INSERT INTO metadata(key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `),
    };
    this.load();
  }

  load() {
    const entityCount = Number(this.database.prepare("SELECT COUNT(*) AS count FROM entities").get().count);
    if (entityCount === 0 && existsSync(this.legacyPath) && this.legacyPath !== this.databasePath) {
      try {
        const parsed = JSON.parse(readFileSync(this.legacyPath, "utf8"));
        this.state = { ...freshState(), ...parsed, version: 2, events: [] };
        compactTaskEntries(this.state);
        const backup = `${this.legacyPath}.pre-sqlite.bak`;
        if (!existsSync(backup)) copyFileSync(this.legacyPath, backup);
        this.replaceDatabaseFromState();
        this.statements.setMetadata.run("legacy_state_path", this.legacyPath);
        this.statements.setMetadata.run("legacy_migrated_at", now());
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.statements.setMetadata.run("legacy_migration_error", message);
      }
    }

    const state = freshState();
    const rows = this.database.prepare("SELECT entity_type, entity_id, data_json FROM entities").all();
    for (const row of rows) {
      const collection = ENTITY_COLLECTIONS[row.entity_type];
      if (!collection) continue;
      const value = JSON.parse(row.data_json);
      state[collection][row.entity_id] = row.entity_type === "task" ? restoreTask(value) : value;
    }
    const entries = this.database.prepare(`
      SELECT entry_id, task_id, stage, at, kind, text, metadata_json
      FROM task_entries ORDER BY sequence
    `).all();
    for (const row of entries) {
      const task = state.tasks[row.task_id];
      const section = task?.sections.find((candidate) => candidate.stage === row.stage);
      if (!section) continue;
      section.entries.push({
        id: row.entry_id,
        at: row.at,
        kind: row.kind,
        text: row.text,
        metadata: JSON.parse(row.metadata_json),
      });
    }
    this.state = state;
  }

  replaceDatabaseFromState() {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.exec("DELETE FROM task_entries; DELETE FROM entities;");
      for (const [type, collection] of Object.entries(ENTITY_COLLECTIONS)) {
        for (const [id, value] of Object.entries(this.state[collection] ?? {})) {
          const record = type === "task" ? taskRecord(value) : value;
          this.statements.upsertEntity.run(type, id, JSON.stringify(record), value.updatedAt ?? now());
        }
      }
      for (const task of Object.values(this.state.tasks)) {
        for (const section of task.sections) {
          for (const entry of section.entries) this.writeEntry(task.id, section.stage, entry);
        }
      }
      this.statements.setMetadata.run("schema_version", "2");
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  writeEntity(type, id, value) {
    const record = type === "task" ? taskRecord(value) : value;
    this.statements.upsertEntity.run(type, id, JSON.stringify(record), value.updatedAt ?? now());
  }

  writeEntry(taskId, stage, entry) {
    this.statements.upsertEntry.run(
      entry.id,
      taskId,
      stage,
      entry.at,
      entry.kind,
      String(entry.text),
      JSON.stringify(entry.metadata ?? {}),
    );
  }

  enqueueWrite(operation) {
    if (this.closed) return Promise.reject(new Error("StateStore is closed."));
    return new Promise((resolve, reject) => {
      this.pendingWrites.push({ operation, resolve, reject });
      if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushPending(), this.flushDelayMs);
    });
  }

  flushPending() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.pendingWrites.length) return;
    const batch = this.pendingWrites.splice(0);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const item of batch) item.operation();
      this.database.exec("COMMIT");
      for (const item of batch) item.resolve();
    } catch (error) {
      this.database.exec("ROLLBACK");
      for (const item of batch) item.reject(error);
    }
    if (this.pendingWrites.length && !this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushPending(), this.flushDelayMs);
    }
  }

  async flush() {
    this.flushPending();
  }

  async save() {
    await this.flush();
    this.replaceDatabaseFromState();
  }

  snapshot({ includeEvents = true } = {}) {
    const snapshot = structuredClone(this.state);
    if (!includeEvents) snapshot.events = [];
    return snapshot;
  }

  overviewSnapshot() {
    const snapshot = this.snapshot({ includeEvents: false });
    for (const task of Object.values(snapshot.tasks)) {
      task.sections = task.sections.map((section) => ({ ...section, entries: [] }));
    }
    for (const worker of Object.values(snapshot.workers)) worker.output = [];
    snapshot.sessions = {};
    return snapshot;
  }

  taskSnapshot(taskId, { entryLimit = 100, textLimit = 8_000 } = {}) {
    const task = this.state.tasks[taskId];
    if (!task) return null;
    const snapshot = structuredClone(task);
    const limit = Math.max(1, Math.min(500, Number(entryLimit) || 100));
    const previewLimit = Math.max(1_000, Math.min(20_000, Number(textLimit) || 8_000));
    snapshot.sections = snapshot.sections.map((section) => ({
      ...section,
      totalEntries: section.entries.length,
      entries: section.entries.slice(-limit).map((entry) => {
        const text = String(entry.text ?? "");
        if (text.length <= previewLimit) return entry;
        return {
          ...entry,
          text: `${text.slice(0, previewLimit)}\n\n[页面预览已截断；完整记录仍保存在本机数据库中]`,
          textTruncated: true,
          fullTextLength: text.length,
        };
      }),
    }));
    return snapshot;
  }

  health() {
    const row = this.database.prepare("SELECT 1 AS ok").get();
    return { ok: row.ok === 1, databasePath: this.databasePath, pendingWrites: this.pendingWrites.length };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(type, payload = {}) {
    const event = { id: randomUUID(), at: now(), type, ...payload };
    for (const listener of this.listeners) listener(event);
    return event;
  }

  async emit(type, payload = {}) {
    const event = { id: randomUUID(), at: now(), type, ...payload };
    this.state.events.push(event);
    if (this.state.events.length > 500) this.state.events.splice(0, this.state.events.length - 500);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  async compact() {
    const entryStats = compactTaskEntries(this.state);
    const previousEvents = this.state.events.length;
    this.state.events = this.state.events.slice(-500).map(({ frame: _frame, ...event }) => event);
    const removedEvents = Math.max(0, previousEvents - this.state.events.length);
    const changed = removedEvents > 0 || Object.values(entryStats).some((count) => count > 0);
    if (changed) await this.save();
    return { changed, removedEvents, ...entryStats };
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
    await this.enqueueWrite(() => this.writeEntity("workspace", workspace.id, workspace));
    await this.emit("workspace.registered", { workspaceId: workspace.id, path: workspace.path });
    return workspace;
  }

  async ensureTask({ workspaceId, taskId, title, sessionKey } = {}) {
    let task = taskId ? this.state.tasks[taskId] : null;
    if (!task && sessionKey) {
      const session = this.state.sessions[sessionKey];
      if (session?.taskId) task = this.state.tasks[session.taskId] ?? null;
    }
    let created = false;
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
      created = true;
      await this.enqueueWrite(() => this.writeEntity("task", task.id, task));
      await this.emit("task.created", { taskId: task.id, workspaceId: task.workspaceId });
    }
    if (sessionKey) {
      const previous = this.state.sessions[sessionKey];
      if (!previous || previous.taskId !== task.id || previous.workspaceId !== task.workspaceId) {
        const session = {
          ...(previous ?? {}),
          taskId: task.id,
          workspaceId: task.workspaceId,
          updatedAt: now(),
        };
        this.state.sessions[sessionKey] = session;
        await this.enqueueWrite(() => this.writeEntity("session", sessionKey, session));
      }
    }
    if (!created && workspaceId && !task.workspaceId) await this.updateTask(task.id, { workspaceId });
    return task;
  }

  async updateTask(taskId, patch) {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    Object.assign(task, patch, { updatedAt: now() });
    await this.enqueueWrite(() => this.writeEntity("task", task.id, task));
    await this.emit("task.updated", { taskId, patch });
    return task;
  }

  async linkSession({ sessionKey, chatUrl = null, sessionId = null, title = null }) {
    const task = await this.ensureTask({ sessionKey, title });
    const session = {
      ...(this.state.sessions[sessionKey] ?? {}),
      taskId: task.id,
      workspaceId: task.workspaceId,
      bridgeSessionId: sessionId,
      chatUrl,
      updatedAt: now(),
    };
    this.state.sessions[sessionKey] = session;
    await this.enqueueWrite(() => this.writeEntity("session", sessionKey, session));
    await this.emit("session.linked", { taskId: task.id, sessionKey, chatUrl, sessionId });
    return { task, session };
  }

  findReplaceableEntry(section, kind, metadata) {
    if (!["codex-plan", "codex-diff", "codex-turn"].includes(kind) && !kind.endsWith("-completed")) return null;
    const itemKey = [metadata.threadId, metadata.turnId, metadata.itemId].filter(Boolean).join(":");
    const turnKey = [metadata.threadId, metadata.turnId].filter(Boolean).join(":");
    return section.entries.find((entry) => {
      if (entry.kind !== kind) return false;
      return itemKey ? entryItemKey(entry) === itemKey : Boolean(turnKey) && entryTurnKey(entry) === turnKey;
    }) ?? null;
  }

  async addEntry(taskId, stage, text, kind = "note", metadata = {}) {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const section = task.sections.find((candidate) => candidate.stage === stage);
    if (!section) throw new Error(`Unknown stage: ${stage}`);
    let entry = this.findReplaceableEntry(section, kind, metadata);
    if (entry) {
      Object.assign(entry, { at: now(), text: String(text), metadata });
    } else {
      entry = { id: randomUUID(), at: now(), kind, text: String(text), metadata };
      section.entries.push(entry);
    }
    let removed = null;
    if (section.entries.length > 2_000) {
      const removable = section.entries.findIndex(automatedEntry);
      [removed] = section.entries.splice(removable >= 0 ? removable : 0, 1);
    }
    task.updatedAt = now();
    await this.enqueueWrite(() => {
      this.writeEntity("task", task.id, task);
      this.writeEntry(task.id, stage, entry);
      if (removed && removed.id !== entry.id) this.statements.deleteEntry.run(removed.id);
    });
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
    const entry = note ? { id: randomUUID(), at: now(), kind: "gate", text: note, metadata: {} } : null;
    if (entry) task.sections[index].entries.push(entry);
    const from = STAGES[index];
    task.stage = STAGES[index + 1];
    task.sections[index + 1].status = task.stage === "completed" ? "completed" : "active";
    task.status = task.stage === "completed" ? "completed" : "active";
    task.updatedAt = now();
    await this.enqueueWrite(() => {
      this.writeEntity("task", task.id, task);
      if (entry) this.writeEntry(task.id, from, entry);
    });
    await this.emit("workflow.advanced", { taskId, from, to: task.stage });
    return task;
  }

  async back(taskId, note = "") {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const index = STAGES.indexOf(task.stage);
    if (index <= 0) return task;
    const from = STAGES[index];
    task.sections[index].status = "pending";
    task.stage = STAGES[index - 1];
    task.sections[index - 1].status = "active";
    task.status = "active";
    task.updatedAt = now();
    const entry = note ? { id: randomUUID(), at: now(), kind: "gate", text: note, metadata: {} } : null;
    if (entry) task.sections[index - 1].entries.push(entry);
    await this.enqueueWrite(() => {
      this.writeEntity("task", task.id, task);
      if (entry) this.writeEntry(task.id, task.stage, entry);
    });
    await this.emit("workflow.back", { taskId, from, to: task.stage });
    return task;
  }

  async pause(taskId, paused, note = "") {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    task.paused = Boolean(paused);
    task.status = task.paused ? "paused" : task.stage === "completed" ? "completed" : "active";
    task.updatedAt = now();
    const entry = note ? { id: randomUUID(), at: now(), kind: "gate", text: note, metadata: {} } : null;
    if (entry) task.sections.find((section) => section.stage === task.stage).entries.push(entry);
    await this.enqueueWrite(() => {
      this.writeEntity("task", task.id, task);
      if (entry) this.writeEntry(task.id, task.stage, entry);
    });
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
      updatedAt: now(),
    };
    this.state.workers[worker.id] = worker;
    await this.enqueueWrite(() => this.writeEntity("worker", worker.id, worker));
    await this.emit("worker.queued", { taskId, workerId: worker.id, model });
    return worker;
  }

  async updateWorker(workerId, patch) {
    const worker = this.state.workers[workerId];
    if (!worker) throw new Error(`Unknown worker: ${workerId}`);
    Object.assign(worker, patch, { updatedAt: now() });
    await this.enqueueWrite(() => this.writeEntity("worker", worker.id, worker));
    await this.emit("worker.updated", { taskId: worker.taskId, workerId, patch });
    return worker;
  }

  close() {
    if (this.closed) return;
    this.flushPending();
    this.closed = true;
    this.database.close();
  }
}

export { STAGES };
