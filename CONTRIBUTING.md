# 贡献指南

动手前先阅读 [开发规范入口](docs/dev-agents.md)（路由入口见 [AGENTS.md](AGENTS.md)）与 [项目原则与开发护栏](docs/principles.md)。产品需求与实现思路见 [需求说明](docs/requirements.md) 和 [技术架构](docs/architecture.md)；模块边界、工具契约与存储约束以 [Agent API](docs/api-reference.md) 和 [数据层架构](docs/data-schema.md) 为准。

## 本地验证

使用 Node.js 26 LTS（要求 `>=26.0.0`）安装依赖。检查与测试均基于本地合成数据，覆盖持久化、记忆规则与真实 stdio 往返：

```sh
npm ci
npm run check
npm test
```

若处于受限沙盒遇到子进程 `spawn EPERM`，可使用进程内模式补充验证：

```sh
npm run test:inproc
```

PR 说明中请写明实际运行的命令，以及改动对工具契约、旧存档兼容或授权边界的影响。仅提交合成测试数据；文档、历史材料、工作台和本机配置的具体分界见 [GitHub 提交范围](docs/github-submission.md)。安全问题请按 [安全政策](SECURITY.md) 报告。

---

## Git 协作流程与常用指令

正常的团队 Git 协作通常采用 **主干受保护 + 特性分支（Feature Branch） + PR/MR 评审** 的模式，目标是让 `main` 分支始终保持可构建、测试通过的稳定状态。

### 一、标准协作开发流程

```text
更新 main ──▶ 切出特性分支 ──▶ 编码 & 本地自测 ──▶ 小步 commit
   ▲                                                    │
   │                                                    ▼
删掉旧分支 ◀── 合并进 main ◀── CI & Code Review ◀── 同步最新 main 后 push & 提 PR
```

1. **保持 `main` 干净**：不直接在 `main` 上开发或强推，每次新任务前先同步最新的远端 `main`。
2. **创建语义化分支**：从 `main` 切出新分支，常见前缀：`feat/`（新功能）、`fix/`（修 Bug）、`refactor/`（重构）、`docs/`（文档）。
3. **小步提交 + 本地校验**：一个提交只做一件完整的事；提交前运行本项目的 `npm run check` 与 `npm test`。
4. **合并前同步远端**：开发期间如果 `main` 有新合并，先在本地同步最新 `origin/main`（`rebase` 或 `merge`）并解决冲突，再推送分支。
5. **提 PR / MR**：在 GitHub / Gitee / GitLab 上发起合并请求，让 CI 自动跑检查、团队做 Code Review。
6. **合并并清理**：评审通过后合并进 `main`（如 `Squash and merge` 或 `Merge`），然后删除已合并的远端/本地分支。

### 二、日常高频指令

#### 1. 查看状态与历史
```bash
git status -s                       # 简洁查看工作区与暂存区状态
git diff                            # 查看未暂存的修改
git diff --staged                   # 查看已暂存（准备 commit）的修改
git log --oneline --graph -n 15     # 查看精简提交图
git branch -vv                      # 查看本地分支及跟踪的远端分支
```

#### 2. 同步主干与切换分支
```bash
git switch main                     # 切回 main
git pull --rebase origin main       # 拉取远端 main 最新代码
git switch -c feat/memory-recall    # 基于当前分支创建并切换到新分支
```

#### 3. 暂存与提交
```bash
git add <文件路径>                  # 暂存指定文件（比直接 git add -A 更可控）
git add -p                          # 交互式按代码块筛选暂存
git commit -m "feat: 支持回忆检索"   # 提交（建议使用 Conventional Commits 前缀）
git commit --amend --no-edit        # 把漏改的内容补进最近一次未推送的提交
```

#### 4. 解决冲突与推送
```bash
git fetch origin                    # 只拉取远端最新记录，不改本地文件
git rebase origin/main              # 把当前分支的提交变基到最新 main 之后
# 遇到冲突：解决冲突 -> git add <文件> -> git rebase --continue（放弃用 git rebase --abort）

git push -u origin feat/memory-recall   # 首次推送当前分支并建立跟踪
git push --force-with-lease             # 个人分支 rebase 改写历史后安全强推
```

#### 5. 现场保存、撤销与分支清理
```bash
git stash push -m "wip: 写到一半的接口"   # 暂存未提交修改
git stash pop                              # 恢复最近一次暂存
git restore <文件路径>                     # 丢弃工作区修改（慎用）
git restore --staged <文件路径>            # 从暂存区撤回工作区
git reset --soft HEAD~1                    # 撤销最近一次未推送 commit，保留改动在暂存区
git revert <commit-id>                     # 生成反向提交抵消历史（公共分支必用）
git branch -d feat/memory-recall           # 删除已合并的本地分支
git fetch --prune                          # 清理已删除的远端分支引用
```

### 三、协作避坑要点

- **规范 Commit 前缀**：常用 `feat:`、`fix:`、`refactor:`、`docs:`、`test:`、`chore:`，方便回溯与整理变更。
- **管好 `.gitignore`**：密钥、依赖、仓库根目录构建产物和真实运行数据不入库。工作台的 `sites/write-memory-workbench/dist/` 是例外：它存放可直接预览的静态源码。
- **区分 `rebase` 与 `revert`**：个人未合并分支可用 `rebase` 保持线性历史；已合入多人共享分支的提交不要强推改写，撤销一律用 `git revert`。
