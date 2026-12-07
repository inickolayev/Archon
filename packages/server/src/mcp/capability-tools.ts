import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ApiCall } from './api-client';
import { respond } from './tool-kit';

const refresh = z
  .boolean()
  .optional()
  .describe('Ask the session again instead of answering from the 5-minute cache');

/**
 * ChessWin (chesswin-factory#48): a chat's skills and commands, and the MCP servers of the
 * factory, a project or a chat — the same answers the console shows, for an outside agent.
 */
export function registerCapabilityTools(server: McpServer, call: ApiCall): void {
  server.registerTool(
    'list_chat_commands',
    {
      description:
        'List the slash commands and skills a conversation can run as `/<name> <args>`, with ' +
        'where each comes from (engine, project, factory, plugin, builtin).',
      inputSchema: { conversationId: z.string().min(1), refresh },
    },
    async ({ conversationId, refresh: again }) =>
      respond(
        await call('GET', `/api/conversations/${encodeURIComponent(conversationId)}/commands`, {
          query: { refresh: again === true ? '1' : undefined },
        }),
        data => data
      )
  );

  server.registerTool(
    'list_mcp_servers',
    {
      description:
        "List the factory's MCP servers and, given a project or a conversation, that " +
        "session's servers, each with its scope (project, factory, builtin) and connection " +
        'state (connected, failed with its error, needs_auth, pending, disabled).',
      inputSchema: {
        codebaseId: z.string().optional(),
        conversationId: z.string().optional(),
        refresh,
      },
    },
    async ({ codebaseId, conversationId, refresh: again }) =>
      respond(
        await call('GET', '/api/mcp-servers', {
          query: { codebaseId, conversationId, refresh: again === true ? '1' : undefined },
        }),
        data => data
      )
  );
}
