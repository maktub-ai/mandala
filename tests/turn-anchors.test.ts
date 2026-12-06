import {expect,test} from 'vitest';
import type {ChatMessage,ChatTurn} from '../shared/chat-turns';
import type {DisplayEvent} from '../shared/types';
import {orderAnchors,relatesTo,resultAnchors,routedTo,sequenceSlots,turnAnchors} from '../src/turn-anchors';

const meta=(id:number,data:unknown):DisplayEvent=>({id,conversationId:'main',kind:'metadata',data,createdAt:'2026-12-06T00:00:00Z'});
const turn=(key:number,messages:Partial<ChatMessage>[],events:DisplayEvent[]=[]):ChatTurn=>({key,messages:messages as ChatMessage[],events,blocks:[]});

test('a turn is labelled by what Mandala did: follow-up beats delegation beats reads, self and duplicates drop', ()=>{
 const t=turn(1,[
  {kind:'user',key:1,text:'看看首页',referenceItems:[{kind:'chat',objectId:'ref'} as never]},
  {kind:'agent_message',key:2,agentMessage:{id:'m1',direction:'sent',targetConversationId:'chat-a',followUp:true} as never},
  {kind:'agent_message',key:3,agentMessage:{id:'m2',direction:'sent',targetConversationId:'chat-b'} as never},
 ],[
  meta(4,{conversationRead:'chat-a'}),meta(5,{conversationRead:'main'}),
  meta(6,{operationResult:{kind:'task',state:'succeeded',command:'mandala_delegate',facts:{conversationId:'chat-c'},path:'/tasks/t1'}}),
  meta(7,{operationResult:{kind:'task',state:'failed',command:'mandala_delegate',facts:{conversationId:'chat-x'}}}),
 ]);
 const anchors=turnAnchors(t,{self:'main'});
 expect(anchors.map(a=>[a.conversationId,a.source])).toEqual([['chat-a','followUp'],['chat-b','delegate'],['chat-c','delegate'],['ref','reference']]);
 expect(anchors.find(a=>a.conversationId==='chat-c')?.taskId).toBe('t1');
 expect(routedTo(anchors).map(a=>a.conversationId)).toEqual(['chat-a','chat-b','chat-c']);
 expect(relatesTo(anchors,'ref')).toBe(true);
});

test('task starts without a recorded chat fall back to the task\'s latest execution chat', ()=>{
 const t=turn(1,[],[meta(1,{operationResult:{kind:'task',state:'succeeded',command:'task_start',facts:{},path:'/tasks/t9'}})]);
 expect(turnAnchors(t,{tasks:[{id:'t9',conversationIds:['old','new']}]})).toEqual([{conversationId:'new',source:'delegate',taskId:'t9'}]);
 expect(turnAnchors(t,{tasks:[{id:'t9'}]})).toEqual([]);
});

test('summaries inherit the chats whose replies they summarize; receipts label their own report', ()=>{
 const t=turn(2,[{kind:'agent_message',key:1,text:'总结'}]);
 expect(turnAnchors(t,{summarized:[{id:'r',direction:'reply',targetConversationId:'chat-a'} as never]})).toEqual([{conversationId:'chat-a',source:'receipt'}]);
 expect(resultAnchors({conversationId:'chat-a',taskId:'t'},'main')).toEqual([{conversationId:'chat-a',source:'receipt',taskId:'t'}]);
 expect(resultAnchors({conversationId:'main',taskId:'t'},'main')).toEqual([]);
});

test('repeated labels for the same single chat shrink, a general reply or a multi-chat label breaks the run', ()=>{
 const a=[{conversationId:'a',source:'receipt' as const}],b=[{conversationId:'b',source:'receipt' as const}];
 const slots=sequenceSlots([{id:'1',anchors:a},{id:'2',anchors:a},{id:'3',anchors:[],breaks:true},{id:'4',anchors:a},{id:'5',anchors:[...a,...b]},{id:'6',anchors:a},{id:'7',anchors:[]},{id:'8',anchors:a}]);
 expect([...slots.values()].map(s=>s.compact)).toEqual([false,true,false,false,false,false,false,true]);
 expect(orderAnchors([...a,{conversationId:'a',source:'followUp'}])).toEqual([{conversationId:'a',source:'followUp'}]);
});
