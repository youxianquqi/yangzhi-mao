# M2 · 《养只猫》的状态、因果与约束模型

**Write v0.1.0｜2026-11-25｜输入为 [M1 关系图](Write-v0.1.0-M1.md)，工程验收见 [M3](Write-v0.1.0-M3.md)**

**决策摘要。** 近期候选采用“聊天 JSON + 记忆 SQLite + 双入口读取前核对”的方案 A。一次成功聊天和一次成功记忆提议各有自己的线性化点。桌面在两者之间崩溃时，恢复必须重建可验证的联系。外部 Agent 独立提交的原话则应作为恢复输入保存。在这两个反例上成立，是讨论统一存储的前提。[理论推导结论 / 优化建议]

**证据口径。** “现状”段为 [源码确认事实]。未注明现状的公式、算法和界限均为 [理论推导结论] 或 [优化建议]，不表示 v0.1.0 已具备相应字段、接口或保证。实验选择标为 [待验证假设]。末尾列出的有限算例只验证模型推演。本次没有运行产品测试或实机压测。

## 1. 状态空间、时钟和优化目标

运行态取 $X=(\mathcal T,\mathcal L,\mathcal V,\mathcal A,\mathcal P,\mathcal U,\mathcal C)$。发布态 $\mathcal D$ 由构建与安装过程驱动，作为运行态的环境参数。把用户界面和模型配置单列，是因为“已显示”和“已提交”、“已切换模型”和“已切换历史”各有可观察的不同后果。发布状态不参与每轮聊天事务。

| 空间 | 权威变量与读依赖 | 触发及顺序 | 失效与恢复 |
| --- | --- | --- | --- |
| $\mathcal T$ 对话 | 角色资料，逻辑分区 $b$ 的消息序列 $H_b$、归档、修订 $r_b$、世代 $g_b$。远端 sessionId 是续聊提示 | 成功发送/重抽、更改/清空后发布新头。主档引用发布前新分片不可见 | 旧 JSON 按兼容规则读。主档完整性优先于窗口或远端会话 |
| $\mathcal L$ 账本 | 来源根、经历、类型边、分支谱系、接受收据、失效记号、分区同步头 $\rho_b$、全局提交序号 $v$ | 桌面成功后入账或本地 MCP 验证成功后入账。收据与影响一起提交 | 回放同请求。缺失消息依据触发核对。保留可独立成立的来源 |
| $\mathcal V$ 派生视图 | 用户事实当前值、承诺状态、情绪、保留激活、索引。依赖来源、时点、规则/配置版本 | 已确认事件驱动确定性投影，非关键维护可异步 | 视图可丢弃的条件是原始输入、适用规则、必要时间与用户确认均还在。已接受的语义判断属于权威输入 |
| $\mathcal A$ 执行者 | 前台、后台、MCP 各自的操作身份、读集、持有的锁、取消与授权世代 | 获取作用域→读取→校验→原子尝试→释放。外部模型调用不占 SQLite 写事务 | 忙、取消、过期、已提交但未确认分开处理。队列可丢任务，不能丢权威提交 |
| $\mathcal P$ 内核 | 显式白名单、有效 scope、权限、服务槽、hook、任务及撤销栈 | 成功注册后发布。停用先撤销可用入口，再取消、排空、清理 | 安全模式与核心对话独立。拒绝过期 scope 再发布 |
| $\mathcal U$ 交互 | 当前角色/线、请求号、草稿、已确认修订、引导状态。显示偏好可本地保存 | delta 只改草稿。done 或重新读取后才能展示为已存档 | 重开/切线按当前分区从磁盘取真值。旧窗口迟到响应不覆盖新选择 |
| $\mathcal C$ 模型及环境 | 端点、密钥归属、模型能力、Token 容量、出站请求与用量 | 获取每轮配置快照。普通生成和可选语义分析有独立预算 | 配置失效使请求失败或降级。缓存可重建。密钥不得进记忆或公开诊断 |
| $\mathcal D$ 发布 | 源码快照、锁文件、运行时、平台、包内清单、迁移能力 | 源码/配置→离线门→产物→包内冒烟→接受 | 保留上个可读版本。升级后已有新写时，恢复旧快照需保护这些写入 |

**坐标。** $b=(角色,剧情线,历史分区)$。现状分支字符串按 `characterId:provider:threadId` 构造。目标先把每个旧 provider 一对一解释为原历史分区，只在有明确需求时发放与推理服务无关的历史身份。默认不合并旧数据。$r_b$ 是身份令牌，前后由父修订或本地记录的单调序号确定，禁止比较 UUID 字典序。$v$ 是接受事务的账本顺序。剧情发生时点 $\tau$、主体知情时点 $\kappa_s$、受理序号 $v$ 和墙钟 $w$ 各有用途。同秒不表示同一事件。见 `src/chat.js:404`、`src/chat.js:417`、`plugins/memory-v1/turn.js:36`、`plugins/memory-v1/evidence.js:35`。

**全局目标。** 先排除违反 H01–H16 中适用硬条件的实现，再在可行集 $\mathcal F$ 中比较方案。在没有可靠权重时保留 Pareto 前沿。产品优先比较首次完成有效对话所需步骤、陪伴连续性错误与用户等待，再比较 Token、本地资源及开发成本。一次改动的成本向量为
$$
K=(K_{\rm code},K_{\rm concept},K_{\rm run},K_{\rm deploy},K_{\rm test},K_{\rm maintain},K_{\rm agent}).
$$
可观察代理量依次是需改动的职责与分支、需区分的身份与状态、进程/等待/峰值内存、附加依赖和迁移、需覆盖的组合、需同步维护的接口和回滚分支、一次需求所需读文件与歧义数。它们量纲不同，不能直接相加。若某方案吞吐更好却增加迁移风险，须展示实测差额、约束与回收周期。缺参数不填假分数。

## 问题 0 · 持久化和事务边界

**定义与现状。** 给定同一 DATA_DIR 内的一组用户操作，求满足可追溯性、恢复、旧档兼容和授权边界的最低复杂度布局。当前聊天的发布点是主档 rename，记忆的发布点是 SQLite COMMIT。前台等待 afterTurn 也不能把两个提交变成一个。MCP 有独立原话。见 `src/private-json.js:112`、`src/history-archive.js:138`、`src/chat.js:72`、`plugins/memory-v1/sqlite-store.js:468`。

