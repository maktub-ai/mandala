import type {ChatMessage,ChatTurn} from '../shared/chat-turns';
import type {ConversationResult} from '../shared/conversation-results';
import type {OperationResult} from '../shared/operation-results';

/**
 * Which conversation a Mandala turn is about. Anchors come only from what the host recorded
 * Mandala doing (follow-ups, delegations, receipts, references, reads); the model never names them.
 */
export type AnchorSource='followUp'|'delegate'|'receipt'|'request'|'reference'|'read';
export type TurnAnchor={conversationId:string;source:AnchorSource;taskId?:string};
/** One place in the stream that shows a label: a turn, or a task receipt rendered on its own. */
export type AnchorSlot={id:string;anchors:TurnAnchor[];compact:boolean};

const rank:Record<AnchorSource,number>={followUp:0,delegate:1,receipt:2,request:3,reference:4,read:5};
const taskStarts=new Set(['mandala_delegate','mandala_takeover','task_start','task_assign','task_execution_add']);

type Reply=NonNullable<ChatMessage['agentMessage']>;
/** Only what anchors need from a task; the control view may omit conversationIds. */
export type AnchorTask={id:string;conversationIds?:readonly string[]};
type Context={self?:string;tasks?:readonly AnchorTask[];summarized?:readonly Reply[]};

/** Same conversation once, strongest evidence first, earliest first within one kind. */
export function orderAnchors(anchors:readonly TurnAnchor[],self?:string):TurnAnchor[]{
 const best=new Map<string,{anchor:TurnAnchor;index:number}>();
 anchors.forEach((anchor,index)=>{
  if(!anchor.conversationId||anchor.conversationId===self)return;
  const current=best.get(anchor.conversationId);
  if(!current||rank[anchor.source]<rank[current.anchor.source])best.set(anchor.conversationId,{anchor:current?{...anchor,taskId:anchor.taskId??current.anchor.taskId}:anchor,index:current?.index??index});
 });
 return [...best.values()].sort((a,b)=>rank[a.anchor.source]-rank[b.anchor.source]||a.index-b.index).map(item=>item.anchor);
}

function messageAnchor(m:Reply):TurnAnchor|undefined{
 if(m.direction==='request')return m.sourceConversationId?{conversationId:m.sourceConversationId,source:'request'}:undefined;
 if(!m.targetConversationId)return;
 if(m.direction==='reply')return {conversationId:m.targetConversationId,source:'receipt'};
 return {conversationId:m.targetConversationId,source:m.followUp?'followUp':'delegate'};
}

/** Anchors of one turn, excluding task receipts, which carry their own label. */
export function turnAnchors(turn:ChatTurn,{self,tasks=[],summarized=[]}:Context={}):TurnAnchor[]{
 const found:TurnAnchor[]=[];
 for(const message of turn.messages){
  if(message.agentMessage){const anchor=messageAnchor(message.agentMessage);if(anchor)found.push(anchor);}
  if(message.kind==='user'&&!message.source)for(const item of message.referenceItems??[])if(item.kind==='chat'&&item.objectId)found.push({conversationId:item.objectId,source:'reference'});
 }
 for(const reply of summarized){const anchor=messageAnchor(reply);if(anchor)found.push(anchor);}
 for(const event of turn.events){
  if(event.kind!=='metadata')continue;
  const data=event.data as {operationResult?:OperationResult;conversationRead?:string;collaborationScopes?:{targetConversationId?:string}[]};
  const result=data.operationResult;
  if(result?.kind==='task'&&result.state==='succeeded'&&taskStarts.has(result.command)){
   const taskId=result.path?.startsWith('/tasks/')?decodeURIComponent(result.path.slice(7)):undefined;
   const task=taskId?tasks.find(item=>item.id===taskId):undefined;
   const conversationId=result.facts.conversationId??task?.conversationIds?.at(-1);
   if(conversationId)found.push({conversationId,source:'delegate',taskId});
  }
  if(typeof data.conversationRead==='string')found.push({conversationId:data.conversationRead,source:'read'});
  for(const scope of data.collaborationScopes??[])if(scope.targetConversationId)found.push({conversationId:scope.targetConversationId,source:'read'});
 }
 return orderAnchors(found,self);
}

export function resultAnchors(item:Pick<ConversationResult,'conversationId'|'taskId'>,self?:string):TurnAnchor[]{
 return item.conversationId&&item.conversationId!==self?[{conversationId:item.conversationId,source:'receipt',taskId:item.taskId}]:[];
}

/** Where the user's message was routed: the follow-ups and delegations Mandala made in this turn. */
export function routedTo(anchors:readonly TurnAnchor[]){return anchors.filter(anchor=>anchor.source==='followUp'||anchor.source==='delegate');}

/**
 * Labels in reading order. A label naming the same single conversation as the label just before it
 * shrinks to the identity mark. A slot with no anchors (Mandala's general reply) breaks the run, as
 * does a label naming several conversations.
 */
export function sequenceSlots(slots:readonly {id:string;anchors:TurnAnchor[];breaks?:boolean}[]):Map<string,AnchorSlot>{
 const out=new Map<string,AnchorSlot>();let previous:string|null=null;
 for(const slot of slots){
  const single=slot.anchors.length===1?slot.anchors[0].conversationId:null;
  out.set(slot.id,{id:slot.id,anchors:slot.anchors,compact:!!single&&single===previous});
  if(slot.anchors.length)previous=single;else if(slot.breaks)previous=null;
 }
 return out;
}

export const relatesTo=(anchors:readonly TurnAnchor[]|undefined,conversationId:string)=>!!anchors?.some(anchor=>anchor.conversationId===conversationId);
