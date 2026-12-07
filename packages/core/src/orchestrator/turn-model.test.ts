// @archon-test-isolated
/**
 * A chat's model tier and effort (chesswin-factory#46): what the chat remembers, how `/model`
 * reads, and which choice a turn runs with. A real in-memory SQLite stands behind the store.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { SendQueryOptions } from '@archon/providers/types';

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
const turnModel = await import('./turn-model');

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conv-1', 'web', 'web-1')`,
    []
  );
});

async function queued(content: string): Promise<string> {
  return (await addMessage('conv-1', 'user', content, store.queuedDeliveryMetadata())).id;
}

async function turnRanWith(turnId: string): Promise<unknown> {
  let seen: unknown = 'not run';
  await runQueuedTurn({
    conversationDbId: 'conv-1',
    sender: null,
    turnId,
    signal: new AbortController().signal,
    behind: false,
    run: async (_message, extra) => {
      seen = extra.chatTurn.turnModel;
    },
  });
  return seen;
}

describe('the chat remembers its choice', () => {
  test('Новый чат: nothing chosen, the personal default applies', async () => {
    expect(await turnModel.readTurnModel('conv-1')).toBeUndefined();
  });

  test('Выбор действует до смены: a field not given keeps its value', async () => {
    await turnModel.rememberTurnModel('conv-1', { tier: 'medium', effort: 'high' });
    await turnModel.rememberTurnModel('conv-1', {});
    expect(await turnModel.readTurnModel('conv-1')).toEqual({ tier: 'medium', effort: 'high' });
    await turnModel.rememberTurnModel('conv-1', { tier: 'small' });
    expect(await turnModel.readTurnModel('conv-1')).toEqual({ tier: 'small', effort: 'high' });
  });

  test('two changes at once both stay: the merge is one write, not read-then-write', async () => {
    await Promise.all([
      turnModel.rememberTurnModel('conv-1', { tier: 'large' }),
      turnModel.rememberTurnModel('conv-1', { effort: 'max' }),
    ]);
    expect(await turnModel.readTurnModel('conv-1')).toEqual({ tier: 'large', effort: 'max' });
  });

  test('/model default forgets the choice', async () => {
    await turnModel.rememberTurnModel('conv-1', { tier: 'large' });
    await turnModel.clearTurnModel('conv-1');
    expect(await turnModel.readTurnModel('conv-1')).toBeUndefined();
  });
});

describe('a turn runs with the choice the chat had when it started', () => {
  test('the turn from the queue carries the chat choice', async () => {
    await turnModel.rememberTurnModel('conv-1', { tier: 'small', effort: 'low' });
    await queued('A');
    expect(await turnRanWith('turn-a')).toEqual({ tier: 'small', effort: 'low' });
  });

  test('Смена модели по ходу: a choice made during turn A applies from the next turn', async () => {
    await turnModel.rememberTurnModel('conv-1', { tier: 'large' });
    await queued('A');
    let duringA: unknown;
    await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-a',
      signal: new AbortController().signal,
      behind: false,
      run: async (_message, extra) => {
        // The message delivered into A brought tier small: the chat's choice changes now…
        await turnModel.rememberTurnModel('conv-1', { tier: 'small' });
        duringA = extra.chatTurn.turnModel;
      },
    });
    expect(duringA).toEqual({ tier: 'large' });
    // …and the next turn runs with it.
    await queued('B');
    expect(await turnRanWith('turn-b')).toEqual({ tier: 'small' });
  });

  test('no choice: the turn carries none, and the request path is the old one', async () => {
    await queued('A');
    expect(await turnRanWith('turn-a')).toBeUndefined();
  });
});

describe('/model', () => {
  test('reads a tier, an effort, both, or default', () => {
    expect(turnModel.parseModelCommand(['small', 'low'])).toEqual({
      kind: 'set',
      choice: { tier: 'small', effort: 'low' },
    });
    expect(turnModel.parseModelCommand(['xhigh'])).toEqual({
      kind: 'set',
      choice: { effort: 'xhigh' },
    });
    expect(turnModel.parseModelCommand(['default'])).toEqual({ kind: 'default' });
    expect(turnModel.parseModelCommand([])).toEqual({ kind: 'show' });
  });

  test('medium is a tier first, an effort second', () => {
    expect(turnModel.parseModelCommand(['medium'])).toEqual({
      kind: 'set',
      choice: { tier: 'medium' },
    });
    expect(turnModel.parseModelCommand(['large', 'medium'])).toEqual({
      kind: 'set',
      choice: { tier: 'large', effort: 'medium' },
    });
  });

  test('an unknown word is refused with the allowed values', () => {
    const parsed = turnModel.parseModelCommand(['huge']);
    expect(parsed.kind).toBe('invalid');
    if (parsed.kind === 'invalid') {
      expect(parsed.message).toContain('small, medium, large');
      expect(parsed.message).toContain('low, medium, high, xhigh, max');
    }
  });

  test('the command sets, shows and resets the chat choice', async () => {
    expect(await turnModel.handleModelCommand('conv-1', ['small', 'low'])).toContain('small');
    expect(await turnModel.readTurnModel('conv-1')).toEqual({ tier: 'small', effort: 'low' });
    expect(await turnModel.handleModelCommand('conv-1', [])).toContain('low');
    await turnModel.handleModelCommand('conv-1', ['default']);
    expect(await turnModel.readTurnModel('conv-1')).toBeUndefined();
  });
});

describe('the effort on the request', () => {
  beforeAll(() => {
    registerBuiltinProviders();
  });

  test('a provider with reasoning control gets the chosen effort over the preset', async () => {
    const options: SendQueryOptions = { nodeConfig: { effort: 'low' } };
    turnModel.applyTurnEffort('claude', 'high', options);
    expect(options.nodeConfig).toEqual({ effort: 'high' });
  });

  test('a rung the provider does not take leaves the request on its default', async () => {
    const options: SendQueryOptions = {};
    turnModel.applyTurnEffort('no-such-provider', 'max', options);
    expect(options).toEqual({});
  });
});
