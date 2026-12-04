import {ensureConfiguredMandala} from './configured-mandala';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from '../server/store';
import {readConfig,writeConfig,validateConfig} from '../server/config';
import {ensureMandalaConversation} from '../server/mandala';
import {createSessionManager} from '../server/sessions';
import {turnContextBlock} from '../server/conversation-context';
import {createConversationProgress} from '../server/conversation-progress';
import type {CodexClient,CodexOptions} from '../server/codex';
import {DomainError} from '../shared/workspace-contracts';
import {businessCliContext} from './business-cli-context';
import {createTaskScheduler} from '../server/task-scheduler';
import {createAgentMessages} from '../server/agent-messages';
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const c of cleanup.splice(0).reverse())await c();vi.unstubAllEnvs();});
const criteria=[{id:'ok',text:'Deliver answer',checkRef:null}];
// In this fixture a fresh human turn may carry only this public roster, including after revocation.
const publicWorkerTurn=(request:string)=>request+turnContextBlock(['MANDALA_TEAM_JSON:\n'+JSON.stringify({
 agents:[{id:'worker',name:'Worker',routingRemit:null,projects:[]}],eligibleCount:1,truncated:false,
})]);
it('replaces only the named delegated execution once and preserves the logical goal and sibling',async()=>{
 const {manager,chat,entries,finish,store,home}=await setup(1),owner={userId:store.ownerUserId};
 const current=await readConfig(home);
 await writeConfig(home,{...current.config,agents:[...current.config.agents,{...current.config.agents.find(agent=>agent.id==='worker')!,id:'replacement',name:'Replacement'}]},current.revision);
 await manager.send(chat.id,'Coordinate this work');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'One shared goal',criteria,projectId:null},'create') as {id:string};
 const delegate=(request:string)=>manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request,criteria},request) as Promise<import('../shared/tasks').Run>;
 const sibling=await delegate('Keep working');
 await expect.poll(()=>manager.taskService.getRunControl(owner,sibling.id).state).toBe('running');
 const withdrawn=await delegate('Transfer this work');
 expect(manager.taskService.getRunControl(owner,withdrawn.id).state).toBe('queued');
 expect(await manager.releaseCollaboration('execution',withdrawn.executionId)).toBe('released');
 expect(manager.taskService.getRunControl(owner,withdrawn.id).state).toBe('interrupted');
 expect(manager.taskService.getRunControl(owner,sibling.id).state).toBe('running');
 const transfer=(key:string,validate?:()=>void)=>manager.transferExecution(withdrawn.executionId,'replacement',null,'Continue this work',key,validate);
 await expect(transfer('do-not-dispatch',()=>{throw new Error('origin revoked');})).rejects.toThrow('origin revoked');
 await expect(transfer(manager.taskService.getExecution(owner,sibling.executionId).commandKey!)).rejects.toMatchObject({code:'idempotency_conflict'});
 expect(manager.taskService.getTask(owner,goal.id).executions).toHaveLength(2);
 const [replacement,repeated]=await Promise.all([transfer('durable-handoff'),transfer('durable-handoff')]);
 expect(repeated).toEqual(replacement);
 expect(await transfer('durable-handoff')).toEqual(replacement);
 await expect(manager.transferExecution(withdrawn.executionId,'worker',null,'Changed request','durable-handoff')).rejects.toMatchObject({code:'idempotency_conflict'});
 expect(manager.taskService.getExecution(owner,withdrawn.executionId).supersededByExecutionId).toBe(replacement.executionId);
 expect(manager.taskService.getExecution(owner,replacement.executionId)).toMatchObject({taskId:goal.id,agentId:'replacement',request:'Continue this work',criteria,conversationId:replacement.conversationId});
 expect(manager.taskService.getTask(owner,goal.id).executions).toHaveLength(3);
 expect(manager.taskService.getRunControl(owner,sibling.id).state).toBe('running');
 expect(manager.taskService.listReceipts(owner,goal.id).find(receipt=>receipt.sourceRunId===withdrawn.id)?.deliveryState).toBe('parked');
 finish(entries[0]);
});

it('splits a queued report batch on withdrawal and leaves the completed deliveries in their own histories',async()=>{
 const {manager,chat,entries,finish,store}=await setup(),owner={userId:store.ownerUserId};
 await manager.send(chat.id,'Coordinate');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Check the answers',criteria,projectId:null},'goal') as {id:string};
 const delegate=(request:string)=>manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request,criteria},request) as Promise<import('../shared/tasks').Run>;
 const first=await delegate('Withdraw this report'),second=await delegate('Keep that report');
 for(const run of [first,second]){
  await expect.poll(()=>manager.taskService.getRunControl(owner,run.id).state).toBe('running');
  const c=store.getConversation(run.routing!.executionConversationId)!,entry=entries.find(value=>value.native===c.nativeId)!;
  entry.options.onEvent({method:'item/completed',params:{threadId:c.nativeId,turnId:c.turnId,item:{id:'final',type:'agentMessage',phase:'final_answer',text:run===first?'Original report':'Independent report'}}});
  finish(entry);
 }
 const receipts=manager.taskService.listReceipts(owner,goal.id),scheduler=createTaskScheduler(store,manager.taskService,{principal:owner});
 const batch=scheduler.enqueueReceiptInput(chat.id,receipts)!;
 expect(await manager.releaseCollaboration('execution',first.executionId)).toBe('released');
 const inputs=manager.listUserInputs(chat.id);
 expect(inputs.find(input=>input.id===batch.id)?.state).toBe('cancelled');
 const kept=inputs.filter(input=>input.state==='queued'&&input.source?.kind==='coordination');
 expect(kept).toHaveLength(1);expect(kept[0].text).toContain('Independent report');expect(kept[0].text).not.toContain('Original report');
 expect(manager.taskService.getRun(owner,first.id)).toMatchObject({state:'succeeded',summary:'Original report'});
 finish(entries[0]);
});

it('keeps a locally abandoned native task from transferring until its exact identity is proven terminal',async()=>{
 const {manager,chat,entries,store,home,factory}=await setup(),owner={userId:store.ownerUserId};
 await manager.send(chat.id,'Coordinate');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Finish the audit',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Audit this',criteria},'start') as import('../shared/tasks').Run;
 await expect.poll(()=>manager.taskService.getRunControl(owner,run.id).state).toBe('running');
 const native=manager.taskService.getRunControl(owner,run.id);
 entries[1].options.onExit('transport lost');
 manager.taskService.abandonUnknown(owner,run.id,manager.taskService.getTask(owner,goal.id).revision);
 expect(await manager.releaseCollaboration('execution',run.executionId)).toBe('waiting');
 await expect(manager.transferExecution(run.executionId,'worker',null,'Resume the audit','replace')).rejects.toMatchObject({code:'execution_active'});
 expect(manager.taskService.getTask(owner,goal.id).executions).toHaveLength(1);
 await manager.close();
 const recovered=createSessionManager(store,async()=>(await readConfig(home)).config,async options=>({...await factory(options),inspectInvocation:async identity=>
   identity.runId===run.id&&identity.nativeSessionId===native.nativeSessionId&&identity.nativeTurnId===native.nativeTurnId?'failed':'unknown'}),undefined,home);
 cleanup.push(()=>recovered.close());
 expect(await recovered.releaseCollaboration('execution',run.executionId)).toBe('released');
 const next=await recovered.transferExecution(run.executionId,'worker',null,'Resume the audit','replace');
 expect(recovered.taskService.getExecution(owner,run.executionId).supersededByExecutionId).toBe(next.executionId);
});

it('preserves a native completion that wins a targeted task stop and parks that execution receipt',async()=>{
 const {manager,chat,entries,finish,started,store}=await setup(),owner={userId:store.ownerUserId};
 await manager.send(chat.id,'Coordinate');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Write the report',criteria,projectId:null},'goal') as {id:string};
 const old=await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Write it',criteria},'start') as import('../shared/tasks').Run;
 await expect.poll(()=>manager.taskService.getRunControl(owner,old.id).state).toBe('running');
 const entry=entries[1];started(entry);entry.onInterrupt=()=>{
  entry.options.onEvent({method:'item/completed',params:{threadId:entry.native,turnId:entry.native+'-turn-1',item:{id:'final',type:'agentMessage',phase:'final_answer',text:'Finished before the interrupt'}}});
  finish(entry);
 };
 expect(await manager.releaseCollaboration('execution',old.executionId)).toBe('released');
 expect(manager.taskService.getRun(owner,old.id)).toMatchObject({state:'succeeded',summary:'Finished before the interrupt'});
 expect(manager.taskService.listReceipts(owner,goal.id)).toMatchObject([{sourceRunId:old.id,summary:'Finished before the interrupt',deliveryState:'parked'}]);
 finish(entries[0]);await new Promise(resolve=>setImmediate(resolve));
 expect(manager.listUserInputs(chat.id).filter(input=>input.source?.kind==='coordination')).toEqual([]);
});

async function setup(limit?:number, prepare?:()=>Promise<void>,stage:'resume'|'turn'='turn',skillOptions?:Parameters<typeof createSessionManager>[8]){
 const home=await mkdtemp(join(tmpdir(),'mandala-execution-')),store=openStore(home),first=await ensureConfiguredMandala(home);
 await writeConfig(home,{...first.config,agents:[...first.config.agents,{id:'worker',name:'Worker',instructions:'Execute',defaultCli:'codex',models:{},mcp:[],skills:[],...(limit?{maxParallel:limit}:{})}]},first.revision);
 const entries:{options:CodexOptions;token:string;native:string;turn:number;cwd:string;instructions:string;input:string;reloadError?:Error;closed?:boolean;onInterrupt?:()=>void}[]=[];
 const factory=async(options:CodexOptions):Promise<CodexClient>=>{const entry:typeof entries[number]={options,token:'',native:'native-'+entries.length,turn:0,cwd:options.cwd,instructions:'',input:''};entries.push(entry);return {inspectContext:async()=>({settled:!entry.reloadError}),compactThread:async()=> 'completed',assertReloadable:async()=>{if(entry.reloadError)throw entry.reloadError;},getStatus:async()=>({status:'ready',version:'fixture'}),listModels:async()=>[],startThread:async p=>{entry.instructions=p.instructions;entry.token=businessCliContext(p.instructions).token;return entry.native;},resumeThread:async(_id,_m,instructions)=>{if(stage==='resume')await prepare?.();entry.native=_id;entry.turn=Math.max(...entries.filter(e=>e!==entry&&e.native===_id).map(e=>e.turn),0);entry.instructions=instructions??'';entry.token=businessCliContext(instructions).token;},prepareTurn:stage==='turn'?prepare:undefined,startTurn:async(_id,text)=>{entry.input=text;return entry.native+'-turn-'+(++entry.turn);},interrupt:async()=>entry.onInterrupt?.(),replyApproval(){},close(){entry.closed=true;}};};
 const manager=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home,undefined,undefined,undefined,skillOptions);
 cleanup.push(async()=>{await manager.close();store.close();await rm(home,{recursive:true,force:true});});
 const chat=ensureMandalaConversation(store,(await readConfig(home)).config);
 const finish=(entry=entries[0],status='completed')=>entry.options.onEvent({method:'turn/completed',params:{threadId:entry.native,turn:{id:entry.native+'-turn-'+entry.turn,status}}});
 const started=(entry=entries[0])=>entry.options.onEvent({method:'turn/started',params:{threadId:entry.native,turn:{id:entry.native+'-turn-'+entry.turn}}});
 return {home,store,manager,chat,entries,finish,started,factory};
}
it('recovers a primary-chat input shut down before native binding and delivers the next interjection once',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 const old=manager.enqueueUserInput(chat.id,'Old question','old');
 // The service closed during preparation, after logging the input but before binding its native invocation.
 store.database.prepare("UPDATE task_user_inputs SET state='unknown' WHERE id=?").run(old.id);
 store.database.prepare("INSERT INTO task_native_uncertainty VALUES ('input',?,?)").run(old.id,chat.id);
 store.appendEvent(chat.id,'user',{queuedInputId:old.id,invocationId:'old-run',runId:'old-run',text:'Old question'});
 store.appendEvent(chat.id,'error',{runId:'old-run',code:'service_closed'});
 store.updateConversation(chat.id,{status:'unconfirmed'});
 await manager.reconcileRuns('local');
 expect(manager.listUserInputs(chat.id).find(item=>item.id===old.id)?.state).toBe('cancelled');
 const next=manager.interject(chat.id,'Current question','current');
 await expect.poll(()=>store.listEvents(chat.id,0).filter(e=>e.kind==='user'&&(e.data as any).queuedInputId===next.id)).toHaveLength(1);
 await expect.poll(()=>entries.at(-1)?.input).toContain('Current question');
 finish(entries.at(-1)!);
 expect(store.listEvents(chat.id,0).filter(e=>e.kind==='user'&&(e.data as any).queuedInputId===old.id)).toHaveLength(1);
});
it('honors an explicit stop while a main chat correction waits for its predecessor',async()=>{
 const {manager,chat,entries,started,finish}=await setup();
 await manager.send(chat.id,'First');const first=entries[0];started(first);
 let stopped!:()=>void;first.onInterrupt=()=>{stopped=()=>finish(first,'interrupted');};
 const input=manager.interject(chat.id,'Wait for my correction','correct');
 await expect.poll(()=>typeof stopped).toBe('function');
 const stop=manager.stop(chat.id,manager.executionId(chat.id));stopped();
 expect(await stop).toBe(true);
 await new Promise<void>(resolve=>setImmediate(resolve));
 expect(manager.listUserInputs(chat.id).find(i=>i.id===input.id)?.state).toBe('queued');
 expect(entries[0].input).toBe(publicWorkerTurn('First'));
});
it('accepts a main chat correction immediately and continues once after the foreground turn settles',async()=>{
 const {manager,chat,entries,started,finish,store}=await setup();
 await manager.send(chat.id,'Use yesterday');const original=entries[0];started(original);
 let acknowledge!:()=>void;
 original.onInterrupt=()=>{acknowledge=()=>finish(original,'interrupted');};
 const input=manager.interject(chat.id,'Use today','correction');
 expect(input.state).toBe('queued');
 expect(manager.interject(chat.id,'Use today','correction').id).toBe(input.id);
 await expect.poll(()=>typeof acknowledge).toBe('function');acknowledge();
 await expect.poll(()=>entries.at(-1)?.input).toContain('Use today');
 expect(store.listEvents(chat.id,0).filter(e=>e.kind==='user'&&(e.data as any).text==='Use today')).toHaveLength(1);
 expect(store.listEvents(chat.id,0).some(e=>e.kind==='status'&&(e.data as any).userStopped)).toBe(true);
 finish(entries.at(-1)!);
});
it('waits for the interrupted Codex thread before sending the selected input once',async()=>{
 const {manager,store,chat,entries,finish,started}=await setup();
 const unrelated=await manager.create('','worker');
 await manager.send(chat.id,'Original turn');
 await manager.send(unrelated.id,'Unrelated work');
 const [previous,worker]=entries;
 started(previous);
 const older=manager.enqueueUserInput(chat.id,'Older draft','older');
 const executionId=manager.executionId(chat.id)!;
 previous.onInterrupt=()=>finish(previous,'interrupted');
 previous.reloadError=new DomainError('native_background_active',409,'Background still active');

 await expect(manager.interruptAndSend(chat.id,'Stale request','stale','stale-execution')).rejects.toMatchObject({code:'execution_changed'});
 expect(manager.listUserInputs(chat.id).map(input=>input.id)).toEqual([older.id]);
 expect(store.getConversation(chat.id)?.status).toBe('running');
 const selected=await manager.interruptAndSend(chat.id,'Send after the interrupt','selected',executionId);
 await expect(manager.interruptAndSend(chat.id,selected.text,'selected',executionId)).resolves.toMatchObject({id:selected.id,state:'queued'});
 await expect(manager.interruptAndSend(chat.id,'Other interruption','other',executionId)).rejects.toMatchObject({code:'conversation_busy'});
 expect(manager.listUserInputs(chat.id).find(input=>input.id===selected.id)).toMatchObject({state:'queued',waitingReason:'background'});
 expect(store.listEvents(chat.id,0).filter(event=>event.kind==='user')).toHaveLength(1);
 expect(previous.closed).toBeFalsy();
 expect(worker.closed).toBeFalsy();

 previous.reloadError=new DomainError('native_background_check_failed',409,'Background status unavailable');
 await new Promise(resolve=>setTimeout(resolve,1000));
 expect(entries).toHaveLength(2);
 previous.reloadError=undefined;
 await expect.poll(()=>entries.filter(entry=>entry.native===previous.native).at(-1)?.input,{timeout:4000}).toContain(selected.text);
 const resumed=entries.filter(entry=>entry.native===previous.native).at(-1)!;
 await expect(manager.interruptAndSend(chat.id,selected.text,'selected',executionId)).resolves.toMatchObject({id:selected.id,state:'running'});
 expect(resumed.turn).toBe(2);
 expect(store.listEvents(chat.id,0).filter(event=>event.kind==='user'&&(event.data as {queuedInputId?:string}).queuedInputId===selected.id)).toHaveLength(1);
 expect(manager.listUserInputs(chat.id).find(input=>input.id===older.id)?.state).toBe('queued');
 expect(store.getConversation(unrelated.id)?.status).toBe('running');
 expect(worker.closed).toBeFalsy();
 finish(resumed);
 finish(worker);
});
it('does not send a cancelled input when the interrupted thread becomes available',async()=>{
 const {manager,chat,entries,finish,started}=await setup();
 await manager.send(chat.id,'Original turn');
 const previous=entries[0],selected=manager.enqueueUserInput(chat.id,'Cancel before dispatch','cancel');
 started(previous);
 previous.onInterrupt=()=>finish(previous,'interrupted');
 previous.reloadError=new DomainError('native_background_active',409,'Background still active');
 await manager.sendQueuedInput(chat.id,selected.id,manager.executionId(chat.id));
 manager.cancelUserInput(selected.id);
 previous.reloadError=undefined;
 await new Promise(resolve=>setTimeout(resolve,1000));
 expect(manager.listUserInputs(chat.id).find(input=>input.id===selected.id)?.state).toBe('cancelled');
 expect(entries).toHaveLength(1);
 expect(previous.closed).toBeFalsy();
});
it('validates positive safe per-Agent limits and accepts legacy absence',async()=>{
 const {home}=await setup(),{config}=await readConfig(home);
 expect(()=>validateConfig(config)).not.toThrow();
 for(const maxParallel of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1])expect(()=>validateConfig({...config,agents:config.agents.map(a=>a.id==='worker'?{...a,maxParallel}:a)})).toThrow();
});
it('queues racing direct sends at the per-Agent limit and releases the oldest pending work',async()=>{
 const {manager,store,entries,finish}=await setup(1);
 const chats=await Promise.all([1,2,3].map(()=>manager.create('','worker')));
 await Promise.all(chats.map(c=>manager.send(c.id,'Work')));
 expect(entries).toHaveLength(1);
 expect(store.database.prepare("SELECT id FROM task_user_inputs WHERE state='queued'").all()).toHaveLength(2);
 finish();await expect.poll(()=>entries.length).toBe(2);
 finish(entries[1]);await expect.poll(()=>entries.length).toBe(3);
});
it('defaults to three per-Agent background executions and excludes main conversation',async()=>{
 const {manager,chat,entries}=await setup();
 await manager.send(chat.id,'Coordinate');
 const chats=await Promise.all([1,2,3,4].map(()=>manager.create('','worker')));
 await Promise.all(chats.map(c=>manager.send(c.id,'Work')));
 expect(entries).toHaveLength(4);
});
it('merges notify receipts into a durable nonhuman main input without changing goal assignee',async()=>{
 const {manager,chat,entries,finish,store}=await setup();await manager.send(chat.id,'Coordinate');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'child') as import('../shared/tasks').Run;
 await expect.poll(()=>entries.length).toBe(2);finish(entries[1]);finish(entries[0]);
 await expect.poll(()=>manager.listUserInputs(chat.id).find(i=>i.source?.kind==='coordination')?.state).toBe('running');
 await expect.poll(()=>manager.taskService.listReceipts({userId:store.ownerUserId},run.taskId)[0].deliveryState).toBe('consumed');
 const input=manager.listUserInputs(chat.id).find(i=>i.source?.kind==='coordination');expect(input?.state).toBe('running');
 expect(store.listEvents(chat.id,0).filter(e=>e.kind==='user').at(-1)?.data).toMatchObject({source:{kind:'coordination'}});
 await expect(manager.callBoundTool(entries.at(-1)!.token,'mandala_configure',{change:{kind:'agent',action:'archive',id:'worker'},mode:'direct'},'deny')).rejects.toMatchObject({code:'human_request_required'});
 expect(manager.taskService.getTask({userId:store.ownerUserId},goal.id).assigneeAgentId).toBeNull();
 const accepted=await manager.callBoundTool(entries.at(-1)!.token,'task_mark_completed',{taskId:goal.id,expectedRevision:manager.taskService.getTask({userId:store.ownerUserId},goal.id).revision},'accept');expect(accepted).toMatchObject({state:'completed',assigneeAgentId:null});
 expect(manager.taskService.listRuns({userId:store.ownerUserId},goal.id).some(run=>run.routing?.executionConversationId===chat.id)).toBe(false);
});
it.each(['ready','source-blocked','output-blocked','recovered'] as const)('reports the exact delegated delivery to Mandala once (%s)',async mode=>{
 const {manager,chat,entries,finish,store,home,factory}=await setup(),root={userId:store.ownerUserId};
 let active=manager;
 const {createAssets}=await import('../server/assets'),{createAssetFiles}=await import('../server/asset-files');
 const files=createAssetFiles(home),assets=createAssets(store,files);
 const {createHttpServer}=await import('../server/http');
 const http=createHttpServer({requireIdentity:false,home,store,manager});
 await new Promise<void>(resolve=>http.listen(0,'127.0.0.1',resolve));
 cleanup.push(async()=>{http.closeAllConnections();await new Promise<void>(resolve=>http.close(()=>resolve()));});
 const api='http://127.0.0.1:'+(http.address() as {port:number}).port+'/api';
 const source=(mode==='source-blocked'||mode==='recovered')?await (async()=>{
  await writeFile(join(home,'input.txt'),'Protected input');
  const stage=await files.stageFiles(root,null,[{allowedRoot:home,relativePath:'input.txt',manifestPath:'input.txt'}]);
  const item=assets.importAsset(root,{kind:'file',title:'Source',agentId:'worker',submissionId:stage.submissionId},'source');
  assets.bind(root,{ownerType:'agent',ownerId:'worker',assetId:item.asset.id,versionPolicy:'latest'});
  return item;
 })():null;
 await manager.send(chat.id,'Coordinate');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Review deployment',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'worker') as import('../shared/tasks').Run;
 await expect.poll(()=>entries.length).toBe(2);
 const outputRoot=join(home,'outputs',run.id);
 await writeFile(join(outputRoot,'report.txt'),'Deployment report with two findings');
 const output=await manager.callBoundTool(entries[1].token,'artifact_publish',{title:'Delivery',files:[{path:'report.txt'}]},'publish') as {asset:import('../shared/assets').Asset;version:import('../shared/assets').AssetVersion};
 const ref={assetId:output.asset.id,versionId:output.version.id};
 const restricted=mode==='output-blocked'?assets.setAccess(root,output.asset.id,{mode:'owner'},output.asset.revision):
  mode==='recovered'&&source?assets.setLifecycle(root,source.asset.id,'retracted',source.asset.revision):source?.asset;
 entries[1].options.onEvent({method:'item/completed',params:{threadId:entries[1].native,turnId:entries[1].native+'-turn-1',item:{id:'answer',type:'agentMessage',phase:'final_answer',text:'Two deployment findings'}}});
 finish(entries[1]);finish(entries[0]);
 const receipt=()=>active.taskService.listReceipts(root,goal.id)[0];
 if(restricted){
  const parked=()=>store.database.prepare('SELECT id,claim_error,created_at FROM task_receipts WHERE source_run_id=?').get(run.id);
  await expect.poll(()=>parked()?.claim_error).toBe('forbidden');
  expect(manager.listUserInputs(chat.id).filter(input=>input.source?.kind==='coordination')).toEqual([]);
  const results=await (await fetch(api+'/conversations/'+chat.id+'/results')).json();
  expect(results).toContainEqual(expect.objectContaining({id:parked()?.id,reportAccessBlocked:true}));
  const policy={mode:'selected' as const,agentIds:['worker',chat.agentId]};
  if(mode==='recovered'){
   // Older runtimes retained a link to a cancelled, provably unsubmitted automatic input.
   const oldId='legacy-retired-input',receiptId=parked()!.id as string;
   expect(results.find((item:{id:string})=>item.id===receiptId)).toMatchObject({summary:'',artifactCount:0});
   expect(results.find((item:{id:string})=>item.id===receiptId)).not.toHaveProperty('conversationId');
   store.transaction(()=>{
    store.database.prepare("INSERT INTO task_user_inputs(id,owner_user_id,conversation_id,text,command_key,state,created_at,source) VALUES (?,?,?,?,?,'cancelled',?,?)").run(oldId,root.userId,chat.id,'Old queued report','receipts:'+receiptId,parked()!.created_at,JSON.stringify({kind:'coordination',receiptIds:[receiptId]}));
    store.database.prepare('INSERT INTO task_receipt_inputs VALUES (?,?)').run(receiptId,oldId);
    store.enqueueOutbox({type:'task.receipt_input_recovered',aggregateId:oldId,aggregateRevision:1,causationId:oldId,payload:{inputId:oldId,retired:[{id:receiptId,reason:'forbidden'}]}});
   });
   await manager.close();
   const restored=assets.setLifecycle(root,restricted.id,'active',restricted.revision);
   assets.setAccess(root,restricted.id,policy,restored.revision);
   active=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);
   cleanup.push(()=>active.close());
   await active.reconcileRuns('local');
  }else{
   const grant=await fetch(api+'/v2/assets/'+restricted.id+'/access',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:restricted.revision,policy})});
   expect(grant.status).toBe(200);
  }
 }
 await expect.poll(()=>receipt()?.deliveryState,{timeout:4000}).toBe('consumed');
 const inputs=active.listUserInputs(chat.id).filter(input=>input.source?.kind==='coordination'&&input.state!=='cancelled');
 expect(inputs).toHaveLength(1);
 expect(inputs[0].source).toEqual({kind:'coordination',receiptIds:[receipt().id]});
 expect(inputs[0].text).toContain('Two deployment findings');
 expect(receipt().artifactVersions).toEqual([ref]);
 expect(active.taskService.listRuns(root,goal.id).map(item=>item.id)).toEqual([run.id]);
 await expect(active.callBoundTool(entries.at(-1)!.token,'artifact_read',{...ref,fileId:'0'},'read-delivery')).resolves.toMatchObject({text:'Deployment report with two findings'});
});

