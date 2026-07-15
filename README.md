# ChatGPT Web to Codex Bridge

这是一个 Windows 本地实验工具：它把已经登录的 ChatGPT 网页临时封装成一个最小
Responses API 兼容端点，让独立的 Codex 窗口能够取得网页回答，并继续执行读文件、
运行命令、应用补丁和测试等多轮任务。

> 本项目是非官方实验桥接器，不是 OpenAI 官方 API，也不会把 ChatGPT 订阅转换成 API
> 额度。它不处理或绕过验证码、用量限制、登录限制或网站风控。

## 工作方式

~~~text
Codex 专用窗口
  -> localhost:8766/v1/responses
  -> 本地 Node.js 桥接器
  -> 可见的已登录 ChatGPT 网页
  -> 文本回答或结构化工具调用
  -> Codex 在本机执行工具并继续下一轮
~~~

桥接器按 Codex 的 prompt_cache_key 复用同一个网页对话，只向网页追加新工具结果；
达到轮次或字符阈值后才切换新对话。浏览器登录资料只保存在本机运行目录中，不属于
公开项目。

## 当前能力

- 普通 JSON 和 SSE Responses 输出；
- 同一任务的 ChatGPT 网页对话复用与增量续轮；
- shell、shell_command、update_plan 和原生 apply_patch 工具协议；
- 原生补丁受运行时拒绝后的受限后备补丁路径；
- 网页错误卡片单次重试、请求取消和本地审计日志；
- 独立 CODEX_HOME、模型目录与启动脚本，不修改全局 Codex 配置。

内置网页搜索目前没有接入。Codex 专用配置将其关闭，避免把本地兼容端点误认为
OpenAI 托管的 web_search 后端。

## 目录

~~~text
code/       桥接器实现、配置、启动脚本和自动化测试
paper/      中文技术报告源文件与 PDF
data/       数据边界说明
results/    验证结果说明
scripts/    PDF 构建和项目发布脚本
~~~

## 本地运行

需要 Node.js 20+、npm、Chrome 或 Edge，以及本机 Codex CLI。

~~~powershell
cd code
npm install
npm test
.\scripts\open-codex-web-window.ps1
~~~

首次启动时，在弹出的浏览器中手动登录 ChatGPT。详细配置、健康检查、直接 Responses
请求示例和调试开关见 [code/README.md](code/README.md)。

## 验证

公开版本在 Windows 本地通过了 30 项 Node.js 自动化测试，覆盖 Responses
序列化、SSE、同对话工具循环、补丁协议、错误重试、取消处理和路径约束。GitHub
Actions 另外从 Typst 源文件重新编译 PDF，用于检查文档可复现性。

## 安全边界

以下内容不会进入仓库：

- ChatGPT 浏览器配置和登录状态；
- Codex 会话数据库、运行日志和截图；
- node_modules、临时文件和构建渲染缓存；
- AI项目启动包-本机私用.zip 与其中的 DPAPI 加密密钥。

专用 Codex 窗口按当前实验配置使用 danger-full-access。它只适合在信任任务内容时运行；
关闭窗口即可结束该进程的权限。

## 报告与公开页面

- [PDF 技术报告](paper/main.pdf)
- [GitHub 仓库](https://github.com/3099404236/chatgpt-web-codex-bridge)
- [个人主页项目页](https://3099404236.github.io/publications/chatgpt-web-codex-bridge.html)
- [个人主页 PDF](https://3099404236.github.io/papers/chatgpt-web-codex-bridge-v0.1.pdf)

## 许可

本项目按 [CC BY 4.0](LICENSE) 发布。自动化网页产品可能随界面和服务规则变化；
使用者应自行确认其场景符合适用条款。
