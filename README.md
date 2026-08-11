# Codex Web 工作台

这是一个 Windows 本地实验工具：保留 Codex CLI 的文件、终端、补丁、Skills 与 MCP 工具循环，同时把主模型请求临时转发到用户已经登录的 ChatGPT 网页。

> 本项目不是 OpenAI 官方的 ChatGPT 网页 API，也不会把 ChatGPT 订阅转换成 API 额度。它不绕过登录、验证码、用量限制或网站风控。网页结构和浏览器连接机制变化时，桥接器可能需要维护。

## v0.2 更新

初代 `v0.1` 验证了 Responses JSON/SSE、同对话工具续轮和补丁协议。`v0.2` 把它扩展为可恢复的本地工作台：

- 在任意 VS Code 目录运行 `codex-web`，自动把当前目录注册为工作区；
- 通过 Chrome DevTools MCP 控制已有 Chrome，会话失败时可使用本机 Browser Relay 复用已登录标签页；
- 持久保存 Codex 任务到 ChatGPT 对话 URL 的映射，桥接重启或 `/resume` 后优先返回旧 URL；
- 不再按固定轮数或字符数主动轮换对话；暂态网络失败只刷新同一 URL；
- 只有连续三次明确出现对话不存在或无权访问，才建立替代对话；
- 替代对话只接收结构化检查点和最近增量，不重放全部历史；
- 对已完成的相同 Responses 请求返回本地缓存，避免重复发消息和重复执行工具；
- 长提示分块写入并校验长度，`Thinking` 等中间占位符不会被当作最终回答；
- 新增工作区/任务面板、六阶段人工门控、App Server 事件流和可选 OMP 微任务委托；
- 自动测试从 30 项增加到 52 项，覆盖恢复、去重、检查点、Chrome MCP、工作流状态和协议修复。

## 架构

~~~text
Codex TUI
  -> ws://127.0.0.1:8772      App Server 事件记录代理
  -> ws://127.0.0.1:8771      Codex App Server
  -> http://127.0.0.1:8766    Responses 兼容网页桥接
  -> Chrome DevTools MCP
  -> 已登录的 ChatGPT 标签页

Dashboard http://127.0.0.1:8770
  <- 工作区、任务、阶段和运行事件
  <- ChatGPT 会话 URL 映射
  <- 可选 OMP 工人事件

Browser Relay ws/http://127.0.0.1:9224
  <-> Chrome debugger 扩展，仅在官方自动连接失败时使用
~~~

Codex 仍然是外层 Agent：它声明工具、执行命令和补丁，并把工具结果送入下一轮。网页模型每轮只返回一个工具调用或最终回答。桥接器负责协议转换、页面完成检测、会话恢复和 Responses 终态事件。

## 安装与运行

需要 Windows、Node.js 20+、npm、Chrome，以及本机 Codex CLI。

~~~powershell
cd code
npm install
.\scripts\install-codex-web.ps1

# 在任意项目目录中
codex-web
~~~

恢复旧 Codex 任务时，在 TUI 中使用 `/resume`。打开可视化工作台：

~~~powershell
codex-web dashboard
~~~

Chrome 首次授权、Browser Relay fallback、OMP 登录、环境变量和诊断入口见 [code/README.md](code/README.md)。

## 验证

2026-08-11 在 Windows 本地执行：

~~~powershell
cd code
npm run check
npm test
~~~

结果为 52 项测试通过、0 项失败。测试不依赖真实 ChatGPT 对话；真实网页登录、DOM 变化和 Cloudflare 故障仍需要人工观察。

## 安全边界

公开仓库不包含：

- ChatGPT Cookie、浏览器 profile 和登录状态；
- Codex 历史、真实对话、运行日志、截图和本地状态数据库；
- API key、DPAPI 密钥文件或 `AI项目启动包-本机私用.zip`；
- `node_modules` 和临时构建缓存。

全部服务默认只监听 `127.0.0.1`。当前实验配置按用户选择允许 Codex 使用 `danger-full-access`，因此应只处理可信任务，并审查网页模型提出的工具操作。

## 报告与版本

- [v0.2 中文工程报告](paper/main.pdf)
- [个人主页版本页](https://3099404236.github.io/publications/chatgpt-web-codex-bridge.html)
- [v0.1 PDF](https://3099404236.github.io/papers/chatgpt-web-codex-bridge-v0.1.pdf)
- v0.2 PDF 将随本次发布同步到个人主页

## 许可

本项目按 [CC BY 4.0](LICENSE) 发布。自动化使用网页产品时，使用者仍需自行确认适用的产品条款、组织政策和数据边界。
