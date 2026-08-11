#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE = process.env.WEB_AGENT_SUPERVISOR_URL ?? "http://127.0.0.1:8770";

async function request(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Supervisor returned ${response.status}.`);
  return payload;
}

function result(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

const server = new McpServer({ name: "codex-web-workflow", version: "0.1.0" });

server.registerTool("workflow_create_task", {
  description: "Create or select the persistent dashboard task for a workspace. Use at the start of a new task.",
  inputSchema: {
    workspace_path: z.string().describe("Absolute workspace directory"),
    title: z.string().min(1).describe("Short task title"),
  },
}, async ({ workspace_path, title }) => {
  const workspace = await request("/api/workspaces/register", { path: workspace_path });
  return result(await request("/api/tasks/ensure", { workspaceId: workspace.id, title }));
});

server.registerTool("workflow_publish", {
  description: "Append visible content to the current workflow stage without changing stages.",
  inputSchema: {
    task_id: z.string(),
    stage: z.enum(["discussion", "specification", "decomposition", "execution", "review", "completed"]),
    text: z.string().min(1),
    kind: z.string().optional(),
  },
}, async ({ task_id, stage, text, kind }) => result(await request(`/api/tasks/${task_id}/entry`, {
  stage, text, kind: kind || "note",
})));

server.registerTool("workflow_advance", {
  description: "Advance exactly one workflow stage. Call only after the user explicitly approves moving to the next stage in the current conversation.",
  inputSchema: { task_id: z.string(), approval_note: z.string().min(1) },
}, async ({ task_id, approval_note }) => result(await request(`/api/tasks/${task_id}/advance`, { note: approval_note })));

server.registerTool("workflow_back", {
  description: "Move exactly one workflow stage backward when the user requests revision.",
  inputSchema: { task_id: z.string(), reason: z.string().min(1) },
}, async ({ task_id, reason }) => result(await request(`/api/tasks/${task_id}/back`, { note: reason })));

server.registerTool("workflow_pause", {
  description: "Pause or resume the persistent workflow without losing any prior sections.",
  inputSchema: { task_id: z.string(), paused: z.boolean(), note: z.string().optional() },
}, async ({ task_id, paused, note }) => result(await request(`/api/tasks/${task_id}/pause`, { paused, note })));

server.registerTool("delegate_to_omp", {
  description: "Optionally delegate one tiny, fully specified implementation microtask to DeepSeek V4 Flash through OMP. Never call unless the user explicitly requests or approves this delegation.",
  inputSchema: {
    task_id: z.string(),
    objective: z.string().min(1),
    files: z.array(z.string()).min(1).max(2),
    forbidden_paths: z.array(z.string()).optional(),
    test_command: z.string().min(1),
  },
}, async ({ task_id, objective, files, forbidden_paths, test_command }) => result(await request("/api/workers/delegate", {
  taskId: task_id,
  objective,
  files,
  forbiddenPaths: forbidden_paths || [],
  testCommand: test_command,
})));

server.registerTool("worker_cancel", {
  description: "Cancel a running optional OMP worker.",
  inputSchema: { worker_id: z.string() },
}, async ({ worker_id }) => result(await request(`/api/workers/${worker_id}/cancel`, {})));

await server.connect(new StdioServerTransport());

