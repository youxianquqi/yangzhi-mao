---
name: write-dev-review
description: 《养只猫》PR 与提交前自检清单：核验锁序、read_both() 只读边界、AI 提议+确定性验证原则、接口表同步及设计笔记流转。
---

# 《养只猫》PR / 提交前自检清单

在提交代码或发起 PR 前，逐项核对以下六条核心约束：

1. **锁序与跨进程围栏**
   - 所有 `facade.withFence()` 调用是否严格遵守 `membership` → 字典序升序 `threads` → 短 `auth` 的全局锁序？
   - 是否存在持锁重入风险，或绕过 `facade.chat` / `memoryCore` 直接读写 JSON / SQLite？
2. **`read_both()` 纯只读、视点与存活判定边界**
   - 新增或修改的只读召回/查询逻辑是否全部落在 `facade.coordinator.readBoth()` 回调内读取 `ctx.snapshot.db`？
   - 只读投影是否不写账本、索引或激活度（MCP 包装层的监听凭证、到期冷却和操作日志不进入投影，且安全模式下禁止写入），默认使用 `subject: "cat"`（后台查证显式 `"user"`），且与 `index.searchVisible` 共用宿主消息存活判定（对账前不命中已退役聊天经历）？
3. **召回分级与极限一致性**
   - `src/memory/recall.ts` / `recall-select.ts` / `recall-render.ts` 是否保持 L0（`name` > `roleCore` > `boundary` > `active commitment`）→ L1（默认 25 条）→ L2（`l2Topics` 不泄密）→ L3（开放查史最高 `sufficient_approx`）及极限小预算回退清空结构化字段的一致性？
4. **AI 提议 + 确定性验证与错误格式**
   - 对话生成与语义提取是否完全由 AI 主导，未引入无 AI 降级或正则/规则猜解？
   - Memory Core 是否严格校验逐字连续子串、同 `sourceMessage`/`hostMid` 唯一包含变体（多候选返 `AMBIGUOUS_PROPOSAL`）、CAS 版本、`pin`/活跃约定绕过 `REPLACEMENT_DELTA` 与 `(branchId, subject, coverageKey)` 隔离？
   - MCP 参数/校验报错是否统一脱敏并返回结构化 `INVALID_INPUT` 及精确 `field` 路径？
5. **接口契约、Schema 与 Skill 同步**
   - 改动 `src/mcp/`、`src/memory/` 或 `src/persistence/` 的导出接口、工具入参/出参或错误码时，是否同步更新 [docs/api-reference.md](../../../docs/api-reference.md)、Zod `.describe()` 与 `.agents/skills/`（不重复堆砌参数表）？
6. **四态设计笔记流转**
   - 若本次改动落地了 `.agents/notes/proposed/` 中的设计方案，是否已将其迁入 `.agents/notes/implemented/` 并改写为现在时？若否决了既有方向，是否在 `.agents/notes/rejected/` 补齐简要理由？
