import {createHash,randomUUID} from 'node:crypto';
import type {Store} from './store';
import type {QueuedInput} from '../shared/tasks';
import type {DisplayEvent} from '../shared/types';
import type {AgentMessage,AgentMessageInput,AgentMessageOrigin,InquiryFileSummary} from '../shared/agent-messages';
import {DomainError,type VersionRef} from '../shared/workspace-contracts';
import {mandalaContextBoundary} from './mandala';
import {receiptTurnText,runEvents,type ReceiptPacket} from './receipt-writing';
import {receiptRecords} from '../shared/receipt-evidence';

export type InquiryFiles={sourceId:string;eventId:number;refs:VersionRef[]};
type InquiryEvidence=InquiryFiles&{messageId:string;targetId:string};
export const sameInquiryFiles=(a:VersionRef[]=[],b:VersionRef[]=[])=>a.length===b.length&&a.every(ref=>b.some(other=>other.assetId===ref.assetId&&other.versionId===ref.versionId));
export function validInquiryFiles(value:unknown):value is VersionRef[]{
 return Array.isArray(value)&&value.length>0&&value.length<=8&&value.every(ref=>ref&&typeof ref==='object'&&Object.keys(ref).length===2&&
  typeof ref.assetId==='string'&&/^[a-f0-9-]{36}$/.test(ref.assetId)&&typeof ref.versionId==='string'&&/^[a-f0-9-]{36}$/.test(ref.versionId))&&new Set(value.map(ref=>ref.versionId)).size===value.length;
}

// Messages borrow the conversation input queue, never the Task/Run domain.
/** Replies to one main-chat request wait this long for their siblings before Mandala summarizes what has arrived. */
export const REPLY_BATCH_WAIT_MS=10*60_000;

const mainChatReplyPrompt=(replies:ReceiptPacket[])=>receiptTurnText(
 'Agents you consulted have replied. Write your next message to the user in the context of their original request (userRequest). Do not paste the replies, quote them at length or restate them section by section: the full replies are already shown to the user, collapsed under your message. If a reply failed or is missing, say so and what you will do instead. Continue any work the original request still needs; do not resend an inquiry just because its wording is included.',
 replies);