it('rebuilds revoked receipt history before reporting a different authorized delivery',async()=>{
 const {manager,chat,entries,finish,store,home}=await setup(),root={userId:store.ownerUserId};
 const {createAssets}=await import('../server/assets'),{createAssetFiles}=await import('../server/asset-files');
 const assets=createAssets(store,createAssetFiles(home));
 await manager.send(chat.id,'Coordinate');
 const receipts: {taskId:string;asset:import('../shared/assets').Asset}[]=[];
 for(const label of ['OLD_FINDING','NEW_FINDING']){
  const token=entries[0].token,goal=await manager.callBoundTool(token,'mandala_create',{goal:label,criteria,projectId:null},'goal-'+label) as {id:string};
  const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:label,criteria},'delegate-'+label) as import('../shared/tasks').Run;
  const execution=()=>entries.find(entry=>entry.native===store.getConversation(run.routing!.executionConversationId)?.nativeId);
  await expect.poll(()=>execution()?.turn).toBe(1);
  const worker=execution()!;
  await writeFile(join(home,'outputs',run.id,'report.txt'),label);
  const output=await manager.callBoundTool(worker.token,'artifact_publish',{title:label,files:[{path:'report.txt'}]},'publish') as {asset:import('../shared/assets').Asset};
  const asset=label==='NEW_FINDING'?assets.setAccess(root,output.asset.id,{mode:'owner'},output.asset.revision):output.asset;
  receipts.push({taskId:goal.id,asset});
  worker.options.onEvent({method:'item/completed',params:{threadId:worker.native,turnId:worker.native+'-turn-1',item:{id:'answer',type:'agentMessage',phase:'final_answer',text:label}}});
  finish(worker);
 }
 finish(entries[0]);
 const receipt=(index:number)=>manager.taskService.listReceipts(root,receipts[index].taskId)[0];
 await expect.poll(()=>receipt(0)?.deliveryState).toBe('consumed');
 await expect.poll(()=>receipt(1)?.claimError).toBe('forbidden');
 finish(entries.at(-1));
 await expect.poll(()=>store.getConversation(chat.id)?.status).toBe('idle');
 assets.setAccess(root,receipts[0].asset.id,{mode:'owner'},receipts[0].asset.revision);
 assets.setAccess(root,receipts[1].asset.id,{mode:'selected',agentIds:['worker',chat.agentId]},receipts[1].asset.revision);
 manager.wakeBlockedReceiptReports();
 await expect.poll(()=>receipt(1)?.deliveryState).toBe('consumed');
 const response=entries.at(-1)!;
 expect(response.input).toContain('NEW_FINDING');
 expect(response.input+' '+response.instructions).not.toContain('OLD_FINDING');
 expect(store.listEvents(chat.id,0).some(event=>event.kind==='metadata'&&(event.data as {nativeContextReset?:unknown}).nativeContextReset)).toBe(true);
});