| 方案 | 引擎 / 文件 / 可用事务范围 / 业务边界 | 正确性、恢复和主要代价 |
| --- | --- | --- |
| A · 双存储加来源核对 | JSON 与 SQLite。多份主档/分片和独立账本。聊天一轮原子发布，记忆一次受理原子提交。两套业务仓储 | 旧档路径短、记忆关闭仍可聊天。必须在两入口检验修订、稳定消息身份、授权与恢复范围。备份覆盖整个目录。 |
| B · 同一 SQLite 引擎 | 若同一数据库文件，可用一事务发布聊天原文及最低限度的记忆受理/意图。若分成两文件，仍要处理跨文件一致性。消息表和经历表仍独立 | 同一文件易获得一致快照。可选插件不得迫使聊天等待模型或后台维护。引入旧 JSON 搬迁、降级和单写者竞争。共用引擎不自动给出一个事务，也不等于合并业务模型。 |
| C · 同一本地追加日志 | 一个权威顺序日志记录聊天和独立 MCP 事件。投影、索引另建。事件组需要有边界且可校验的完整发布。保留两个业务接口 | 重放概念简洁。需自行承担崩溃尾部、锁、索引、检查点、重放与压缩兼容。现有 SQLite 已承担其中多项，当前没有足够收益证据。 |

