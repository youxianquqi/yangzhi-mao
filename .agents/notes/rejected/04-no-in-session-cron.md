# 否决记录 04：禁止在前台陪聊会话内注册循环 `cron` / `/schedule` 定时任务

- **状态**：Rejected（长期有效）
- **背景**：最初设计外部 Agent 伴侣方案时，曾尝试让 Agent 在进入角色陪伴会话时自动调用宿主的会话内定时工具（`/schedule` / `cron (every 3 hours)`），以期实现开箱即用的后台周期记忆整理。
- **否决结论**：**严禁在前台陪聊窗口内注册任何循环 `cron` / `/schedule` 后台任务；周期记忆整理一律交由宿主独立的 `Automations` / `Scheduled` 能力承载**。
- **核心原因**：
  1. 实机测试验证，在 Antigravity 等宿主的前台会话内挂载循环定时任务会导致会话持续处于 `Waiting on 1 background task` 状态。
  2. 后台等待状态会阻塞用户后续正常输入，使新消息被迫进入 `Queued Messages` 排队等待，无法实现即时交互。
  3. 前台陪聊窗口应保持纯交互、无后台常驻任务；定时扫描应由与聊天窗口隔离的独立 `Automations` / `Scheduled` 执行器运行，互不干扰。
