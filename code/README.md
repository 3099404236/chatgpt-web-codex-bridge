# ChatGPT 网页 → Codex Responses API 临时桥接

这是一个用于短期实验的本地桥接器：Codex 请求 `POST /v1/responses`，桥接器把文本填入一个可见的 `chatgpt.com` 浏览器页面，再把网页回答包装成 Responses API 返回。

当前范围：

- 支持普通 JSON 响应和 Codex 使用的 SSE 响应事件。
- 同一个 Codex 任务会通过稳定的 `prompt_cache_key` 绑定到同一个 ChatGPT 网页对话；工具执行后的下一轮继续使用原对话，不再每次回到首页。
- 续轮只发送 Codex 输入中新追加的内容，并剔除网页刚刚输出、随后被 Codex 回传的重复 assistant/tool-call 项；这避免在同一个网页对话里重复塞入完整历史。
- 默认一个网页对话最多承载 24 次网页回答或累计 180000 个输入/输出字符，达到任一阈值后才自动创建新对话，并用 Codex 当前的完整上下文衔接。
- 浏览器进程和登录配置会在桥接器运行期间一直复用。切换 Codex 任务时，桥接器会回到该任务已经保存的网页对话 URL；最多在内存中跟踪 8 个任务。
- 网页回答结束通过“新节点或回答文本变化 + 文本稳定 + 生成停止”共同判断；Codex 客户端断开时会自动取消当前网页生成，避免队列卡住。
- 使用工作区中的独立浏览器配置目录；首次需要在弹出的浏览器里手动登录。
- 支持把网页版输出的 fenced YAML 转成 Responses API `function_call`，并支持 Codex 原生补丁协议 `custom_tool_call(name=apply_patch)`；补丁由 Codex 客户端执行，不经过 PowerShell 字符串转义。默认只允许兼容旧版的 `shell`、当前版的 `shell_command`、`apply_patch` 和 `update_plan`。
- 默认转发 Codex 的代理指令，使网页版模型拿到文件编辑、验证和完成条件；如需缩短初始提示，可设置 `BRIDGE_INCLUDE_INSTRUCTIONS=0` 关闭。
- Codex 使用独立的 `config/chatgpt-web-models.json` 模型目录注册 `shell_command` 和 `apply_patch: freeform`，避免未知模型回退元数据导致补丁工具缺失。
- 网页返回通用错误卡片时默认点击一次 Retry/Regenerate；工具结果即使报告退出码 0，只要含 traceback、语法错误或补丁失败信息，也会被明确标成失败后再交给模型。
- 补丁模式默认是 `auto`：先走 Codex 原生 `apply_patch`；如果客户端报告 Windows 沙箱/审批运行时拒绝，下一次同补丁会改由 `scripts/apply-patch-fallback.mjs` 通过已注册的 `shell_command` 执行。后备脚本会把目标路径限制在当前工作目录内并拒绝 `.git` 元数据。
- 请求摘要、网页原始输出、解析结果、重试次数和对话 URL 默认追加到本地 `.runtime/bridge-logs/requests.jsonl`，用于定位多轮代理行为。
- 不处理或绕过验证码、用量限制及登录限制。

## 1. 安装并启动桥接器

```powershell
npm install
.\scripts\start-bridge.ps1
```

浏览器打开后，如果需要，请手动登录 ChatGPT。登录状态保存在 `data/chatgpt-profile/`。

健康检查：

```powershell
Invoke-RestMethod http://127.0.0.1:8766/health
```

## 2. 直接测试 Responses 接口

```powershell
$body = @{ model = "chatgpt-web"; input = "只回答：网页桥接成功" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8766/v1/responses -ContentType "application/json" -Body $body
```

## 3. 用隔离配置启动 Codex

保持桥接器窗口运行，再打开另一个 PowerShell：

```powershell
.\scripts\run-codex-web.ps1
```

也可以一次打开一个专用 Codex 窗口；如果桥接器尚未运行，脚本会在后台启动它并弹出登录用的 Chrome：

