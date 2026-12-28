// Run with: node test-site.cjs
// Browser-script smoke test, not a layout engine. No server, third-party modules or writes.
'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {spawnSync} = require('node:child_process');
const {join} = require('node:path');
const site = __dirname;
const load = f => readFileSync(join(site,f),'utf8');
const html = load('index.html');
const scripts = [...html.matchAll(/<script src="([^"]+)" defer><\/script>/g)].map(x=>x[1]);
assert.deepEqual(scripts,['probeplan.js','shardshift.js','lab.js']);
assert.match(html,/connect-src 'none'/);
assert(load('lab.css').length>0);
const stats={loads:0,switches:0,observations:0,cliChecks:0,downloads:0,recoveries:0};

function cli(name,data,flags){
  const args=flags[0]==='--queue'?['--queue','-']:['-',...flags];
  const p=spawnSync(process.execPath,[join(site,name+'.js'),...args],{
    input:JSON.stringify(data),encoding:'utf8',timeout:12000
  });
  assert.ifError(p.error);
  assert.equal(p.status,0,p.stderr);
  assert.equal(p.stderr,'');
  stats.cliChecks++;
  return JSON.parse(p.stdout);
}

class Events {
  listeners=new Map();
  addEventListener(k,fn) {
    if(!this.listeners.has(k)) this.listeners.set(k,[]);
    this.listeners.get(k).push(fn);
  }
  fire(type,opts={}){
    const event={type,target:this,currentTarget:this,defaultPrevented:false,
      preventDefault(){this.defaultPrevented=true;},...opts};
    this['on'+type]?.call(this,event);
    for(const f of this.listeners.get(type)||[]) f.call(this,event);
    return event;
  }
}

