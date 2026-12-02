import type {Store} from './store';
import type {QueueWait} from '../shared/conversation-state';

/**
 * Durable record of why a Conversation's queued work has not started. Admission writes it
 * whenever it declines to start the head of the queue and clears it when work starts or
 * the queue empties, so every waiting item can always explain itself.
 */
export function createQueueWaits(store: Store) {
  const db = store.database;
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_queue_waits(
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
    reason TEXT NOT NULL, detail TEXT, since TEXT NOT NULL)`);
  const read = (row: Record<string, unknown> | undefined): QueueWait | null => row ? {
    reason: row.reason as QueueWait['reason'],
    ...(row.detail ? {detail: JSON.parse(row.detail as string) as QueueWait['detail']} : {}),
    since: row.since as string,
  } : null;
  return {
    get(conversationId: string): QueueWait | null {
      return read(db.prepare('SELECT * FROM conversation_queue_waits WHERE conversation_id=?').get(conversationId));
    },
    /** Returns true when the visible reason changed. `since` survives an unchanged reason. */
    set(conversationId: string, wait: Omit<QueueWait, 'since'> | null, now = new Date().toISOString()): boolean {
      const previous = this.get(conversationId);
      if (!wait) {
        if (!previous) return false;
        db.prepare('DELETE FROM conversation_queue_waits WHERE conversation_id=?').run(conversationId);
        return true;
      }
      const detail = wait.detail && Object.keys(wait.detail).length ? JSON.stringify(wait.detail) : null;
      if (previous && previous.reason === wait.reason && (previous.detail ? JSON.stringify(previous.detail) : null) === detail) return false;
      db.prepare(`INSERT INTO conversation_queue_waits(conversation_id,reason,detail,since) VALUES (?,?,?,?)
        ON CONFLICT(conversation_id) DO UPDATE SET reason=excluded.reason,detail=excluded.detail,
          since=CASE WHEN conversation_queue_waits.reason=excluded.reason THEN conversation_queue_waits.since ELSE excluded.since END`)
        .run(conversationId, wait.reason, detail, now);
      return true;
    },
  };
}
export type QueueWaits = ReturnType<typeof createQueueWaits>;
