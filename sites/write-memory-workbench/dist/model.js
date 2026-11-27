import {seed} from './seed.js';

export const tags=['已确认规则','待验证假设','作者/开发者裁决'];
export const statuses=['待确认','待验证','待办','进行中','阻塞','已落地','已通过','未通过','参考','已撤销','已淘汰'];
export const kinds=['基线记录','模型假设','实验结果','代码变更','问题证据','裁决结论','实现待办','测试用例','反例','版本记录','验收项'];
const f=(key,label,type='text',options)=>({key,label,type,options});
const subject=f('subject','主体','select',['用户','角色']);
const scope=[f('character','角色标识'),f('branch','剧情线标识')];
const verify=f('verification','核验 / 回归建议','area');
const review=[f('decision','裁决状态','select',['待裁决','采纳','驳回','已撤销']),f('reason','裁决或撤销依据','area')];
export const groups=[
 ['导航',[['home','工作台总览','总览'],['roadmap','里程碑','M0–M3']]],
 ['记忆与实验',[['memory','双主体记忆','记忆'],['emotions','情绪记录','情绪'],['diary','角色日记与日历','日记'],['maintenance','记忆维护','维护'],['context','动态上下文','上下文'],['values','双价值分析','Lᵢ / Rᵢ']]],
 ['工程与治理',[['workflow','三层协作','三层'],['kernel','微内核与插件','插件'],['engineering','工程约束','工程'],['agent','Agent 路线','Agent'],['quality','测试与版本验收','验收'],['audit','审计记录','审计']]]
];
export const definitions={
 roadmap:{name:'M0 / M1 / M2 / M3 里程碑',intro:'核对前置依赖、验收标准和阻塞项。研究文档归档不等于产品通过验收。',fields:[f('milestone','里程碑','select',['M0','M1','M2','M3']),f('accept','验收标准','area'),f('blocker','阻塞项','area'),verify]},
 memory:{name:'双主体记忆台账',intro:'分别记录角色人格与用户角色卡。事实或推断是证据属性，与治理分类不同。',fields:[subject,...scope,f('nature','事实 / 推断','select',['事实','推断']),f('occurred','发生时间（现实或剧情，注明时钟）'),f('known','获知时间 / POV'),f('recorded','记录时间','datetime-local'),f('correctable','可纠正状态','select',['可纠正','待核对','已更正','不可纠正']),f('importance','重要性','select',['普通','重要','保护']),f('lifecycle','生命周期','select',['候选','有效','归档','撤回']),verify]},
 emotions:{name:'用户与角色情绪',intro:'按角色、剧情线、主体和类别分别限额；满五条时需明确选择被替换记录，并说明依据。',fields:[subject,...scope,f('category','情绪类别'),f('occurred','发生时间'),f('intensity','强度 / 量表'),f('confidence','判断把握度 / 量表'),f('replacementReason','替换 / 淘汰依据','area'),verify]},
 diary:{name:'角色日记与日历',intro:'日历按现实日期显示，剧情时间独立记录。角色感想不是已发生的对话。',fields:[...scope,f('realDate','现实日期','date'),f('story','剧情时间（独立时钟）'),f('noTalk','当天对话','select',['有对话','无对话']),f('reflection','角色自主感想','area'),f('special','每日最特殊事件','area'),verify]},
 maintenance:{name:'记忆维护实验',intro:'记录简化、合并、保护和衰减的前后与依据；裁决或撤销只影响本工作台的实验记录。',fields:[f('operation','操作','select',['自动简化','重复合并','重要保护','记忆衰减']),f('before','变更前','area'),f('after','变更后','area'),...review,verify]},
 context:{name:'动态上下文实验',intro:'按任务筛选台账候选，手动判定纳入或排除，并核对 Token 预算和最小充分性。不调用产品检索引擎。',fields:[f('goal','任务目标','area'),f('budget','Token 预算','integer'),f('assessment','最小充分上下文评估','area'),f('result','结论 / 缺失的完整证据','area'),verify]},
 values:{name:'长期保留 Lᵢ / 当前调用 Rᵢ',intro:'两个指标分别记分和解释，不用 Lᵢ 代替 Rᵢ，也不预设公式或权重。',fields:[f('hypothesis','模型假设','area'),f('sample','样本与量表','area'),f('long','Lᵢ 长期保留值'),f('recall','Rᵢ 当前调用值'),f('goal','Rᵢ 对应任务'),f('result','实验结果 / 两值分歧及解释','area'),verify]},
 workflow:{name:'AI → 验证 → 存储',intro:'分清 AI 提议、确定性验证及事务存储的责任；每层结果均留证据。',fields:[f('stage','环节','select',['AI 语义决策','程序控制验证','存储层']),f('pov','POV / 分支 / 时间可见性'),f('proof','证据校验','area'),f('version','版本 / 收据 / 事务'),verify]},
 kernel:{name:'微内核与插件边界',intro:'保留原有裁决与历史来源；不把历史源码路径写成当前运行证据。',fields:[f('boundary','边界 / 插槽'),f('plugin','插件标识'),f('cleanup','停用与清理检查','area'),verify]},
 engineering:{name:'工程约束清单',intro:'工作台记录产品的本机工程约束；它不是产品后端，也不连接产品数据目录。',fields:[f('guardrail','护栏编号'),f('check','验证办法或证据','area'),verify]},
 agent:{name:'Agent 路线与待办',intro:'外部 Agent 复用已有订阅；桌面直接接 API。状态与端到端验证分别登记。',fields:[f('route','接入路径','select',['外部 Agent / 本机 stdio MCP','桌面 / OpenAI 兼容 API','双入口共享']),f('blocker','阻塞项','area'),verify]},
 quality:{name:'测试、反例与版本验收',intro:'登记用例、反例、证据、代码变更和版本验收；源码存在不等于用例通过。',fields:[f('version','版本 / 提交 / 包哈希'),f('check','步骤 / 验收标准','area'),f('result','实际结果','area'),f('blocker','阻塞项','area'),...review,verify]}
};
export const statusTone={已落地:'good',已通过:'good',已撤销:'muted',已淘汰:'muted',待确认:'warn',待验证:'warn',阻塞:'hot',未通过:'hot',进行中:'info',待办:'info'};
const now=()=>new Date().toISOString();
const uid=()=>crypto.randomUUID();
export const initial=()=>({schema:1,revision:0,records:structuredClone(seed),audit:[]});
export const getRecord=(state,id)=>state.records.find(r=>r.id===id);
export const norm=v=>String(v??'').normalize('NFKC').trim().toLowerCase();
export const isActiveEmotion=r=>r.module==='emotions'&&r.kind!=='基线记录'&&r.status!=='已淘汰'&&r.status!=='已撤销'&&r.fields?.subject&&r.fields?.category;
export const bucket=r=>JSON.stringify(['character','branch','subject','category'].map(k=>norm(r.fields?.[k])));
export const emotionPeers=(state,r)=>state.records.filter(x=>x.id!==r.id&&isActiveEmotion(x)&&bucket(x)===bucket(r));
const fail=message=>{throw new Error(message)};
const dataText=(v,n)=>typeof v==='string'&&v.length<=n;
const recordKeys=['id','module','title','tag','source','description','status','kind','links','fields','candidates','createdAt','updatedAt'];
function validateRecord(r){
 if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!recordKeys.includes(k)))fail('记录格式不正确。');
 if(!/^[a-zA-Z0-9_-]{1,80}$/.test(r.id??'')||!Object.hasOwn(definitions,r.module)||!tags.includes(r.tag)||!statuses.includes(r.status)||!kinds.includes(r.kind))fail('记录编号、模块、治理分类、状态或类型不正确。');
 if(!dataText(r.title,180)||!r.title.trim()||!dataText(r.source,500)||!r.source.trim()||!dataText(r.description,16000)||!Array.isArray(r.links)||r.links.length>80||r.links.some(x=>typeof x!=='string'))fail('标题、来源、说明或关联记录不正确；标题和来源必填。');
 if(r.kind==='模型假设'&&r.tag!==tags[1])fail('模型假设须标为「待验证假设」。');
 if(r.kind==='裁决结论'&&r.tag!==tags[2])fail('裁决结论须标为「作者/开发者裁决」。');
 if(!r.fields||typeof r.fields!=='object'||Array.isArray(r.fields))fail('字段格式不正确。');
 const legal=new Set([...definitions[r.module].fields.map(x=>x.key),'replacementId']);
 for(const [k,v] of Object.entries(r.fields)){if(!legal.has(k)||!dataText(v,16000))fail('模块字段格式不正确。');}
 for(const f of definitions[r.module].fields){const v=r.fields[f.key];if(v&&f.type==='select'&&!f.options.includes(v))fail(f.label+'选项不正确。'); if(v&&f.type==='date'&&!validDate(v))fail(f.label+'格式不正确。');if(v&&f.type==='integer'&&(!/^\d+$/.test(v)||Number(v)>1000000000))fail(f.label+'必须为有效非负整数。');}
 if(r.module==='emotions'&&(r.fields.subject||r.fields.category)&&(!r.fields.subject||!r.fields.category))fail('情绪记录必须同时填写主体与类别。');
 if(r.kind==='基线记录'&&r.module==='emotions'&&(r.fields.subject||r.fields.category))fail('请将具体情绪样本登记为实验结果或问题证据。');
 if(r.module==='emotions'&&r.kind!=='基线记录'&&['实验结果','问题证据'].includes(r.kind)&&(!r.fields.subject||!r.fields.category))fail('情绪样本须填写主体和类别。');
 if(r.module==='diary'&&r.kind==='实验结果'&&!r.fields.realDate)fail('每日记录须填写现实日期。');
 if(r.module==='maintenance'&&['采纳','驳回','已撤销'].includes(r.fields.decision)&&(!r.fields.reason||r.tag!==tags[2]))fail('采纳、驳回或撤销必须分类为「作者/开发者裁决」并说明依据。');
 if(r.candidates!==undefined){
  if(r.module!=='context'||!Array.isArray(r.candidates)||r.candidates.length>100||new Set(r.candidates.map(x=>x?.id)).size!==r.candidates.length)fail('候选列表格式不正确。');
  for(const x of r.candidates){if(!x||!dataText(x.id,80)||!['待评估','纳入','排除'].includes(x.choice)||!dataText(x.reason,2000)||!dataText(x.tokens,10)||!dataText(x.evidenceKey,120)||x.tokens!==''&&(!/^\d+$/.test(x.tokens)||Number(x.tokens)>1000000000)||x.choice!=='待评估'&&!x.reason.trim())fail('已判定的候选必须填写理由，Token 请填非负整数。');}
 }
 return r;
}
export function validDate(v){const d=new Date(v+'T00:00:00Z');return /^\d{4}-\d\d-\d\d$/.test(v)&&!isNaN(+d)&&d.toISOString().slice(0,10)===v;}
function validateRecords(records){
 if(!Array.isArray(records)||records.length>4000)fail('记录列表格式不正确，或超出 4000 条上限。');
 const byId=new Map(), buckets=new Map();
 for(const r of records){
  validateRecord(r);if(byId.has(r.id))fail('存在重复记录编号。');byId.set(r.id,r);
  if(isActiveEmotion(r)){const k=bucket(r),n=(buckets.get(k)||0)+1;if(n>5)fail('同一情绪桶不能保留超过五条有效记录。');buckets.set(k,n);}
 }
 for(const r of records){
  if(r.links.some(id=>id===r.id||!byId.has(id)))fail('存在关联缺失或指向自己的记录。');
  if(r.candidates?.some(x=>byId.get(x.id)?.module!=='memory'))fail('存在不属于记忆台账的上下文候选。');
 }
}
function event(state,action,before,after,reason=''){
 state.audit.push({id:uid(),at:now(),action,recordId:after?.id??before?.id??'',before:before??null,after:after??null,reason});
}
export function put(state,input,replaceId=''){
 const next=structuredClone(state);const previous=getRecord(next,input.id);
 const r=validateRecord({...input,createdAt:previous?.createdAt??now(),updatedAt:now()});
 if(isActiveEmotion(r)){
  const peers=emotionPeers(next,r);
  if(peers.length>=5){
   const old=peers.find(x=>x.id===replaceId);
   if(!old||!r.fields.replacementReason?.trim())fail('该情绪桶已有五条：请选择一条替换，并填写依据。');
   const copy={...old,status:'已淘汰',fields:{...old.fields,replacementId:r.id,replacementReason:r.fields.replacementReason},updatedAt:now()};
   next.records=next.records.map(x=>x.id===old.id?copy:x);
   event(next,'情绪淘汰',old,copy,r.fields.replacementReason);
  }
 }
 if(previous)next.records=next.records.map(x=>x.id===r.id?r:x);else next.records.push(r);
 validateRecords(next.records);
 event(next,previous?previous.status!==r.status?'状态变更 / 编辑':'编辑':'新增',previous,r);
 return advance(next);
}
export function rollback(state,id,reason){
 if(!reason?.trim())fail('撤销须填写依据。');
 const prev=getRecord(state,id);
 if(prev?.module!=='maintenance'||prev.fields.decision!=='采纳')fail('只能撤销已采纳的维护实验。');
 const next=structuredClone(state);
 const r={...prev,tag:tags[2],status:'已撤销',fields:{...prev.fields,decision:'已撤销',reason:reason.trim()},updatedAt:now()};
 next.records=next.records.map(x=>x.id===id?r:x);
 event(next,'撤销维护裁决',prev,r,reason.trim());
 return advance(next);
}
export function activeMaintenance(r){
 const {decision,before,after}=r.fields;
 return decision==='采纳'?after??'':before??'';
}
function advance(next){next.revision++;return next;}
export function restore(state,backup){
 if(backup?.schema!==1||!Array.isArray(backup.audit)||backup.audit.length>16000)fail('仅支持本工作台的第 1 版完整备份。');
 validateRecords(backup.records);
 const next=structuredClone(state);
 const known=new Set(next.audit.map(x=>x.id));
 for(const e of backup.audit){
  if(!e||typeof e!=='object'||!/^[a-zA-Z0-9_-]{1,80}$/.test(e.id??'')||!dataText(e.at,80)||!dataText(e.action,80)||!dataText(e.recordId,80)||!dataText(e.reason,16000))fail('备份审计格式不正确。');
  if(e.before!==null)validateRecord(e.before);
  if(e.after!==null)validateRecord(e.after);
  if(!known.has(e.id)){next.audit.push({id:e.id,at:e.at,action:e.action,recordId:e.recordId,reason:e.reason,before:e.before,after:e.after});known.add(e.id);}
 }
 const old=new Map(next.records.map(r=>[r.id,r]));
 for(const r of backup.records){const b=old.get(r.id);if(JSON.stringify(b)!==JSON.stringify(r))event(next,'导入记录',b,r);old.delete(r.id);}
 for(const r of old.values())event(next,'导入替换移除',r,null);
 next.records=structuredClone(backup.records);
 event(next,'导入备份',null,null,'当前记录已替换，保留原浏览器及备份审计。');
 return advance(next);
}
export function budgetSummary(candidates=[]){
 const included=candidates.filter(c=>c.choice==='纳入');const groups=new Map();
 for(const c of included){const k=norm(c.evidenceKey)||c.id;const t=c.tokens===''?null:Number(c.tokens);const values=groups.get(k)||[];values.push(t);groups.set(k,values);}
 let tokens=0,missing=0,conflicts=0;
 for(const values of groups.values()){
  const nums=[...new Set(values.filter(x=>x!==null))];
  if(!nums.length)missing++;else{tokens+=Math.max(...nums);if(nums.length>1)conflicts++;}
 }
 return {included:included.length,tokens,missing,conflicts,unreviewed:candidates.filter(c=>c.choice==='待评估').length};
}
export function searchRecords(records,query){
 const q=norm(query).split(/\s+/).filter(Boolean);
 return q.length?records.filter(r=>{const corpus=norm([r.id,r.title,r.module,r.kind,r.status,r.tag,r.source,r.description,...Object.values(r.fields),...r.links,...(r.candidates??[]).flatMap(c=>[c.id,c.choice,c.reason,c.evidenceKey])].join(' '));return q.every(t=>corpus.includes(t));}):records;
}
export function recommendations(state){
 const ordered=state.records.filter(r=>r.status!=='已撤销'&&r.status!=='已淘汰');
 const open=r=>!['已通过','已落地','参考'].includes(r.status);
 const priority=r=>r.status==='阻塞'||r.fields.blocker&&open(r)?0:r.status==='未通过'?1:r.kind==='问题证据'?2:3;
 const sorted=[...ordered].sort((a,b)=>priority(a)-priority(b)||String(b.updatedAt??'').localeCompare(a.updatedAt??''));
 return [
  {name:'当前优先级',hint:'阻塞与失败优先，其次是待办和问题证据。',items:sorted.filter(r=>open(r)&&(priority(r)<3||['待办','进行中'].includes(r.status))).map(r=>[r,(r.fields.blocker?'先解除阻塞：'+r.fields.blocker:'优先处理：'+r.title)])},
  {name:'待核验问题',hint:'待确认、待验证及尚未关闭的假设。',items:sorted.filter(r=>['待确认','待验证'].includes(r.status)||(r.tag===tags[1]&&open(r))).map(r=>[r,'核对来源与实测条件：'+r.title])},
  {name:'下一步实现任务',hint:'从待办、代码变更和显式阻塞生成。',items:sorted.filter(r=>open(r)&&(r.kind==='实现待办'||r.kind==='代码变更'||priority(r)===0)).map(r=>[r,priority(r)===0?'补证或解除阻塞：'+r.title:'确认最小可验步骤：'+r.title])},
  {name:'回归测试建议',hint:'优先采用记录中的核验建议，再看反例和验收条件。',items:sorted.filter(r=>r.fields.verification||['反例','测试用例','验收项','代码变更'].includes(r.kind)).map(r=>[r,r.fields.verification||r.fields.check||('新增或重跑关联回归：'+r.title)])}
 ];
}
export async function openStore(){
 if(!globalThis.indexedDB)fail('当前浏览器没有可用的 IndexedDB。');
 return new Promise((resolve,reject)=>{
  const req=indexedDB.open('write-memory-research-desk',1);
  req.onupgradeneeded=()=>req.result.createObjectStore('desk');
  req.onerror=()=>reject(req.error);
  req.onsuccess=()=>resolve(req.result);
 });
}
export function load(db){
 return new Promise((resolve,reject)=>{
  const req=db.transaction('desk').objectStore('desk').get('state');
  req.onsuccess=()=>resolve(req.result??initial());
  req.onerror=()=>reject(req.error);
 });
}
export function commit(db,revision,change){
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('desk','readwrite');const store=tx.objectStore('desk');const req=store.get('state');
  let next,problem;
  req.onsuccess=()=>{
   try{const current=req.result??initial();if(current.revision!==revision)fail('另一个页面已保存更新。请关闭此表单、刷新页面后重试。');next=change(current);store.put(next,'state');}
   catch(e){problem=e;tx.abort();}
  };
  tx.onabort=()=>reject(problem??tx.error??Error('保存失败。'));
  tx.oncomplete=()=>resolve(next);
 });
}
export const newId=uid;
