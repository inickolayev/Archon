// @archon-test-isolated
/**
 * A message sent while a chat turn runs reaches the agent at its next step, in the same
 * turn (chesswin-factory#46). A real in-memory SQLite stands behind the queue store; the
 * provider is the channel the inbox hands out, read here as the SDK would read it.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';
import { TURN_MESSAGE_REFUSED_WARNING_CODE, type MessageChunk } from '@archon/provider-contract';
import type { MessageDelivery } from '../utils/conversation-queue-store';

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

const { addMessage } = await import('../db/messages');
const store = await import('../utils/conversation-queue-store');
const { notifyQueued, openTurnInbox } = await import('./turn-inbox');

const toolDone: MessageChunk = { type: 'tool_call_update', toolCallId: 't1', status: 'completed' };
const text: MessageChunk = { type: 'agent_message_chunk', text: 'working…' };
const refused: MessageChunk = {
  type: 'warning',
  code: TURN_MESSAGE_REFUSED_WARNING_CODE,
  message: 'runtime refused',
};

async function queued(content: string): Promise<string> {
  const row = await addMessage('conv-1', 'user', content, store.queuedDeliveryMetadata());
  notifyQueued('conv-1');
  return row.id;
}

async function delivery(id: string): Promise<MessageDelivery | undefined> {
  const result = await db.query<{ metadata: string }>(
    'SELECT metadata FROM remote_agent_messages WHERE id = $1',
    [id]
  );
  return store.readDelivery(result.rows[0]?.metadata);
}

/** What the provider has been handed so far, without waiting for more. */
function received(channel: AsyncIterable<string>): () => Promise<string[]> {
  const iterator = channel[Symbol.asyncIterator]();
  // A read left waiting when the check gives up is the one the next value arrives on.
  let pending: Promise<IteratorResult<string>> | undefined;
  return async () => {
    const seen: string[] = [];
    for (;;) {
      pending ??= iterator.next();
      const next = await Promise.race([
        pending,
        new Promise<'idle'>(resolve => setTimeout(() => resolve('idle'), 5)),
      ]);
      if (next === 'idle') return seen;
      pending = undefined;
      if (next.done === true) return seen;
      seen.push(next.value);
    }
  };
}

let first: string;

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conv-1', 'web', 'web-1')`,
    []
  );
  first = (await addMessage('conv-1', 'user', 'A', { delivery: { state: 'delivered' } })).id;
  await store.startTurnRecord(first, 'turn-a', 0);
});

function open(now: () => number = () => 0): ReturnType<typeof openTurnInbox> {
  return openTurnInbox({
    conversationDbId: 'conv-1',
    turnId: 'turn-a',
    recordMessageId: first,
    now,
  });
}

describe('Реплика по ходу работы', () => {
  test('B is handed over at the next step and delivered into the same turn', async () => {
    const inbox = open();
    const provider = received(inbox.attach());
    const b = await queued('B');
    // Nothing is handed over between steps: until then B can still be taken back.
    expect(await provider()).toEqual([]);
    expect(await delivery(b)).toEqual({ state: 'queued' });

    await inbox.observe(toolDone);
    const handed = await provider();
    expect(handed).toHaveLength(1);
    expect(handed[0]).toContain('B');
    expect(await delivery(b)).toEqual({ state: 'delivered', turnId: 'turn-a' });

    await inbox.observe(text);
    await inbox.close();
    expect(await delivery(b)).toEqual({ state: 'delivered', turnId: 'turn-a' });
  });

  test('two messages between steps are handed over together, in order', async () => {
    const inbox = open();
    const provider = received(inbox.attach());
    await queued('first-line');
    await queued('second-line');
    await inbox.observe(text);
    const [handed] = await provider();
    expect(handed?.indexOf('first-line')).toBeLessThan(handed?.indexOf('second-line') ?? -1);
    await inbox.close();
  });

  test('a taken-back message is not handed over', async () => {
    const inbox = open();
    const provider = received(inbox.attach());
    const b = await queued('B');
    expect(await store.unqueueMessage('conv-1', b)).toBe('unqueued');
    await inbox.observe(toolDone);
    expect(await provider()).toEqual([]);
    await inbox.close();
  });
});

describe('what the turn did not take goes back to the queue', () => {
  test('the turn ends (or is stopped) before the agent makes a step after the hand-over', async () => {
    const inbox = open();
    received(inbox.attach());
    const b = await queued('B');
    await inbox.observe(toolDone);
    expect(await delivery(b)).toEqual({ state: 'delivered', turnId: 'turn-a' });
    await inbox.close();
    expect(await delivery(b)).toEqual({ state: 'queued' });
  });

  test('Отказ провайдера: a refused message is not delivered', async () => {
    const inbox = open();
    received(inbox.attach());
    const b = await queued('B');
    await inbox.observe(toolDone);
    await inbox.observe(refused);
    expect(await delivery(b)).toEqual({ state: 'queued' });
    // Activity after the refusal does not deliver it again.
    await inbox.observe(text);
    await inbox.close();
    expect(await delivery(b)).toEqual({ state: 'queued' });
  });

  test('Провайдер без реплик в ход: nothing is handed over when the channel was not taken', async () => {
    const inbox = open();
    const b = await queued('B');
    await inbox.observe(toolDone);
    await inbox.observe(text);
    await inbox.close();
    expect(await delivery(b)).toEqual({ state: 'queued' });
  });
});

describe('the turn record', () => {
  test('lastActivityAt moves with the stream, at most every 30 s', async () => {
    let now = 0;
    const inbox = open(() => now);
    now = 10_000;
    await inbox.observe(text);
    let record = store.readTurn(
      (
        await db.query<{ metadata: string }>(
          'SELECT metadata FROM remote_agent_messages WHERE id = $1',
          [first]
        )
      ).rows[0]?.metadata
    );
    expect(record?.lastActivityAt).toBe(new Date(0).toISOString());
    now = 31_000;
    await inbox.observe(text);
    record = store.readTurn(
      (
        await db.query<{ metadata: string }>(
          'SELECT metadata FROM remote_agent_messages WHERE id = $1',
          [first]
        )
      ).rows[0]?.metadata
    );
    expect(record?.lastActivityAt).toBe(new Date(31_000).toISOString());
    await inbox.close();
  });
});
