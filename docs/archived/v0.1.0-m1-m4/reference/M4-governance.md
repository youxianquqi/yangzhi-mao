# system-model.json 的维护与自动化校验规范

**Schema 1.0.0 · 模型 1.0.0 · Write v0.1.0** ｜ [系统模型](system-model.json) ｜ [JSON Schema](system-model.schema.json) ｜ [架构决策](../Write-v0.1.0-M4.md)

## 1. 三种版本分开管理

| 标识 | 回答的问题 | 本版与变更约定 |
| --- | --- | --- |
| `sourceVersion`、`sourceArchiveSha256` | 所谓“现状”出自哪一份真实代码？ | 本版取有 196 个文件的发行源码，SHA-256 为 `d2c1e26cf6e1a0a728950ad047fe32ecbbf45fd0317727891e00f6774358c811`。未来可同时记录可验证的 Git 提交，不能用项目显示版本替代内容标识 |
| `schemaVersion` | 什么结构能被这一版工具正确读取？ | 首个正式版本 1.0.0。主版用于破坏性变更，次版用于兼容的可选能力，补丁用于不改可接受语义的勘误。各版本固定对应 Schema，旧版校验器遇新字段或版本应明确报告不支持 |
| `modelVersion`、`modelDate` | 对相同或更新代码作了哪一次架构判断？ | 本报告模型 1.0.0。更正行号/说明可升补丁。新增关系、证据或条件决策升次版。改变既有 ID 的约定、硬政策或不兼容的语义基线升主版。需要改变某 ID 所指关系时发新 ID 并记录前后承接，不将旧号重新分配 |

源包不变，补记界面接线仍须提升模型版本。只改模板措辞不应伪造源码版本变更。这些版本都不同于运行中的聊天修订、授权 γ、SQLite schema_version 和 evidenceVersion。

M3 输入成果包 SHA-256 为 `e8de009063103d3ce7628e7797c9b9c605e4d9ec8223013229df56e2c6bbc8ac`，其机器模型为 `967ee26aededae7ef710aa475ad22a7fe4f02a811d4b3d211179f491b61507ab`。无 schemaVersion 的历史文件按这一原始格式读取。先保留副本、检查端点与各图 local catalog，补充版本和本次决策所需的字段，验证后发布新研究快照。禁止把旧文件直接标成已经通过新 Schema。原始报告与 M3 历史 PR 记录在本包保留，后者不承担 M4 的排期含义。

## 2. 哪一处是权威

| 结构 | 权威内容 | 使用约束 |
| --- | --- | --- |
| `graphs.current/target` | 各自的 nodes、edges 和 sourceLocations | ID 在单图内唯一。同一实体可出现在两图。关系的 from/to/层/动词定义稳定。当前独有 R35、R49，不能按字母 R 推定两图都有 |
| `edges[].need / mechanism / status` | 必要性、实现可替代性、现状或目标状态 | 旧 necessity 只作 M1 兼容。关系状态属于图，目标状态可为有实验门的“条件目标”。M3 两图中编号相同的边可有不同 affects，但引用必须留在各自的图 |
| `architectureDecisions` | 九领域、六种处置、每项事实/目标/范围与接受条件 | 每条关系恰有一项主责 D。D 指向的边集合与边上的 decision 互为逆索引。允许“删除”行没有目标边。相关能力要在另一行可追踪 |
| `sourceCatalog` 及校验摘要 | 定位、符号说明、文件字节摘要和行锚点 | 源码/测试/配置文件使用仓库相对路径和 1 基行号。各图局部来源表只重复解析必要字段，必须与总表一致 |
| `guardrails / acceptanceLookup` | G/H/V 配对、反例、验收及已有测试定义 | 测试位置证明源码里有相应断言。不能凭测试文件名把新接口标为产品通过 |
| `designIndex / reviewItems / casebook / experiments` | K 设计索引、U 界面归属、S 算例、E 待实测事项 | 每个 S 保存输入、预期、适用层、G、实体、关系和排除项。K 的长文只在决定台账维护。产品验收另附真实入口证据 |
| `pullRequests / topologicalWaves` | M3 原始拓扑 | 为兼容旧报告保留、可检查引用。M4 不据此生成新的版本时程或排序 |

证据定位采用两道校验。文件 SHA-256 按原始字节计算，行 SHA-256 取 UTF-8-sig 解码后的指定逻辑行、去除换行并按 UTF-8 编码，保留缩进和其余空白。每个来源有独立行锚点，共享文件只保存一份文件摘要。若只有行号变化，工具先找符号与候选行，维护者再确认同一职责及真实上下游。哈希命中不能证明目标实现正确，尤其不能把目标修改面对等视为已接线。

## 3. 一次改动如何局部更新

1. 以源码发布摘要及实际 diff 为输入，从 `sourceCatalog` 反查受影响节点、边、D/G/V、用例与两份常驻简表。对运行时动态注册、共享文件/锁、模型提示与权限边另查消费者。
2. 改动只补到被触及的接口/关系。保持无关编号、旧事实与历史结论。新增来源附符号和精确锚点。边标明相位、模式、载荷、前提、失败行为和影响。若只更新源码版本，也须刷新实际变化文件/位置的凭据并确认其余仍匹配。
3. 拟议目标有实际入口、实现和可区分的验收证据后才纳入 current。语义确实相同可共用 B 关系。语义变更用新 ID 表达，在版本说明中保留承接关系。条件目标转为选定目标要记录实验输入、收益及硬门结果。
4. 用新修订重新生成决策的目标邻接表、局部来源表与已声明数量。若硬约束或工作方法确有变化才改常驻两页。稳定发布前核对包内相对链接。验证失败就继续保留上一个已验证模型及对应源码引用。

