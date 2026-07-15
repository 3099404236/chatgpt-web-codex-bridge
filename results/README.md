# 验证结果

2026-07-15 在 Windows 本地执行：

~~~powershell
cd code
npm test
~~~

结果为 30 项测试全部通过，0 项失败。测试覆盖：

- Responses JSON 与 SSE 事件；
- 同一 ChatGPT 对话中的多轮工具循环；
- 到达阈值后的对话轮换；
- shell、shell_command 和原生 apply_patch 解析；
- 补丁受拒后的受限后备路径；
- 网页错误重试、客户端取消与审计日志；
- 工作区外补丁路径拒绝。

运行日志和浏览器截图可能包含任务内容，故不作为公开结果提交。
