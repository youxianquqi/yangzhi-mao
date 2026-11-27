import {baseline} from './seed.js';
import {tags,statuses,kinds,groups,definitions,statusTone,getRecord,isActiveEmotion,bucket,emotionPeers,put,rollback,activeMaintenance,restore,budgetSummary,searchRecords,recommendations,openStore,load,commit,newId} from './model.js';

const $=s=>document.querySelector(s);
const main=$('#main'),dialog=$('#dialog'),dc=$('#dialog-content');
const names=Object.fromEntries(groups.flatMap(([,items])=>items.map(([k,n])=>[k,n])));
const marks=['▦','◫','▤','◉','▣','◇','⟐','≋','≡','⌑','⚙','▷','✓','◷'];
let db,state,storageError='',view='home',activeId='',dialogMode='',applyingRoute=false,search='',timer,calDate='';
const filters=new Map();
const t0=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
let year=Number(t0.slice(0,4)),month=Number(t0.slice(5,7))-1;
const formatTime=v=>v?(isNaN(+new Date(v))?'日期待确认':new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'}).format(new Date(v))):'—';
function el(tag,attrs={},...children){
 const node=document.createElement(tag);
 for(const [k,v] of Object.entries(attrs)){
  if(v===undefined||v===null||v===false)continue;
  if(k.startsWith('on')&&typeof v==='function')node.addEventListener(k.slice(2),v);
  else if(k==='class')node.className=v;
  else if(k==='value')node.value=v;
  else node.setAttribute(k,v===true?'':String(v));
 }
 node.append(...children.flat(Infinity).filter(x=>x!==undefined&&x!==null&&x!==false).map(x=>x instanceof Node?x:document.createTextNode(String(x))));
 return node;
}
const btn=(title,fn,cl='',extra={})=>el('button',{type:'button',class:cl,onclick:fn,...extra},title);
const badge=(v,cl='')=>el('span',{class:'badge '+cl},v);
const tagBadge=v=>badge(v,['rule','hyp','decision'][tags.indexOf(v)]);
const statBadge=v=>badge(v,statusTone[v]);
const empty=v=>el('p',{class:'empty'},v);
const sectionHead=(title,desc,action)=>el('div',{class:'section-head'},el('div',{},el('h2',{},title),desc&&el('p',{},desc)),action);
const href=r=>'#'+r.module+'/'+r.id;
const link=(r,text=r.title,cl='record-title')=>el('a',{href:href(r),class:cl},text);
const links=ids=>ids?.length?el('span',{class:'chips'},ids.map(id=>{const r=getRecord(state,id);return r?link(r,r.title,'badge'):badge(id)})):'—';
const sel=(options,value='',blank='请选择')=>{
 const x=el('select',{},blank!==false&&el('option',{value:''},blank),options.map(v=>Array.isArray(v)?el('option',{value:v[0]},v[1]):el('option',{value:v},v)));
 x.value=value;return x;
};
function note(message,error=false){
 const t=$('#toast');t.textContent=message;t.className='toast'+(error?' error':'');t.hidden=false;
 clearTimeout(timer);timer=setTimeout(()=>t.hidden=true,4200);
}
function side(){
 let n=0;
 $('#nav').replaceChildren(...groups.map(([group,items])=>el('div',{class:'nav-group'},el('p',{class:'nav-label'},group),items.map(([id,title])=>el('a',{href:'#'+id,class:'nav-link','aria-current':view===id?'page':undefined},el('span',{class:'nav-mark','aria-hidden':'true'},marks[n++]),title)))));
 $('#location').textContent=names[view]??'全站搜索';
 $('#foot').textContent=storageError?'当前为只读视图 · '+storageError:'本浏览器 IndexedDB · 独立研发台账 · 初始依据：仓库 '+baseline+' 与用户需求 · 不与产品或云端同步';
}
function go(id,record){
 const key='#'+id+(record?'/'+record:'');
 if(location.hash!==key)location.hash=key;else route();
}
function closeNav(){ $('#sidebar').classList.remove('shown');$('#menu').setAttribute('aria-expanded','false'); }
function route(){
 if(!state)return;
 const [a,b]=location.hash.slice(1).split('/');
 const next=Object.hasOwn(names,a)||a==='search'?a:'home';
 const changed=next!==view;
 view=next;activeId=b&&getRecord(state,b)?.module===view?b:'';
 closeNav();render();
 if(changed)window.scrollTo(0,0);
 if(activeId)showRecord(getRecord(state,activeId));
 else if(dialog.open&&dialogMode==='record'){applyingRoute=true;dialog.close();}
}
window.addEventListener('hashchange',route);
$('#menu').addEventListener('click',()=>{const open=$('#sidebar').classList.toggle('shown');$('#menu').setAttribute('aria-expanded',String(open));});
$('#global-search').addEventListener('submit',e=>{e.preventDefault();search=$('#search').value.trim();go('search');});
$('#add').addEventListener('click',()=>editRecord(null,definitions[view]?view:'quality'));
$('#backup').addEventListener('click',()=>showBackup());
dialog.addEventListener('close',()=>{
 if(!applyingRoute&&activeId){history.replaceState(null,'','#'+view);activeId='';}
 applyingRoute=false;dialogMode='';
});
function render(){
 side();
 $('#add').disabled=!db;
 main.replaceChildren(...(view==='home'?renderHome():view==='search'?renderSearch():view==='audit'?renderAudit():renderModule(view)));
}
function stat(n,label,dest){
 return el('a',{class:'stat',href:'#'+dest},el('span',{},label),el('strong',{},n));
}
function recPanel(group){
 return el('article',{class:'panel'},el('h3',{},group.name),el('small',{},group.hint),group.items.length
 ?el('ul',{class:'recs'},group.items.slice(0,4).map(([r,copy])=>el('li',{},link(r,copy),el('small',{},r.tag,' · ',r.title))))
 :el('p',{class:'ghostline'},'暂无符合条件的记录。'),
 group.items.length>4&&el('details',{class:'expand'},el('summary',{},'其余 '+(group.items.length-4)+' 条'),el('ul',{class:'recs'},group.items.slice(4).map(([r,copy])=>el('li',{},link(r,copy),el('small',{},r.tag,' · ',r.title))))));
}
function renderHome(){
 const pending=state.records.filter(r=>['待办','待确认','待验证','进行中','阻塞','未通过'].includes(r.status));
 const recs=recommendations(state);
 return [
  el('section',{class:'hero'},el('div',{},el('div',{class:'eyebrow'},'V1.0 研发工作台'),
   el('h1',{},'经历驱动记忆研发工作台'),
   el('p',{},'用可追溯的证据推进建模、实验与版本验收。产品规则、研究假设和作者裁决各有记录。'),
   el('div',{class:'chips'},badge('双入口，共享记忆语义'),badge('独立台账 · 浏览器本地保存')))),
  storageError&&el('p',{class:'notice error'},storageError),
  el('div',{class:'grid four'},stat(state.records.length,'台账记录','search'),stat(pending.length,'开放记录','agent'),stat(state.records.filter(r=>r.module==='roadmap').length,'里程碑记录','roadmap'),stat(state.audit.length,'审计事件','audit')),
  el('section',{class:'section'},sectionHead('研发决策面板','以下是基于台账的工作建议，不是产品规则或作者裁决。',el('span',{class:'stamp'},'随保存更新 · 修订 '+state.revision)),
   el('div',{class:'grid two'},recs.map(recPanel))),
  el('section',{class:'section'},sectionHead('里程碑快照','状态描述的是带来源的记录，不代替发行验收。',el('a',{href:'#roadmap'},'打开里程碑')),
   board(state.records.filter(r=>r.module==='roadmap').slice(0,4))),
  el('section',{class:'section'},sectionHead('治理分类','分类与状态、事实 / 推断各自独立。'),el('div',{class:'grid three'},[
   ['已确认规则','来自用户或仓库确认的边界与事实。'],['待验证假设','候选解释、方法与待实测效果。'],['作者/开发者裁决','有明确来源、理由与影响范围的取舍。']
  ].map(([k,d])=>el('article',{class:'panel'},tagBadge(k),el('p',{class:'ghostline'},d)))))
 ].filter(Boolean);
}
function board(rows){
 if(!rows.length)return empty('没有符合筛选条件的里程碑。');
 return el('div',{class:'grid four board'},rows.map(r=>el('article',{class:'tile'},
  el('div',{class:'chips'},badge(r.fields.milestone||'未分配'),statBadge(r.status)),
  el('h3',{},link(r)),tagBadge(r.tag),el('dl',{},el('dt',{},'依赖'),el('dd',{},links(r.links)),el('dt',{},'验收标准'),el('dd',{},r.fields.accept||'待确认'),el('dt',{},'阻塞项'),el('dd',{},r.fields.blocker||'未记录')),
  el('small',{},'变更 '+state.audit.filter(e=>e.recordId===r.id).length+' 条 · ',link(r,'查看详情和审计','')))));
}
const facets={
 memory:[['subject','主体',['用户','角色']],['nature','证据属性',['事实','推断']]],
 emotions:[['subject','主体',['用户','角色']]],
 maintenance:[['operation','操作',['自动简化','重复合并','重要保护','记忆衰减']]],
 roadmap:[['milestone','阶段',['M0','M1','M2','M3']]],
 workflow:[['stage','环节',['AI 语义决策','程序控制验证','存储层']]]
};
function rowsOf(id){return state.records.filter(r=>r.module===id);}
function renderModule(id){
 const d=definitions[id],result=el('section',{'aria-label':'记录结果'}),filter=filters.get(id)??{};
 filters.set(id,filter);
 const all=rowsOf(id);
 const fields=[['q','模块内搜索',null],['tag','治理分类',tags],['status','状态',statuses],...(facets[id]??[]),['kind','记录类型',kinds]];
 const refresh=()=>{
  const rows=searchRecords(all,filter.q).filter(r=>fields.every(([key])=>key==='q'||!filter[key]||(r[key]??r.fields[key])===filter[key])&&(id!=='diary'||!calDate||r.fields.realDate===calDate));
  result.replaceChildren(el('p',{class:'stamp','aria-live':'polite'},'显示 '+rows.length+' / '+all.length+' 条'),
   id==='roadmap'?board(rows):table(rows,id));
 };
 const controls=filterBar(fields,filter,refresh);refresh();
 const extras=[];
 if(id==='diary')extras.push(calendar(all));
 if(id==='emotions')extras.push(emotionCounts(all));
 if(id==='workflow')extras.push(el('div',{class:'grid three'},['layer-ai','layer-verify','layer-store'].map(key=>{const r=getRecord(state,key);return r&&el('article',{class:'panel'},tagBadge(r.tag),el('h3',{},link(r)),el('p',{class:'ghostline'},r.description));})));
 return [el('header',{class:'page-heading'},el('div',{},el('p',{class:'eyebrow'},groups.find(([,items])=>items.some(([k])=>k===id))[0]),el('h1',{},d.name),el('p',{},d.intro)),btn('＋ 新增',()=>editRecord(null,id),'primary',{disabled:!db})),
  ...extras,el('div',{class:extras.length?'section':''},controls,result)];
}
function filterBar(fields,filter,refresh){
 return el('div',{class:'filters'},fields.map(([k,name,opts])=>{
  const input=opts?sel(opts,filter[k],'全部'):el('input',{type:'search',value:filter[k]??'',placeholder:'关键词、来源、编号'});
  input.addEventListener(opts?'change':'input',()=>{filter[k]=input.value;refresh();});
  return el('label',{class:opts?'':'grow'},name,input);
 }));
}
function renderSearch(){
 const result=el('section',{'aria-label':'搜索结果'});
 const filter=filters.get('search')??{};filters.set('search',filter);
 const fields=[['module','模块',Object.keys(definitions).map(k=>[k,names[k]])],['tag','治理分类',tags],['status','状态',statuses],['kind','记录类型',kinds]];
 const refresh=()=>{
  const rows=searchRecords(state.records,search).filter(r=>fields.every(([k])=>!filter[k]||r[k]===filter[k]));
  result.replaceChildren(el('p',{class:'stamp','aria-live':'polite'},'找到 '+rows.length+' 条'),table(rows,'search'));
 };
 refresh();
 return [el('header',{class:'page-heading'},el('div',{},el('p',{class:'eyebrow'},'跨模块检索'),el('h1',{},search?'搜索：'+search:'全部记录'),el('p',{},'可搜索标题、来源、说明、字段、记录编号与候选理由。'))),filterBar(fields,filter,refresh),result];
}
const metrics={
 memory:['主体 / 类型',r=>[r.fields.subject,r.fields.nature,r.fields.importance].filter(Boolean).join(' · ')],
 emotions:['情绪桶',r=>[r.fields.subject,r.fields.category,r.fields.branch].filter(Boolean).join(' · ')],
 diary:['现实 / 剧情时间',r=>[r.fields.realDate,r.fields.story,r.fields.noTalk].filter(Boolean).join(' · ')],
 maintenance:['操作 / 裁决',r=>[r.fields.operation,r.fields.decision].filter(Boolean).join(' · ')],
 context:['候选 / 已知 Token',r=>r.candidates?String(r.candidates.length)+' 条 · '+budgetSummary(r.candidates).tokens+' Token':''],
 values:['双指标',r=>r.fields.long||r.fields.recall?'Lᵢ '+(r.fields.long||'—')+' / Rᵢ '+(r.fields.recall||'—'):''],
 quality:['版本 / 提交',r=>r.fields.version??''],
 search:['模块',r=>names[r.module]]
};
function table(rows,id){
 if(!rows.length)return empty('未找到记录。可调整筛选，或新增一条带来源的记录。');
 const extra=metrics[id];
 return el('div',{class:'table-wrap'},el('table',{},el('thead',{},el('tr',{},['标题 / 来源','分类 / 类型','状态',extra?.[0],'操作'].filter(Boolean).map(x=>el('th',{scope:'col'},x)))),
  el('tbody',{},rows.map(r=>el('tr',{},
   el('td',{},link(r),el('small',{},r.source)),
   el('td',{},tagBadge(r.tag),el('small',{},r.kind)),
   el('td',{},statBadge(r.status)),
   extra&&el('td',{},extra[1](r)||'—'),
   el('td',{class:'row-actions'},btn('编辑',()=>editRecord(r),'text',{disabled:!db,'aria-label':'编辑 '+r.title})))))));
}
function emotionCounts(rows){
 const buckets=new Map();
 for(const r of rows.filter(isActiveEmotion)){
  const key=bucket(r);const data=buckets.get(key)??[r,0];data[1]++;buckets.set(key,data);
 }
 return el('section',{class:'panel'},el('h2',{},'有效记录 / 每桶 5 条'),el('p',{class:'ghostline'},'空白角色或剧情线作为未指定范围单独计数。淘汰样本可按状态查看，不计入有效槽。'),
  el('div',{class:'chips'},[...buckets.values()].map(([r,n])=>badge([r.fields.character||'角色未指定',r.fields.branch||'线未指定',r.fields.subject,r.fields.category].join(' / ')+' · '+n+'/5',n===5?'warn':'info'))),
  !buckets.size&&el('p',{class:'stamp'},'尚无录入样本。'));
}
const isoDay=(y,m,d)=>String(y).padStart(4,'0')+'-'+String(m+1).padStart(2,'0')+'-'+String(d).padStart(2,'0');
function calendar(rows){
 const first=(new Date(year,month,1).getDay()+6)%7,last=new Date(year,month+1,0).getDate();
 const count=new Map();for(const r of rows)if(r.fields.realDate)count.set(r.fields.realDate,(count.get(r.fields.realDate)??0)+1);
 function step(delta){const next=new Date(year,month+delta,1);year=next.getFullYear();month=next.getMonth();calDate='';render();}
 return el('section',{class:'panel calendar'},
  el('header',{class:'calendar-head'},btn('上月',()=>step(-1)),el('h2',{},year+' 年 '+(month+1)+' 月 · 现实日历'),btn('下月',()=>step(1))),
  el('div',{class:'calendar-grid'},['一','二','三','四','五','六','日'].map(d=>el('span',{class:'dow'},d)),
   Array.from({length:first},()=>el('span',{})),
   Array.from({length:last},(_,i)=>{const d=isoDay(year,month,i+1);return el('button',{type:'button',class:'day','aria-label':d+' · '+(count.get(d)??0)+' 条日记','aria-pressed':String(calDate===d),onclick:()=>{calDate=calDate===d?'':d;render();}},i+1,count.get(d)&&el('mark',{},count.get(d)));})),
  el('div',{class:'calendar-summary'},el('span',{class:'stamp'},calDate?'筛选现实日 '+calDate:'选择现实日筛选。剧情时间保留在日记详情。'),
   calDate&&btn('为此日新增',()=>editRecord(null,'diary',{realDate:calDate}),'primary',{disabled:!db})));
}
function renderAudit(){
 const result=el('section',{'aria-label':'审计结果'});
 const filter=filters.get('audit')??{};filters.set('audit',filter);
 const fields=[['q','搜索审计',null],['action','动作',[...new Set(state.audit.map(e=>e.action))]]];
 const refresh=()=>{
  const rows=state.audit.slice().reverse().filter(e=>(!filter.action||e.action===filter.action)&&(!filter.q||[e.reason,e.recordId,e.before?.title,e.after?.title,e.before?.tag,e.after?.tag].some(x=>x?.toLowerCase().includes(filter.q.trim().toLowerCase()))));
  result.replaceChildren(el('p',{class:'stamp'},'显示 '+rows.length+' / '+state.audit.length+' 条'),
   rows.length?el('div',{class:'panel trail'},rows.map(renderEvent)):empty('还没有变更。新增、编辑、状态变更、替换或导入后会自动记账。'));
 };
 refresh();
 return [el('header',{class:'page-heading'},el('div',{},el('p',{class:'eyebrow'},'变更追溯'),el('h1',{},'审计记录'),el('p',{},'本浏览器记录前后版本、时间和依据；不是防篡改存证系统。'))),filterBar(fields,filter,refresh),result];
}
function renderEvent(e){
 const rec=getRecord(state,e.recordId),snap=e.after??e.before;
 return el('details',{},el('summary',{},e.action+' · '+(snap?.title??'工作台')+' · '+formatTime(e.at)),
  el('div',{class:'chips'},snap&&tagBadge(snap.tag),rec&&link(rec,'打开记录','badge')),
  e.reason&&el('p',{class:'preline'},e.reason),
  el('div',{class:'grid two'},['before','after'].map((k,i)=>el('div',{},el('small',{},i?'变更后':'变更前'),el('pre',{},e[k]?JSON.stringify(e[k],null,2):'—')))));
}
function frame(title,body,actions,mode){
 dialogMode=mode;
 dc.replaceChildren(el('header',{class:'dialog-head'},el('h2',{id:'dialog-title'},title),btn('×',()=>dialog.close(),'icon',{'aria-label':'关闭对话框'})),
  body,actions);
 if(!dialog.open)dialog.showModal();else dialog.scrollTop=0;
}
function readBudget(r){
 const data=budgetSummary(r.candidates),budget=r.fields.budget?Number(r.fields.budget):null;
 return el('p',{class:'notice inline'},'已纳入 '+data.included+' 条 · 去重后已知 '+data.tokens+' Token'+(budget===null?' / 无预算': ' / '+budget+' Token')+
  (budget!==null&&data.tokens>budget?'（已超预算）':'')+' · '+data.missing+' 组缺 Token · '+data.conflicts+' 组成本不一致 · '+data.unreviewed+' 条待评估。');
}
function showRecord(r){
 const d=definitions[r.module];
 const labels=d.fields.map(x=>[x.key,x.label]);
 if(r.fields.replacementId){labels.push(['replacementId','替换后的记录']);}
 const audit=state.audit.filter(e=>e.recordId===r.id).reverse();
 const vals=r.module==='values'&&[r.fields.long,r.fields.recall].some(Boolean);
 const body=el('div',{class:'dialog-body details'},el('div',{class:'chips'},tagBadge(r.tag),statBadge(r.status),badge(r.kind),badge(names[r.module])),
  el('p',{class:'stamp'},'编号 '+r.id+' · 最近保存 '+formatTime(r.updatedAt)),
  el('p',{},r.description||'未填写说明。'),
  el('dl',{class:'fields'},el('div',{class:'wide'},el('dt',{},'来源 / 证据'),el('dd',{},r.source)),
   el('div',{class:'wide'},el('dt',{},r.module==='roadmap'?'依赖记录':'关联记录'),el('dd',{},links(r.links))),
   labels.filter(([k])=>r.fields[k]&&(!vals||!['long','recall'].includes(k))).map(([k,label])=>el('div',{},el('dt',{},label),el('dd',{},k==='replacementId'?links([r.fields[k]]):r.fields[k])))),
  vals&&el('div',{class:'grid two comparison'},el('article',{class:'panel'},el('h3',{},'Lᵢ · 长期保留'),el('p',{},r.fields.long||'未录入')),el('article',{class:'panel'},el('h3',{},'Rᵢ · 当前调用'),el('p',{},r.fields.recall||'未录入'))),
  r.module==='maintenance'&&r.fields.operation&&el('p',{class:'notice inline'},'当前实验生效文本：'+(activeMaintenance(r)||'未录入')),
  r.module==='context'&&r.candidates&&[
   readBudget(r),el('div',{class:'table-wrap'},el('table',{},el('thead',{},el('tr',{},['候选记忆','结论 / 理由','Token','原文去重键'].map(h=>el('th',{},h)))),
    el('tbody',{},r.candidates.map(c=>{const x=getRecord(state,c.id);return el('tr',{},el('td',{},x?link(x):c.id),el('td',{},badge(c.choice),el('small',{},c.reason)),el('td',{},c.tokens||'—'),el('td',{},c.evidenceKey||'—'));}))))
  ],
  el('section',{class:'trail'},el('h3',{},'变更记录'),audit.length?audit.map(renderEvent):el('small',{},'原始种子或无后续变更。')));
 const actions=el('footer',{class:'dialog-actions'},btn('关闭',()=>dialog.close()),
  r.module==='maintenance'&&r.fields.decision==='采纳'&&btn('撤销维护裁决',()=>showRollback(r),'danger',{disabled:!db}),
  btn('编辑 / 变更状态',()=>editRecord(r),'primary',{disabled:!db}));
 frame(r.title,body,actions,'record');
}

function fieldInput(def,value=''){
 const {type,options}=def;
 if(type==='select')return sel(options,value);
 if(type==='area')return el('textarea',{value, maxlength:16000,rows:3});
 return el('input',{type:type==='integer'?'number':type,value,maxlength:500,min:type==='integer'?'0':undefined,max:type==='integer'?'1000000000':undefined,step:type==='integer'?'1':undefined});
}
const fieldLabel=(name,input,wide=false,help='')=>el('label',{class:'form-field'+(wide?' span':'')},name,input,help&&el('small',{},help));
function cancelEdit(){
 const r=activeId&&getRecord(state,activeId);
 if(r)showRecord(r);else dialog.close();
}
const kindDefaults={roadmap:'实现待办',memory:'实验结果',emotions:'实验结果',diary:'实验结果',maintenance:'实验结果',context:'实验结果',values:'模型假设',workflow:'问题证据',kernel:'裁决结论',engineering:'测试用例',agent:'实现待办',quality:'模型假设'};
function editRecord(original,preferred,defaults={}){
 if(!db)return;
 const revision=state.revision;
 const moduleSelect=sel(Object.keys(definitions).map(k=>[k,names[k]]),original?.module??preferred,false);moduleSelect.disabled=Boolean(original);
 const kind=sel(kinds,original?.kind??kindDefaults[moduleSelect.value],false);
 const tag=sel(tags,original?.tag??(kind.value==='裁决结论'?tags[2]:tags[1]),false);
 const status=sel(statuses,original?.status??'待验证',false);
 const title=el('input',{value:original?.title??'',required:true,maxlength:180});
 const source=el('input',{value:original?.source??'',required:true,maxlength:500,placeholder:'例如：仓库路径 + 行号、提交、实验编号或作者指示'});
 const description=el('textarea',{value:original?.description??'',rows:3,maxlength:16000,placeholder:'记录可核验的描述，未知请留空或标注待确认。'});
 const modulePart=el('div',{class:'form-grid span'}),linkPart=el('div',{class:'combo'}),error=el('p',{role:'alert',class:'notice error',hidden:true});
 const form=el('form',{id:'edit-form',class:'dialog-body'},el('div',{class:'form-grid'},
  fieldLabel('所属模块',moduleSelect),fieldLabel('记录类型',kind),fieldLabel('治理分类',tag),fieldLabel('状态',status),
  fieldLabel('标题（必填）',title,true),fieldLabel('来源 / 证据（必填）',source,true),fieldLabel('内容说明',description,true),
  el('hr',{class:'form-divider'}),modulePart,el('hr',{class:'form-divider'}),
  el('div',{class:'span'},el('h3',{},'关联 / 里程碑依赖'),el('p',{class:'ghostline'},'链接支持证据、前置依赖或原始裁决；不使用无来源建议。'),el('label',{class:'form-field'},'筛选可关联记录',el('input',{type:'search',id:'link-search',placeholder:'记录标题、来源或编号'})),linkPart)),error);
 const linkIds=new Set(original?.links??[]);
 const eligible=state.records.filter(r=>r.id!==original?.id);
 const linkInput=form.querySelector('#link-search');
 const populateLinks=()=>{
  const rows=searchRecords(eligible,linkInput.value).sort((a,b)=>Number(linkIds.has(b.id))-Number(linkIds.has(a.id)));
  linkPart.replaceChildren(...(rows.length?rows.map(r=>{
   const tick=el('input',{type:'checkbox'});tick.checked=linkIds.has(r.id);
   tick.addEventListener('change',()=>tick.checked?linkIds.add(r.id):linkIds.delete(r.id));
   return el('label',{},tick,r.title);
  }):[el('small',{},'没有匹配记录。')]));
 };
 linkInput.addEventListener('input',populateLinks);populateLinks();
 let inputs={},replacement,candidateEditor,first=true;
 const readFields=()=>Object.fromEntries(Object.entries(inputs).map(([k,x])=>[k,x.value.trim()]).filter(([,x])=>x));
 function refreshModule(){
  const id=moduleSelect.value;const prev=first?(original?.fields??defaults):{};first=false;
  inputs={};replacement=undefined;candidateEditor=undefined;
  const body=definitions[id].fields.map(def=>{
   const input=fieldInput(def,prev[def.key]??'');inputs[def.key]=input;
   return fieldLabel(def.label,input,def.type==='area');
  });
  if(id==='emotions'){
   const box=el('div',{class:'span'});body.push(box);
   const update=()=>{
    const fields=readFields();
    const peers=fields.subject&&fields.category?emotionPeers(state,{id:original?.id,fields}):[];
    const activeStatus=!['已撤销','已淘汰'].includes(status.value);
    if(peers.length>=5&&activeStatus){
     const previous=replacement?.value;replacement=sel(peers.map(x=>[x.id,x.title]),previous,'请选择被淘汰记录');
     box.replaceChildren(el('p',{class:'notice inline'},'此桶已保留五条。想保存新条目，必须明确选择被淘汰项并填写替换依据。'),fieldLabel('替换对象',replacement,true));
    }else{replacement=undefined;box.replaceChildren();}
   };
   ['subject','character','branch','category'].forEach(k=>inputs[k].addEventListener('input',update));
   status.addEventListener('change',()=>{if(moduleSelect.value==='emotions')update();});
   update();
  }
  if(id==='context'){candidateEditor=editCandidates(original?.candidates??[]);body.push(candidateEditor.node);}
  modulePart.replaceChildren(...body);
 }
 moduleSelect.addEventListener('change',()=>{kind.value=kindDefaults[moduleSelect.value];kind.dispatchEvent(new Event('change'));refreshModule();});
 kind.addEventListener('change',()=>{
  if(kind.value==='模型假设')tag.value=tags[1];
  else if(kind.value==='裁决结论')tag.value=tags[2];
 });
 refreshModule();
 const save=el('button',{type:'submit',form:'edit-form',class:'primary'},'保存记录');
 form.addEventListener('submit',async e=>{
  e.preventDefault();
  error.hidden=true;save.disabled=true;
  const fields=readFields();
  if(original?.fields.replacementId)fields.replacementId=original.fields.replacementId;
  const out={id:original?.id??newId(),module:moduleSelect.value,title:title.value.trim(),kind:kind.value,tag:tag.value,status:status.value,source:source.value.trim(),description:description.value.trim(),links:[...linkIds],fields};
  if(out.module==='context')out.candidates=candidateEditor.read();
  try{
   state=await commit(db,revision,current=>put(current,out,replacement?.value));go(out.module,out.id);
   note('已保存；审计与研发建议已更新。');
  }catch(err){error.textContent=err.message;error.hidden=false;error.scrollIntoView({block:'nearest'});}
  finally{save.disabled=false;}
 });
 frame(original?'编辑记录':'新增记录',form,el('footer',{class:'dialog-actions'},btn('取消',cancelEdit),save),'edit');
}
function editCandidates(existing){
 const data=new Map(existing.map(c=>[c.id,{...c}]));
 const memories=rowsOf('memory').filter(r=>r.fields.subject&&r.fields.nature);
 const input=el('input',{type:'search',placeholder:'按任务关键词搜索角色或用户记忆'});
 const choices=el('select',{'aria-label':'待添加的候选记忆'});
 const rows=el('div',{class:'candidate-list'}),summary=el('p',{class:'stamp','aria-live':'polite'});
 function count(){const n=budgetSummary([...data.values()]);summary.textContent='纳入 '+n.included+' 条 · 去重后已知 '+n.tokens+' Token · '+n.missing+' 组缺 Token · '+n.conflicts+' 组成本不一致';}
 const options=()=>{
  const matches=searchRecords(memories,input.value).filter(r=>!data.has(r.id));
  choices.replaceChildren(el('option',{value:''},matches.length?'选择候选记忆':'没有符合条件的台账样本'),...matches.map(r=>el('option',{value:r.id},r.title)));
  add.disabled=!matches.length;
 };
 const add=btn('加入候选',()=>{if(choices.value&&!data.has(choices.value)){data.set(choices.value,{id:choices.value,reason:'',choice:'待评估',tokens:'',evidenceKey:''});populate();}});
 function populate(){
  rows.replaceChildren(...[...data.values()].map(c=>{
   const r=getRecord(state,c.id),choice=sel(['待评估','纳入','排除'],c.choice,false);
   const reason=el('input',{value:c.reason,maxlength:2000,placeholder:'已判定候选必填'}),tokens=el('input',{type:'number',value:c.tokens,min:'0',max:'1000000000',step:'1'});
   const key=el('input',{value:c.evidenceKey,maxlength:120,placeholder:'同一原文可共用去重键'});
   for(const [k,x] of [['choice',choice],['reason',reason],['tokens',tokens],['evidenceKey',key]])x.addEventListener('input',()=>{c[k]=x.value.trim();count();});
   return el('div',{class:'candidate-row'},el('strong',{},r?.title??c.id),btn('移除',()=>{data.delete(c.id);populate();},'remove'),
    el('label',{},'结论',choice),el('label',{},'Token 成本',tokens),el('label',{},'原文去重键',key),el('label',{class:'wide'},'纳入 / 排除理由',reason));
  }));
  options();count();
 }
 input.addEventListener('input',options);populate();
 return {node:el('section',{class:'span'},el('h3',{},'任务候选记忆'),el('p',{class:'ghostline'},'先在双主体记忆台账录入带主体、事实/推断属性的样本。可为共享原文输入相同去重键；重复成本不一致时取较大值并标记。'),
  el('div',{class:'filters'},el('label',{class:'grow'},'候选搜索',input),el('label',{class:'grow'},'候选记忆',choices),add),rows,summary),read:()=>[...data.values()]};
}
function showRollback(r){
 const revision=state.revision;
 const input=el('textarea',{rows:3,maxlength:16000}),error=el('p',{class:'notice error',role:'alert',hidden:true});
 const action=btn('确认撤销',async()=>{
  action.disabled=true;
  try{state=await commit(db,revision,x=>rollback(x,r.id,input.value));go(r.module,r.id);note('已撤销；实验恢复为变更前文本。');}
  catch(e){error.textContent=e.message;error.hidden=false;}
  finally{action.disabled=false;}
 },'danger');
 frame('撤销维护裁决',el('div',{class:'dialog-body'},el('p',{},'撤销只恢复本台账实验的生效文本，原始前后版本与已采纳记录仍留在审计中。'),fieldLabel('撤销依据',input,true),error),
  el('footer',{class:'dialog-actions'},btn('取消',()=>showRecord(r)),action),'rollback');
}
function showBackup(){
 let parsed=null;const revision=state.revision;
 const error=el('p',{class:'notice error',role:'alert',hidden:true});
 const file=el('input',{type:'file',accept:'.json,application/json'});
 const ready=el('p',{class:'stamp','aria-live':'polite'},'请选择工作台导出的 JSON 备份。');
 const confirm=el('input',{type:'checkbox'});
 const exportBtn=btn('导出完整 JSON',()=>{
  const blob=new Blob([JSON.stringify(state,null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob);const a=el('a',{href:url,download:'养只猫研发台账-'+t0+'.json'});a.click();setTimeout(()=>URL.revokeObjectURL(url),1500);
  note('已生成 JSON 备份。');
 },'primary');
 const importBtn=btn('导入并替换',async()=>{
  if(!parsed||!confirm.checked)return;importBtn.disabled=true;
  try{state=await commit(db,revision,x=>restore(x,parsed));dialog.close();render();note('已导入备份；保留了本地和备份审计。');}
  catch(e){error.textContent=e.message;error.hidden=false;importBtn.disabled=false;}
 },'danger',{disabled:true});
 file.addEventListener('change',async()=>{
  const selected=file.files[0];parsed=null;error.hidden=true;confirm.checked=false;importBtn.disabled=true;
  if(!selected)return;
  try{
   if(selected.size>25*1024*1024)throw Error('备份文件超过 25 MB。');
   const value=JSON.parse(await selected.text());if(file.files[0]!==selected)return;
   if(value?.schema!==1||!Array.isArray(value.records)||!Array.isArray(value.audit))throw Error('不是本工作台的第 1 版备份。');
   parsed=value;ready.textContent=value.records.length+' 条记录、'+value.audit.length+' 条审计。';
  }catch(e){error.textContent=e.message;error.hidden=false;ready.textContent='未选择有效备份。';}
 });
 confirm.addEventListener('change',()=>importBtn.disabled=!parsed||!confirm.checked);
 frame('备份与恢复',el('div',{class:'dialog-body'},el('h3',{},'导出'),el('p',{},'完整保存记录和前后变更。文件不加密；包含敏感信息时请妥善保管。'),exportBtn,
  db&&el('section',{class:'section'},el('h3',{},'导入'),el('p',{},'导入会替换当前记录；原浏览器和备份的审计都会保留。建议先导出一份当前备份。'),
   fieldLabel('备份文件',file,true),ready,el('label',{},confirm,' 我确认用此备份替换当前记录'),error)),
  el('footer',{class:'dialog-actions'},btn('关闭',cancelEdit),db&&importBtn),'backup');
}

try{db=await openStore();state=await load(db);db.onversionchange=()=>{db.close();db=null;storageError='本地台账版本已变化，请刷新。';render();};}
catch(e){db=null;storageError='本地存储不可用，无法保存。请检查隐私设置并使用常规浏览器窗口。';const {initial}=await import('./model.js');state=initial();}
route();
