import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore,type Store} from '../server/store';
import {createCollaborationHandoffs,type HandoffHost} from '../server/collaboration-handoffs';
import {DomainError} from '../shared/workspace-contracts';

const cleanup:(()=>void)[]=[];
afterEach(()=>{for(const fn of cleanup.splice(0).reverse())fn();});
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'mandala-handoff-'));
 const store=openStore(dir);
 cleanup.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const main=store.createConversation({agentId:'mandala',projectId:'',cli:'codex',model:null,purpose:'mandala-main'});
 const user=store.appendEvent(main.id,'user',{text:'应该把这件事交给 B',invocationId:'main-turn'});
 const source={conversationId:main.id,eventId:user.id,invocationId:'main-turn'};
 const args={messageId:'one',targetAgentId:'b',projectId:null,correction:'请 B 核对移动端'};
 const from={agentId:'a',agentName:'A',conversationId:'chat-a'},to={agentId:'b',agentName:'B'};
 const replacement={id:'b-message',conversationId:'chat-b'};
 const host:HandoffHost={
  describe:vi.fn(()=>({from,to,taskTitle:'核对首屏'})),reserve:vi.fn(),authorize:vi.fn(),closed:()=>false,
  release:vi.fn(async()=>'released' as const),completed:()=>false,findReplacement:vi.fn(()=>undefined),dispatch:vi.fn(async()=>replacement),
 };
 const handoffs=createCollaborationHandoffs(store,host);
 const reopen=()=>{const next=openStore(dir);cleanup.push(()=>next.close());return next;};
 return {store,reopen,source,args,host,handoffs,replacement};
}
const phases=(store:Store,id:string)=>store.listEvents(id,0).flatMap(e=>(e.data as any).collaborationHandoff?.phase??[]);
it('records the correction before releasing A, waits for proof, and transfers once across concurrent retries',async()=>{
 const {store,source,args,host,handoffs}=fixture();
 vi.mocked(host.release).mockImplementationOnce(async()=>{
  expect(phases(store,source.conversationId)).toEqual(['stopping']);return 'waiting';
 });
 const result=await handoffs.request(source,'reassign',args,'first');
 expect(result.phase).toBe('stopping');expect(host.dispatch).not.toHaveBeenCalled();
 expect(handoffs.retiring('message','one')).toBe(true);
 const [a,b]=await Promise.all([handoffs.request(source,'reassign',args,'first'),handoffs.request(source,'reassign',args,'new-key')]);
 expect(a).toEqual(b);expect(a).toMatchObject({id:result.id,phase:'transferred',to:{conversationId:'chat-b'}});
 expect(host.dispatch).toHaveBeenCalledTimes(1);
 expect(phases(store,source.conversationId)).toEqual(['stopping','assigning','transferred']);
 await expect(handoffs.request(source,'reassign',{...args,targetAgentId:'c'},'different')).rejects.toMatchObject({status:409});
 // A retry's key belongs to the same durable intent, including across different origins.
 await expect(handoffs.request(source,'withdraw',{messageId:'other'},'new-key')).rejects.toMatchObject({status:409});
 expect(host.release).not.toHaveBeenCalledWith('message','other');
});
it('recovers a persisted release after host restart and recognizes an already committed replacement',async()=>{
 const {store,reopen,source,args,host,handoffs,replacement}=fixture();
 // Simulate process loss after B accepted work but before its final receipt was written.
 vi.mocked(host.dispatch).mockRejectedValueOnce(new Error('connection lost'));
 expect((await handoffs.request(source,'reassign',args,'first')).phase).toBe('assigning');
 const next=createCollaborationHandoffs(reopen(),{...host,findReplacement:()=>replacement});
 await next.resume();
 expect(phases(store,source.conversationId)).toEqual(['stopping','assigning','transferred']);
 expect(host.release).toHaveBeenCalledTimes(1);expect(host.dispatch).toHaveBeenCalledTimes(1);
});
it('retries a released but unsent B once from the persisted human instruction',async()=>{
 const {store,reopen,source,args,host,handoffs,replacement}=fixture();
 vi.mocked(host.dispatch).mockRejectedValueOnce(new Error('service closed before enqueue'));
 const pending=await handoffs.request(source,'reassign',args,'first');
 const next=createCollaborationHandoffs(reopen(),host);
 await Promise.all([next.resume(),next.resume()]);
 expect(host.release).toHaveBeenCalledTimes(1);expect(host.reserve).toHaveBeenCalledTimes(1);
 const [intent,key]=vi.mocked(host.dispatch).mock.calls[1];
 expect(intent).toMatchObject({source,destination:{agentId:'b',correction:args.correction}});
 expect(key).toBe('handoff:'+pending.id);
 expect(store.database.prepare('SELECT replacement_id FROM collaboration_handoffs WHERE id=?').get(pending.id)?.replacement_id).toBe(replacement.id);
 expect(phases(store,source.conversationId)).toEqual(['stopping','assigning','transferred']);
});
it('resumes an unsent replacement after restart and honors destination access changes',async()=>{
 const {store,source,args,host,handoffs}=fixture();
 vi.mocked(host.dispatch).mockRejectedValueOnce(new Error('host interrupted'));
 await handoffs.request(source,'reassign',args,'first');
 const next=createCollaborationHandoffs(store,{...host,authorize:()=>{throw new DomainError('forbidden',403,'revoked');}});
 await next.resume();
 expect(host.dispatch).toHaveBeenCalledTimes(1);
 const last=store.listEvents(source.conversationId,0).at(-1)!.data as any;
 expect(last.collaborationHandoff).toMatchObject({phase:'failed',previousWithdrawn:true,errorCode:'forbidden'});
});
it('withdraws exactly one dispatch with no replacement and rejects malformed or unauthorized addresses before release',async()=>{
 const {source,host,handoffs,args}=fixture();
 await expect(handoffs.request(source,'withdraw',{messageId:'one',executionId:'also'},'two')).rejects.toMatchObject({status:422});
 vi.mocked(host.describe).mockImplementationOnce(()=>{throw new DomainError('forbidden',403,'unowned');});
 await expect(handoffs.request(source,'reassign',args,'bad')).rejects.toMatchObject({status:403});
 expect(host.release).not.toHaveBeenCalled();
 const stop=await handoffs.request(source,'withdraw',{executionId:'exact'},'stop');
 expect(stop.phase).toBe('withdrawn');expect(host.release).toHaveBeenCalledWith('execution','exact');expect(host.dispatch).not.toHaveBeenCalled();
});
