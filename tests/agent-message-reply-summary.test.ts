import {afterEach,expect,test} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore,type Store} from '../server/store';
import {createTasks} from '../server/tasks';
import {createAgentMessages,REPLY_BATCH_WAIT_MS} from '../server/agent-messages';
import type {QueuedInput} from '../shared/tasks';

let home:string,store:Store;
afterEach(()=>{store?.close();rmSync(home,{recursive:true,force:true});});

function fixture(purpose?:'mandala-main'){
 home=mkdtempSync(join(tmpdir(),'mana-reply-summary-'));store=openStore(home);createTasks(store);
 store.database.exec('CREATE TABLE IF NOT EXISTS task_user_inputs(id TEXT PRIMARY KEY,state TEXT);CREATE TABLE IF NOT EXISTS task_directory_claims(kind TEXT,owner_id TEXT,submitted INTEGER);CREATE TABLE IF NOT EXISTS task_input_invocations(input_id TEXT,native_turn_id TEXT)');
 const chat=(p?:'mandala-main')=>store.createConversation({projectId:'',agentId:'agent',cli:'codex',model:null,...(p?{purpose:p}:{})});
 const source=chat(purpose),first=chat(),second=chat(),queued:QueuedInput[]=[],woken:string[]=[];
 let clock=Date.parse('2026-11-25T00:00:00Z');
 const messages=createAgentMessages(store,(conversationId,text)=>{const input:QueuedInput={id:'input-'+queued.length,conversationId,text,state:'queued',createdAt:'2026-11-25T00:00:00Z'};queued.push(input);return input;},()=>true,id=>woken.push(id),()=>clock);
 const request=store.appendEvent(source.id,'user',{text:'长对话滚动很卡，能这周修掉吗？'});
 const a=messages.create(source.id,first.id,{targetAgentId:'researcher',text:'Diagnose the rendering'},{eventId:request.id,invocationId:'inv'},'ask-a');
 const b=messages.create(source.id,second.id,{targetAgentId:'tester',text:'Add a benchmark'},{eventId:request.id,invocationId:'inv'},'ask-b');
 return {source,queued,woken,messages,a,b,advance:(ms:number)=>{clock+=ms;}};
}

test('main chat asks for a contextual summary of all sibling replies in one continuation',()=>{
 const {source,queued,messages,a,b}=fixture('mandala-main');
 messages.finish(queued[0].id,'succeeded','Long diagnostic report');messages.queueReplies(source.id);
 expect(queued).toHaveLength(2);
 expect(messages.get(a.id).replyState).toBe('pending');
 messages.finish(queued[1].id,'succeeded','Benchmark added');messages.queueReplies(source.id);
 expect(queued).toHaveLength(3);
 const continuation=queued[2];
 expect(continuation.text).toContain('in the context of their original request');
 expect(continuation.text).toContain('Receipt writing (host guidance for this turn)');
 expect(continuation.text).toContain('"userRequest":"长对话滚动很卡，能这周修掉吗？"');
 expect(continuation.text).toContain('Long diagnostic report');
 expect(continuation.text).toContain('Benchmark added');
 expect(messages.metadata(continuation.id)).toMatchObject({id:a.id,direction:'reply',batchIds:[a.id,b.id]});
 expect(messages.eligible(continuation)).toBe(true);
 messages.finish(continuation.id,'succeeded','Summary');
 expect([messages.get(a.id).replyState,messages.get(b.id).replyState]).toEqual(['consumed','consumed']);
});

test('main chat summarizes the replies that arrived once a sibling exceeds the wait',()=>{
 const {source,queued,woken,messages,a,b,advance}=fixture('mandala-main');
 messages.finish(queued[0].id,'succeeded','Report');messages.queueReplies(source.id);
 expect(queued).toHaveLength(2);
 advance(REPLY_BATCH_WAIT_MS+1);messages.queueReplies(source.id);
 expect(queued).toHaveLength(3);
 expect(messages.metadata(queued[2].id)).toEqual({id:a.id,direction:'reply',sourceRequestEventId:expect.any(Number)});
 expect(messages.get(b.id).replyState).toBe('pending');
 expect(woken).toEqual([]);
});

test('cancelling a batched continuation parks every reply it carried',()=>{
 const {source,queued,messages,a,b}=fixture('mandala-main');
 messages.finish(queued[0].id,'succeeded','One');messages.finish(queued[1].id,'succeeded','Two');messages.queueReplies(source.id);
 messages.cancel(queued[2].id);
 expect([messages.get(a.id).replyState,messages.get(b.id).replyState]).toEqual(['parked','parked']);
});

test.each(['primary','sibling'])('withdrawing just the %s answer from a queued summary preserves the other reply',which=>{
 const {source,queued,messages,a,b}=fixture('mandala-main');
 messages.finish(queued[0].id,'succeeded','First report');messages.finish(queued[1].id,'succeeded','Second report');messages.queueReplies(source.id);
 const old=queued[2];
 store.database.prepare("INSERT INTO task_user_inputs(id,state) VALUES (?,'queued')").run(old.id);
 const [withdrawn,kept]=which==='primary'?[a,b]:[b,a];
 messages.withdraw(withdrawn.id);messages.queueReplies(source.id);
 expect(messages.get(withdrawn.id)).toMatchObject({state:'succeeded',reply:which==='primary'?'First report':'Second report',replyState:'parked'});
 expect(messages.eligible(old)).toBe(false);
 expect(queued).toHaveLength(4);
 expect(queued[3].text).toContain(which==='primary'?'Second report':'First report');
 expect(queued[3].text).not.toContain(which==='primary'?'First report':'Second report');
 messages.finish(queued[3].id,'succeeded','Summary');
 expect(messages.get(kept.id).replyState).toBe('consumed');
});

test('keeps a submitted summary and its surviving answer when a legacy input only has a native turn binding',()=>{
 const {source,queued,messages,a,b}=fixture('mandala-main');
 messages.finish(queued[0].id,'succeeded','First report');messages.finish(queued[1].id,'succeeded','Second report');messages.queueReplies(source.id);
 const input=queued[2];
 store.database.prepare("INSERT INTO task_user_inputs(id,state) VALUES (?,'running')").run(input.id);
 store.database.prepare("INSERT INTO task_input_invocations VALUES (?,'accepted-turn')").run(input.id);
 messages.withdraw(a.id);messages.finish(input.id,'succeeded','Summary');
 expect(store.database.prepare('SELECT state FROM task_user_inputs WHERE id=?').get(input.id)?.state).toBe('running');
 expect(messages.get(a.id).replyState).toBe('parked');expect(messages.get(b.id).replyState).toBe('consumed');
});

test('task and side chats keep one continuation per reply with the original wording',()=>{
 const {source,queued,messages}=fixture();
 messages.finish(queued[0].id,'succeeded','First');messages.queueReplies(source.id);
 expect(queued).toHaveLength(3);
 expect(queued[2].text).toMatch(/^Continue the original request using this reply/);
});