it('self work runs in an independent managed workspace while main remains responsive',async()=>{
 const {manager,chat,entries,store}=await setup();await manager.send(chat.id,'Coordinate');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:chat.agentId,projectId:null,request:'Deliver',criteria},'self') as import('../shared/tasks').Run;
 await expect.poll(()=>entries.length).toBe(2);expect(entries[1].cwd).not.toBe(entries[0].cwd);expect(entries[1].cwd.startsWith(entries[0].cwd+'/')).toBe(false);
 expect(store.getConversation(run.routing!.executionConversationId)).toMatchObject({purpose:'mandala-background',projectId:'',agentId:chat.agentId});
});
it('limits Mandala background work without consuming a slot in the primary chat',async()=>{
 const {manager,home,chat,entries,finish,store}=await setup();const {updateMandalaSettings}=await import('../server/config');
 const cfg=await readConfig(home);await updateMandalaSettings(home,{name:'Mandala',soul:'',cli:'codex',maxParallel:1},cfg.revision);
 await manager.send(chat.id,'Coordinate');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 for(let i=0;i<2;i++)await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:chat.agentId,projectId:null,request:'Work '+i,criteria},'child'+i);
 await expect.poll(()=>store.database.prepare("SELECT COUNT(*) n FROM task_runs WHERE state='running'").get()?.n).toBe(1);
 expect(entries).toHaveLength(2);finish(entries[1]);await expect.poll(()=>entries.length).toBe(3);
 expect(store.getConversation(chat.id)?.status).toBe('running');
});
it('stopping main preserves child work and parks delivery until genuine human continuation',async()=>{
 const {manager,chat,entries,finish,store}=await setup();await manager.send(chat.id,'Coordinate');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'child') as import('../shared/tasks').Run;
 await expect.poll(()=>entries.length).toBe(2);
 const stopping=manager.stop(chat.id);entries[0].options.onEvent({method:'turn/completed',params:{threadId:entries[0].native,turn:{id:entries[0].native+'-turn-1',status:'interrupted'}}});await stopping;
 expect(manager.taskService.getRun({userId:store.ownerUserId},run.id).state).toBe('running');
 finish(entries[1]);await new Promise<void>(r=>setImmediate(r));
 expect(entries.reduce((n,e)=>n+e.turn,0)).toBe(2);
 expect(manager.taskService.getTask({userId:store.ownerUserId},goal.id)).toMatchObject({state:'waiting',waitingReason:'delivery_missing',completion:null});
 await manager.continue(chat.id,'Review the result');finish(entries.filter(e=>e.native===store.getConversation(chat.id)!.nativeId).at(-1));
 await expect.poll(()=>manager.taskService.listReceipts({userId:store.ownerUserId},run.taskId)[0].deliveryState,{timeout:5000}).toBe('consumed');
});
it('cancels all executions of an owned task while leaving unrelated tasks unchanged',async()=>{
 const {manager,chat,entries,store}=await setup();await manager.send(chat.id,'Coordinate');const token=entries[0].token,root={userId:store.ownerUserId};
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const runs=[];for(let i=0;i<2;i++)runs.push(await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver'+i,criteria},'execution'+i) as import('../shared/tasks').Run);
 const unrelated=manager.taskService.createTask(root,{goal:'Unrelated',assigneeAgentId:'worker'},'unrelated');
 const cancelling=manager.stopDurableTask(goal.id,manager.taskService.getTask(root,goal.id).revision,true);
 for(const entry of entries.slice(1))entry.options.onEvent({method:'turn/completed',params:{threadId:entry.native,turn:{id:entry.native+'-turn-'+entry.turn,status:'interrupted'}}});
 await cancelling;expect(manager.taskService.getTask(root,goal.id).state).toBe('cancelled');
 for(const run of runs)expect(manager.taskService.getRun(root,run.id).state).toBe('interrupted');
 expect(manager.taskService.getTask(root,unrelated.id).state).toBe('todo');
});
it('system backgrounds use the configurable total rather than a hidden per-Agent three',async()=>{
 const {manager,home,chat,entries,store}=await setup(1);const {updateMandalaSettings}=await import('../server/config');const cfg=await readConfig(home);
 await updateMandalaSettings(home,{name:'Mandala',soul:'',cli:'codex',maxParallel:4},cfg.revision);
 const backgrounds=await Promise.all([1,2,3,4].map(()=>manager.create('',chat.agentId)));
 await Promise.all(backgrounds.map(c=>manager.send(c.id,'Independent work')));expect(entries).toHaveLength(4);
 const workers=await Promise.all([1,2].map(()=>manager.create('','worker')));await Promise.all(workers.map(c=>manager.send(c.id,'Unrelated user work')));
 expect(entries).toHaveLength(5);expect(store.database.prepare("SELECT id FROM task_user_inputs WHERE state='queued'").all()).toHaveLength(1);
});
it('unknown native occupancy retains capacity after process recovery',async()=>{
 const {manager,home,store,factory}=await setup(1);const first=await manager.create('','worker');await manager.send(first.id,'Uncertain work');await manager.close();
 const recovered=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);cleanup.push(()=>recovered.close());
 await recovered.reconcileRuns('local');const next=await recovered.create('','worker');await recovered.send(next.id,'Wait for certainty');
 expect(store.getConversation(first.id)?.status).toBe('unconfirmed');
 expect(recovered.listUserInputs(next.id).some(input=>input.state==='queued')).toBe(true);
 expect(store.getConversation(next.id)?.status).toBe('idle');
});
it('takeover counts existing execution without preemption or reassignment',async()=>{
 const {manager,chat,home,store,entries}=await setup();const {updateMandalaSettings}=await import('../server/config'),cfg=await readConfig(home);await updateMandalaSettings(home,{name:'Mandala',soul:'',cli:'codex',maxParallel:1},cfg.revision);
 const root={userId:store.ownerUserId},existing=manager.taskService.createTask(root,{goal:'Existing',assigneeAgentId:'worker'},'existing');const active=await manager.startDurableTask(existing.id,existing.revision,'start');
 await expect.poll(()=>manager.taskService.getRun(root,active.id).state).toBe('running');await manager.send(chat.id,'Take over');
 const token=entries.at(-1)!.token;await manager.callBoundTool(token,'mandala_takeover',{taskId:existing.id,expectedRevision:manager.taskService.getTask(root,existing.id).revision,criteria},'take');
 const child=await manager.callBoundTool(token,'mandala_delegate',{taskId:existing.id,targetAgentId:chat.agentId,projectId:null,request:'Self work',criteria},'child') as import('../shared/tasks').Run;
 await new Promise<void>(r=>setImmediate(r));expect(manager.taskService.getRun(root,active.id).state).toBe('running');expect(manager.taskService.getRun(root,child.id).state).toBe('queued');expect(manager.taskService.getTask(root,existing.id).assigneeAgentId).toBe('worker');
});
it.each(['direct','queued'] as const)('revoked receipt history remains denied while safe %s human work continues',async mode=>{
 const {manager,chat,entries,finish,store,home,factory}=await setup();await manager.send(chat.id,'Coordinate');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'child') as import('../shared/tasks').Run;
 await expect.poll(()=>entries[1]?.turn).toBe(1);
 const {writeFile}=await import('node:fs/promises');await writeFile(join(home,'outputs',run.id,'result.txt'),'private result');
 const published=await manager.callBoundTool(entries[1].token,'artifact_publish',{title:'Output',files:[{path:'result.txt'}]},'publish') as {asset:{id:string}};
 const {createAssets}=await import('../server/assets'),{createAssetFiles}=await import('../server/asset-files');const assets=createAssets(store,createAssetFiles(home)),root={userId:store.ownerUserId};
 assets.setAccess(root,published.asset.id,{mode:'selected',agentIds:['worker',chat.agentId]},assets.getAuthorizedAsset(root,published.asset.id).revision);
 finish(entries[1]);finish(entries[0]);
 await expect.poll(()=>manager.taskService.listReceipts(root,run.taskId)[0]?.deliveryState).toBe('consumed');
 assets.setAccess(root,published.asset.id,{mode:'owner'},assets.getAuthorizedAsset(root,published.asset.id).revision);
 await expect(manager.callBoundTool(entries.at(-1)!.token,'conversation_history',{conversationId:chat.id},'history')).rejects.toMatchObject({status:403});
 store.appendEvent(chat.id,'text',{text:'DERIVED_PRIVATE_TEXT',itemId:'private-answer',phase:'final_answer'});
 const oldNative=store.getConversation(chat.id)!.nativeId,oldEvents=store.listEvents(chat.id,0).length;
 if(mode==='queued'){
  manager.enqueueUserInput(chat.id,'Start fresh with a public question','fresh-human');
  expect(store.getConversation(chat.id)!.nativeId).toBe(oldNative);
  expect(store.listEvents(chat.id,0).some(e=>(e.data as {nativeContextReset?:unknown}).nativeContextReset)).toBe(false);
  const previous=entries.at(-1)!;const {DomainError}=await import('../shared/workspace-contracts');
  previous.reloadError=new DomainError('native_background_active',409,'Background still active');finish(previous);
  await expect.poll(()=>store.listOutbox(0).some(e=>e.type==='task.execution_error'),{timeout:5000}).toBe(true);
  const queued=manager.listUserInputs(chat.id).find(i=>i.commandKey==='fresh-human')!;
  expect(queued.state).toBe('queued');expect(previous.closed).not.toBe(true);expect(store.getConversation(chat.id)!.nativeId).toBe(oldNative);
  previous.reloadError=undefined;
  await manager.sendQueuedInput(chat.id,queued.id);
  expect(entries.at(-1)!.turn).toBe(1);
 }else{
  const previous=entries.at(-1)!;finish(previous);
  const {DomainError}=await import('../shared/workspace-contracts');
  previous.reloadError=new DomainError('native_background_active',409,'Background still active');
  await expect(manager.send(chat.id,'Wait for background')).rejects.toMatchObject({code:'native_background_active'});
  expect(previous.closed).not.toBe(true);expect(store.getConversation(chat.id)!.nativeId).toBe(oldNative);
  previous.reloadError=undefined;
  store.database.prepare("INSERT INTO task_native_uncertainty VALUES ('input','uncertain-old',?)").run(chat.id);
  await expect(manager.send(chat.id,'Wait for certainty')).rejects.toMatchObject({code:'native_context_busy'});
  expect(store.database.prepare("SELECT claim_id FROM task_native_uncertainty WHERE claim_id='uncertain-old'").get()).toBeTruthy();
  expect(previous.closed).not.toBe(true);
  store.database.prepare("DELETE FROM task_native_uncertainty WHERE claim_id='uncertain-old'").run();
  await manager.send(chat.id,'Start fresh with a public question');
 }

 expect(store.getConversation(chat.id)!.nativeId).not.toBe(oldNative);
 expect(entries.at(-1)!.input).toBe(publicWorkerTurn('Start fresh with a public question'));
 expect(entries.at(-1)!.instructions).not.toContain('private result');
 expect(entries.at(-1)!.instructions).not.toContain(published.asset.id);
 expect(store.listEvents(chat.id,0).length).toBeGreaterThan(oldEvents);
 expect(store.listEvents(chat.id,0).some(e=>e.kind==='metadata'&&(e.data as {nativeContextReset?:unknown}).nativeContextReset)).toBe(true);
 expect(manager.coordination.ownership(goal.id)?.conversationId).toBe(chat.id);
 await expect(manager.callBoundTool(entries.at(-1)!.token,'conversation_history',{conversationId:chat.id},'history-again')).rejects.toMatchObject({status:403});
 const {createMessageReference}=await import('../server/composer-references');
 const oldReply=store.listEvents(chat.id,0).find(e=>e.kind==='text'&&(e.data as {text?:string}).text==='DERIVED_PRIVATE_TEXT')!;
 await expect(createMessageReference({home,store,manager,config:(await readConfig(home)).config,principal:root,conversationId:chat.id},{sourceConversationId:chat.id,eventId:oldReply.id,text:'DERIVED_PRIVATE_TEXT'})).rejects.toMatchObject({status:403});

 finish(entries.at(-1));await manager.close();
 const recovered=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);cleanup.push(()=>recovered.close());
 // Restart resumes only the replacement native context.
 const replacement=store.getConversation(chat.id)!.nativeId;
 await recovered.send(chat.id,'Resume safe context');expect(entries.at(-1)!.native).toBe(replacement);finish(entries.at(-1));
 // A later runtime rebuild must honor the persisted cutoff, including after restart.
 store.updateConversation(chat.id,{nativeId:null,continuityPending:true});
 await recovered.send(chat.id,'Another public question');
 expect(entries.at(-1)!.input).not.toContain('DERIVED_PRIVATE_TEXT');
 expect(entries.at(-1)!.input).not.toContain('private result');
 expect(entries.at(-1)!.native).not.toBe(oldNative);finish(entries.at(-1));
 const {saveAttachment,loadAttachments}=await import('../server/attachments');
 const fresh=await saveAttachment(home,chat.id,'fresh.txt',Buffer.from('current authorized content'));
 await recovered.send(chat.id,'Use this new file',await loadAttachments(home,chat.id,[fresh.id]));
 expect(entries.at(-1)!.input).toContain('fresh.txt');
 expect(entries.at(-1)!.instructions).not.toContain(published.asset.id);

 const coordinator=entries.at(-1)!;
 const nextGoal=await recovered.callBoundTool(coordinator.token,'mandala_create',{goal:'New public goal',criteria,projectId:null},'new-goal') as {id:string};
 const nextRun=await recovered.callBoundTool(coordinator.token,'mandala_delegate',{taskId:nextGoal.id,targetAgentId:'worker',projectId:null,request:'Public follow-up',criteria},'new-child') as import('../shared/tasks').Run;
 await expect.poll(()=>recovered.taskService.getRun(root,nextRun.id).state).toBe('running');
 const worker=entries.at(-1)!;
 expect(worker.input).toContain('Public follow-up');
 expect(worker.input).not.toContain('DERIVED_PRIVATE_TEXT');
 finish(worker);finish(coordinator);
 await expect.poll(()=>recovered.taskService.listReceipts(root,nextGoal.id)[0]?.deliveryState).toBe('consumed');
 expect(recovered.coordination.ownership(nextGoal.id)?.conversationId).toBe(chat.id);
 expect(()=>assets.getAuthorizedAsset({...root,agentId:chat.agentId},published.asset.id)).toThrow('forbidden');
 await expect(recovered.callBoundTool(entries.at(-1)!.token,'conversation_history',{conversationId:chat.id},'after-delegation')).rejects.toMatchObject({status:403});
});
it('lowering an Agent limit preserves active work and delays new admission until below capacity',async()=>{
 const {manager,home,entries,finish,store}=await setup(2);const chats=await Promise.all([1,2,3].map(()=>manager.create('','worker')));
 await Promise.all(chats.slice(0,2).map(c=>manager.send(c.id,'Active')));
 const cfg=await readConfig(home);await writeConfig(home,{...cfg.config,agents:cfg.config.agents.map(a=>a.id==='worker'?{...a,maxParallel:1}:a)},cfg.revision);
 await manager.send(chats[2].id,'Wait');expect(entries).toHaveLength(2);expect(chats.slice(0,2).every(c=>store.getConversation(c.id)?.status==='running')).toBe(true);
 finish(entries[0]);await new Promise<void>(resolve=>setImmediate(resolve));expect(manager.listUserInputs(chats[2].id)[0].state).toBe('queued');
 finish(entries[1]);await expect.poll(()=>entries.length).toBe(3);
});
it('background delegation reports to stable main, merges child receipts, and never starts a parent Run',async()=>{
 const {manager,chat,entries,store,finish}=await setup();await manager.send(chat.id,'Coordinate');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:chat.agentId,projectId:null,request:'Coordinate independent work',criteria},'self');
 await expect.poll(()=>entries[1]?.turn).toBe(1);
 const child=await manager.callBoundTool(entries[1].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'nested') as import('../shared/tasks').Run;
 expect(child.continuation?.conversationId).toBe(chat.id);
 await expect.poll(()=>entries[2]?.turn).toBe(1);finish(entries[2]);finish(entries[1]);finish(entries[0]);
 await expect.poll(()=>manager.taskService.listReceipts({userId:store.ownerUserId},child.taskId)[0]?.deliveryState,{timeout:5000}).toBe('consumed');
 const received=manager.listUserInputs(chat.id).find(input=>input.source?.kind==='coordination');expect(received?.source).toMatchObject({kind:'coordination',receiptIds:expect.arrayContaining([manager.taskService.listReceipts({userId:store.ownerUserId},child.taskId)[0].id])});
 expect(manager.taskService.listRuns({userId:store.ownerUserId},goal.id).some(run=>run.routing?.executionConversationId===chat.id)).toBe(false);
});

