/**
 * ChessWin (chesswin-factory#47): the chat tools of one turn — the one seam
 * `orchestrator-agent.ts` imports for them, so its tests mock exactly this.
 *
 * A turn gets them when a person started it (a turn nobody started, such as a timer's, gets
 * none), when the server offers the operations, and when the chat is not too deep: a chat of
 * depth 2 drives no chats.
 */
import { createLogger } from '@archon/paths';
import type { NativeTool } from '@archon/providers/types';
import type { RunActor } from '../operations/run-authorization';
import type { Conversation } from '../types';
import { buildChatDelegationTools, type ChatOperations } from './chat-delegation';
import { canDelegate, chatDepth } from './chat-parent';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversations.chat-delegation');
  return cachedLog;
}

export interface ChatDelegationTurn {
  conversation: Pick<Conversation, 'id' | 'platform_conversation_id'>;
  actor: RunActor;
  operations?: ChatOperations;
}

/** The tools, or none. Never throws: a turn without them is still a turn. */
export async function chatDelegationTools(turn: ChatDelegationTurn): Promise<NativeTool[]> {
  const { conversation, actor, operations } = turn;
  if (operations === undefined || actor.kind !== 'user') return [];
  try {
    if (!canDelegate(await chatDepth(conversation.id))) return [];
  } catch (error) {
    getLog().warn({ err: error, conversationId: conversation.id }, 'chat_delegation.depth_failed');
    return [];
  }
  return buildChatDelegationTools(operations, {
    userId: actor.userId,
    conversationDbId: conversation.id,
    platformConversationId: conversation.platform_conversation_id,
  });
}
