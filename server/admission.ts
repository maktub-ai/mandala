import type {Config, Conversation} from '../shared/types';
import type {QueueWait, WaitReason} from '../shared/conversation-state';

/**
 * The single admission rule for queued work (human inputs, Agent inquiries, replies,
 * receipts and Task Runs). Every place that decides whether a Conversation may start its
 * next turn asks `admit`; the first unmet condition is the visible wait reason.
 */
export type AdmissionSnapshot = {
  conversation: Pick<Conversation, 'status' | 'held' | 'title'>;
  /** Mandala is compacting, branching or retiring this Chat's native context. */
  maintenance: boolean;
  /** A turn is being prepared or a dispatched send has not settled yet. */
  preparing: boolean;
  /** Automatic coordination delivery is paused for the Chat (applies to automatic work only). */
  deliveryPaused?: boolean;
  automatic?: boolean;
  /** The head input was too large for the native context window. */
  contextWindowHold?: boolean;
  host?: {state: 'connecting' | 'unavailable'; name?: string};
  capacity?: {agentId: string; agentName?: string; used: number; limit: number};
  directory?: {conversationId: string; title?: string | null};
};

export type Admission = {go: true} | {go: false; wait: Omit<QueueWait, 'since'>};

const wait = (reason: WaitReason, detail?: QueueWait['detail']): Admission => ({go: false, wait: {reason, ...(detail ? {detail} : {})}});

/** Conditions owned by the Conversation itself, checked before any shared resource. */
export function admitConversation(s: AdmissionSnapshot): Admission {
  if (s.conversation.held) return wait('held');
  if (s.automatic && s.deliveryPaused) return wait('paused');
  if (s.conversation.status === 'unconfirmed') return wait('unconfirmed');
  if (s.maintenance) return wait('maintenance');
  if (s.preparing || s.conversation.status === 'running') return wait('busy', s.conversation.title ? {conversationTitle: s.conversation.title} : undefined);
  if (s.conversation.status === 'approval') return wait('approval');
  if (s.contextWindowHold) return wait('context_window');
  if (s.host) return wait('host', s.host.name ? {host: s.host.name} : undefined);
  return {go: true};
}

/** Full admission: the Conversation first, then shared capacity and directories. */
export function admit(s: AdmissionSnapshot): Admission {
  const own = admitConversation(s);
  if (!own.go) return own;
  if (s.capacity && s.capacity.used >= s.capacity.limit)
    return wait('agent_capacity', {agentId: s.capacity.agentId, agentName: s.capacity.agentName, used: s.capacity.used, limit: s.capacity.limit});
  if (s.directory) return wait('directory', {conversationId: s.directory.conversationId, conversationTitle: s.directory.title ?? null});
  return {go: true};
}

export const DEFAULT_MAX_PARALLEL = 3;
export const MAX_PARALLEL_LIMIT = 20;

/** Each Agent, the Mandala coordinator included, has its own limit. The primary chat never counts. */
export function agentLimit(config: Pick<Config, 'agents' | 'mandala'>, agentId: string): number {
  const agent = config.agents.find(item => item.id === agentId);
  if (agent?.systemRole === 'mandala') return config.mandala?.maxParallel ?? DEFAULT_MAX_PARALLEL;
  return agent?.maxParallel ?? DEFAULT_MAX_PARALLEL;
}

/**
 * Capacity for `target` given the Chats currently holding an execution slot.
 * Returns undefined when the target does not count against a limit.
 */
export function agentCapacity(config: Pick<Config, 'agents' | 'mandala'>, target: Pick<Conversation, 'id' | 'agentId' | 'purpose'>,
  active: readonly Pick<Conversation, 'id' | 'agentId' | 'purpose'>[]): AdmissionSnapshot['capacity'] {
  if (target.purpose === 'mandala-main' || !target.agentId) return undefined;
  if (active.some(chat => chat.id === target.id)) return undefined;
  const used = active.filter(chat => chat.purpose !== 'mandala-main' && chat.agentId === target.agentId).length;
  const agent = config.agents.find(item => item.id === target.agentId);
  return {agentId: target.agentId, agentName: agent?.name, used, limit: agentLimit(config, target.agentId)};
}