it.each(['resume','turn'] as const)('stopping an automatic receipt during %s preparation requeues the same claim behind pause',async stage=>{
 let blocked=false,entered=false,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const {manager,chat,entries,finish,store}=await setup(undefined,async()=>{if(blocked){entered=true;await gate;}},stage);
 await manager.send(chat.id,'Coordinate');const token=entries[0].token,root={userId:store.ownerUserId};
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'child') as import('../shared/tasks').Run;
 await expect.poll(()=>entries[1]?.turn).toBe(1);blocked=true;finish(entries[1]);finish(entries[0]);
 await expect.poll(()=>entered).toBe(true);
 const input=manager.listUserInputs(chat.id).find(i=>i.source?.kind==='coordination')!;
 expect(input.state).toBe('running');expect(await manager.stop(chat.id)).toBe(true);
 release();blocked=false;
 expect(manager.listUserInputs(chat.id).find(i=>i.id===input.id)?.state).toBe('queued');
 expect(manager.taskService.listReceipts(root,run.taskId)[0].deliveryState).not.toBe('consumed');
 await manager.continue(chat.id,'Please resume');finish(entries.at(-1));
 await expect.poll(()=>manager.taskService.listReceipts(root,run.taskId)[0].deliveryState,{timeout:5000}).toBe('consumed');
 expect(manager.listUserInputs(chat.id).filter(i=>i.source?.kind==='coordination')).toHaveLength(1);
});
it('replayed receipt after an earlier revocation reset remains tracked for a second revocation',async()=>{
 let blocked=false,entered=false,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const {manager,chat,entries,finish,store,home}=await setup(undefined,async()=>{if(blocked){entered=true;await gate;}});
 const root={userId:store.ownerUserId};await manager.send(chat.id,'Coordinate A and B');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Combined goal',criteria,projectId:null},'goal') as {id:string};
 const runs:import('../shared/tasks').Run[]=[];for(const label of ['A','B'])runs.push(await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver '+label,criteria},label) as import('../shared/tasks').Run);
 await expect.poll(()=>entries[2]?.turn).toBe(1);
 const {writeFile}=await import('node:fs/promises'),{createAssets}=await import('../server/assets'),{createAssetFiles}=await import('../server/asset-files');
 const assets=createAssets(store,createAssetFiles(home)),assetIds:string[]=[];
 for(let i=0;i<2;i++){
  await writeFile(join(home,'outputs',runs[i].id,'result.txt'),'private receipt '+i);
  const published=await manager.callBoundTool(entries[i+1].token,'artifact_publish',{title:'Output '+i,files:[{path:'result.txt'}]},'publish') as {asset:{id:string}};
  assetIds.push(published.asset.id);assets.setAccess(root,published.asset.id,{mode:'selected',agentIds:['worker',chat.agentId]},assets.getAuthorizedAsset(root,published.asset.id).revision);
 }
 finish(entries[1]);finish(entries[0]);
 await expect.poll(()=>manager.taskService.listReceipts(root,runs[0].taskId).find(receipt=>receipt.sourceRunId===runs[0].id)!?.deliveryState).toBe('consumed');
 const processingA=entries.at(-1)!;blocked=true;finish(entries[2]);finish(processingA);
 await expect.poll(()=>entered).toBe(true);
 const receiptB=manager.taskService.listReceipts(root,runs[1].taskId).find(receipt=>receipt.sourceRunId===runs[1].id)!;
 const inputB=manager.listUserInputs(chat.id).find(i=>i.source?.kind==='coordination'&&i.source.receiptIds.includes(receiptB.id))!;
 const originalB=store.listEvents(chat.id,0).find(e=>e.kind==='user'&&(e.data as {queuedInputId?:string}).queuedInputId===inputB.id)!;
 expect(await manager.stop(chat.id)).toBe(true);blocked=false;release();
 expect(manager.listUserInputs(chat.id).find(i=>i.id===inputB.id)?.state).toBe('queued');
 assets.setAccess(root,assetIds[0],{mode:'owner'},assets.getAuthorizedAsset(root,assetIds[0]).revision);
 await manager.continue(chat.id,'Continue with current authorized context');
 const {mandalaContextBoundary}=await import('../server/mandala');
 const firstBoundary=mandalaContextBoundary(store,chat.id),firstReplacement=store.getConversation(chat.id)!.nativeId;
 expect(firstBoundary).toBeGreaterThan(originalB.id);finish(entries.at(-1));
 await expect.poll(()=>manager.taskService.listReceipts(root,runs[1].taskId).find(receipt=>receipt.sourceRunId===runs[1].id)!.deliveryState,{timeout:5000}).toBe('consumed');
 expect(store.listEvents(chat.id,0).filter(e=>e.kind==='user'&&(e.data as {queuedInputId?:string}).queuedInputId===inputB.id)).toHaveLength(1);
 expect(store.listEvents(chat.id,firstBoundary).some(e=>e.kind==='metadata'&&(e.data as {receiptContext?:boolean;receiptIds?:string[]}).receiptContext&&(e.data as {receiptIds:string[]}).receiptIds.includes(receiptB.id))).toBe(true);
 await expect(manager.callBoundTool(entries.at(-1)!.token,'mandala_configure',{change:{kind:'agent',action:'archive',id:'worker'},mode:'direct'},'no-human-provenance')).rejects.toMatchObject({code:'human_request_required'});
 store.appendEvent(chat.id,'text',{text:'B_DERIVED_PRIVATE',itemId:'reply-B',phase:'final_answer'});finish(entries.at(-1));
 store.database.prepare("UPDATE events SET createdAt=? WHERE conversationId=? AND kind='user'").run(new Date(Date.now()-7*3600000).toISOString(),chat.id);
 await manager.maintainMandalaContext();
 expect(store.listEvents(chat.id,firstBoundary).some(e=>(e.data as any).contextMaintenance?.status==='completed')).toBe(true);
 expect(mandalaContextBoundary(store,chat.id)).toBe(firstBoundary);
 assets.setAccess(root,assetIds[1],{mode:'owner'},assets.getAuthorizedAsset(root,assetIds[1]).revision);
 await manager.send(chat.id,'A fresh public question');
 expect(store.getConversation(chat.id)!.nativeId).not.toBe(firstReplacement);
 expect(mandalaContextBoundary(store,chat.id)).toBeGreaterThan(firstBoundary);
 expect(entries.at(-1)!.input).toBe(publicWorkerTurn('A fresh public question'));
 expect(entries.at(-1)!.instructions).not.toContain(assetIds[1]);
 await expect(manager.callBoundTool(entries.at(-1)!.token,'conversation_history',{conversationId:chat.id},'denied-old')).rejects.toMatchObject({status:403});
});

it('scheduled owned business goals use independent main backgrounds and stable receipts without rebinding the goal',async()=>{
 const {createAutomations}=await import('../server/automations');
 const {manager,chat,entries,finish,store,home}=await setup();
 await mkdir(join(home,'business'));const before=await readConfig(home);await writeConfig(home,{...before.config,projects:[{id:'business',name:'Business',cwd:join(home,'business'),agentIds:['worker'],resources:[],mcp:[],skills:[]}]},before.revision);
 await manager.send(chat.id,'Check this goal every five minutes');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Check state',criteria,projectId:'business'},'scheduled-goal') as {id:string};
 let now=new Date('2026-10-01T00:00:00Z');const service=createAutomations({home,store,manager,loadConfig:async()=>(await readConfig(home)).config,now:()=>now});cleanup.push(async()=>service.close());
 const body={goalId:goal.id,name:'Monitor',instructions:'Check state',projectId:'business',agentId:chat.agentId,cli:'codex',enabled:false,missedPolicy:'latest',overlapPolicy:'coalesce',schedule:{kind:'interval',minutes:5,anchor:now.toISOString()}};
 await expect(service.create({...body,taskId:goal.id})).rejects.toThrow('invalid automation binding');
 await expect(service.create({...body,conversationId:chat.id})).rejects.toThrow('invalid automation binding');
 const saved=await manager.callBoundTool(token,'automation_create',body,'schedule-owned') as import('../shared/automations').Automation;
 await manager.callBoundTool(token,'automation_update',{automationId:saved.id,expectedRevision:saved.revision,enabled:true},'enable-owned');
 now=new Date('2026-10-01T00:05:00Z');await service.tick();await expect.poll(()=>entries.length).toBe(2);
 const occurrence=(await service.list()).runs[0],run=manager.taskService.getRun({userId:store.ownerUserId},occurrence.runId!);
 expect(manager.taskService.getTask({userId:store.ownerUserId},goal.id)).toMatchObject({projectId:'business',assigneeAgentId:null});
 expect(manager.taskService.getTask({userId:store.ownerUserId},occurrence.taskId!)).toMatchObject({id:goal.id,projectId:'business'});
 expect(store.getConversation(run.routing!.executionConversationId)).toMatchObject({projectId:'business',purpose:'mandala-background'});
 expect(run.continuation).toMatchObject({taskId:goal.id,conversationId:chat.id,policy:'notify'});expect(entries[1].cwd).not.toBe(entries[0].cwd);
 await expect(manager.callBoundTool(entries[1].token,'automation_create',{...body,name:'Invented'},'invented')).rejects.toMatchObject({code:'human_request_required'});
 const current=(await service.list()).automations[0];await expect(manager.callBoundTool(entries[1].token,'automation_update',{automationId:current.id,expectedRevision:current.revision,schedule:{kind:'interval',minutes:1,anchor:now.toISOString()}},'expanded')).rejects.toMatchObject({code:'human_request_required'});
 finish(entries[1]);finish(entries[0]);await expect.poll(()=>manager.listUserInputs(chat.id).some(i=>i.source?.kind==='coordination')).toBe(true);
 const latest=manager.taskService.getTask({userId:store.ownerUserId},goal.id);await manager.stopDurableTask(goal.id,latest.revision,true);now=new Date('2026-10-01T00:10:00Z');await service.tick();expect((await service.list()).runs).toHaveLength(1);
});

it.each(['cancel','complete','epoch','access','artifact'] as const)('recovers the valid member of an unsubmitted receipt batch after %s changes during preparation',async change=>{
 let blocked=false,entered=false,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const {manager,chat,entries,finish,store,home}=await setup(undefined,async()=>{if(blocked){entered=true;await gate;}});
 const root={userId:store.ownerUserId};await manager.send(chat.id,'Coordinate two goals');
 const goals:string[]=[],runs:import('../shared/tasks').Run[]=[];
 for(const label of ['INVALID_MEMBER','VALID_MEMBER']){
  const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:label==='INVALID_MEMBER'?'Goal A':'Goal B',criteria,projectId:null},label) as {id:string};goals.push(goal.id);
  const child=manager.taskService.getTask(root,goal.id);
  runs.push(await manager.startDurableTask(child.id,child.revision,'start-'+label,undefined,{agentId:'worker',projectId:null,request:label,criteria,continuation:{taskId:goal.id,conversationId:chat.id,epoch:manager.taskService.getTask(root,goal.id).continuationEpoch,policy:'notify'},assertActive(){}}));
 }
 await expect.poll(()=>runs.every(run=>manager.taskService.getRun(root,run.id).state==='running')).toBe(true);
 const children=runs.map(run=>entries.find(entry=>entry.native===store.getConversation(run.routing!.executionConversationId)!.nativeId)!);
 const {createAssets}=await import('../server/assets'),{createAssetFiles}=await import('../server/asset-files'),{writeFile}=await import('node:fs/promises');
 const assets=createAssets(store,createAssetFiles(home)),versions:{assetId:string;versionId:string}[]=[];
 if(change==='artifact')for(let i=0;i<2;i++){
  await writeFile(join(home,'outputs',runs[i].id,'report.txt'),'PRIVATE_ARTIFACT_'+i);
  const output=await manager.callBoundTool(children[i].token,'artifact_publish',{title:'PRIVATE_ARTIFACT_'+i,files:[{path:'report.txt'}]},'publish') as {asset:{id:string};version:{id:string}};
  assets.setAccess(root,output.asset.id,{mode:'selected',agentIds:['worker',chat.agentId]},assets.getAuthorizedAsset(root,output.asset.id).revision);versions.push({assetId:output.asset.id,versionId:output.version.id});
 }
 for(const entry of children){entry.options.onEvent({method:'item/agentMessage/delta',params:{threadId:entry.native,turnId:entry.native+'-turn-1',itemId:'answer',delta:entry===children[0]?'INVALID_MEMBER':'VALID_MEMBER'}});finish(entry);}
 blocked=true;finish(entries[0]);await expect.poll(()=>entered).toBe(true);
 const original=manager.listUserInputs(chat.id).find(i=>i.source?.kind==='coordination')!;
 expect(original.source).toMatchObject({receiptIds:expect.any(Array)});expect(original.source!.kind==='coordination'&&original.source!.receiptIds).toHaveLength(2);
 const goal=manager.taskService.getTask(root,goals[0]);
 if(change==='cancel')await manager.stopDurableTask(goal.id,goal.revision,true);
 else if(change==='complete'||change==='epoch'){const review=manager.taskService.userCommand(root,goal.id,goal.revision,'complete'),done=manager.taskService.userCommand(root,goal.id,review.revision,'accept');if(change==='epoch')manager.taskService.userCommand(root,goal.id,done.revision,'reopen');}
 else if(change==='artifact')assets.setAccess(root,versions[0].assetId,{mode:'owner'},assets.getAuthorizedAsset(root,versions[0].assetId).revision);
 else {const task=manager.taskService.getTask(root,runs[0].taskId);store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',task.id);manager.taskService.updateTask(root,task.id,task.revision,{participantAgentIds:[]},'revoke');}
 blocked=false;release();
 await expect.poll(()=>manager.taskService.listReceipts(root,runs[1].taskId).find(receipt=>receipt.sourceRunId===runs[1].id)!.deliveryState,{timeout:5000}).toBe('consumed');
 const good=manager.taskService.listReceipts(root,runs[1].taskId).find(receipt=>receipt.sourceRunId===runs[1].id)!,bad=manager.taskService.listReceipts(root,runs[0].taskId).find(receipt=>receipt.sourceRunId===runs[0].id)!;
 expect(bad.deliveryState).toBe('parked');
 const replacement=manager.listUserInputs(chat.id).find(i=>i.id!==original.id&&i.source?.kind==='coordination')!;
 expect(replacement.source).toEqual({kind:'coordination',receiptIds:[good.id]});expect(replacement.text).not.toContain('INVALID_MEMBER');
 expect(entries.at(-1)!.input).toContain('VALID_MEMBER');expect(entries.at(-1)!.input).not.toContain('INVALID_MEMBER');
 const retired=store.database.prepare("SELECT id,data,superseded FROM events WHERE conversationId=? AND kind='user' AND json_extract(data,'$.queuedInputId')=?").get(chat.id,original.id)!;
 expect(retired.superseded).toBe(1);expect(String(retired.data)).toContain('INVALID_MEMBER');
 const {createMessageReference}=await import('../server/composer-references');
 await expect(createMessageReference({home,store,manager,config:(await readConfig(home)).config,principal:root,conversationId:chat.id},{sourceConversationId:chat.id,eventId:Number(retired.id),text:'INVALID_MEMBER'})).rejects.toThrow();
 if(change==='artifact'){
  expect(entries.filter(e=>e.cwd===entries[0].cwd).every(e=>!e.instructions.includes('PRIVATE_ARTIFACT_0')&&!e.instructions.includes(versions[0].assetId))).toBe(true);
  const invocation=store.listEvents(chat.id,0).filter(e=>e.kind==='metadata'&&(e.data as any).receiptContext).at(-1)!.data as {invocationId:string};
  await writeFile(join(home,'outputs','conversations',chat.id,invocation.invocationId,'combined.txt'),'Good result');
  const output=await manager.callBoundTool(entries.at(-1)!.token,'artifact_publish',{title:'Combined',files:[{path:'combined.txt'}]},'combined') as {version:{provenance:{sourceVersions:unknown[]}}};
  expect(output.version.provenance.sourceVersions).toContainEqual(versions[1]);expect(output.version.provenance.sourceVersions).not.toContainEqual(versions[0]);
 }

 await expect(manager.callBoundTool(entries.at(-1)!.token,'mandala_configure',{change:{kind:'agent',action:'archive',id:'worker'},mode:'direct'},'nonhuman')).rejects.toMatchObject({code:'human_request_required'});
 finish(entries.at(-1));store.updateConversation(chat.id,{nativeId:null,continuityPending:true});await manager.send(chat.id,'A public follow-up');
 expect(entries.at(-1)!.input).not.toContain('INVALID_MEMBER');
 expect(manager.listUserInputs(chat.id).filter(i=>i.source?.kind==='coordination')).toHaveLength(2);
});

it('versionless receipt revocation denies Skill evidence before and after safe main reset',async()=>{
 const {assertSkillEvidence}=await import('../server/skill-evidence');
 const {manager,chat,entries,finish,store,home}=await setup(undefined,undefined,'turn',{wikiGenerate:async(_config,prompt)=>{
  const input=JSON.parse(prompt.split('INPUT_JSON:\n')[1]);return JSON.stringify(input.mode==='capture'?{outcomes:[{text:'PRIVATE_DERIVED',eventIds:input.events.filter((e:any)=>e.kind==='reply'||e.kind==='tool').map((e:any)=>e.id)}]}:{pages:[{id:'policy',title:'Policy',body:'PRIVATE_DERIVED',links:[],claims:input.sources.map((source:any)=>({key:'policy',text:source.text,sourceId:source.id,quote:source.text}))}]});
 }}),root={userId:store.ownerUserId};
 const {legacyWiki}=await import('./legacy-wiki-fixture'),wiki=manager.knowledgeBase;
 const base=await legacyWiki(home,store,wiki,{name:'Reports',purpose:'Reports',maintainerAgentId:chat.agentId,automatic:false,reception:{enabled:true,agentId:chat.agentId}});
 await manager.send(chat.id,'Coordinate');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Goal',criteria,projectId:null},'goal') as {id:string};
 const child=manager.taskService.getTask(root,goal.id);
 const run=await manager.startDurableTask(child.id,child.revision,'start',undefined,{agentId:'worker',projectId:null,request:'Private report',criteria,continuation:{taskId:goal.id,conversationId:chat.id,epoch:manager.taskService.getTask(root,goal.id).continuationEpoch,policy:'notify'},assertActive(){}});
 await expect.poll(()=>entries[1]?.turn).toBe(1);finish(entries[1]);finish(entries[0]);
 await expect.poll(()=>manager.taskService.listReceipts(root,run.taskId)[0].deliveryState).toBe('consumed');
 const event=store.appendEvent(chat.id,'text',{text:'PRIVATE_DERIVED',itemId:'answer',phase:'final_answer'}),source={conversationId:chat.id,agentId:chat.agentId,projectId:'',eventIds:[event.id],method:'dialogue' as const,verification:'draft' as const},reader={...root,agentId:chat.agentId},config=(await readConfig(home)).config;
 expect(()=>assertSkillEvidence(store,source,chat.agentId,reader,config)).not.toThrow();
 store.appendEvent(chat.id,'tool',{method:'item/completed',params:{item:{type:'commandExecution',aggregatedOutput:'PRIVATE_DERIVED'}}});
 store.appendEvent(chat.id,'tool',{method:'item/completed',params:{item:{type:'agentMessage',text:'PRIVATE_DERIVED',phase:'final_answer'}}});
 finish(entries.at(-1));await wiki.reconcile();await wiki.drain();await wiki.refresh(root,base.id);await wiki.drain();
 const wikiVersion=wiki.get(root,base.id).headVersionId!;expect(wiki.readPage(reader,base.id,'policy',wikiVersion).markdown).toContain('PRIVATE_DERIVED');

 store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',child.id);
 const current=manager.taskService.getTask(root,child.id);manager.taskService.updateTask(root,child.id,current.revision,{participantAgentIds:[]},'revoke');
 expect(()=>manager.authorizeConversationReference(chat.id,chat.agentId)).toThrow();expect(()=>manager.authorizeConversationRead(chat.id)).not.toThrow();
 expect(()=>wiki.readPage(reader,base.id,'policy',wikiVersion)).toThrow();
 expect(()=>assertSkillEvidence(store,source,chat.agentId,reader,config)).toThrow();
 await manager.send(chat.id,'A public question');
 expect(entries.at(-1)!.input).toBe(publicWorkerTurn('A public question'));expect(()=>assertSkillEvidence(store,source,chat.agentId,reader,config)).toThrow();
 expect(()=>wiki.readPage(reader,base.id,'policy',wikiVersion)).toThrow();expect(wiki.search(reader,base.id,'PRIVATE_DERIVED')).toEqual([]);
 // Root readers still cannot launder an Agent-owned source through Skill evidence.
 expect(()=>assertSkillEvidence(store,source,chat.agentId,root,config)).toThrow();
});

it('managed Codex restart inspection and continuity use the same connection and host permission policy as execution',async()=>{
 const {manager,chat,home,entries,finish,store,factory}=await setup();
 vi.stubEnv('MANAGED_TEST_ROUTE','fixture-route');const initial=await readConfig(home);await writeConfig(home,{...initial.config,runtimeDefaults:{codex:{args:['--profile','global-profile'],fullAccess:true,approvalMode:'auto',env:{ROUTE:'${MANAGED_TEST_ROUTE}'}}}},initial.revision);
 await manager.send(chat.id,'Coordinate');expect(entries[0].options).toMatchObject({extraArgs:[],fullAccess:false,env:{ROUTE:'fixture-route'}});finish(entries[0]);
 await manager.close();
 const recovered=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);cleanup.push(()=>recovered.close());
 store.database.prepare("UPDATE events SET createdAt=? WHERE conversationId=? AND kind='user'").run(new Date(Date.now()-7*3600000).toISOString(),chat.id);
 await recovered.maintainMandalaContext();
 expect(entries.length).toBeGreaterThan(1);expect(entries.slice(1).every(entry=>entry.options.extraArgs?.length===0&&entry.options.fullAccess===false&&entry.options.env?.ROUTE==='fixture-route')).toBe(true);
 await recovered.send(chat.id,'Resume');expect(entries.at(-1)!.options).toMatchObject({extraArgs:[],fullAccess:false,env:{ROUTE:'fixture-route'}});
});


it('executes ordinary system Project chats and self delegation without membership',async()=>{
 const {manager,home,chat,entries,store,finish}=await setup();
 const cfg=await readConfig(home);await writeConfig(home,{...cfg.config,projects:[{id:'p',name:'Project',cwd:home,agentIds:['worker'],resources:[],mcp:[],skills:[]}]},cfg.revision);
 const ordinary=await manager.create('p',chat.agentId,'chosen-model');
 expect(ordinary).toMatchObject({projectId:'p',purpose:'mandala-background',model:'chosen-model',cwd:home});
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toEqual([]);
 await manager.send(ordinary.id,'Coordinate Project work');expect(entries[0].cwd).toBe(home);
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Project goal',criteria,projectId:'p'},'goal') as {id:string};
 expect(manager.taskService.getTask({userId:store.ownerUserId},goal.id)).toMatchObject({originConversationId:ordinary.id,conversationIds:[ordinary.id]});
 expect(manager.taskService.listRuns({userId:store.ownerUserId},goal.id)).toEqual([]);
 const run=await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:chat.agentId,projectId:'p',request:'Self work',criteria},'self') as import('../shared/tasks').Run;
 finish(entries[0]);await expect.poll(()=>entries.length).toBe(2);expect(entries[1].cwd).toBe(home);
 expect(run.continuation?.conversationId).toBe(ordinary.id);
 expect((await readConfig(home)).config.projects[0].agentIds).toEqual(['worker']);
});
it('global observation keeps task visibility without granting the system Agent repository labels',async()=>{
 const {home,manager,chat,entries,store}=await setup(),owner={userId:store.ownerUserId};
 const {config,revision}=await readConfig(home);
 await writeConfig(home,{...config,projects:[...config.projects,{id:'restricted',name:'Restricted',cwd:home,resources:[],mcp:[],skills:[],agentIds:['worker']}]},revision);
 const linked=store.createConversation({projectId:'',agentId:chat.agentId,attributedProjectId:'restricted',cli:'codex',model:null});
 const task=manager.taskService.createTask(owner,{goal:'Check inherited visibility'},'observation-scope');
 manager.taskService.attachExecution(owner,task.id,task.revision,linked.id,'observer-execution');
 expect(manager.taskService.getTask(owner,task.id).projectIds).toEqual(['restricted']);
 await manager.send(chat.id,'Observe');
 const summary=await manager.callBoundTool(entries[0].token,'task_read',{taskId:task.id},'observe-scope');
 expect(summary).toMatchObject({readOnly:true,id:task.id,projectIds:[]});
 expect(await manager.callBoundTool(entries[0].token,'task_list',{projectId:'restricted'},'filter-scope')).toEqual([]);
});
it('system task observation projects global state without task mutation, and Mandala reads any conversation',async()=>{
 const {manager,chat,entries,store}=await setup();const root={userId:store.ownerUserId};
 const foreign=manager.taskService.createTask(root,{goal:'Other Project work',projectId:'other',assigneeAgentId:'worker'},'foreign');
 const privateChat=await manager.create('','worker');store.appendEvent(privateChat.id,'text',{text:'PRIVATE HISTORY'});
 await manager.send(chat.id,'Observe');const token=entries[0].token;
 expect(await manager.callBoundTool(token,'task_list',{},'list')).toContainEqual(expect.objectContaining({id:foreign.id,goal:foreign.goal,readOnly:true}));
 const summary=await manager.callBoundTool(token,'task_read',{taskId:foreign.id},'read');expect(summary).toMatchObject({id:foreign.id,readOnly:true});expect(summary).not.toHaveProperty('completion');
 await expect(manager.callBoundTool(token,'task_update',{taskId:foreign.id,expectedRevision:1,goal:'steal'},'mutate')).rejects.toMatchObject({status:403});
 await expect(manager.callBoundTool(token,'task_start',{taskId:foreign.id,expectedRevision:1},'start')).rejects.toMatchObject({status:403});
 await expect(manager.callBoundTool(token,'task_cancel',{taskId:foreign.id,expectedRevision:1},'cancel')).rejects.toMatchObject({status:403});
 expect(JSON.stringify(await manager.callBoundTool(token,'conversation_read',{conversationId:privateChat.id},'history'))).toContain('PRIVATE HISTORY');
 await expect(manager.callBoundTool(token,'task_list',{agentId:chat.agentId},'forged')).rejects.toMatchObject({status:422});
 await manager.send(privateChat.id,'Observe');expect(await manager.callBoundTool(entries[1].token,'task_list',{},'ordinary')).toHaveLength(1);
 const unrelated=manager.taskService.createTask(root,{goal:'Unrelated',assigneeAgentId:'nobody'},'unrelated');
 await expect(manager.callBoundTool(entries[1].token,'task_read',{taskId:unrelated.id},'unrelated')).rejects.toMatchObject({status:403});
 expect(manager.taskService.getTask(root,foreign.id).participantAgentIds).toEqual([]);expect(manager.coordination.list()).toEqual([]);
});
it('rejects primary chat task association and execution even for its own assigned task',async()=>{
 const {manager,chat,store}=await setup();const root={userId:store.ownerUserId};
 const task=manager.taskService.createTask(root,{goal:'Own work',assigneeAgentId:chat.agentId},'own');
 expect(()=>manager.taskService.attachExecution(root,task.id,task.revision,chat.id,'attach')).toThrow('primary_conversation');
 await expect(manager.startDurableTask(task.id,task.revision,'start',chat.id)).rejects.toMatchObject({code:'primary_conversation'});
});

