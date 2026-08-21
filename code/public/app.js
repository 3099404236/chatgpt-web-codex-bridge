const labels = {
  discussion: "讨论",
  specification: "规格确认",
  decomposition: "任务拆分",
  execution: "执行 / OMP",
  review: "GPT 复核",
  completed: "完成",
};

let state = null;
let selected = localStorage.getItem("codex-web-task");
let refreshPromise = null;
let refreshAgain = false;
let refreshTimer = null;
const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>\"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#039;",
})[char]);

async function loadState() {
  const overview = await fetch("/api/overview").then((response) => {
    if (!response.ok) throw new Error(`overview returned HTTP ${response.status}`);
    return response.json();
  });
  const tasks = Object.values(overview.tasks);
  if (!selected || !overview.tasks[selected]) {
    selected = tasks.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]?.id;
  }
  if (selected) {
    const task = await fetch(`/api/tasks/${encodeURIComponent(selected)}?entryLimit=100&textLimit=8000`).then((response) => {
      if (!response.ok) throw new Error(`task returned HTTP ${response.status}`);
      return response.json();
    });
    overview.tasks[selected] = task;
  }
  state = overview;
  render();
}

async function refresh() {
  if (refreshPromise) {
    refreshAgain = true;
    return refreshPromise;
  }
  refreshPromise = loadState();
  try {
    await refreshPromise;
  } finally {
    refreshPromise = null;
    if (refreshAgain) {
      refreshAgain = false;
      scheduleRefresh(25);
    }
  }
}

function scheduleRefresh(delay = 150) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refresh().catch(console.error);
  }, delay);
}

function render() {
  const groups = Object.values(state.workspaces).sort((left, right) => right.lastOpenedAt.localeCompare(left.lastOpenedAt));
  $("workspaces").innerHTML = groups.map((workspace) => `<section class="workspace"><h3 title="${escapeHtml(workspace.path)}">${escapeHtml(workspace.name)}</h3>${Object.values(state.tasks)
    .filter((task) => task.workspaceId === workspace.id)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((task) => `<button class="task ${task.id === selected ? "active" : ""}" data-task="${task.id}">${escapeHtml(task.title)}<small>${labels[task.stage]} · ${new Date(task.updatedAt).toLocaleString()}</small></button>`)
    .join("") || '<div class="task"><small>暂无任务</small></div>'}</section>`).join("");

  document.querySelectorAll("[data-task]").forEach((button) => {
    button.onclick = () => {
      selected = button.dataset.task;
      localStorage.setItem("codex-web-task", selected);
      scheduleRefresh(0);
    };
  });

  const task = state.tasks[selected];
  $("empty").hidden = Boolean(task);
  $("timeline").hidden = !task;
  if (!task) {
    $("title").textContent = "请选择一个任务";
    $("meta").textContent = "";
    return;
  }
  const workspace = state.workspaces[task.workspaceId];
  $("title").textContent = task.title;
  $("meta").textContent = workspace?.path || "未绑定工作目录";
  $("status").textContent = task.paused ? "已暂停" : task.status === "completed" ? "已完成" : `当前：${labels[task.stage]}`;
  $("timeline").innerHTML = task.sections.map((section) => {
    const omitted = Math.max(0, Number(section.totalEntries ?? section.entries.length) - section.entries.length);
    const notice = omitted ? `<div class="entry"><small>较早的 ${omitted} 条记录未在本页加载</small></div>` : "";
    const entries = section.entries.map((entry) => `<div class="entry ${escapeHtml(entry.kind)}"><small>${new Date(entry.at).toLocaleString()} · ${escapeHtml(entry.kind)}</small>${escapeHtml(entry.text)}</div>`).join("");
    return `<article class="stage ${section.stage} ${section.status}"><h2>${labels[section.stage]}<span>${section.status}</span></h2>${notice}${entries || '<div class="entry"><small>尚无记录</small></div>'}</article>`;
  }).join("");
}

const events = new EventSource("/api/events");
events.onmessage = () => scheduleRefresh();
refresh().catch(console.error);
