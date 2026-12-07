// @archon-test-isolated
/**
 * The server's part of the recovery after a restart (chesswin-factory#46): what it puts in
 * the conversations' locks and what it says in the chats. A real in-memory SQLite stands
 * behind core's store; the dispatch is recorded, not run.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';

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
const store = await import('@archon/core/utils/conversation-queue-store');
const { recoverChatTurnsAtStart, CHAT_TURN_NOTICE_CATEGORY } = await import('./chat-turn-recovery');

interface Dispatched {
  conversationId: string;
  queue: unknown;
  actor: unknown;
}

const dispatched: Dispatched[] = [];
const telegramSent: { id: string; text: string }[] = [];

const dispatch = async (
  conversationId: string,
  _message: string,
  extra: { actor?: unknown },
  _files?: unknown,
  queue?: unknown
): Promise<{ accepted: boolean; status: string; turnId: string }> => {
  dispatched.push({ conversationId, queue, actor: extra.actor });
  return { accepted: true, status: 'started', turnId: 'lock-turn' };
};

const telegram = {
  sendMessage: async (id: string, text: string): Promise<void> => {
    telegramSent.push({ id, text });
  },
};

async function assistantLines(conversationDbId: string): Promise<unknown[]> {
  const result = await db.query<{ content: string; metadata: string }>(
    `SELECT content, metadata FROM remote_agent_messages
     WHERE conversation_id = $1 AND role = 'assistant' ORDER BY created_at`,
    [conversationDbId]
  );
  return result.rows.map(row => ({ content: row.content, metadata: JSON.parse(row.metadata) }));
}

beforeEach(async () => {
  dispatched.length = 0;
  telegramSent.length = 0;
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query('DELETE FROM remote_agent_users', []);
  await db.query(`INSERT INTO remote_agent_users (id, display_name) VALUES ('user-7', 'Op')`, []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, user_id)
     VALUES ('conv-web', 'web', 'web-1', NULL), ('conv-tg', 'telegram', '42:1', 'user-7')`,
    []
  );
});

describe('recoverChatTurnsAtStart', () => {
  test('a cut-off turn is continued under its own id, in the chat it ran in', async () => {
    const a = await addMessage('conv-tg', 'user', 'task A', {
      delivery: { state: 'delivered', turnId: 'turn-a' },
    });
    // Started by the process before this one, ten minutes ago.
    await store.startTurnRecord(a.id, 'turn-a', Date.now() - 600_000, 'boot-before');
    await recoverChatTurnsAtStart({ dispatch, getTelegramAdapter: () => telegram });
    expect(dispatched).toEqual([
      {
        conversationId: '42:1',
        actor: { kind: 'user', userId: 'user-7' },
        queue: {
          conversationDbId: 'conv-tg',
          continuation: { recordMessageId: a.id, turnId: 'turn-a' },
          // The record message was written without a sender.
          sender: null,
        },
      },
    ]);
    // Said in the history the console shows, and on the phone the chat was born on.
    const lines = await assistantLines('conv-tg');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ metadata: { category: CHAT_TURN_NOTICE_CATEGORY } });
    expect(telegramSent.map(s => s.id)).toEqual(['42:1']);
  });

  test('queued messages are drained behind whatever ran before the restart', async () => {
    await addMessage('conv-web', 'user', 'B', store.queuedDeliveryMetadata());
    await recoverChatTurnsAtStart({ dispatch, getTelegramAdapter: () => telegram });
    expect(dispatched).toEqual([
      {
        conversationId: 'web-1',
        actor: { kind: 'unidentified' },
        queue: { conversationDbId: 'conv-web', behind: true, sender: null },
      },
    ]);
    expect(telegramSent).toEqual([]);
  });

  test('ChessWin #47: a turn the restart cut off for good tells the parent chat, once', async () => {
    const a = await addMessage('conv-tg', 'user', 'task A', {
      delivery: { state: 'delivered', turnId: 'turn-a' },
    });
    // Last alive a day ago: too old to continue, marked interrupted.
    await store.startTurnRecord(a.id, 'turn-a', Date.now() - 24 * 60 * 60_000, 'boot-before');
    const told: unknown[] = [];
    await recoverChatTurnsAtStart({
      dispatch,
      getTelegramAdapter: () => null,
      interrupted: async end => {
        told.push(end);
      },
    });
    expect(told).toEqual([
      {
        conversationId: '42:1',
        turnId: 'turn-a',
        outcome: 'interrupted',
        actor: { kind: 'user', userId: 'user-7' },
      },
    ]);
  });

  test('each sender with messages waiting gets a drain of their own, in their name', async () => {
    await db.query(`INSERT INTO remote_agent_users (id, display_name) VALUES ('user-8', 'Bo')`, []);
    await addMessage('conv-tg', 'user', 'from-op', store.queuedDeliveryMetadata(), 'user-7');
    await addMessage('conv-tg', 'user', 'from-bo', store.queuedDeliveryMetadata(), 'user-8');
    await recoverChatTurnsAtStart({ dispatch, getTelegramAdapter: () => telegram });
    expect(
      dispatched.map(d => ({ actor: d.actor, sender: (d.queue as { sender: unknown }).sender }))
    ).toEqual(
      expect.arrayContaining([
        { actor: { kind: 'user', userId: 'user-7' }, sender: 'user-7' },
        { actor: { kind: 'user', userId: 'user-8' }, sender: 'user-8' },
      ])
    );
    expect(dispatched).toHaveLength(2);
  });

  test('never throws: a failing dispatch is logged and the server starts', async () => {
    await addMessage('conv-web', 'user', 'B', store.queuedDeliveryMetadata());
    await recoverChatTurnsAtStart({
      dispatch: async () => {
        throw new Error('lock refused');
      },
      getTelegramAdapter: () => null,
    });
  });
});
