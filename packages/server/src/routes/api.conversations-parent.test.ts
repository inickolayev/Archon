// @archon-test-isolated
/**
 * ChessWin (chesswin-factory#47): the list of chats names each chat's parent — the chat that
 * created it — and its author; a chat created from outside (REST, MCP, console) has none.
 * A real in-memory SQLite stands behind core's store.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { setLogLevel } from '@archon/paths';
import type { WebAdapter } from '../adapters/web';
import type { OrchestratorDispatch } from './api-message-dispatch';
import { validationErrorHook } from './openapi-defaults';

setLogLevel('silent');

const { SqliteAdapter, sqliteDialect } = await import('@archon/core/db/adapters/sqlite');
const db = new SqliteAdapter(':memory:');
afterAll(() => db.close());
const realConnection = { ...(await import('@archon/core/db/connection')) };
mock.module('@archon/core/db/connection', () => ({
  ...realConnection,
  pool: db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

// Creating a conversation resolves the default provider from the home's config; the row it
// writes is what matters here, so the provider is fixed.
const realConversations = { ...(await import('@archon/core/db/conversations')) };
mock.module('@archon/core/db/conversations', () => ({
  ...realConversations,
  getOrCreateConversation: async (
    platformType: string,
    platformId: string,
    codebaseId?: string,
    _parent?: unknown,
    userId?: string
  ) => {
    const created = await db.query(
      `INSERT INTO remote_agent_conversations
         (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, user_id)
       VALUES ($1, $2, 'claude', $3, $4) RETURNING *`,
      [platformType, platformId, codebaseId ?? null, userId ?? null]
    );
    return created.rows[0];
  },
}));

const { setConversationParent } = await import('@archon/core/conversations/chat-parent');
const { registerConversationRoutes } = await import('./api.conversations');

const app = new OpenAPIHono({ defaultHook: validationErrorHook });
const dispatch = mock(async () => ({ accepted: true, status: 'started', turnId: 't-1' }));
registerConversationRoutes(app, {
  webAdapter: { setConversationDbId: () => undefined } as unknown as WebAdapter,
  dispatchToOrchestrator: dispatch as unknown as OrchestratorDispatch,
});

interface ListedChat {
  id: string;
  platform_conversation_id: string;
  user_id: string | null;
  parent_conversation_id?: string | null;
}

async function list(query = ''): Promise<ListedChat[]> {
  const res = await app.request(`/api/conversations${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as ListedChat[];
}

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query('DELETE FROM remote_agent_users', []);
  await db.query(
    `INSERT INTO remote_agent_users (id, display_name, role) VALUES ('user-1', 'Igor', 'admin')`,
    []
  );
  await db.query(
    `INSERT INTO remote_agent_conversations
       (id, platform_type, platform_conversation_id, title, user_id, codebase_id)
     VALUES ('conv-a', 'web', 'web-a', 'Координатор', 'user-1', NULL),
            ('conv-b', 'web', 'web-b', 'Разработчик', 'user-1', NULL),
            ('conv-c', 'web', 'web-c', 'Сам по себе', 'user-1', NULL)`,
    []
  );
});

describe('GET /api/conversations', () => {
  test('Список чатов: a child names its parent and the same author as its parent', async () => {
    await setConversationParent('conv-b', 'conv-a');
    const chats = await list();
    const child = chats.find(c => c.id === 'conv-b');
    const parent = chats.find(c => c.id === 'conv-a');
    expect(child).toMatchObject({ parent_conversation_id: 'conv-a', user_id: 'user-1' });
    expect(child?.user_id).toBe(parent?.user_id ?? 'missing');
    expect(parent?.parent_conversation_id ?? null).toBeNull();
  });

  test('parentId narrows the list to one chat’s children', async () => {
    await setConversationParent('conv-b', 'conv-a');
    const children = await list('?parentId=conv-a');
    expect(children.map(c => c.id)).toEqual(['conv-b']);
  });
});

describe('POST /api/conversations', () => {
  test('Внешнее создание: a chat created from outside has no parent', async () => {
    const res = await app.request('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const { conversationId } = (await res.json()) as { conversationId: string };
    const read = await app.request(`/api/conversations/${conversationId}`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ parent_conversation_id: null });
  });

  test('the body cannot name a parent', async () => {
    const res = await app.request('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'привет', parentConversationId: 'conv-a' }),
    });
    expect(res.status).toBe(400);
  });
});
