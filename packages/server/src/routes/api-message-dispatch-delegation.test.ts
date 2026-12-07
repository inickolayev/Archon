// @archon-test-isolated
/**
 * The dispatch and chats that drive chats (chesswin-factory#47): a turn gets the server's chat
 * operations in its context, and when a turn of a chat is over — answered, stopped or failed —
 * its parent is told, once. A drain that found nothing to answer was no turn and tells nobody.
 * What the parent is told is `chat-delegation/notify-parent.test.ts`.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';
import type { HandleMessageContext } from '@archon/core';
import type { ChatOperations } from '@archon/core/conversations/chat-delegation';
import type { WebAdapter } from '../adapters/web';
import type { ChildTurnEnd } from '../chat-delegation/notify-parent';

setLogLevel('silent');

let turnBehaviour: (context: HandleMessageContext) => Promise<void> = async () => undefined;
const contexts: HandleMessageContext[] = [];
const realCore = { ...(await import('@archon/core')) };
mock.module('@archon/core', () => ({
  ...realCore,
  handleMessage: async (
    _platform: unknown,
    _conversationId: string,
    _message: string,
    context: HandleMessageContext
  ) => {
    contexts.push(context);
    await turnBehaviour(context);
  },
}));

let queueAnswer: 'ran' | 'nothing' = 'ran';
const realChatTurns = { ...(await import('@archon/core/utils/chat-turns')) };
mock.module('@archon/core/utils/chat-turns', () => ({
  ...realChatTurns,
  notifyQueued: () => undefined,
  runQueuedTurn: async (input: {
    turnId: string;
    run: (message: string, extra: object) => Promise<void>;
  }) => {
    if (queueAnswer === 'nothing') return 'nothing';
    await input.run('из очереди', {});
    return 'ran';
  },
}));

const { ConversationLockManager } = await import('@archon/core');
const { createOrchestratorDispatch } = await import('./api-message-dispatch');

const webAdapter = {
  emitLockEvent: async () => undefined,
  emitSSE: async () => undefined,
} as unknown as WebAdapter;
const operations = { send: async () => ({}) } as unknown as ChatOperations;
const ended: ChildTurnEnd[] = [];
const notify = mock(async (end: ChildTurnEnd) => {
  ended.push(end);
  return 'notified' as const;
});
const person = { kind: 'user' as const, userId: 'user-1' };

let lockManager: InstanceType<typeof ConversationLockManager>;

async function settled(): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (lockManager.getStats().active === 0) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('the turn did not end');
}

beforeEach(() => {
  contexts.length = 0;
  ended.length = 0;
  notify.mockClear();
  queueAnswer = 'ran';
  turnBehaviour = async () => undefined;
  lockManager = new ConversationLockManager(4);
});

describe('with chat delegation', () => {
  const dispatcher = () =>
    createOrchestratorDispatch(webAdapter, lockManager, undefined, { operations, notify });

  test('the turn gets the operations, and its end is told once', async () => {
    const { turnId } = await dispatcher()('web-dev', 'привет', { actor: person });
    await settled();
    expect(contexts[0]?.chatOperations).toBe(operations);
    expect(ended).toEqual([
      { conversationId: 'web-dev', turnId, outcome: 'answered', actor: person },
    ]);
  });

  test('a queued turn is told too', async () => {
    await dispatcher()('web-dev', '', { actor: person }, undefined, {
      conversationDbId: 'c-1',
      sender: 'user-1',
    });
    await settled();
    expect(ended.map(e => e.outcome)).toEqual(['answered']);
  });

  test('a drain that found nothing was no turn: nobody is told', async () => {
    queueAnswer = 'nothing';
    await dispatcher()('web-dev', '', { actor: person }, undefined, {
      conversationDbId: 'c-1',
      sender: 'user-1',
    });
    await settled();
    expect(ended).toEqual([]);
  });

  test('a stopped turn is told as stopped', async () => {
    turnBehaviour = async () => {
      // The lock registers the turn once its handler first yields: a Stop comes after that.
      await Promise.resolve();
      lockManager.cancel('web-dev', lockManager.activeTurn('web-dev')?.turnId ?? '');
    };
    await dispatcher()('web-dev', 'долго', { actor: person });
    await settled();
    expect(ended.map(e => e.outcome)).toEqual(['stopped']);
  });

  test('a failed turn is told as failed', async () => {
    turnBehaviour = async () => {
      throw new Error('provider down');
    };
    await dispatcher()('web-dev', 'x', { actor: person });
    await settled();
    expect(ended.map(e => e.outcome)).toEqual(['failed']);
  });
});

test('a failure to tell the parent never fails the child’s turn', async () => {
  const failing = mock(async () => {
    throw new Error('parent gone');
  });
  // A lock that runs the handler without a signal, as test doubles of the lock do.
  const bareLock = {
    acquireLock: async (_id: string, fn: (signal: unknown, turnId: string) => Promise<void>) => {
      await fn(undefined, 'turn-bare');
      return { status: 'started', turnId: 'turn-bare' };
    },
  } as unknown as InstanceType<typeof ConversationLockManager>;
  const dispatch = createOrchestratorDispatch(webAdapter, bareLock, undefined, {
    operations,
    notify: failing,
  });
  await expect(dispatch('web-dev', 'x', { actor: person })).resolves.toMatchObject({
    accepted: true,
  });
  expect(contexts).toHaveLength(1);
});

test('without chat delegation the turn is as before: no operations, nobody told', async () => {
  await createOrchestratorDispatch(webAdapter, lockManager)('web-dev', 'x', { actor: person });
  await settled();
  expect(contexts[0]?.chatOperations).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
});