it('redacts protected global delivery summaries without changing file, detailed run or memory ACLs',async()=>{
 const {manager,chat,entries,store,home,finish}=await setup();const root={userId:store.ownerUserId};
 const task=manager.taskService.createTask(root,{goal:'Private delivery',assigneeAgentId:'worker'},'private');
 const run=await manager.startDurableTask(task.id,task.revision,'start');await expect.poll(()=>entries.length).toBe(1);
 const {writeFile}=await import('node:fs/promises');await writeFile(join(home,'outputs',run.id,'private.txt'),'PRIVATE BYTES');
 const output=await manager.callBoundTool(entries[0].token,'artifact_publish',{title:'Private',files:[{path:'private.txt'}]},'publish') as {asset:{id:string};version:{id:string}};
 const {createAssets}=await import('../server/assets'),{createAssetFiles}=await import('../server/asset-files');const assets=createAssets(store,createAssetFiles(home));
 assets.setAccess(root,output.asset.id,{mode:'owner'},assets.getAuthorizedAsset(root,output.asset.id).revision);
 // Frozen output and explicit report text, not raw native chat history.
 finish(entries[0]);await expect.poll(()=>manager.taskService.getRun(root,run.id).state).toBe('succeeded');
 store.database.prepare('UPDATE task_runs SET summary=? WHERE id=?').run('PRIVATE DELIVERY',run.id);
 store.database.prepare('UPDATE task_receipts SET summary=? WHERE source_run_id=?').run('PRIVATE RECEIPT',run.id);
 await manager.send(chat.id,'Observe');const token=entries[1].token;
 const observed=await manager.callBoundTool(token,'task_runs',{taskId:task.id},'runs') as Record<string,unknown>[];
 expect(observed[0]).toMatchObject({readOnly:true,id:run.id,state:'succeeded',summary:null,deliveries:[expect.objectContaining({summary:null})]});
 for(const field of ['contextSnapshotId','snapshot','nativeSessionId','nativeTurnId','routing','artifactVersions'])expect(observed[0]).not.toHaveProperty(field);
 expect(JSON.stringify(observed)).not.toContain('PRIVATE');expect(JSON.stringify(observed)).not.toContain(output.asset.id);
 expect(()=>manager.taskService.getRun({...root,agentId:chat.agentId},run.id)).toThrow(expect.objectContaining({status:403}));
 await expect(manager.callBoundTool(token,'artifact_read',{assetId:output.asset.id,versionId:output.version.id,fileId:'0'},'read-file')).rejects.toMatchObject({status:403});
 const {createMemoryStore}=await import('../server/memory-store');const memory=createMemoryStore(store,{assets,tasks:manager.taskService,localUserId:store.ownerUserId});
 const collection=memory.ensureCollection(root,{projectId:null,agentId:'worker'});
 expect(()=>memory.collection({...root,agentId:chat.agentId},collection.id)).toThrow(expect.objectContaining({status:403}));
});
it('ordinary coordinator reports return to ownership source after restart',async()=>{
 const {manager,chat,home,store,entries,finish,factory}=await setup();const root={userId:store.ownerUserId};
 const ordinary=await manager.create('',chat.agentId);await manager.send(ordinary.id,'Own this goal');
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Ordinary coordination',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Deliver',criteria},'delegate') as import('../shared/tasks').Run;
 await expect.poll(()=>entries.length).toBe(2);finish(entries[0]);await expect.poll(()=>store.getConversation(ordinary.id)?.status).toBe('idle');
 finish(entries[1]);await expect.poll(()=>manager.taskService.listReceipts(root,run.taskId)[0]?.destinationConversationId).toBe(ordinary.id);
 // Park an existing delivery for restart without inventing a primary association.
 await manager.close();const receipt=manager.taskService.listReceipts(root,run.taskId)[0];
 store.database.prepare("UPDATE task_receipts SET delivery_state='pending',claimed_by_run_id=NULL WHERE id=?").run(receipt.id);
 store.database.prepare("DELETE FROM task_receipt_inputs WHERE receipt_id=?").run(receipt.id);
 store.database.prepare("UPDATE task_user_inputs SET state='completed' WHERE conversation_id=?").run(ordinary.id);
 store.updateConversation(ordinary.id,{status:'idle',turnId:null});
 const restarted=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(()=>restarted.close());
 await restarted.reconcileRuns('local');
 await expect.poll(()=>restarted.listUserInputs(ordinary.id).some(input=>input.source?.kind==='coordination')).toBe(true);
 expect(restarted.listUserInputs(chat.id)).toEqual([]);expect(restarted.coordination.ownership(goal.id)?.conversationId).toBe(ordinary.id);
});

it('returns an explicitly scoped one-off Agent reply to the primary chat without a Task',async()=>{
 const {manager,home,chat,store,entries,finish}=await setup(),cfg=await readConfig(home),cwd=join(home,'worker-project');
 await mkdir(cwd);
 await writeConfig(home,{...cfg.config,projects:[{id:'p',name:'Project',cwd,agentIds:['worker'],resources:[],mcp:[],skills:[]}]},cfg.revision);
 await manager.send(chat.id,'请 Worker 帮忙看一下，把结果发回这里');
 const input={targetAgentId:'worker',targetProjectId:'p',text:'Check this figure'};
 expect(entries[0].input).toContain('MANDALA_TEAM_JSON');
 expect(entries[0].instructions).toMatch(/Available commands:[^.]*messages ask/);
 const message=await manager.callBoundTool(entries[0].token,'message_ask',input,'ask') as import('../shared/agent-messages').AgentMessage;
 expect((await manager.callBoundTool(entries[0].token,'message_ask',input,'ask'))).toMatchObject({id:message.id});
 await expect(manager.callBoundTool(entries[0].token,'message_ask',{...input,targetProjectId:null},'ask')).rejects.toMatchObject({code:'idempotency_conflict'});
 expect(store.getConversation(message.targetConversationId)).toMatchObject({projectId:'p',agentId:'worker',cwd});
 const route={messageId:message.id,targetConversationId:message.targetConversationId,targetAgentId:'worker',targetProjectId:'p'};
 const args={conversationId:chat.id};
 const history=await manager.callBoundTool(entries[0].token,'conversation_history',args,'find-prior-inquiry') as import('../shared/types').DisplayEvent[];
 expect(history.find(event=>event.id===message.sourceRequestEventId)?.data).toMatchObject({outgoingInquiries:[route]});
 const latest=await manager.callBoundTool(entries[0].token,'conversation_read',args,'read-prior-inquiry') as {events:typeof history};
 expect(latest.events.find(event=>event.id===message.sourceRequestEventId)?.data).toMatchObject({outgoingInquiries:[route]});
 const later=await manager.callBoundTool(entries[0].token,'conversation_history',{...args,after:message.sourceRequestEventId},'later-history');
 expect(JSON.stringify(later)).not.toContain(message.targetConversationId);
 await expect(manager.callBoundTool(entries[0].token,'conversation_read',{conversationId:message.targetConversationId},'worker-history')).resolves.toMatchObject({conversation:{id:message.targetConversationId}});
 finish();await expect.poll(()=>entries.find(entry=>entry.input.includes('Check this figure'))?.turn).toBe(1);
 const worker=entries.find(entry=>entry.input.includes('Check this figure'))!;
 expect(worker.input).not.toContain('MANDALA_TEAM_JSON');
 expect(worker.cwd).toBe(cwd);expect(worker.input).not.toContain('请 Worker');
 await expect(manager.callBoundTool(worker.token,'conversation_read',{conversationId:chat.id},'primary-history')).rejects.toMatchObject({status:403});
 worker.options.onEvent({method:'item/completed',params:{threadId:worker.native,turnId:worker.native+'-turn-1',item:{type:'agentMessage',id:'answer',phase:'final_answer',text:'Figure confirmed'}}});
 finish(worker);
 await expect.poll(()=>entries.some(entry=>entry.input.includes('Figure confirmed'))).toBe(true);
 expect(entries.find(entry=>entry.input.includes('Figure confirmed'))!.input).not.toMatch(/MANDALA_(COLLABORATIONS|TEAM)_JSON/);
 expect(store.getConversation(chat.id)?.cwd).toBe(chat.cwd);
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toEqual([]);
 expect(store.listConversations()).toHaveLength(2);
});
it('continues an earlier primary inquiry in the same worker thread',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 const request={targetAgentId:'worker',targetProjectId:null,text:'Check the report',policy:'notify'};
 await manager.send(chat.id,'Ask the worker');
 const first=await manager.callBoundTool(entries[0].token,'message_ask',request,'first') as import('../shared/agent-messages').AgentMessage;
 finish();await expect.poll(()=>entries[1]?.turn,{timeout:5000}).toBe(1);
 const worker=entries[1];
 finish(worker);
 await manager.send(chat.id,'Add the first-load detail to the same investigation');
 const followup={...request,targetConversationId:first.targetConversationId,text:'Check the first load'};
 const result=await manager.callBoundTool(entries.at(-1)!.token,'message_ask',followup,'followup') as import('../shared/agent-messages').AgentMessage;
 expect(result.targetConversationId).toBe(first.targetConversationId);
 expect(manager.getAgentMessage(result.id)).toMatchObject({followUp:true});
 expect(store.listEvents(chat.id,0).filter(event=>event.kind==='metadata').map(event=>(event.data as {agentMessage?:unknown}).agentMessage))
  .toContainEqual(expect.objectContaining({id:result.id,followUp:true,targetConversationId:first.targetConversationId}));
 expect(manager.getAgentMessage(first.id)).not.toHaveProperty('followUp');
 await expect.poll(()=>entries.filter(entry=>entry.native===worker.native).at(-1)?.input,{timeout:5000}).toContain('Check the first load');
 expect(store.listConversations()).toHaveLength(2);
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toEqual([]);
});
it('finds an older task-origin conversation, reads its visible history, and delivers a reply from the same thread',async()=>{
 const {manager,home,chat,store,entries,finish}=await setup(),owner={userId:store.ownerUserId};
 const {config,revision}=await readConfig(home);
 await writeConfig(home,{...config,projects:[{id:'render',name:'Rendering',cwd:home,agentIds:['worker'],resources:[],mcp:[],skills:[]}]},revision);
 const original=await manager.create('render','worker');
 store.renameConversation(original.id,'Staging rebuild','user');
 await manager.send(original.id,'The known staging value is FRAME-31.');
 const first=entries[0];
 first.options.onEvent({method:'item/agentMessage/delta',params:{threadId:first.native,turnId:first.native+'-turn-1',itemId:'private-note',delta:'private unphased diagnostic'}});
 first.options.onEvent({method:'item/completed',params:{threadId:first.native,turnId:first.native+'-turn-1',item:{id:'private-note',type:'agentMessage',phase:'analysis',text:'private completed diagnostic'}}});
 first.options.onEvent({method:'item/completed',params:{threadId:first.native,turnId:first.native+'-turn-1',item:{id:'old-answer',type:'agentMessage',phase:'final_answer',text:'FRAME-31 was saved in the staging plan.'}}});
 finish(first);
 store.appendEvent(original.id,'text',{text:'private diagnostic reasoning',phase:'analysis'});
 store.appendEvent(original.id,'user',{text:'Visible wording',nativeText:'private native prompt'});
 for(const goal of ['Staging rebuild checklist','Staging verification report']){
  const task=manager.taskService.createTask(owner,{goal,assigneeAgentId:'worker',originConversationId:original.id},goal);
  if(goal==='Staging rebuild checklist')manager.taskService.attachExecution(owner,task.id,task.revision,original.id,'attach-existing');
 }
 await manager.send(chat.id,'请读取「Staging rebuild checklist」任务对应的原对话，核对之前的值。');
 const main=entries.at(-1)!;
 const matches=await manager.callBoundTool(main.token,'conversation_list',{query:'staging',agentId:'worker'},'find-origin');
 expect(matches).toMatchObject([{id:original.id,projectId:'render',agentId:'worker',title:'Staging rebuild'}]);
 const history=await manager.callBoundTool(main.token,'conversation_history',{conversationId:original.id},'read-origin');
 expect(JSON.stringify(history)).toContain('FRAME-31 was saved');
 expect(JSON.stringify(history)).not.toMatch(/private .*diagnostic|private native prompt/);
 finish(main);
 await manager.send(chat.id,'你测试一下追问。');
 const next=entries.at(-1)!;
 const request={targetAgentId:'worker',targetProjectId:'render',targetConversationId:original.id,text:'What was the saved staging value?',policy:'resume'};
 const accepted=await manager.callBoundTool(next.token,'message_ask',request,'ask-origin') as import('../shared/agent-messages').AgentMessage;
 expect(accepted).toMatchObject({targetConversationId:original.id,followUp:true});
 finish(next);
 await expect.poll(()=>entries.find(entry=>entry.input.includes(request.text))?.native).toBe(first.native);
 const resumed=entries.find(entry=>entry.input.includes(request.text))!;
 resumed.options.onEvent({method:'item/completed',params:{threadId:resumed.native,turnId:resumed.native+'-turn-'+resumed.turn,item:{id:'follow-up-answer',type:'agentMessage',phase:'final_answer',text:'Confirmed original FRAME-31'}}});
 finish(resumed);
 await expect.poll(()=>manager.getAgentMessage(accepted.id).reply).toBe('Confirmed original FRAME-31');
 await expect.poll(()=>entries.some(entry=>entry.native===main.native&&entry.input.includes('Confirmed original FRAME-31'))).toBe(true);
 expect(store.listConversations().map(c=>c.id).sort()).toEqual([chat.id,original.id].sort());
 expect(manager.taskService.listTasks(owner)).toHaveLength(2);
 finish(entries.at(-1)!);
 await manager.send(chat.id,'今天你好。');
 const unrelated=entries.at(-1)!;
 // Mandala decides from context; a turn that does not describe the chat does not lock it out.
 await expect(manager.callBoundTool(unrelated.token,'conversation_history',{conversationId:original.id},'ambient-read')).resolves.toEqual(expect.any(Array));
 const originTask=manager.taskService.listTasks(owner).find(task=>task.goal==='Staging rebuild checklist')!;
 manager.taskService.updateTask(owner,originTask.id,originTask.revision,{originConversationId:null},'detach-original-chat');
 // Detaching the Task does not take the conversation, or the reply already in it, away from Mandala.
 expect(manager.getAgentMessage(accepted.id)).toMatchObject({id:accepted.id});
});

it('uses a human-selected conversation on the current turn and can still read others',async()=>{
 const {manager,chat,store,entries}=await setup();
 const original=await manager.create('','worker'),unrelated=await manager.create('','worker');
 store.appendEvent(original.id,'user',{text:'Only this discussion is selected'});
 const owner={userId:store.ownerUserId};
 manager.taskService.createTask(owner,{goal:'Selected document review',originConversationId:original.id},'selected-task');
 manager.taskService.createTask(owner,{goal:'Unrelated review',originConversationId:unrelated.id},'unrelated-task');
 const item=(await manager.listComposerReferences(chat.id)).find(item=>item.objectId===original.id&&item.kind==='chat'&&!item.intent)!;
 await manager.send(chat.id,'读一下我选的这段，再追问原对话',[],[{id:item.id}]);
 const token=entries.at(-1)!.token;
 const selected=await manager.callBoundTool(token,'conversation_read',{conversationId:original.id},'selected');
 expect(JSON.stringify(selected)).toContain('Only this discussion is selected');
 await expect(manager.callBoundTool(token,'conversation_history',{conversationId:unrelated.id},'unrelated')).resolves.toEqual(expect.any(Array));
 const args={targetAgentId:'worker',targetProjectId:null,text:'Follow up',policy:'notify'};
 await expect(manager.callBoundTool(token,'message_ask',{...args,targetConversationId:unrelated.id},'other-target')).resolves.toMatchObject({targetConversationId:unrelated.id,followUp:true});
 expect(await manager.callBoundTool(token,'message_ask',{...args,targetConversationId:original.id},'selected-target')).toMatchObject({targetConversationId:original.id});
});

