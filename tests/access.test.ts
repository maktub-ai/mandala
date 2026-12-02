import {describe,expect,it} from 'vitest';
import {assertAccess,decideAccess} from '../server/access';

const mandala={coordinator:true,agentId:'mandala',projectId:''};
const worker={coordinator:false,agentId:'worker',projectId:'render'};
const chat=(patch={})=>({id:'c1',agentId:'peer',projectId:'render',...patch});

describe('decideAccess',()=>{
 it('lets Mandala list, read and follow up any Agent chat in any Project',()=>{
  for(const action of ['list','read','follow_up'] as const)
   for(const target of [chat(),chat({projectId:'infra'}),chat({projectId:''})])expect(decideAccess(mandala,target,action)).toEqual({allow:true});
 });
 it('keeps archived chats readable but not followed up, with an actionable reason',()=>{
  const archived=chat({archivedAt:'2026-01-01'});
  expect(decideAccess(mandala,archived,'read').allow).toBe(true);
  expect(decideAccess(mandala,archived,'follow_up')).toMatchObject({allow:false,code:'conversation_archived',reason:expect.stringContaining('messages ask')});
 });
 it('refuses follow-ups that cannot be delivered',()=>{
  expect(decideAccess(mandala,chat({purpose:'mandala-main'}),'follow_up')).toMatchObject({code:'primary_conversation'});
  expect(decideAccess(mandala,chat({replaced:true}),'follow_up')).toMatchObject({code:'execution_replaced'});
  expect(decideAccess(mandala,chat({handingOver:true}),'follow_up')).toMatchObject({code:'handover_in_progress'});
  expect(decideAccess(mandala,chat({agentId:''}),'follow_up')).toMatchObject({code:'no_agent'});
 });
 it('keeps project Agents to their own chats and their own Project',()=>{
  expect(decideAccess(worker,chat({agentId:'worker'}),'read').allow).toBe(true);
  expect(decideAccess(worker,chat(),'read')).toMatchObject({code:'not_your_conversation'});
  expect(decideAccess(worker,chat({projectId:'infra'}),'read')).toMatchObject({code:'cross_project'});
  expect(decideAccess(worker,chat(),'follow_up').allow).toBe(true);
  expect(decideAccess(worker,chat({projectId:'infra'}),'follow_up')).toMatchObject({code:'cross_project'});
 });
 it('throws a 403 that carries the code and reason',()=>{
  expect(()=>assertAccess(worker,chat({projectId:'infra'}),'read')).toThrow(expect.objectContaining({status:403,code:'cross_project'}));
 });
});
