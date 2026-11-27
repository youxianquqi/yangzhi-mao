## 改动与原因

## 验证

- [ ] `npm run check`
- [ ] `npm test`（或受限沙盒下 `npm run test:inproc` 并说明范围）

<!-- 记录实际执行的检查和未验证事项。如果改变存储、MCP 契约或授权边界，说明兼容性与失败路径。 -->

- [ ] 遵守全局锁序（`membership` → 排序后 `threads` → 短 `auth`）与 `read_both()` 只读边界；如改动存储或事务，已覆盖旧档兼容、并发互斥与失败不落盘。
- [ ] 如涉及接口、参数、错误码或存储结构变化，已同步更新 [docs/api-reference.md](../docs/api-reference.md)、[docs/data-schema.md](../docs/data-schema.md)、`.agents/skills/` 与 [CHANGELOG.md](../CHANGELOG.md)。
- [ ] 测试与提交中不包含真实聊天记录、密钥、`DATA_DIR` 数据或宿主原始日志。
