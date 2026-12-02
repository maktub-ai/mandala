import { DomainError } from '../shared/workspace-contracts';

/**
 * One place that answers "may this Agent touch this conversation, for this action".
 *
 * Mandala (the coordinator, acting from its primary chat) works for the person across the whole
 * workspace: it may find, read and follow up any conversation and decides which one from the
 * person's plain words. Project Agents stay inside their Project and read only their own chats.
 * Every refusal carries a stable code and a reason the caller can act on.
 */
export type AccessAction = 'list' | 'read' | 'follow_up';

export type AccessSubject = {
  /** True for Mandala acting from its primary chat. */
  coordinator: boolean;
  agentId: string;
  projectId: string;
};

export type AccessTarget = {
  id: string;
  agentId: string;
  projectId: string;
  purpose?: string;
  archivedAt?: string | number | null;
  /** A newer execution replaced the one this conversation belonged to. */
  replaced?: boolean;
  /** Its work is being handed to another Agent right now. */
  handingOver?: boolean;
};

export type AccessDenial =
  | 'not_your_conversation'
  | 'cross_project'
  | 'primary_conversation'
  | 'conversation_archived'
  | 'execution_replaced'
  | 'handover_in_progress'
  | 'no_agent';

export type AccessDecision = { allow: true } | { allow: false; code: AccessDenial; reason: string };

const REASONS: Record<AccessDenial, string> = {
  not_your_conversation: 'This conversation belongs to another Agent. Ask that Agent with messages ask instead of reading its chat.',
  cross_project: 'Project Agents can only work with conversations and members of their own Project.',
  primary_conversation: 'The primary chat cannot receive follow-ups.',
  conversation_archived: 'This conversation is archived. Read it with conversations read, then start a new inquiry to the same Agent with messages ask and include the context it needs.',
  execution_replaced: 'A newer execution replaced this conversation. Follow up in the replacement conversation (tasks runs shows it) or start a new inquiry.',
  handover_in_progress: 'This conversation is being handed to another Agent. Wait for the transfer to finish, then follow up with the new owner.',
  no_agent: 'This conversation has no Agent to answer a follow-up.',
};

const deny = (code: AccessDenial): AccessDecision => ({ allow: false, code, reason: REASONS[code] });

export function decideAccess(subject: AccessSubject, target: AccessTarget, action: AccessAction): AccessDecision {
  const own = target.agentId === subject.agentId;
  if (action === 'follow_up') {
    if (!target.agentId) return deny('no_agent');
    if (target.purpose === 'mandala-main') return deny('primary_conversation');
    if (!subject.coordinator && (target.projectId || '') !== (subject.projectId || '')) return deny('cross_project');
    if (target.archivedAt) return deny('conversation_archived');
    if (target.replaced) return deny('execution_replaced');
    if (target.handingOver) return deny('handover_in_progress');
    return { allow: true };
  }
  // list and read
  if (own || subject.coordinator) return { allow: true };
  return deny((target.projectId || '') !== (subject.projectId || '') ? 'cross_project' : 'not_your_conversation');
}

export class AccessDenied extends DomainError {
  constructor(decision: Extract<AccessDecision, { allow: false }>) {
    super(decision.code, 403, decision.reason);
  }
}

export function assertAccess(subject: AccessSubject, target: AccessTarget, action: AccessAction) {
  const decision = decideAccess(subject, target, action);
  if (!decision.allow) throw new AccessDenied(decision);
}
