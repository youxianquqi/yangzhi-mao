---
name: write-min-verify
description: 《养只猫》按改动范围执行最小充分测试集与提交前全量门禁的标准流程。
---

# 《养只猫》最小验证与全量门禁规范

遵循“改哪里先跑哪组最小测试，收口提交前必跑全量门禁”的原则，严禁以局部测试冒充全量通过。

## 一、按改动范围选择最小回归集
- **仅改 `src/persistence/`**：
  `npm run test:persistence`（执行 `test/persistence/*.test.ts`）
- **改动 `src/memory/`**：
  `node --experimental-strip-types --test "test/memory/*.test.ts"`
- **改动 `src/mcp/` 或 Skill / Schema**：
  `node --experimental-strip-types --test "test/mcp/*.test.ts" test/agent-e2e-eval.test.ts`
- **跨层联动改动**：叠加对应测试文件一并执行。

## 二、提交前全量质量门
在所有编辑完成后、对外汇报或提交前，必须运行完整类型检查与全量测试（Node.js `>=26.0.0`）：
- POSIX shell：`npm run check && npm test`
- Windows PowerShell：`npm run check; if ($LASTEXITCODE -eq 0) { npm test }`
- 受限沙盒遇到子进程 `spawn EPERM` 时：`npm run check && npm run test:inproc`（PowerShell 用 `; if ($LASTEXITCODE -eq 0) { npm run test:inproc }`），并在汇报中如实说明。

## 三、结果汇报纪律
- 仅引用本轮最终编辑后实际跑完的命令输出、通过用例数与失败项。
- 若存在跳过的套件、降级为 `test:inproc` 或仅修改文档，须如实说明验证范围。
