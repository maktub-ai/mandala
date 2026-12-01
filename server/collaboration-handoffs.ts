import {randomUUID} from 'node:crypto';
import type {CollaborationHandoff,HandoffParty} from '../shared/collaboration-handoff';
import {DomainError} from '../shared/workspace-contracts';
import type {Store} from './store';

export type DispatchKind='message'|'execution';
export type HandoffSource={conversationId:string;eventId:number;invocationId:string};
export type HandoffCommand={
 kind:DispatchKind; originId:string;
 destination?:{agentId:string;projectId:string|null;correction:string};
};
type Replacement={id:string;conversationId:string};
export type HandoffIntent=HandoffCommand & {source:HandoffSource;id:string;briefProjectIds?:string[]};
type Description={from:HandoffParty;to?:HandoffParty;taskTitle?:string;briefProjectIds?:string[]};
export type HandoffHost={
 closed():boolean;
 describe(source:HandoffSource,cmd:HandoffCommand):Description;
 reserve(kind:DispatchKind,id:string):void;
 authorize(intent:HandoffIntent):void;
 release(kind:DispatchKind,id:string):Promise<'released'|'waiting'>;
 completed(kind:DispatchKind,id:string):boolean;
 findReplacement(intent:HandoffIntent,key:string):Replacement|undefined;
 dispatch(intent:HandoffIntent,key:string):Promise<Replacement>;
};
type RecordData={intent:HandoffIntent;receipt:CollaborationHandoff};
const pending=(phase:CollaborationHandoff['phase'])=>phase==='stopping'||phase==='assigning';
function parse(action:CollaborationHandoff['action'],args:Record<string,unknown>):HandoffCommand{
 const {messageId,executionId,targetAgentId,projectId,correction}=args;
 const fields=action==='withdraw'?['messageId','executionId']:['messageId','executionId','targetAgentId','projectId','correction'];
 const invalid=()=>new DomainError('invalid_handoff',422,'Specify exactly one messageId or executionId and an explicit destination for reassignment');
 if(Object.keys(args).some(key=>!fields.includes(key))||('messageId' in args)===('executionId' in args))throw invalid();
 const originId=messageId??executionId;
 if(typeof originId!=='string'||!originId.trim()||originId.length>200)throw invalid();
 const origin={kind:('messageId' in args?'message':'execution') as DispatchKind,originId};
 if(action==='withdraw')return origin;
 if(typeof targetAgentId!=='string'||!targetAgentId.trim()||projectId!==null&&(typeof projectId!=='string'||!projectId.trim())||typeof correction!=='string'||!correction.trim()||correction.length>65536)throw invalid();
 return {...origin,destination:{agentId:targetAgentId,projectId,correction:correction.trim()}};
}

