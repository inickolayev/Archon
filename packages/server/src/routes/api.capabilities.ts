/**
 * ChessWin (chesswin-factory#48): what a chat can run with `/`, and which MCP servers a
 * chat, a project and the factory connect — for the console's `/` suggestions and its
 * Factory page, and for the factory's MCP tools.
 */
import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  chatTarget,
  describeTarget,
  projectTarget,
  type ChatSessionView,
} from '@archon/core/chat-capabilities';
import * as codebaseDb from '@archon/core/db/codebases';
import {
  authorizeConversation,
  requireConversationVisibility,
  resolveWebUserId,
} from './api-request-auth';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
import { conversationIdParamsSchema } from './schemas/conversation.schemas';
import {
  chatCommandsQuerySchema,
  chatCommandsResponseSchema,
  conversationCommandsQuerySchema,
  mcpServersQuerySchema,
  mcpServersResponseSchema,
} from './schemas/capabilities.schemas';

const errors = {
  401: jsonError('Authentication required'),
  500: jsonError('The session could not be read'),
  503: jsonError('Identity backend unavailable'),
};

const conversationCommandsRoute = createRoute({
  method: 'get',
  path: '/api/conversations/{id}/commands',
  tags: ['Conversations'],
  summary: "A chat's slash commands and skills, with where each comes from",
  request: { params: conversationIdParamsSchema, query: conversationCommandsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: chatCommandsResponseSchema } },
      description: 'OK',
    },
    404: jsonError('Not found'),
    ...errors,
  },
});

const chatCommandsRoute = createRoute({
  method: 'get',
  path: '/api/chat-commands',
  tags: ['Conversations'],
  summary: 'The slash commands and skills a new chat of a project (or of no project) would have',
  request: { query: chatCommandsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: chatCommandsResponseSchema } },
      description: 'OK',
    },
    404: jsonError('Project not found'),
    ...errors,
  },
});

const mcpServersRoute = createRoute({
  method: 'get',
  path: '/api/mcp-servers',
  tags: ['System'],
  summary: 'MCP servers of the factory and, when named, of a project or a chat',
  request: { query: mcpServersQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: mcpServersResponseSchema } },
      description: 'OK',
    },
    404: jsonError('Not found'),
    ...errors,
  },
});

function wantsRefresh(c: Context): boolean {
  const refresh = c.req.query('refresh');
  return refresh === '1' || refresh === 'true';
}

function sessionFields(view: ChatSessionView): Omit<ChatSessionView, 'commands' | 'mcpServers'> {
  return {
    cwd: view.cwd,
    provider: view.provider,
    described: view.described,
    checkedAt: view.checkedAt,
  };
}

function readFailure(c: Context, error: unknown, event: string): Response {
  getLog().error({ err: error as Error }, event);
  return apiError(c, 500, 'The session could not be read', (error as Error).message);
}

/** The person the probe runs as: the caller, as a chat turn runs as its sender. */
async function callerId(c: Context): Promise<string | undefined | { error: Response }> {
  const visibility = await requireConversationVisibility(c);
  if ('error' in visibility) return visibility;
  return visibility.kind === 'owner' ? visibility.userId : await resolveWebUserId(c);
}

export function registerCapabilityRoutes(app: OpenAPIHono): void {
  const register = openApiRouteRegistrar(app);

  register(conversationCommandsRoute, async c => {
    const platformId = c.req.param('id') ?? '';
    try {
      const access = await authorizeConversation(c, { platformId }, 'read');
      if ('error' in access) return access.error;
      const userId =
        access.visibility.kind === 'owner' ? access.visibility.userId : await resolveWebUserId(c);
      const view = await describeTarget(
        await chatTarget(access.conversation, userId),
        wantsRefresh(c)
      );
      return c.json({ ...sessionFields(view), commands: view.commands });
    } catch (error) {
      return readFailure(c, error, 'chat_commands_failed');
    }
  });

  register(chatCommandsRoute, async c => {
    try {
      const userId = await callerId(c);
      if (typeof userId === 'object') return userId.error;
      const codebaseId = c.req.query('codebaseId');
      const codebase = codebaseId !== undefined ? await codebaseDb.getCodebase(codebaseId) : null;
      if (codebaseId !== undefined && codebase === null) {
        return apiError(c, 404, 'Project not found');
      }
      const view = await describeTarget(await projectTarget(codebase, userId), wantsRefresh(c));
      return c.json({ ...sessionFields(view), commands: view.commands });
    } catch (error) {
      return readFailure(c, error, 'chat_commands_failed');
    }
  });

  register(mcpServersRoute, async c => {
    try {
      const userId = await callerId(c);
      if (typeof userId === 'object') return userId.error;
      const refresh = wantsRefresh(c);
      const conversationId = c.req.query('conversationId');
      const codebaseId = c.req.query('codebaseId');

      let projectView: ChatSessionView | null = null;
      if (conversationId !== undefined) {
        const access = await authorizeConversation(c, { platformId: conversationId }, 'read');
        if ('error' in access) return access.error;
        projectView = await describeTarget(await chatTarget(access.conversation, userId), refresh);
      } else if (codebaseId !== undefined) {
        const codebase = await codebaseDb.getCodebase(codebaseId);
        if (codebase === null) return apiError(c, 404, 'Project not found');
        projectView = await describeTarget(await projectTarget(codebase, userId), refresh);
      }
      const factoryView = await describeTarget(await projectTarget(null, userId), refresh);
      return c.json({
        factory: {
          ...sessionFields(factoryView),
          servers: factoryView.mcpServers.filter(server => server.scope !== 'project'),
        },
        project:
          projectView === null
            ? null
            : { ...sessionFields(projectView), servers: projectView.mcpServers },
      });
    } catch (error) {
      return readFailure(c, error, 'mcp_servers_failed');
    }
  });
}
