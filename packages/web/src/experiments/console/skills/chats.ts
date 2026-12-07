import type { components } from '../../../lib/api.generated';
import { requestJson } from '../lib/http';
import { toConversationSummary, type ConversationSummary } from '../primitives/conversation';
import type { TurnModelChoice } from '../primitives/chat-turn';

/**
 * ChessWin (chesswin-factory#48): chats across projects, what a chat can run with `/`, and the
 * MCP servers of the factory and of a project.
 *
 *   - listAllConversations: GET /api/conversations?mine=true — every project's chats and the
 *     chats of no project; `everyone` drops `mine` and lists other people's chats too.
 *   - getConversation:      GET /api/conversations/:id — the chat a link names, for its project.
 *   - createChat:           POST /api/conversations — with a project, or with none.
 *   - listChatCommands:     GET /api/conversations/:id/commands — the chat's `/` suggestions.
 *   - listNewChatCommands:  GET /api/chat-commands[?codebaseId] — the same for an unsent chat.
 *   - listMcpServers:       GET /api/mcp-servers[?codebaseId][&refresh=1].
 */

export type ChatCommand = components['schemas']['ChatCommand'];
export type ChatMcpServer = components['schemas']['ChatMcpServer'];
export type McpServerGroup = components['schemas']['McpServerGroup'];

/** The factory's servers, and the named project's or chat's (every scope), or null. */
export type McpServers = components['schemas']['McpServersResponse'];

export async function listAllConversations(everyone: boolean): Promise<ConversationSummary[]> {
  const raw = await requestJson('/api/conversations', 'get', {
    query: everyone ? {} : { mine: 'true' },
  });
  return raw.map(toConversationSummary);
}

export async function getConversation(conversationId: string): Promise<ConversationSummary> {
  const raw = await requestJson('/api/conversations/{id}', 'get', {
    params: { id: conversationId },
  });
  return toConversationSummary(raw);
}

export async function createChat(
  codebaseId: string | null,
  message: string,
  choice: TurnModelChoice = {}
): Promise<components['schemas']['CreateConversationResponse']> {
  return requestJson('/api/conversations', 'post', {
    body: codebaseId !== null ? { codebaseId, message, ...choice } : { message, ...choice },
  });
}

export async function listChatCommands(conversationId: string): Promise<ChatCommand[]> {
  const res = await requestJson('/api/conversations/{id}/commands', 'get', {
    params: { id: conversationId },
  });
  return res.commands;
}

export async function listNewChatCommands(codebaseId: string | null): Promise<ChatCommand[]> {
  const res = await requestJson('/api/chat-commands', 'get', {
    query: codebaseId !== null ? { codebaseId } : {},
  });
  return res.commands;
}

export async function listMcpServers(
  codebaseId: string | null,
  refresh: boolean
): Promise<McpServers> {
  return requestJson('/api/mcp-servers', 'get', {
    query: {
      ...(codebaseId !== null ? { codebaseId } : {}),
      ...(refresh ? { refresh: '1' as const } : {}),
    },
  });
}
