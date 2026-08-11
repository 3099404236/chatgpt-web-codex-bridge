# Codex Web 工作台

这是一个本机实验工具：让 Codex CLI 继续负责文件、终端、补丁、Skills 和 MCP 工具，同时把主模型请求临时转发到已登录的 ChatGPT 网页。

当前公开版本为 `v0.2.0`。与初代最小桥接器相比，这一版新增既有 Chrome 标签页复用、持久化会话 URL、结构化恢复检查点、请求去重、长文本分块、工作台、阶段门控和可选微任务委托。

它不是 OpenAI 官方的 ChatGPT 网页 API，也不尝试绕过登录、验证码、风控或用量限制。网页结构变化时，桥接可能需要维护。

## 已实现

- 在任意 VS Code 目录运行 `codex-web`，当前目录自动成为工作区。
- 后台桥接、工作流面板和 Codex App Server 会常驻并复用，不再每轮关闭浏览器。
- 通过 Google 官方 `chrome-devtools-mcp` 控制 Chrome；Chrome 150/151 默认 profile 的已知握手缺陷出现时，通过本机 Browser Relay 扩展复用已经打开的 `chatgpt.com` 标签页。
- 同一 Codex 任务的工具循环留在同一 ChatGPT 对话；会话映射持久化到本机，桥接重启后仍可恢复原 URL。
- Codex 使用独立的全局运行目录 `~/.web-agent/codex-home`；在 TUI 内输入 `/resume` 可选择旧任务。
- 本地工作台按“工作区 → 任务”长期保留记录，右侧按讨论、规格、拆分、执行、复核、完成从上到下显示。
- 工作流阶段只能在用户明确同意后，由 `workflow_advance` 前进一层；可后退或暂停。
- Codex App Server 的命令、命令输出、补丁 diff、计划、MCP 调用和完成状态通过本地代理送到工作台。
- Exa 远程 MCP 已写入隔离配置：`https://mcp.exa.ai/mcp`。
- OMP 的 `opencode-go/deepseek-v4-flash:max` 是可选微任务工人，不会自动使用。
- 两项 Skills：`stage-gated-workflow` 与 `microtask-delegator`。
- Responses JSON/SSE、函数工具、原生 `apply_patch`、错误检测、一次网页错误重试和本地审计日志。

## 安装

在本仓库执行：

```powershell
npm install
.\scripts\install-codex-web.ps1
```

安装器会在已经位于 PATH 的 `D:\npm-global` 中创建 `codex-web.cmd`。源码仍留在本仓库；不要移动或删除本仓库，除非重新安装启动器。

## Chrome 首次授权

Chrome 151 已满足自动连接要求。运行：

```powershell
codex-web setup chrome
```

先尝试在打开的 `chrome://inspect/#remote-debugging` 页面启用 Remote debugging。Chrome 150/151 的默认 profile 可能出现官方已知问题：端口存在但 `/json/version` 返回 404，`chrome-devtools-mcp` 无法完成握手。

此时使用已准备好的 fallback：

1. 打开 `chrome://extensions` 并启用开发者模式；
2. 点击“加载已解压的扩展程序”；
3. 选择 `C:\Users\<user>\.web-agent\browser-relay-extension`；
4. 扩展角标显示 `on` 后，桥接即可复用当前标签页。

该扩展只把 `chrome.debugger` 的 CDP 消息转发到本机 `127.0.0.1:9224`，OMP 不作为主模型或主 Agent。保留一个已登录的 ChatGPT 标签页。

旧版 Playwright 模式仍保留用于独立的专用浏览器 profile。它不能直接复用 Chrome 150/151 的默认 profile：直连 `DevToolsActivePort` 的完整 WebSocket 仍会卡在握手，而 Playwright 直连 Browser Relay 会遇到 Relay 合成 `tab` target 与 Playwright 目标类型不兼容。现有 Chrome 模式因此通过 Relay + Chrome DevTools MCP 连接，并使用 CDP 键盘事件提交完整多行提示。后续轮次会导航回已保存的同一 ChatGPT 对话 URL；只有历史分叉、达到轮换阈值或新任务才创建新对话。

检查状态：

```powershell
codex-web doctor
```

## 日常使用

在任意项目目录的 VS Code 终端中：

```powershell
codex-web
```

启动后直接聊天。关闭终端不会删除任务。下次回到任何目录再次运行 `codex-web`，然后在 Codex 内输入：

```text
/resume
```

从 Codex 自己的任务选择器继续旧任务。恢复后，桥接会根据持久化映射回到对应的 ChatGPT 对话；如果网页对话已被删除，才会退回新对话并携带当前 Codex 上下文。

打开可视化工作台：

```powershell
codex-web dashboard
```

地址固定为 `http://127.0.0.1:8770/`，只监听本机。

## 可选 OMP / DeepSeek V4 Flash

不要把密钥写进仓库、PowerShell 命令行或环境配置文件。首次使用前运行：

```powershell
codex-web auth opencode
```

在打开的 OMP 中输入 `/login opencode-go`，按交互提示粘贴已经轮换的新密钥。凭据由 OMP 的 `codex-web` profile 持久保存，以后不必每次输入。