// The intent and each user-visible receipt commit together. B's command key is
// derived from the durable operation so a lost acknowledgement can be recovered.
export function createCollaborationHandoffs(store:Store,host:HandoffHost){
 const db=store.database;
 db.exec(`CREATE TABLE IF NOT EXISTS collaboration_handoffs (
  id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL REFERENCES conversations(id),
  source_event_id INTEGER NOT NULL, origin_kind TEXT NOT NULL, origin_id TEXT NOT NULL,
  stage TEXT NOT NULL, replacement_id TEXT, data TEXT NOT NULL,
  UNIQUE(source_conversation_id,source_event_id,origin_kind,origin_id));
  CREATE TABLE IF NOT EXISTS collaboration_handoff_keys (
   source_conversation_id TEXT NOT NULL, command_key TEXT NOT NULL, handoff_id TEXT NOT NULL REFERENCES collaboration_handoffs(id),
   PRIMARY KEY(source_conversation_id,command_key));
  CREATE INDEX IF NOT EXISTS collaboration_handoff_origin ON collaboration_handoffs(origin_kind,origin_id);
  CREATE INDEX IF NOT EXISTS collaboration_handoff_pending ON collaboration_handoffs(stage) WHERE stage IN ('stopping','assigning');`);
 const read=(raw:unknown)=>JSON.parse(raw as string) as RecordData;
 const get=(id:string)=>read(db.prepare('SELECT data FROM collaboration_handoffs WHERE id=?').get(id)!.data);
 const keyed=(sourceId:string,key:string)=>db.prepare(`SELECT h.source_event_id,h.data FROM collaboration_handoff_keys k JOIN collaboration_handoffs h ON h.id=k.handoff_id
  WHERE k.source_conversation_id=? AND k.command_key=?`).get(sourceId,key);
 const bindKey=(sourceId:string,key:string,id:string)=>db.prepare('INSERT INTO collaboration_handoff_keys VALUES (?,?,?)').run(sourceId,key,id);
 const emit=({intent,receipt}:RecordData)=>store.appendEvent(intent.source.conversationId,'metadata',{
  sourceEventId:intent.source.eventId,runId:intent.source.invocationId,collaborationHandoff:receipt,
 });
 const change=(row:RecordData,patch:Partial<CollaborationHandoff>,replacementId?:string)=>store.transaction(()=>{
  const next={...row,receipt:{...row.receipt,...patch}};
  const changed=db.prepare('UPDATE collaboration_handoffs SET stage=?,data=?,replacement_id=COALESCE(?,replacement_id) WHERE id=? AND stage=?')
   .run(next.receipt.phase,JSON.stringify(next),replacementId??null,row.intent.id,row.receipt.phase);
  if(!changed.changes)return get(row.intent.id);
  emit(next);return next;
 });
 const conflict=()=>new DomainError('handoff_conflict',409,'This dispatch already has a different correction; check its current recipient');
 const working=new Map<string,Promise<CollaborationHandoff>>();
 const process=async(id:string)=>{
  let row=get(id);
  const {intent}=row,key='handoff:'+intent.id;
  try{
   if(row.receipt.phase==='stopping'&&!host.closed()){
    // Authorization and reservation of this exact withdrawal already committed.
    // A later access change cannot unfreeze A. Revalidate before sharing work with B.
    if(await host.release(intent.kind,intent.originId)==='waiting'||host.closed())return row.receipt;
    row=change(row,{phase:intent.destination?'assigning':'withdrawn',previousWithdrawn:true,
     ...(host.completed(intent.kind,intent.originId)?{previousCompleted:true}:{})});
   }
   if(row.receipt.phase==='assigning'&&!host.closed()){
    let replacement=host.findReplacement(intent,key);
    if(!replacement){
     host.authorize(intent);
     replacement=await host.dispatch(intent,key);
    }
    if(!host.closed())row=change(row,{phase:'transferred',to:{...row.receipt.to,conversationId:replacement.conversationId,
     ...(intent.kind==='message'?{messageId:replacement.id}:{})}},replacement.id);
   }
  }catch(error){
   // Unconfirmed I/O and concurrent task edits are retried with the same key.
   // A definite authorization/validation failure leaves a truthful receipt.
   if(!host.closed()&&row.receipt.phase==='assigning'&&error instanceof DomainError&&error.status<500&&
     !['revision_conflict','execution_changed','conversation_busy','task_not_startable'].includes(error.code))
    row=change(row,{phase:'failed',errorCode:error.code});
  }
  return row.receipt;
 };
 const advance=(id:string)=>{
  const existing=working.get(id);if(existing)return existing;
  const operation=process(id).finally(()=>working.delete(id));
  working.set(id,operation);return operation;
 };
 return {
  hasKey(sourceId:string,eventId:number,key:string){return keyed(sourceId,key)?.source_event_id===eventId;},
  hasActiveWork(){return working.size>0||!!db.prepare("SELECT 1 FROM collaboration_handoffs WHERE stage IN ('stopping','assigning') LIMIT 1").get();},
  retiring(kind:DispatchKind,id:string){return !!db.prepare('SELECT 1 FROM collaboration_handoffs WHERE origin_kind=? AND origin_id=? LIMIT 1').get(kind,id);},
  async request(source:HandoffSource,action:CollaborationHandoff['action'],args:Record<string,unknown>,key:string){
   if(typeof key!=='string'||!key.trim()||key.length>200)throw new DomainError('invalid_command_key',422,'A command key is required');
   const cmd=parse(action,args);
   const row=store.transaction(()=>{
    const byKey=keyed(source.conversationId,key);
    const prior=byKey??db.prepare(`SELECT data FROM collaboration_handoffs WHERE source_conversation_id=?
      AND source_event_id=? AND origin_kind=? AND origin_id=?`).get(source.conversationId,source.eventId,cmd.kind,cmd.originId);
    if(prior){
     const row=read(prior.data),old=row.intent;
     if(old.source.eventId!==source.eventId||old.kind!==cmd.kind||old.originId!==cmd.originId||JSON.stringify(old.destination)!==JSON.stringify(cmd.destination))throw conflict();
     if(!byKey)bindKey(source.conversationId,key,old.id);
     return row;
    }
    const active=db.prepare(`SELECT 1 FROM collaboration_handoffs WHERE origin_kind=? AND origin_id=?
     AND stage IN ('stopping','assigning','transferred') LIMIT 1`).get(cmd.kind,cmd.originId);
    const {briefProjectIds,...details}=host.describe(source,cmd);
    if(active)throw conflict();
    if(cmd.destination&&details.from.agentId===cmd.destination.agentId)throw new DomainError('same_recipient',422,'Choose a different recipient');
    const id=randomUUID(),intent={...cmd,id,source,briefProjectIds};
    const row:RecordData={intent,receipt:{...details,id,action,phase:'stopping'}};
    db.prepare('INSERT INTO collaboration_handoffs VALUES (?,?,?,?,?,?,NULL,?)')
     .run(id,source.conversationId,source.eventId,cmd.kind,cmd.originId,'stopping',JSON.stringify(row));
    bindKey(source.conversationId,key,id);
    // Recovery can pump the old queue before it visits this operation. Freeze
    // the exact dispatch and its automatic replies in the same commit as the intent.
    host.reserve(cmd.kind,cmd.originId);
    emit(row);return row;
   });
   return pending(row.receipt.phase)?advance(row.intent.id):row.receipt;
  },
  async resume(){
   if(host.closed())return;
   const rows=db.prepare("SELECT id FROM collaboration_handoffs WHERE stage IN ('stopping','assigning') ORDER BY rowid").all();
   await Promise.all(rows.map(row=>advance(row.id as string)));
  },
  async settle(){await Promise.allSettled(working.values());},
 };
}