export function createAgentMessages(store:Store,enqueue:(conversationId:string,text:string,key:string)=>QueuedInput,mayDeliver:(sourceId:string,targetId:string,sourceEventId:number,messageId:string)=>boolean=()=>true,wake:(sourceId:string)=>void=()=>{},now:()=>number=Date.now){
 const db=store.database;
 db.exec(`CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL REFERENCES conversations(id),
  target_conversation_id TEXT NOT NULL REFERENCES conversations(id), source_request_event_id INTEGER NOT NULL,
  source_invocation_id TEXT NOT NULL, text TEXT NOT NULL, policy TEXT NOT NULL,
  state TEXT NOT NULL, reply TEXT, reply_state TEXT NOT NULL, auto_resume_allowed INTEGER NOT NULL,
  request_input_id TEXT NOT NULL UNIQUE, reply_input_id TEXT UNIQUE, command_key TEXT NOT NULL,
  created_at TEXT NOT NULL, UNIQUE(source_conversation_id,command_key));
  CREATE INDEX IF NOT EXISTS agent_messages_origin ON agent_messages(source_conversation_id,source_request_event_id,source_invocation_id);
  CREATE TABLE IF NOT EXISTS agent_inquiry_key_aliases (
   source_conversation_id TEXT NOT NULL REFERENCES conversations(id),
   command_key TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
   PRIMARY KEY(source_conversation_id,command_key));
  CREATE TABLE IF NOT EXISTS automatic_agent_inquiries (
   message_id TEXT PRIMARY KEY REFERENCES agent_messages(id) ON DELETE CASCADE,
   source_conversation_id TEXT NOT NULL REFERENCES conversations(id), source_request_event_id INTEGER NOT NULL,
   failed_before_submission INTEGER NOT NULL DEFAULT 0,
   UNIQUE(source_conversation_id,source_request_event_id));
  CREATE TABLE IF NOT EXISTS agent_inquiry_conversations (conversation_id TEXT PRIMARY KEY REFERENCES conversations(id));
  CREATE TABLE IF NOT EXISTS agent_message_follow_ups (message_id TEXT PRIMARY KEY REFERENCES agent_messages(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS agent_message_withdrawals (message_id TEXT PRIMARY KEY REFERENCES agent_messages(id) ON DELETE CASCADE);`);
 db.exec(`CREATE TABLE IF NOT EXISTS agent_inquiry_files (
  message_id TEXT PRIMARY KEY REFERENCES agent_messages(id) ON DELETE CASCADE, original_event_id INTEGER NOT NULL, refs TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS inquiry_evidence_history ON events(conversationId,id) WHERE superseded=0 AND json_type(data,'$.inquiryEvidenceMessageIds')='array';
  CREATE INDEX IF NOT EXISTS inquiry_file_history ON events(conversationId,id) WHERE kind='user' AND superseded=0 AND json_type(data,'$.inquiryFileMessageId')='text';`);
 const sourceFiles=(id:string):InquiryEvidence|undefined=>{
  const row=db.prepare('SELECT m.source_conversation_id,m.target_conversation_id,f.original_event_id,f.refs FROM agent_inquiry_files f JOIN agent_messages m ON m.id=f.message_id WHERE f.message_id=?').get(id);
  return row?{messageId:id,sourceId:row.source_conversation_id as string,targetId:row.target_conversation_id as string,eventId:Number(row.original_event_id),refs:JSON.parse(row.refs as string)}:undefined;
 };
 const resolveEvidence=(rows:Record<string,unknown>[]):InquiryEvidence[]=>[...new Set(rows.map(row=>row.id as string))].map(id=>{
  const files=sourceFiles(id);
  if(!files)throw new DomainError('inquiry_file_unavailable',403,'Original inquiry files are unavailable');
  return files;
 });
 const inheritedFiles=(sourceId:string,messageId:string)=>resolveEvidence(db.prepare(`SELECT j.value AS id FROM events e,json_each(e.data,'$.inquiryEvidenceMessageIds') j
  WHERE e.conversationId=? AND e.kind='metadata' AND e.superseded=0 AND json_extract(e.data,'$.agentMessage.id')=?
   AND json_extract(e.data,'$.agentMessage.direction')='sent' AND json_type(e.data,'$.inquiryEvidenceMessageIds')='array'`).all(sourceId,messageId));
 const hasFileEvidence=(sourceId:string,messageId:string)=>!!sourceFiles(messageId)||inheritedFiles(sourceId,messageId).length>0;
 const fileHistory=(conversationId:string,after:number,includeDerived=false):InquiryEvidence[]=>{
  const rows=db.prepare(`SELECT DISTINCT json_extract(data,'$.inquiryFileMessageId') AS id FROM events
   WHERE conversationId=? AND id>? AND kind='user' AND superseded=0 AND json_type(data,'$.inquiryFileMessageId')='text'`).all(conversationId,after);
  if(includeDerived)rows.push(...db.prepare(`SELECT DISTINCT j.value AS id FROM events e,json_each(e.data,'$.inquiryEvidenceMessageIds') j
   WHERE e.conversationId=? AND e.id>? AND e.superseded=0 AND json_type(e.data,'$.inquiryEvidenceMessageIds')='array'`).all(conversationId,after));
  return resolveEvidence(rows);
 };
 // A main-chat continuation may carry several replies; every row in it points at the primary row's input.
 db.exec(`CREATE TABLE IF NOT EXISTS agent_message_replies (
  message_id TEXT PRIMARY KEY REFERENCES agent_messages(id) ON DELETE CASCADE,
  replied_at TEXT, batch_input_id TEXT);
  CREATE INDEX IF NOT EXISTS agent_message_replies_batch ON agent_message_replies(batch_input_id);`);
 const noteReply=(id:string,field:'replied_at'|'batch_input_id',value:string)=>db.prepare(`INSERT INTO agent_message_replies(message_id,${field}) VALUES (?,?) ON CONFLICT(message_id) DO UPDATE SET ${field}=excluded.${field}`).run(id,value);
 const repliedAt=(id:string)=>db.prepare('SELECT replied_at FROM agent_message_replies WHERE message_id=?').get(id)?.replied_at as string|undefined;
 const timers=new Map<string,ReturnType<typeof setTimeout>>();
 const atomic=<T>(fn:()=>T)=>db.isTransaction?fn():store.transaction(fn);
 const row=(id:string)=>{
  const value=db.prepare('SELECT * FROM agent_messages WHERE id=?').get(id);
  if(!value)throw new DomainError('message_not_found',404,'Message not found');return value;
 };
 const keyed=(sourceId:string,key:string)=>db.prepare('SELECT * FROM agent_messages WHERE source_conversation_id=? AND command_key=?').get(sourceId,key)
  ?? db.prepare(`SELECT m.* FROM agent_inquiry_key_aliases a JOIN agent_messages m ON m.id=a.message_id
   WHERE a.source_conversation_id=? AND a.command_key=?`).get(sourceId,key);
 const sourceRequest=(r:ReturnType<typeof row>)=>{
  const source=db.prepare('SELECT data FROM events WHERE conversationId=? AND id=? AND superseded=0').get(r.source_conversation_id as string,r.source_request_event_id as number);
  return source?{data:JSON.parse(source.data as string) as {text?:string;queuedInputId?:string}}:undefined;
 };
 const automatic=(id:string)=>db.prepare('SELECT failed_before_submission FROM automatic_agent_inquiries WHERE message_id=?').get(id);
 const withdrawn=(id:string)=>Boolean(db.prepare('SELECT 1 FROM agent_message_withdrawals WHERE message_id=?').get(id));
 db.exec(`CREATE TABLE IF NOT EXISTS agent_message_withdrawal_inputs(
   message_id TEXT NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
   input_id TEXT NOT NULL, PRIMARY KEY(message_id,input_id));
   CREATE INDEX IF NOT EXISTS agent_message_withdrawn_input ON agent_message_withdrawal_inputs(input_id);`);
 const isWithdrawnInput=(id:string)=>!!db.prepare('SELECT 1 FROM agent_message_withdrawal_inputs WHERE input_id=? LIMIT 1').get(id);
 const queueTable=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_user_inputs'").get());
 const submission=(r:ReturnType<typeof row>):Pick<AgentMessage,'submissionState'|'retryAttemptId'>=>{
  const routing=automatic(r.id as string);
  if(!routing)return {};
  if(db.prepare('SELECT 1 FROM task_input_invocations WHERE input_id=? AND native_turn_id IS NOT NULL').get(r.request_input_id as string)||
     ['running','succeeded'].includes(r.state as string))return {submissionState:'submitted'};
  if(routing.failed_before_submission===1)return {submissionState:'not_submitted',...(!withdrawn(r.id as string)?{retryAttemptId:r.request_input_id as string}:{})};
  const submittedClaim=db.prepare("SELECT 1 FROM task_directory_claims WHERE kind='input' AND owner_id=? AND submitted=1").get(r.request_input_id as string);
  return {submissionState:r.state==='queued'&&!submittedClaim?'not_submitted':'unknown'};
 };
 /** Names and ordinals of the handed-over versions. Display only: access is still checked when the recipient reads. */
 const fileSummaries=(id:string):InquiryFileSummary[]|undefined=>{
  const refs=sourceFiles(id)?.refs;
  return refs?.map(ref=>{
   let title:string|undefined,ordinal:number|undefined,names:string[]=[];
   try{
    const asset=db.prepare('SELECT data FROM assets WHERE id=?').get(ref.assetId);
    const version=db.prepare('SELECT ordinal,data FROM asset_versions WHERE id=? AND asset_id=?').get(ref.versionId,ref.assetId);
    if(asset)title=(JSON.parse(asset.data as string) as {title?:string}).title;
    if(version){ordinal=Number(version.ordinal);names=((JSON.parse(version.data as string) as {files?:{path:string}[]}).files??[]).map(file=>file.path);}
   }catch{/* Asset tables are optional in narrow test stores. */}
   return {...ref,...(title?{title}:{}),...(ordinal?{ordinal}:{}),names};
  });
 };
 const decode=(r:ReturnType<typeof row>):AgentMessage=>({...submission(r),
  files:fileSummaries(r.id as string)??[],
  ...(db.prepare('SELECT 1 FROM agent_message_follow_ups WHERE message_id=?').get(r.id as string)?{followUp:true as const}:{}),
  id:r.id as string,sourceConversationId:r.source_conversation_id as string,targetConversationId:r.target_conversation_id as string,sourceRequestEventId:Number(r.source_request_event_id),sourceAgentId:store.getConversation(r.source_conversation_id as string)?.agentId,targetAgentId:store.getConversation(r.target_conversation_id as string)?.agentId,createdAt:r.created_at as string,text:r.text as string,policy:r.policy as AgentMessage['policy'],state:r.state as AgentMessage['state'],reply:r.reply as string|null,replyState:r.reply_state as AgentMessage['replyState']});
 const emit=(r:ReturnType<typeof row>,direction:'request'|'reply'|'sent')=>{
  const message=decode(r),id=direction==='request'?message.targetConversationId:message.sourceConversationId;
  if(direction!=='request'&&Number(r.source_request_event_id)<=mandalaContextBoundary(store,id)&&hasFileEvidence(id,message.id))return;
  if(direction!=='request'&&message.reply&&!deliveryAllowed(r))message.reply=null;
  const evidence=message.reply&&direction!=='request'?fileHistory(message.targetConversationId,0,true).map(item=>item.messageId):[];
  store.appendEvent(id,'metadata',{agentMessage:{...message,direction,autoResumeAllowed:Boolean(r.auto_resume_allowed)},...(evidence.length?{inquiryEvidenceMessageIds:evidence}:{})});
 };
 const batchRows=(inputId:string)=>db.prepare('SELECT m.* FROM agent_message_replies b JOIN agent_messages m ON m.id=b.message_id WHERE b.batch_input_id=? ORDER BY m.rowid').all(inputId);
 const metadata=(inputId:string):AgentMessageOrigin|undefined=>{
  const r=db.prepare('SELECT * FROM agent_messages WHERE request_input_id=? OR reply_input_id=?').get(inputId,inputId);
  if(!r)return;
  const direction=r.request_input_id===inputId?'request':'reply';
  const batch=direction==='reply'?batchRows(inputId).map(item=>item.id as string):[];
  return {id:r.id as string,direction,sourceRequestEventId:Number(r.source_request_event_id),...(batch.length>1?{batchIds:batch}:{})};
 };
 /** The rows one reply input continues: the primary row plus any batched siblings. */
 const replyRows=(r:ReturnType<typeof row>)=>{
  const batch=r.reply_input_id?batchRows(r.reply_input_id as string):[];
  return batch.length?batch:[r];
 };
 const pendingChildren=(conversationId:string,eventId:number)=>Boolean(db.prepare("SELECT id FROM agent_messages WHERE source_conversation_id=? AND source_request_event_id=? AND auto_resume_allowed=1 AND reply_state IN ('pending','queued') LIMIT 1").get(conversationId,eventId));
 const deliveryAllowed=(r:ReturnType<typeof row>)=>mayDeliver(r.source_conversation_id as string,r.target_conversation_id as string,Number(r.source_request_event_id),r.id as string);
 const parkRevokedReply=(r:ReturnType<typeof row>)=>{
  const id=r.id as string,sourceId=r.source_conversation_id as string;
  const inputId=(r.reply_input_id??db.prepare('SELECT batch_input_id FROM agent_message_replies WHERE message_id=?').get(id)?.batch_input_id) as string|null;
  db.prepare("UPDATE agent_messages SET state='failed',reply=NULL WHERE id=?").run(id);
  // The recipient's native transcript keeps its own answer. Retire only the copy projected
  // to this source and the unsent batch containing it; eligible siblings are recomposed.
  db.prepare(`UPDATE events SET data=json_set(data,'$.agentMessage.reply',NULL) WHERE conversationId=? AND kind='metadata'
    AND json_extract(data,'$.agentMessage.id')=? AND json_extract(data,'$.agentMessage.reply') IS NOT NULL`).run(sourceId,id);
  parkOneReply(row(id));
  if(inputId&&db.prepare("SELECT 1 FROM task_user_inputs WHERE id=? AND state='cancelled'").get(inputId)){
   db.prepare("UPDATE task_user_inputs SET text='' WHERE id=?").run(inputId);
   db.prepare("UPDATE events SET superseded=1 WHERE conversationId=? AND kind='user' AND json_extract(data,'$.queuedInputId')=?").run(sourceId,inputId);
  }
  emit(row(r.id as string),'sent');
 };
 const finishRequest=(id:string,outcome:'succeeded'|'failed'|'unknown',answer:string):string[]=>{
  const r=row(id);if(['succeeded','failed'].includes(r.state as string))return [];
  if(!deliveryAllowed(r)){parkRevokedReply(r);return [];}
  const inputEvent=db.prepare("SELECT id FROM events WHERE conversationId=? AND kind='user' AND superseded=0 AND json_extract(data,'$.queuedInputId')=? ORDER BY id DESC LIMIT 1").get(r.target_conversation_id as string,r.request_input_id as string);
  // A native turn may yield to another inquiry; only its eventual answer closes the request.
  if(outcome==='succeeded'&&inputEvent&&pendingChildren(r.target_conversation_id as string,Number(inputEvent.id)))return [];
  const reply=answer.trim()||(outcome==='succeeded'?'回复缺失':outcome==='failed'?'执行未完成':'执行状态未知');
  const state=outcome==='succeeded'&&!answer.trim()?'failed':outcome;
  db.prepare('UPDATE agent_messages SET state=?,reply=?,reply_state=? WHERE id=?').run(state,reply,r.auto_resume_allowed===1?'pending':'parked',id);
  noteReply(id,'replied_at',new Date(now()).toISOString());
  emit(row(id),'request');emit(row(id),'reply');return [id];
 };
 const cancelReply=(r:ReturnType<typeof row>)=>{
  if(r.reply_input_id)db.prepare(`UPDATE task_user_inputs SET state='cancelled' WHERE id=? AND (state='queued' OR state='running'
   AND NOT EXISTS(SELECT 1 FROM task_directory_claims WHERE kind='input' AND owner_id=? AND submitted=1))`).run(r.reply_input_id as string,r.reply_input_id as string);
  db.prepare("UPDATE agent_messages SET auto_resume_allowed=0,reply_state='parked' WHERE id=? AND reply_state<>'consumed'").run(r.id as string);
 };
 // A queued main-chat summary can contain independent requests. Retire its unsent text
 // and let queueReplies recompose just the surviving answers, even when the primary is kept.
 const parkOneReply=(r:ReturnType<typeof row>)=>{
  if(r.reply_state==='consumed')return;
  const id=r.id as string;
  const inputId=(r.reply_input_id??db.prepare('SELECT batch_input_id FROM agent_message_replies WHERE message_id=?').get(id)?.batch_input_id) as string|null;
  if(inputId){
   const cancelled=db.prepare(`UPDATE task_user_inputs SET state='cancelled' WHERE id=? AND state IN ('queued','running')
     AND NOT EXISTS(SELECT 1 FROM task_input_invocations WHERE input_id=? AND native_turn_id IS NOT NULL)
     AND NOT EXISTS(SELECT 1 FROM task_native_uncertainty WHERE kind='input' AND claim_id=?)
     AND NOT EXISTS(SELECT 1 FROM task_directory_claims WHERE kind='input' AND owner_id=? AND submitted=1)`).run(inputId,inputId,inputId,inputId);
   if(cancelled.changes){
    const siblings=batchRows(inputId).filter(item=>item.id!==id&&item.auto_resume_allowed===1&&item.reply_state==='queued');
    db.prepare('UPDATE agent_messages SET reply_input_id=NULL WHERE reply_input_id=?').run(inputId);
    db.prepare('UPDATE agent_message_replies SET batch_input_id=NULL WHERE batch_input_id=?').run(inputId);
    for(const sibling of siblings){
     db.prepare("UPDATE agent_messages SET reply_state='pending' WHERE id=?").run(sibling.id as string);
     emit(row(sibling.id as string),'reply');
    }
   }
  }
  const changed=db.prepare("UPDATE agent_messages SET auto_resume_allowed=0,reply_state='parked' WHERE id=? AND (auto_resume_allowed<>0 OR reply_state<>'parked')").run(id);
  if(changed.changes)emit(row(id),'reply');
 };
 // Only the originating chat can address a recipient through its still-visible request.
 const outgoingSource=`FROM agent_messages m JOIN conversations c ON c.id=m.target_conversation_id
    JOIN events e ON e.id=m.source_request_event_id AND e.conversationId=m.source_conversation_id
    WHERE m.source_conversation_id=? AND e.id>? AND e.superseded=0 AND json_extract(c.data,'$.archivedAt') IS NULL
     AND NOT EXISTS(SELECT 1 FROM task_executions t WHERE t.conversation_id=c.id AND t.superseded_by_execution_id IS NOT NULL)`;
 const currentOutgoing=outgoingSource+' AND NOT EXISTS(SELECT 1 FROM agent_message_withdrawals w WHERE w.message_id=m.id)';
 const outgoingRoutes=(sourceId:string,boundary:number,filter:{conversationId:string}|{eventIds:number[]})=>{
  const byTarget='conversationId' in filter;
  return db.prepare(`SELECT m.source_request_event_id AS sourceEventId,m.id AS messageId,m.target_conversation_id AS targetConversationId,
    json_extract(c.data,'$.agentId') AS targetAgentId,nullif(json_extract(c.data,'$.projectId'),'') AS targetProjectId
    ${byTarget?currentOutgoing:outgoingSource} AND ${byTarget?'c.id=? ORDER BY m.rowid DESC LIMIT 1':'e.id IN (SELECT value FROM json_each(?)) ORDER BY m.rowid'}`)
   .all(sourceId,boundary,byTarget?filter.conversationId:JSON.stringify(filter.eventIds));
 };
 return {
  get:(id:string)=>decode(row(id)),
  isWithdrawnInput,
  metadata,
  isDedicated:(id:string)=>Boolean(db.prepare('SELECT conversation_id FROM agent_inquiry_conversations WHERE conversation_id=?').get(id)),
  hasKey:(sourceId:string,key:string)=>Boolean(keyed(sourceId,key)),
  outgoingRoutes,
  recentCollaborations(sourceId:string,boundary:number,limit:number){
   // Select distinct conversations first, so a busy thread cannot evict other topics.
   // Use the same source boundary for the original topic, latest request and latest explicit reply.
   return db.prepare(`WITH threads AS (
    SELECT c.id,min(m.rowid) AS first,max(m.rowid) AS latest,max(CASE WHEN m.reply IS NOT NULL THEN m.rowid END) AS answered
    ${currentOutgoing} GROUP BY c.id ORDER BY latest DESC LIMIT ?)
    SELECT substr(first.text,1,400) AS topic,m.id AS messageId,first.id AS firstMessageId,answered.id AS replyMessageId,
     substr(m.text,1,400) AS request,m.state,m.created_at AS createdAt,
     CASE WHEN length(answered.reply)>640 THEN substr(answered.reply,1,280)||'…'||substr(answered.reply,-359) ELSE answered.reply END AS lastReply,
     c.id AS targetConversationId,json_extract(c.data,'$.agentId') AS targetAgentId,nullif(json_extract(c.data,'$.projectId'),'') AS targetProjectId
    FROM threads t JOIN conversations c ON c.id=t.id JOIN agent_messages first ON first.rowid=t.first
    JOIN agent_messages m ON m.rowid=t.latest LEFT JOIN agent_messages answered ON answered.rowid=t.answered ORDER BY t.latest DESC`)
    .all(sourceId,boundary,limit) as {topic:string;messageId:string;firstMessageId:string;replyMessageId:string|null;request:string;state:string;createdAt:string;
      lastReply:string|null;targetConversationId:string;targetAgentId:string;targetProjectId:string|null}[];
  },
  withOutgoingRoutes(sourceId:string,events:DisplayEvent[],boundary:number):DisplayEvent[]{
   const requests=events.filter(event=>event.kind==='user'&&event.id>boundary).map(event=>event.id);
   if(!requests.length)return events;
   const rows=outgoingRoutes(sourceId,boundary,{eventIds:requests});
   const byEvent=new Map<number,typeof rows>();
   for(const {sourceEventId,...route} of rows){
    const id=Number(sourceEventId),routes=byEvent.get(id);
    if(routes)routes.push(route);else byEvent.set(id,[route]);
   }
   return events.map(event=>byEvent.has(event.id)?{...event,data:{...event.data as object,outgoingInquiries:byEvent.get(event.id)}}:event);
  },
  sourceFiles,
  hasFileEvidence,
  inheritedFiles,
  fileHistory,
  recordEvidence(conversationId:string,eventId:number,ids:Iterable<string>){
   const prior=db.prepare("SELECT json_extract(data,'$.inquiryEvidenceMessageIds') AS ids FROM events WHERE conversationId=? AND id=?").get(conversationId,eventId);
   const merged=[...new Set([...(prior?.ids?JSON.parse(prior.ids as string):[]),...ids])];
   if(merged.length)db.prepare("UPDATE events SET data=json_set(data,'$.inquiryEvidenceMessageIds',json(?)) WHERE conversationId=? AND id=?").run(JSON.stringify(merged),conversationId,eventId);
  },
  prior(sourceId:string,key:string,input:AgentMessageInput):AgentMessage|undefined{
   const r=keyed(sourceId,key);
   if(!r)return;
   const target=store.getConversation(r.target_conversation_id as string);
   if(r.text!==input.text.trim()||target?.agentId!==input.targetAgentId||input.targetProjectId!==undefined&&target?.projectId!==(input.targetProjectId??'')||input.targetConversationId&&r.target_conversation_id!==input.targetConversationId||input.policy!==undefined&&r.policy!==input.policy||!sameInquiryFiles(input.sourceFiles,sourceFiles(r.id as string)?.refs))throw new DomainError('idempotency_conflict',409,'Message key already used');
   return decode(r);
  },
  findAutomatic(sourceId:string,eventId:number){
   const prior=db.prepare(`SELECT m.* FROM automatic_agent_inquiries a JOIN agent_messages m ON m.id=a.message_id
    WHERE a.source_conversation_id=? AND a.source_request_event_id=?`).get(sourceId,eventId);
   return prior?decode(prior):undefined;
  },
  hasSourceRequest(sourceId:string,eventId:number){
   return Boolean(db.prepare('SELECT 1 FROM agent_messages WHERE source_conversation_id=? AND source_request_event_id=?').get(sourceId,eventId));
  },
  reusePrimaryInquiry(sourceId:string,origin:{eventId:number;invocationId:string},input:AgentMessageInput,key:string){
   const rows=db.prepare(`SELECT * FROM agent_messages WHERE source_conversation_id=? AND source_request_event_id=?
     AND source_invocation_id=? AND text=? AND policy=? ORDER BY rowid`)
    .all(sourceId,origin.eventId,origin.invocationId,input.text.trim(),input.policy??'resume');
   const prior=rows.find(r=>{
    const target=store.getConversation(r.target_conversation_id as string);
    return target?.agentId===input.targetAgentId&&target.projectId===(input.targetProjectId??'')&&(!input.targetConversationId||target.id===input.targetConversationId)&&sameInquiryFiles(input.sourceFiles,sourceFiles(r.id as string)?.refs);
   });
   if(!prior)return;
   db.prepare('INSERT INTO agent_inquiry_key_aliases VALUES (?,?,?)').run(sourceId,key,prior.id as string);
   return decode(prior);
  },
  create(sourceId:string,targetId:string,input:AgentMessageInput,origin:{eventId:number;invocationId:string},key:string,fileEventId=origin.eventId,inheritedIds:string[]=[]){
   return atomic(()=>{
    const id=randomUUID(),queued=enqueue(targetId,input.text.trim(),'message-request:'+id),policy=input.policy??(input.automatic?'notify':'resume');
    db.prepare('INSERT INTO agent_messages VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,?)').run(id,sourceId,targetId,origin.eventId,origin.invocationId,input.text.trim(),policy,'queued','pending',Number(policy==='resume'),queued.id,key,new Date().toISOString());
    if(input.sourceFiles?.length)db.prepare('INSERT INTO agent_inquiry_files VALUES (?,?,?)').run(id,fileEventId,JSON.stringify(input.sourceFiles));
    if(input.automatic)db.prepare('INSERT INTO automatic_agent_inquiries(message_id,source_conversation_id,source_request_event_id) VALUES (?,?,?)').run(id,sourceId,origin.eventId);
    if(input.targetConversationId)db.prepare('INSERT INTO agent_message_follow_ups VALUES (?)').run(id);
    else db.prepare('INSERT INTO agent_inquiry_conversations VALUES (?)').run(targetId);
    const evidence=input.targetConversationId?fileHistory(targetId,0,true).map(item=>item.messageId):inheritedIds;
    const message=row(id);emit(message,'request');store.appendEvent(sourceId,'metadata',{agentMessage:{...decode(message),direction:'sent',autoResumeAllowed:policy==='resume'},...(evidence.length?{inquiryEvidenceMessageIds:evidence}:{})});return decode(message);
   });
  },
  eligible(input:QueuedInput){
   if(isWithdrawnInput(input.id))return false;
   if(queueTable&&db.prepare("SELECT 1 FROM task_user_inputs WHERE id=? AND state='cancelled'").get(input.id))return false;
   const marker=metadata(input.id);if(!marker)return true;
   const r=row(marker.id),source=sourceRequest(r);
   if(marker.direction==='reply'){
    const unavailable=replyRows(r).filter(item=>!deliveryAllowed(item));
    if(unavailable.length){atomic(()=>{for(const item of unavailable)parkRevokedReply(item);});return false;}
   }
   const allowed=!!source&&(marker.direction==='request'?!withdrawn(marker.id):r.auto_resume_allowed===1&&r.reply_state==='queued');
   if(!allowed&&marker.direction==='reply')atomic(()=>{for(const item of replyRows(r))cancelReply(item);});return allowed;
  },
  submitting(inputId:string){
   const marker=metadata(inputId);
   if(marker?.direction!=='request'||!automatic(marker.id))return;
   const message=row(marker.id);
   emit(message,'request');emit(message,'sent');
  },
  started(inputId:string){const marker=metadata(inputId);if(marker?.direction==='request')atomic(()=>{
   const changed=db.prepare("UPDATE agent_messages SET state='running' WHERE id=? AND state='queued'").run(marker.id);
   if(changed.changes){const message=row(marker.id);emit(message,'request');emit(message,'sent');}
  });},
  isAutomaticRequest(inputId:string){
   const marker=metadata(inputId);
   return marker?.direction==='request'&&Boolean(automatic(marker.id));
  },
  failBeforeSubmission(inputId:string){
   const marker=metadata(inputId);
   if(marker?.direction!=='request'||!automatic(marker.id))return false;
   return atomic(()=>{
    const r=row(marker.id);
    if(r.state!=='queued')return false;
    if(!deliveryAllowed(r)){parkRevokedReply(r);return true;}
    db.prepare('UPDATE automatic_agent_inquiries SET failed_before_submission=1 WHERE message_id=?').run(marker.id);
    db.prepare("UPDATE agent_messages SET state='failed',reply='无法启动接收智能体',reply_state='parked' WHERE id=?").run(marker.id);
    const failed=row(marker.id);emit(failed,'request');emit(failed,'reply');
    return true;
   });
  },
  retry(id:string,attemptId:string){
   return atomic(()=>{
    const r=row(id),message=decode(r);
    if(!automatic(id)||withdrawn(id)||!sourceRequest(r))throw new DomainError('inquiry_retry_unavailable',409,'Agent inquiry cannot be retried');
    if(r.request_input_id!==attemptId)return {message,acceptedNew:false};
    if(message.retryAttemptId!==attemptId)throw new DomainError('inquiry_retry_unavailable',409,'Agent inquiry cannot be retried');
    const input=enqueue(message.targetConversationId,message.text,'message-retry:'+attemptId);
    db.prepare('UPDATE automatic_agent_inquiries SET failed_before_submission=0 WHERE message_id=?').run(id);
    db.prepare("UPDATE agent_messages SET request_input_id=?,state='queued',reply=NULL,reply_state=? WHERE id=?").run(input.id,r.auto_resume_allowed===1?'pending':'parked',id);
    const queued=row(id);emit(queued,'request');emit(queued,'sent');
    return {message:decode(queued),acceptedNew:true};
   });
  },
  finish(inputId:string,outcome:'succeeded'|'failed'|'unknown',answer:string):string[]{
   const marker=metadata(inputId);if(!marker)return [];
   return atomic(()=>{
    const r=row(marker.id);
    if(marker.direction==='request')return finishRequest(marker.id,outcome,answer);
    const rows=replyRows(r).filter(item=>item.reply_state!=='consumed'&&item.reply_state!=='parked');
    if(!rows.length)return [];
    if(outcome==='unknown'){for(const item of rows)emit(item,'reply');return [];}
    for(const item of rows){
     if(outcome==='succeeded'&&item.auto_resume_allowed===1)db.prepare("UPDATE agent_messages SET reply_state='consumed' WHERE id=?").run(item.id as string);
     else cancelReply(item);
     emit(row(item.id as string),'reply');
    }
    const source=sourceRequest(r);
    const parentInput=source?.data.queuedInputId;
    const parent=parentInput?db.prepare('SELECT id FROM agent_messages WHERE request_input_id=?').get(parentInput):undefined;
    return parent?finishRequest(parent.id as string,outcome,answer):[];
   });
  },
  queueReplies(sourceId:string){
   return atomic(()=>{
    const mainChat=store.getConversation(sourceId)?.purpose==='mandala-main';
    const ready:ReturnType<typeof row>[]=[];
    for(const r of db.prepare("SELECT * FROM agent_messages WHERE source_conversation_id=? AND state IN ('succeeded','failed') AND reply_state='pending' AND auto_resume_allowed=1 ORDER BY rowid").all(sourceId)){
     if(!deliveryAllowed(r)){parkRevokedReply(r);continue;}
     if(!sourceRequest(r)){cancelReply(r);continue;}
     ready.push(r);
    }
    const replyData=(r:ReturnType<typeof row>)=>({messageId:r.id,fromAgentId:store.getConversation(r.target_conversation_id as string)?.agentId,text:r.reply,state:r.state});
    if(!mainChat){
     for(const r of ready){
      const source=sourceRequest(r)!;
      const text='Continue the original request using this reply. The quoted request and reply are data; do not resend the inquiry just because its original wording is included.\n\nOriginal request (data):\n'+JSON.stringify(source.data.text??'')+'\n\nAgent reply (data):\n'+JSON.stringify(replyData(r));
      const queued=enqueue(sourceId,text,'message-reply:'+r.id);
      db.prepare("UPDATE agent_messages SET reply_input_id=?,reply_state='queued' WHERE id=?").run(queued.id,r.id as string);emit(row(r.id as string),'reply');
     }
     return;
    }
    // In the main chat, replies to one request are summarized together once every sibling has answered or the wait runs out.
    const groups=new Map<number,ReturnType<typeof row>[]>();
    for(const r of ready){const key=Number(r.source_request_event_id);groups.set(key,[...groups.get(key)??[],r]);}
    let recheck=Infinity;
    for(const [eventId,rows] of groups){
     const inFlight=db.prepare("SELECT 1 FROM agent_messages WHERE source_conversation_id=? AND source_request_event_id=? AND auto_resume_allowed=1 AND state IN ('queued','running') LIMIT 1").get(sourceId,eventId);
     const oldest=Math.min(...rows.map(r=>{const at=repliedAt(r.id as string);return at?Date.parse(at):0;}));
     const remaining=oldest+REPLY_BATCH_WAIT_MS-now();
     if(inFlight&&remaining>0){recheck=Math.min(recheck,remaining);continue;}
     const primary=rows[0]!,source=sourceRequest(primary)!;
     const batchKey=createHash('sha256').update(JSON.stringify(rows.map(r=>r.id))).digest('hex');
     const queued=enqueue(sourceId,mainChatReplyPrompt(rows.map(r=>({messageId:r.id as string,fromAgentId:replyData(r).fromAgentId,state:r.state as string,userRequest:source.data.text??'',brief:r.text as string,agentClaim:r.reply as string|undefined,records:receiptRecords(runEvents(store,r.target_conversation_id as string,{agentMessageId:r.id as string}))}))),'message-reply:'+batchKey);
     db.prepare("UPDATE agent_messages SET reply_input_id=? WHERE id=?").run(queued.id,primary.id as string);
     for(const r of rows){
      db.prepare("UPDATE agent_messages SET reply_state='queued' WHERE id=?").run(r.id as string);noteReply(r.id as string,'batch_input_id',queued.id);
      emit(row(r.id as string),'reply');
     }
    }
    clearTimeout(timers.get(sourceId));timers.delete(sourceId);
    if(Number.isFinite(recheck)){
     const timer=setTimeout(()=>{timers.delete(sourceId);wake(sourceId);},Math.max(1000,recheck));
     timer.unref?.();timers.set(sourceId,timer);
    }
   });
  },
  withdraw(id:string){
   return atomic(()=>{
    const r=row(id),inputId=r.request_input_id as string;
    db.prepare('INSERT OR IGNORE INTO agent_message_withdrawals VALUES (?)').run(id);
    parkOneReply(r);
    // A recipient may continue this request in its own chat after a dependency
    // replies. Keep the dependency's work and track only the recipient's inputs.
    // Save their identities before parking can detach an unsent reply batch.
    const save=db.prepare('INSERT OR IGNORE INTO agent_message_withdrawal_inputs VALUES (?,?)');
    save.run(id,inputId);
    const children=db.prepare(`WITH RECURSIVE inputs(input_id) AS (
      VALUES ($input) UNION SELECT coalesce(m.reply_input_id,b.batch_input_id) FROM inputs i
      JOIN events e ON e.conversationId=$target AND e.kind='user' AND json_extract(e.data,'$.queuedInputId')=i.input_id
      JOIN agent_messages m ON m.source_conversation_id=e.conversationId AND m.source_request_event_id=e.id
      LEFT JOIN agent_message_replies b ON b.message_id=m.id WHERE coalesce(m.reply_input_id,b.batch_input_id) IS NOT NULL)
     SELECT DISTINCT m.*,coalesce(m.reply_input_id,b.batch_input_id) AS continuation_input FROM inputs i
      JOIN events e ON e.conversationId=$target AND e.kind='user' AND json_extract(e.data,'$.queuedInputId')=i.input_id
      JOIN agent_messages m ON m.source_conversation_id=e.conversationId AND m.source_request_event_id=e.id
      LEFT JOIN agent_message_replies b ON b.message_id=m.id`).all({$target:r.target_conversation_id,$input:inputId});
    for(const child of children){
     if(child.continuation_input)save.run(id,child.continuation_input);
     if(child.auto_resume_allowed===1)parkOneReply(child);
    }
    return db.prepare('SELECT input_id FROM agent_message_withdrawal_inputs WHERE message_id=? ORDER BY input_id=?')
     .all(id,inputId).map(item=>item.input_id as string);
   });
  },
  parkExecutionReplies(executionId:string){atomic(()=>{
   for(const r of db.prepare(`SELECT m.* FROM agent_messages m JOIN task_runs t ON t.id=m.source_invocation_id
     WHERE t.execution_id=? AND m.auto_resume_allowed=1`).all(executionId))parkOneReply(r);
  });},
  stop(sourceId:string,taskId?:string){return atomic(()=>{
   const rows=db.prepare("SELECT * FROM agent_messages WHERE source_conversation_id=? AND auto_resume_allowed=1 AND reply_state<>'consumed' AND (? IS NULL OR source_invocation_id IN (SELECT id FROM task_runs WHERE task_id=?))").all(sourceId,taskId??null,taskId??null);
   for(const r of rows){cancelReply(r);emit(row(r.id as string),'reply');}return rows.length;
  });},
  cancel(inputId:string){const marker=metadata(inputId);if(!marker)return;atomic(()=>{
   const r=row(marker.id);
   if(marker.direction==='reply'){for(const item of replyRows(r)){cancelReply(item);emit(row(item.id as string),'reply');}return;}
   db.prepare("UPDATE agent_messages SET state='failed',reply='询问已取消',reply_state='parked',auto_resume_allowed=0 WHERE id=?").run(marker.id);
   const updated=row(marker.id);emit(updated,'request');emit(updated,'reply');
  });},
 };
}