```powershell
.\scripts\open-codex-web-window.ps1
```

在安装了 Windows Terminal 的机器上，启动器会新建一个标题为 `Codex-Web` 的可见终端窗口；该窗口就是直接输入任务的地方。Chrome 只负责承载网页版模型，不需要在 Chrome 中手动复制任务。

这个窗口使用隔离的 `CODEX_HOME`、`model_provider = "chatgpt_web"`、`sandbox_mode = "danger-full-access"` 和交互式审批；模型推理请求不会走你原来的 Codex 模型 provider。按当前实验设置，该专用窗口不启用文件系统/命令沙箱，但不会改动你的全局 Codex 配置。这里使用旧式 `sandbox_mode` 是为了兼容本机 Codex CLI 0.130.0。

> 注意：`danger-full-access` 允许该专用 Codex 进程访问工作区外的本机文件和网络。只在你信任当前网页版对话及任务内容时使用；关闭该窗口即可结束这份权限。

隔离配置还关闭了插件市场、Apps、多代理和内置网页搜索，避免启动窗口时访问与这条模型链无关的远程服务；文件读写与命令执行工具仍然保留。

也可以做一次非交互验证：

```powershell
.\scripts\run-codex-web.ps1 "只回答：Codex 已连接网页桥接"
```

该脚本使用 `.runtime/codex-home/`，不会覆盖你当前的全局 Codex 配置。对应 provider 配置见 `config/codex-web.toml`，自定义模型元数据见 `config/chatgpt-web-models.json`。
脚本还会把 `127.0.0.1,localhost` 加入当前进程的 `NO_PROXY`，避免本机桥接请求被系统代理转发。

## 多轮工具循环

Codex 负责外层代理循环，网页模型每次只返回“下一次工具调用”或“最终回答”。读文件和运行测试通常返回 `function_call(shell)`；编辑文本文件返回原生 `custom_tool_call(apply_patch)`。Codex 执行工具后，把 `function_call_output` 或 `custom_tool_call_output` 放进下一次 Responses 请求。桥接器识别出这是同一任务后，会留在同一个 ChatGPT 网页对话里，只追加新的工具结果，因此可以连续执行“读文件 → 补丁修改 → 测试 → 根据错误再修改 → 最终回答”，直到网页模型返回 `type: final`。

## 调试

如果页面选择器失效，请查看 `artifacts/` 中自动保存的截图和 HTML。可以用环境变量覆盖常用设置：

`http://127.0.0.1:8766/debug` 会显示当前页面状态、每个任务绑定的 `chatUrl`、对话轮次、累计字符、换新次数以及最近请求的 `full-new-chat` / `incremental-same-chat` 路由结果。连续多轮后 `startCount` 仍为 `1` 表示浏览器上下文没有重开，`chatUrl` 不变且 `rotations` 为 `0` 表示网页对话也没有切换。

```powershell
$env:CHATGPT_BROWSER_EXECUTABLE = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:CHATGPT_WEB_URL = "https://chatgpt.com/"
$env:BRIDGE_PORT = "8766"
$env:BRIDGE_TOOL_ALLOWLIST = "shell,shell_command,apply_patch,update_plan"
$env:BRIDGE_INCLUDE_INSTRUCTIONS = "1"
$env:CHATGPT_WEB_ERROR_RETRIES = "1"
$env:BRIDGE_PATCH_MODE = "auto" # auto | native | shell
$env:BRIDGE_AUDIT_LOG = ".runtime\bridge-logs\requests.jsonl"
$env:CHATGPT_MAX_TURNS_PER_CHAT = "24"
$env:CHATGPT_MAX_CHARS_PER_CHAT = "180000"
$env:CHATGPT_MAX_REMEMBERED_SESSIONS = "8"
```

设置 `$env:BRIDGE_AUDIT_LOG = "off"` 可关闭持久日志。环境变量要在启动桥接器之前设置。

这里的会话复用只用于减少无意义的新对话和正确衔接上下文，不处理或规避网站的验证码、风控或使用限制。
