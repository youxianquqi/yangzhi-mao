---
name: write-dev-review
description: 《养只猫》PR 与提交前自检清单：核验锁序、read_both() 只读边界、AI 提议+确定性验证原则、接口表同步及设计笔记流转。
---

# 《养只猫》PR / 提交前自检清单

在提交代码或发起 PR 前，逐项核对以下五条核心约束：

1. **锁序与跨进程围栏**
   - 所有 `facade.withFence()` 调用是否严格遵守 `membership` → 字典序升序 `threads` → 短 `auth` 的全局锁序？
   - 是否存在持锁重入风险，或绕过 `facade.chat` / `memoryCore` 直接读写 JSON / SQLite？
2. **`read_both()` 纯只读与视点边界**
   - 新增或修改的只读召回/查询逻辑是否全部落在 `facade.coordinator.readBoth()` 回调内读取 `ctx.snapshot.db`？
   - 只读路径是否保持零写入（不污染账本、索引或激活度），且按角色、主体、剧情线与 `viewpoint` 过滤可见性？
3. **AI 提议 + 确定性验证**
   - 对话生成与语义提取（用户卡片、情绪标签、记忆提议）是否完全交由 AI 主导，未引入无 AI 降级路径或正则/规则式 NLP 猜解？
   - Memory Core 是否对输入执行确定性校验（逐字连续子串、区间、CAS 版本与 `hard_proof` 闭包），不凭空补全或猜测？
4. **接口契约、Schema 与 Skill 同步**
   - 改动 `src/mcp/`、`src/memory/` 或 `src/persistence/` 的导出接口、工具入参/出参或错误码时，是否同步更新 [docs/write_v0_1_0_agent_api_reference.md](../../docs/write_v0_1_0_agent_api_reference.md)、Zod `.describe()` 与 `.agents/skills/`（不重复堆砌参数表）？
5. **四态设计笔记流转**
   - 若本次改动落地了 `.agents/notes/proposed/` 中的设计方案，是否已将其迁入 `.agents/notes/implemented/` 并改写为现在时？若否决了既有方向，是否在 `.agents/notes/rejected/` 补齐简要理由？
