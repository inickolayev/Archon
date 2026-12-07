/**
 * ChessWin (chesswin-factory#47): the server's side of a chat driving other chats.
 *
 * Every operation runs the factory MCP's own tool handler (`mcp/chat-tools.ts`) over the REST
 * API called in process for the person of the turn (`acting-api-call.ts`): one implementation,
 * the same answers, the same authorization — a chat can do exactly what its person could do
 * through the MCP, in any project of the factory, and no more. On top of that, only what a
 * chat needs and a person outside does not:
 *
 * - a chat created from a chat is its child (`chat-parent.ts`), never deeper than two levels
 *   and never more than `CHAT_MAX_CHILDREN` live children of one chat; the first message is
 *   sent after the parent is set, so the child's first turn already has someone to tell when
 *   it ends, and a child whose parent could not be set is deleted at once, never left loose;
 * - a chat does not write to itself, and a chat that machines have woken too many times in a
 *   row without a person is not woken again by another chat (`child-turn-notice.ts`).
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ChatCaller, ChatOperations } from '@archon/core/conversations/chat-delegation';
import {
  childCountRefusal,
  childDepthRefusal,
  setConversationParent,
} from '@archon/core/conversations/chat-parent';
import { maxUnattendedWakes } from '@archon/core/conversations/child-turn-notice';
import { countUnattendedWakes } from '@archon/core/conversations/chat-wakes';
import * as conversationDb from '@archon/core/db/conversations';
import type { InProcessApp } from '../mcp/api-client';
import { chatToolHandlers, type ChatToolDeps, type ChatToolHandlers } from '../mcp/chat-tools';
import { createActingApiCall } from './acting-api-call';
import { getLog } from '../server-log';

/** The tool's answer as a value; a tool error becomes an error with the API's message. */
function valueOf(result: CallToolResult): unknown {
  const first = result.content[0];
  const text = first !== undefined && first.type === 'text' ? first.text : '';
  let parsed: unknown = text;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    // Plain text: passed on as it is.
  }
  if (result.isError === true) {
    const error =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : text;
    throw new Error(error);
  }
  return parsed;
}

/** Why another chat may not write into this one now, or null. */
async function wakeRefusal(conversationId: string, caller: ChatCaller): Promise<string | null> {
  if (conversationId === caller.platformConversationId) {
    return 'чат не пишет сам себе: ответ на своё сообщение будил бы его снова и снова';
  }
  const target = await conversationDb.findConversationByPlatformId(conversationId);
  // An unknown chat is the route's to refuse, with its own words.
  if (target === null) return null;
  const limit = maxUnattendedWakes();
  const woken = await countUnattendedWakes(target.id);
  return woken >= limit
    ? `чат ${conversationId} уже ${woken} раз подряд разбужен без сообщения человека — ` +
        'дождитесь, пока в нём напишет человек'
    : null;
}

/** What a test replaces: how the parent of a new chat is written. */
export interface ChatOperationSeams {
  setParent?: (childId: string, parentId: string) => Promise<void>;
}

/** Make the new chat a child of the caller; a chat left without its parent is deleted. */
async function adopt(childId: string, parentId: string, seams: ChatOperationSeams): Promise<void> {
  try {
    await (seams.setParent ?? setConversationParent)(childId, parentId);
  } catch (error) {
    await conversationDb.softDeleteConversation(childId).catch((deleteError: unknown) => {
      getLog().error({ err: deleteError, childId }, 'chat_delegation.orphan_delete_failed');
    });
    throw error;
  }
}

export function createChatOperations(
  app: InProcessApp,
  deps: ChatToolDeps = {},
  seams: ChatOperationSeams = {}
): ChatOperations {
  const tools = (caller: ChatCaller): ChatToolHandlers =>
    chatToolHandlers(
      createActingApiCall(app, {
        userId: caller.userId,
        conversationDbId: caller.conversationDbId,
      }),
      deps,
      { caller: { conversationDbId: caller.conversationDbId } }
    );

  const send: ChatOperations['send'] = async (input, caller) => {
    const refused = await wakeRefusal(input.conversationId, caller);
    if (refused !== null) throw new Error(refused);
    return valueOf(await tools(caller).send_message(input));
  };

  return {
    listProjects: async (input, caller) => valueOf(await tools(caller).list_projects(input)),
    list: async (input, caller) => valueOf(await tools(caller).list_conversations(input)),
    create: async (input, caller) => {
      const refused =
        (await childDepthRefusal(caller.conversationDbId)) ??
        (await childCountRefusal(caller.conversationDbId));
      if (refused !== null) throw new Error(refused);
      const { message, ...fields } = input;
      const created = valueOf(await tools(caller).create_conversation(fields)) as {
        conversationId?: unknown;
        id?: unknown;
      };
      if (typeof created.id !== 'string' || typeof created.conversationId !== 'string') {
        throw new Error('чат создан, но сервер не назвал его id');
      }
      await adopt(created.id, caller.conversationDbId, seams);
      if (message === undefined) return created;
      const firstMessage = await send(
        { conversationId: created.conversationId, message, waitSeconds: 0 },
        caller
      );
      return { ...created, firstMessage };
    },
    send,
    read: async (input, caller) => valueOf(await tools(caller).get_messages(input)),
    state: async (input, caller) => valueOf(await tools(caller).get_conversation_state(input)),
    stop: async (input, caller) => valueOf(await tools(caller).stop_turn(input)),
    unqueue: async (input, caller) => valueOf(await tools(caller).unqueue_message(input)),
  };
}
