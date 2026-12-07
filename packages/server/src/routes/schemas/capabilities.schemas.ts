/**
 * What a chat can run with `/`, and the MCP servers of a chat, a project and the factory
 * (chesswin-factory#48). The session reports it; the engine adds where each comes from.
 */
import { z } from '@hono/zod-openapi';

export const chatCommandSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    argumentHint: z.string(),
    source: z.enum(['engine', 'project', 'factory', 'plugin', 'builtin']),
  })
  .openapi('ChatCommand');

export const chatMcpServerSchema = z
  .object({
    name: z.string(),
    scope: z.enum(['project', 'factory', 'builtin']),
    status: z.enum(['connected', 'failed', 'needs_auth', 'pending', 'disabled']),
    error: z.string().optional(),
    toolCount: z.number().int().nonnegative(),
  })
  .openapi('ChatMcpServer');

/** The session a view describes, and when it said so. */
const sessionFields = {
  cwd: z.string(),
  provider: z.string(),
  /** False when the provider cannot report what its session offers. */
  described: z.boolean(),
  checkedAt: z.string().datetime().nullable(),
};

export const chatCommandsResponseSchema = z
  .object({ ...sessionFields, commands: z.array(chatCommandSchema) })
  .openapi('ChatCommandsResponse');

const mcpServerGroupSchema = z
  .object({ ...sessionFields, servers: z.array(chatMcpServerSchema) })
  .meta({ id: 'McpServerGroup' });

export const mcpServersResponseSchema = z
  .object({
    /** Servers every chat gets, read in the workspaces root where no repository applies. */
    factory: mcpServerGroupSchema,
    /** All servers of the named project's or chat's session, the factory's included. */
    // A nullable named component becomes a bare $ref in OpenAPI 3.0, losing nullability.
    project: mcpServerGroupSchema.meta({ id: undefined }).nullable(),
  })
  .openapi('McpServersResponse');

const refreshSchema = z
  .enum(['1', 'true'])
  .optional()
  .openapi({ description: 'Ask the session again instead of answering from the 5-minute cache' });

export const conversationCommandsQuerySchema = z.object({ refresh: refreshSchema });

export const chatCommandsQuerySchema = z.object({
  codebaseId: z.string().optional(),
  refresh: refreshSchema,
});

export const mcpServersQuerySchema = z.object({
  codebaseId: z.string().optional(),
  conversationId: z.string().optional(),
  refresh: refreshSchema,
});
