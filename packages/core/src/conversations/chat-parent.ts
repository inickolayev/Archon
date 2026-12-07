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
 *
 * Breadth: a chat keeps at most `maxChildren()` live (not deleted) children; past that a new
 * one is refused until a person deletes one it no longer needs.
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

/** Live children a chat may keep, unless `CHAT_MAX_CHILDREN` says otherwise. */
export const DEFAULT_MAX_CHILDREN = 8;

/** The breadth limit, overridable with `CHAT_MAX_CHILDREN` (a positive integer). */
export function maxChildren(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHAT_MAX_CHILDREN;
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CHILDREN;
}

/** The chat's children that are not deleted. */
export async function countLiveChildren(parentId: string): Promise<number> {
  const result = await pool.query<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM remote_agent_conversations
     WHERE parent_conversation_id = $1 AND deleted_at IS NULL`,
    [parentId]
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** Why one more child may not be created under this parent, or null when it may. */
export async function childCountRefusal(
  parentId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const limit = maxChildren(env);
  const live = await countLiveChildren(parentId);
  return live >= limit
    ? `у этого чата уже ${String(live)} живых дочерних чатов при пределе ${String(limit)} ` +
        '(CHAT_MAX_CHILDREN) — новый не заводится, пока человек не удалит ненужные'
    : null;
}