## 4. 两级校验门

结构层用本地 Draft 2020-12 Schema。字段必填性、类型、枚举、编号模式、固定形状、未知字段和 S01–S05 的输入结构在 Schema 中定义。下例可在成果包根目录用支持该草案的 PowerShell 执行。工具属于离线研究/工程环境，应用运行时不新增依赖。[JSON Schema Core](https://json-schema.org/draft/2020-12/json-schema-core) · [JSON Schema Validation](https://json-schema.org/draft/2020-12/json-schema-validation)

```powershell
Test-Json -LiteralPath './reference/system-model.json' -SchemaFile './reference/system-model.schema.json'
```

语义层建立 ID 索引，逐项执行下表。Schema 的 uniqueItems 比较整个数组元素，不能替代对对象 id 的唯一性检查。JSON 解析器在校验前应拒绝同一对象中的重复键，避免后来值掩盖前面的重复键。此项属于导入格式规则，下节列出的 5 个结构负例另计。

| 对象 | 拒绝条件 | 可重现的判别例 |
| --- | --- | --- |
| 图内拓扑 | ID 重复、计数不符、端点/affects/来源不在本图、已声明实体无任何关联、相位或 status 落错图 | 在 target.affects 引 C01，即使 C01 在 current 中存在也失败 |
| 跨图编号 | B 不在两图、同一 ID 的端点/语义层/动词改变、实体类型换义 | 将目标图中 R01 的动词改成其他操作，必须由语义检查检出 |
| 决策与证据 | D→边与边→D 不互逆、未覆盖、重复主责，K/U/S/E 或 G/H/V 引不存在编号，验收断言索引不一致 | 给另一 D 行追加 T25，或将 S01 冒充“产品通过” |
| 来源与版本 | 源码包指纹不符，路径越界，源文件/行号不存在，行/文件摘要变化或局部来源与总表不一致 | 移动或改写暗色 Token 行，应指出源键与受影响关系 |
| 历史兼容 | M3 既有编号换义、归档 PR 引用悬空或前置形成环 | 普通有向系统图允许反馈环。只有声称无环的依赖子图才作环检查 |
| 输出一致性 | 模型中的所有目标边不能从决策表恢复，报告中的 K/U/S/E/G 引错，相对文档链接断开 | 从选定/条件两类合并的目标表重新计数，本版应为 99 |

```text
parse JSON, rejecting duplicate object keys
validate against the schema pinned by schemaVersion
build per-graph node/edge/source indexes; verify retained identities
compare forward and inverse decision ownership, guard and evidence references
bind sourceVersion to its archive, verify line and file fingerprints
recalculate visible tables from the same data, rerun the five finite cases
publish only the verified model and its matching readable references
```

检查失败最少输出（规则名、文件、JSON Pointer/编号、图相位、期望、实得、相关来源）。例如，`scoped_affects, /graphs/target/edges/<index>/affects, R16, C01 不在目标图`。对缺定位和旧版本不可写的情形，保留原始模型。只有明确版本转换才发布带新 schemaVersion 的快照。索引/遍历的拓扑开销约 O(V+E+A+J)，A 为 affects 引用数、J 为其他交叉引用数。核验文件摘要还需读取相关源码字节。

下面这段只读 PowerShell 可在成果包根目录直接复核各图端点、影响引用及 D 的唯一主责。源码哈希、案例和跨层验收另按上表核验。

```powershell
$m = Get-Content -Raw -Encoding utf8 './reference/system-model.json' | ConvertFrom-Json -AsHashtable
$owners = @{}
foreach ($d in $m.architectureDecisions) {
    foreach ($id in $d.relations) {
        if ($owners.ContainsKey($id)) { throw "主责决策重复 $id" }
        $owners[$id] = $d.id
    }
}
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($g in @($m.graphs.current, $m.graphs.target)) {
    $nodes = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $edges = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($n in $g.nodes) { if (!$nodes.Add($n.id)) { throw "重复实体 $($n.id)" } }
    foreach ($e in $g.edges) { if (!$edges.Add($e.id)) { throw "重复关系 $($e.id)" } }
    foreach ($e in $g.edges) {
        if (!$nodes.Contains($e.from) -or !$nodes.Contains($e.to)) { throw "悬空端点 $($e.id)" }
        if ($e.decision -cne $owners[$e.id]) { throw "主责不一致 $($e.id)" }
        foreach ($a in $e.affects) { if (!$edges.Contains($a)) { throw "跨图或悬空影响 $a" } }
        [void]$seen.Add($e.id)
    }
}
if ($seen.Count -ne $owners.Count) { throw '有决策引用了不存在的关系' }
"通过 $($seen.Count) 个不同关系编号"
```

## 5. 本版验收记录

- **结构。** 使用本地 Draft 2020-12 校验器通过整个模型。删除 schemaVersion、非法处置枚举、计数改为字符串、增加未知顶层字段、将 S02 元组的时点改为字符串，5 个结构负例均拒绝。
- **语义。** 正例 118 个不同关系 ID 均有唯一主责 D。15 个独立负例分别改变节点唯一性、声明计数、端点、图内影响引用、主责映射、决策覆盖、现状/目标标记、跨图动词、验收索引、行摘要、文件摘要、算例证据级别、实验决策引用、历史拓扑或源码包摘要，均在预定的相应检查被检出。
- **基线。** 160 个来源键对应 86 个实际源码/文档/测试文件。发行源码 196 个文件逐字节匹配。五组合成算例按各自输入重算。这些结果不证明 SQLite 进程故障恢复、真实 WebView 体验或真实模型输出，判别方法见 [实验账](M4-verification.md)。