function loadPage(hash=''){
  stats.loads++;
  const ids=new Map(), blobs=new Map(), downloads=[], timers=[];
  let serial=0;
  const location={hash};
  const win=new Events();
  class Element extends Events {
    constructor(tag) {
      super();
      this.localName=tag;this.children=[];this.attributes=new Map();
      this.value='';this.hidden=false;this.text='';this.open=false;
    }
    set textContent(v){this.text=String(v);this.children=[];}
    get textContent(){return this.text+this.children.map(x=>x.textContent).join('');}
    set innerHTML(v){assert.fail('Unexpected use of innerHTML');}
    appendChild(el){this.children.push(el);return el;}
    replaceChildren(...els){this.text='';this.children=els;}
    getAttribute(k){return this.attributes.get(k)??null;}
    setAttribute(k,v){this.attributes.set(k,String(v));}
    removeAttribute(k){this.attributes.delete(k);}
    querySelectorAll(tag) {
      return this.children.flatMap(el=>[...(el.localName===tag?[el]:[]),...el.querySelectorAll(tag)]);
    }
    click() {
      const e=this.fire('click');
      if(e.defaultPrevented || this.localName!=='a') return;
      if(this.download) {
        assert(blobs.has(this.href));
        downloads.push({name:this.download,blob:blobs.get(this.href)});
      } else {
        const route=this.getAttribute('href');
        assert.match(route,/^#/);
        if(route!==location.hash) {
          location.hash=route;
          win.fire('hashchange'); stats.switches++;
        }
      }
    }
  }
  // Read controls and initial attributes from the real HTML. Only dynamic
  // subtrees need a hierarchy for the production querySelectorAll calls.
  for(const [,tag,attrs] of html.matchAll(/<(\w+)([^<>]*\bid="[^"]+"[^<>]*)>/g)){
    const element=new Element(tag);
    for(const [,key,value] of attrs.matchAll(/([-\w]+)="([^"]*)"/g)) element.setAttribute(key,value);
    element.hidden=/\bhidden\b/.test(attrs);
    const key=element.getAttribute('id');
    assert(!ids.has(key),'duplicate id');
    ids.set(key,element);
  }
  const $=id=>{assert(ids.has(id),'Missing element '+id);return ids.get(id);};
  const document={createElement:name=>new Element(name),getElementById:$};
  const mockURL={
    createObjectURL(blob){const key='blob:mock'+(++serial);blobs.set(key,blob);return key;},
    revokeObjectURL(key){assert(blobs.delete(key));}
  };
  Object.assign(win,{document,location,URL:mockURL,Blob,
    setTimeout(fn,delay){assert(delay>0);timers.push(fn);},
    console:{log(){assert.fail('Unexpected CLI output while loading site');},
      error(){assert.fail('Unexpected CLI error while loading site');}}});
  win.window=win;
  const context=vm.createContext(win);
  for(const file of scripts) vm.runInContext(load(file),context,{filename:file,timeout:12000});
  const data=()=>JSON.parse($('input').value);
  const output=()=>JSON.parse($('output').textContent);
  const edit=text=>{$('input').value=text;$('input').fire('input');};
  const calculate=(key='ctrlKey')=>{
    const e=$('input').fire('keydown',{key:'Enter',[key]:true});
    assert(e.defaultPrevented);
  };
  function ready(mode) {
    assert(!$('view').hidden && $('error').hidden,$('error').textContent);
    assert.equal($(mode+'-link').getAttribute('aria-current'),'page');
    assert.equal($(mode==='schedule'?'triage-link':'schedule-link').getAttribute('aria-current'),null);
    assert.equal($('observations').hidden,mode!=='triage');
    assert.equal($('audit-section').hidden,mode!=='schedule');
    assert.match($('metric').textContent,/ ms$/);
    assert.equal($('table').querySelectorAll('table').length,output().capture?.conflicts.length?2:1);
    assert($('why').textContent.length>0);
    if(mode==='schedule'){
      assert.match($('command').textContent,/shardshift\.js/);
      assert.deepEqual(output(),cli('shardshift',data(),['--matrix']));
      assert.equal($('table').querySelectorAll('tbody')[0].children.length,data().runners.length);
    } else {
      assert.match($('command').textContent,/probeplan\.js/);
      const flags=output().mode==='partial'?['--partial='+output().triage.partial]:['--json','--observe='+output().triage.partial];
      assert.deepEqual(output(),cli('probeplan',data(),flags));
      assert.equal($('table').querySelectorAll('tbody')[0].children.length,output().signatures.length);
      assert.equal($('buttons').children.length,output().selected.length);
    }
  }
  function pick(partial,status) {
    for(const [i,value] of [...partial].entries()){
      const buttons=$('buttons').children[i].querySelectorAll('button');
      assert.deepEqual(buttons.map(b=>b.value),['?','P','F']);
      buttons.find(b=>b.value===value).click();
      stats.observations++;
      assert.equal(buttons.filter(b=>b.getAttribute('aria-pressed')==='true').length,1);
      assert.equal(buttons.find(b=>b.getAttribute('aria-pressed')==='true').value,value);
    }
    assert.equal(output().triage.partial,partial);
    assert.equal(output().triage.status,status);
    ready('triage');
  }
  async function guardedSave(expected){
    $('guard-save').click();assert.equal(downloads.length,1);
    const {name,blob}=downloads.pop();
    assert.equal(name,'guard-session.json');
    const {readings,...result}=expected;
    assert.deepEqual(JSON.parse(await blob.text()),{history:data(),readings,result});
    while(timers.length)timers.shift()();
    assert.equal(blobs.size,0);stats.downloads++;
  }
  async function save(mode,auditFlags=[]){
    if(mode==='probeplan'&&output().mode!=='partial'){
      const enabled=output().signatures.length<=10;
      assert.equal($('tree-save').hidden,!enabled);
      $('tree-save').click();
      if(enabled){
        assert.equal(downloads.length,1);
        const {name,blob}=downloads.pop();
        assert.equal(name,'policy.json');
        const tree=JSON.parse(await blob.text());
        assert.deepEqual(tree,cli('probeplan',data(),['--policy']));
        assert.deepEqual(tree.tree,JSON.parse($('tree-output').textContent));
        stats.downloads++;
      }else assert.equal(downloads.length,0);
    }else assert($('tree').hidden);
    $('export').click();
    assert.equal(downloads.length,1);
    const {name,blob}=downloads.pop();
    assert.equal(name,mode+'.json');
    assert.equal(blob.type,'application/json');
    const stored=JSON.parse(await blob.text());
    if(mode==='shardshift'&&auditFlags[0]==='--queue'){
      assert.deepEqual(stored,cli(mode,data(),auditFlags));
      assert.deepEqual(stored,output());
    }else if(mode==='shardshift') {
      assert.deepEqual(stored,cli(mode,data(),['--json',...auditFlags]));
      assert.deepEqual(stored.matrix,output());
    } else assert.deepEqual(stored,output());
    while(timers.length) timers.shift()();
    assert.equal(blobs.size,0);
    stats.downloads++;
  }
  function bad(text){
    edit(text);
    assert.equal($('badge').textContent,'Edited');
    $('guard-save').click();assert.equal(downloads.length,0);
    $('tree-save').click();assert.equal(downloads.length,0);
    assert($('view').hidden);
    $('export').click();
    assert.equal(downloads.length,0);
    assert(!$('input').fire('keydown',{key:'Enter'}).defaultPrevented);
    assert.equal($('badge').textContent,'Edited');
    $('run').click();
    assert($('view').hidden && !$('error').hidden && $('error').textContent);
    $('export').click();
    assert.equal(downloads.length,0);
    assert.equal($('badge').textContent,'Check input');
  }
  return {$,ready,data,output,edit,pick,calculate,bad,guardedSave,save};
}

// This valid history previously exhausted the UI's 10k budget while
// the same CLI proved optimality at 12,021 nodes.
function hardHistory(){
  let state=1;
  const coin=()=> (state=(Math.imul(state,1664525)+1013904223)>>>0)/4294967296;
  const cases=Array.from({length:22},(_,i)=>'i'+i);
  return {cases,probes:Array.from({length:34},(_,i)=>({name:'p'+i,ms:1,fails:cases.filter(()=>coin()<.25)}))};
}

async function main(){
  const { $,ready,data,output,edit,pick,calculate,bad,guardedSave,save }=loadPage();
  ready('schedule');
  const sample=data();
  await save('shardshift');
  $('load-queue').click();
  assert.deepEqual(data(),JSON.parse(load('queue.json')));
  assert.match($('command').textContent,/--queue queue.json/);
  assert.equal($('metric').textContent,'6,500 ms');
  assert.equal($('saving').textContent,'2,250 ms saved');
  assert.match($('why').textContent,/2,152 ms/);
  assert.match($('table').textContent,/Dispatch log/);
  assert.equal(output().timeline.length,5);
  await save('shardshift',['--queue']);
  const broken=data();broken.actual.pop();edit(JSON.stringify(broken));$('run').click();
  assert($('view').hidden);assert.match($('error').textContent,/observed duration/);
  $('load-stress').click();
  assert.deepEqual(data(),JSON.parse(load('stress.json')));
  assert.match($('command').textContent,/--stress stress.json/);
  assert.match($('decision').textContent,/9,000 ms to 9,500 ms/);
  assert.equal($('metric').textContent,'15,500 ms');
  assert.equal($('saving').textContent,'3,500 ms saved');
  assert.match($('why').textContent,/critical runner/);
  assert.match($('why').textContent,/1 of 3 recorded runs/);
  assert.match($('table').textContent,/Runner budgets/);
  assert.match($('table').textContent,/Recorded runs/);
  assert.match($('table').textContent,/above cap: build/);
  assert.deepEqual(output(),cli('shardshift',data(),['--stress','--matrix']));
  await save('shardshift',['--stress']);
  const stress=data();
  stress.maxSlow=-1;edit(JSON.stringify(stress));$('run').click();assert($('view').hidden);
  assert.match($('error').textContent,/maxSlow/);
  $('load-stress').click();
  $('matrix').value='{}';$('run').click();assert($('view').hidden);
  assert.match($('error').textContent,/separate matrix/);
  $('reset').click();
  $('load-audit').click();
  assert.equal($('decision').hidden,false);
  assert.match($('decision').textContent,/1,000 ms to 500 ms/);
  assert.deepEqual(output(),cli('shardshift',data(),['--matrix','--audit='+join(site,'audit-matrix.json')]));
  $('matrix').value='{"include":[]}';$('matrix').fire('input');assert($('view').hidden);
  $('run').click();assert(!$('error').hidden && $('view').hidden);
  $('reset').click();ready('schedule');assert($('decision').hidden);

  $('load-journal').click();
  assert.deepEqual(data(),JSON.parse(load('journal.json')));
  assert.deepEqual(output(),cli('shardshift',data(),['--journal','--matrix']));
  assert.match($('decision').textContent,/5 checks confirmed/);
  assert.match($('command').textContent,/--journal journal.json/);
  assert.match($('why').textContent,/lint .cancelled./);
  assert.equal($('metric').textContent,'590 ms');
  assert.equal($('saving').textContent,'510 ms');
  const log=data();
  log.receipts[0].revision='other';
  edit(JSON.stringify(log));$('run').click();
  assert($('view').hidden);
  assert.match($('error').textContent,/another run or revision/);
  $('load-recovery').click();
  assert.deepEqual(data(),JSON.parse(load('recovery.json')));
  assert.deepEqual(output(),cli('shardshift',data(),['--resume','--matrix']));
  assert.match($('decision').textContent,/2 checks confirmed.*2 displaced/);
  assert.match($('command').textContent,/--resume recovery.json/);
  const recovery=data();
  assert.equal($('metric').textContent,'630 ms');
  assert.equal($('saving').textContent,'420 ms saved');
  assert.equal($('view').hidden,false);
  $('matrix').value='{}';$('run').click();
  assert($('view').hidden);assert.match($('error').textContent,/separate matrix/);
  $('matrix').value='';
  recovery.checkpoints[0].done=['lint'];
  edit(JSON.stringify(recovery));$('run').click();assert($('view').hidden);
  assert.match($('error').textContent,/prefix/);
  for(const [k,row] of recovery.matrix.include.entries())recovery.checkpoints[k].done=row.jobs;
  edit(JSON.stringify(recovery));$('run').click();
  assert.equal($('view').hidden,false);assert.match($('decision').textContent,/Skip dispatch/);
  assert.deepEqual(output(),{include:[]});
  $('reset').click();ready('schedule');
  // The policy example must agree with the CLI for both modes,
  // including export, reset, edits, linked tabs and invalid drafts.
  const cap=$('hold-setup'), auditFile='--audit='+join(site,'policy-matrix.json');
  assert.equal(cap.getAttribute('type'),'checkbox');
  $('load-restart').click();
  assert.deepEqual(data(),JSON.parse(load('restart.json')));
  assert.equal(cap.checked,true);
  assert.equal($('metric').textContent,'800 ms');
  assert.match($('decision').textContent,/limit of 0 ms met/);
  assert.match($('table').textContent,/Recovery options.*600 ms/);
  assert.match($('why').textContent,/New setups, planned: none/);
  assert.equal($('command').textContent,'node shardshift.js --resume restart.json --hold-setup --json');
  await save('shardshift',['--resume','--hold-setup']);
  cap.checked=false;cap.fire('change');
  assert.equal($('metric').textContent,'600 ms');
  assert.match($('decision').textContent,/0 ms to 200 ms/);
  assert.doesNotMatch($('table').textContent,/Recovery options/);
  await save('shardshift',['--resume']);
  const cold=data();cold.checkpoints[0].warm=[];
  edit(JSON.stringify(cold));cap.checked=true;cap.fire('change');
  assert.equal($('metric').textContent,'1,000 ms');
  assert.match($('why').textContent,/New setups, planned: .*db .200 ms/);
  await save('shardshift',['--resume','--hold-setup']);
  $('load-journal').click();cap.checked=true;cap.fire('change');
  assert.match($('command').textContent,/--journal journal.json --hold-setup/);
  await save('shardshift',['--journal','--hold-setup']);
  $('reset').click();

  $('load-policy').click();
  assert.equal(cap.checked,true);
  assert.deepEqual(data(),JSON.parse(load('policy-suite.json')));
  assert.deepEqual(JSON.parse($('matrix').value),JSON.parse(load('policy-matrix.json')));
  assert.equal($('metric').textContent,'500 ms');
  assert.match($('decision').textContent,/limit of 100 ms met/);
  assert.match($('why').textContent,/least setup/);
  assert.equal($('command').textContent,'node shardshift.js policy-suite.json --audit=policy-matrix.json --hold-setup --matrix');
  assert.deepEqual(output(),cli('shardshift',data(),['--matrix',auditFile,'--hold-setup']));
  await save('shardshift',[auditFile,'--hold-setup']);
  cap.checked=false;cap.fire('change');
  assert.equal($('metric').textContent,'400 ms');
  assert.match($('decision').textContent,/100 ms to 200 ms/);
  assert.doesNotMatch($('command').textContent,/--hold-setup/);
  await save('shardshift',[auditFile]);
  cap.checked=true;cap.fire('change');
  $('triage-link').click();ready('triage');
  $('schedule-link').click();
  assert.equal(cap.checked,true);
  assert.equal($('metric').textContent,'500 ms');
  $('matrix').value='';$('matrix').fire('input');
  $('run').click();
  assert($('view').hidden&&!$('error').hidden);
  assert.match($('error').textContent,/current matrix/);
  $('load-audit').click();
  assert.equal(cap.checked,false);
  assert.match($('decision').textContent,/1,000 ms to 500 ms/);
  $('load-policy').click();
  $('reset').click();
  assert.equal(cap.checked,false);
  assert.equal($('matrix').value,'');
  ready('schedule');
  bad('{');
  $('reset').click();ready('schedule');stats.recoveries++;
  assert.deepEqual(data(),sample);
  bad(JSON.stringify({runners:['a'],jobs:[{id:'bad',ms:0}]}));
  const draft=JSON.stringify({runners:['a','idle'],jobs:[{id:'one',ms:5,on:['a']}]});
  edit(draft);calculate();ready('schedule');stats.recoveries++;
  assert.match($('table').textContent,/Idle/);
  assert.equal(output().include.length,1);
  await save('shardshift');

  $('notes').open=true;
  $('json').open=true;
  $('triage-link').click();
  assert(!$('notes').open && !$('json').open);
  pick('???','incomplete');
  pick('PPP','match');
  pick('PFP','ambiguous');
  pick('FPF','unknown');
  assert.match($('next').textContent,/Unseen pattern/);
  function guarded(){
    const api=require('./probeplan.js');
    const strategy=api.oneErrorPlanner(data());
    assert(!$('guard').hidden);
    assert.match($('guard-state').textContent,/510 ms/);
    $('guard-copy').click();
    assert.equal($('guard-log').children.length,3);
    const logBefore=$('guard-log').textContent;
    $('guard-fast').click();
    assert.equal($('guard-log').textContent,logBefore);
    assert.match($('guard-compare').textContent,/Clean-run preference on/);
    $('guard-fast').click();
    assert.equal($('guard-compare').textContent,'');
    assert.equal($('guard-log').textContent,logBefore);
    $('guard-reset').click();
    assert.equal($('guard-log').children.length,0);
    $('guard-fail').click();$('guard-undo').click();
    assert.equal($('guard-log').children.length,0);
    // Simulate a spurious first failure on the healthy case.
    let path='F';
    $('guard-fail').click();
    while(strategy.follow(path).next){
      assert($('guard-state').textContent.includes(strategy.follow(path).next.probe));
      $('guard-pass').click();path+='P';
    }
    assert($('guard-pass').disabled&&$('guard-fail').disabled);
    assert.match($('guard-state').textContent,/healthy .*conflicts with reading 1/);
    assert.equal($('guard-log').children.length,path.length);
    const replay=cli('probeplan',data(),['--guard='+path]);
    assert.deepEqual(replay,strategy.follow(path));
    assert.equal(output().triage.partial,'FPF');
    return replay;
  }
  await guardedSave(guarded());
  $('guard-reset').click();$('guard-fast').click();
  const fast=require('./probeplan.js').oneErrorPlanner(data(),{preferClean:true});
  assert($('guard-state').textContent.includes(fast.follow('').next.probe));
  $('guard-pass').click();
  const one=cli('probeplan',data(),['--guard-fast=P']);
  assert.deepEqual(one,fast.follow('P'));
  await guardedSave(one);
  $('guard-fast').click();
  $('guard-reset').click();
  pick('F??','match');
  await save('probeplan');
  $('clear').click();assert.equal(output().triage.partial,'???');
  assert.equal(output().triage.status,'incomplete');

  const small=JSON.stringify({cases:['stable','<em>literal</em>'],probes:[
    {name:'raw & quoted',ms:11,fails:['<em>literal</em>']}]});
  edit(small);calculate('metaKey');ready('triage');
  assert.match($('table').textContent,/<em>literal<\/em>/);
  assert.equal($('table').querySelectorAll('em').length,0);
  pick('F','match');
  $('schedule-link').click();assert.equal($('input').value,draft);
  ready('schedule');
  $('triage-link').click();assert.equal($('input').value,small);
  ready('triage');assert.equal(output().triage.partial,'?');

  bad(' '.repeat(100001));assert.match($('error').textContent,/100,000/);
  $('reset').click();ready('triage');stats.recoveries++;
  bad('{"cases":["duplicate","duplicate"],"probes":[]}');
  $('schedule-link').click();ready('schedule');
  $('triage-link').click();assert($('view').hidden && !$('error').hidden);
  edit(JSON.stringify({cases:['only'],probes:[{name:'none',ms:5,fails:[]}]}));
  $('run').click();ready('triage');stats.recoveries++;
  assert.equal(output().selected.length,0);
  assert.equal(output().triage.status,'match');

  edit(JSON.stringify({cases:[...'0123'],probes:['01','02','0'].map((s,i)=>({name:'ABC'[i],ms:i===2?6:10,fails:[...s]}))}));
  $('run').click();ready('triage');
  assert.match($('tree-summary').textContent,/20 ms.*18 ms/);
  await save('probeplan');

  assert(!$('partial-section').hidden);
  $('load-runs').click();ready('triage');
  assert.equal(output().capture.runs,4);
  assert.equal(output().capture.conflicts.length,1);
  assert.equal(output().evidence.missing,2);
  assert.equal(output().costMs,10);
  assert.equal(output().fullMs,27);
  assert.equal($('decision').hidden,false);
  assert.match($('table').textContent,/Conflicting readings/);
  assert.match($('command').textContent,/--collect/);
  pick('PF','match');
  assert.deepEqual(output().triage.cases,['missing']);
  assert(!$('guard').hidden&&!$('guard-skip').hidden&&$('guard-fast').hidden);
  assert.match($('guard-state').textContent,/26 ms/);
  $('guard-copy').click();
  assert.equal($('guard-log').children.length,2);
  assert.match($('guard-state').textContent,/expired/);
  $('guard-fail').click();$('guard-pass').click();
  assert.match($('guard-state').textContent,/One matching signature/);
  const rescue=cli('probeplan',data(),['--rescue=PFFP']);
  assert.equal(rescue.possible[0].cases[0],'missing');
  await guardedSave(rescue);
  $('guard-reset').click();$('guard-skip').click();
  assert.match($('guard-state').textContent,/replay/);
  assert.match($('guard-state').textContent,/27 ms/);
  $('guard-undo').click();
  assert.match($('guard-state').textContent,/26 ms/);
  for(const k of ['skip','skip','fail','fail'])$('guard-'+k).click();
  const ambiguous=cli('probeplan',data(),['--rescue=SSFF']);
  assert.equal(ambiguous.status,'ambiguous');
  assert.match($('guard-state').textContent,/restore renew/);
  assert($('guard-skip').disabled);
  await guardedSave(ambiguous);

  await save('probeplan');
  $('clear').click();ready('triage');
  bad(JSON.stringify({...data(),results:[]}));
  $('load-partial').click();ready('triage');
  assert($('tree').hidden&&!$('guard').hidden&&!$('guard-skip').hidden);
  assert.equal(output().evidence.missing,4);
  assert.match($('command').textContent,/--partial/);
  pick('F??','ambiguous');
  pick('FFP','ambiguous');
  assert.deepEqual(output().triage.cases,['migration','stale seed']);
  pick('FFF','unknown');
  pick('PFP','match');
  assert.deepEqual(output().triage.cases,['stale seed']);
  await save('probeplan');
  $('clear').click();ready('triage');
  assert.equal(output().triage.partial,'???');
  $('schedule-link').click();assert($('partial-section').hidden);
  $('triage-link').click();ready('triage');
  const mixed=data();mixed.probes[0].fails=[];bad(JSON.stringify(mixed));
  $('reset').click();ready('triage');
  assert.doesNotMatch($('command').textContent,/--partial/);
  assert($('guard-skip').hidden&&!$('guard-fast').hidden);

  edit(JSON.stringify(hardHistory()));
  $('run').click();ready('triage');
  assert($('guard').hidden);
  const hard=output();
  assert(hard.explored>10000 && hard.optimal);
  assert.equal(hard.costMs,6);
  stats.hardCaseNodes=hard.explored;
  await save('probeplan');
  loadPage('#triage').ready('triage');
  loadPage('#unrecognized').ready('schedule');
  console.log(JSON.stringify(stats,null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
