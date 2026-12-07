/**
 * ChessWin (chesswin-factory#46): a chat's queue and turns over REST — what the console, the
 * MCP tools and any other client use to see and steer a chat that is working.
 *
 * Who may act here is who may send to the chat (`authorizeDispatchConversation`): taking a
 * message back is part of writing to the chat, not of reading it.
 */
import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import type { ConversationLockManager } from '@archon/core';
import {
  countQueued,
  dropAttachments,
  readTurnModel,
  unqueueMessage,
} from '@archon/core/utils/chat-turns';
import type { WebAdapter } from '../adapters/web';
import { authorizeConversation, authorizeDispatchConversation } from './api-request-auth';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
import {
  conversationTurnStateSchema,
  messageDeliveryParamsSchema,
  unqueueMessageResponseSchema,
} from './schemas/chat-turn.schemas';
import { conversationIdParamsSchema } from './schemas/conversation.schemas';

/** Why a message cannot be taken back: the agent has it already. */
export const ALREADY_WITH_AGENT = 'сообщение уже у агента — ход можно только остановить';

const unqueueMessageRoute = createRoute({
  method: 'delete',
  path: '/api/conversations/{id}/messages/{messageId}/delivery',
  tags: ['Conversations'],
  summary: 'Take back a message the agent does not have yet',
  description:
    'A message sent while the chat is answering waits in the queue until the running turn ' +
    'takes it at its next step, or until the next turn starts. Until then it can be taken ' +
    'back: it stays in the history as `unqueued`, and the agent never receives it. A ' +
    'message already delivered or merged into a turn answers 409; that turn can only be ' +
    'stopped.',
  request: { params: messageDeliveryParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: unqueueMessageResponseSchema } },
      description: 'Taken back',
    },
    401: jsonError('Authentication required'),
    404: jsonError('Not found'),
    409: jsonError('The agent already has the message'),
    500: jsonError('Server error'),
    503: jsonError('Identity backend unavailable'),
  },
});

const conversationTurnRoute = createRoute({
  method: 'get',
  path: '/api/conversations/{id}/turn',
  tags: ['Conversations'],
  summary: 'Whether the chat is answering, and how many messages wait',
  description:
    '`answering` while a turn of the chat runs, with the id a stop names; `queued` counts the ' +
    'messages the agent has not taken yet. A message sent while the chat answers reaches the ' +
    'running turn at its next step, or one next turn. `turnModel` is the chat model choice, ' +
    'absent while the chat runs the personal default.',
  request: { params: conversationIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: conversationTurnStateSchema } },
      description: 'The chat turn state',
    },
    401: jsonError('Authentication required'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
    503: jsonError('Identity backend unavailable'),
  },
});

export interface ChatTurnRouteDeps {
  webAdapter: Pick<WebAdapter, 'emitSSE'>;
  lockManager: Pick<ConversationLockManager, 'activeTurn'>;
}

export function registerChatTurnRoutes(
  app: OpenAPIHono,
  { webAdapter, lockManager }: ChatTurnRouteDeps
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  registerOpenApiRoute(conversationTurnRoute, async c => {
    const conversationId = c.req.param('id') ?? '';
    try {
      const access = await authorizeConversation(c, { platformId: conversationId }, 'read');
      if ('error' in access) return access.error;
      const turn = lockManager.activeTurn(conversationId);
      const queued = await countQueued(access.conversation.id);
      const turnModel = await readTurnModel(access.conversation.id);
      const choice = turnModel === undefined ? {} : { turnModel };
      return c.json(
        turn === undefined
          ? { state: 'idle' as const, queued, ...choice }
          : {
              state: 'answering' as const,
              turnId: turn.turnId,
              queued,
              ...choice,
            }
      );
    } catch (error) {
      getLog().error({ err: error, conversationId }, 'chat_turns.state_failed');
      return apiError(c, 500, 'Failed to read the chat turn state');
    }
  });

  registerOpenApiRoute(unqueueMessageRoute, async c => {
    const conversationId = c.req.param('id') ?? '';
    const messageId = c.req.param('messageId') ?? '';
    const access = await authorizeDispatchConversation(c, conversationId);
    if ('error' in access) return access.error;
    if (access.conversation === null) return apiError(c, 404, 'Conversation not found');
    try {
      const result = await unqueueMessage(access.conversation.id, messageId);
      if (result === 'not_found') return apiError(c, 404, 'Message not found');
      if (result === 'not_queued') return apiError(c, 409, ALREADY_WITH_AGENT);
      await dropAttachments(messageId);
      // The console redraws the message as taken back without waiting for its next poll.
      await webAdapter
        .emitSSE(
          conversationId,
          JSON.stringify({ type: 'message_delivery', messageId, state: 'unqueued' })
        )
        .catch((err: unknown) => {
          getLog().warn({ err, conversationId }, 'chat_turns.unqueue_notice_failed');
        });
      return c.json({ messageId, delivery: { state: 'unqueued' as const } });
    } catch (error) {
      getLog().error({ err: error, conversationId, messageId }, 'chat_turns.unqueue_failed');
      return apiError(c, 500, 'Failed to take the message back');
    }
  });
}
