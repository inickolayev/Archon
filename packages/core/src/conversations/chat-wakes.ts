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
 */
import { pool, getDialect } from '../db/connection';
import { CHAT_SENT_SOURCE, CHILD_TURN_SOURCE } from './child-turn-notice';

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
