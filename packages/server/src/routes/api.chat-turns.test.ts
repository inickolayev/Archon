// @archon-test-isolated
/**
 * The routes of a chat's turns and queue (chesswin-factory#46): taking a message back before
 * the agent has it. A real in-memory SQLite stands behind core's store.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { setLogLevel } from '@archon/paths';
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

const { addMessage } = await import('@archon/core/db/messages');
const { queuedDeliveryMetadata, readDelivery } = await import('@archon/core/utils/chat-turns');
const { registerChatTurnRoutes } = await import('./api.chat-turns');

const emitted: string[] = [];
const app = new OpenAPIHono({ defaultHook: validationErrorHook });
const running = new Map<string, string>();
registerChatTurnRoutes(app, {
  webAdapter: {
    emitSSE: async (_id: string, event: string) => {
      emitted.push(event);
    },
  },
  lockManager: {
    activeTurn: (conversationId: string) => {
      const turnId = running.get(conversationId);
      return turnId === undefined ? undefined : { turnId };
    },
  },
});

async function metadataOf(id: string): Promise<unknown> {
  const result = await db.query<{ metadata: string }>(
    'SELECT metadata FROM remote_agent_messages WHERE id = $1',
    [id]
  );
  return result.rows[0]?.metadata;
}

function unqueue(conversation: string, messageId: string): Promise<Response> {
  return Promise.resolve(
    app.request(`/api/conversations/${conversation}/messages/${messageId}/delivery`, {
      method: 'DELETE',
    })
  );
}

beforeEach(async () => {
  emitted.length = 0;
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conv-1', 'web', 'web-1'), ('conv-2', 'web', 'web-2')`,
    []
  );
});

describe('DELETE /api/conversations/{id}/messages/{messageId}/delivery', () => {
  test('Снять ожидающее: a queued message is taken back', async () => {
    const row = await addMessage('conv-1', 'user', 'B', queuedDeliveryMetadata());
    const res = await unqueue('web-1', row.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messageId: row.id, delivery: { state: 'unqueued' } });
    expect(readDelivery(await metadataOf(row.id))).toEqual({ state: 'unqueued' });
    expect(emitted.length).toBe(1);
  });

  test('Снять доставленное: the agent already has it', async () => {
    const row = await addMessage('conv-1', 'user', 'B', {
      delivery: { state: 'delivered', turnId: 't-1' },
    });
    const res = await unqueue('web-1', row.id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      'сообщение уже у агента — ход можно только остановить'
    );
    expect(readDelivery(await metadataOf(row.id))).toEqual({ state: 'delivered', turnId: 't-1' });
  });

  test('a message of another chat is not found', async () => {
    const row = await addMessage('conv-2', 'user', 'B', queuedDeliveryMetadata());
    const res = await unqueue('web-1', row.id);
    expect(res.status).toBe(404);
    expect(readDelivery(await metadataOf(row.id))).toEqual({ state: 'queued' });
  });

  test('an unknown chat is not found', async () => {
    const res = await unqueue('web-404', 'whatever');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/conversations/{id}/turn', () => {
  test('answering, with its turn and how many messages wait', async () => {
    running.set('web-1', 'turn-a');
    await addMessage('conv-1', 'user', 'B', queuedDeliveryMetadata());
    await addMessage('conv-1', 'user', 'C', queuedDeliveryMetadata());
    const res = await app.request('/api/conversations/web-1/turn');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: 'answering', turnId: 'turn-a', queued: 2 });
    running.delete('web-1');
  });

  test('idle with nothing waiting', async () => {
    const res = await app.request('/api/conversations/web-2/turn');
    expect(await res.json()).toEqual({ state: 'idle', queued: 0 });
  });

  test('an unknown chat is not found', async () => {
    expect((await app.request('/api/conversations/web-404/turn')).status).toBe(404);
  });

  test('the chat model choice comes along, so the console shows what is set', async () => {
    const { rememberTurnModel } = await import('@archon/core/utils/chat-turns');
    await rememberTurnModel('conv-2', { tier: 'small', effort: 'high' });
    const res = await app.request('/api/conversations/web-2/turn');
    expect(await res.json()).toEqual({
      state: 'idle',
      queued: 0,
      turnModel: { tier: 'small', effort: 'high' },
    });
  });
});

describe('the tier and effort lists', () => {
  test('the wire schema accepts exactly what core accepts', async () => {
    const { TURN_EFFORTS, TURN_TIERS } = await import('@archon/core/utils/chat-turns');
    const { WIRE_TURN_EFFORTS, WIRE_TURN_TIERS } = await import('./schemas/chat-turn.schemas');
    expect([...WIRE_TURN_TIERS]).toEqual([...TURN_TIERS]);
    expect([...WIRE_TURN_EFFORTS]).toEqual([...TURN_EFFORTS]);
  });
});
