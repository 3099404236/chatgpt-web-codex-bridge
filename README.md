# Codex Web 工作台

这是一个 Windows 本地实验工具：保留 Codex CLI 的文件、终端、补丁、Skills 与 MCP 工具循环，同时把主模型请求临时转发到用户已经登录的 ChatGPT 网页。

> 本项目不是 OpenAI 官方的 ChatGPT 网页 API，也不会把 ChatGPT 订阅转换成 API 额度。它不绕过登录、验证码、用量限制或网站风控。网页结构和浏览器连接机制变化时，桥接器可能需要维护。

## v0.3 更新

初代 `v0.1` 验证了 Responses JSON/SSE、同对话工具续轮和补丁协议，`v0.2` 加入持久 URL、同页恢复和可视化工作台。`v0.3` 进一步解决多个任务并行时的标签页争抢和不可解释问题：

- 三条工作通道各自拥有独立 Chrome DevTools MCP 进程和固定标签页，可并行服务三个不同 Codex 任务；
- 会话亲和、租约代数、任务内串行和优先队列阻止两个任务互相选择、导航或刷新同一页面；
- VS Code 交互任务默认保留亲和关系 20 分钟，Research 批任务在队列清空后立即释放通道；
- 第四条通道固定为持久旁白，把每轮网页输入、输出和工具结果翻译成可读进度；
- 旁白离线时事件本地排队，恢复后补放，不阻塞主 Agent，也不静默丢失记录；
- 启动器重复探测直连 Chrome，并在一次预检不确定时保留已经健康的 3+1 拓扑；
- Windows UI Automation 只匹配 Chrome 的远程调试许可提示和精确“允许”按钮，提示消失后自动退出；
- 保留 v0.2 的持久 URL、同页故障恢复、结构化检查点、请求去重、长文本分块和明确 Responses 终态。

## 架构

~~~text
Codex TUI
  -> ws://127.0.0.1:8772      App Server 事件记录代理
  -> ws://127.0.0.1:8771      Codex App Server
  -> http://127.0.0.1:8766    Responses 兼容网页桥接
  -> Chrome DevTools MCP #1/#2/#3
  -> 三个已登录的 ChatGPT 工作标签页

Observer http://127.0.0.1:8766/observer
  -> Chrome DevTools MCP #4
  -> 一个持久旁白标签页
  <- 脱敏工作回合、离线队列与恢复补放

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

结果为 91 项测试通过、0 项失败。测试不依赖真实 ChatGPT 对话；真实网页登录、DOM 变化和 Cloudflare 故障仍需要现场观察。

## 安全边界

公开仓库不包含：

- ChatGPT Cookie、浏览器 profile 和登录状态；
- Codex 历史、真实对话、运行日志、截图和本地状态数据库；
- API key、DPAPI 密钥文件或 `AI项目启动包-本机私用.zip`；
- `node_modules` 和临时构建缓存。

全部服务默认只监听 `127.0.0.1`。当前实验配置按用户选择允许 Codex 使用 `danger-full-access`，因此应只处理可信任务，并审查网页模型提出的工具操作。

## 报告与版本

- [v0.3 中文工程报告](paper/main.pdf)
- [个人主页版本页](https://3099404236.github.io/publications/chatgpt-web-codex-bridge.html)
- [v0.1 PDF](https://3099404236.github.io/papers/chatgpt-web-codex-bridge-v0.1.pdf)
- [v0.2 PDF](https://3099404236.github.io/papers/chatgpt-web-codex-bridge-v0.2.pdf)
- v0.3 PDF 将随本次发布同步到个人主页

## 许可

本项目按 [CC BY 4.0](LICENSE) 发布。自动化使用网页产品时，使用者仍需自行确认适用的产品条款、组织政策和数据边界。
