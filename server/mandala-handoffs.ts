import {isHumanInput} from '../shared/tasks';
import type {Config,Conversation} from '../shared/types';
import {effectiveRuntime,enabledRuntimes} from '../shared/runtimes';
import {DomainError} from '../shared/workspace-contracts';
import type {createAgentMessages,InquiryFiles} from './agent-messages';
import {createCollaborationHandoffs,type HandoffCommand,type HandoffHost,type HandoffSource} from './collaboration-handoffs';
import {isSystemAgent} from './conversation-context';
import {mandalaContextBoundary} from './mandala';
import type {createMandalaCoordination} from './mandala-coordination';
import type {Store} from './store';
import type {createTasks} from './tasks';
import {workspacePrincipal} from './workspace-identity';

type Options={
 store:Store;config:()=>Config;closed:()=>boolean;
 tasks:ReturnType<typeof createTasks>;messages:ReturnType<typeof createAgentMessages>;
 coordination:ReturnType<typeof createMandalaCoordination>;
 authorizeChat:(id:string)=>void;
 authorizeFiles:(files:InquiryFiles,agentId:string,projectId:string)=>void;
 createInquiryChat:(config:Config,agentId:string,projectId:string|null)=>Conversation;
 release:HandoffHost['release'];
 transfer:(id:string,agentId:string,projectId:string|null,request:string,key:string,assertActive:()=>void)=>Promise<{executionId:string;conversationId:string}>;
 wake:(id:string)=>void;
};
const unavailable=()=>new DomainError('collaboration_unavailable',403,'The selected dispatch is unavailable to this conversation');
export function createMandalaHandoffs(options:Options){
 const {store,tasks,messages,coordination}=options,db=store.database,owner=workspacePrincipal(store);
 // B can be queued shortly before its final receipt, including across a restart.
 // Derive provenance from the accepted dispatch key and exact recipient, so that
 // both that first submission and subsequent reuse of B's native chat are covered.
 const inheritedProjects=(conversationId:string)=>{
  const rows=db.prepare(`SELECT json_extract(h.data,'$.intent.briefProjectIds') AS projects
    FROM agent_messages b JOIN collaboration_handoffs h ON h.id=substr(b.command_key,9) AND h.origin_kind='message'
    WHERE b.target_conversation_id=? AND b.command_key GLOB 'handoff:*'
     AND b.source_conversation_id=h.source_conversation_id AND b.source_request_event_id=h.source_event_id
   UNION ALL SELECT json_extract(h.data,'$.intent.briefProjectIds')
    FROM task_executions b JOIN task_executions a ON a.superseded_by_execution_id=b.id
    JOIN collaboration_handoffs h ON h.id=substr(b.command_key,9) AND h.origin_kind='execution' AND h.origin_id=a.id
    WHERE b.conversation_id=? AND b.command_key GLOB 'handoff:*'`).all(conversationId,conversationId);
  return [...new Set(rows.flatMap(row=>row.projects?JSON.parse(row.projects as string) as string[]:[]))];
 };
 db.exec("CREATE INDEX IF NOT EXISTS agent_message_handoff_target ON agent_messages(target_conversation_id) WHERE command_key GLOB 'handoff:*'");
 const assertProjectAccess=(config:Config,agentId:string,projectIds:string[])=>{
  if(projectIds.some(id=>!config.projects.some(p=>p.id===id&&!p.archivedAt&&p.agentIds.includes(agentId))))throw unavailable();
 };
 function currentSource(source:HandoffSource){
  const config=options.config(),main=store.getConversation(source.conversationId);
  const boundary=mandalaContextBoundary(store,source.conversationId);
  const human=db.prepare("SELECT data FROM events WHERE conversationId=? AND id=? AND kind='user' AND superseded=0 AND id>?")
   .get(source.conversationId,source.eventId,boundary);
  const data=human&&JSON.parse(human.data as string);
  if(options.closed()||main?.purpose!=='mandala-main'||!isSystemAgent(config,main.agentId)||!data||data.invocationId!==source.invocationId||!isHumanInput(data))throw unavailable();
  return {config,boundary};
 }
 function inspect(source:HandoffSource,cmd:HandoffCommand,{config,boundary}=currentSource(source)){
  const recipient=(id:string,projectId:string,forDispatch:boolean)=>{
   const agent=config.agents.find(agent=>agent.id===id),project=config.projects.find(project=>project.id===projectId);
   if(!agent||agent.archivedAt||agent.systemRole||cmd.kind==='message'&&agent.temporary||
    projectId&&(!project||project.archivedAt||!project.agentIds.includes(id)))throw unavailable();
   if(forDispatch&&(!enabledRuntimes(config).includes(agent.defaultCli)||effectiveRuntime(agent.defaultCli,agent.runtime,config.runtimeDefaults).gateway==='unavailable'))
    throw new DomainError('specialist_unavailable',422,'Destination runtime is unavailable');
   return {agentId:agent.id,agentName:agent.name};
  };
  let conversationId:string,request:string,policy:'notify'|'resume'='notify';
  if(cmd.kind==='message'){
   const row=db.prepare(`SELECT m.text,m.policy,m.target_conversation_id FROM agent_messages m
    JOIN events e ON e.id=m.source_request_event_id AND e.conversationId=m.source_conversation_id
    WHERE m.id=? AND m.source_conversation_id=? AND e.id>? AND e.superseded=0
     AND NOT EXISTS(SELECT 1 FROM task_executions x WHERE x.conversation_id=m.target_conversation_id AND x.superseded_by_execution_id IS NOT NULL)`)
    .get(cmd.originId,source.conversationId,boundary);
   if(!row)throw unavailable();
   conversationId=row.target_conversation_id as string;request=row.text as string;policy=row.policy as typeof policy;
  }else{
   const row=db.prepare('SELECT conversation_id,task_id FROM task_executions WHERE id=? AND superseded_by_execution_id IS NULL').get(cmd.originId);
   if(!row||!coordination.delegatedChats(source.conversationId,{conversationId:row.conversation_id as string}).length)throw unavailable();
   const execution=tasks.getExecution(owner,cmd.originId);
   if(cmd.destination&&['completed','cancelled'].includes(tasks.getTask(owner,execution.taskId).state))throw new DomainError('goal_not_active',409,'The goal is closed');
   conversationId=execution.conversationId;request=execution.request;
  }
  const old=store.getConversation(conversationId);
  if(!old||old.archivedAt)throw unavailable();
  options.authorizeChat(old.id);
  const from={...recipient(old.agentId,old.projectId,false),conversationId:old.id,...(cmd.kind==='message'?{messageId:cmd.originId}:{})};
  const target=cmd.destination,to=target?recipient(target.agentId,target.projectId??'',true):undefined;
  const sourceFiles=cmd.kind==='message'?messages.sourceFiles(cmd.originId):undefined;
  const inherited=cmd.kind==='message'?messages.inheritedFiles(source.conversationId,cmd.originId):[];
  if(target&&sourceFiles)options.authorizeFiles(sourceFiles,target.agentId,target.projectId??'');
  if(target)for(const item of inherited)options.authorizeFiles(item,target.agentId,target.projectId??'');
  // The replacement receives the original brief verbatim, even when its own
  // work directory is elsewhere. Preserve the brief's original Project scope.
  const briefProjectIds=[...new Set([...inheritedProjects(old.id),...(old.projectId?[old.projectId]:[])])];
  if(target)assertProjectAccess(config,target.agentId,briefProjectIds);
  const text=target?request+'\n\nUser correction / 用户更正\n'+target.correction:request;
  if(target&&cmd.kind==='message'&&text.length>65536)throw new DomainError('invalid_message',422,'Combined inquiry exceeds the message limit');
  return {config,from,to,request,text,policy,briefProjectIds,sourceFiles,inherited};
 }
 const handoffs=createCollaborationHandoffs(store,{
  closed:options.closed,
  describe(source,cmd){
   const active=currentSource(source);
   // Withdrawing a known, owned dispatch needs no replay of a retired native
   // context. Keep its former recipient, topic and files out of the new receipt.
   if(cmd.kind==='message'&&!cmd.destination&&active.boundary&&db.prepare(`
    SELECT 1 FROM agent_messages m
    WHERE m.id=? AND m.source_conversation_id=? AND m.source_request_event_id<=?
      AND EXISTS (SELECT 1 FROM events r WHERE r.conversationId=m.source_conversation_id AND r.id>m.source_request_event_id
        AND r.kind='metadata' AND r.superseded=0 AND json_extract(r.data,'$.nativeContextReset.reason')='receipt_access_revoked')`
   ).get(cmd.originId,source.conversationId,active.boundary)&&messages.hasFileEvidence(source.conversationId,cmd.originId))return {from:{messageId:cmd.originId}};
   const {from,to,request,briefProjectIds}=inspect(source,cmd,active);
   return {from,...(to?{to}:{}),taskTitle:request.split('\n')[0].slice(0,120),briefProjectIds};
  },
  reserve(kind,id){
   if(kind==='message')messages.withdraw(id);
   else{tasks.withdrawExecution(owner,id);messages.parkExecutionReplies(id);}
  },
  authorize:intent=>{inspect(intent.source,intent);},
  release:options.release,
  completed(kind,id){
   const row=kind==='message'?db.prepare('SELECT state FROM agent_messages WHERE id=?').get(id):
    db.prepare('SELECT state FROM task_runs WHERE execution_id=? ORDER BY attempt DESC LIMIT 1').get(id);
   return row?.state==='succeeded';
  },
  findReplacement(intent,key){
   if(intent.kind==='execution'){
    const row=db.prepare(`SELECT b.id,b.conversation_id FROM task_executions a JOIN task_executions b ON a.superseded_by_execution_id=b.id
     WHERE a.id=? AND a.task_id=b.task_id AND b.command_key=? AND b.agent_id=? AND b.project_id IS ?`)
     .get(intent.originId,key,intent.destination!.agentId,intent.destination!.projectId);
    if(row)return {id:row.id as string,conversationId:row.conversation_id as string};
   }else{
    const row=db.prepare(`SELECT id,target_conversation_id FROM agent_messages WHERE source_conversation_id=? AND source_request_event_id=? AND command_key=?`)
     .get(intent.source.conversationId,intent.source.eventId,key);
    if(row)return {id:row.id as string,conversationId:row.target_conversation_id as string};
   }
  },
  async dispatch(intent,key){
   const target=intent.destination!,{source}=intent;
   const {config,text,policy,sourceFiles,inherited}=inspect(source,intent);
   if(intent.kind==='execution'){
    const run=await options.transfer(intent.originId,target.agentId,target.projectId,text,key,()=>{inspect(source,intent);});
    return {id:run.executionId,conversationId:run.conversationId};
   }
   const message=store.transaction(()=>{
    const chat=options.createInquiryChat(config,target.agentId,target.projectId);
    return messages.create(source.conversationId,chat.id,{targetAgentId:target.agentId,targetProjectId:target.projectId,text,policy,sourceFiles:sourceFiles?.refs},
     {eventId:source.eventId,invocationId:source.invocationId},key,sourceFiles?.eventId,inherited.map(item=>item.messageId));
   });
   options.wake(message.targetConversationId);
   return {id:message.id,conversationId:message.targetConversationId};
  },
 });
 return {...handoffs,authorizeReceiver(id:string){
  const projects=inheritedProjects(id);
  if(projects.length){
   const receiver=store.getConversation(id);
   if(!receiver||receiver.archivedAt)throw unavailable();
   assertProjectAccess(options.config(),receiver.agentId,projects);
  }
 }};
}
