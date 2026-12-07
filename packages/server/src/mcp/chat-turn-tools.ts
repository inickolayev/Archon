/**
 * ChessWin (chesswin-factory#46): a chat's turn and queue over MCP — thin wrappers over REST,
 * like the other tools: whether the chat is answering and how much waits, stopping its turn,
 * taking a queued message back. `send_message`'s model fields live with it in `chat-tools.ts`.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ApiCall } from './api-client';
import { asRecord, respond } from './tool-kit';

/** The lists the REST schema accepts; a value outside them is refused before any call. */
export const MCP_TURN_TIERS = ['small', 'medium', 'large'] as const;
export const MCP_TURN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const turnModelInput = {
  tier: z
    .enum(MCP_TURN_TIERS)
    .optional()
    .describe('Model tier for this chat from now on: small, medium or large'),
  effort: z
    .enum(MCP_TURN_EFFORTS)
    .optional()
    .describe('Reasoning effort for this chat from now on: low, medium, high, xhigh or max'),
};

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

export function registerChatTurnTools(server: McpServer, call: ApiCall): void {
  server.registerTool(
    'get_conversation_state',
    {
      description:
        'Whether a conversation is answering now (and which turn), and how many messages wait ' +
        'for it. A message sent while it answers reaches the running turn at its next step.',
      inputSchema: { conversationId: z.string().min(1) },
    },
    async ({ conversationId }) =>
      respond(await call('GET', `${conversationPath(conversationId)}/turn`), data => data)
  );

  server.registerTool(
    'stop_turn',
    {
      description:
        'Stop a conversation’s turn: the running one, or only the turn `turnId` names. ' +
        'Messages still waiting are answered by the next turn.',
      inputSchema: {
        conversationId: z.string().min(1),
        turnId: z.string().min(1).optional().describe('Stop only this turn'),
      },
    },
    async ({ conversationId, turnId }) => {
      const path = conversationPath(conversationId);
      const result =
        turnId === undefined
          ? await call('POST', `${path}/stop`)
          : await call('POST', `${path}/cancel`, { body: { turnId } });
      return respond(result, data => data);
    }
  );

  server.registerTool(
    'unqueue_message',
    {
      description:
        'Take back a message the agent has not taken yet (delivery `queued`). Refused once the ' +
        'agent has it — then only stop_turn helps.',
      inputSchema: { conversationId: z.string().min(1), messageId: z.string().min(1) },
    },
    async ({ conversationId, messageId }) =>
      respond(
        await call(
          'DELETE',
          `${conversationPath(conversationId)}/messages/${encodeURIComponent(messageId)}/delivery`
        ),
        data => data
      )
  );
}
