/**
 * ChessWin (chesswin-factory#47): the chat that created a chat, and how deep chats may go.
 *
 * The parent is a column of the conversation row (`parent_conversation_id`), set only when a
 * chat creates a chat; a chat created through REST, the factory MCP or the console has none —
 * from outside, the "parent" is the person. It is read here rather than through the
 * `Conversation` type, so the upstream row schema and its fixtures stay as they are.
 *
 * Depth: a chat without a parent is 0. A chat of depth 0 or 1 drives other chats; a chat of
 * depth 2 does not, and a chat is never created under it (person → coordinator → developer
 * → helper). Depth is counted along the parents, never more than a few reads.
 */
import { pool } from '../db/connection';

/** How deep a chat may be: its creator's creator is the last one that may create chats. */
export const MAX_CHAT_DEPTH = 2;

/** The refusal of a chat under a chat of depth `MAX_CHAT_DEPTH`. */
export const CHAT_TOO_DEEP = 'глубже двух уровней чаты не заводятся';

export async function setConversationParent(childId: string, parentId: string): Promise<void> {
  await pool.query(
    'UPDATE remote_agent_conversations SET parent_conversation_id = $1 WHERE id = $2',
    [parentId, childId]
  );
}

export async function conversationParentId(conversationId: string): Promise<string | null> {
  const result = await pool.query<{ parent_conversation_id: string | null }>(
    'SELECT parent_conversation_id FROM remote_agent_conversations WHERE id = $1',
    [conversationId]
  );
  return result.rows[0]?.parent_conversation_id ?? null;
}

/**
 * How many parents stand above the chat, counted up to one past `MAX_CHAT_DEPTH` — past that
 * the answer is the same. A loop of parents (never written by the engine) counts as deep.
 */
export async function chatDepth(conversationId: string): Promise<number> {
  const seen = new Set([conversationId]);
  let current = conversationId;
  for (let depth = 0; depth <= MAX_CHAT_DEPTH; depth += 1) {
    const parentId = await conversationParentId(current);
    if (parentId === null) return depth;
    if (seen.has(parentId)) return MAX_CHAT_DEPTH + 1;
    seen.add(parentId);
    current = parentId;
  }
  return MAX_CHAT_DEPTH + 1;
}

/** Whether a chat of this depth gets the tools that drive other chats. */
export function canDelegate(depth: number): boolean {
  return depth < MAX_CHAT_DEPTH;
}

/** Why a chat may not be created under this parent, or null when it may. */
export async function childDepthRefusal(parentId: string): Promise<string | null> {
  return canDelegate(await chatDepth(parentId)) ? null : CHAT_TOO_DEEP;
}