it('sends a composer-selected follow-up to its original worker without a routing turn in Mandala',async()=>{
 const {manager,home,chat,store,entries,finish}=await setup(), owner={userId:store.ownerUserId};
 const {config,revision}=await readConfig(home);
 await writeConfig(home,{...config,projects:[{id:'render',name:'Rendering',cwd:home,agentIds:['worker'],resources:[],mcp:[],skills:[]}]},revision);
 const original=await manager.create('render','worker');
 store.renameConversation(original.id,'Previous rendering review','user');
 await manager.send(original.id,'Remember the report number FRAME-81');
 const worker=entries[0];
 finish(worker);
 const task=manager.taskService.createTask(owner,{goal:'Rendering check',originConversationId:original.id},'original-review');
 manager.taskService.attachExecution(owner,task.id,task.revision,original.id,'existing-chat');
 const item=(await manager.listComposerReferences(chat.id)).find(item=>item.objectId===original.id&&item.intent==='inquiry');
 expect(item).toBeDefined();
 const text='Could you confirm the previous number?';
 const selections=[{id:item!.id}];
 const taskRef=(await manager.listComposerReferences(chat.id)).find(item=>item.kind==='task'&&item.objectId===task.id)!;
 await expect(manager.validateComposerInquiry(chat.id,text,true,selections)).rejects.toMatchObject({code:'reference_changed'});
 await expect(manager.validateComposerInquiry(chat.id,text,false,[...selections,{id:taskRef.id}])).rejects.toMatchObject({code:'reference_changed'});
 expect(manager.listUserInputs(chat.id)).toHaveLength(0);
 const input=manager.interject(chat.id,text,'ask-from-composer',[],selections);
 expect(manager.interject(chat.id,text,'ask-from-composer',[],selections).id).toBe(input.id);
 const read=()=>store.database.prepare('SELECT id,target_conversation_id FROM agent_messages WHERE source_conversation_id=?').all(chat.id);
 await expect.poll(()=>({errors:store.listEvents(chat.id,0).filter(e=>e.kind==='error').map(e=>e.data),messages:read()}))
  .toEqual({errors:[],messages:[expect.objectContaining({target_conversation_id:original.id})]});
 await expect.poll(()=>entries.find(e=>e.input.includes(text))?.native).toBe(worker.native);
 expect(entries.every(e=>e.native===worker.native)).toBe(true);
 const resumed=entries.find(e=>e.input.includes(text))!;
 resumed.options.onEvent({method:'item/completed',params:{threadId:resumed.native,turnId:resumed.native+'-turn-'+resumed.turn,item:{id:'dialog-answer',type:'agentMessage',phase:'final_answer',text:'Confirmed FRAME-81'}}});
 finish(resumed);
 await expect.poll(()=>manager.getAgentMessage(read()[0].id as string).reply).toBe('Confirmed FRAME-81');
 await expect.poll(()=>entries.some(e=>e.native!==worker.native&&e.input.includes('Confirmed FRAME-81'))).toBe(true);
 expect(store.getConversation(original.id)?.nativeId).toBe(worker.native);
 expect(store.listConversations().map(c=>c.id).sort()).toEqual([chat.id,original.id].sort());
 expect(manager.taskService.listTasks(owner)).toHaveLength(1);
 finish(entries.at(-1)!);
 await manager.send(chat.id,'帮我接着问一下刚才那条对话。');
 const token=entries.at(-1)!.token;
 await expect(manager.callBoundTool(token,'message_ask',{targetConversationId:original.id,targetAgentId:'worker',targetProjectId:'render',text:'Confirm that number once more.'},'next-question'))
  .resolves.toMatchObject({targetConversationId:original.id,followUp:true});
});

it('reads either chat when a chat title and a Task title point to different chats',async()=>{
 const {manager,chat,store,entries,finish}=await setup(),owner={userId:store.ownerUserId};
 const named=await manager.create('','worker'),origin=await manager.create('','worker');
 store.renameConversation(named.id,'Staging rebuild','user');
 store.appendEvent(origin.id,'user',{text:'Secret from the other chat'});
 const task=manager.taskService.createTask(owner,{goal:'Staging rebuild',originConversationId:origin.id},'ambiguous-title');
 const taskItem=(await manager.listComposerReferences(chat.id)).find(item=>item.kind==='task'&&item.objectId===task.id)!;
 await manager.send(chat.id,'请读取「Staging rebuild」原对话。');
 const token=entries.at(-1)!.token;
 for(const c of [named,origin])
  await expect(manager.callBoundTool(token,'conversation_history',{conversationId:c.id},'ambiguous-'+c.id)).resolves.toEqual(expect.any(Array));
 await expect(manager.callBoundTool(token,'message_ask',{targetAgentId:'worker',targetProjectId:null,
  targetConversationId:origin.id,text:'Confirm the original'},'ambiguous-follow-up')).resolves.toMatchObject({targetConversationId:origin.id,followUp:true});
 finish(entries.at(-1)!);
 await manager.send(chat.id,'读一下这项任务的原对话。',[],[{id:taskItem.id}]);
 const scoped=entries.at(-1)!.token;
 await expect(manager.callBoundTool(scoped,'conversation_history',{conversationId:named.id},'different-chat')).resolves.toEqual(expect.any(Array));
 const history=await manager.callBoundTool(scoped,'conversation_history',{conversationId:origin.id},'selected-task-origin');
 expect(JSON.stringify(history)).toContain('Secret from the other chat');
});

it('recovers a saved worker reply when the source has no owned Task or queued continuation',async()=>{
 const {manager,home,chat,store,entries,factory}=await setup();
 const target=await manager.create('','worker');
 const request=store.appendEvent(chat.id,'user',{text:'Follow up on the previous invoice'});
 const persisted=createAgentMessages(store,(conversationId,text,key)=>manager.enqueueUserInput(conversationId,text,key));
 const message=persisted.create(chat.id,target.id,{targetAgentId:'worker',targetConversationId:target.id,targetProjectId:null,
  text:'Confirm the old invoice number',policy:'resume'},{eventId:request.id,invocationId:'original-request'},'previous-inquiry');
 const [delivery]=manager.listUserInputs(target.id);
 store.database.prepare("UPDATE task_user_inputs SET state='completed' WHERE id=?").run(delivery.id);
 persisted.finish(delivery.id,'succeeded','Confirmed invoice FRAME-81');
 expect(manager.listUserInputs(chat.id)).toHaveLength(0);
 await manager.close();

 const reopened=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(()=>reopened.close());
 await reopened.reconcileRuns('local');
 await expect.poll(()=>entries.at(-1)?.input??'').toContain('Confirmed invoice FRAME-81');
 expect(reopened.getAgentMessage(message.id).reply).toBe('Confirmed invoice FRAME-81');
 expect(reopened.listUserInputs(chat.id)).toHaveLength(1);
});

it('reads and follows up a selected old conversation with file-backed history',async()=>{
 const {manager,chat,store,entries}=await setup();
 const original=await manager.create('','worker');
 store.appendEvent(original.id,'user',{text:'Attached file',attachments:['old-file-without-readable-provenance']});
 store.database.prepare("UPDATE events SET superseded=1 WHERE conversationId=? AND kind='user'").run(original.id);
 store.appendEvent(original.id,'text',{text:'Result derived from file'});
 const item=(await manager.listComposerReferences(chat.id)).find(item=>item.objectId===original.id&&item.kind==='chat'&&!item.intent)!;
 expect((await manager.listComposerReferences(chat.id,undefined,'workspace')).some(item=>item.objectId===original.id&&item.intent==='inquiry')).toBe(true);
 await manager.send(chat.id,'Read this conversation and ask about the result',[],[{id:item.id}]);
 const token=entries.at(-1)!.token;
 expect(JSON.stringify(await manager.callBoundTool(token,'conversation_history',{conversationId:original.id},'file-history'))).toContain('Result derived from file');
 await expect(manager.callBoundTool(token,'message_ask',{targetAgentId:'worker',targetProjectId:null,
  targetConversationId:original.id,text:'Give me the result'},'file-follow-up')).resolves.toMatchObject({targetConversationId:original.id,followUp:true});
 expect(manager.listUserInputs(original.id)).toHaveLength(1);
});

it('queues a primary clarification on its running delegated execution and preserves Task acceptance',async()=>{
 const {manager,chat,store,entries,finish}=await setup(),root={userId:store.ownerUserId};
 await manager.send(chat.id,'Track the report investigation');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Investigate the report',criteria,projectId:null},'goal') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Check the report',criteria},'delegate') as import('../shared/tasks').Run;
 await expect.poll(()=>entries[1]?.turn,{timeout:5000}).toBe(1);const worker=entries[1],target=run.routing!.executionConversationId;
 finish();
 await manager.send(chat.id,'Also check the first load');
 const followup={targetAgentId:'worker',targetProjectId:null,targetConversationId:target,text:'Check the first load',policy:'notify'};
 const sourceToken=entries.filter(entry=>entry.native===entries[0].native).at(-1)!.token;
 const message=await manager.callBoundTool(sourceToken,'message_ask',followup,'clarification') as import('../shared/agent-messages').AgentMessage;
 expect(await manager.callBoundTool(sourceToken,'message_ask',followup,'clarification')).toMatchObject({id:message.id});
 expect(message).toMatchObject({targetConversationId:target,state:'queued'});
 expect(manager.taskService.getRun(root,run.id).state).toBe('running');
 finish(worker);
 await expect.poll(()=>entries.filter(entry=>entry.native===worker.native).at(-1)?.input,{timeout:5000}).toContain('Check the first load');
 const resumed=entries.filter(entry=>entry.native===worker.native).at(-1)!;
 const targetChat=store.getConversation(target)!;
 expect(targetChat.nativeId).toBe(worker.native);
 expect(store.listEvents(target,0).filter(event=>event.kind==='user')).toHaveLength(2);
 const before=manager.taskService.getTask(root,goal.id);
 resumed.options.onEvent({method:'item/completed',params:{threadId:resumed.native,turnId:targetChat.turnId,item:{type:'agentMessage',id:'answer',phase:'final_answer',text:'First load checked'}}});
 finish(resumed);await expect.poll(()=>manager.getAgentMessage(message.id).reply,{timeout:5000}).toBe('First load checked');
 expect(manager.taskService.listRuns(root,goal.id).map(item=>item.id)).toEqual([run.id]);
 expect(manager.taskService.getTask(root,goal.id)).toMatchObject({state:before.state,revision:before.revision,completion:before.completion});
 expect(store.listConversations()).toHaveLength(2);
});
it('rejects a queued primary follow-up if its exact receiver is archived before delivery',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 await manager.send(chat.id,'Ask the worker');const token=entries[0].token;
 const input={targetAgentId:'worker',targetProjectId:null,text:'Investigate',policy:'notify'};
 const first=await manager.callBoundTool(token,'message_ask',input,'first') as import('../shared/agent-messages').AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(first.id).state,{timeout:5000}).toBe('running');
 const followup={...input,targetConversationId:first.targetConversationId,text:'Additional detail'};
 const second=await manager.callBoundTool(token,'message_ask',followup,'second') as import('../shared/agent-messages').AgentMessage;
 store.archiveConversation(first.targetConversationId,true);
 await expect(manager.callBoundTool(token,'message_ask',followup,'after-archive')).rejects.toMatchObject({status:403});
 finish(entries[1]);
 await expect.poll(()=>manager.getAgentMessage(second.id).state,{timeout:5000}).toBe('failed');
 expect(store.listEvents(first.targetConversationId,0).filter(event=>event.kind==='user')).toHaveLength(1);
 finish(entries[0]);
 await manager.send(chat.id,'还有一个补充，请交给之前的同事。');
 const next=entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 expect(next.input).not.toContain(first.targetConversationId);
 await expect(manager.callBoundTool(next.token,'message_ask',{...followup,automatic:true},'archived-followup')).rejects.toMatchObject({status:403,code:'conversation_archived'});
 // Archived chats stay readable, so Mandala can carry their context into a new inquiry.
 await expect(manager.callBoundTool(next.token,'conversation_history',{conversationId:first.targetConversationId},'archived-read')).resolves.toEqual(expect.any(Array));
 expect(store.listConversations()).toHaveLength(2);
});
it('enforces primary inquiry scope, membership and access to existing chats',async()=>{
 const {manager,home,chat,entries,store}=await setup(),cfg=await readConfig(home);
 await writeConfig(home,{...cfg.config,projects:[{id:'p',name:'Project',cwd:home,agentIds:[],resources:[],mcp:[],skills:[]}]},cfg.revision);
 const privateChat=await manager.create('','worker');
 await manager.send(chat.id,'Ask the worker');const args={targetAgentId:'worker',text:'Confirm'};
 await expect(manager.callBoundTool(entries[0].token,'message_ask',args,'no-project')).rejects.toMatchObject({status:422});
 await expect(manager.callBoundTool(entries[0].token,'message_ask',{...args,targetProjectId:'p'},'not-member')).rejects.toThrow();
 await expect(manager.callBoundTool(entries[0].token,'message_ask',{...args,targetProjectId:null,targetConversationId:privateChat.id},'existing')).resolves.toMatchObject({targetConversationId:privateChat.id,followUp:true});
 expect(store.listConversations()).toHaveLength(2);expect(manager.listUserInputs(privateChat.id)).toHaveLength(1);
});
it('parks an outstanding unbound primary inquiry when the user stops its source',async()=>{
 const {manager,chat,entries,store,finish}=await setup();await manager.send(chat.id,'Ask the worker');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'worker',targetProjectId:null,text:'One-off question'},'unbound') as import('../shared/agent-messages').AgentMessage;
 finish();await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('running');
 await manager.stop(chat.id);
 const target=entries.find(entry=>entry.input.includes('One-off question'))!;finish(target);
 await expect.poll(()=>manager.getAgentMessage(message.id).replyState).toBe('parked');
 expect(manager.listUserInputs(chat.id).filter(input=>input.agentMessage?.direction==='reply')).toEqual([]);
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toEqual([]);
});
it('system Project askAgent executes without source membership and retains the Project directory',async()=>{
 const {manager,home,chat,entries,finish}=await setup();const cfg=await readConfig(home);
 await writeConfig(home,{...cfg.config,projects:[{id:'p',name:'Project',cwd:home,agentIds:['worker'],resources:[],mcp:[],skills:[]}]},cfg.revision);
 const ordinary=await manager.create('p',chat.agentId);await manager.send(ordinary.id,'Ask the worker');
 const message=await manager.askAgent(ordinary.id,{targetAgentId:'worker',text:'Confirm',policy:'notify'},{commandKey:'ask'});
 finish(entries[0]);await expect.poll(()=>entries.length).toBe(2);
 expect(entries[1].cwd).toBe(home);await expect.poll(()=>manager.getAgentMessage(message.id,chat.agentId).state).toBe('running');
 expect((await readConfig(home)).config.projects[0].agentIds).toEqual(['worker']);
});

it.each(['self','worker'])('standalone automation created in primary chat reports executor %s results once to the primary chat',async executor=>{
 const {createAutomations}=await import('../server/automations');
 const {manager,chat,entries,finish,store,home}=await setup();
 await manager.send(chat.id,'Create an independent scheduled check');
 const service=createAutomations({home,store,manager,loadConfig:async()=>(await readConfig(home)).config});cleanup.push(async()=>service.close());
 const rule=await manager.callBoundTool(entries[0].token,'automation_create',{name:'Audit check',instructions:'Check the fixture',projectId:'',agentId:executor==='self'?chat.agentId:'worker',cli:'codex',enabled:false,executionMode:'independent',schedule:{kind:'interval',minutes:5,anchor:new Date().toISOString()}},'audit-rule') as import('../shared/automations').Automation;
 expect(rule.createdByAgentId).toBe(chat.agentId);
 await expect(service.update(rule.id,{expectedRevision:rule.revision,reportConversationId:chat.id})).rejects.toThrow('invalid automation');
 const occurrence=await service.runNow(rule.id,'audit-run');await service.tick();await expect.poll(()=>entries.length).toBe(2);
 const child=entries[1];
 child.options.onEvent({method:'item/completed',params:{threadId:child.native,turnId:child.native+'-turn-'+child.turn,item:{id:'audit-answer',type:'agentMessage',phase:'final_answer',text:'Fixture result: two differences.'}}});
 finish(child);finish(entries[0]);
 await expect.poll(()=>manager.taskService.listReceipts({userId:store.ownerUserId},occurrence.taskId!).length).toBe(1);
 const run=manager.taskService.listRuns({userId:store.ownerUserId},occurrence.taskId!)[0];
 const receipt=manager.taskService.listReceipts({userId:store.ownerUserId},occurrence.taskId!)[0];
 expect(run.routing?.destinationConversationId).toBe(chat.id);expect(receipt.destinationConversationId).toBe(chat.id);
 expect(receipt.summary).toBe('Fixture result: two differences.');
 await expect.poll(()=>manager.listUserInputs(chat.id).filter(i=>i.source?.kind==='coordination').length).toBe(1);
 expect(rule.reportConversationId).toBe(chat.id);
 await expect.poll(()=>manager.listUserInputs(chat.id).find(i=>i.source?.kind==='coordination')?.state).toBe('running');
 await expect.poll(()=>entries.some(entry=>entry.input.includes('two differences'))).toBe(true);
 await service.tick();
 expect(manager.listUserInputs(chat.id).filter(i=>i.source?.kind==='coordination')).toHaveLength(1);
});

it.each(['ordinary','page'] as const)('preserves the %s automation report destination and never uses it as execution chat',async origin=>{
 const {createAutomations}=await import('../server/automations');
 const {manager,chat,entries,finish,store,home}=await setup();
 const source=origin==='ordinary'?await manager.create('',chat.agentId):chat;
 const service=createAutomations({home,store,manager,loadConfig:async()=>(await readConfig(home)).config});cleanup.push(async()=>service.close());
 const body={name:'Report destination',instructions:'Check state',projectId:'',agentId:chat.agentId,cli:'codex',enabled:false,executionMode:'continuous',schedule:{kind:'interval',minutes:5,anchor:new Date().toISOString()}};
 if(origin==='ordinary')await manager.send(source.id,'Schedule this work');
 const rule=(origin==='ordinary'?await manager.callBoundTool(entries[0].token,'automation_create',body,'destination-rule'):await service.create(body)) as import('../shared/automations').Automation;
 expect(rule.reportConversationId).toBe(source.id);
 const occurrence=await service.runNow(rule.id,'destination-run');await service.tick();await expect.poll(()=>entries.length).toBe(origin==='ordinary'?2:1);
 const run=manager.taskService.listRuns({userId:store.ownerUserId},occurrence.taskId!)[0];
 expect(run.routing?.destinationConversationId).toBe(source.id);expect(run.routing?.executionConversationId).not.toBe(source.id);
 finish(entries.at(-1));if(origin==='ordinary')finish(entries[0]);
 await expect.poll(()=>manager.listUserInputs(source.id).some(input=>input.source?.kind==='coordination'&&input.state==='running')).toBe(true);
 if(origin==='ordinary')expect(manager.listUserInputs(chat.id)).toEqual([]);
});

