/**
 * ChessWin (chesswin-factory#47): the brake on chats waking each other, counted by the store.
 *
 * A chat is woken by machines — a child's notice (`source: child-turn`), a message another
 * chat sent (`source: chat`) — at most `maxUnattendedWakes()` times in a row without a word
 * from a person in it. The count is the machine messages after the person's last message,
 * read by one query over the whole history: a busy chat's tool calls and thinking can push the
 * person's last message far past any page of recent rows, and a page would then never see the
 * limit reached. `addMessage` stamps rows with strictly increasing milliseconds, so "after" is
 * the order the rows were written in.
 *
 * What the brake holds — and a notice of a child driven by someone other than the parent's
 * owner — is saved `held`: outside the queue, so no drain takes it, not the next turn's and not
 * the one after a restart. A person's message in the chat lets them in (`releaseHeldMessages`,
 * called where a person's message is saved): queued again, for the turn that answers them.
 */
import { createLogger } from '@archon/paths';
import { pool, getDialect } from '../db/connection';
import { CHAT_SENT_SOURCE, CHILD_TURN_SOURCE } from './child-turn-notice';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversations.chat-wakes');
  return cachedLog;
}

/** The delivery state of a message that waits for a person's word before any turn takes it. */
export const HELD_DELIVERY_STATE = 'held';

/** The metadata of a message saved held, with `extra` beside the delivery. */
export function heldDeliveryMetadata(extra?: Record<string, unknown>): Record<string, unknown> {
  return { ...(extra ?? {}), delivery: { state: HELD_DELIVERY_STATE } };
}

/**
 * A person wrote in the chat: its held messages are queued again. Answers how many; never
 * throws — the person's message is saved either way, and the held ones wait for the next.
 */
export async function releaseHeldMessages(conversationDbId: string): Promise<number> {
  const dialect = getDialect();
  try {
    const result = await pool.query(
      `UPDATE remote_agent_messages SET metadata = ${dialect.jsonMerge('metadata', 1)}
       WHERE conversation_id = $2 AND role = 'user'
         AND ${dialect.jsonText('metadata', 'delivery.state')} = '${HELD_DELIVERY_STATE}'`,
      [JSON.stringify({ delivery: { state: 'queued' } }), conversationDbId]
    );
    return result.rowCount;
  } catch (error) {
    getLog().error({ err: error, conversationDbId }, 'chat_wakes.release_failed');
    return 0;
  }
}

const MACHINE_SOURCES = `('${CHILD_TURN_SOURCE}', '${CHAT_SENT_SOURCE}')`;

function source(column: string): string {
  return getDialect().jsonText(column, 'source');
}

/** Machine messages to the chat (its row id) since a person last wrote in it. */
export async function countUnattendedWakes(conversationDbId: string): Promise<number> {
  const result = await pool.query<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM remote_agent_messages m
     WHERE m.conversation_id = $1 AND m.role = 'user'
       AND ${source('m.metadata')} IN ${MACHINE_SOURCES}
       AND NOT EXISTS (
         SELECT 1 FROM remote_agent_messages h
         WHERE h.conversation_id = $1 AND h.role = 'user'
           AND (${source('h.metadata')} IS NULL OR ${source('h.metadata')} NOT IN ${MACHINE_SOURCES})
           AND h.created_at > m.created_at
       )`,
    [conversationDbId]
  );
  return Number(result.rows[0]?.n ?? 0);
}
