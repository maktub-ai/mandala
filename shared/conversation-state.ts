/**
 * Conversation state model.
 *
 * A Conversation stores two independent facts about its native session:
 * - `status`: whether the session can take new input right now (its occupancy);
 * - `lastOutcome`: how the most recent turn ended.
 *
 * "Stopped" and "failed" are outcomes of a turn, never states of the Conversation, so they
 * cannot hold its queue. Only `unconfirmed` (Mandala cannot prove the native turn ended)
 * blocks automatic delivery, and it always offers the user a way out.
 */
export type ConversationOccupancy = 'idle' | 'running' | 'approval' | 'unconfirmed';
export type TurnOutcome = 'completed' | 'failed' | 'stopped';

/**
 * Why queued work has not been delivered. Admission checks these in this order and reports
 * the first one that applies; work behind the head of the queue waits for `behind`.
 */
export const WAIT_REASONS = [
  'behind',
  'held',
  'paused',
  'unconfirmed',
  'maintenance',
  'busy',
  'approval',
  'context_window',
  'host',
  'agent_capacity',
  'directory',
] as const;
export type WaitReason = typeof WAIT_REASONS[number];

export type QueueWait = {
  reason: WaitReason;
  /** Human-readable specifics, e.g. the Agent's limit or the Chat holding a directory. */
  detail?: {
    agentId?: string;
    agentName?: string;
    used?: number;
    limit?: number;
    conversationId?: string;
    conversationTitle?: string | null;
    host?: string;
    position?: number;
  };
  since: string;
};

export type QueueAction = 'interrupt_and_send' | 'approve' | 'confirm_stopped' | 'resume_receiving' |
  'resume_delivery' | 'adjust_concurrency' | 'open_holder' | 'retry_host' | 'shorten_input' | 'cancel';

export const waitActions: Record<WaitReason, QueueAction[]> = {
  behind: ['cancel'],
  held: ['resume_receiving', 'cancel'],
  paused: ['resume_delivery', 'cancel'],
  unconfirmed: ['confirm_stopped', 'cancel'],
  maintenance: ['cancel'],
  busy: ['interrupt_and_send', 'cancel'],
  approval: ['approve', 'cancel'],
  agent_capacity: ['adjust_concurrency', 'cancel'],
  directory: ['open_holder', 'cancel'],
  host: ['retry_host', 'cancel'],
  context_window: ['shorten_input', 'cancel'],
};

type Say = (zh: string, en: string) => string;

export function waitLabel(wait: Pick<QueueWait, 'reason' | 'detail'>, say: Say): string {
  const d = wait.detail ?? {};
  const name = d.agentName ?? d.agentId ?? '';
  switch (wait.reason) {
    case 'behind': return d.position ? say(`前面还有 ${d.position} 条`, `${d.position} ahead in the queue`) : say('等前面的消息', 'Waiting for earlier messages');
    case 'held': return say('已暂停接收，恢复后发送', 'Receiving is paused');
    case 'paused': return say('自动投递已暂停', 'Automatic delivery is paused');
    case 'unconfirmed': return say('上一轮可能仍在后台运行', 'The previous turn may still be running');
    case 'maintenance': return say('正在整理对话上下文', 'Preparing the conversation context');
    case 'busy': return d.conversationTitle ? say(`等「${d.conversationTitle}」本轮结束`, `Waiting for "${d.conversationTitle}" to finish its turn`) : say('等本轮结束', 'Waiting for the current turn');
    case 'approval': return say('等你审批后发送', 'Waiting for your approval');
    case 'agent_capacity': return d.limit ? say(`${name} 已有 ${d.used ?? d.limit}/${d.limit} 个对话在执行`, `${name} is running ${d.used ?? d.limit}/${d.limit} chats`) : say(`${name} 并发已满`, `${name} is at its concurrency limit`);
    case 'directory': return d.conversationTitle ? say(`工作目录正被「${d.conversationTitle}」使用`, `Directory in use by "${d.conversationTitle}"`) : say('工作目录被占用', 'Working directory in use');
    case 'host': return d.host ? say(`执行机器 ${d.host} 不可用`, `Machine ${d.host} unavailable`) : say('执行机器不可用', 'Execution machine unavailable');
    case 'context_window': return say('输入超出上下文，请缩短后重发', 'Input exceeds the context window');
  }
}

export function occupancyLabel(status: ConversationOccupancy, lastOutcome: TurnOutcome | null | undefined, say: Say): string {
  if (status === 'running') return say('执行中', 'Running');
  if (status === 'approval') return say('等你审批', 'Needs approval');
  if (status === 'unconfirmed') return say('待确认', 'Unconfirmed');
  if (lastOutcome === 'stopped') return say('已停止', 'Stopped');
  if (lastOutcome === 'failed') return say('执行失败', 'Failed');
  return say('就绪', 'Ready');
}

/** Only these states keep a native turn busy. `unconfirmed` is busy until proven otherwise. */
export const occupied = (status: ConversationOccupancy) => status !== 'idle';

type OccupancyFacts = {status?: ConversationOccupancy | null; executionStatus?: ConversationOccupancy | null; lastOutcome?: TurnOutcome | null};
const statusOf = (facts: OccupancyFacts) => facts.status ?? facts.executionStatus ?? null;
/** The latest turn failed and nothing has run since. */
export const lastTurnFailed = (facts: OccupancyFacts) => statusOf(facts) === 'idle' && facts.lastOutcome === 'failed';
/** The latest turn was stopped (and its end confirmed) and nothing has run since. */
export const lastTurnStopped = (facts: OccupancyFacts) => statusOf(facts) === 'idle' && facts.lastOutcome === 'stopped';

/**
 * The status-event vocabulary of the latest turn, for readers of turn history: an
 * unconfirmed or stopped turn reads as `interrupted` and a failed one as `error`.
 */
export function turnEndStatus(facts: OccupancyFacts): 'idle' | 'running' | 'approval' | 'interrupted' | 'error' {
  const status = statusOf(facts);
  if (status === 'unconfirmed' || lastTurnStopped(facts)) return 'interrupted';
  if (lastTurnFailed(facts)) return 'error';
  return status ?? 'idle';
}
/** The latest turn did not finish normally (unconfirmed, stopped or failed). */
export const turnEndedEarly = (facts: OccupancyFacts) => ['interrupted', 'error'].includes(turnEndStatus(facts));