it('recovers an independent result after restart once, including a failed execution with no final answer',async()=>{
 const {createAutomations}=await import('../server/automations');
 const {manager,chat,entries,store,home,factory}=await setup();
 const service=createAutomations({home,store,manager,loadConfig:async()=>(await readConfig(home)).config});cleanup.push(async()=>service.close());
 const rule=await service.create({name:'Failure report',instructions:'Check state',projectId:'',agentId:chat.agentId,cli:'codex',enabled:false,schedule:{kind:'interval',minutes:5,anchor:new Date().toISOString()}});
 manager.coordination.pauseDelivery(chat.id);
 const occurrence=await service.runNow(rule.id,'failed-check');await service.tick();await expect.poll(()=>entries.length).toBe(1);
 const entry=entries[0];entry.options.onEvent({method:'turn/completed',params:{threadId:entry.native,turn:{id:entry.native+'-turn-'+entry.turn,status:'failed'}}});
 await expect.poll(()=>manager.taskService.listRuns({userId:store.ownerUserId},occurrence.taskId!)[0].state).toBe('failed');
 expect(manager.listUserInputs(chat.id)).toEqual([]);
 await manager.close();
 const recovered=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);cleanup.push(()=>recovered.close());
 recovered.coordination.resumeDelivery(chat.id);await recovered.reconcileRuns('local');
 await expect.poll(()=>recovered.listUserInputs(chat.id).some(input=>input.source?.kind==='coordination'&&input.state==='running')).toBe(true);
 await expect.poll(()=>entries.some(entry=>entry.input.includes('"state":"failed"'))).toBe(true);
 await recovered.reconcileRuns('local');expect(recovered.listUserInputs(chat.id).filter(input=>input.source?.kind==='coordination')).toHaveLength(1);
});

it.each(['independent','continuous'] as const)('manual retry preserves frozen %s report ownership after rule deletion',async executionMode=>{
 const {createAutomations}=await import('../server/automations');
 const {manager,chat,entries,finish,store,home}=await setup();
 const service=createAutomations({home,store,manager,loadConfig:async()=>(await readConfig(home)).config});cleanup.push(async()=>service.close());
 const rule=await service.create({name:'Retry report',instructions:'Check state',projectId:'',agentId:chat.agentId,cli:'codex',enabled:false,executionMode,schedule:{kind:'interval',minutes:5,anchor:new Date().toISOString()}});
 manager.coordination.pauseDelivery(chat.id);
 const occurrence=await service.runNow(rule.id,'first-attempt');await service.tick();await expect.poll(()=>entries.length).toBe(1);
 const first=entries[0];first.options.onEvent({method:'turn/completed',params:{threadId:first.native,turn:{id:first.native+'-turn-'+first.turn,status:'failed'}}});
 await expect.poll(()=>manager.taskService.listRuns({userId:store.ownerUserId},occurrence.taskId!)[0].state).toBe('failed');
 await service.remove(rule.id,rule.revision);
 const task=manager.taskService.getTask({userId:store.ownerUserId},occurrence.taskId!);
 const retry=await manager.retryTask(task.id,task.revision,'explicit-retry');
 expect(retry.snapshot?.rule?.reportConversationId).toBe(chat.id);
 await expect.poll(()=>entries.some(entry=>entry.turn===2)||entries.length===2).toBe(true);
 manager.coordination.resumeDelivery(chat.id);finish(entries.at(-1));
 await expect.poll(()=>manager.listUserInputs(chat.id).some(input=>input.source?.kind==='coordination'&&input.state==='running')).toBe(true);
 await expect.poll(()=>manager.taskService.listReceipts({userId:store.ownerUserId},task.id).find(receipt=>receipt.sourceRunId===retry.id)?.deliveryState).toBe('consumed');
});

type CollaborationAddress = {
 messageId?:string; executionId?:string; runId?:string; taskId?:string;
 targetConversationId:string; targetAgentId:string; targetProjectId:string|null;
 topic:string; lastReply?:string; targetAgentName?:string;
};
function modelCollaborations(input:string):CollaborationAddress[]{
 const json=input.split('MANDALA_COLLABORATIONS_JSON:\n')[1]?.split('\n')[0];
 return json?JSON.parse(json) as CollaborationAddress[]:[];
}
it('routes a natural human supplement to the older conversation that asked for the measurement',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 const main=()=>entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 const ask=async(text:string,key:string)=>manager.callBoundTool(main().token,'message_ask',{targetAgentId:'worker',targetProjectId:null,text,policy:'notify'},key) as Promise<import('../shared/agent-messages').AgentMessage>;
 await manager.send(chat.id,'请核对古籍的装帧方案。');
 const older=await ask('核对古籍的装帧方案','binding');
 finish(main());
 await expect.poll(()=>manager.getAgentMessage(older.id).state).toBe('running');
 const binding=entries.find(entry=>entry.native===store.getConversation(older.targetConversationId)?.nativeId)!;
 binding.options.onEvent({method:'item/completed',params:{threadId:binding.native,turnId:store.getConversation(older.targetConversationId)!.turnId,item:{id:'measurement',type:'agentMessage',phase:'final_answer',text:'纸张已经确定，还缺左页边距的测量值。'}}});
 finish(binding);
 const progress=createConversationProgress(store,manager);
 await expect.poll(()=>progress.list().find(item=>item.id===older.targetConversationId)?.state).toBe('completed');
 await manager.send(chat.id,'请另行估算展览开幕的预算。');
 const newer=await ask('估算展览开幕的预算','budget');
 finish(main());
 await expect.poll(()=>manager.getAgentMessage(newer.id).state).toBe('running');
 const followup='再补充一点，左边留了三厘米。把这个尺寸也考虑进去。';
 await manager.send(chat.id,followup);
 // Scripted provider knows the human's words and the topics/replies in its actual turn.
 // It has no fixture chat IDs; both collaborations even use the same specialist.
 const provider=async(input:string,token:string)=>{
  expect(input).toContain(followup);
  const routes=modelCollaborations(input);
  expect(routes).toContainEqual(expect.objectContaining({targetAgentName:'Worker',messageId:expect.any(String)}));
  expect(routes.map(route=>route.topic)).toContain('估算展览开幕的预算');
  const matches=routes.filter(route=>route.lastReply?.includes('还缺左页边距的测量值'));
  expect(matches).toHaveLength(1);
  const {targetConversationId,targetAgentId,targetProjectId}=matches[0];
  return manager.callBoundTool(token,'message_ask',{automatic:true,targetConversationId,targetAgentId,targetProjectId,text:'古籍左页边距为三厘米，请据此核对装帧。'},'forward-supplement') as Promise<import('../shared/agent-messages').AgentMessage>;
 };
 const result=await provider(main().input,main().token);
 expect(result).toMatchObject({targetConversationId:older.targetConversationId});
 const replay=await manager.callBoundTool(main().token,'message_ask',{automatic:true,targetConversationId:newer.targetConversationId,targetAgentId:'worker',targetProjectId:null,text:'Repeated decision'},'retry');
 expect(replay).toMatchObject({id:result.id,targetConversationId:older.targetConversationId});
 await expect.poll(()=>store.listEvents(older.targetConversationId,0).filter(event=>event.kind==='user').map(event=>(event.data as {text:string}).text)).toContain('古籍左页边距为三厘米，请据此核对装帧。');
 expect(store.listEvents(newer.targetConversationId,0).filter(event=>event.kind==='user')).toHaveLength(1);
 expect(store.listConversations()).toHaveLength(3);
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toHaveLength(0);
});
it('gives the next human turn the owned execution address and queues its supplement behind the same busy run',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 await manager.send(chat.id,'跟踪展陈柜的照明改造。');
 const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'展陈柜照明改造',projectId:null,criteria},'lighting') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'核实展陈柜的照度',criteria},'measure') as import('../shared/tasks').Run;
 const target=run.routing!.executionConversationId;
 await expect.poll(()=>manager.taskService.getRun({userId:store.ownerUserId},run.id).state).toBe('running');
 finish(entries[0]);
 await manager.send(chat.id,'测量位置改成柜门外侧。');
 const main=entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 const route=modelCollaborations(main.input).find(item=>item.topic.includes('照度'));
 expect(route).toMatchObject({executionId:run.executionId,runId:run.id,taskId:goal.id,targetConversationId:target,targetAgentId:'worker',targetProjectId:null});
 await expect(manager.callBoundTool(main.token,'message_ask',{automatic:true,targetConversationId:target,targetAgentId:'worker',targetProjectId:null,text:'请在柜门外侧测量。'},'supplement')).resolves.toMatchObject({targetConversationId:target,state:'queued'});
 expect(manager.listUserInputs(target).filter(input=>input.text==='请在柜门外侧测量。')).toHaveLength(1);
 expect(manager.taskService.listRuns({userId:store.ownerUserId},goal.id)).toHaveLength(1);
});
it('keeps pre-boundary delegated work out of routing context while Mandala can still follow up its chat',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 await manager.send(chat.id,'请跟踪旧项目。');
 const prior=entries[0];
 const goal=await manager.callBoundTool(prior.token,'mandala_create',{goal:'Past private project',projectId:null,criteria},'old') as {id:string};
 const run=await manager.callBoundTool(prior.token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Old private brief',criteria},'old-start') as import('../shared/tasks').Run;
 finish(prior);
 store.appendEvent(chat.id,'metadata',{nativeExecutionBoundary:{version:1}});
 await manager.send(chat.id,'这是隔离后的新要求。');
 const next=entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 expect(next.input).not.toContain('Old private brief');
 await expect(manager.callBoundTool(next.token,'message_ask',{targetAgentId:'worker',targetProjectId:null,targetConversationId:run.routing!.executionConversationId,text:'Follow up'},'stale')).resolves.toMatchObject({followUp:true});
 expect(await manager.callBoundTool(next.token,'task_runs',{taskId:goal.id},'find-old')).toEqual([expect.not.objectContaining({followUp:expect.anything()})]);
});


it('removes the delegated brief and route when the main Agent loses Task access, leaving the chat reachable',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 await manager.send(chat.id,'请跟进布展。');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Private gallery brief',projectId:null,criteria},'gallery') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'PRIVATE_EXHIBIT_TOPIC',criteria},'dispatch') as import('../shared/tasks').Run;
 finish(entries[0]);
 // Losing participation also revokes access to the instructions in this execution.
 store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',goal.id);
 store.database.prepare('DELETE FROM task_participants WHERE task_id=? AND agent_id=?').run(goal.id,chat.agentId);
 await manager.send(chat.id,'补充一点。');
 const main=entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 expect(main.input).not.toContain('PRIVATE_EXHIBIT_TOPIC');
 expect(await manager.callBoundTool(main.token,'task_runs',{taskId:goal.id},'globally-visible')).toEqual([expect.not.objectContaining({followUp:expect.anything()})]);
 await expect(manager.callBoundTool(main.token,'message_ask',{automatic:true,targetAgentId:'worker',targetProjectId:null,targetConversationId:run.routing!.executionConversationId,text:'Clarify'},'still-reachable')).resolves.toMatchObject({followUp:true});
});

it('rebuilds native routing history before another human turn after a Project revokes inquiry access',async()=>{
 const {manager,chat,store,home,entries,finish}=await setup();
 const initial=await readConfig(home),cwd=join(home,'binding-project');await mkdir(cwd);
 await writeConfig(home,{...initial.config,projects:[{id:'p',name:'装帧项目',cwd,agentIds:['worker'],resources:[],skills:[],mcp:[]}]},initial.revision);
 const main=()=>entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 await manager.send(chat.id,'向装帧项目询问样品。');
 const message=await manager.callBoundTool(main().token,'message_ask',{targetAgentId:'worker',targetProjectId:'p',text:'核对样品',policy:'notify'},'ask') as import('../shared/agent-messages').AgentMessage;
 finish(main());await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('running');
 const worker=entries.find(entry=>entry.native===store.getConversation(message.targetConversationId)?.nativeId)!;
 worker.options.onEvent({method:'item/completed',params:{threadId:worker.native,turnId:store.getConversation(message.targetConversationId)!.turnId,item:{id:'result',type:'agentMessage',phase:'final_answer',text:'PRIVATE_NOTIFY_REPLY'}}});
 finish(worker);await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('succeeded');
 await manager.send(chat.id,'还缺什么细节？');
 expect(main().input).toContain('装帧项目');
 expect(main().input).toContain('PRIVATE_NOTIFY_REPLY');
 const previousNative=main().native;finish(main());
 const next=await readConfig(home);
 await writeConfig(home,{...next.config,projects:next.config.projects.map(p=>({...p,agentIds:[]}))},next.revision);
 await manager.send(chat.id,'开始新的公开讨论。');
 expect(main().native).not.toBe(previousNative);
 expect(main().input).not.toContain('PRIVATE_NOTIFY_REPLY');
 expect(main().input).not.toContain(message.targetConversationId);
 const fresh={automatic:true,targetAgentId:'worker',targetProjectId:null,text:'Review a new public topic'};
 const accepted=await manager.callBoundTool(main().token,'message_ask',fresh,'public');
 await expect(manager.callBoundTool(main().token,'message_ask',fresh,'public-replay')).resolves.toEqual(accepted);
});


it('does not deliver a queued explicit clarification after the main Agent loses the execution',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 await manager.send(chat.id,'跟踪照明改造。');const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Lighting',projectId:null,criteria},'lighting') as {id:string};
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Measure the lights',criteria},'measure') as import('../shared/tasks').Run;
 const target=run.routing!.executionConversationId;
 await expect.poll(()=>manager.taskService.getRun({userId:store.ownerUserId},run.id).state).toBe('running');
 const address={targetAgentId:'worker',targetProjectId:null,targetConversationId:target,text:'Measure from the door',policy:'notify'};
 const queued=await manager.callBoundTool(token,'message_ask',address,'clarify') as import('../shared/agent-messages').AgentMessage;
 expect(queued.state).toBe('queued');
 store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',goal.id);
 store.database.prepare('DELETE FROM task_participants WHERE task_id=? AND agent_id=?').run(goal.id,chat.agentId);
 finish(entries.find(entry=>entry.native===store.getConversation(target)?.nativeId)!);
 await expect.poll(()=>store.database.prepare('SELECT state FROM agent_messages WHERE id=?').get(queued.id)?.state).toBe('failed');
 expect(()=>manager.getAgentMessage(queued.id,chat.agentId)).toThrow();
 expect(store.listEvents(target,0).filter(event=>event.kind==='user')).toHaveLength(1);
 await expect(manager.callBoundTool(token,'message_ask',address,'clarify-again')).rejects.toMatchObject({status:403});
});


it('keeps the original live inquiry address when only its latest queued supplement was withdrawn',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 const main=()=>entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 await manager.send(chat.id,'请核对布展清单。');
 const address={targetAgentId:'worker',targetProjectId:null,policy:'notify'};
 const original=await manager.callBoundTool(main().token,'message_ask',{...address,text:'核对布展清单'},'checklist') as import('../shared/agent-messages').AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(original.id).state).toBe('running');
 finish(main());await manager.send(chat.id,'再检查外墙颜色。');
 const followup={...address,targetConversationId:original.targetConversationId};
 const second=await manager.callBoundTool(main().token,'message_ask',{...followup,text:'核对外墙颜色'},'paint') as typeof original;
 finish(main());await manager.send(chat.id,'取消刚才的颜色补充，保留清单。');
 const withdrawal=await manager.callBoundTool(main().token,'mandala_withdraw',{messageId:second.id},'withdraw-paint');
 expect(withdrawal).toMatchObject({phase:'withdrawn'});
 finish(main());await manager.send(chat.id,'在清单里加上备用灯。');
 const candidates=modelCollaborations(main().input);
 expect(candidates).toContainEqual(expect.objectContaining({messageId:original.id,targetConversationId:original.targetConversationId,topic:'核对布展清单'}));
 expect(main().input).not.toContain(second.id);
 await expect(manager.callBoundTool(main().token,'message_ask',{...followup,automatic:true,text:'请在布展清单里加上备用灯。'},'lamps')).resolves.toMatchObject({targetConversationId:original.targetConversationId,followUp:true});
 expect(store.listConversations()).toHaveLength(2);
});

