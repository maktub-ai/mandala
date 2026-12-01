import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {findCommand} from '../cli/commands.mjs';
import type {AgentMessage} from '../shared/agent-messages';
import type {Run} from '../shared/tasks';
import type {CollaborationHandoff} from '../shared/collaboration-handoff';
import {DomainError} from '../shared/workspace-contracts';
import type {CodexClient,CodexOptions} from '../server/codex';
import {readConfig,writeConfig} from '../server/config';
import {ensureMandalaConversation} from '../server/mandala';
import {createSessionManager} from '../server/sessions';
import {openStore} from '../server/store';
import {businessCliContext} from './business-cli-context';
import {ensureConfiguredMandala} from './configured-mandala';

type NativeTurn={options:CodexOptions;thread:string;turnId:string;token:string;text:string;stopping?:boolean};
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
async function setup(prepare?:(entry:NativeTurn)=>Promise<void>,native?:{
 probe:(thread:string,turn?:string)=>Promise<void>;interrupt:(entry:NativeTurn,thread:string,turn:string)=>void;
 releaseBackground?:(thread:string,turn:string)=>Promise<void>;
}){
 const home=await mkdtemp(join(tmpdir(),'mandala-handoff-flow-')),store=openStore(home);
 const first=await ensureConfiguredMandala(home);
 await writeConfig(home,{...first.config,agents:[...first.config.agents,...['a','b'].map(id=>({
  id,name:id.toUpperCase(),instructions:'Check the request',defaultCli:'codex' as const,models:{},skills:[],mcp:[],
 }))]},first.revision);
 const entries:NativeTurn[]=[];
 const factory=async(options:CodexOptions):Promise<CodexClient>=>{
  const entry:NativeTurn={options,thread:'native-'+entries.length,turnId:'turn-'+entries.length,token:'',text:''};
  entries.push(entry);
  const bind=(instructions?:string)=>{entry.token=businessCliContext(instructions).token;};
  return {getStatus:async()=>({status:'ready',version:'fixture'}),listModels:async()=>[],
   startThread:async input=>{bind(input.instructions);return entry.thread;},
   resumeThread:async(id,_model,instructions)=>{entry.thread=id;bind(instructions);},
   prepareTurn:prepare?()=>prepare(entry):undefined,startTurn:async(_id,text)=>{entry.text=text;return entry.turnId;},
   assertReloadable:async(thread:string,turn?:string)=>native?.probe(thread,turn),
   ...(native?.releaseBackground?{releaseTurnBackground:native.releaseBackground}:{}),
   interrupt:async(thread,turn)=>{entry.stopping=true;native?.interrupt(entry,thread,turn);},replyApproval(){},close(){}};
 };
 const manager=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await manager.close();store.close();await rm(home,{recursive:true,force:true});});
 const main=ensureMandalaConversation(store,(await readConfig(home)).config);
 const finish=(entry:NativeTurn,status='completed')=>entry.options.onEvent({method:'turn/completed',params:{threadId:entry.thread,turn:{id:entry.turnId,status}}});
 const started=(entry:NativeTurn)=>entry.options.onEvent({method:'turn/started',params:{threadId:entry.thread,turn:{id:entry.turnId}}});
 return {home,manager,store,main,entries,finish,started,factory};
}
it.each(['message','execution'] as const)('waits through restart for the interrupted %s background commands before B receives one assignment',async kind=>{
 let worker:NativeTurn|undefined,background:'busy'|'unreachable'|'idle'='busy';
 const probes:string[][]=[],interrupts:string[][]=[];
 const {home,manager,store,main,entries,finish,started,factory}=await setup(undefined,{
  async probe(thread,turn){
   if(thread!==worker?.thread)return;
   probes.push([thread,turn??'']);
   if(background!=='idle')throw new DomainError(background==='busy'?'native_background_active':'native_background_check_failed',409,'Background command state');
  },
  interrupt(entry,thread,turn){
   interrupts.push([thread,turn]);
   entry.options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});
  },
 });
 const brief='Verify the revised invoice',criteria=[{id:'check',text:brief,checkRef:null}];
 await manager.send(main.id,'Let A check the invoice');
 const token=entries[0].token;
 let id:string,address:{messageId:string}|{executionId:string};
 if(kind==='message'){
  const message=await manager.callBoundTool(token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:brief,policy:'notify'},'ask') as AgentMessage;
  id=message.id;address={messageId:id};
 }else{
  const task=await manager.callBoundTool(token,'mandala_create',{goal:brief,criteria,projectId:null},'task') as {id:string};
  const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:task.id,targetAgentId:'a',projectId:null,request:brief,criteria},'assign') as Run;
  id=run.executionId;address={executionId:id};
 }
 await expect.poll(()=>entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))?.text).toContain(brief);
 worker=entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))!;
 started(worker);finish(entries[0]);
 await manager.send(main.id,'Give the invoice check to B');
 const mainTurn=entries.filter(e=>e.thread===entries[0].thread).at(-1)!;
 const receipt=await manager.callBoundTool(mainTurn.token,'mandala_reassign',{...address,targetAgentId:'b',projectId:null,correction:'Include sales tax'},'redirect') as CollaborationHandoff;
 expect(receipt.phase).toBe('stopping');
 expect(interrupts).toEqual([[worker.thread,worker.turnId]]);expect(probes).toContainEqual([worker.thread,worker.turnId]);
 expect(store.listConversations().filter(c=>c.agentId==='b')).toHaveLength(0);
 await manager.close();
 const reopened=openStore(home),recovered=createSessionManager(reopened,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await recovered.close();reopened.close();});
 background='unreachable';
 expect(await recovered.releaseCollaboration(kind,id)).toBe('waiting');
 expect(reopened.listConversations().filter(c=>c.agentId==='b')).toHaveLength(0);
 background='idle';await recovered.reconcileRuns('local');
 expect(reopened.database.prepare('SELECT stage FROM collaboration_handoffs WHERE id=?').get(receipt.id)?.stage).toBe('transferred');
 await expect.poll(()=>entries.filter(e=>e.text.includes(brief)&&e.text.includes('Include sales tax'))).toHaveLength(1);
 expect(probes.every(([thread,turn])=>thread===worker!.thread&&turn===worker!.turnId)).toBe(true);
 expect(interrupts).toHaveLength(1);
});
it('targets the acknowledged native turn when its provider omits the started notification',async()=>{
 const interrupts:string[][]=[];
 const {manager,main,entries,finish}=await setup(undefined,{probe:async()=>{},interrupt(entry,thread,turn){
  interrupts.push([thread,turn]);entry.options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});
 }});
 await manager.send(main.id,'Ask A to check the approval');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Check the approval',policy:'notify'},'ask') as AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('running');
 const worker=entries.find(e=>e.text.includes('Check the approval'))!;finish(entries[0]);
 expect(await manager.releaseCollaboration('message',message.id)).toBe('released');
 expect(interrupts).toEqual([[worker.thread,worker.turnId]]);
});
it.each([true,false])('reopens the exact background stop intent only if the old turn was interrupted by withdrawal (was running=%s)',async wasRunning=>{
 let busy=true;
 const attempts:string[][]=[],interrupts:string[][]=[],probes:string[][]=[];
 const {manager,main,entries,finish,home,factory}=await setup(undefined,{
  async probe(thread,turn){if(!turn)return;probes.push([thread,turn]);if(busy)throw Error('Still running');},
  async releaseBackground(thread,turn){attempts.push([thread,turn]);if(busy)throw Error('Termination unconfirmed');},
  interrupt(entry,thread,turn){interrupts.push([thread,turn]);entry.options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});},
 });
 await manager.send(main.id,'Ask A to review the test report');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Check this report',policy:'notify'},'ask') as AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('running');
 const worker=entries.find(e=>e.text.includes('Check this report'))!,expected=[worker.thread,worker.turnId];
 if(!wasRunning)finish(worker);
 finish(entries[0]);
 expect(await manager.releaseCollaboration('message',message.id)).toBe('waiting');
 expect(interrupts).toEqual(wasRunning?[expected]:[]);
 expect(attempts).toEqual(wasRunning?[expected]:[]);
 await manager.close();
 const reopened=openStore(home),recovered=createSessionManager(reopened,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await recovered.close();reopened.close();});
 busy=false;
 expect(await recovered.releaseCollaboration('message',message.id)).toBe('released');
 expect(attempts).toEqual(wasRunning?[expected,expected]:[]);
 if(!wasRunning)expect(probes).toEqual([expected,expected]);
});
it('moves only the addressed inquiry from A to B after A acknowledges the stop, and delivers the original brief and correction to B',async()=>{
 const {manager,store,main,entries,finish,started}=await setup();
 const brief='核对移动端结算价格',correction='请 B 负责，并覆盖新客折扣';
 await manager.send(main.id,'请 A 核对移动端结算价格');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:brief,policy:'notify'},'first') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(brief))?.text).toContain(brief);
 const a=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(brief))!;started(a);finish(entries[0]);
 await manager.send(main.id,'刚才给错人了，应该给 B，并覆盖新客折扣');
 const mainTurn=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 const args={messageId:message.id,targetAgentId:'b',projectId:null,correction};
 const transfer=manager.callBoundTool(mainTurn.token,'mandala_reassign',args,'redirect');
 await expect.poll(()=>a.stopping).toBe(true);
 expect(store.listConversations().filter(chat=>chat.agentId==='b')).toHaveLength(0);
 finish(a,'interrupted');
 const receipt=await transfer as CollaborationHandoff;
 expect(receipt).toMatchObject({phase:'transferred',from:{conversationId:message.targetConversationId},to:{agentId:'b'}});
 expect(await manager.callBoundTool(mainTurn.token,'mandala_reassign',args,'retry')).toMatchObject({id:receipt.id});
 await expect.poll(()=>entries.some(e=>e.text.includes(brief)&&e.text.includes(correction)&&e.thread!==mainTurn.thread)).toBe(true);
 expect(store.listConversations().filter(chat=>chat.agentId==='b')).toHaveLength(1);
 expect(manager.getAgentMessage(message.id).replyState).toBe('parked');
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toEqual([]);
 expect(findCommand('mandala reassign')?.boundTool).toBe('mandala_reassign');
 expect(findCommand('mandala withdraw')?.boundTool).toBe('mandala_withdraw');
});
it('reassigns a tracked execution in its original Task and keeps the completed evidence in A’s history',async()=>{
 const {manager,store,main,entries,finish}=await setup();
 const root={userId:store.ownerUserId},criteria=[{id:'observable',text:'Return the reproduction result',checkRef:null}];
 await manager.send(main.id,'请 A 跟进支付回调，提交可复查结果');
 const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'支付回调',criteria,projectId:null},'goal') as {id:string};
 const first=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'a',projectId:null,request:'复核支付回调',criteria},'assign') as Run;
 await expect.poll(()=>entries.find(e=>e.thread!==entries[0].thread&&e.text.includes('复核支付回调'))?.text).toContain('复核支付回调');
 const a=entries.find(e=>e.thread!==entries[0].thread&&e.text.includes('复核支付回调'))!;
 a.options.onEvent({method:'item/completed',params:{threadId:a.thread,turnId:a.turnId,item:{type:'agentMessage',id:'result',phase:'final_answer',text:'已记录复核证据'}}});
 finish(a);finish(entries[0]);
 await expect.poll(()=>manager.taskService.getRun(root,first.id).state).toBe('succeeded');
 await manager.send(main.id,'这项工作接下来交给 B，把移动端纳入范围');
 const current=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 const result=await manager.callBoundTool(current.token,'mandala_reassign',{executionId:first.executionId,targetAgentId:'b',projectId:null,correction:'把移动端纳入范围'},'redirect-task') as CollaborationHandoff;
 expect(result).toMatchObject({phase:'transferred',previousCompleted:true,to:{agentId:'b'}});
 const executions=manager.taskService.listExecutions(root,goal.id),old=executions.find(e=>e.id===first.executionId)!,next=executions.find(e=>e.agentId==='b')!;
 expect(next).toMatchObject({taskId:goal.id,conversationId:result.to?.conversationId,criteria});
 expect(old.supersededByExecutionId).toBe(next.id);
 expect(manager.taskService.listTasks(root)).toHaveLength(1);
 expect(store.listEvents(old.conversationId,0).some(e=>JSON.stringify(e.data).includes('已记录复核证据'))).toBe(true);
 expect(next.request).toContain('复核支付回调');expect(next.request).toContain('把移动端纳入范围');
});
it('preserves A when B is unavailable and denies a specialist the main chat’s withdrawal capability',async()=>{
 const {manager,store,main,entries,finish}=await setup();
 await manager.send(main.id,'请 A 核对网费');
 const original=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'核对网费'},'charge') as AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(original.id).state).toBe('running');
 const a=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes('核对网费'))!;
 await expect(manager.callBoundTool(a.token,'mandala_withdraw',{messageId:original.id},'impersonation')).rejects.toMatchObject({status:403});
 finish(entries[0]);await manager.send(main.id,'应该让另外一位同事核对');
 const current=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 await expect(manager.callBoundTool(current.token,'mandala_reassign',{messageId:original.id,targetAgentId:'unavailable',projectId:null,correction:'请复核'},'mistake')).rejects.toMatchObject({status:403});
 expect(a.stopping).toBeUndefined();expect(manager.getAgentMessage(original.id).state).toBe('running');
 expect(store.listConversations()).toHaveLength(2);
});
it.each(['message','execution'] as const)('rechecks the original Project before B receives a queued %s in a different Project',async(kind)=>{
 let hold=false,held:NativeTurn|undefined,release:()=>void=()=>{};
 const {home,store,manager,main,entries,finish}=await setup(async entry=>{
  if(hold){held=entry;await new Promise<void>(resolve=>{release=resolve;});}
 });
 const config=await readConfig(home);
 const projects=await Promise.all(['original','destination'].map(async id=>{
  const cwd=join(home,id);await mkdir(cwd);
  return {id,name:id,cwd,agentIds:id==='original'?['a','b']:['b'],resources:[],mcp:[],skills:[]};
 }));
 await writeConfig(home,{...config.config,projects},config.revision);
 await manager.send(main.id,'请 A 检查原项目需求');
 const token=entries[0].token,criteria=[{id:'ok',text:'Report findings',checkRef:null}],brief='Original project brief';
 let address:{messageId:string}|{executionId:string};
 if(kind==='message'){
  const first=await manager.callBoundTool(token,'message_ask',{targetAgentId:'a',targetProjectId:'original',text:brief,policy:'notify'},'first') as AgentMessage;
  address={messageId:first.id};
 }else{
  const task=await manager.callBoundTool(token,'mandala_create',{goal:brief,criteria,projectId:'original'},'goal') as {id:string};
  const first=await manager.callBoundTool(token,'mandala_delegate',{taskId:task.id,targetAgentId:'a',projectId:'original',request:brief,criteria},'first') as Run;
  address={executionId:first.executionId};
 }
 await expect.poll(()=>entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))?.text).toContain(brief);
 finish(entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))!);finish(entries[0]);
 await manager.send(main.id,'请 B 在目标项目接手');hold=true;
 try{
  const current=entries.filter(e=>e.thread===entries[0].thread).at(-1)!;
  const receipt=await manager.callBoundTool(current.token,'mandala_reassign',{...address,targetAgentId:'b',projectId:'destination',correction:'Use B’s directory'},'correct') as CollaborationHandoff;
  expect(receipt.phase).toBe('transferred');await expect.poll(()=>Boolean(held)).toBe(true);
  const latest=await readConfig(home);
  await writeConfig(home,{...latest.config,projects:latest.config.projects.map(p=>p.id==='original'?{...p,agentIds:['a']}:p)},latest.revision);
  hold=false;release();
  await expect.poll(()=>store.listEvents(receipt.to!.conversationId!,0).some(event=>event.kind==='error')||!!held?.text).toBe(true);
  expect(held?.text).toBe('');
 }finally{hold=false;release();}
});
