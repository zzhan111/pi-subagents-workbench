import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

// Explicit opt-in: two original reviewer tasks plus their real root-model turns.
assert.equal(process.env.PI_NATIVE_OPENAI, '1', 'Set PI_NATIVE_OPENAI=1 only with authorization for paid OpenAI verification.');
const root = new URL('../',import.meta.url).pathname;
mkdirSync(join(root,'.checkpoint'),{recursive:true});
const dir = mkdtempSync(join(root,'.checkpoint','openai-root-'));
const agent = join(dir,'agent'), cwd = join(dir,'workspace');
mkdirSync(join(agent,'agents'),{recursive:true,mode:0o700});mkdirSync(cwd);
const sourceAgent = process.env.PI_CODING_AGENT_DIR ?? join(homedir(),'.pi','agent');
for(const name of ['models.json','models-store.json','auth.json']) if(existsSync(join(sourceAgent,name))) copyFileSync(join(sourceAgent,name),join(agent,name));
copyFileSync(join(root,'agents','reviewer.md'),join(agent,'agents','reviewer.md'));
mkdirSync(join(agent,'extensions','subagent'),{recursive:true});
writeFileSync(join(agent,'extensions','subagent','config.json'),JSON.stringify({asyncByDefault:false,forceTopLevelAsync:false,defaultSubagentContext:'fresh',maxSubagentSpawnsPerSession:4}));
writeFileSync(join(cwd,'discount.js'),'export const discount = (total, percent) => total * (1 - percent);\n');
const herdr=(...args)=>JSON.parse(execFileSync('herdr',args,{encoding:'utf8',timeout:10000})).result;
const inventory=()=>herdr('pane','list').panes.map(({pane_id,terminal_id,tab_id,workspace_id,focused})=>({pane_id,terminal_id,tab_id,workspace_id,focused}));
const before=inventory(); const main=before.find(p=>p.pane_id===process.env.HERDR_PANE_ID);assert.ok(main);
writeFileSync(join(dir,'before.json'),JSON.stringify(before));
const instances=join(dir,'instances.jsonl');const registry=join(dir,'registry');
const records=()=>existsSync(instances)?readFileSync(instances,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
const env={...process.env,PI_CODING_AGENT_DIR:agent,PI_SUBAGENT_LOCAL_BACKEND_MODULE:join(root,'native-host','backend.ts'),PI_NATIVE_WORKBENCH_DIR:registry,PI_NATIVE_CHILD_EVIDENCE:instances,PI_OFFLINE:'1',PI_TELEMETRY:'0'};
for(const k of ['PI_SUBAGENT_CHILD','PI_SUBAGENTS_HERDR_BRIDGE','PI_ASYNC_NATIVE_RUNNER','PI_ASYNC_COMPILED_RUNNER'])delete env[k];
const child=spawn(join(root,'native-host','node_modules','.bin','pi'),['--mode','rpc','--no-session','--no-extensions','--no-skills','--no-context-files','--no-prompt-templates','--extension',join(root,'index.ts'),'--model','openai/gpt-6.1-sol'],{cwd,env,stdio:['pipe','pipe','pipe']});
console.log('Evidence:',dir);
let buffer='',round=0,cards=0,ends=0,failure,stderr='';let finishCalls=0;const outputs=[], completedResults=[];let wake;
const signal=()=>{wake?.();wake=undefined;};
const send=x=>child.stdin.write(JSON.stringify(x)+'\n');child.stdin.on('error',()=>{});
child.stdout.on('data',chunk=>{
 appendFileSync(join(dir,'stdout.jsonl'),chunk);buffer+=chunk;
 let n;while((n=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,n);buffer=buffer.slice(n+1);let v;try{v=JSON.parse(line);}catch{continue;}
 try {
  if(v.type==='tool_execution_start' && v.toolName==='workbench_finish')finishCalls++;
  if(v.type==='tool_execution_end' && v.toolName==='subagent')for(const result of v.result?.details?.results??[])completedResults.push(result);
  if(v.type==='extension_ui_request' && v.method==='select'){
   assert.equal(v.title,'WORKBENCH MODE');assert.deepEqual(v.options,['Keep WORKBENCH MODE','Disable WORKBENCH MODE']);
   const latest=new Map(records().map(r=>[r.invocation.instanceId,r]));assert.ok(latest.size>0);assert.ok([...latest.values()].every(r=>r.state==='closed'));assert.deepEqual(inventory(),before);
   assert.equal(cards,round-1,'No child-level or duplicate card');cards++;
   const choice=round===1?'Keep WORKBENCH MODE':'Disable WORKBENCH MODE';
   appendFileSync(join(dir,'cards.jsonl'),JSON.stringify({at:Date.now(),round,choice,value:v})+'\n');send({type:'extension_ui_response',id:v.id,value:choice});
  }
  if(v.type==='message_end' && v.message?.role==='assistant') for(const b of v.message.content??[])if(b.type==='text')outputs.push(b.text);
  if(v.type==='agent_end'){ends++;signal();}
  if(v.type==='response'&&v.success===false)throw new Error(JSON.stringify(v));
 }catch(e){failure=e;signal();child.kill('SIGTERM');}
 }
});
child.stderr.on('data',c=>{stderr+=c;appendFileSync(join(dir,'stderr.log'),c);});
let exited=false;const exit=new Promise(resolve=>child.once('exit',code=>{exited=true;signal();resolve(code);}));
let max=0;
const monitor=setInterval(()=>{try{
 const current=inventory();assert.deepEqual(current.filter(p=>before.some(b=>b.pane_id===p.pane_id)),before);
 const added=current.filter(p=>!before.some(b=>b.pane_id===p.pane_id));assert.ok(added.length<=1);max=Math.max(max,added.length);
 for(const pane of added){assert.equal(pane.tab_id,main.tab_id);appendFileSync(join(dir,'visible.jsonl'),JSON.stringify({at:Date.now(),pane,screen:execFileSync('herdr',['pane','read',pane.pane_id,'--source','visible','--format','text'],{encoding:'utf8',timeout:10000})})+'\n');}
 appendFileSync(join(dir,'inventory.jsonl'),JSON.stringify({at:Date.now(),round,panes:current})+'\n');
}catch(e){failure=e;signal();child.kill('SIGTERM');}},500);
const deadline=setTimeout(()=>{failure=new Error('Live OpenAI root timeout');signal();child.kill('SIGTERM');},360000);
async function waitForEnd(target){while(ends<target&&!failure&&!exited)await new Promise(r=>{wake=r;});if(failure)throw failure;assert.ok(ends>=target,stderr);}
try{
 for(round=1;round<=2;round++){
  send({type:'prompt',id:`round-${round}`,message:'Delegate exactly one original reviewer, fresh context, model openai/gpt-6.1-sol, async:false. Its task: read discount.js, explain the percentage bug and give the correct result for total=100 and percent=20; no edits or further delegation. Integrate its report into a short answer. This is the entire authorized user task, not a progress checkpoint. Do not use slash commands.'});
  await waitForEnd(round);assert.equal(cards,round,'Root agent must declare completion using its tool, without a manual command');
 }
 assert.equal(finishCalls,2);assert.equal(max,1);
 const all=records(),ready=all.filter(r=>r.state==='ready');assert.equal(ready.length,2);assert.equal(new Set(ready.map(r=>r.sessionId)).size,2);assert.equal(new Set(ready.map(r=>r.pane.pane_id)).size,2);
 for(const r of ready){assert.equal(r.invocation.agent,'reviewer');assert.throws(()=>process.kill(r.pid,0),{code:'ESRCH'});assert.equal(existsSync(r.descriptorPath),false);}
 const captures=readFileSync(instances+'.captures','utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
 assert.ok(captures.length>0,'native child captures were received');
 const logs=readFileSync(join(dir,'stdout.jsonl'),'utf8');assert.ok(logs.includes('openai/gpt-6.1-sol'));const launches=logs.trim().split('\n').map(JSON.parse).filter(v=>v.type==='tool_execution_start'&&v.toolName==='subagent'&&v.args?.agent);
 assert.equal(launches.length,2);for(const {args} of launches){assert.equal(args.agent,'reviewer');assert.equal(args.model,'openai/gpt-6.1-sol');}assert.match(outputs.join('\n'),/80/);
 assert.equal(completedResults.length,2);
 for(const result of completedResults){
  assert.equal(result.exitCode,0);assert.match(result.model,/^openai\/gpt-6\.1-sol(?::[a-z]+)?$/u);
  assert.match(readFileSync(result.artifactPaths.outputPath,'utf8'),/80/);
  const messages=readFileSync(result.artifactPaths.transcriptPath,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.role==='assistant');
  assert.ok(messages.length>0,'actual child assistant messages were recorded');
  for(const {message} of messages){assert.equal(message.provider,'openai');assert.equal(message.model,'gpt-6.1-sol');}
  mkdirSync(join(dir,'artifacts'),{recursive:true});
  for(const name of ['outputPath','metadataPath','transcriptPath'])copyFileSync(result.artifactPaths[name],join(dir,'artifacts',`${result.index}-${result.artifactPaths[name].split('/').at(-1)}`));
 }
 const state=JSON.parse(readFileSync(join(registry,'root.json'),'utf8'));assert.equal(state.mode,'disabled');assert.equal(state.phase,'finished');
 const count=all.length;
 send({type:'prompt',id:'disabled-check',message:'Try to delegate one reviewer on openai/gpt-6.1-sol, async:false. If mode is disabled, report that refusal and stop; do not try another mode or model.'});
 await waitForEnd(3);assert.equal(records().length,count);assert.equal(cards,2);assert.ok(readFileSync(join(dir,'stdout.jsonl'),'utf8').includes('WORKBENCH MODE is disabled'));
 assert.deepEqual(inventory(),before);
 writeFileSync(join(dir,'PASS.json'),JSON.stringify({rounds:2,cards,finishCalls,ready,max,state,provider:'openai',model:'gpt-6.1-sol',captures:captures.length},null,2));
 console.log('PASS: real OpenAI gpt-6.1-sol original-role panes, root-model finish tool, Keep/fresh round, Disable/no next pane.');
}catch(e){writeFileSync(join(dir,'FAIL.txt'),e.stack??String(e));throw e;}
finally{clearInterval(monitor);clearTimeout(deadline);child.stdin.end();if(!exited)child.kill('SIGTERM');await exit;writeFileSync(join(dir,'after.json'),JSON.stringify(inventory()));}
