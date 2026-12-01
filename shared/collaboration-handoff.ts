import type {DisplayEvent} from './types';

export type HandoffParty = {
  agentId?: string;
  agentName?: string;
  conversationId?: string;
  messageId?: string;
};

/** Each host event is a complete snapshot. Transferred means B accepted the assignment into its queue. */
export type CollaborationHandoff = {
  id: string;
  action: 'reassign' | 'withdraw';
  phase: 'stopping' | 'withdrawn' | 'assigning' | 'transferred' | 'failed';
  taskTitle?: string;
  from: HandoffParty;
  to?: HandoffParty;
  errorCode?: string;
  previousWithdrawn?: boolean;
  previousCompleted?: boolean;
};

/** Keep the latest snapshot at the first visible event, including after an earlier history page loads. */
export function collaborationHandoffHistory(events: readonly DisplayEvent[]) {
  const receipts = new Map<string, {first: number; latest: number; handoff: CollaborationHandoff}>();
  for (const event of events) {
    if (event.kind !== 'metadata') continue;
    const handoff = (event.data as {collaborationHandoff?: CollaborationHandoff} | null)?.collaborationHandoff;
    if (!handoff?.id || !handoff.from) continue;
    const receipt = receipts.get(handoff.id);
    if (!receipt) {
      receipts.set(handoff.id, {first: event.id, latest: event.id, handoff});
      continue;
    }
    receipt.first = Math.min(receipt.first, event.id);
    if (event.id > receipt.latest) {
      receipt.latest = event.id;
      receipt.handoff = handoff;
    }
  }
  const atFirstEvent = new Map<number, CollaborationHandoff>();
  const byOriginalMessage = new Map<string, CollaborationHandoff>();
  const replacementMessages = new Set<string>();
  for (const {first, handoff} of [...receipts.values()].sort((a,b)=>a.latest-b.latest)) {
    atFirstEvent.set(first, handoff);
    if (handoff.from.messageId) byOriginalMessage.set(handoff.from.messageId, handoff);
    if (handoff.to?.messageId) replacementMessages.add(handoff.to.messageId);
  }
  return {atFirstEvent, byOriginalMessage, replacementMessages};
}
export type CollaborationHandoffHistory = ReturnType<typeof collaborationHandoffHistory>;
