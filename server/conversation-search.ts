import { groupChatTurns } from '../shared/chat-turns';
import type { Conversation } from '../shared/types';

type Named = { id: string; name: string };
type SearchSource = { listEvents(id: string, after: number): Parameters<typeof groupChatTurns>[0] };

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

export const searchTerms = (query: string) => normalize(query).trim().split(/\s+/).filter(Boolean);

/**
 * The one conversation search used by people (REST) and by Agents (conversations list): every term must
 * appear in the title, id, Agent name, Project name or the visible message text.
 */
export function matchesConversationSearch(store: SearchSource, names: { agents: Named[]; projects: Named[] }, chat: Pick<Conversation, 'id' | 'title' | 'agentId' | 'projectId'>, terms: string[]) {
  if (!terms.length) return true;
  const labels = normalize([chat.title, chat.id, names.agents.find(a => a.id === chat.agentId)?.name,
    names.projects.find(p => p.id === chat.projectId)?.name].filter(Boolean).join('\n'));
  const missing = terms.filter(term => !labels.includes(term));
  if (!missing.length) return true;
  const text = normalize(groupChatTurns(store.listEvents(chat.id, 0)).flatMap(turn => turn.messages)
    .filter(message => message.kind !== 'error').map(message => message.text).join('\n'));
  return missing.every(term => text.includes(term));
}
