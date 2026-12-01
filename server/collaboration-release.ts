import type {Principal} from '../shared/workspace-contracts';
import {DomainError} from '../shared/workspace-contracts';
import type {RunIdentity} from '../shared/tasks';
import type {Store} from './store';
import type {createAgentMessages} from './agent-messages';
import type {createTasks} from './tasks';
import type {createTaskScheduler} from './task-scheduler';
import type {createTaskResources} from './task-resources';
import type {Inspection} from './task-recovery';

type OwnerKind='input'|'run';
type ReleaseResult='released'|'waiting';
type Dependencies={
 store:Store;principal:Principal;tasks:ReturnType<typeof createTasks>;scheduler:ReturnType<typeof createTaskScheduler>;
 messages:ReturnType<typeof createAgentMessages>;resources:ReturnType<typeof createTaskResources>;
 stopOwned:(kind:OwnerKind,id:string,conversationId:string)=>Promise<{invocationId:string;preparing:boolean}|null>;
 inspect:(identity:RunIdentity,conversationId:string)=>Promise<Inspection>;
 backgroundIdle:(identity:RunIdentity,conversationId:string,interruptRequested:boolean)=>Promise<boolean>;
 answer:(conversationId:string,invocationId:string,completedOnly:true)=>string;
 wake:(conversationId:string,confirmedInvocationId?:string,identity?:RunIdentity)=>void;
 closed:()=>boolean;
};

