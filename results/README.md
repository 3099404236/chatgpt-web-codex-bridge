# 验证结果

2026-08-11 在 Windows 本地执行：

~~~powershell
cd code
npm run check
npm test
~~~

语法检查通过；Node.js 测试为 52 项通过、0 项失败。覆盖范围包括：

- Responses 普通 JSON、SSE 完成事件和失败终态；
- 同一 ChatGPT 对话中的多轮工具循环与增量输入；
- 桥接重启后的 URL 映射恢复；
- 暂态失败保留旧 URL，对话明确失效后的结构化检查点交接；
- 相同完成请求去重，避免重复网页发送和工具执行；
- Chrome DevTools MCP 页面解析、长文本分块和完成按钮状态识别；
- Thinking 中间态、Cloudflare 网关页和对话不存在页面的区分；
- shell、shell_command、YAML/JSON 工具协议和 Windows 字符串修复；
- 原生 apply_patch 与工作区内受限后备补丁；
- 工作区、任务、人工阶段门控和 App Server 事件持久化。

测试套件使用构造页面和协议样例，不保存真实 ChatGPT 对话。真实登录页面的 DOM、Chrome 权限握手和网络网关行为仍需要运行时观察。
