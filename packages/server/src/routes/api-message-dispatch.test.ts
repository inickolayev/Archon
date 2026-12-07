// @archon-test-isolated
/**
 * The drain a queued message is dispatched as (chesswin-factory#46): drains of one sender
 * waiting behind a running turn become one turn; another sender's drain is a turn of its
 * own, run in that sender's name. Every caller's cleanup runs, joined or not. The lock is
 * real; the queued turn is recorded, not run.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLogLevel } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';

setLogLevel('silent');

interface Drained {
  turnId: string;
  sender: string | null;
}
const drained: Drained[] = [];

const realChatTurns = { ...(await import('@archon/core/utils/chat-turns')) };
mock.module('@archon/core/utils/chat-turns', () => ({
  ...realChatTurns,
  notifyQueued: () => undefined,
  runQueuedTurn: async (input: { turnId: string; sender: string | null }) => {
    drained.push({ turnId: input.turnId, sender: input.sender });
    return 'ran';
  },
}));

const { ConversationLockManager } = await import('@archon/core/utils/conversation-lock');
const { createOrchestratorDispatch } = await import('./api-message-dispatch');

const webAdapter = {
  emitLockEvent: async () => undefined,
  emitSSE: async () => undefined,
} as unknown as Parameters<typeof createOrchestratorDispatch>[0];

const dir = await mkdtemp(join(tmpdir(), 'message-dispatch-'));
afterAll(async () => {
  await removeTempTree(dir);
});

beforeEach(() => {
  drained.length = 0;
});

const user = (userId: string) => ({ actor: { kind: 'user' as const, userId } });

/** A lock with a turn running in `web-1` until `release` is called. */
function busyLock(): {
  lock: InstanceType<typeof ConversationLockManager>;
  release: () => void;
  done: Promise<void>;
} {
  const lock = new ConversationLockManager();
  const running = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  void lock.acquireLock('web-1', async () => {
    await running.promise;
    done.resolve();
  });
  return { lock, release: () => running.resolve(), done: done.promise };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 1));
}

describe('dispatchToOrchestrator — drains by sender', () => {
  test("one sender's drains join; another sender gets a turn of their own after", async () => {
    const { lock, release, done } = busyLock();
    const dispatch = createOrchestratorDispatch(webAdapter, lock);
    const queue = (sender: string) => ({ conversationDbId: 'conv-1', sender });
    const ada1 = await dispatch('web-1', '', user('ada'), undefined, queue('ada'));
    const bob = await dispatch('web-1', '', user('bob'), undefined, queue('bob'));
    const ada2 = await dispatch('web-1', '', user('ada'), undefined, queue('ada'));
    expect(ada2.turnId).toBe(ada1.turnId);
    expect(bob.turnId).not.toBe(ada1.turnId);
    release();
    await done;
    await settle();
    expect(drained).toEqual([
      { turnId: ada1.turnId, sender: 'ada' },
      { turnId: bob.turnId, sender: 'bob' },
    ]);
  });

  test('a dispatch that joins a waiting drain still has its files removed after that turn', async () => {
    const { lock, release, done } = busyLock();
    const dispatch = createOrchestratorDispatch(webAdapter, lock);
    const first = join(dir, 'first.txt');
    const joining = join(dir, 'joining.txt');
    await writeFile(first, 'x');
    await writeFile(joining, 'y');
    const files = (path: string) => [{ path, name: path, mimeType: 'text/plain', size: 1 }];
    const queue = { conversationDbId: 'conv-1', sender: 'ada' };
    await dispatch('web-1', '', user('ada'), files(first), queue);
    await dispatch('web-1', '', user('ada'), files(joining), queue);
    release();
    await done;
    await settle();
    expect(drained).toHaveLength(1);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(joining)).toBe(false);
  });
});
