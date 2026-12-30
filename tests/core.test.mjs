import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { routeSummaryPrompt, resolveRoutingRoot, BUNDLED_ROUTING_ROOT, SummaryRoutingError } from '../lib/summary-router.js';
import { renderPromptTemplate, PromptTemplateError } from '../lib/prompt-template.js';
import { renderEmbeddedBridge } from '../lib/embedded-bridge.js';
import { buildPtcInstruction, languageRule } from '../lib/v3.js';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..');
const tmpRoot = path.resolve(PKG, '../../.sandbox/ce040-core-' + process.pid);
let passed=0;
function test(name, fn){ try{fn(); passed++; console.log('PASS '+name);}catch(e){console.error('FAIL '+name); throw e;} }
function route(model, displayName=model, provider='provider-x', root=BUNDLED_ROUTING_ROOT){ return routeSummaryPrompt({root,target:{provider,model},displayName}); }
try {
  fs.mkdirSync(tmpRoot,{recursive:true});
  test('release table r0.4.0 activates the four accepted brand prompts and profiles',()=>{
    const table=JSON.parse(fs.readFileSync(path.join(BUNDLED_ROUTING_ROOT,'summary-routing-table.json'),'utf8')); const rows=table.rows; assert.equal(table.version,'r0.4.0'); assert.equal(table.status,'active');
    assert.equal(rows.length,11); assert.equal(rows.filter(r=>r.prompt==='chatgpt-compact-v1.md'&&r.profile==='generic').length,8);
    assert.equal(rows.filter(r=>r.prompt==='gemini-continuation-summary-v1.md'&&r.profile==='generic').length,1);
    assert.equal(rows.filter(r=>r.prompt==='claude-summary-v1.md'&&r.profile==='generic').length,1);
    assert.equal(rows.filter(r=>r.prompt==='deepseek-ptc-v3.md'&&r.profile==='ptc-v3').length,1);
    const expected=[['d','deepseek-flash','deepseek-ptc-v3.md','ptc-v3'],['o','GPT-6.3-Astra','chatgpt-compact-v1.md','generic'],['g','gemini-2.5-pro','gemini-continuation-summary-v1.md','generic'],['a','claude-opus-4-1','claude-summary-v1.md','generic']];
    for(const [provider,model,file,profile] of expected){const r=route(model,model,provider); assert.equal(r.stage,'standard'); assert.equal(r.promptFile,file); assert.equal(r.profile,profile); assert.equal(r.template,fs.readFileSync(path.join(BUNDLED_ROUTING_ROOT,file),'utf8'));}
    const cr=route('codex-auto-review',null,'codex'); assert.equal(cr.stage,'standard'); assert.equal(cr.promptFile,'chatgpt-compact-v1.md'); assert.equal(cr.profile,'generic');
    const manifest=JSON.parse(fs.readFileSync(path.join(BUNDLED_ROUTING_ROOT,'runtime-manifest.json'),'utf8')); assert.equal(manifest.version,'r0.4.0'); assert.equal(manifest.status,'active');
  });
  test('brand recognition: DeepSeek brand-only; GPT detailed; Gemini/Claude brand shared',()=>{
    assert.equal(route('deepseek-v4-pro').payloadRouteKey,'deepseek'); assert.equal(route('deepseek-reasoner').payloadRouteKey,'deepseek');
    assert.equal(route('gpt-6.3-astra').payloadRouteKey,'gpt-6.3-astra'); assert.equal(route('gemini-2.5-pro').payloadRouteKey,'gemini'); assert.equal(route('claude-3-5-sonnet-20241022').payloadRouteKey,'claude');
  });
  test('unrecognized or unlisted model falls back to the in-service DeepSeek prompt, never an empty generic instruction',()=>{
    const expected=fs.readFileSync(path.join(BUNDLED_ROUTING_ROOT,'deepseek-ptc-v3.md'),'utf8');
    const r=route('unknown-model','unknown-model'); assert.equal(r.stage,'default-deepseek'); assert.equal(r.profile,'ptc-v3'); assert.equal(r.promptFile,'deepseek-ptc-v3.md'); assert.equal(r.template,expected);
  });
  test('set-but-unrecognized display never falls back to raw or explicit raw row',()=>{
    let r=route('gpt-6.3-astra','Totally Unknown Display'); assert.equal(r.stage,'default-deepseek'); assert.equal(r.profile,'ptc-v3'); assert.equal(r.promptFile,'deepseek-ptc-v3.md'); assert.equal(r.unroutedReason,'display-name-unrecognized-no-raw-fallback');
    r=route('codex-auto-review','Some Friendly Display'); assert.equal(r.stage,'default-deepseek'); assert.equal(r.unroutedReason,'display-name-unrecognized-no-raw-fallback');
    r=route('codex-auto-review',null); assert.equal(r.stage,'standard'); assert.equal(r.payloadRouteKey,'codex-auto-review');
  });
  test('manual table has only one enabled sentinel example; reserved request fails closed',()=>{
    const t=JSON.parse(fs.readFileSync(path.join(BUNDLED_ROUTING_ROOT,'summary-manual-routing-table.json'),'utf8'));
    assert.equal(t.entries.length,1); assert.equal(t.entries[0].example,true); assert.equal(t.entries[0].enabled,true);
    assert.throws(()=>routeSummaryPrompt({root:BUNDLED_ROUTING_ROOT,target:{provider:t.entries[0].supplierRoute,model:t.entries[0].requestModelId},displayName:null}),e=>e instanceof SummaryRoutingError&&e.code==='MANUAL_ROUTING_RESERVED_VALUE');
  });
  // copy bundle to an isolated mutable root for hot-reload/error tests
  const root=path.join(tmpRoot,'routing'); fs.cpSync(BUNDLED_ROUTING_ROOT,root,{recursive:true});
  test('manual exact supplier + display-name hit skips standard table entirely',()=>{
    const manualPath=path.join(root,'summary-manual-routing-table.json'); const m=JSON.parse(fs.readFileSync(manualPath,'utf8'));
    m.entries.push({enabled:true,supplierRoute:'relay-A',requestModelId:'Friendly Model Name',prompt:'deepseek-ptc-v3.md',profile:'ptc-v3'}); fs.writeFileSync(manualPath,JSON.stringify(m));
    fs.writeFileSync(path.join(root,'summary-routing-table.json'),'{ broken json');
    const r=routeSummaryPrompt({root,target:{provider:'relay-A',model:'raw-whatever'},displayName:'Friendly Model Name'}); assert.equal(r.stage,'manual'); assert.equal(r.matchedBy,'display-name'); assert.equal(r.promptFile,'deepseek-ptc-v3.md');
    assert.throws(()=>routeSummaryPrompt({root,target:{provider:'relay-B',model:'raw-whatever'},displayName:'Friendly Model Name'}),e=>e instanceof SummaryRoutingError);
    fs.copyFileSync(path.join(BUNDLED_ROUTING_ROOT,'summary-routing-table.json'),path.join(root,'summary-routing-table.json'));
  });
  test('manual hit requires raw ID only when display name is unset; exact/case-sensitive provider',()=>{
    const manualPath=path.join(root,'summary-manual-routing-table.json'); const m=JSON.parse(fs.readFileSync(manualPath,'utf8'));
    m.entries.push({enabled:true,supplierRoute:'relay-raw',requestModelId:'raw-id-1',prompt:'deepseek-ptc-v3.md',profile:'ptc-v3'}); fs.writeFileSync(manualPath,JSON.stringify(m));
    assert.equal(routeSummaryPrompt({root,target:{provider:'relay-raw',model:'raw-id-1'},displayName:null}).stage,'manual');
    assert.equal(routeSummaryPrompt({root,target:{provider:'Relay-Raw',model:'raw-id-1'},displayName:null}).stage,'default-deepseek');
  });
  test('fresh read every call: same-size same-mtime prompt edit observed; no cache',()=>{
    const promptPath=path.join(root,'deepseek-ptc-v3.md'); const a=route('deepseek-chat','deepseek-chat','p',root);
    const st=fs.statSync(promptPath); let raw=fs.readFileSync(promptPath,'utf8'); const old=raw[a.template.length-40]; const idx=a.template.length-40; const repl=old==='X'?'Y':'X'; raw=raw.slice(0,idx)+repl+raw.slice(idx+1); fs.writeFileSync(promptPath,raw); fs.utimesSync(promptPath,st.atime,st.mtime);
    const b=route('deepseek-chat','deepseek-chat','p',root); assert.notEqual(a.promptSha256,b.promptSha256); assert.notEqual(a.template,b.template); assert.equal(fs.statSync(promptPath).size,st.size);
  });
  test('missing prompt or invalid table fails closed with structured code',()=>{
    const bad=path.join(tmpRoot,'bad'); fs.cpSync(BUNDLED_ROUTING_ROOT,bad,{recursive:true}); fs.rmSync(path.join(bad,'deepseek-ptc-v3.md'));
    assert.throws(()=>route('deepseek', 'deepseek','p',bad),e=>e instanceof SummaryRoutingError);
    const bad2=path.join(tmpRoot,'bad2'); fs.cpSync(BUNDLED_ROUTING_ROOT,bad2,{recursive:true}); fs.writeFileSync(path.join(bad2,'summary-manual-routing-table.json'),'{ nope');
    assert.throws(()=>route('deepseek','deepseek','p',bad2),e=>e.code==='MANUAL_ROUTING_TABLE_UNREADABLE');
  });
  test('routing root resolution: explicit missing/directory priority; absent home -> bundled; explicit env wins',()=>{
    const fakeHome=path.join(tmpRoot,'home-empty'); fs.mkdirSync(fakeHome,{recursive:true});
    assert.equal(resolveRoutingRoot({env:{DSH_HOME:fakeHome}}),BUNDLED_ROUTING_ROOT);
    assert.equal(resolveRoutingRoot({configuredDir:root,env:{DSH_HOME:fakeHome}}),root);
    assert.equal(resolveRoutingRoot({env:{DSH_HOME:fakeHome,DSH_COMPACTION_ROUTING_DIR:root}}),root);
    assert.throws(()=>resolveRoutingRoot({configuredDir:path.join(tmpRoot,'missing'),env:{DSH_HOME:fakeHome}}),e=>e.code==='ROUTING_ROOT_NOT_FOUND');
  });
  test('template renders complete DeepSeek prompt byte-identical to in-service 030 generator',()=>{
    const template=fs.readFileSync(path.join(BUNDLED_ROUTING_ROOT,'deepseek-ptc-v3.md'),'utf8');
    const STYLE_CONTRACT=['## Style Contract','- Preserve the user explicit style requirements, taboos, tone, wording, sentence patterns, and register verbatim where they matter.','- For literary or creative work, preserve narrative voice, rhythm, imagery, and vocabulary; do not neutralize it into a terse engineering summary.','- For analytical or technical work, neutral wording is allowed, but do not change conclusions, qualifiers, or evidence boundaries.','- If style and content conflict, keep the explicit style requirement and record the conflict.'].join('\n');
    for(const lang of ['zh','en']){const actual=renderPromptTemplate(template,{language_rule:languageRule(lang),topology:'TOPO-X',timeline_anchors:'ANCHOR-X',evidence_pointers:'PTR-X'}); const expected=buildPtcInstruction({language:lang,anchors:'ANCHOR-X',pointers:'PTR-X',styleContract:STYLE_CONTRACT,hotPrompt:'',topology:'TOPO-X'}); assert.equal(actual,expected);}
  });
  test('template rejects unknown/leftover placeholders',()=>{ assert.throws(()=>renderPromptTemplate('a {{evil}}',{evil:'x'}),PromptTemplateError); assert.throws(()=>renderPromptTemplate('a {{unknown}}',{}),PromptTemplateError); assert.throws(()=>renderPromptTemplate('a {{leftover',{}),PromptTemplateError); });
  test('embedded bridge deterministic, harness-labelled, inside-summary text only; no budget numbers',()=>{
    const a=renderEmbeddedBridge(), b=renderEmbeddedBridge(); assert.equal(a,b); assert.match(a,/harness metadata/); assert.match(a,/不是模型回忆/); assert.match(a,/memory_read\(seq\)/); assert.ok(!/\d{2,}/.test(a));
  });
  console.log('\ncore tests passed: '+passed);
} finally { fs.rmSync(tmpRoot,{recursive:true,force:true}); }