[优化建议] **选 A 作为本版演进基线。** 两种独立权威来源一直存在。关键是让读者能发现并处理不一致。以 $K_A=C_{\rm repair}+C_{\rm cold}+C_{\rm backup}$、$K_B=C_{\rm migrate}+C_{\rm compatibility}+C_{\rm rollback}+C_{\rm contention}$ 表示各自增量成本，须在相同周期和服务水平内比较。若产品要求“凡向用户确认一轮，聊天原文和已受理记忆在同一瞬间同时可见”，A 的两个提交点不能仅靠补偿满足该承诺。或者，经测量长期修复成本超过 B 的迁移及运行成本，则重开 B 的决策。七维中，A 增加恢复概念与跨入口测试，B 增加迁移部署、回滚维护及 AI 修改范围，C 增加日志实现与验证。目前没有量化总成本排序证明。WAL 跨 ATTACH 文件没有整体原子保证，同库能有多个并行读事务但同一时刻只有一个写事务。[SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite 事务](https://www.sqlite.org/lang_transaction.html)

**事务最小单元。** Chat 保存一轮时，把内容身份、该分区前后修订、必要的 reset 世代和当次获准记忆采集范围，与聊天主档一次发布。每次受理 MCP 提议，把独立原话、通过验证的事实/效果、请求收据、版本一起提交。允许迟到的是可重建的视图。已向用户确认的事实或语义变更必须有可恢复的权威记录。记忆停用期间仍能维护聊天本身的身份与修订。默认不补提取停用期间的新事实，修订已核对和哪些原话被授权采集分别记录。

```text
publish_chat(b, input)
    hold existing thread lock; check expected head and complete result
    atomically publish ordered messages, stable content IDs, scope epoch, new head
    if memory enabled: attempt to reconcile permitted sources in a memory transaction
    return durable chat receipt; describe memory status separately where exposed

read_both(b, subject, viewpoint)
    pin host (epoch, revision); open one consistent ledger read snapshot
    require all desktop-dependent candidates anchored to this verified host view
    if heads differ or heads unknown: withhold those candidates; enqueue or run scoped repair
    re-read host head before accepting result; retry on change within bounded budget
    on exhaustion: return only independently proved facts or an explicit unavailable status

repair(b)
    acquire or reuse the same thread lock; read live message identities and consent coverage
    in one short ledger write transaction recheck sources, invalidate dependent claims,
        repair eligible projections, preserve independent accepted roots, advance coverage and head
    release; a retry of that same head has the same logical effect
```

物理掉电还受平台和文件系统持久化保证约束。主档 rename 给出完整可见的命名切换，是否经 fsync 并能跨真实断电保存须由平台级演练验证。停止进程的模型不能代替掉电测试。

其中核对不得由每个请求无限地重复，按分区合并同一修订的修复需求，失败时不推进头。读取若已持写锁，复用现有临界区，不能重入同一锁等待自己。头失配时允许立即提供独立事实，但也要验证 scope、reset 世代、授权、视点与账本快照。失效前后的并发读以最后核对成功的快照为契约。

**崩溃反例。** (a) 主档发布前退出，没有新轮。(b) 主档成功后、账本提交前退出，聊天仍可读取，旧桌面依赖先隔离，之后对账。(c) SQLite 提交后确认丢失，重用收据，不重复计数。(d) 数据目录恢复后核对两类原话、归档哈希/引用、外键与同步头。切回旧二进制前先检查新格式与升级后写入。无法反迁时保留两份数据并前向修复。恢复应使用经停机一致复制、含必要 WAL 附属文件的完整目录，在新位置验证。复杂度以受影响原文 $m$、受影响强边 $e$ 计，有索引时修复访问约 $O(m+e)$ 外加索引读取。无索引/旧档身份不明，最坏需扫描分区原文与相关全库行。物理文件复制是 $O(\text{备份字节数})$。验收 V01、V03、V04、V14。

## 问题 1 · 双存储的因果一致性

**最小锚点按来源区分。** 对桌面原话，取 $(b,g,\mathrm{mid})$，其中 mid 在该世代内不可复用且绑定确定的正文版本。编辑生成新的内容身份。同文重建亦然。可用索引和摘要检索或校验正文，它们不单独承担身份。对独立 MCP 原话，取 $(b,\mathrm{owner},\mathrm{origin},\mathrm{requestId},h(\mathrm{canonicalInput}))$ 加已授权原文。对派生经历，再加类型化的必要父依据集合 $P_h(e)$。对“基于桌面看到什么而作决定”的工具写入，额外携带观察到的分区世代/修订或等价读集。原子接受时核验。独立来源无需虚构桌面 baseRevision。

**必要性证明。** 去掉范围，会把同名角色/两条线混淆。只留索引或文字，删后重建同位置同文不可区分。去掉请求身份，无法区分网络重试与两次同文陈述。去掉必要父关系，无法区分“后说且依赖被删消息”与“后说但独立成立”。确实有全局唯一且携带作用域/版本的 ID 时可消去冗余字段，不能消掉所代表的信息。输入摘要只能检验重试的请求一致性。MCP 服务不能从一个字符串证明线下用户真的说过它，授权的本地宿主是这一来源的信任边界。现状见 `plugins/memory-v1/turn.js:46`、`plugins/memory-v1/proposal.js:59`、`plugins/memory-v1/ledger.js:406`。

**同步条件。** 已核对定义为 $\rho_b=(g_b,r_b)$，且该点所有需要对账的桌面依据和历史变更均已处理。另记 $C_b$ 为已获准并已纳入的采集范围。$\rho_b=\bot$ 表示未知或从未建立。$v$ 可因其他分区的 MCP 事务增加而 $r_b$ 不变。批量对账完成才推进 $\rho_b$，不得用 $v$ 或墙钟代替。

| 操作 | 对话 $\mathcal T$ | 账本 $\mathcal L$、投影及失败边界 |
| --- | --- | --- |
| send | 成功时追加用户/助手二元组并产生新修订。失败、提交前取消保持旧状态 | 从本轮可验证且获准的原话增加根。无授权时不补提取。缺口读屏障处理下次进入的任一入口 |
| regenerate | 保留原用户输入身份，换掉最后助手回复的内容身份。整轮成功才发布 | 失效被替换助手根的必要后继。若用户锚点仍是同一原话，原有效提议不应因重抽自动重复。现版按位置处理，本条是目标语义 |
| edit(k) | 仅替换指定正文版本，后续消息原文仍存 | 原内容身份及其必要派生失效。后续仍在的文字是“曾写过”这项事实。基于旧语境的结论另核其因果父项，无法判明则暂停 |
| truncate(k) | 保留 $H_b[0:k]$，移除从零基 $k$ 开始的后缀，产生新修订 | 以被移除消息身份为种子，沿必要依赖求闭包。独立 MCP 根按其范围保留，旧锚点不明者隔离。不能按现实时间一刀切 |
| reset | 当前分区进入新世代，聊天、远端续聊引用归零。其他线不受影响 | 旧世代的剧情性经历退出当前活动集合，包括没有桌面位置的剧情性 MCP 记录。仅有明确独立来源、被授权长期保留且适用范围仍容许的事实可继续调用。默认不把旧剧情自动升级为全角色/全用户事实 |
| 模型切换 | 仅换同一逻辑历史的推理配置时不改历史头。选中另一旧 provider 分区时恢复其自己的会话与头 | 各分区独立核对。不可默认把 A 供应商的承诺、角色私有视点带入 B 隔离分区 |
| 停用/恢复记忆 | 核心聊天继续正常提交。拉起新插件作用域的世代 | 撤销旧任务，不写停用期间的记忆。恢复后先核对旧来源和当前头，再按采集授权决定哪些内容能补建。新用户事实未重述也能检验该路径 |

本模型中“整段重置”覆盖被选中逻辑会话的完整世代。现有 resetSession/resetThread 从当前角色或剧情线进入。若未来要清除整角色或全部本机数据，须另行定义所选分区、长期事实及备份的删除意图。

令 $D_b$ 为由操作直接移除或替换的内容身份，$S_b$ 为直接依附这些身份的经历。采用子记录指向必要父依据的方向，
$$
I_0=S_b,\qquad I_{i+1}=I_i\cup\{e:P_h(e)\cap I_i\ne\varnothing\},\qquad I^*=\bigcup_i I_i .
$$
对有多个**任一充分**的见证链，失去一条并不必然使结论无效。用“所有备选证明均被破坏”替代交集条件，或把每条见证建成独立派生节点再汇总。reset 另外加入旧世代活动资格失效的剧情根。有效性、读权限、物理保留是三个谓词。更正事件会改变当前结论，不能据此把合法历史视点里原先的原话物理擦掉。

```text
mutate(b, operation, expectedHead):
    verify scope and expectedHead, publish T once
    roots = removed_content_ids(operation) plus retired_story_roots_if_reset(operation)
    invalidate affected proof chains via reverse hard-edge index
    rebuild surviving facts only from still-visible authorized witnesses
    if unknown legacy identity: quarantine disputed conclusion, retain audit evidence
    recheck host head; atomically publish resulting ledger changes and rho
```

延迟 MCP 写入若声明依赖已删内容或过期许可，拒绝并返回重读条件。真正独立的事实可在当前世代重新受理，不能把它回填成角色早已知道。明示的 expectedEvidenceVersion 严格比较。同请求的已受理重放先验证身份及内容再返回原受理结果。相同剧情时点出现两个互斥结论且两者均可见，返回冲突/未知。提交序号只让存储顺序确定，不能裁定哪方为真。例如，晚一天提交的独立生日偏好，与早一天被截断的台词没有因果关系。索引齐全时闭包 $O(|V_a|+|E_a|)$。现版无类型区分的 dependsOn 只能作兼容基线。验收 V02–V06、V10。

## 问题 2 · 谁在何时知道什么，哪些依据必须一起出现

**现状。** `visibleExperiences` 计算主体和分支谱系的可见记录。`buildGroups` 将普通 relatedIds 与状态变更等连成无向组。`validateExperienceLinks` 对其列举的关联做验证，`sourceId` 还有指向自身原话或来源标识等用途。账本 `dependsOn` 在失效时另读来源字段。仅凭字段名不能把三处行为视作同一张因果图。见 `plugins/memory-v1/retrieval.js:26`、`plugins/memory-v1/retrieval.js:58`、`plugins/memory-v1/retrieval.js:234`、`plugins/memory-v1/evidence.js:108`、`plugins/memory-v1/ledger.js:401`。

| 边，从新记录指向依据或作用目标 | 进入强依赖的条件 | 查询与撤回时怎样处理 |
| --- | --- | --- |
| 来源 | 已验证的引文、消息身份或独立来源确实支撑该断言 | 原话自指视为根的标记，外部标识是锚点。二者都不生成自环 |
| 强因果 | 没有该父项便不能证明这条派生结论 | 沿子→父取证明，父被移除时用反向索引找受影响的子项 |
| 状态变更 | 有明确目标、授权原话和受支持的转换，例如履约 | 取状态时枚举此目标在该视点可见的有效事件，不能漏掉后来可见的取消 |
| 更正 | 明确纠正对象与原文，可唯一匹配或已经澄清 | 当前结论按有效更正求值，旧时点可追溯原说法 |
| 替代 | 明确限定被取代的版本、范围和生效时间 | 在有效范围中以新版本求值，不跨分支或主体遮盖 |
| 普通语义关联 | 话题相似、同场景等可选联系 | 单设软边。可用于扩候选。去掉它不得改变已证事实、失效范围或强闭包 |

将**需要证明的依赖**放进 $E_h$，普通关联放进 $E_s$。一条状态事件可同时有指向目标的效果边与指向原话的证明边。方向一致但用途不同。受理时检查同一授权范围、父项可引用、硬边无环。陈旧记录缺类型或无法解释时保留原件，暂停依赖这条边的确定断言。用普通相关性当强边会使“同样谈到猫”的一整组故事挤占预算。只读父项则会把刚撤销的承诺误答成仍有效。

**视点。** 查询坐标 $z=(角色,b,s,\tau,v_{\rm asof})$，$s$ 可为用户或角色。对每一祖先 $a$，取路径上各分叉时点和 $\tau$ 的最小上界 $u_a$。兄弟分支无继承路径。定义
$$
U_z=\{e:\operatorname{scope}(e)\ \text{获准},\ b_e\in Anc(b)\cup\{b\},\
t_e\le u_{b_e},\ knownAt_s(e)\le u_{b_e},\ v_e\le v_{\rm asof}\}.
$$
全局长期事实若产品授权可见，单独加入具备同样知情、角色/主体及历史限制的来源集合。延迟录入时须有当时知情的证据才可作历史内容。重现“当时系统实际看到什么”还要求历史提交上限。本分区的上界取 $u_b=\tau$。缺少主体知情依据的事实在该历史视点不作为已知。当前有效、历史有效和物理保留各自求值。非历史化静态资料仅可用于确认为恒定的角色核。对任意仅在 $z$ 之外增加或改变的数据 $F$，要求 $\operatorname{PublicAnswerInputs}(X,z)=\operatorname{PublicAnswerInputs}(X\oplus F,z)$，包含卡片、情绪、候选次序、缺据提示和出站 prompt。公开的全局提交序号如为 MCP 并发协议必需，单列为受信宿主元数据，不交给角色或用于改变叙事回答。

```text
explain(claim, z, limits):
    pin eligible sources and visible effect frontier for z
    determine current value using visible corrections, supersessions and status events
    if simultaneous incompatible effects with no authorized precedence: return unknown
    for a candidate proof alternative in stable order:
        visit all mandatory parents within z, checking scopes and quotation identity
        if a required parent is hidden, absent or cap is hit: mark this proof incomplete
        if a complete proof fits: emit value with its visible witnesses
    if no complete proof: emit a neutral insufficiency result
    add ranked soft neighbours only with spare budget, after the same visibility checks
```

**有界性。** 设置正整数节点/边预算与工作期限，记录耗尽原因。硬闭包的完整性不可用裁掉一个必需父项换取。仅有一套依赖且有索引时为 $O(|V_h|+|E_h|+f)$，$f$ 为需检查的有效状态事件数。多套证明的全局选择可能组合爆炸，交给问题 3 的有界求解。隐私诊断限有权复核的操作者，公开层不返回隐藏记录的 ID、数量或密文占位。**验收** V05/V06，父线分叉前的事实可见，分叉后的更正、用户私下知道但角色尚未知的消息、兄弟线资料均不得改变早期输出。为同一承诺加入后续可见取消，现时答案随之改变，过去答案保持。加入数百条软边不能改变完整证明的必要集合。

## 问题 3 · 保留、中文召回与最小充分上下文

丢掉资料的未来代价，与本轮多放一份证据的收益可分别写成
$$
L_i(t)=\mathbb E_{q'\sim Q_{\rm future}}\!\left[\ell(q',S\setminus\{i\})-\ell(q',S)\right],\quad
R_i(q,t\mid A)=\mathbb E\!\left[\ell(q,A)-\ell(q,A\cup\{i\})\right].
$$
$S$ 为可持有的证据，$A$ 为本轮已选，$\ell$ 衡量错误或不可解释的代价。先应用授权、原文和视点硬约束。未来问题分布与损失函数需用样本估计，不能据一次打分删除受保护来源。例如，生日承诺在日常问天气时应继续保留，通常无须入 prompt。追问“还要带铃铛吗”时，承诺与后来可见的取消共同决定答案。后者改变前者的边际价值。废止、更正与独立原话可保留供审计，当前是否引用另行决定。

**现状。** 深度候选按字面命中和时间排序，quick 跳过规划。常规记忆提示没有直接带入近期对话，失步降级会取最近历史。序列化角色资料按码点前缀裁剪。保留模块有保护原因、分数及原文/摘要偏好，普通排序未直接使用该分数。MSC 分开有 sufficient/exact/uncovered。耗尽工作上限会将 sufficient 置假，MCP 的公共结果未完整传递解的精度与缺项。现状 Token 估算与 EMA 函数存在，核心构造 prompt 时因子为 1。见 `plugins/memory-v1/semantic-planning.js:35`、`plugins/memory-v1/prompt.js:24`、`plugins/memory-v1/retention.js:50`、`plugins/memory-v1/msc.js:105`、`plugins/memory-v1/tokens.js:62`、`plugins/memory-v1/core.js:33`。

| 候选办法 | 能解决的问题 | 成本、反例及选用条件 |
| --- | --- | --- |
| SQLite FTS5 + unicode61 | 本地倒排、词项/前缀查询，拉丁混排容易处理 | 默认字符分类不能提供中文词界。若连续汉字成一项，“铃铛”可能匹配不到较长词项内部。需在实际内置 SQLite 中检查是否编入 FTS5 |
| FTS5 trigram | 长度至少三个 Unicode 字符的连续子串匹配，可覆盖无需词典的短语 | 典型两字中文名不能单靠 trigram MATCH。单字与双字必须另有路径。索引空间与写放大需测 |
| 中文相邻双字 + 精确短语 | “带铃铛”产生“带铃、铃铛”，适于短中文召回。对单字、编号、英文分别精确匹配 | 共字不等于同义，否定句会共现。保留原串并加顺序/短语复核。一次文本长度 $n$ 产生 $O(n)$ 个双字 |
| 轻量 BM25 | 对已选分词得到的词项计分，用词频饱和与长度归一化排序 | BM25 需要分词及可比较的可见文档频率。FTS5 自带 bm25 的排序方向为值小优先，手写正分时方向相反 |
| 规则 + 可选语义重排 | 显式名称、关系状态、否定/更正先召回，歧义或改写才请求外部模型排可见候选 | 需要超时、Token 配额、确定性复核、无模型降级。模型只能建议候选及可核对的引文 |

[优化建议] 先以作用域内子串、单字精确及双字召回作为可重复的对照，同语料比较 FTS5 与可选语义重排。若没有可量化收益就保留较少索引。初筛、TopK 截断以及 IDF 的统计域都受视点限制，或使用与用户未来数据无关的冻结词频。否则未来数据即使没出现在结果里，也能挤掉历史候选。FTS5 功能与排序约定见 [SQLite FTS5 文档](https://www.sqlite.org/fts5.html)。

可取 $w_t=\log(1+(N-df_t+0.5)/(df_t+0.5))$，得分 $\sum_{t\in q}w_t f_t(k+1)/(f_t+k(1-b+b|d|/\overline{|d|}))$，$k>0,\ 0\le b\le1$，空集合或空文本直接短路。精确短语、作用域及已解决状态可另外复核。保留值仅容许在同等本轮相关性时有限调序，或进入可选区域。是否使用由消融对照决定。全量扫描约 $O(N\bar n)$，有索引时访问相关倒排项并做可见复核，取 $k'$ 个候选可用 $O(p\log k')$，$p$ 为实际访问项数。小型数据集的索引维护可能超过查询收益。

**五层预算。** 令 $B=C_{\rm model}-B_{\rm output}-B_{\rm margin}-c(\text{当前输入与协议封装})$。当前输入必须保留。若自身已超容，返回明确的输入/预算状态。$S_1$ 安全与权限指引先计费，$S_2$ 保留结构化角色的必要字段，$S_3$ 选择能回答本问的整套必要证据，$S_4$ 按完整轮从近到远取可见原话，$S_5$ 才用可选回忆。长字段应按字段级优先级选择，不从序列化 JSON 一刀切。对指代问题若近期一轮本身是必要原话，把它提升至 $S_3$，已选内容去重。若 $S_1,S_2$ 必要部分都放不下，显式退回短请求或暂缓生成。$S_3$ 放不下时可继续日常对话并给缺据状态，不生成依赖那项证据的确定回答。供应商没有确切 tokenizer 时上界只在已验证的保守编码界下成立。其余情况标为估计，预留空间，用经同意的 usage 按 provider/model 分桶校准并跟踪超限及截断。

**MSC。** 给每项必要判断 $j$ 一组可完整证明它的备选原文集合 $\mathcal W_j$。允许摘要的义务与必须原文的义务分别登记。找 $S$ 使 $\forall j,\exists W\in\mathcal W_j:W\subseteq S$，且去重组合后的实际装配成本 $c(S)\le B_{\rm rem}$，按词典序最小化成本、冗余和稳定选择键。形式化简化成本为按唯一证据项求和。实际序列化有公共前缀及边界分词，须重新测整个 prompt。加权集合覆盖是其特例如，每个元素为一项判断，每个覆盖该元素的集合对应一个可选单项见证。故一般精确求解是 NP-hard。少量项可枚举/分支定界，工作量截断后仍可独立核验一个可行见证，不承诺近似比。

```text
pack(question, viewpoint, B):
    pin snapshot and assemble authorized safety, role and input fields
    obligations = verified decisions and required text for this question
    collect visible candidates, live effects and their alternative complete proof sets
    search deterministically for a feasible union, bounded by work and token budget
    check all obligations, raw-text requirements and final serialized cost again
    if witnessed and optimum proved over the declared complete candidate universe: 充分且精确
    else if witnessed within budget: 充分但近似
    else: 证据不足; record authorized missing obligations and the cutoff reason
    fill spare room with recent complete turns, then optional visible evidence
    check final serialized size and publish sufficiency, precision, coverage and provenance
```

“精确”只指已声明候选域内的组合求解。语义陈述正确仍取决于证据校验。候选召回已截断且无法证明未检出的候选无关时，有见证最多为充分但近似。无法找到见证时区分“已证无解”和“预算/工作量耗尽，是否有解未知”。内部保存按权限可见的未覆盖项和原因，外部跨主体接口不披露隐藏来源。**算例。** 两项判断分别需 $\{a,b\}$ 和 $\{a,c\}$，三项成本为 3、2、2。共同原文 $a$ 只计一次。预算 7 可以回答两项，预算 6 时不得把某一项标成已证明。验收 V05–V08，并记录中文短语 Recall@k、承诺状态错误率、原文覆盖、最近指代正确率、估算/实收误差与增量成本。

## 问题 4 · 分支隔离的情绪状态

**现状。** 账本维护 user/cat 两个主体的六类情绪，每类最多五条。桶由主体和类别选定。生成 prompt 时才按可见来源再筛一遍。另一条线写入第六条可挤占本线容量。此机制本身不能推出另一只猫看到了被挤占的内容。见 `plugins/memory-v1/emotions.js:26`、`plugins/memory-v1/ledger.js:110`、`plugins/memory-v1/core.js:318`、`test/memory-rules.test.js:38`。

目标投影键为 $(角色,b,主体,类别)$。每条线索保留原文来源、显示范围、强度 $I_0\in[0,1]$、把握度 $c\in[0,1]$、发生锚点及时间策略。用户表达、角色自身反应、角色对用户的共情线索单列，推测的情绪不能成为“用户已经确认”的事实。每桶上限 $K\in\mathbb N^+$ 由本机资源和表达收益确定，同时限制活跃桶数/缓存，可从有效历史原话重建被挤出的投影。跨线继承在读时按分叉上限求值，子分支不得占用父桶容量。

$$
I(t)=I_0\,2^{-[\alpha\Delta_s/h_s+(1-\alpha)\Delta_w/h_w]},\quad
0\le\alpha\le1,\quad h_s,h_w>0 .
$$
$\Delta_s$ 为非负剧情时距，$\Delta_w$ 为自记录到指定快照的非负真实时距，两者以各自半衰期归一。实时显示对墙钟回拨采用单调的有效流逝时间，历史重放用保存的当时墙钟或固定 $\alpha=1$ 的剧情策略，不取今日墙钟。对确定性的查询，反复读取不改状态。若期望仅一个时钟在时距 $d>0$ 后降到 $0<\theta<I_0$，可由 $h=d/\log_2(I_0/\theta)$ 反推待校准半衰期。缺时钟来源时使用预先声明的单钟策略，禁止把未知时点当零时点。

设 $0\le\theta_{\rm off}\le\theta_{\rm on}\le1$ 制作回落/进入阈值。状态机有滞回时必须从可重放事件序列重建，避免读次数改变结果。显式用户表达与推测可给不同 $c$。可选淘汰排序为当前表达收益 $I c$ 与独有证据贡献，再用稳定顺序破平。承诺和用户事实仍留在账本。共情分量仅从角色此刻获准看见的用户表达中计算，系数 $\beta\in[0,1]$，限幅后只影响语气。所有数值除范围外均 [待验证假设]。

```text
on_accepted_cue(e): verify provenance and ownership; update only its bucket
    deduplicate event; keep best K with stable ties; persist sufficient rebuild inputs
tone(view): gather own scoped cues and separately eligible empathy cues
    evaluate decay as of view, combine and clamp; fall back to neutral below threshold
    return presentation hints without writing a fact or advancing time
```

每桶插入和投影扫描 $O(K)$，按 $g$ 个有资格的桶投影 $O(gK)$。全线扫描的替代方案只适合作为正确性对照。验收 V05/V09，A、B 各写同类线索，B 填满和溢出后 A 的容量与结果不变。另以半衰期恰好走完一周期、历史回看、墙钟回拨、相反情绪并存和明确共情归属验证。表达增益比较同一场景的盲评、误归因率和额外 Token，再决定默认开关。

## 问题 5 · 双入口并发裁决与增量读取

现状有三类执行者。Desktop-Sync 持剧情线锁发布聊天。Agent-MCP 提议在同一线锁内再次核对角色与线的关系。Desktop-BG 由每作用域 FIFO 运行，版本变化时仍需重验。SQLite 所有分区共享一个写者。`loadSnapshot` 冷路径读取全库的 branches、experiences、commits、meta。热路径同时比较连接观测到的 data_version 与本进程 localVersion。数据库提交版本与宿主剧情线 revision 有各自的取值域。见 `src/character-lock.js:32`、`mcp/tools.js:113`、`plugins/memory-v1/core.js:128`、`plugins/memory-v1/sqlite-store.js:249`、`plugins/memory-v1/sqlite-store.js:329`、`plugins/memory-v1/sqlite-store.js:599`。

令 $R_o,W_o$ 为一次操作**实际依赖的业务键**及写集合，含世代、授权、父分区分叉点、原话身份、提议效果目标与锁。业务投影 $\pi$ 忽略不同分区事务的全局受理顺序。互不读写的充分条件是 $W_a\cap(R_b\cup W_b)=W_b\cap(R_a\cup W_a)=\varnothing$，此时可使 $\pi(a(b(X)))=\pi(b(a(X)))$。即使业务可交换，显式全局 CAS、收据版本、资源使用和通知顺序仍可观测，不能宣称两个数据库字节相同。

| 类 | 主体及操作 | 读集 → 写集，受理条件 | 重试与失败恢复 |
| --- | --- | --- | --- |
| Q | 两入口回忆、卡片、预览 | 授权、分区头、祖先上限、整份凭证的一致读快照 → 只读。预览携带读集 | 可重读。回复只对标明的快照有效，旧读不能给新写授权 |
| S | Desktop 发送/重抽 | 当前会话/修订、模型、必要证据和原最后一轮 → 完整消息与新修订。同线锁内 | 未发布不留半轮。确认丢失先查当前结果/收据，不能静默再次调用模型或自动重抽 |
| M | Desktop 编辑、截断、reset | 当前分区、预期头、目标身份 → 新头、替换/退役身份，后续对账 | 过期序号要刷新再选目标。恢复时先核对已发布修订，以身份决定影响 |
| P | MCP 接受提议 | 成员资格、授权、来源、目标、可选 expectedEvidenceVersion/依赖的宿主读集 → 原话、结果、收据、版本 | 相同请求身份及正文先重放受理结果。同号异文拒绝。显式版本过期则报冲突，独立无 CAS 的请求才可重新验证 |
| B | Desktop 后台派生/维护 | 任务世代、源锚点、目标和适用版本 → 经验证派生或可重算投影、任务收据 | 同任务/同输入只贡献一次。对无效输入丢弃，在新版本仍有意义时建新任务，有限次数退避 |
| C | 切换模型、分区或插件 | 配置、原作用域及世代 → 配置/服务选择/有效权限，按需撤销任务 | 人为过期的许可禁止重放。模型配置在已开始轮次冻结。切换分区后丢弃发往旧界面的渲染 |
| D | 停机备份、恢复、迁移和关闭 | 所有访问者、连接和整目录一致点 → 备份或受控 schema/句柄状态 | 停接单、排空、验证。失败保留原目录。恢复到新的数据根比覆盖唯一副本可逆 |

**裁决顺序。** 以下矩阵用于同一逻辑范围、有效请求并处于重叠运行的情形。先判权限和世代。对有同一收据的已接受重试验摘要后重放。其余显式 CAS 过期直接拒绝。不同线还要检查继承依赖、共享目标和全局 CAS。之后按表判定逻辑结果，最后用有界物理排队处理 SQLite 写者竞争。操作的动作名不足以决定可交换性。

| 配对 | Q | S | M | P | B | C | D |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Q 读 | 合并① | 合并① | 合并① | 合并① | 合并① | 安全 rebase② | 串行等待 |
| S 轮 |  | 拒绝③ | 拒绝③ | 拒绝③ | 安全 rebase④ | 串行等待⑤ | 串行等待 |
| M 改史 |  |  | 拒绝③ | 拒绝③ | 安全 rebase④ | 串行等待⑤ | 串行等待 |
| P 提议 |  |  |  | 拒绝③ | 安全 rebase④ | 拒绝⑥ | 串行等待 |
| B 后台 |  |  |  |  | 安全 rebase④ | 拒绝⑥ | 串行等待 |
| C 切换 |  |  |  |  |  | 串行等待⑤ | 串行等待 |
| D 维护 |  |  |  |  |  |  | 串行等待 |

① 合并表示可安排在同一序列化快照之前或之后读。必须返回其中一个完整结果。要求当前且头已变则有界重读，否则返回冲突。② 仅限新作用域仍授予同一读权。撤权拒绝。③ 同线新的竞争前台写按现有契约返回 409/对应 MCP 锁冲突，已完成后再次发起的新操作重核前提。互不相依的异线写可合并业务效果，物理事务仍串行。④ 在短事务内重读当前源及目标。只对依然有效、无显式陈旧 CAS、无外部重复副作用的工作安全 rebase。删了必要父项或形成语义冲突则拒绝。同 scope FIFO 内的 B/B 实际顺序执行。⑤ 需要改变当前操作前置条件时先完成/取消旧操作，再应用切换。仅换后续请求的配置可发布新配置并保留本轮快照。⑥ 以有效权标和世代判断，已撤销直接拒绝。切换仅影响无关分区且授权有效时可合并。D 达不到静止条件时有限等待后返回“资源仍占用”，不能强行覆盖。

**预览与提交。** 预览返回 $(v,b,g,r,\text{目标},\text{读到的必要源})$ 与候选效果。不提前宣布记忆已更正。模型生成使用预览时只能条件表达未受理的变化，正式事实只用已接受状态。关乎当前回答的变更若必须无条件陈述，就先独立完成获准的记忆事务并取得收据，或推迟确认。不能撤回已经流给用户的字句。前台语义模型、网络或长计算在写事务外运行。

```text
commit(op):
    check active grant, request identity and partition
    acquire existing foreground lock if this operation requires it (bounded conflict result)
    begin short write transaction; recheck grant and semantic read set
    if a verified identical receipt exists: return that receipt
    if explicit expectedVersion differs or indispensable parent has retired: reject
    if read set changed and no explicit CAS: recompute deterministic proposal from current data
    commit verified effect, immutable origin and receipt together; release all resources
    on BUSY: bounded retry only for safe transactional work; on exhaustion report retryable
```

**按分支读取。** 缓存键至少含角色、逻辑分区、祖先及分叉上限、主体、剧情时点、账本快照、规则/权限世代。热路径可把对视点无影响的变化排除在键外，前提是依赖签名完备。一次显式读事务内固定版本水位，加载该分区与合法祖先的行，应用从旧水位到新水位的新增、失效/退役标记、状态变更、元数据和权限变化。失效标记没有行正文也必须算作增量。索引应支持按分区加剧情时间/受理版本、反向目标和后继访问。跨连接的 data_version 仅提示“可能变了”，不能充当分支版本或增量日志。快照重建、崩溃和清理后须保留单调权威版本或明确发放新存储世代。当前冷读用 commits.length，须测试空洞/迁移时是否与持久化收据相符。

```text
read_scoped(key, old):
    begin consistent read; pin v, lineage and authorization
    if lineage/config/grant epoch or store identity differs: rebuild scoped snapshot
    else if contiguous change stream covers (old.v, v]: apply all relevant rows and tombstones
    else: fall back to complete scoped snapshot, or full reference load on old schema
    publish immutable copy tagged with read watermark; finish transaction
    validate host head for entries whose provenance depends on the chat domain
```

若祖先数 $a$、目标行数 $n_z$、相关边数 $e_z$、实际增量 $d$，有索引的冷读约 $O(a\log N+n_z+e_z)$，连续热增量为 $O(d)$ 加索引定位及可见性重验。若接口仍逐次物化整份返回值，输出下界是 $\Omega(n_z)$。索引或变更流水缺失时回退全量，最坏 $O(N+E)$。以同一快照的完整读为参照，逐项比较可见 ID、顺序、原文、状态、收据及版本。差异优先停用加速读取。验收 V01、V03、V04、V10、V13–V15。

## 问题 6 · 插件权限与非干扰

**现状。** Kernel 有服务槽、带正文 hook、无正文观察事件、可注销的 UI/route 和后台任务。普通插件显式启用，内置 memory-v1 有按身份提供数据目录的专门路径。四类表现观察只投影白名单字段。事件订阅仍共用 hooks 权限。宿主对常规 afterTurn 等待有超时的 handler，调用位于当前聊天锁路径上。无订阅直接返回。同一瞬态 handler 尚未完成时可跳过新通知。见 `src/kernel.js:267`、`src/kernel.js:277`、`src/kernel-utils.js:287`、`src/plugin-observations.js:19`、`plugins/memory-v1/index.js:26`。

**最小权限格。** 令 $C$ 包含 observe-summary、read-transcript(scope)、propose(scope)、emit-trusted、register-service、ui、own-store、admin 等能力，$(2^C,\subseteq,\cap,\cup)$ 为设计用权限格。只能经受控契约使用这些能力。启用后有效能力为 manifest 申请、宿主允许、用户授权及当前 mode 的交集，另加作用域/生命周期谓词。观察、读正文和提议是独立能力。可信验证提交器持有账本写权限，模型、UI 和外部 Agent 只能经相应接口提议。admin 由本机宿主管理。旧插件若需要含正文的 hook，须以可辨认的兼容权限运行。对依赖正文的 TTS，只能在明确授予已生成回复的窄读权限后读取，通用的无正文观察事件不足以合成语音。

给定同一输入与权威前态，表现层的可观察状态投影要求
$$
\pi_{\mathcal T,\mathcal L}(\operatorname{run}(X,cmd,O))=
\pi_{\mathcal T,\mathcal L}(\operatorname{run}(X,cmd,\varnothing)).
$$
这里固定外部模型的响应，$O$ 为遵守协定的表现订阅。通知依赖已提交收据，前台不等待观察者完成。每次最多 $P$ 个订阅、载荷 $m$ 字节、每订阅最多 $Q$ 个槽，额外前台投递工作上界 $O(Pm)$，零订阅 $O(1)$，排队空间 $O(PQm)$。可共享冻结投影进一步降低复制。满时合并同键或丢帧并计数，只对可丢的表现事件这样做。权威结果必须可从磁盘恢复。禁止在通知入队路径同步运行表现插件代码。

```text
publish(receipt): commit authoritative state; enqueue bounded, field-filtered observations
subscribe(scope): grant only the explicit capability and permitted fields
disable(scope): revoke new work and write grants; increment epoch; signal Abort
    cancel queued work; drain or fence existing work; run disposal; close acquired resources
late_completion(scope, epoch): discard result if the grant has expired
```

作用域状态为 注册→活动→撤销中→已关闭。资源晚于关闭才打开时，应立刻释放新句柄且不能重新暴露失效作用域。当前的“进程内插件与宿主共享信任边界”限制保证的强度，恶意任意 JavaScript 可直接用 Node 能力，阻塞同步代码也无法由同一事件循环内的定时器抢占。对未受信实现，需拒绝加载或另建有 OS 级文件权限与受控 IPC 的隔离域。单纯移到 worker 不能保证文件权限隔离。比较最小权限 ctx 与常驻独立进程，前者适于当前受信插件，后者只有在产品接纳不受信代码时才构成必要成本。验证无插件/空闲/慢订阅/队满/抛错/卸载中各组的语义投影一致。分别记录最新提交可见时间与调用耗时 P50/P95/P99、投递耗时和丢帧数。硬限由平台测量决定。验收 V11–V13。

## 问题 7 · 影响闭包、开发调度与故障传播

变更起点为实际 diff 的实体、接口字段和预期变化，附维度 $d\in\{\text{结构、数据、状态、因果、时间、权限、资源、故障、测试、工程}\}$。令 $J_\Delta$ 为满足传播条件的有向/逆向关系对，先查当前图，再在目标图核对新增或替代的契约，
$$
I_0=\operatorname{Touched}(\Delta),\qquad I_{n+1}=I_n\cup\{y:\exists x\in I_n,\ (x,y)\in J_\Delta\}.
$$
只追加经验证的传播关系，保存最短解释链。候选影响与实际编辑集合分开。若接口有兼容契约和判别测试，可在该边停止修改并保留验证义务。发现未登记的新调用，回到源码补边。达到检索上限则报告未决范围。全图枚举的上界 $O(|V|+|E|)$，若每个节点分别追多个维度，则按维度数乘以上界。实际成本还包括打开源码与判别条件的核验。

```text
plan(delta):
    trace changed entry/fields through applicable inbound and outbound edge types
    join reached entities and relations to H invariants, existing tests and V assertions
    compare direct fix, shared-contract fix and no-change under the hard constraints
    split by independently safe acceptance and reversal; draw hard prerequisite DAG
    topologically release ready tasks with disjoint write/semantic resource sets
    verify actual endpoints, failures, rollback and independent review before updating graph
```

调度约束为 $start_j\ge finish_i$（$i\to j$ 的强前置），冲突的共写资源不能同一时段合入。目标先令硬约束违规数为零，再在可行解中权衡关键路径、预期返工及风险暴露。工时与失败概率未知时不能声称已算出全局最短工期。Kahn 排序 $O(P+D)$。按就绪任务分组并发只是可行排程。例如，改截断→新聊天头→旧记忆锚点→MCP 先读→V03。只改桌面通知，MCP 仍可能最先读到旧结果。把存储迁移和这个修复绑进单一 PR 又会增大回滚面。[M3](Write-v0.1.0-M3.md) 给出各层方向、可执行拓扑、测试推导和回滚门。

| 故障注入点 | 传播与外部可见结果 | 有界资源与恢复断言 |
| --- | --- | --- |
| 模型中止、分片/主档写失败 | 草稿可能已到 UI。提交前原历史与修订保持 | 释放线锁、有限草稿、只确认完整轮。主档发布后客户端失联应按最新状态恢复。V01 |
| 对话已发布但通知丢失、任务队满 | 记忆可能滞后。若无双入口屏障，读会扩散旧信息 | 合并每分区修复需求，额度耗尽就降级，保留原始来源与独立收据。V03/V04 |
| 数据库忙、外部进程推进版本、预览过时 | 未复核可能把更正作用到错误目标。全局 CAS 也可能发生合法冲突 | 单写事务内重验，事务外调用模型。有限重试，有收据才宣布受理。V10 |
| 查询冷读、近预算、证据硬环/缺原话 | 全库内存或求解时间增长，模型可能错误补全 | 分支索引、完整快照对照、三态降级。当前 MSC 上限为 128 项、32 个判断、512 套备选、300000 搜索工作单位，均非实测容量承诺。V05–V07/V15 |
| 插件慢、卸载、数据库后打开 | 同进程事件循环与线锁可能受影响，迟到写使撤权失效 | 有界队列、可撤销世代、幂等 dispose、关闭后不重开。V11–V13 |
| 安装包漏 MCP、升级失败、缺 WAL/分片 | 用户会遇到源码可用而产物失能，或恢复后原话/收据缺失 | 停机目录备份、新位置恢复、包内往返、升级后新写单独保全。V14/V16 |

**校准台账。** 待测量项为中文候选质量、Token 误差、近期窗口收益、数据库冷/热行数与峰值 RSS、同线冲突与写锁持续时间、后台队满、观察开销和情绪误归因。报告样本构成、机器、模型、配置、分位数及原始计数。默认不引入常驻额外模型。空间、时间与激活阈值由可接受错误和资源预算决定。性能优化必须和同一快照的功能结果一起比较，不能用吞吐改善掩盖证据泄漏。

## 七项待决架构假设

| 假设 | 本阶段能作出的判断 | 会改变决定的证据 |
| --- | --- | --- |
| provider 属于记忆主键 | 旧档按 provider 分隔，必须一对一保留。新历史可独立于推理配置 | 明确要求跨 provider 连续的用户语义、旧分区迁移和回退样本 |
| sourceId 就是强因果边 | 自身原话和外部来源标记都不是经历父边。只有可核对的必要依据才进入硬依赖 | 能为旧字段的每种来源给出无歧义证明，否则保留未知类型 |
| 关联是否全部入闭包 | 普通话题只扩候选。状态变更需检查有效的反向效果，强证明必须完整 | 软边增删、同秒更正、两套独立证明三类对照 |
| 统一存储是否更简 | 近期采用 A，保留单库 B 作为可证伪的备选 | 跨域共同确认成为强需求，或同周期迁移/修复成本实测反转 |
| 微内核应有多大 | 保留实际调用的服务槽、受管生命周期、最小受控扩展接口。表现订阅单独授权 | 若需运行不受信第三方代码，重新评估 OS 隔离。若某槽无消费者，新快照再评估删除 |
| 是否仅用五个状态空间 | 增列交互、模型配置，发布作为外部环境。它们有独立观察点和失效方式 | 若两个状态总有同一所有者、同一提交点、相同恢复结果，方可合并 |
| 性能与衰减数值是否固定 | 给出合法范围、最坏上界和测量判据。源码的容量常量描述现状 | 需要真实语料、设备和冷/热/并发负载，才能给出默认值和性能承诺 |

## 全局不变量与验收索引

下表的源码位置与测试定位可由同编号在 [M3 防错矩阵](Write-v0.1.0-M3.md) 逐项查到，机器表 `system-model.json → guardrails` 提供完整关联。V 是拟实施的验收，现有套件的定义不等于本次已执行。

| 不变量 / 验收 | 权威条件 | 能推翻错误实现的例子 |
| --- | --- | --- |
| H01 / V01 完整轮原子发布 | 任何已确认轮都有完整用户输入与有效助手终态。delta 仅属草稿，提交前失败保持旧修订，提交后失联可重新读取。 | 流已吐出一句话，随后断流，却把这句写成正式回复。 |
| H02 / V02 历史分区与兼容 | 每次写入仅改变目标逻辑分区。同一分区有自己的修订。旧档可读，未知字段与非活动会话可恢复。 | A 线切 B 并对话，再切 A 时用 B 的修订清空 A。 |
| H03 / V03 对账与因果截断 | 依赖已删除或被替换消息的结论不得活动。只在核实本分区权威修订与来源覆盖后推进同步头。 | 停用后回退，再启用时 MCP 先读出旧承诺。 |
| H04 / V04 原文来源、授权与重放 | 每条确认事实具有可验证原文及授权主体。相同已受理请求只产生一次影响。独立 MCP 原话可恢复。 | 一个请求号第一次记偏好，第二次改成取消他人承诺。 |
| H05 / V05 双主体、谱系与零未来泄漏 | 对于同一可见过去，添加未来、兄弟线或未获知资料，历史输出中可观察的语义内容不变。 | 过期前读取承诺，候选排序因未来的取消记录而露出结果。 |
| H06 / V06 强依赖与完整证据 | 使用一个结论必须有其可见的强依据及影响其状态的完整事件。普通联想不改变权威有效性。 | 一条“同样喜欢蓝色”的联想使两个无关承诺一起失效。 |
| H07 / V07 预算与证据充分性 | 保留必需角色和安全约束，已宣称覆盖的判断有完整见证。成本按证据并集结算，最终发送满足预算契约。 | 搜索到上限就用便宜摘要代替必须引用的原句。 |
| H08 / V08 保留与调用的独立性 | 已确认原文、承诺与追溯链不因本轮低相关而丢失。单纯被模型召回不得自我强化。 | 用户的重要承诺与今天天气无关，因连续未入选而被物理删除。 |
| H09 / V09 情绪的所有权与有界容量 | 情绪容量按角色、分支、主体和类别隔离。强度有界，回看过去不改变现在。共情推断不能改写用户事实。 | 另一只猫的第六条焦虑把本角色唯一提示挤掉。 |
| H10 / V10 并发、版本与预览复核 | 提交以实际读集和受权范围复核，拒绝陈旧条件。同一已接受操作的逻辑效果至多一次。 | 后台模型晚到，把已取消的承诺改回有效。 |
| H11 / V11 权限、密钥与本机边界 | 未授权入口无权读写私有域。密钥只到已授权模型端点，响应、工具结果及日志不泄露密钥。 | 安全模式仍可经 MCP 写记忆，或调试输出含正文和密钥。 |
| H12 / V12 观察能力与提交不干扰 | 只读表现 API 不提供账本写入。表现事件超时、抛错、丢帧均不改变已提交数据或主回复语义。 | 慢动画插件排队阻塞回复，或观察插件收到原文与事务句柄。 |
| H13 / V13 启停、取消与关闭 | 已撤销作用域不可发布新结果。关闭时活动操作与连接有明确所有者，重复关闭无副作用。 | 旧提取回调在重新启用后以新授权落盘，或 close 后异步打开句柄。 |
| H14 / V14 备份、迁移与回滚 | 同一恢复点可恢复聊天目录、独立 MCP 原话、来源与投影依据。恢复/降级过程中不得无声丢掉后续有效写入。 | 在有新 MCP 记录时盲还原升级前快照。 |
| H15 / V15 增量读取与缓存等价 | 相同读快照上增量路径与全量基准返回相同可见证据与状态。父线变更、失效标记和外部写均可使缓存失效。 | 只收本分支最后新增行，漏掉祖先被更正或撤销。 |
| H16 / V16 发行入口与旧数据可用 | 所宣称的发行入口能用包内依赖完成各自最小闭环。新版能打开受支持旧档。 | 仓库内测试通过，安装包漏带 MCP 或旧 Codex 历史读不出。 |

## 有限模型校验

[测试验证事实] 交付时使用合成状态验证五组边界，必要依赖撤回与独立来源保留、含分叉和知情时点的可见性、共享原文的 MSC 预算、跨分区情绪容量与衰减、同一版本的竞争提交及同号重放。对象与成本取自文中算例，结果由 [M3](Write-v0.1.0-M3.md) 的验收定义解释。它们验证形式化规则的自洽性。产品端到端、进程崩溃恢复和延迟数值仍属于后续验收。
