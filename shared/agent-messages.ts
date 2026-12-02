import type {VersionRef} from './workspace-contracts';
import type {QueueWait} from './conversation-state';

export type AgentMessageInput = {
 targetAgentId:string; text:string; automatic?:true; targetProjectId?:string|null; targetConversationId?:string; policy?:'notify'|'resume';
 sourceFiles?:VersionRef[];
};
export type AgentMessage = {
 sourceRequestEventId?:number;sourceAgentId?:string;targetAgentId?:string;createdAt?:string;followUp?:true;
 id:string; sourceConversationId:string; targetConversationId:string; text:string; policy:'notify'|'resume';
 state:'queued'|'running'|'succeeded'|'failed'|'unknown'; reply:string|null;
 submissionState?:'not_submitted'|'submitted'|'unknown'; retryAttemptId?:string;
 replyState:'pending'|'queued'|'consumed'|'parked';
 /** Why a queued inquiry has not started in its target Chat yet. */
 wait?:QueueWait;
};
export type AgentMessageOrigin = {id:string; direction:'request'|'reply'; sourceRequestEventId:number; batchIds?:string[]};