it.each(['return','queued-batch','native-prepare'] as const)('checks the main Agent’s Task access on the %s reply path',async stage=>{
 let hold=false,entered!:()=>void,release!:()=>void;
 const preparing=new Promise<void>(resolve=>{entered=resolve;});
 const gate=new Promise<void>(resolve=>{release=resolve;});
 const {manager,chat,store,entries,finish}=await setup(undefined,async()=>{if(hold){hold=false;entered();await gate;}});
 const main=()=>entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 const worker=(id:string)=>entries.filter(entry=>entry.native===store.getConversation(id)?.nativeId).at(-1)!;
 const answer=(id:string,text:string)=>{
  const run=worker(id);run.options.onEvent({method:'item/completed',params:{threadId:run.native,turnId:store.getConversation(id)!.turnId,item:{id:'answer',type:'agentMessage',phase:'final_answer',text}}});finish(run);
 };
 await manager.send(chat.id,'检查馆内照明，并回报。');const token=main().token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Check lighting',projectId:null,criteria},'light') as {id:string};
 manager.coordination.pauseDelivery(chat.id);
 const task=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Check lighting',criteria},'inspect') as import('../shared/tasks').Run;
 const target=task.routing!.executionConversationId;
 await expect.poll(()=>manager.taskService.getRunControl({userId:store.ownerUserId},task.id).state).toBe('running');
 const followup=await manager.callBoundTool(token,'message_ask',{targetConversationId:target,targetAgentId:'worker',targetProjectId:null,text:'核实门边测量值。'},'door') as import('../shared/agent-messages').AgentMessage;
 answer(target,'First pass complete');
 const sibling=stage==='return'?undefined:await manager.callBoundTool(token,'message_ask',{targetAgentId:'worker',targetProjectId:null,text:'Check the sign.'},'sign') as typeof followup;
 await expect.poll(()=>manager.getAgentMessage(followup.id).state).toBe('running');
 if(sibling)await expect.poll(()=>manager.getAgentMessage(sibling.id).state).toBe('running');
 const revoke=()=>{
  store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',goal.id);
  store.database.prepare('DELETE FROM task_participants WHERE task_id=? AND agent_id=?').run(goal.id,chat.agentId);
 };
 if(stage==='return')revoke();
 answer(target,'PRIVATE_DOOR_MEASUREMENT');
 if(sibling)answer(sibling.targetConversationId,'PUBLIC_SIGN_RESULT');
 if(stage==='queued-batch'){
  await expect.poll(()=>manager.listUserInputs(chat.id).find(input=>input.text.includes('PRIVATE_DOOR_MEASUREMENT'))?.state).toBe('queued');
  revoke();
  const repeated={targetAgentId:'worker',targetProjectId:null,text:'核实门边测量值。'};
  await expect(manager.callBoundTool(token,'message_ask',repeated,'door')).rejects.toMatchObject({status:403});
  await expect(manager.callBoundTool(token,'message_ask',repeated,'door-alias')).rejects.toMatchObject({status:403});
  finish(main());
 }else if(stage==='native-prepare'){
  hold=true;finish(main());await preparing;revoke();release();
 }else finish(main());
 if(sibling)await expect.poll(()=>entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).some(entry=>entry.input.includes('PUBLIC_SIGN_RESULT')),{timeout:5000}).toBe(true);
 await expect.poll(()=>store.database.prepare('SELECT reply_state FROM agent_messages WHERE id=?').get(followup.id)?.reply_state).toBe('parked');
 expect(()=>manager.getAgentMessage(followup.id,chat.agentId)).toThrow();
 const sourceTurns=entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId);
 expect(sourceTurns.some(entry=>entry.input.includes('PRIVATE_DOOR_MEASUREMENT'))).toBe(false);
 expect(JSON.stringify(store.listEvents(chat.id,0))).not.toContain('PRIVATE_DOOR_MEASUREMENT');
 expect(JSON.stringify(store.listEvents(target,0))).toContain('PRIVATE_DOOR_MEASUREMENT');
});

it('rotates the native main chat after losing the Task behind a message-only routing history entry',async()=>{
 const {manager,chat,store,entries,finish}=await setup(16);
 const main=()=>entries.filter(entry=>entry.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
 const worker=(id:string)=>entries.filter(entry=>entry.native===store.getConversation(id)?.nativeId).at(-1)!;
 await manager.send(chat.id,'核实展柜测量值。');const token=main().token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Check the display case',projectId:null,criteria},'case') as {id:string};
 manager.coordination.pauseDelivery(chat.id);
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Check the display case',criteria},'case-run') as import('../shared/tasks').Run;
 const target=run.routing!.executionConversationId,ask={targetAgentId:'worker',targetProjectId:null,policy:'notify'};
 await expect.poll(()=>manager.taskService.getRunControl({userId:store.ownerUserId},run.id).state).toBe('running');
 for(let i=0;i<12;i++)await manager.callBoundTool(token,'message_ask',{...ask,text:'Independent item '+i},'other-'+i);
 const message=await manager.callBoundTool(token,'message_ask',{...ask,targetConversationId:target,text:'核实测量单位。'},'unit') as import('../shared/agent-messages').AgentMessage;
 finish(worker(target));await expect.poll(()=>manager.getAgentMessage(message.id).state,{timeout:5000}).toBe('running');
 const c=worker(target);c.options.onEvent({method:'item/completed',params:{threadId:c.native,turnId:store.getConversation(target)!.turnId,item:{id:'units',type:'agentMessage',phase:'final_answer',text:'PRIVATE_MEASUREMENT_UNITS'}}});
 finish(c);finish(main());
 store.database.prepare("UPDATE task_receipts SET delivery_state='parked' WHERE source_run_id=?").run(run.id);
 await manager.send(chat.id,'补充另一个数据。');
 const visible=modelCollaborations(main().input).filter(item=>item.targetConversationId===target);
 expect(visible).toEqual([expect.objectContaining({messageId:message.id,lastReply:'PRIVATE_MEASUREMENT_UNITS'})]);
 expect(visible[0].runId).toBeUndefined();
 // Earlier installations persisted just the conversation-level address for this message-only source.
 const marker=store.database.prepare("SELECT id,data FROM events WHERE conversationId=? AND json_type(data,'$.collaborationScopes')='array' ORDER BY id DESC LIMIT 1").get(chat.id)!;
 const data=JSON.parse(marker.data as string);
 data.collaborationScopes=data.collaborationScopes.map((scope:{runId?:string})=>{const {runId,...address}=scope;return address;});
 store.database.prepare('UPDATE events SET data=? WHERE id=?').run(JSON.stringify(data),marker.id);
 const previousNative=main().native;finish(main());
 store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',goal.id);
 store.database.prepare('DELETE FROM task_participants WHERE task_id=? AND agent_id=?').run(goal.id,chat.agentId);
 await manager.send(chat.id,'开始新的公开事项。');
 expect(main().native).not.toBe(previousNative);
 expect(main().input).not.toContain('PRIVATE_MEASUREMENT_UNITS');
});

it('rebuilds native history containing a legacy submitted reply batch with no collaboration scope',async()=>{
 const {manager,chat,store,entries,finish}=await setup();
 const latest=(id:string)=>entries.filter(entry=>entry.native===store.getConversation(id)?.nativeId).at(-1)!;
 const answer=(id:string,text:string)=>{
  const turn=latest(id);turn.options.onEvent({method:'item/completed',params:{threadId:turn.native,turnId:store.getConversation(id)!.turnId,
   item:{id:'answer',type:'agentMessage',phase:'final_answer',text}}});finish(turn);
 };
 await manager.send(chat.id,'核实展厅灯具的位置。');const token=latest(chat.id).token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Inspect the lights',projectId:null,criteria},'lights') as {id:string};
 manager.coordination.pauseDelivery(chat.id);
 const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Inspect the lights',criteria},'inspect') as import('../shared/tasks').Run;
 const target=run.routing!.executionConversationId,ask={targetAgentId:'worker',targetProjectId:null};
 await expect.poll(()=>manager.taskService.getRunControl({userId:store.ownerUserId},run.id).state).toBe('running');
 const sibling=await manager.callBoundTool(token,'message_ask',{...ask,text:'Check the public sign.'},'sign') as import('../shared/agent-messages').AgentMessage;
 const c=await manager.callBoundTool(token,'message_ask',{...ask,targetConversationId:target,text:'核实窗边灯具。'},'window') as typeof sibling;
 answer(target,'Inspection finished.');
 await expect.poll(()=>manager.getAgentMessage(c.id).state).toBe('running');
 await expect.poll(()=>manager.getAgentMessage(sibling.id).state).toBe('running');
 answer(sibling.targetConversationId,'The public sign is legible.');answer(target,'PRIVATE_WINDOW_LOCATION');finish(latest(chat.id));
 await expect.poll(()=>latest(chat.id).input.includes('PRIVATE_WINDOW_LOCATION')).toBe(true);
 const summary=latest(chat.id);finish(summary);
 // Older installations retained the source event, all batch message IDs and the native
 // submission binding, but never wrote a separate collaborationScopes metadata event.
 const markers=store.database.prepare("UPDATE events SET data=json_remove(data,'$.collaborationScopes') WHERE conversationId=? AND json_type(data,'$.collaborationScopes')='array'").run(chat.id);
 expect(markers.changes).toBe(1);
 const legacy=store.listEvents(chat.id,0).find(event=>event.kind==='user'&&(event.data as {agentMessage?:{direction:string}}).agentMessage?.direction==='reply')!;
 expect(legacy.data).toMatchObject({agentMessage:{id:sibling.id,batchIds:[sibling.id,c.id]}});
 store.database.prepare('UPDATE work_tasks SET creator_agent_id=? WHERE id=?').run('worker',goal.id);
 store.database.prepare('DELETE FROM task_participants WHERE task_id=? AND agent_id=?').run(goal.id,chat.agentId);
 const prepare=vi.spyOn(store.database,'prepare');
 await manager.send(chat.id,'开始新的公开事项。');
 const query=prepare.mock.calls.find(([sql])=>sql.includes('$.agentMessage.direction')&&sql.includes('FROM task_input_invocations'))?.[0];
 prepare.mockRestore();
 expect(query).toBeDefined();
 const plan=store.database.prepare('EXPLAIN QUERY PLAN '+query).all(chat.id,0).map(row=>row.detail).join(' ');
 expect(plan).toContain('events_inquiry_reply_history');
 expect(latest(chat.id).native).not.toBe(summary.native);
 expect(latest(chat.id).input).not.toContain('PRIVATE_WINDOW_LOCATION');
});

it.each(['再测试一下 follow up 功能，看一下雪球的接入情况','雪球那边的账单接进来了吗？'])('follows up in the chat the user describes in plain words, without a selection or magic words: %s',async text=>{
 const {manager,chat,store,entries}=await setup();
 const xueqiu=await manager.create('','worker'),other=await manager.create('','worker'),loose=await manager.create('','worker');
 store.renameConversation(xueqiu.id,'雪球易创 Azure 日账单接入核对','user');
 store.renameConversation(other.id,'功能测试清单','user');
 store.renameConversation(loose.id,'Staging rebuild','user');
 store.appendEvent(xueqiu.id,'user',{text:'Check the Xueqiu Azure daily bill import'});
 await manager.send(chat.id,text);
 const token=entries.at(-1)!.token;
 const found=await manager.callBoundTool(token,'conversation_list',{query:'雪球',agentId:'worker'},'find') as {id:string}[];
 expect(found.map(row=>row.id)).toEqual([xueqiu.id]);
 const args={targetAgentId:'worker',targetProjectId:null,text:'Has the import produced bills yet?',policy:'notify'};
 expect(await manager.callBoundTool(token,'message_ask',{...args,targetConversationId:xueqiu.id},'described')).toMatchObject({targetConversationId:xueqiu.id});
});

it('Mandala can open any chat even when the message does not describe it',async()=>{
 const {manager,chat,store,entries}=await setup();
 const xueqiu=await manager.create('','worker');
 store.renameConversation(xueqiu.id,'雪球易创 Azure 日账单接入核对','user');
 await manager.send(chat.id,'今天天气不错，帮我写一首诗。');
 const token=entries.at(-1)!.token;
 await expect(manager.callBoundTool(token,'message_ask',{targetAgentId:'worker',targetProjectId:null,text:'Status?',policy:'notify',targetConversationId:xueqiu.id},'unrelated')).resolves.toMatchObject({followUp:true});
 await expect(manager.callBoundTool(token,'conversation_history',{conversationId:xueqiu.id},'unrelated-read')).resolves.toEqual(expect.any(Array));
});

describe('one access rule: Mandala reaches every chat from plain words, project Agents stay in their Project',()=>{
 it('finds a chat Mandala created earlier by its content, follows up after the route expired, and keeps going on 再试试',async()=>{
  const {manager,chat,store,entries,finish}=await setup();
  await manager.send(chat.id,'问一下 worker 雪球账单接入的进度');
  const first=entries[0];
  const asked=await manager.callBoundTool(first.token,'message_ask',{targetAgentId:'worker',targetProjectId:null,text:'雪球易创 Azure 日账单接进来了吗？',policy:'notify'},'first-ask') as import('../shared/agent-messages').AgentMessage;
  const created=asked.targetConversationId;
  await expect.poll(()=>entries.find(e=>e.native!==first.native&&e.input.includes('雪球易创 Azure 日账单接进来了吗？')),{timeout:5000}).toBeTruthy();
  finish(first);
  const worker=entries.find(e=>e.native!==first.native)!;finish(worker);
  store.appendEvent(created,'text',{text:'雪球易创的账单已接入一半'});
  // The primary chat's native thread is reset: every earlier route is now behind the boundary.
  store.appendEvent(chat.id,'metadata',{nativeExecutionBoundary:{version:1}});
  await manager.send(chat.id,'再看一下雪球的接入情况');
  const second=entries.filter(e=>e.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
  const found=await manager.callBoundTool(second.token,'conversation_list',{query:'雪球 azure'},'search') as {id:string;agentName:string}[];
  expect(found).toEqual([expect.objectContaining({id:created,agentName:'Worker'})]);
  expect(JSON.stringify(await manager.callBoundTool(second.token,'conversation_history',{conversationId:created},'read'))).toContain('已接入一半');
  await expect(manager.callBoundTool(second.token,'message_ask',{targetAgentId:'worker',targetProjectId:null,targetConversationId:created,text:'进展如何？',policy:'notify'},'follow-up'))
   .resolves.toMatchObject({targetConversationId:created,followUp:true});
  await expect.poll(()=>entries.some(e=>e.native===worker.native&&e.input.includes('进展如何？')),{timeout:5000}).toBe(true);
  finish(second);
  await manager.send(chat.id,'再试试');
  const third=entries.filter(e=>e.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
  await expect(manager.callBoundTool(third.token,'message_ask',{targetAgentId:'worker',targetProjectId:null,targetConversationId:created,text:'再确认一次',policy:'notify'},'retry'))
   .resolves.toMatchObject({targetConversationId:created,followUp:true});
  expect(store.listConversations().map(c=>c.id).sort()).toEqual([chat.id,created].sort());
 });

 it('sends an @-referenced follow-up to a chat Mandala created for earlier work',async()=>{
  const {manager,chat,store,entries,finish}=await setup();
  await manager.send(chat.id,'Ask the worker');
  const asked=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'worker',targetProjectId:null,text:'Check the import',policy:'notify'},'ask') as import('../shared/agent-messages').AgentMessage;
  await expect.poll(()=>manager.getAgentMessage(asked.id).state,{timeout:5000}).toBe('running');
  finish(entries[0]);finish(entries.find(e=>e.native!==entries[0].native)!);
  await expect.poll(()=>manager.getAgentMessage(asked.id).state,{timeout:5000}).not.toBe('running');
  store.appendEvent(chat.id,'metadata',{nativeExecutionBoundary:{version:1}});
  const item=(await manager.listComposerReferences(chat.id)).find(item=>item.objectId===asked.targetConversationId&&item.intent==='inquiry');
  expect(item).toBeDefined();
  manager.interject(chat.id,'Has it finished?','at-reference',[],[{id:item!.id}]);
  const rows=()=>store.database.prepare('SELECT target_conversation_id FROM agent_messages WHERE source_conversation_id=?').all(chat.id).map(r=>r.target_conversation_id);
  await expect.poll(()=>rows()).toEqual([asked.targetConversationId,asked.targetConversationId]);
  expect(store.listEvents(chat.id,0).filter(e=>e.kind==='error')).toEqual([]);
  await expect.poll(()=>entries.some(e=>e.input.includes('Has it finished?')&&e.native!==entries[0].native),{timeout:5000}).toBe(true);
 });

 it('follows up the chat of a cancelled Task',async()=>{
  const {manager,chat,store,entries,finish}=await setup();
  await manager.send(chat.id,'Track the report');const token=entries[0].token;
  const goal=await manager.callBoundTool(token,'mandala_create',{goal:'Investigate the report',criteria,projectId:null},'goal') as import('../shared/tasks').Task;
  const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'worker',projectId:null,request:'Check the report',criteria},'delegate') as import('../shared/tasks').Run;
  const target=run.routing!.executionConversationId;
  await expect.poll(()=>entries.length,{timeout:5000}).toBe(2);
  finish(entries[1]);finish(entries[0]);
  const current=manager.taskService.getTask({userId:store.ownerUserId},goal.id);
  await manager.stopDurableTask(goal.id,current.revision,true);
  await manager.send(chat.id,'那个报告的任务虽然取消了，再问问它查到哪了');
  const next=entries.filter(e=>e.native===store.getConversation(chat.id)?.nativeId).at(-1)!;
  await expect(manager.callBoundTool(next.token,'message_ask',{targetAgentId:'worker',targetProjectId:null,targetConversationId:target,text:'查到哪了？',policy:'notify'},'after-cancel'))
   .resolves.toMatchObject({targetConversationId:target,followUp:true});
 });

 it('keeps project Agents inside their Project and tells them why',async()=>{
  const {manager,home,store,entries}=await setup();
  const {config,revision}=await readConfig(home);
  await writeConfig(home,{...config,agents:[...config.agents,{id:'peer',name:'Peer',instructions:'Help',defaultCli:'codex',models:{},mcp:[],skills:[]},{id:'ops',name:'Ops',instructions:'Run',defaultCli:'codex',models:{},mcp:[],skills:[]}],
   projects:[{id:'render',name:'Rendering',cwd:home,agentIds:['worker','peer'],resources:[],mcp:[],skills:[]},{id:'infra',name:'Infra',cwd:home,agentIds:['ops'],resources:[],mcp:[],skills:[]}]},revision);
  const own=await manager.create('render','worker'),earlier=await manager.create('render','worker'),peer=await manager.create('render','peer'),foreign=await manager.create('infra','ops');
  await manager.send(own.id,'Check the build');const token=entries.at(-1)!.token;
  const listed=await manager.callBoundTool(token,'conversation_list',{},'list') as {id:string}[];
  expect(listed.map(c=>c.id)).toEqual([earlier.id]);
  await expect(manager.callBoundTool(token,'conversation_read',{conversationId:peer.id},'peer')).rejects.toMatchObject({status:403,code:'not_your_conversation'});
  await expect(manager.callBoundTool(token,'conversation_read',{conversationId:foreign.id},'foreign')).rejects.toMatchObject({status:403,code:'cross_project'});
  expect(store.listConversations()).toHaveLength(5);
 });
});
