import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {openStore} from '../server/store';
import {createSessionManager} from '../server/sessions';
import type {CodexClient,CodexOptions} from '../server/codex';
import type {Config} from '../shared/types';

const signal=()=>{let resolve!:()=>void;const promise=new Promise<void>(ok=>{resolve=ok;});return {resolve,promise};};

it.each([['message',false,false],['execution',false,false],['message',false,true],['message',true,false],['execution',true,false]] as const)(
 'recovers only a proven pre-submission withdrawal (kind=%s, submitted=%s, legacy pre-bind stop=%s)',async(kind,submitted,legacy)=>{
 const original=mkdtempSync(join(tmpdir(),'handoff-before-close-')),snapshot=mkdtempSync(join(tmpdir(),'handoff-reopened-'));
 const config:Config={version:2,projects:[{id:'p',name:'P',cwd:original,agentIds:['a','b'],resources:[],skills:[],mcp:[]}],
   agents:['a','b'].map(id=>({id,name:id,instructions:'Help',defaultCli:'codex',models:{},skills:[],mcp:[]}))};
 const db=openStore(original),principal={userId:db.ownerUserId};
 const ready=signal(),allowPreparation=signal(),closing=signal(),allowClose=signal(),allowAck=signal();
 let target=false,sourceOptions!:CodexOptions,workerOptions!:CodexOptions;
 const fake=async(options:CodexOptions):Promise<CodexClient>=>{
  const worker=target,thread=worker?'worker-native':'source-native';
  if(worker)workerOptions=options;else sourceOptions=options;
  return {getStatus:async()=>({status:'ready',version:'fixture'}),listModels:async()=>[],startThread:async()=>{
    if(worker&&legacy){ready.resolve();await allowPreparation.promise;}return thread;
   },resumeThread:async()=>{},
   prepareTurn:async()=>{if(worker&&!submitted){ready.resolve();await allowPreparation.promise;}},
   startTurn:async()=>{if(worker&&submitted){ready.resolve();await allowAck.promise;}return thread+'-turn';},
   interrupt:async()=>options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:thread+'-turn',status:'interrupted'}}}),
   close:async()=>{if(worker){closing.resolve();await allowClose.promise;}},replyApproval(){}};
 };
 const manager=createSessionManager(db,async()=>config,fake,undefined,original);
 let stopping:ReturnType<typeof manager.releaseCollaboration>|undefined;
 try{
  const source=await manager.create('p','a',undefined,undefined,{workspaceId:null});
  await manager.send(source.id,'Check the report');target=true;
  let reference:string,conversationId:string;
  if(kind==='message'){
   const message=await manager.askAgent(source.id,{targetAgentId:'b',text:'Check one answer'},{commandKey:'ask'});
   reference=message.id;conversationId=message.targetConversationId;
  }else{
   const task=await manager.createTask(source.id,'b','Submit the report');
   reference=manager.taskService.listRunControls(principal,task.id).at(-1)!.executionId;conversationId=task.targetConversationId;
  }
  sourceOptions.onEvent({method:'turn/completed',params:{threadId:'source-native',turn:{id:'source-native-turn',status:'completed'}}});
  await ready.promise;
  if(submitted)db.appendEvent(conversationId,'metadata',{reason:'preparation_stopped',nativeTurnSubmitted:false,runId:'a-different-invocation'});
  stopping=manager.releaseCollaboration(kind,reference);
  if(!submitted)await closing.promise;
  // A consistent database image exactly while the withdrawn worker has not returned
  // from close (or while its submitted start RPC has still not produced a turn ID).
  db.database.prepare('VACUUM INTO ?').run(join(snapshot,'state.sqlite'));
  const restored=openStore(snapshot);
  if(legacy){
   expect(restored.database.prepare('SELECT input_id FROM task_input_invocations WHERE native_session_id=?').get('worker-native')).toBeUndefined();
   restored.database.prepare("UPDATE events SET data=json_remove(data,'$.queuedInputId') WHERE conversationId=? AND json_extract(data,'$.reason')='preparation_stopped'").run(conversationId);
  }
  const recovered=createSessionManager(restored,async()=>config,async()=>{throw new Error('No resubmission allowed');},undefined,snapshot);
  try{
   await recovered.reconcileRuns('local');
   expect(await recovered.releaseCollaboration(kind,reference)).toBe(submitted?'waiting':'released');
   if(kind==='message')expect(recovered.getAgentMessage(reference)).toMatchObject({state:submitted?'unknown':'failed',replyState:'parked'});
   else expect(recovered.taskService.getExecution(principal,reference).latestRun?.state).toBe(submitted?'unknown':'interrupted');
   expect(restored.database.prepare('SELECT count(*) AS n FROM task_native_uncertainty WHERE conversation_id=?').get(conversationId)?.n).toBe(submitted?1:0);
  }finally{await recovered.close();restored.close();}
 }finally{
  allowClose.resolve();allowPreparation.resolve();allowAck.resolve();
  if(submitted&&workerOptions)workerOptions.onEvent({method:'turn/started',params:{threadId:'worker-native',turn:{id:'worker-native-turn'}}});
  await stopping;await manager.close();db.close();
  rmSync(original,{recursive:true,force:true});rmSync(snapshot,{recursive:true,force:true});
 }
});
