// @archon-test-isolated
/**
 * A server restart loses neither the queue nor the turn it cut off (chesswin-factory#46):
 * recovery against the rows a previous process left in a real in-memory SQLite, with the
 * turns themselves run by `runContinuedTurn` / `runQueuedTurn` as the server runs them.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';
import type { TurnRecord } from '../utils/conversation-queue-store';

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
const { runQueuedTurn } = await import('./queued-turn');
const { TURN_CONTINUE_NOTE } = await import('./turn-input');
const {
  continueMaxAgeMs,
  recoverChatTurns,
  runContinuedTurn,
  TURN_CONTINUED_NOTICE,
  TURN_INTERRUPTED_NOTICE,
} = await import('./turn-continuation');

const HOUR = 3_600_000;
const NOW = 100 * HOUR;

interface Ran {
  message: string;
  turnId: string;
}

/** One server start: what it continued, drained and said, with the turns run to the end. */
async function restart(options: { crashDuringContinuation?: boolean } = {}): Promise<{
  order: string[];
  notices: string[];
  runs: Ran[];
}> {
  const order: string[] = [];
  const notices: string[] = [];
  const runs: Ran[] = [];
  const turns: (() => Promise<unknown>)[] = [];
  await recoverChatTurns({
    now: () => NOW,
    maxAgeMs: 6 * HOUR,
    pushChatBranch: async turn => {
      order.push(`push:${turn.conversationDbId}`);
    },
    notice: async (_conversation, text) => {
      notices.push(text);
    },
    continueTurn: async turn => {
      order.push(`continue:${turn.record.id}`);
      // The process dying inside the continuation: it started, and nothing after ran.
      if (options.crashDuringContinuation === true) {
        turns.push(() => store.resumeTurnRecord(turn.messageId, turn.record.id, NOW));
        return;
      }
      turns.push(() =>
        runContinuedTurn({
          conversationDbId: turn.conversationDbId,
          turnId: turn.record.id,
          recordMessageId: turn.messageId,
          signal: new AbortController().signal,
          now: () => NOW,
          run: async (message, extra) => {
            runs.push({ message, turnId: extra.chatTurn.turnId });
          },
        })
      );
    },
    drain: async conversation => {
      order.push(`drain:${conversation.conversationDbId}`);
      turns.push(() =>
        runQueuedTurn({
          conversationDbId: conversation.conversationDbId,
          turnId: 'turn-drain',
          signal: new AbortController().signal,
          behind: true,
          now: () => NOW,
          run: async (message, extra) => {
            runs.push({ message, turnId: extra.chatTurn.turnId });
          },
        })
      );
    },
  });
  // The lock runs them in the order they were put in.
  for (const turn of turns) await turn();
  return { order, notices, runs };
}

async function recordOf(id: string): Promise<TurnRecord | undefined> {
  const result = await db.query<{ metadata: string }>(
    'SELECT metadata FROM remote_agent_messages WHERE id = $1',
    [id]
  );
  return store.readTurn(result.rows[0]?.metadata);
}

/** A turn the previous process was running when it stopped, last alive `ago` before NOW. */
async function cutTurn(ago: number): Promise<string> {
  const row = await addMessage('conv-1', 'user', 'task A', {
    delivery: { state: 'delivered', turnId: 'turn-a' },
  });
  await store.startTurnRecord(row.id, 'turn-a', NOW - ago);
  return row.id;
}

async function queued(content: string): Promise<string> {
  return (await addMessage('conv-1', 'user', content, store.queuedDeliveryMetadata())).id;
}

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conv-1', 'web', 'web-1')`,
    []
  );
});

describe('Продолжение после перезапуска', () => {
  test('the cut-off turn is continued once, in its own name, and the chat says so', async () => {
    const a = await cutTurn(HOUR);
    const { order, notices, runs } = await restart();
    expect(order).toEqual(['push:conv-1', 'continue:turn-a']);
    expect(notices).toEqual([TURN_CONTINUED_NOTICE]);
    expect(runs).toEqual([{ message: TURN_CONTINUE_NOTE, turnId: 'turn-a' }]);
    expect(await recordOf(a)).toMatchObject({ state: 'answered', continued: true });
  });

  test('a second start does not continue it again', async () => {
    await cutTurn(HOUR);
    await restart();
    const again = await restart();
    expect(again.runs).toEqual([]);
    expect(again.notices).toEqual([]);
  });
});

describe('Второе прерывание', () => {
  test('a continued turn cut off again is marked interrupted, not continued', async () => {
    const a = await cutTurn(HOUR);
    await restart({ crashDuringContinuation: true });
    expect(await recordOf(a)).toMatchObject({ state: 'running', continued: true });
    const second = await restart();
    expect(second.runs).toEqual([]);
    expect(second.notices).toEqual([TURN_INTERRUPTED_NOTICE]);
    expect((await recordOf(a))?.state).toBe('interrupted');
  });

  test('a restart between marking and starting the continuation does not lose the turn', async () => {
    const a = await cutTurn(HOUR);
    // The first start marked the turn continued and died before the continuation ran.
    expect(await store.markTurnContinued(a, 'turn-a', NOW)).toBe(true);
    const next = await restart();
    expect(next.runs).toEqual([]);
    expect(next.notices).toEqual([TURN_INTERRUPTED_NOTICE]);
    expect((await recordOf(a))?.state).toBe('interrupted');
  });
});

describe('Давнее прерывание', () => {
  test('a turn last alive 7 hours ago is interrupted; the queue still gets its turn', async () => {
    const a = await cutTurn(7 * HOUR);
    await queued('message-B');
    const { order, notices, runs } = await restart();
    expect(order).toEqual(['push:conv-1', 'drain:conv-1']);
    expect(notices).toEqual([TURN_INTERRUPTED_NOTICE]);
    expect((await recordOf(a))?.state).toBe('interrupted');
    expect(runs.map(r => r.message)).toEqual(['message-B']);
  });
});

describe('Перезапуск с очередью', () => {
  test('two queued messages and no turn: one turn answers both, in order', async () => {
    const b = await queued('message-B');
    const c = await queued('message-C');
    const { order, runs } = await restart();
    expect(order).toEqual(['drain:conv-1']);
    expect(runs).toHaveLength(1);
    const input = runs[0]?.message ?? '';
    expect(input.indexOf('message-B')).toBeLessThan(input.indexOf('message-C'));
    for (const id of [b, c]) {
      const result = await db.query<{ metadata: string }>(
        'SELECT metadata FROM remote_agent_messages WHERE id = $1',
        [id]
      );
      expect(store.readDelivery(result.rows[0]?.metadata)).toEqual({
        state: 'merged',
        turnId: 'turn-drain',
      });
    }
  });

  test('queued messages wait behind the continuation, which goes first', async () => {
    await cutTurn(HOUR);
    await queued('message-B');
    const { order, runs } = await restart();
    expect(order).toEqual(['push:conv-1', 'continue:turn-a', 'drain:conv-1']);
    expect(runs.map(r => r.message)).toEqual([TURN_CONTINUE_NOTE, 'message-B']);
  });
});

describe('the age limit', () => {
  test('defaults to 6 hours and can be set from the environment', () => {
    expect(continueMaxAgeMs({})).toBe(6 * HOUR);
    expect(continueMaxAgeMs({ CHAT_TURN_CONTINUE_MAX_AGE_HOURS: '12' })).toBe(12 * HOUR);
    expect(continueMaxAgeMs({ CHAT_TURN_CONTINUE_MAX_AGE_HOURS: 'soon' })).toBe(6 * HOUR);
  });
});
