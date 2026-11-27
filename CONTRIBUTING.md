# 贡献指南

动手前阅读 [AGENTS.md](AGENTS.md)。模块边界、工具参数和存储约束见 [技术架构](docs/architecture.md)、[Agent API](docs/api-reference.md) 与 [数据层架构](docs/data-schema.md)。

## 本地验证

使用 Node.js 26 LTS 安装依赖。检查和测试使用本地合成数据，覆盖持久化、记忆规则和 stdio 往返。

```sh
npm ci
npm run check
npm test
```

PR 说明应记录实际运行的命令，以及改动对工具、旧档或授权边界的影响。提交合成测试数据，真实 `DATA_DIR`、聊天、凭据和宿主日志留在本机。安全问题按 [安全政策](SECURITY.md) 报告。

---

## Git 协作流程与常用指令

正常的团队 Git 协作通常采用 **主干受保护 + 特性分支（Feature Branch） + PR/MR 评审** 的模式，核心目标是让 `main` 分支始终保持可构建、测试通过的稳定状态。

### 一、标准协作开发流程

```text
更新 main ──▶ 切出特性分支 ──▶ 编码 & 本地自测 ──▶ 小步 commit
   ▲                                                    │
   │                                                    ▼
删掉旧分支 ◀── 合并进 main ◀── CI & Code Review ◀── 同步最新 main 后 push & 提 PR
```

1. **保持 `main` 干净**：不直接在 `main` 上开发或强推，每次新任务前先同步最新的远端 `main`。
2. **创建语义化分支**：从 `main` 切出新分支，常见前缀：`feat/`（新功能）、`fix/`（修 Bug）、`refactor/`（重构）、`docs/`（文档）。
3. **小步提交 + 本地校验**：一个提交只做一件完整的事；提交前先在本地跑类型检查、Lint 和测试。
4. **合并前同步远端**：如果开发期间别人往 `main` 合了代码，先在本地把最新 `origin/main` 同步（`rebase` 或 `merge`）过来并解决冲突，再推送分支。
5. **提 PR / MR（Pull / Merge Request）**：在 GitHub / Gitee / GitLab 上发起合并请求，让 CI 自动跑检查、同事做 Code Review。
6. **合并并清理**：评审通过后合并进 `main`（常见方式为 `Squash and merge` 压成单条整洁提交，或保留完整历史 `Merge`），然后删除已合并的远端/本地分支。

### 二、日常高频指令（按阶段）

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
git switch main                     # 切回 main（旧版本可用 git checkout main）
git pull --rebase origin main       # 拉取远端 main 最新代码（避免多余 merge 提交）
git switch -c feat/memory-recall    # 基于当前分支创建并切换到新分支
```

#### 3. 暂存与提交
```bash
git add <文件路径>                  # 暂存指定文件（比直接 git add -A 更可控）
git add -p                          # 交互式按代码块筛选暂存（强烈推荐）
git commit -m "feat: 支持回忆检索"   # 提交（建议遵循 Conventional Commits 规范）
git commit --amend --no-edit        # 把漏改的内容补进最近一次未推送的提交
```

#### 4. 解决冲突与推送
```bash
git fetch origin                    # 只拉取远端最新记录，不改本地文件
git rebase origin/main              # 把当前分支的提交“挪”到最新 main 之后
# 若遇到冲突：修改冲突文件 -> git add <文件> -> git rebase --continue
# 若想放弃本次 rebase：git rebase --abort

git push -u origin feat/memory-recall          # 首次推送当前分支并建立跟踪
git push --force-with-lease                    # 个人分支 rebase 改写历史后安全强推
```

#### 5. 临时切分支（现场保存）
```bash
git stash push -m "wip: 写到一半的接口"   # 暂存当前未提交修改，恢复干净工作区
git stash list                             # 查看保存列表
git stash pop                              # 恢复最近一次暂存并从栈中删除
```

#### 6. 撤销与回退
```bash
git restore <文件路径>              # 丢弃工作区修改（不可恢复，慎用）
git restore --staged <文件路径>     # 把文件从暂存区撤回工作区（不丢改动）
git reset --soft HEAD~1             # 撤销最近一次 commit，改动保留在暂存区
git revert <commit-id>              # 生成一条反向新提交来抵消历史提交（已推送分支必须用这个）
```

#### 7. 合并后清理分支
```bash
git switch main
git pull --rebase origin main
git branch -d feat/memory-recall    # 删除已合并的本地分支（未合并用 -D 强删）
git fetch --prune                   # 清理本地缓存的已删除远端分支引用
```

### 三、协作避坑要点

- **规范 Commit 前缀**：常用 `feat:`、`fix:`、`refactor:`、`docs:`、`test:`、`chore:`，方便回溯和生成 `CHANGELOG`。
- **管好 `.gitignore`**：密钥（`.env`、API Key）、依赖（`node_modules/`）、编译与打包产物（`dist/`、`target/`）、运行数据（`data/`）绝不提交进仓库。
- **区分 `rebase` 与 `merge` 的边界**：**个人未合并的特性分支**可以用 `rebase` 整理线性历史；**已经合入 `main` 等多人共享分支的历史**绝不要改写，需要撤销时一律用 `git revert`。
