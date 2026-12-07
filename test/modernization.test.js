import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { ModelInbox, editModels } from '../src/ops/model-inbox.js';
import { ModelGuard } from '../src/ops/jobs/model-guard.js';
import { UsageLog } from '../src/monitor/store.js';
import { collectCodex, validateCodexBatch, syncCodex } from '../src/monitor/codex-local.js';
import { createRequestHandler } from '../src/gateway/router.js';
import { validateConfig } from '../src/config.js';

const config = () => ({ jobs:{activate:{enabled:false},probe:{enabled:false}},gateway:{keys:[{key:'env:TEST_BUSINESS_KEY',app:'business'}]},providers:[{id:'p',driver:'openai',baseUrl:'https://example.com/v1/chat/completions',apiKeyRef:'env:TEST_UPSTREAM_KEY',models:['m']}] });
const candidate = () => ({kind:'upgrade',providerId:'p',family:'gpt',old:'m',model:'n',info:{cost:{input:1,output:2}}});
function temp(t) { const dir=mkdtempSync(join(tmpdir(),'mgw-modern-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); return dir; }
function inbox(t, extra={}) { const dir=temp(t), configPath=join(dir,'config.json'); writeFileSync(configPath,JSON.stringify(config())); return new ModelInbox({file:join(dir,'inbox.json'),configPath,...extra}); }

test('Inbox deduplicates, persists dismissals, and allows a later version',async t=>{
 const box=inbox(t,{now:()=>now});await box.reconcile([candidate()]);await box.reconcile([candidate()]);assert.equal(box.snapshot().pending,1);
 const id=box.items[0].id;await box.apply(box.preview(id,'dismiss').token);assert.equal(box.items[0].handledAt,new Date(now).toISOString());
 const restarted=new ModelInbox({file:box.file,configPath:box.configPath});await restarted.reconcile([candidate()]);assert.equal(restarted.snapshot().pending,0);assert.equal(restarted.items[0].handledAt,new Date(now).toISOString());
 await restarted.reconcile([{...candidate(),model:'n2'}]);assert.equal(restarted.snapshot().pending,1);assert.deepEqual(JSON.parse(readFileSync(box.configPath)).providers[0].models,['m']);
});
test('Inbox applies only selected provider and rejects stale previews',async t=>{
 const box=inbox(t,{onChange:()=>true});const cfg=config();cfg.providers.push({...cfg.providers[0],id:'other'});writeFileSync(box.configPath,JSON.stringify(cfg));
 await box.reconcile([candidate()]);const id=box.items[0].id;const stale=box.preview(id,'replace');writeFileSync(box.configPath,JSON.stringify({...cfg,note:'external edit'}));await assert.rejects(box.apply(stale.token),/配置已改变/);
 const preview=box.preview(id,'replace');await box.apply(preview.token);const out=JSON.parse(readFileSync(box.configPath));assert.deepEqual(out.providers.map(p=>p.models),[['n'],['m']]);assert.equal(box.items[0].status,'replaced');await assert.rejects(box.apply(preview.token),/预览已失效/);
});
test('Inbox replace 同步改写跨渠道 fallbackModelMap 引用（2026-11-18 升级被拦事故）',async t=>{
 const box=inbox(t,{onChange:()=>true});const cfg=config();cfg.providers[0].models=['m','keep'];
 cfg.providers.push({id:'glm',driver:'openai',baseUrl:'https://example.com/v1/chat/completions',apiKeyRef:'env:TEST_UPSTREAM_KEY',models:['g'],fallbackModelMap:{m:'g',keep:'g'}});
 writeFileSync(box.configPath,JSON.stringify(cfg));
 await box.reconcile([candidate()]);const pv=box.preview(box.items[0].id,'replace');
 assert.deepEqual(pv.mapUpdates,[{section:'fallbackModelMap',providerId:'glm',key:'n',target:'g'},{section:'fallbackModelMap',providerId:'glm',key:'m',target:null}]);
 await box.apply(pv.token);const out=JSON.parse(readFileSync(box.configPath));
 assert.deepEqual(out.providers[0].models,['n','keep']);assert.deepEqual(out.providers[1].fallbackModelMap,{n:'g',keep:'g'});
});
test('Inbox replace 同步改名 modelMeta/pricing 并重定向跨条目 visionRouting（2026-11-19 悬空 key 事故）',async t=>{
 const box=inbox(t,{onChange:()=>true,metadataFor:m=>m==='n'?{cost:{input:1,output:2},modalities:['text','image']}:null});const cfg=config();
 cfg.providers[0].models=[{id:'v',modalities:['text'],visionRouting:{strategy:'reroute',target:'m'}},{id:'m',modalities:['text','image']}];
 cfg.modelMeta={m:{contextWindow:100000,x_pi:{thinkingLevelMap:{high:'high'}}},v:{contextWindow:1}};
 cfg.pricing={m:{input:0,output:0,cacheRead:0,cacheWrite:0},v:{input:0,output:0,cacheRead:0,cacheWrite:0}};
 writeFileSync(box.configPath,JSON.stringify(cfg));
 await box.reconcile([candidate()]);const pv=box.preview(box.items[0].id,'replace');
 assert.ok(pv.mapUpdates.some(u=>u.section==='modelMeta'&&u.key==='n'&&u.key!=='m'));assert.ok(pv.mapUpdates.some(u=>u.section==='modelMeta'&&u.key==='m'&&u.target===null));
 await box.apply(pv.token);const out=JSON.parse(readFileSync(box.configPath));
 assert.deepEqual(out.modelMeta,{n:{contextWindow:100000,x_pi:{thinkingLevelMap:{high:'high'}}},v:{contextWindow:1}});
 assert.deepEqual(out.pricing,{n:{input:0,output:0,cacheRead:0,cacheWrite:0},v:{input:0,output:0,cacheRead:0,cacheWrite:0}});
 assert.deepEqual(out.providers[0].models,[{id:'v',modalities:['text'],visionRouting:{strategy:'reroute',target:'n'}},{id:'n',modalities:['text','image']}]);
});
test('Inbox remove 删除 modelMeta/pricing 覆盖并摘除跨条目 visionRouting 引用',async t=>{
 const box=inbox(t,{onChange:()=>true});const cfg=config();
 cfg.providers[0].models=[{id:'v',modalities:['text'],visionRouting:{strategy:'reroute',target:'m'}},{id:'m',modalities:['text','image']}];
 cfg.modelMeta={m:{contextWindow:100000}};cfg.pricing={m:{input:0,output:0,cacheRead:0,cacheWrite:0}};
 writeFileSync(box.configPath,JSON.stringify(cfg));
 await box.reconcile([{kind:'retire',providerId:'p',family:'gpt',old:'m',model:'m',reason:'疑似退役'}]);
 const pv=box.preview(box.items[0].id,'remove');
 assert.ok(pv.mapUpdates.some(u=>u.section==='modelMeta'&&u.key==='m'&&u.target===null));assert.ok(pv.mapUpdates.some(u=>u.section==='pricing'&&u.key==='m'&&u.target===null));
 await box.apply(pv.token);const out=JSON.parse(readFileSync(box.configPath));
 assert.deepEqual(out.modelMeta,{});assert.deepEqual(out.pricing,{});
 assert.deepEqual(out.providers[0].models,[{id:'v',modalities:['text']}]);
});
test('Inbox remove 清理跨渠道映射引用并写入落地事件',async t=>{
 const recorded=[];const box=inbox(t,{onChange:()=>true,events:{record:(type,data)=>recorded.push([type,data])}});const cfg=config();cfg.providers[0].models=['m','keep'];
 cfg.providers.push({id:'glm',driver:'openai',baseUrl:'https://example.com/v1/chat/completions',apiKeyRef:'env:TEST_UPSTREAM_KEY',models:['g'],fallbackModelMap:{m:'g',keep:'g'}});
 writeFileSync(box.configPath,JSON.stringify(cfg));
 await box.reconcile([{kind:'retire',providerId:'p',family:'gpt',old:'m',model:'m',reason:'疑似退役'}]);
 const pv=box.preview(box.items[0].id,'remove');assert.deepEqual(pv.mapUpdates,[{section:'fallbackModelMap',providerId:'glm',key:'m',target:null}]);
 await box.apply(pv.token);const out=JSON.parse(readFileSync(box.configPath));
 assert.deepEqual(out.providers[0].models,['keep']);assert.deepEqual(out.providers[1].fallbackModelMap,{keep:'g'});
 assert.deepEqual(recorded.find(([e])=>e==='model_inbox_applied')?.[1].mapUpdates,[{section:'fallbackModelMap',providerId:'glm',key:'m',target:null}]);
});
test('Inbox replace 在新模型声明 image 模态时摘除沿用的 visionRouting',async t=>{
 const box=inbox(t,{onChange:()=>true,metadataFor:m=>m==='n'?{cost:{input:1,output:2},modalities:['text','image']}:null});const cfg=config();
 cfg.providers[0].models=[{id:'m',modalities:['text'],visionRouting:{strategy:'reroute',target:'v'}},{id:'v',modalities:['text','image']}];
 writeFileSync(box.configPath,JSON.stringify(cfg));
 await box.reconcile([candidate()]);await box.apply(box.preview(box.items[0].id,'replace').token);
 const out=JSON.parse(readFileSync(box.configPath));assert.deepEqual(out.providers[0].models,[{id:'n',modalities:['text']},{id:'v',modalities:['text','image']}]);
});
test('Inbox 配置校验失败以可读错误呈现',async t=>{
 const box=inbox(t,{onChange:()=>true});const cfg=config();
 cfg.providers[0].models=[{id:'m',modalities:['text','image'],visionRouting:{strategy:'reroute',target:'v'}},'v'];
 writeFileSync(box.configPath,JSON.stringify(cfg));await box.reconcile([candidate()]);
 assert.throws(()=>box.preview(box.items[0].id,'add'),/配置校验未通过/);
});
test('Inbox YAML 配置的映射引用维持 fail closed',async t=>{
 const dir=temp(t);const configPath=join(dir,'config.yaml');
 writeFileSync(configPath,['jobs:','  activate:','    enabled: false','  probe:','    enabled: false','gateway:','  keys:','    - key: env:TEST_BUSINESS_KEY','      app: business','providers:','  - id: p','    driver: openai','    baseUrl: https://example.com/v1/chat/completions','    apiKeyRef: env:TEST_UPSTREAM_KEY','    models:','      - m','  - id: glm','    driver: openai','    baseUrl: https://example.com/v1/chat/completions','    apiKeyRef: env:TEST_UPSTREAM_KEY','    models:','      - g','    fallbackModelMap:','      m: g',''].join('\n'));
 const box=new ModelInbox({file:join(dir,'inbox.json'),configPath});await box.reconcile([candidate()]);
 assert.throws(()=>box.preview(box.items[0].id,'replace'),/备用映射.*手动处理/);
});
test('Inbox YAML 配置的 modelMeta 引用维持 fail closed',async t=>{
 const dir=temp(t);const configPath=join(dir,'config.yaml');
 writeFileSync(configPath,['jobs:','  activate:','    enabled: false','  probe:','    enabled: false','gateway:','  keys:','    - key: env:TEST_BUSINESS_KEY','      app: business','modelMeta:','  m:','    contextWindow: 100000','providers:','  - id: p','    driver: openai','    baseUrl: https://example.com/v1/chat/completions','    apiKeyRef: env:TEST_UPSTREAM_KEY','    models:','      - m',''].join('\n'));
 const box=new ModelInbox({file:join(dir,'inbox.json'),configPath});await box.reconcile([candidate()]);
 assert.throws(()=>box.preview(box.items[0].id,'replace'),/模型元数据.*手动处理/);
});
test('Inbox reload failure rolls back config and records retryable failure',async t=>{
 const box=inbox(t,{onChange:()=>false,now:()=>now});await box.reconcile([candidate()]);const before=readFileSync(box.configPath,'utf8');
 await assert.rejects(box.apply(box.preview(box.items[0].id,'replace').token),/配置变更未完成/);assert.equal(readFileSync(box.configPath,'utf8'),before);assert.equal(box.items[0].status,'failed');assert.equal(box.items[0].failedAt,new Date(now).toISOString());
});
test('price changes after preview require reconfirmation using fresh metadata',async t=>{
 let input=1;const box=inbox(t,{metadataFor:()=>({cost:{input,output:2}})});await box.reconcile([candidate()]);const id=box.items[0].id,first=box.preview(id,'replace');input=2;await assert.rejects(box.apply(first.token),/价格或模型能力已更新/);assert.equal(box.preview(id,'replace').prices.model.input,2);
});
test('Inbox persistence failure cannot apply config or strand a processing item',async t=>{
 const box=inbox(t);await box.reconcile([candidate()]);const before=readFileSync(box.configPath,'utf8');const token=box.preview(box.items[0].id,'replace').token;box.save=()=>{throw new Error('disk full');};
 await assert.rejects(box.apply(token),/配置未修改/);assert.equal(readFileSync(box.configPath,'utf8'),before);assert.equal(box.items[0].status,'failed');
});
test('corrupt Inbox state disables management without overwriting the state file',async t=>{
 const dir=temp(t),file=join(dir,'inbox.json');writeFileSync(file,'corrupted');const box=new ModelInbox({file});assert.equal(box.loadError,true);assert.throws(()=>box.snapshot(),/状态无法读取/);await assert.rejects(box.reconcile([candidate()]),/状态无法读取/);assert.equal(readFileSync(file,'utf8'),'corrupted');
});
test('interrupted applied operation recovers from config hash and persists the result',async t=>{
 const box=inbox(t,{onChange:()=>true});await box.reconcile([candidate()]);await box.apply(box.preview(box.items[0].id,'replace').token);
 box.items[0].status='processing';box.save();const recovered=new ModelInbox({file:box.file,configPath:box.configPath});assert.equal(recovered.items[0].status,'replaced');assert.equal(JSON.parse(readFileSync(box.file)).items[0].status,'replaced');
});
test('Inbox add retains old model and retirement removal validates nonempty list',async t=>{
 const box=inbox(t);await box.reconcile([candidate()]);await box.apply(box.preview(box.items[0].id,'add').token);assert.deepEqual(JSON.parse(readFileSync(box.configPath)).providers[0].models,['m','n']);
 await box.reconcile([{...candidate(),kind:'retire',old:'m',model:'m'}]);await box.apply(box.preview(box.items.find(i=>i.kind==='retire').id,'remove').token);assert.deepEqual(JSON.parse(readFileSync(box.configPath)).providers[0].models,['n']);
 await box.reconcile([{...candidate(),kind:'retire',old:'n',model:'n'}]);assert.throws(()=>box.preview(box.items.find(i=>i.model==='n'&&i.kind==='retire').id,'remove'),/non-empty/);
});
test('YAML editing preserves comments and scopes structured models to one provider',()=>{
 const raw='jobs:\n  activate:\n    enabled: false\ngateway:\n  keys:\n    - env:TEST_GATEWAY_KEY\nproviders:\n  - id: p\n    driver: openai\n    baseUrl: https://example.com/v1/chat/completions\n    apiKeyRef: env:TEST_UPSTREAM_KEY\n    models:\n      - id: m # retain this comment\n        modalities:\n          - text\n  - id: other\n    driver: openai\n    baseUrl: https://example.com/v1/chat/completions\n    apiKeyRef: env:TEST_UPSTREAM_KEY\n    models:\n      - m\n';
 const next=editModels(raw,candidate(),'replace');assert.match(next,/- id: n # retain this comment/);assert.match(next,/modalities:\n          - text/);assert.match(next,/models:\n      - m/);
 const add=editModels(next,{...candidate(),old:'n',model:'x'},'add');assert.match(add,/- x/);
});
test('Inbox emails notify new items once and retain pending items on mail failure',async t=>{
 let calls=0;const box=inbox(t,{notifyCfg:{smtpUrl:'smtp://example.com'},publicUrl:'https://gateway.example.com',mail:async()=>{calls++;return {ok:true};}});
 await box.reconcile([candidate()]);await box.reconcile([candidate()]);assert.equal(calls,1);
 const fail=inbox(t,{notifyCfg:{smtpUrl:'smtp://example.com'},publicUrl:'https://gateway.example.com',mail:async()=>({ok:false})});await fail.reconcile([candidate()]);assert.equal(fail.snapshot().pending,1);assert.ok(fail.items[0].notifyAfter);
});
test('discovery persistence failure retains previous durable Inbox without mailing phantom items',async t=>{
 const box=inbox(t);await box.reconcile([candidate()]);const before=readFileSync(box.file,'utf8');box.save=()=>{throw new Error('disk full');};await assert.rejects(box.reconcile([{...candidate(),model:'next'}]),/disk full/);assert.equal(box.items.length,1);assert.equal(box.items[0].model,'n');assert.equal(readFileSync(box.file,'utf8'),before);
});
test('production guard with Inbox never auto-applies even with dryRun false',async t=>{
 const box=inbox(t);const p={id:'p',driver:'codex',models:['gpt-6-sol']};writeFileSync(box.configPath,JSON.stringify({...config(),providers:[p]}));
 const guard=new ModelGuard({providers:[p],jobs:{dryRun:false},configPath:box.configPath,statePath:join(dirnameFile(box.file),'guard.json'),inbox:box});
 guard.discover=async()=>({gpt:{'gpt-7-sol':{tier:'sol',version:7,cost:{input:1,output:1}}},glm:{},deepseek:{}});
 const before=readFileSync(box.configPath,'utf8');await guard.runOnce();assert.equal(readFileSync(box.configPath,'utf8'),before);assert.equal(box.snapshot().pending,1);assert.equal(guard.snapshot().dryRun,true);
});
test('Inbox upgrade discovery evaluates each provider independently',async t=>{
 const box=inbox(t),providers=[{id:'lower',driver:'codex',models:['gpt-6-sol']},{id:'latest',driver:'codex',models:['gpt-7-sol']}];const guard=new ModelGuard({providers,configPath:box.configPath,statePath:join(dirnameFile(box.file),'guard-per-provider.json'),inbox:box});guard.discover=async()=>({gpt:{'gpt-7-sol':{tier:'sol',version:7,cost:{input:1,output:1}}},glm:{},deepseek:{}});await guard.runOnce();assert.deepEqual(box.items.map(i=>i.providerId),['lower']);
});
test('claude display-list suggestions land in the claude provider entry (JSON)',async t=>{
 const claudeCfg=(models)=>{const cfg=config();cfg.providers.push({id:'claude',driver:'claude',enabled:false,models});return cfg;};
 const readClaude=(path)=>JSON.parse(readFileSync(path)).providers.find(p=>p.id==='claude');
 const box=inbox(t,{onChange:()=>true});writeFileSync(box.configPath,JSON.stringify(claudeCfg(['claude-opus-5-5'])));
 const cand={kind:'upgrade',providerId:'claude',family:'claude',old:null,model:'claude-fable-5-2',info:{cost:{input:8,output:40}}};
 await box.reconcile([cand]);const id=box.items[0].id;
 const pv=box.preview(id,'add');assert.deepEqual(pv.before,['claude-opus-5-5']);assert.deepEqual(pv.after,['claude-opus-5-5','claude-fable-5-2']);
 await box.apply(pv.token);assert.deepEqual(readClaude(box.configPath).models,['claude-opus-5-5','claude-fable-5-2']);
 assert.deepEqual(JSON.parse(readFileSync(box.configPath)).providers[0].models,['m'],'providers untouched');
 const box2=inbox(t,{onChange:()=>true});writeFileSync(box2.configPath,JSON.stringify(claudeCfg(['claude-opus-5-5'])));
 await box2.reconcile([{...cand,old:'claude-opus-5-5'}]);await box2.apply(box2.preview(box2.items[0].id,'replace').token);
 assert.deepEqual(readClaude(box2.configPath).models,['claude-fable-5-2']);
});
test('claude YAML display list edit is scoped and comment-safe',()=>{
 const raw='jobs:\n  activate:\n    enabled: false\ngateway:\n  keys:\n    - env:TEST_GATEWAY_KEY\nproviders:\n  - id: claude\n    driver: claude\n    enabled: false\n    models:\n      - claude-opus-5-5 # display slot\n  - id: p\n    driver: openai\n    baseUrl: https://example.com/v1/chat/completions\n    apiKeyRef: env:TEST_UPSTREAM_KEY\n    models:\n      - m\n';
 const add=editModels(raw,{kind:'upgrade',providerId:'claude',family:'claude',model:'claude-fable-5-2',info:{}},'add');
 assert.match(add,/claude-opus-5-5 # display slot/);assert.match(add,/- claude-fable-5-2/);assert.doesNotMatch(add,/- claude-fable-5-2-2026/);
 const rep=editModels(add,{kind:'upgrade',providerId:'claude',family:'claude',old:'claude-opus-5-5',model:'claude-sonnet-6',info:{}},'replace');
 assert.match(rep,/- claude-sonnet-6 # display slot/);assert.ok(!rep.includes('claude-opus-5-5'));
 const rawNoList='jobs:\n  activate:\n    enabled: false\ngateway:\n  keys:\n    - env:TEST_GATEWAY_KEY\nproviders:\n  - id: claude\n    driver: claude\n    enabled: false\n  - id: p\n    driver: openai\n    baseUrl: https://example.com/v1/chat/completions\n    apiKeyRef: env:TEST_UPSTREAM_KEY\n    models:\n      - m\n';
 const created=editModels(rawNoList,{kind:'upgrade',providerId:'claude',family:'claude',model:'claude-fable-5-2',info:{}},'add');
 assert.match(created,/id: claude\n    driver: claude\n    enabled: false\n    models:\n      - claude-fable-5-2/);
});
test('guard claude suggestion flows into Inbox with providerId claude and ref',async t=>{
 const box=inbox(t);writeFileSync(box.configPath,JSON.stringify({...config(),providers:[{id:'p',driver:'codex',models:['gpt-6-sol']},{id:'claude',driver:'claude',enabled:false,models:['claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5']}]}));
 const claude={id:'claude',driver:'claude',monitor:true,models:['claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5']};
 const guard=new ModelGuard({providers:[{id:'p',driver:'codex',models:['gpt-6-sol']},claude],jobs:{dryRun:false},configPath:box.configPath,statePath:join(dirnameFile(box.file),'guard-claude.json'),inbox:box});
 guard.discover=async()=>({gpt:{},glm:{},deepseek:{},claude:{'claude-opus-5-5':{family:'claude',version:5.5,tier:'opus',cost:{input:4,output:20}},'claude-fable-5':{family:'claude',version:5,tier:'fable',cost:{input:10,output:50}},'claude-fable-5-2':{family:'claude',version:5.2,tier:'fable',cost:{input:8,output:40}},'claude-fable-5-2-20261109':{family:'claude',version:5.2,tier:'fable',cost:{input:8,output:40}}}});
 await guard.runOnce();
 const items=box.items.filter(i=>i.providerId==='claude');assert.equal(items.length,1);
 assert.equal(items[0].model,'claude-fable-5-2'); // latest 过滤：同档取最高版，同版取短正式名（日期别名去重）
 assert.equal(items[0].ref,'claude-opus-5-5');assert.ok(items[0].refinfo,'refinfo from universe for compare card');
 assert.equal(box.snapshot().pending,1);
});
function dirnameFile(file){return file.slice(0,file.lastIndexOf('/'));}

const now=Date.parse('2026-10-28T08:00:00Z');
const event=(n,time='2026-10-28T07:00:00Z',last=n)=>({timestamp:time,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:n,output_tokens:n,cached_input_tokens:0},last_token_usage:{input_tokens:last,output_tokens:last,cached_input_tokens:0}}}});
function session(file,origin='Codex Desktop',rows=[event(10),event(10),event(15,'2026-10-28T07:01:00Z',5)]) { writeFileSync(file,[{type:'session_meta',payload:{originator:origin,model_provider:'openai'}},{type:'turn_context',payload:{model:'gpt-6-sol'}},...rows].map(JSON.stringify).join('\n')+'\n'); }
test('Codex counters use deltas, copied forks deduplicate after receiver restart',t=>{
 const dir=temp(t);session(join(dir,'a.jsonl'));session(join(dir,'b.jsonl'));const batch=collectCodex({sessionDir:dir,now});assert.equal(batch.events.length,4);
 const file=join(dir,'usage.jsonl');let log=new UsageLog({file,now:()=>now});log.importSubscription(validateCodexBatch({events:batch.events},now));assert.equal(log.size,2);
 log=new UsageLog({file,now:()=>now});assert.equal(log.importSubscription(validateCodexBatch({events:batch.events},now)),0);assert.equal(log.size,2);
 const out=log.query({from:new Date(now-86400000),to:new Date(now)});assert.equal(out.totals.tokens,30);assert.equal(out.totals.requests,0);assert.equal(out.totals.failed,0);assert.equal(out.totals.ok,0);
 assert.equal(collectCodex({sessionDir:dir,state:batch.state,now}).events.length,0);
});
test('independent sessions with identical counters stay distinct; fork prefixes retain ancestry',t=>{
 const dir=temp(t);const write=(name,id,parent,start,rows)=>writeFileSync(join(dir,name),[{type:'session_meta',payload:{id,forked_from_id:parent,timestamp:start,originator:'Codex Desktop',model_provider:'openai'}},{type:'turn_context',payload:{model:'gpt-6-sol'}},...rows].map(JSON.stringify).join('\n')+'\n');
 write('a.jsonl','root-a',null,'2026-10-28T06:00:00Z',[event(10)]);write('b.jsonl','root-b',null,'2026-10-28T06:00:00Z',[event(10)]);
 write('c.jsonl','fork','root-a','2026-10-28T07:01:00Z',[event(10),event(15,'2026-10-28T07:02:00Z',5)]);
 const batch=collectCodex({sessionDir:dir,now});const log=new UsageLog({now:()=>now});log.importSubscription(validateCodexBatch({events:batch.events},now));assert.equal(log.size,3);assert.equal(log.buf.reduce((sum,r)=>sum+r.usage.input,0),25);
});
test('Codex first inherited counter uses last usage, resets never produce negative deltas',t=>{
 const dir=temp(t);session(join(dir,'a.jsonl'),'codex_exec',[event(100,undefined,2),event(103,'2026-10-28T07:01:00Z',3),event(1,'2026-10-28T07:02:00Z',1)]);const {events}=collectCodex({sessionDir:dir,now});assert.equal(events.reduce((s,e)=>s+e.usage.input,0),6);assert.ok(events.every(e=>e.client==='cli'));
});
test('Codex partial tail is retried and bounded batches never advance past unacknowledged events',t=>{
 const dir=temp(t),file=join(dir,'a.jsonl');session(file);const text=readFileSync(file,'utf8');writeFileSync(file,text.trimEnd());const a=collectCodex({sessionDir:dir,now,limit:1});assert.equal(a.events.length,1);
 const b=collectCodex({sessionDir:dir,state:a.state,now});assert.equal(b.events.length,0);writeFileSync(file,text);assert.equal(collectCodex({sessionDir:dir,state:b.state,now}).events.length,1);
});
test('Codex built-in image_gen calls become observed records; per-line occurrences capped by remaining limit',t=>{
 const dir=temp(t),file=join(dir,'a.jsonl');
 writeFileSync(file,[{type:'session_meta',payload:{id:'sess-img',originator:'codex_exec',model_provider:'openai'}},{type:'turn_context',payload:{model:'gpt-6-luna'}},
  {timestamp:'2026-10-28T07:00:00Z',type:'response_item',payload:{type:'custom_tool_call',name:'exec',input:'const r=await tools.image_gen__imagegen({prompt:"a"});const r2=await tools.image_gen__imagegen({prompt:"b"});'}},
  {timestamp:'2026-10-28T07:00:01Z',type:'response_item',payload:{type:'custom_tool_call',name:'image_gen__imagegen',input:'{"prompt":"c"}'}},
  {timestamp:'2026-10-28T07:00:02Z',type:'response_item',payload:{type:'custom_tool_call',name:'exec',input:'await tools.exec_command({cmd:"ls"})'}},
  {timestamp:'2026-10-28T07:00:03Z',type:'event_msg',payload:{type:'custom_tool_call',name:'exec',input:'await tools.image_gen__imagegen({prompt:"dup"})'}}]
  .map(JSON.stringify).join('\n')+'\n');
 const {events}=collectCodex({sessionDir:dir,now});
 assert.equal(events.length,3); // exec×2 + 直调×1；event_msg 包装不重复计
 assert.ok(events.every(e=>e.model==='gpt-image-2'&&e.client==='cli'&&e.usage.input===0&&e.usage.output===0));
 assert.equal(new Set(events.map(e=>e.id)).size,3);
 const rows=validateCodexBatch({events},now);const log=new UsageLog({now:()=>now});assert.equal(log.importSubscription(rows),3);assert.equal(log.importSubscription(validateCodexBatch({events},now)),0);
 const capped=collectCodex({sessionDir:dir,now,limit:2});assert.equal(capped.events.length,2); // 批次不超 limit
});
test('Codex imagegen ids: stable for legacy rows, unique for same-ms lines, fork replays dedupe to ancestor',t=>{
 const dir=temp(t);
 const meta=(id,parent,start)=>({type:'session_meta',payload:{id,forked_from_id:parent,timestamp:start,originator:'codex_exec',model_provider:'openai'}});
 const img=(ts,prompt)=>({timestamp:ts,type:'response_item',payload:{type:'custom_tool_call',name:'image_gen__imagegen',input:JSON.stringify({prompt})}});
 // 父会话 1 次生图：id 与旧公式（PARSER_VERSION 2）完全一致 → 存量幂等
 writeFileSync(join(dir,'a.jsonl'),[meta('p1',null,'2026-11-01T07:00:00Z'),img('2026-11-01T07:00:01Z','a')].map(JSON.stringify).join('\n')+'\n');
 const a=collectCodex({sessionDir:dir,now});assert.equal(a.events.length,1);
 const legacy=createHash('sha256').update(JSON.stringify(['p1','2026-11-01T07:00:01Z','imagegen',0])).digest('hex');
 assert.equal(a.events[0].id,legacy);
 // 同毫秒两行并行调用：id 不碰撞（旧公式两行同 id，接收端丢一张）
 writeFileSync(join(dir,'b.jsonl'),[meta('p2',null,'2026-11-01T08:00:00Z'),img('2026-11-01T08:00:00.500Z','b1'),img('2026-11-01T08:00:00.500Z','b2')].map(JSON.stringify).join('\n')+'\n');
 const b=collectCodex({sessionDir:dir,state:a.state,now});assert.equal(b.events.length,2);
 assert.notEqual(b.events[0].id,b.events[1].id);
 // fork 回放：继承行（原 ts ≤ fork start）归因祖先，id 与父原行相同；fork 后新调用归自己
 writeFileSync(join(dir,'c.jsonl'),[meta('c1','p1','2026-11-01T09:00:00Z'),img('2026-11-01T07:00:01Z','replayed'),img('2026-11-01T09:00:05Z','new')].map(JSON.stringify).join('\n')+'\n');
 const c=collectCodex({sessionDir:dir,state:b.state,now});assert.equal(c.events.length,2);
 assert.equal(c.events[0].id,a.events[0].id);assert.equal(c.events[0].ts,'2026-11-01T07:00:01Z');
 assert.notEqual(c.events[1].id,a.events[0].id);
 // 祖先链不可解析的继承历史：跳过不猜（镜像 token 路径）
 writeFileSync(join(dir,'d.jsonl'),[meta('d1','nope','2026-11-01T09:00:00Z'),img('2026-11-01T07:00:01Z','ghost')].map(JSON.stringify).join('\n')+'\n');
 const dRun=collectCodex({sessionDir:dir,state:c.state,now});assert.equal(dRun.events.length,0);
 // 跨轮同毫秒：limit 截断把两行分到两轮，base 随 cursor 持久 → 仍不撞
 const e=join(dir,'e.jsonl');
 writeFileSync(e,[meta('p3',null,'2026-11-01T10:00:00Z'),img('2026-11-01T10:00:01Z','r1'),img('2026-11-01T10:00:01Z','r2')].map(JSON.stringify).join('\n')+'\n');
 const r1=collectCodex({sessionDir:dir,state:dRun.state,now,limit:1});assert.equal(r1.events.length,1);
 const r2=collectCodex({sessionDir:dir,state:r1.state,now});assert.equal(r2.events.length,1);
 assert.notEqual(r1.events[0].id,r2.events[0].id);
 // 无 id 会话：旧公式嵌入 ''，?? 链保持该语义（不落到 file，PARSER_VERSION 重读不产生新 id）
 const f=join(dir,'f.jsonl');
 writeFileSync(f,[{type:'session_meta',payload:{originator:'codex_exec',model_provider:'openai'}},img('2026-11-01T11:00:01Z','noid')].map(JSON.stringify).join('\n')+'\n');
 const r3=collectCodex({sessionDir:dir,state:r2.state,now});assert.equal(r3.events.length,1);
 assert.equal(r3.events[0].id,createHash('sha256').update(JSON.stringify(['','2026-11-01T11:00:01Z','imagegen',0])).digest('hex'));
});
test('Codex image_gen only counts official subscription sessions',t=>{
 const dir=temp(t),file=join(dir,'a.jsonl');
 writeFileSync(file,[{type:'session_meta',payload:{id:'sess-gw',originator:'codex_exec',model_provider:'model-gateway'}},{type:'turn_context',payload:{model:'gpt-6.1-sol'}},
  {timestamp:'2026-10-28T07:00:00Z',type:'response_item',payload:{type:'custom_tool_call',name:'exec',input:'await tools.image_gen__imagegen({prompt:"x"})'}}]
  .map(JSON.stringify).join('\n')+'\n');
 assert.equal(collectCodex({sessionDir:dir,now}).events.length,0);
});
test('parser version bump re-reads consumed files once (backfill) and stays incremental afterwards',t=>{
 const dir=temp(t),file=join(dir,'a.jsonl');session(file,'codex_exec',[event(10)]);
 const first=collectCodex({sessionDir:dir,now});assert.equal(first.events.length,1);
 const stale=structuredClone(first.state);delete stale.parserVersion; // 旧版本状态：cursor 已在 EOF
 const backfill=collectCodex({sessionDir:dir,state:stale,now});assert.equal(backfill.events.length,1);assert.equal(backfill.events[0].id,first.events[0].id); // 同 id 幂等
 assert.equal(collectCodex({sessionDir:dir,state:backfill.state,now}).events.length,0);
});
test('Codex sync failure preserves cursor; payload excludes session contents',async t=>{
 const dir=temp(t),stateFile=join(dir,'state.json');session(join(dir,'a.jsonl'));await assert.rejects(syncCodex({sessionDir:dir,stateFile,url:'https://example.com',key:'test-only',now,fetchFn:async()=>({ok:false,status:503})}),/503/);
 let body;await syncCodex({sessionDir:dir,stateFile,url:'https://example.com',key:'test-only',now,fetchFn:async(_u,o)=>{body=JSON.parse(o.body);return {ok:true,json:async()=>({accepted:body.events.length})};}});assert.equal(body.events.length,2);assert.deepEqual(Object.keys(body.events[0]).sort(),['client','id','model','ts','usage']);
});
test('historical import keeps newest records under shared capacity and retention',()=>{
 const log=new UsageLog({maxRecords:2,now:()=>now});log.record({ts:new Date(now).toISOString(),model:'m'});
 const row=(id,age)=>({eventId:id,kind:'subscription',ts:new Date(now-age*86400000).toISOString(),model:'n',client:'codex-local-app',ok:null});
 log.importSubscription([row('a',3),row('b',1),row('old',36)]);assert.equal(log.size,2);assert.ok(log.buf.some(r=>r.model==='m'));assert.ok(log.buf.some(r=>r.eventId==='b'));
});
test('new configuration is retained and collector credential requires env reference',()=>{
 const cfg=validateConfig({...config(),codexUsage:{enabled:true,apiKeyRef:'env:TEST_SYNC_KEY'},modelInbox:{publicUrl:'https://gateway.example.com'}});assert.equal(cfg.codexUsage.enabled,true);assert.equal(cfg.modelInbox.publicUrl,'https://gateway.example.com');assert.throws(()=>validateConfig({...config(),codexUsage:{enabled:true,apiKeyRef:'literal-secret'}}),/apiKeyRef/);
});
test('HTTP receiver isolates sync credentials; Inbox write requires origin and CSRF',async t=>{
 const box=inbox(t);await box.reconcile([candidate()]);const log=new UsageLog();/* 路由按真实时钟算 range 窗口，固定 now 会滑出 30 天 */process.env.TEST_SYNC_KEY='sync-test-only';t.after(()=>delete process.env.TEST_SYNC_KEY);
 const cfg=validateConfig({...config(),codexUsage:{enabled:true,apiKeyRef:'env:TEST_SYNC_KEY'}});
 const server=http.createServer(createRequestHandler({config:cfg,catalog:{providers:cfg.providers},inboxStore:box,usageLog:log}));await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
 const headers={'content-type':'application/json',authorization:'Bearer incorrect'};assert.equal((await fetch(base+'/internal/usage/codex',{method:'POST',headers,body:'{"events":[]}'})).status,401);
 headers.authorization='Bearer sync-test-only';assert.equal((await fetch(base+'/internal/usage/codex',{method:'POST',headers,body:'{"events":[]}'})).status,200);
 const body=JSON.stringify({events:[{id:'a'.repeat(64),ts:new Date().toISOString(),model:'gpt-6-sol',client:'app',usage:{input:10,output:5,cacheRead:0,cacheWrite:0}}]});
 assert.equal((await (await fetch(base+'/internal/usage/codex',{method:'POST',headers,body})).json()).imported,1);
 assert.equal((await (await fetch(base+'/internal/usage/codex',{method:'POST',headers,body})).json()).imported,0);
 const stats=await (await fetch(base+'/internal/usage?range=30d')).json();assert.equal(stats.totals.requests,0);assert.equal(stats.totals.failed,0);assert.equal(stats.totals.tokens,15);assert.equal(stats.clients[0].client,'codex');assert.ok(stats.filters.clients.includes('codex')); // 4e45c42 起写入归一：codex-local-* → codex
 const app=await (await fetch(base+'/internal/usage?range=30d&client=codex')).json();assert.equal(app.totals.tokens,15);assert.equal(app.clients[0].client,'codex');
 const payload=JSON.stringify({id:box.items[0].id,action:'replace'});assert.equal((await fetch(base+'/internal/inbox/preview',{method:'POST',headers,body:payload})).status,403);
 Object.assign(headers,{origin:base,'x-inbox-csrf':box.csrf});assert.equal((await fetch(base+'/internal/inbox/preview',{method:'POST',headers,body:payload})).status,200);
 headers.origin='https://attacker.example';assert.equal((await fetch(base+'/internal/inbox/preview',{method:'POST',headers,body:payload})).status,403);
});
// 2026-12-01（docs/plan/2026-12-01-dashboard-load-perf.md P1-1）：纯 TTL 缓存，新写入不再即时失效
// （旧版按 usageLog.revision 失效，有流量时几乎不命中）；定价刷新与目录换新仍即时失效；未注入 TTL = 不缓存
test('query cache reuses snapshots within TTL, invalidates for pricing and catalog changes',async t=>{
 const cfg=validateConfig(config()),log=new UsageLog(),catalog={providers:cfg.providers},pricing={fetchedAt:'first',costOf:()=>0,costFor:()=>({}),typeFor:()=> 'chat'};
 let queries=0;const original=log.query.bind(log);log.query=q=>{queries++;return original(q);};
 const server=http.createServer(createRequestHandler({config:cfg,catalog,usageLog:log,pricing,monitorCacheTtlMs:60_000}));await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());const url=`http://127.0.0.1:${server.address().port}/internal/usage`;
 await (await fetch(url)).json();await (await fetch(url)).json();assert.equal(queries,1);
 log.record({ts:new Date(Date.now()-1000).toISOString(),model:'m'});const stale=await (await fetch(url)).json();assert.equal(queries,1);assert.equal(stale.totals.requests,0); // TTL 内读旧快照
 await (await fetch(url+'?includeClients=0')).json();assert.equal(queries,2); // 不同参数各自缓存
 pricing.fetchedAt='second';const fresh=await (await fetch(url)).json();assert.equal(queries,3);assert.equal(fresh.totals.requests,1);
 catalog.providers=[...catalog.providers];await (await fetch(url)).json();assert.equal(queries,4);
});
test('query cache: no TTL injected → every request re-queries (write-then-read stays fresh)',async t=>{
 const cfg=validateConfig(config()),log=new UsageLog(),catalog={providers:cfg.providers},pricing={fetchedAt:'first',costOf:()=>0,costFor:()=>({}),typeFor:()=> 'chat'};
 let queries=0,clientQueries=0;const original=log.query.bind(log);log.query=q=>{queries++;return original(q);};
 const oc=log.queryClients.bind(log);log.queryClients=q=>{clientQueries++;return oc(q);};
 const server=http.createServer(createRequestHandler({config:cfg,catalog,usageLog:log,pricing}));await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());const url=`http://127.0.0.1:${server.address().port}/internal/usage`;
 await (await fetch(url)).json();log.record({ts:new Date(Date.now()-1000).toISOString(),model:'m'});
 assert.equal((await (await fetch(url)).json()).totals.requests,1);assert.equal(queries,2);assert.equal(clientQueries,2);
 const lite=await (await fetch(url+'?includeClients=0')).json();assert.equal(clientQueries,2);assert.equal(lite.clients,null);assert.equal(lite.totals.requests,1); // 跳过 queryClients
});

test('usage response cache separates abort-only logs while preserving totals',async t=>{
 const cfg=validateConfig(config()),log=new UsageLog();
 const ts=new Date(Date.now()-1000).toISOString();
 log.record({ts,model:'m',client:'normal',ok:true});
 log.record({ts,model:'m',client:'aborted',ok:false,clientAbort:true});
 const server=http.createServer(createRequestHandler({config:cfg,catalog:{providers:cfg.providers},usageLog:log}));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const url=`http://127.0.0.1:${server.address().port}/internal/usage`;
 const all=await (await fetch(url)).json();
 const aborted=await (await fetch(url+'?status=abort')).json();
 const allAgain=await (await fetch(url)).json();
 assert.equal(all.logs.length,2);assert.equal(aborted.logs.length,1);
 assert.equal(aborted.logs[0].clientAbort,true);assert.deepEqual(aborted.totals,all.totals);
 assert.deepEqual(allAgain.logs,all.logs);
});

test('failed dismissal persistence restores pending state and does not leave a completion time',async t=>{
 const box=inbox(t,{now:()=>now});await box.reconcile([candidate()]);
 const token=box.preview(box.items[0].id,'dismiss').token;
 box.save=()=>{throw new Error('disk full');};
 await assert.rejects(box.apply(token),/待办保存失败/);
 assert.equal(box.items[0].status,'pending');assert.equal(Object.hasOwn(box.items[0],'handledAt'),false);
 const restored=new ModelInbox({file:box.file,configPath:box.configPath});
 assert.equal(restored.items[0].status,'pending');assert.equal(Object.hasOwn(restored.items[0],'handledAt'),false);
});

test('Inbox apply 生成备份并支持一键回滚', async t => {
  const box=inbox(t,{onChange:()=>true}); await box.reconcile([candidate()]); await box.apply(box.preview(box.items[0].id,'replace').token);
  const snap=box.snapshot();
  assert.ok(snap.rollback && snap.rollback.model==='n' && snap.rollback.canRollback===true, 'snapshot 暴露回滚点');
  const backups = readdirSync(join(box.file,'..')).filter(f=>/^config-backup-/.test(f));
  assert.equal(backups.length,1,'落地前写了一份备份');
  await box.rollback();
  const cfg=JSON.parse(readFileSync(box.configPath,'utf8'));
  assert.deepEqual(cfg.providers[0].models,['m'],'回滚恢复旧模型列表');
  assert.equal(box.snapshot().rollback,null,'回滚后无回滚点');
  const item=box.items.find(i=>i.model==='n');
  assert.ok(item.rolledBackAt,'条目标记已回滚');
});

test('Inbox 回滚在配置被外部修改后拒绝执行', async t => {
  const box=inbox(t,{onChange:()=>true}); await box.reconcile([candidate()]); await box.apply(box.preview(box.items[0].id,'replace').token);
  writeFileSync(box.configPath,JSON.stringify({...config(),note:'external'}));
  await assert.rejects(box.rollback(),/被其他方式修改|人工/);
});

test('model-guard catalogHas 用自身目录快照兜底校验', async t => {
  const dir=temp(t); const configPath=join(dir,'config.json');
  writeFileSync(configPath,JSON.stringify(config()));
  const box=new ModelInbox({file:join(dir,'inbox.json'),configPath,onChange:()=>true,
    validateModel: m => m==='n' || guard.catalogHas(m)});
  const guard=new ModelGuard({providers:config().providers,jobs:{},configPath,statePath:join(dir,'guard.json'),events:{record(){}},inbox:box});
  guard.universe={gpt:{n:{cost:{input:1,output:2}}}};
  await box.reconcile([candidate()]);
  await box.apply(box.preview(box.items[0].id,'replace').token); // validateModel 并集放行
  assert.deepEqual(JSON.parse(readFileSync(configPath,'utf8')).providers[0].models,['n']);
});

test('model-guard start 后立即恢复 state 快照供 catalogHas 兜底', async t => {
  const dir=temp(t); const configPath=join(dir,'config.json');
  writeFileSync(configPath,JSON.stringify(config()));
  const statePath=join(dir,'guard.json');
  writeFileSync(statePath,JSON.stringify({models:{gpt:{'m':{}}},updated:'2026-01-01T00:00:00Z'}));
  const guard=new ModelGuard({providers:config().providers,jobs:{},configPath,statePath,events:{record(){}},fetch:async()=>{throw new Error('上游不可达也不影响兜底')}});
  assert.equal(guard.catalogHas('m'),false,'start 前无快照');
  guard.start();
  await new Promise(r=>setTimeout(r,50));
  assert.equal(guard.catalogHas('m'),true,'start 后立即从 state 恢复');
  guard.timer?.unref?.(); clearInterval(guard.timer);
});
test('new-series candidate (no old) replaces the reference model — item.ref first, then first non-monitor', async t => {
  const box = inbox(t, { onChange: () => true });
  const cfg = config(); cfg.providers[0].models = [{ id: 'mon', monitor: true }, 'evergreen', 'm'];
  writeFileSync(box.configPath, JSON.stringify(cfg));
  await box.reconcile([{ kind: 'upgrade', providerId: 'p', family: 'gpt', old: null, model: 'n', info: { cost: { input: 1, output: 2 } }, ref: 'm', refinfo: { cost: { input: 1, output: 2 } } }]);
  const item = box.items[0];
  assert.equal(item.old, null);
  const pv = box.preview(item.id, 'replace');
  assert.deepEqual(pv.before, ['mon', 'evergreen', 'm']);
  assert.deepEqual(pv.after, ['mon', 'evergreen', 'n'], '替换 item.ref 指向的参照（与对比表 refinfo 同源），不误伤 evergreen 主力模型');
  await box.apply(pv.token);
  assert.deepEqual(JSON.parse(readFileSync(box.configPath)).providers[0].models, [{ id: 'mon', monitor: true }, 'evergreen', 'n']);
});
test('new-series replace falls back to first non-monitor when item.ref is absent or stale', async t => {
  const box = inbox(t);
  for (const ref of [undefined, 'gone']) {
    const cfg = config(); cfg.providers[0].models = [{ id: 'mon', monitor: true }, 'm'];
    writeFileSync(box.configPath, JSON.stringify(cfg));
    const box2 = box; // 同一 box 复用：reconcile 幂等更新同一条目
    await box2.reconcile([{ kind: 'upgrade', providerId: 'p', family: 'gpt', old: null, model: 'n', info: {}, ...(ref ? { ref } : {}) }]);
    const pv = box2.preview(box2.items[0].id, 'replace');
    assert.deepEqual(pv.after, ['mon', 'n'], `ref=${ref} 回落第一个非 monitor 模型`);
  }
});
test('new-series replace fails closed when the provider has no non-monitor reference', async t => {
  const box = inbox(t);
  const cfg = config(); cfg.providers[0].models = [{ id: 'mon', monitor: true }];
  writeFileSync(box.configPath, JSON.stringify(cfg));
  await box.reconcile([{ kind: 'upgrade', providerId: 'p', family: 'gpt', old: null, model: 'n', info: {} }]);
  assert.throws(() => box.preview(box.items[0].id, 'replace'), /没有可替换的参照模型/);
});

test('Inbox replace 多渠道共享旧模型（glm-primary + glm-backup）逐个升级不互相破坏 fallbackModelMap 与 modelMeta', async t => {
  const box = inbox(t, {
    onChange: () => true,
    metadataFor: m => m === 'glm-5.4' ? { cost: null, type: null, modalities: ['text', 'image', 'video', 'pdf'] } : null,
  });
  const glmEntry = () => ({
    id: 'glm-5.3', modalities: ['text'],
    visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'consumed' },
  });
  const cfg = {
    jobs: { activate: { enabled: false }, probe: { enabled: false } },
    gateway: { keys: [{ key: 'env:TEST_BUSINESS_KEY', app: 'business' }] },
    providers: [
      { id: 'codex', driver: 'codex', models: ['gpt-6.2-sol'] },
      {
        id: 'glm-primary', driver: 'glm', baseUrl: 'https://example.com/v1/chat/completions', apiKeyRef: 'env:TEST_UPSTREAM_KEY',
        models: [glmEntry(), { id: 'glm-5.3-flash', modalities: ['text', 'image'] }],
        fallbackModelMap: { 'gpt-6.2-sol': 'glm-5.3' },
      },
      {
        id: 'glm-backup', driver: 'glm', baseUrl: 'https://example.com/v1/chat/completions', apiKeyRef: 'env:TEST_UPSTREAM_KEY',
        models: [glmEntry(), { id: 'glm-5.3-flash', modalities: ['text', 'image'] }],
        fallbackModelMap: { 'gpt-6.2-sol': 'glm-5.3' },
      },
    ],
    modelMeta: { 'glm-5.3': { contextWindow: 136384, reasoning: true } },
  };
  writeFileSync(box.configPath, JSON.stringify(cfg));
  await box.reconcile([
    { kind: 'upgrade', providerId: 'glm-primary', family: 'glm', old: 'glm-5.3', model: 'glm-5.4', info: { cost: null } },
    { kind: 'upgrade', providerId: 'glm-backup', family: 'glm', old: 'glm-5.3', model: 'glm-5.4', info: { cost: null } },
  ]);
  // 第一步：只替换 glm-primary —— glm-backup 的 fallbackModelMap 与 modelMeta['glm-5.3'] 保持完好
  const p1 = box.items.find(i => i.providerId === 'glm-primary');
  await box.apply(box.preview(p1.id, 'replace').token);
  const after1 = JSON.parse(readFileSync(box.configPath, 'utf8'));
  assert.deepEqual(after1.providers[1].models[0], { id: 'glm-5.4', modalities: ['text'] }, '新模型含 image 模态 → 摘除旧 visionRouting');
  assert.deepEqual(after1.providers[1].fallbackModelMap, { 'gpt-6.2-sol': 'glm-5.4' });
  assert.deepEqual(after1.providers[2].fallbackModelMap, { 'gpt-6.2-sol': 'glm-5.3' }, '未升级渠道的 target 不受影响');
  assert.ok(after1.modelMeta['glm-5.3'] && after1.modelMeta['glm-5.4'], '双模型并存期 modelMeta 同时保留');

  // 第二步：再替换 glm-backup —— 最后一个旧模型下线后清理 modelMeta['glm-5.3']
  const p2 = box.items.find(i => i.providerId === 'glm-backup');
  await box.apply(box.preview(p2.id, 'replace').token);
  const after2 = JSON.parse(readFileSync(box.configPath, 'utf8'));
  assert.deepEqual(after2.providers[2].models[0], { id: 'glm-5.4', modalities: ['text'] });
  assert.deepEqual(after2.providers[2].fallbackModelMap, { 'gpt-6.2-sol': 'glm-5.4' });
  assert.equal(after2.modelMeta['glm-5.3'], undefined, '最后一个渠道下线后旧 modelMeta 自动清理');
  assert.deepEqual(after2.modelMeta['glm-5.4'], { contextWindow: 136384, reasoning: true });
});
test('daily/activity share one queryDaily read within TTL; /internal/keys cache invalidates on catalog change',async t=>{
 const cfg=validateConfig(config()),log=new UsageLog(),catalog={providers:cfg.providers},pricing={fetchedAt:'first',costOf:()=>0.5,costFor:()=>({}),typeFor:()=> 'chat'};
 log.record({ts:new Date(Date.now()-1000).toISOString(),model:'m',client:'app',usage:{input:1,output:1,cacheRead:0,cacheWrite:0},reported:true});
 let daily=0,lite=0;const od=log.queryDaily.bind(log);log.queryDaily=q=>{daily++;return od(q);};
 const ol=log.clientsToday.bind(log);log.clientsToday=()=>{lite++;return ol();};
 const server=http.createServer(createRequestHandler({config:cfg,catalog,usageLog:log,pricing,monitorCacheTtlMs:60_000}));await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
 for(const g of ['day,client,kind','day,model','day,provider,kind','day,device','day,client,model']){const d=await (await fetch(`${base}/internal/usage/daily?groupBy=${g}`)).json();assert.ok(d.rows.length>=1);}
 const act=await (await fetch(`${base}/internal/usage/activity`)).json();assert.equal(act.stats.totalCost,0.5);
 assert.equal(daily,1); // 6 个请求共享同一窗口的一次读取（行级 cost 一并缓存）
 await (await fetch(`${base}/internal/keys`)).json();await (await fetch(`${base}/internal/keys`)).json();assert.equal(lite,1);
 catalog.providers=[...catalog.providers];await (await fetch(`${base}/internal/keys`)).json();assert.equal(lite,2);
});
