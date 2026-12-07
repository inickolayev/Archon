/**
 * ChessWin (chesswin-factory#46): a chat's turn and queue over MCP — thin wrappers over REST,
 * like the other tools: whether the chat is answering and how much waits, stopping its turn,
 * taking a queued message back. `send_message`'s model fields live with it.
 *
 * ChessWin (chesswin-factory#47): names, schemas and descriptions come from the registry in
 * core (`@archon/core/conversations/chat-delegation`), which a chat's agent is given too.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ChatToolInput } from '@archon/core/conversations/chat-delegation';
import type { ApiCall } from './api-client';
import { registerFromRegistry } from './chat-tools';
import { asRecord, respond } from './tool-kit';

/** A message's delivery and an answer's model, from the stored metadata. */
export function turnFieldsOf(row: unknown): Record<string, unknown> {
  const raw = asRecord(row).metadata;
  let metadata: Record<string, unknown> = {};
  if (typeof raw === 'string') {
    try {
      metadata = asRecord(JSON.parse(raw));
    } catch {
      metadata = {};
    }
  } else {
    metadata = asRecord(raw);
  }
  return {
    ...(metadata.delivery !== undefined ? { delivery: metadata.delivery } : {}),
    ...(metadata.turnModel !== undefined ? { turnModel: metadata.turnModel } : {}),
  };
}

function conversationPath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}`;
}

export interface ChatTurnToolHandlers {
  get_conversation_state(input: ChatToolInput<'get_conversation_state'>): Promise<CallToolResult>;
  stop_turn(input: ChatToolInput<'stop_turn'>): Promise<CallToolResult>;
  unqueue_message(input: ChatToolInput<'unqueue_message'>): Promise<CallToolResult>;
}

export function chatTurnToolHandlers(call: ApiCall): ChatTurnToolHandlers {
  return {
    get_conversation_state: async ({ conversationId }) =>
      respond(await call('GET', `${conversationPath(conversationId)}/turn`), data => data),

    stop_turn: async ({ conversationId, turnId }) => {
      const path = conversationPath(conversationId);
      const result =
        turnId === undefined
          ? await call('POST', `${path}/stop`)
          : await call('POST', `${path}/cancel`, { body: { turnId } });
      return respond(result, data => data);
    },

    unqueue_message: async ({ conversationId, messageId }) =>
      respond(
        await call(
          'DELETE',
          `${conversationPath(conversationId)}/messages/${encodeURIComponent(messageId)}/delivery`
        ),
        data => data
      ),
  };
}

export function registerChatTurnTools(server: McpServer, call: ApiCall): void {
  registerFromRegistry(server, chatTurnToolHandlers(call), [
    'get_conversation_state',
    'stop_turn',
    'unqueue_message',
  ]);
}
