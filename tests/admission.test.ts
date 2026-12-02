import {expect, it} from 'vitest';
import {admit, agentCapacity, agentLimit, type AdmissionSnapshot} from '../server/admission';
import {waitActions, waitLabel, WAIT_REASONS, occupancyLabel} from '../shared/conversation-state';

const base: AdmissionSnapshot = {conversation: {status: 'idle', held: false, title: 'Chat'}, maintenance: false, preparing: false};
const say = (_zh: string, en: string) => en;

it('admits an idle Chat whose last turn failed or was stopped: outcomes never hold the queue', () => {
  expect(admit(base)).toEqual({go: true});
});

it('reports the first unmet condition in the documented order', () => {
  const everything: AdmissionSnapshot = {...base, conversation: {status: 'unconfirmed', held: true, title: 'Chat'}, maintenance: true, preparing: true,
    deliveryPaused: true, automatic: true, contextWindowHold: true, host: {state: 'unavailable', name: 'box'},
    capacity: {agentId: 'a', used: 3, limit: 3}, directory: {conversationId: 'other', title: 'Other'}};
  const order: string[] = [];
  let s = everything;
  const clear: Record<string, (x: AdmissionSnapshot) => AdmissionSnapshot> = {
    held: x => ({...x, conversation: {...x.conversation, held: false}}),
    paused: x => ({...x, deliveryPaused: false}),
    unconfirmed: x => ({...x, conversation: {...x.conversation, status: 'running'}}),
    maintenance: x => ({...x, maintenance: false}),
    busy: x => ({...x, preparing: false, conversation: {...x.conversation, status: 'approval'}}),
    approval: x => ({...x, conversation: {...x.conversation, status: 'idle'}}),
    context_window: x => ({...x, contextWindowHold: false}),
    host: x => ({...x, host: undefined}),
    agent_capacity: x => ({...x, capacity: undefined}),
    directory: x => ({...x, directory: undefined}),
  };
  for (;;) {
    const result = admit(s);
    if (result.go) break;
    order.push(result.wait.reason);
    s = clear[result.wait.reason](s);
  }
  expect(order).toEqual(WAIT_REASONS.filter(reason => reason !== 'behind' && order.includes(reason)));
  expect(order).toEqual(['held', 'paused', 'unconfirmed', 'maintenance', 'busy', 'approval', 'context_window', 'host', 'agent_capacity', 'directory']);
});

it('pauses only automatic delivery; a person\'s own message is not paused', () => {
  expect(admit({...base, deliveryPaused: true}).go).toBe(true);
  expect(admit({...base, deliveryPaused: true, automatic: true})).toMatchObject({go: false, wait: {reason: 'paused'}});
});

it('gives each Agent its own limit, Mandala included, and never counts the primary chat', () => {
  const config = {agents: [{id: 'a', name: 'A', maxParallel: 1}, {id: 'm', name: 'Mandala', systemRole: 'mandala'}], mandala: {maxParallel: 5}} as never;
  expect(agentLimit(config, 'a')).toBe(1);
  expect(agentLimit(config, 'm')).toBe(5);
  expect(agentLimit({agents: [{id: 'b'}]} as never, 'b')).toBe(3);
  const active = [{id: 'x', agentId: 'a', purpose: undefined}, {id: 'main', agentId: 'a', purpose: 'mandala-main' as const}];
  expect(agentCapacity(config, {id: 'y', agentId: 'a'}, active)).toMatchObject({used: 1, limit: 1, agentName: 'A'});
  expect(agentCapacity(config, {id: 'x', agentId: 'a'}, active)).toBeUndefined();
  expect(agentCapacity(config, {id: 'main', agentId: 'a', purpose: 'mandala-main'}, active)).toBeUndefined();
});

it('every wait reason has a label and a way out', () => {
  for (const reason of WAIT_REASONS) {
    expect(waitLabel({reason}, say).length).toBeGreaterThan(0);
    expect(waitActions[reason]).toContain('cancel');
  }
  expect(waitLabel({reason: 'agent_capacity', detail: {agentName: 'Writer', used: 3, limit: 3}}, say)).toBe('Writer is running 3/3 chats');
  expect(occupancyLabel('idle', 'stopped', say)).toBe('Stopped');
  expect(occupancyLabel('unconfirmed', 'stopped', say)).toBe('Unconfirmed');
});