V4 Flash 只在用户明确要求或批准后通过 `delegate_to_omp` 使用。每个任务必须：

- 只有一个目标；
- 只允许一到两个文件；
- 指定禁止路径；
- 指定一条准确测试命令；
- 默认不超过 150 行 diff；
- 最多重试一次，而且必须增加诊断信息或继续拆小；
- 最终由主 GPT 检查实际 diff 并独立运行测试。

## 工作流

阶段固定为：

1. 讨论
2. 规格确认
3. 任务拆分
4. 执行 / OMP
5. GPT 复核
6. 完成

到达阶段末尾时，模型只能询问是否继续。没有用户在当前对话中的明确同意，不得调用 `workflow_advance`。完成过的板块只是折叠或向上滚动，不会被新阶段替换。

## 本机数据

运行数据位于：

```text
C:\Users\<user>\.web-agent\
  state.json                 工作区、任务、阶段与事件
  bridge-sessions.json       Codex 会话到 ChatGPT URL 的映射
  codex-home\                隔离的 Codex 配置、任务历史和 Skills
  logs\                      桥接、面板、App Server 与代理日志
```

用户粘贴到聊天中的 API key 不会复制到这些文件。应当撤销已经在聊天中暴露过的 key，再用 OMP 的交互登录保存新 key。

## 端口与架构

```text
Codex TUI
  -> ws://127.0.0.1:8772      事件记录代理
  -> ws://127.0.0.1:8771      Codex App Server
  -> http://127.0.0.1:8766/v1 Responses 网页桥接
  -> Chrome DevTools MCP
  -> 已登录的 ChatGPT 标签页

Dashboard http://127.0.0.1:8770
  <- Codex App Server 事件
  <- ChatGPT 会话映射
  <- OMP RPC 实时事件

Browser Relay ws/http://127.0.0.1:9224
  <-> 一次性加载的 Chrome debugger 扩展（Chrome 150/151 fallback）
```

端口全部绑定到 `127.0.0.1`。当前 Codex 配置按用户要求使用 `danger-full-access`；这意味着主 Codex 可访问工作区外的本机文件和网络，使用时应审阅任务内容。OMP 委托仍通过允许文件清单和任务提示限制范围，但这不是操作系统级沙箱。

## 长文本、工具协议与页面恢复

桥接会保留所有允许传给网页模型的 `function` / `custom` 工具名称、必填参数和参数类型，只压缩重复说明、示例、标题等 schema 噪声。过长的 Codex developer 提示会替换为一份固定、可审计的代理规则摘要；用户消息和工具结果不会因此被截断。

长提示按块写入网页编辑器，并使用页面内缓冲区校验完整长度，避免把十几 KB 文本直接塞进一次 DevTools 调用。工具控制协议仍直接放在提示中，不依赖附件识别；真正的大型参考文档可以另行采用文件附件通道。

如果页面仍显示旧的“停止生成”或 `Thinking` 状态，桥接会先等待；默认三分钟没有进展才刷新当前 ChatGPT URL，一次刷新后仍会继续等待。遇到 Cloudflare `502/503/504`、`Gateway time-out` 或 `upstream connect error` 整页错误时，桥接按退避时间等待并刷新同一个 URL，不新建标签页，也不在结果未知时自动重发本轮提示。

网页请求失败和网页对话失效是两个独立状态。普通超时、断流、Thinking、网关错误、标签页关闭和 DevTools 断线都只记为暂态失败，并永久保留已经映射的 ChatGPT URL。只有页面连续三次明确报告 `Conversation not found`、`Unable to load conversation` 或无权访问，才允许建立替代对话；替代对话接收本地结构化检查点和最近任务增量，不接收完整历史重放。每次成功轮次都会更新检查点，其中包含原始目标、最近上下文、最后完成结果和同步位置。

相同的已完成 Responses 请求再次到达时，桥接直接返回本地缓存结果，避免重复网页发送和重复工具执行。历史前缀暂时对不上时也会留在旧 URL，只发送最近可恢复的增量。

流式请求最终会明确发出 `response.completed` 或 `response.failed`，不会只断开连接而不给 Codex 终态。

可调环境变量：

```text
BRIDGE_DEVELOPER_PASSTHROUGH_CHARS=2400
BRIDGE_INPUT_CHUNK_CHARS=2000
BRIDGE_STALE_RELOAD_MS=180000
BRIDGE_INTERIM_REFRESH_MS=180000
BRIDGE_INTERIM_FAILURE_MS=300000
BRIDGE_GATEWAY_RETRY_DELAYS_MS=30000,120000,180000
BRIDGE_HARD_CONVERSATION_FAILURES=3
BRIDGE_STRUCTURED_FORCE_STOP_MS=15000
```

## 开发与验证

```powershell
npm run check
npm test
node .\scripts\smoke-agent-loop.mjs --long-only
node .\scripts\smoke-agent-loop.mjs --tool-only
```

主要诊断入口：

- 桥接：`http://127.0.0.1:8766/debug`
- 面板状态：`http://127.0.0.1:8770/api/state`
- App Server：`http://127.0.0.1:8771/healthz`
- 日志：`~/.web-agent/logs/`
