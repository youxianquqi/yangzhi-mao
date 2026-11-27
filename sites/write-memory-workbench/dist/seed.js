// Source notes are transcribed by reference, not copied from local user data.
export const baseline = '7a57fd3';
const C='已确认规则', H='待验证假设', D='作者/开发者裁决';
const request='用户需求｜创建养猫研发工作台（本轮及引用对话）';
const alg='docs/算法.md';
const p='PROJECT_PRINCIPLES.md';
const a='ARCHITECTURE_V1.md';
const g='AI_GUARDRAILS.md';
const archive='docs/archived/v0.1.0-m1-m4/';
const ref=archive+'reference/';
const m4=archive+'Write-v0.1.0-M4.md';
const model='docs/reference/Write-v0.2.0-Memory-Model.md';
const api='docs/write_v0_1_0_agent_api_reference.md';
const r=(id,module,title,tag,source,description,opt={})=>({id,module,title,tag,source,description,status:'参考',kind:'基线记录',links:[],fields:{},...opt});
export const seed=[
 r('m0','roadmap','M0 · 发行快照 / 基线索引',C,ref+'Write-v0.1.0-M1.md · 读图方法','M1 说明其现状图与 M0 共用同一发行快照。当前仓库未定位 M0 独立正文。',{status:'待确认',fields:{milestone:'M0',accept:'待补 M0 原件或原始核验记录，再确认验收标准。',blocker:'缺 M0 独立来源'}}),
 r('m1','roadmap','M1 · 第一性原理与关系地图',C,ref+'Write-v0.1.0-M1.md','文档已归档；现状图和目标图分别维护，可沿编号定位源码。文档完成不等于产品验收。',{status:'已落地',links:['m0'],fields:{milestone:'M1',accept:'可分别定位两个图及其来源索引；不把目标边标成现状。'}}),
 r('m2','roadmap','M2 · 状态、因果与约束模型',C,ref+'Write-v0.1.0-M2.md','模型与有限算例已记录；该阶段未执行产品测试或实机压测。',{status:'已落地',links:['m1'],fields:{milestone:'M2',accept:'记录完整轮、记忆提议的线性化点及两个恢复反例；标注模型算例的证据边界。'}}),
 r('m3','roadmap','M3 · 开发与变更核验手册',C,ref+'Write-v0.1.0-M3.md','工程变更须说明读写者、成功条件、失败时保全的数据。M3 历史拓扑不用于生成新的排期。',{status:'已落地',links:['m1','m2'],fields:{milestone:'M3',accept:'可追溯工程护栏 G、验收 V、源码/测试定义；产品测试需另记录。'}}),
 r('m4','quality','M4 · 历史存储决策',D,m4,'保留聊天 JSON 与记忆 SQLite 的历史设计决策，供追踪演进。',{kind:'版本记录',fields:{version:'v0.1.0 / M4',check:'历史理论收口。'},links:['m3','stack','agent-mcp']}),
 r('stack','engineering','本地 Agent 技术栈',D,a+'；'+p+'；package.json','Node.js 26 LTS、TypeScript 和 MCP SDK v2。宿主管理当前对话，记忆服务通过本机 stdio 提供长期经历。'),
 r('memory-schema','memory','双主体、证据与可见性',C,p+'；'+g+' G05/G06','角色人格与用户角色卡分开；区分事实和推断，不用推断盖过原始证据。发生、知情、记录时间不互换；同一记录仍要尊重不同主体、角色和剧情分支的可见范围。'),
 r('emotion-cap','emotions','每组情绪最多五个活动样本',C,alg+'；'+g+' G09','按可见性、主体与情绪类别上限选择样本。工作台可独立录入六选五的实验裁决。'),
 r('emotion-algo','emotions','替换策略评估',H,alg+'；src/memory/emotions.ts','当前投影按可见性、证明和状态选样。比较配置或替换策略仍需回放。',{status:'待验证',kind:'模型假设',links:['emotion-cap'],fields:{verification:'检查第六条样本、主体隔离、跨线隔离和历史回看。'}}),
 r('diary-rules','diary','现实日历与剧情时间',C,model,'日记和日历属于理论模型的派生视图方向。工作台可录入样本，角色感想与已发生事件分开追踪。'),
 r('maintenance-rules','maintenance','简化、合并、保护与衰减',C,request+'；'+alg+'；'+g+' G06/G08','维护保留变更前后、证据和裁决；不可把被合并的证据当作消失，重要承诺须可追溯。'),
 r('maintenance-hypothesis','maintenance','衰减时钟与参数要实验',H,alg+' · 开放问题','现实时间间隔与剧情经历量对衰减的净影响待比较；不预设半衰期。',{kind:'模型假设',status:'待验证',links:['maintenance-rules'],fields:{operation:'记忆衰减',verification:'比较相同证据下两种时钟；未兑现承诺不得被衰减误删。'}}),
 r('recall-rules','context','开场快照与证据查史',C,alg+'；'+g+' G05–G08','空查询快照优先边界、称呼及活跃承诺。带主题查史补齐可见证据闭包，预算不足时明确缺据。'),
 r('value-rules','values','长期保留、快照与查询价值',C,model,'长期价值决定是否保留在 Top-K，快照价值决定开场带入内容，查询价值决定明确查史取哪些证据。'),
 r('layer-ai','workflow','AI 语义决策',C,p+'；'+request,'模型负责生成或提出语义候选；没有可用 AI 时提示检查配置，不用规则式 NLP 或无 AI 对话兜底。',{fields:{stage:'AI 语义决策'}}),
 r('layer-verify','workflow','程序控制验证',C,g+' G04–G07/G10；'+api,'在程序层验证 POV、主体、分支及分叉、发生和知情时点、原文/来源、证据闭包、授权与版本。',{links:['layer-ai'],fields:{stage:'程序控制验证'}}),
 r('layer-store','workflow','存储和可重复核验',C,a+'；'+g+' G07/G10','事务保存验证结果、版本/收据与来源；最小充分上下文是回读和预算的验证条件，不是把推断写成事实的理由。',{links:['layer-verify','atomic'],fields:{stage:'存储层'}}),
 r('kernel','kernel','src/kernel.js 的不可变边界',D,request+'；'+m4+' D11/D12','记录本轮要求保持 src/kernel.js 不可变；工作台不修改产品内核。路径是历史架构定位，不代表当前源码树仍有同名文件。具体上游变更须另附裁决，不能将此记录解释为冻结所有核心演进。'),
 r('slots','kernel','promptBuilder / storage / agent 插槽',C,ref+'Write-v0.1.0-M1.md · 接口；'+m4+' D11','历史架构通过显式槽与授权扩展；普通插件不应取得核心账本写权限。表现层仅订阅获准、可丢的观察事件。',{links:['kernel']}),
 r('dispose','kernel','历史扩展生命周期设计',C,request+'；'+m4,'保留历史扩展的撤权、中止、排空和清理设计。',{links:['kernel']}),
 r('plugins','kernel','历史角色卡与剧情线索设计',C,ref+'M4-verification.md U01–U04','保留历史扩展核查记录。当前角色卡导入以 MCP 接口为准。',{links:['slots','dispose']}),
 r('atomic','engineering','SQLite WAL、原子持久化与跨进程锁',C,a+'；'+api,'本地已有完整轮通过 JSON 原子发布。经历账本使用 SQLite WAL / BEGIN IMMEDIATE。读屏障保持只读，锁序为 membership、排序 threads、短 auth。'),
 r('security','engineering','本机 stdio、权限与安全模式',C,g+' G11/G13；'+api,'宿主负责认证与模型上下文，本地工具校验来源、作用域及版本并脱敏诊断。SAFE_MODE=1 拒绝写入。'),
 r('agent-mcp','agent','本机 stdio MCP 长期记忆',C,api+'；src/mcp/tools.ts','公开 8 个工具。外部 Agent 使用已有订阅，跨会话通过本机 DATA_DIR 与 Memory Core 共享经历。',{status:'已落地',links:['stack']}),
 r('agent-bootstrap','agent','Skill / Bootstrap 接入指引',C,'SKILL.md；BOOTSTRAP.md','已提供本机 stdio 接入与陪伴技能说明；新机器低门槛与重启后的连通性仍应实测。',{status:'已落地',links:['agent-mcp']}),
 r('agent-first','agent','新会话的首次体验',C,'README.md；BOOTSTRAP.md；SKILL.md','验证在宿主创建角色、读取空查询快照、用纯文字陪聊，并从新会话找回已提交的经历。',{kind:'验收项',status:'待办',links:['stack','release'],fields:{verification:'记录使用的宿主、配置和重启后的实际结果。'}}),
 r('agent-search','agent','中文召回基线与候选实验',H,'README.md · 当前状态；'+m4+' D16；'+ref+'Write-v0.1.0-M2.md §3','不将候选升级当作已启用。在同一盲测集比较短中文名、否定、更正和最近指代；记录 Recall@k、错误确认、Token 和成本，未来泄漏为淘汰条件。',{kind:'模型假设',status:'待验证',links:['recall-rules','counter']}),
 r('tests','quality','仓库自动化测试定义',C,'test/persistence/；test/memory/；test/mcp/；test/agent-e2e-eval.test.ts','覆盖持久层、记忆动力学、核心容量、MCP 及跨进程 Agent 往返。',{kind:'测试用例',links:['atomic','agent-mcp']}),
 r('counter','quality','反例：改史后首次召回',C,g+' G03/G06；'+api,'使用当前索引过滤失去支撑的承诺。读取保持只读，写流程对账并级联失效。',{kind:'反例',links:['atomic','layer-verify'],fields:{check:'核对读前后账本水位和核心资格。'}}),
 r('release','quality','V1.0 Agent 验收门',C,g+' G16；'+p,'执行 TypeScript 检查与 Node 测试。覆盖实际 stdio 工具发现、快照、提议、重启读证与旧档兼容。',{kind:'验收项',status:'待确认',links:['m3','tests','security'],fields:{version:'V1.0',check:'记录实际执行命令和结果。'}})
];
