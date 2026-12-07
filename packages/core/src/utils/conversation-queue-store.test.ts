// @archon-test-isolated
/**
 * The delivery state of a chat message and the record of a chat turn, kept in message
 * metadata (chesswin-factory#46). Isolated because the connection mock uses a real
 * in-memory SQLite adapter.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';

setLogLevel('silent');

const { SqliteAdapter, sqliteDialect } = await import('../db/adapters/sqlite');
const db = new SqliteAdapter(':memory:');
afterAll(() => db.close());

const realConnection = { ...(await import('../db/connection')) };
mock.module('../db/connection', () => ({
  ...realConnection,
  pool: db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const store = await import('./conversation-queue-store');
const { addMessage } = await import('../db/messages');

async function queued(conversation: string, text: string): Promise<string> {
  const row = await addMessage(conversation, 'user', text, store.queuedDeliveryMetadata());
  return row.id;
}

async function metadataOf(id: string): Promise<Record<string, unknown>> {
  const result = await db.query<{ metadata: string }>(
    'SELECT metadata FROM remote_agent_messages WHERE id = $1',
    [id]
  );
  return JSON.parse(result.rows[0]?.metadata ?? '{}') as Record<string, unknown>;
}

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, user_id)
     VALUES ('conv-1', 'web', 'web-1', NULL), ('conv-2', 'telegram', '42:1', NULL)`,
    []
  );
});

describe('message delivery', () => {
  test('a message is saved queued and listed in the order it was sent', async () => {
    const b = await queued('conv-1', 'B');
    const c = await queued('conv-1', 'C');
    await addMessage('conv-1', 'assistant', 'reply');
    const list = await store.listQueuedMessages('conv-1');
    expect(list.map(m => m.id)).toEqual([b, c]);
    expect(list.map(m => m.content)).toEqual(['B', 'C']);
  });

  test('queued → delivered into a turn, only once', async () => {
    const b = await queued('conv-1', 'B');
    expect(await store.takeQueued(b, 'delivered', 'turn-a')).toBe(true);
    expect(await store.takeQueued(b, 'merged', 'turn-b')).toBe(false);
    expect(store.readDelivery(await metadataOf(b))).toEqual({
      state: 'delivered',
      turnId: 'turn-a',
    });
    expect(await store.listQueuedMessages('conv-1')).toEqual([]);
  });

  test('queued → merged into a turn', async () => {
    const b = await queued('conv-1', 'B');
    expect(await store.takeQueued(b, 'merged', 'turn-b')).toBe(true);
    expect(store.readDelivery(await metadataOf(b))).toEqual({ state: 'merged', turnId: 'turn-b' });
  });

  test('a delivery the turn did not take goes back to the queue', async () => {
    const b = await queued('conv-1', 'B');
    await store.takeQueued(b, 'delivered', 'turn-a');
    expect(await store.returnToQueue(b, 'turn-other')).toBe(false);
    expect(await store.returnToQueue(b, 'turn-a')).toBe(true);
    expect(store.readDelivery(await metadataOf(b))).toEqual({ state: 'queued' });
  });

  test('Снять ожидающее: a queued message is unqueued and nobody takes it', async () => {
    const b = await queued('conv-1', 'B');
    expect(await store.unqueueMessage('conv-1', b)).toBe('unqueued');
    expect(store.readDelivery(await metadataOf(b))).toEqual({ state: 'unqueued' });
    expect(await store.takeQueued(b, 'merged', 'turn-b')).toBe(false);
    expect(await store.listQueuedMessages('conv-1')).toEqual([]);
  });

  test('Снять доставленное: a delivered or merged message cannot be unqueued', async () => {
    const b = await queued('conv-1', 'B');
    const c = await queued('conv-1', 'C');
    await store.takeQueued(b, 'delivered', 'turn-a');
    await store.takeQueued(c, 'merged', 'turn-b');
    expect(await store.unqueueMessage('conv-1', b)).toBe('not_queued');
    expect(await store.unqueueMessage('conv-1', c)).toBe('not_queued');
  });

  test('another conversation’s message, or none, is not found', async () => {
    const b = await queued('conv-1', 'B');
    expect(await store.unqueueMessage('conv-2', b)).toBe('not_found');
    expect(await store.unqueueMessage('conv-1', 'missing')).toBe('not_found');
  });

  test('a message without a delivery state (written before #46) is never queued', async () => {
    const old = await addMessage('conv-1', 'user', 'old');
    expect(await store.listQueuedMessages('conv-1')).toEqual([]);
    expect(await store.unqueueMessage('conv-1', old.id)).toBe('not_queued');
  });

  test('conversations with queued messages are found across the install', async () => {
    await queued('conv-1', 'B');
    const t = await queued('conv-2', 'T');
    await store.takeQueued(t, 'merged', 'turn-x');
    await queued('conv-2', 'U');
    const found = await store.listConversationsWithQueued();
    expect(found.map(c => c.platformConversationId).sort()).toEqual(['42:1', 'web-1']);
    expect(await store.countQueued('conv-1')).toBe(1);
  });
});

describe('queued messages by sender', () => {
  test('a conversation is found once per sender who has messages waiting', async () => {
    await db.query(
      `INSERT OR IGNORE INTO remote_agent_users (id, display_name) VALUES ('ada', 'Ada'), ('bob', 'Bob')`,
      []
    );
    await addMessage('conv-1', 'user', 'A1', store.queuedDeliveryMetadata(), 'ada');
    await addMessage('conv-1', 'user', 'A2', store.queuedDeliveryMetadata(), 'ada');
    await addMessage('conv-1', 'user', 'B1', store.queuedDeliveryMetadata(), 'bob');
    const found = await store.listConversationsWithQueued();
    expect(found.map(c => `${c.conversationDbId}:${c.sender}`).sort()).toEqual([
      'conv-1:ada',
      'conv-1:bob',
    ]);
  });

  test("a sender's queue holds only that sender's messages", async () => {
    await db.query(
      `INSERT OR IGNORE INTO remote_agent_users (id, display_name) VALUES ('ada', 'Ada'), ('bob', 'Bob')`,
      []
    );
    await addMessage('conv-1', 'user', 'A1', store.queuedDeliveryMetadata(), 'ada');
    await addMessage('conv-1', 'user', 'B1', store.queuedDeliveryMetadata(), 'bob');
    await addMessage('conv-1', 'user', 'N1', store.queuedDeliveryMetadata());
    const contents = async (sender: string | null): Promise<string[]> =>
      (await store.listQueuedMessages('conv-1', sender)).map(m => m.content);
    expect(await contents('ada')).toEqual(['A1']);
    expect(await contents('bob')).toEqual(['B1']);
    expect(await contents(null)).toEqual(['N1']);
  });
});

describe('turn record', () => {
  test('running → answered', async () => {
    const b = await queued('conv-1', 'B');
    const record = await store.startTurnRecord(b, 'turn-a', 1_000);
    expect(record).toEqual({
      id: 'turn-a',
      state: 'running',
      startedAt: new Date(1_000).toISOString(),
      lastActivityAt: new Date(1_000).toISOString(),
      // The process that runs it: a start never takes its own turns for cut off.
      bootId: store.CURRENT_BOOT_ID,
    });
    expect(await store.finishTurnRecord(b, 'turn-a', 'answered')).toBe(true);
    expect(store.readTurn(await metadataOf(b))?.state).toBe('answered');
  });

  test('running → stopped, and a finished turn is not finished again', async () => {
    const b = await queued('conv-1', 'B');
    await store.startTurnRecord(b, 'turn-a', 1_000);
    expect(await store.finishTurnRecord(b, 'turn-a', 'stopped')).toBe(true);
    expect(await store.finishTurnRecord(b, 'turn-a', 'answered')).toBe(false);
    expect(store.readTurn(await metadataOf(b))?.state).toBe('stopped');
  });

  test('activity moves lastActivityAt of a running turn only', async () => {
    const b = await queued('conv-1', 'B');
    await store.startTurnRecord(b, 'turn-a', 1_000);
    expect(await store.touchTurnRecord(b, 'turn-a', 5_000)).toBe(true);
    expect(store.readTurn(await metadataOf(b))?.lastActivityAt).toBe(new Date(5_000).toISOString());
    await store.finishTurnRecord(b, 'turn-a', 'answered');
    expect(await store.touchTurnRecord(b, 'turn-a', 9_000)).toBe(false);
  });

  test('running → continued once, then interrupted', async () => {
    const b = await queued('conv-1', 'B');
    await store.startTurnRecord(b, 'turn-a', 1_000);
    expect(await store.listCutOffTurns()).toHaveLength(1);
    expect(await store.markTurnContinued(b, 'turn-a', 2_000)).toBe(true);
    expect(await store.markTurnContinued(b, 'turn-a', 3_000)).toBe(false);
    const continued = store.readTurn(await metadataOf(b));
    expect(continued?.state).toBe('continued');
    expect(continued?.continued).toBe(true);
    // The continuation runs: the record is running again and still says it was continued.
    expect(await store.resumeTurnRecord(b, 'turn-a', 2_500)).toBe(true);
    expect(store.readTurn(await metadataOf(b))).toMatchObject({
      state: 'running',
      continued: true,
    });
    expect(await store.markTurnInterrupted(b, 'turn-a')).toBe(true);
    expect(store.readTurn(await metadataOf(b))?.state).toBe('interrupted');
    expect(await store.listCutOffTurns()).toEqual([]);
  });

  test('a running turn is listed with its conversation', async () => {
    const b = await queued('conv-2', 'B');
    await store.startTurnRecord(b, 'turn-a', 1_000);
    const [running] = await store.listCutOffTurns();
    expect(running).toMatchObject({
      messageId: b,
      conversationDbId: 'conv-2',
      platformConversationId: '42:1',
      platformType: 'telegram',
      record: { id: 'turn-a', state: 'running' },
    });
  });
});

describe('the startup scans use an index (review #46)', () => {
  /** The SQL a store call sends, and SQLite's plan for it. */
  async function planOf(call: () => Promise<unknown>): Promise<string> {
    const sent: { sql: string; params: unknown[] }[] = [];
    const query = db.query.bind(db);
    db.query = (async (sql: string, params: unknown[] = []) => {
      sent.push({ sql, params });
      return query(sql, params);
    }) as typeof db.query;
    try {
      await call();
    } finally {
      db.query = query;
    }
    const first = sent[0];
    if (first === undefined) throw new Error('no query sent');
    // The adapter reads rows only for SELECT; the plan is asked of its bun:sqlite handle.
    const raw = (db as unknown as { db: import('bun:sqlite').Database }).db;
    const sql = first.sql.replace(/\$\d+/g, '?');
    const plan = raw
      .query<{ detail: string }, never[]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...(first.params as never[]));
    return plan.map(row => row.detail).join('\n');
  }

  test('conversations with queued messages: no full scan of the messages', async () => {
    const plan = await planOf(() => store.listConversationsWithQueued());
    expect(plan).toContain('idx_messages_chat_queued');
  });

  test('cut-off turns: no full scan of the messages', async () => {
    const plan = await planOf(() => store.listCutOffTurns());
    expect(plan).toContain('idx_messages_chat_turn_open');
  });
});
