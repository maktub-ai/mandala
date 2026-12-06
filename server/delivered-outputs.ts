import { resolve } from 'node:path';
import type { Store } from './store';

// One definition of the work a conversation receives results from: its own runs, Task
// runs that execute in or deliver to it, and the invocations that answered inquiries it
// sent. Reference summaries and local file scope both read this, so a file Mandala can
// see from its Agents is also a file the user can open from Mandala's chat.
const exists=(store:Store,name:string)=>!!store.database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);

/** Invocations of other conversations that answered inquiries sent from this conversation. */
export function inquiryInvocations(store:Store,conversationId:string):{conversationId:string;invocationId:string}[]{
 if(!exists(store,'agent_messages')||!exists(store,'task_input_invocations'))return [];
 return store.database.prepare(`SELECT m.target_conversation_id AS conversation_id,i.invocation_id FROM agent_messages m
  JOIN task_input_invocations i ON i.input_id=m.request_input_id WHERE m.source_conversation_id=?`).all(conversationId)
  .map(row=>({conversationId:row.conversation_id as string,invocationId:row.invocation_id as string}));
}

/** SQL condition: `runId` (a bound expression) answered an inquiry sent from the conversation bound next. */
export const inquiryRunCondition=(runId:string)=>`EXISTS (SELECT 1 FROM agent_messages m JOIN task_input_invocations i ON i.input_id=m.request_input_id WHERE i.invocation_id=${runId} AND m.source_conversation_id=?)`;

/** Local output folders whose files this conversation may open when its messages link them. */
export function deliveredOutputRoots(home:string,store:Store,conversationId:string):string[]{
 const runs=store.database.prepare("SELECT id FROM task_runs WHERE json_extract(routing,'$.executionConversationId')=? OR json_extract(routing,'$.destinationConversationId')=?").all(conversationId,conversationId)
  .map(run=>resolve(home,'outputs',run.id as string));
 const inquiries=inquiryInvocations(store,conversationId).map(item=>resolve(home,'outputs','conversations',item.conversationId,item.invocationId));
 return [...new Set([resolve(home,'outputs','conversations',conversationId),...runs,...inquiries])];
}
