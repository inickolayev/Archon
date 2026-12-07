import type { components } from '@/lib/api.generated';
import { relativeTime } from '../lib/format';

type RawConversation = Pick<
  components['schemas']['Conversation'],
  | 'id'
  | 'platform_conversation_id'
  | 'platform_type'
  | 'title'
  | 'last_activity_at'
  | 'user_id'
  | 'codebase_id'
  | 'parent_conversation_id'
>;

/** Conversation summary primitive. Normalized from the server conversation row. */
export interface ConversationSummary {
  /**
   * Platform conversation id (`web-<ts>-<rand>`) — NOT the DB uuid. This is the
   * id the `/api/conversations/:id/messages` and `/api/stream/:id` routes accept.
   */
  id: RawConversation['platform_conversation_id'];
  title: RawConversation['title'];
  platformType: RawConversation['platform_type'];
  lastActivityAt: RawConversation['last_activity_at'];
  /** Archon user that owns it — who the chat belongs to. */
  userId: RawConversation['user_id'];
  /** The project the chat belongs to; null for a chat of no project (chesswin-factory#48). */
  codebaseId: RawConversation['codebase_id'];
  /** ChessWin (chesswin-factory#47): the database id, which a child's `parentId` names. */
  dbId?: RawConversation['id'];
  /** ChessWin (chesswin-factory#47): the database id of the chat that created this one. */
  parentId?: string | null;
}

export function toConversationSummary(raw: RawConversation): ConversationSummary {
  return {
    id: raw.platform_conversation_id,
    title: raw.title,
    platformType: raw.platform_type,
    lastActivityAt: raw.last_activity_at,
    userId: raw.user_id,
    codebaseId: raw.codebase_id,
    dbId: raw.id,
    parentId: raw.parent_conversation_id ?? null,
  };
}

/**
 * ChessWin (chesswin-factory#47): how a chat created by another chat names its parent — by
 * title when the parent is among `known`, otherwise generically. Null for a chat with none.
 */
export function parentMark(
  conversation: ConversationSummary,
  known: readonly ConversationSummary[]
): string | null {
  const parentId = conversation.parentId ?? null;
  if (parentId === null) return null;
  const parent = known.find(other => other.dbId === parentId);
  return parent === undefined ? '← parent chat' : `← ${conversationLabel(parent)}`;
}

/**
 * What to call a conversation in the UI. The server only titles a conversation
 * once it has something to title it with, so a brand-new or untitled chat falls
 * back to when it was last active — never an empty row.
 */
export function conversationLabel(
  conversation: ConversationSummary,
  now: number = Date.now()
): string {
  const title = conversation.title?.trim() ?? '';
  if (title.length > 0) return title;
  if (conversation.lastActivityAt !== null) {
    return `Chat · ${relativeTime(conversation.lastActivityAt, now)}`;
  }
  return 'Untitled chat';
}

/**
 * Short marker for where a conversation is read and written from. A
 * conversation is born on one platform but is not owned by it — the console
 * lists them all, and this is what makes a Telegram chat recognisable at a
 * glance.
 */
export function platformLabel(platformType: string): string {
  switch (platformType) {
    case 'web':
      return 'web';
    case 'telegram':
      return 'telegram';
    case 'discord':
      return 'discord';
    case 'slack':
      return 'slack';
    case 'cli':
      return 'cli';
    default:
      return platformType;
  }
}

/** True for the console's own chats — the ones it created. */
export function isWebConversation(conversation: ConversationSummary): boolean {
  return conversation.platformType === 'web';
}