export function createCollaborationRelease({store,principal,tasks,scheduler,messages,resources,stopOwned,inspect,backgroundIdle,answer,wake,closed}:Dependencies){
 const db=store.database;
 db.exec(`CREATE TABLE IF NOT EXISTS collaboration_native_quiescence(
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,invocation_id TEXT NOT NULL,
  host_id TEXT NOT NULL,native_session_id TEXT NOT NULL,native_turn_id TEXT NOT NULL,
  PRIMARY KEY(conversation_id,invocation_id,host_id,native_session_id,native_turn_id));
  CREATE TABLE IF NOT EXISTS collaboration_native_interrupts(
   conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,invocation_id TEXT NOT NULL,
   host_id TEXT NOT NULL,native_session_id TEXT NOT NULL,native_turn_id TEXT NOT NULL,
   PRIMARY KEY(conversation_id,invocation_id,host_id,native_session_id,native_turn_id))`);
 const evidence=(kind:OwnerKind,id:string)=>Boolean(
  db.prepare('SELECT 1 FROM task_native_uncertainty WHERE kind=? AND claim_id=?').get(kind,id)||
  db.prepare('SELECT 1 FROM task_directory_claims WHERE kind=? AND owner_id=? AND submitted=1').get(kind,id));
 const claim=(kind:OwnerKind,id:string)=>{
  const row=kind==='run'?db.prepare(`SELECT r.state,e.conversation_id,r.id AS invocation_id,r.host_id,r.native_session_id,r.native_turn_id
    FROM task_runs r JOIN task_executions e ON e.id=r.execution_id WHERE r.id=?`).get(id):
   db.prepare(`SELECT i.state,i.conversation_id,n.invocation_id,n.host_id,n.native_session_id,n.native_turn_id
    FROM task_user_inputs i LEFT JOIN task_input_invocations n ON n.input_id=i.id WHERE i.id=?`).get(id);
  if(!row)throw new DomainError('collaboration_claim_missing',409,'Collaboration execution record is missing');
  const identity=row.invocation_id&&row.host_id&&row.native_session_id&&row.native_turn_id
   ?{runId:row.invocation_id as string,hostId:row.host_id as string,nativeSessionId:row.native_session_id as string,nativeTurnId:row.native_turn_id as string}:null;
  return {state:row.state as string,conversationId:row.conversation_id as string,identity,
   invocationId:row.invocation_id as string|null,nativeSessionId:row.native_session_id as string|null,nativeTurnId:row.native_turn_id as string|null};
 };
 const terminal=(kind:OwnerKind,id:string)=>['succeeded','failed','interrupted','legacy_unverified','completed','cancelled'].includes(claim(kind,id).state)&&!evidence(kind,id);
 // A completed foreground turn can leave native commands running. The absence of
 // positive, exact proof keeps the withdrawal pending across service restarts.
 const releaseTerminal=async(kind:OwnerKind,id:string,stoppedInvocation?:string):Promise<ReleaseResult>=>{
  const {identity,conversationId}=claim(kind,id);
  if(!identity){
   if(stoppedInvocation)wake(conversationId,stoppedInvocation);
   return 'released';
  }
  const key=[conversationId,identity.runId,identity.hostId,identity.nativeSessionId,identity.nativeTurnId];
  const proven=db.prepare(`SELECT 1 FROM collaboration_native_quiescence WHERE
   conversation_id=? AND invocation_id=? AND host_id=? AND native_session_id=? AND native_turn_id=?`).get(...key);
  if(!proven){
   const interrupted=Boolean(db.prepare(`SELECT 1 FROM collaboration_native_interrupts WHERE
    conversation_id=? AND invocation_id=? AND host_id=? AND native_session_id=? AND native_turn_id=?`).get(...key));
   if(!await backgroundIdle(identity,conversationId,interrupted)||closed())return 'waiting';
   const current=claim(kind,id);
   if(!terminal(kind,id)||current.conversationId!==conversationId||current.identity?.runId!==identity.runId||current.identity.hostId!==identity.hostId||
    current.identity.nativeSessionId!==identity.nativeSessionId||current.identity.nativeTurnId!==identity.nativeTurnId)return 'waiting';
   db.prepare('INSERT OR IGNORE INTO collaboration_native_quiescence VALUES (?,?,?,?,?)').run(...key);
  }
  wake(conversationId,identity.runId,identity);
  return 'released';
 };
 const reconcileInput=(id:string,outcome:'succeeded'|'failed',summary:string)=>{
  scheduler.reconcileInput(id,true);
  messages.finish(id,outcome,summary);
 };
 // stopInvocation invalidates a preparing invocation synchronously. The service can die
 // while closing its client, before it finishes the queue row or releases the local claim.
 const recoverStoppedPreparation=(kind:OwnerKind,id:string,chatId:string):boolean=>{
  const withdrawn=kind==='run'
   ?db.prepare('SELECT 1 FROM task_execution_withdrawals w JOIN task_runs r ON r.execution_id=w.execution_id WHERE r.id=?').get(id)
   :db.prepare('SELECT 1 FROM agent_message_withdrawal_inputs WHERE input_id=?').get(id);
  if(!withdrawn)return false;
  const binding=claim(kind,id);
  if(binding.conversationId!==chatId||!['starting','running','unknown'].includes(binding.state)||binding.nativeTurnId||kind==='run'&&binding.nativeSessionId||evidence(kind,id))return false;
  const stop=db.prepare(`SELECT s.id,json_extract(s.data,'$.runId') AS invocation FROM events s
    WHERE s.conversationId=$chat AND s.kind='metadata' AND s.superseded=0
     AND json_extract(s.data,'$.reason')='preparation_stopped' AND json_type(s.data,'$.nativeTurnSubmitted')='false'
     AND json_type(s.data,'$.runId')='text'
     AND ($bound IS NULL OR json_extract(s.data,'$.runId')=$bound)
     AND ($kind='run' OR json_extract(s.data,'$.queuedInputId')=$owner OR
      (json_extract(s.data,'$.queuedInputId') IS NULL AND ($bound IS NOT NULL OR EXISTS(
        SELECT 1 FROM events u WHERE u.conversationId=s.conversationId AND u.kind='user' AND u.id<s.id
         AND json_extract(u.data,'$.queuedInputId')=$owner AND json_extract(u.data,'$.runId')=json_extract(s.data,'$.runId')))))
    ORDER BY s.id DESC LIMIT 1`).get({$chat:chatId,$bound:binding.invocationId,$kind:kind,$owner:id});
  if(!stop)return false;
  const later=db.prepare(`SELECT 1 FROM events WHERE conversationId=? AND id>? AND
    (json_type(data,'$.nativeTurnSubmitted')='true' AND json_extract(data,'$.runId')=?
     OR kind='user' AND json_extract(data,'$.queuedInputId')=?
     OR ? IS NULL AND kind='metadata' AND json_extract(data,'$.execution')='started') LIMIT 1`).get(chatId,stop.id,stop.invocation,id,binding.invocationId);
  if(later)return false;
  const recovered=store.transaction(()=>{
   if(evidence(kind,id))return false;
   if(kind==='run'){
    if(!tasks.interruptUnsubmittedRun(principal,id,true))return false;
   }else{
    const current=claim(kind,id);
    if(current.nativeTurnId||current.invocationId&&current.invocationId!==stop.invocation)return false;
    if(!db.prepare("UPDATE task_user_inputs SET state='cancelled' WHERE id=? AND state IN ('running','unknown')").run(id).changes)return false;
    messages.finish(id,'failed','询问已撤回');
    store.enqueueOutbox({type:'task.user_input_cancelled',aggregateId:id,aggregateRevision:1,causationId:id,payload:{inputId:id,reason:'preparation_stopped'}});
   }
   resources.releaseUnsubmitted(kind,id);
   return true;
  });
  if(!recovered)return false;
  const newer=db.prepare(`SELECT 1 FROM events WHERE conversationId=? AND id>? AND
    (kind='user' OR kind='metadata' AND json_extract(data,'$.execution')='started') LIMIT 1`).get(chatId,stop.id);
  wake(chatId,!newer&&!store.getConversation(chatId)?.turnId?stop.invocation as string:undefined);
  return true;
 };
 const settle=async(kind:OwnerKind,id:string):Promise<ReleaseResult>=>{
  const before=claim(kind,id),chatId=before.conversationId;
  if(before.state==='queued'&&!before.identity&&!evidence(kind,id)){
   if(kind==='run')tasks.interruptUnsubmittedRun(principal,id);
   else{scheduler.cancelUserInput(id);messages.finish(id,'failed','询问已撤回');}
   resources.releaseUnsubmitted(kind,id);
   wake(chatId);
  }
  if(terminal(kind,id)){
   // A recipient can yield to a nested inquiry after its own input has finished.
   if(kind==='input')messages.finish(id,'failed','询问已撤回');
   return releaseTerminal(kind,id);
  }
  const stopped=await stopOwned(kind,id,chatId);
  if(closed())return 'waiting';
  if(stopped?.preparing&&kind==='run'&&!evidence(kind,id))tasks.interruptUnsubmittedRun(principal,id,true);
  if(terminal(kind,id))return releaseTerminal(kind,id,stopped?.invocationId);
  // A bounded interrupt or a lost connection is not terminal evidence. On the next
  // pass inspect only the stored native thread/turn. Never infer success from chat state.
  if(stopped)return 'waiting';
  if(recoverStoppedPreparation(kind,id,chatId))return 'released';
  const identity=claim(kind,id).identity;
  if(!identity||identity.hostId!=='local')return 'waiting';
  const status=await inspect(identity,chatId);
  if(closed()||status!=='succeeded'&&status!=='failed')return 'waiting';
  const current=claim(kind,id).identity;
  if(!current||current.runId!==identity.runId||current.nativeSessionId!==identity.nativeSessionId||current.nativeTurnId!==identity.nativeTurnId)return 'waiting';
  const summary=answer(chatId,identity.runId,true);
  if(kind==='input')reconcileInput(id,status,summary);
  else{
   // An inquiry reply can be the input for a resumed Task Run with the same native identity.
   for(const input of db.prepare(`SELECT i.id FROM task_user_inputs i JOIN task_input_invocations n ON n.input_id=i.id WHERE
     i.conversation_id=? AND n.invocation_id=? AND n.native_session_id=? AND n.native_turn_id=? AND i.state IN ('running','unknown')`).all(chatId,identity.runId,identity.nativeSessionId,identity.nativeTurnId))
    reconcileInput(input.id as string,status,summary);
   const outputs=db.prepare("SELECT id,asset_id FROM asset_versions WHERE json_extract(data,'$.provenance.runId')=?").all(id)
    .map(row=>({assetId:row.asset_id as string,versionId:row.id as string}));
   if(tasks.applyRunEvent({...identity,eventKey:'terminal:'+id,outcome:status,summary,artifactVersions:outputs})==='unmatched')return 'waiting';
  }
  resources.confirmTerminal(kind,id,{invocationId:identity.runId,nativeSessionId:identity.nativeSessionId,nativeTurnId:identity.nativeTurnId});
  db.prepare('DELETE FROM task_native_uncertainty WHERE kind=? AND claim_id=?').run(kind,id);
  if(!terminal(kind,id))return 'waiting';
  return releaseTerminal(kind,id);
 };
 const outstandingRuns=(executionId:string)=>db.prepare(`SELECT r.id FROM task_runs r JOIN task_executions e ON e.id=r.execution_id WHERE r.execution_id=? AND (
   r.state IN ('queued','starting','running','approval','unknown')
   OR EXISTS(SELECT 1 FROM task_native_uncertainty u WHERE u.kind='run' AND u.claim_id=r.id)
   OR EXISTS(SELECT 1 FROM task_directory_claims c WHERE c.kind='run' AND c.owner_id=r.id AND c.submitted=1)
   OR (r.host_id IS NOT NULL AND r.native_session_id IS NOT NULL AND r.native_turn_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM collaboration_native_quiescence q WHERE q.conversation_id=e.conversation_id AND q.invocation_id=r.id
    AND q.host_id=r.host_id AND q.native_session_id=r.native_session_id AND q.native_turn_id=r.native_turn_id)))`).all(executionId);
 return {
  recoverStoppedPreparation,
  recordInterrupt(kind:OwnerKind,id:string,conversationId:string,invocationId:string,nativeSessionId:string,nativeTurnId:string){
   const active=claim(kind,id),identity=active.identity;
   if(active.conversationId!==conversationId||!identity||identity.runId!==invocationId||
    identity.nativeSessionId!==nativeSessionId||identity.nativeTurnId!==nativeTurnId||
    !['starting','running','approval','unknown'].includes(active.state))return;
   db.prepare('INSERT OR IGNORE INTO collaboration_native_interrupts VALUES (?,?,?,?,?)')
    .run(conversationId,invocationId,identity.hostId,nativeSessionId,nativeTurnId);
  },
  async release(kind:'message'|'execution',id:string):Promise<ReleaseResult>{
   if(kind==='message'){
    const inputIds=messages.withdraw(id),source=messages.get(id).sourceConversationId;
    wake(source);
    for(const inputId of inputIds)if(await settle('input',inputId)==='waiting')return 'waiting';
    return 'released';
   }
   const execution=tasks.withdrawExecution(principal,id);
   messages.parkExecutionReplies(id);
   if(execution.latestRun)tasks.stopInquiryWait(principal,execution.latestRun.id);
   for(const row of db.prepare(`SELECT DISTINCT i.id FROM task_receipts r JOIN task_receipt_inputs l ON l.receipt_id=r.id
     JOIN task_user_inputs i ON i.id=l.input_id WHERE r.execution_id=? AND i.state='queued'`).all(id))scheduler.recoverReceiptInput(row.id as string);
   for(const row of outstandingRuns(id))if(await settle('run',row.id as string)==='waiting')return 'waiting';
   return outstandingRuns(id).length?'waiting':'released';
  },
  requireReleasedExecution(id:string){
   if(!db.prepare('SELECT 1 FROM task_execution_withdrawals WHERE execution_id=?').get(id)||outstandingRuns(id).length)
    throw new DomainError('execution_active',409,'Previous execution has not confirmed release');
  },
 };
}
