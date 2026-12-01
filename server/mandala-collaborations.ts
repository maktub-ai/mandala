import type {Config} from '../shared/types';
import {DomainError} from '../shared/workspace-contracts';
import type {createAgentMessages} from './agent-messages';
import type {DispatchKind} from './collaboration-handoffs';
import type {createMandalaCoordination} from './mandala-coordination';
import {isRoutingSpecialist} from './mandala-directory';

type Address={targetAgentId:string;targetProjectId:string|null;targetConversationId:string};
export type OriginalChatGrant={eventId:number;taskId?:string};
export type CollaborationScope=Address & {runId?:string;originalChat?:OriginalChatGrant};
type Candidate=Address & {createdAt:string;state:string;topic:string;request?:string;lastReply?:string;
 openItem?:string;waitingReason?:string;messageId?:string;executionId?:string;runId?:string;taskId?:string;receiptId?:string;originalChats?:OriginalChatGrant[]};
type Sources={
 messages:ReturnType<typeof createAgentMessages>;coordination:ReturnType<typeof createMandalaCoordination>;
 retiring:(kind:DispatchKind,id:string)=>boolean;authorizeReceiver:(id:string)=>void;receiptSummary:(id:string)=>string;
 originalChat:(targetId:string,messageId:string)=>OriginalChatGrant|undefined;
};
const excerpt=(text:string|undefined,limit:number)=>{
 if(!text)return undefined;
 const points=Array.from(text);
 if(points.length<=limit)return text;
 const half=Math.floor(limit/2);
 return points.slice(0,half).join('')+'…'+points.slice(-(limit-half-1)).join('');
};

// This is outbound collaboration data already attributable to the main chat. Never read the
// recipient's native transcript, its workspace, or its private memory to infer a topic or answer.
export function mandalaCollaborationContext(sourceId:string,boundary:number,config:Config,sources:Sources,maxBytes=8192){
 const receivers=new Map<string,boolean>();
 const eligible=({targetAgentId,targetProjectId,targetConversationId}:Address)=>{
  const agent=config.agents.find(a=>a.id===targetAgentId);
  if(!agent||!isRoutingSpecialist(config,agent)||targetProjectId&&!config.projects.some(p=>
   p.id===targetProjectId&&!p.archivedAt&&p.agentIds.includes(targetAgentId)))return false;
  if(!receivers.has(targetConversationId)){
   try{sources.authorizeReceiver(targetConversationId);receivers.set(targetConversationId,true);}
   catch(error){if(!(error instanceof DomainError&&error.status===403))throw error;receivers.set(targetConversationId,false);}
  }
  return receivers.get(targetConversationId);
 };
 const candidates:Candidate[]=[];
 for(const route of sources.messages.recentCollaborations(sourceId,boundary,24)){
  if(!eligible(route)||sources.retiring('message',route.messageId))continue;
  const {request,lastReply,firstMessageId,replyMessageId,...address}=route;
  try{
   const messageIds=new Set([route.messageId,firstMessageId,...(replyMessageId?[replyMessageId]:[])]);
   const originalChats=[...messageIds].flatMap(id=>{const grant=sources.originalChat(route.targetConversationId,id);return grant?[grant]:[];});
   candidates.push({...address,request:request!==route.topic?request:undefined,lastReply:lastReply??undefined,originalChats});
  }catch(error){if(!(error instanceof DomainError&&error.status===403))throw error;}
 }
 for(const route of sources.coordination.recentCollaborations(sourceId,boundary,24)){
  if(!eligible(route)||sources.retiring('execution',route.executionId))continue;
  const {receiptId,openItem,waitingReason,...address}=route;
  const candidate:Candidate={...address,openItem:openItem??undefined,waitingReason:waitingReason??undefined};
  if(receiptId){
   try{candidate.lastReply=sources.receiptSummary(receiptId);candidate.receiptId=receiptId;}
   catch(error){if(!(error instanceof DomainError&&(error.status===403||error.code==='receipt_scope_changed')))throw error;}
  }
  candidates.push(candidate);
 }
 const recent=candidates.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,12);
 const encode=(limit:number)=>recent.map(({receiptId,createdAt,topic,request,lastReply,openItem,originalChats,...address})=>
  ({...address,targetAgentName:excerpt(config.agents.find(a=>a.id===address.targetAgentId)?.name,Math.min(limit,80)),
   targetProjectName:excerpt(config.projects.find(p=>p.id===address.targetProjectId)?.name,Math.min(limit,80)),
   topic:excerpt(topic,limit),request:excerpt(request,limit),lastReply:excerpt(lastReply,limit),openItem:excerpt(openItem,limit)}));
 const block=(rows:ReturnType<typeof encode>)=>'MANDALA_COLLABORATIONS_JSON:\n'+JSON.stringify(rows).replaceAll('<','\\u003c');
 // Reduce excerpts across the set before dropping a thread. Long reports from B must leave room for C.
 for(const limit of [384,160,72,36]){
  const rows=encode(limit);
  while(rows.length){
   const text=block(rows);
   if(Buffer.byteLength(text)<=maxBytes){
    const included=recent.slice(0,rows.length);
    const scopes:CollaborationScope[]=included.flatMap(({targetConversationId,targetAgentId,targetProjectId,runId,originalChats})=>{
     const scope={targetConversationId,targetAgentId,targetProjectId,...(runId?{runId}:{})};
     return originalChats?.length?originalChats.map(originalChat=>({...scope,originalChat})):[scope];
    });
    return {text,scopes,receiptIds:included.flatMap(row=>row.receiptId?[row.receiptId]:[])};
   }
   if(limit!==36)break;
   rows.pop();
  }
 }
 return {text:'',scopes:[] as CollaborationScope[],receiptIds:[] as string[]};
}
