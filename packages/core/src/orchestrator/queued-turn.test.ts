// @archon-test-isolated
/**
 * A turn that starts from the queue takes every message waiting for the conversation, as
 * one input, in the order they were sent (chesswin-factory#46). A real in-memory SQLite
 * stands behind the queue store.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLogLevel } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';

setLogLevel('silent');

const { SqliteAdapter, sqliteDialect } = await import('../db/adapters/sqlite');
const db = new SqliteAdapter(':memory:');
const realConnection = { ...(await import('../db/connection')) };
mock.module('../db/connection', () => ({
  ...realConnection,
  pool: db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const { addMessage } = await import('../db/messages');
const store = await import('../utils/conversation-queue-store');
const { rememberAttachments } = await import('./turn-input');
const { runQueuedTurn } = await import('./queued-turn');

const dir = await mkdtemp(join(tmpdir(), 'queued-turn-'));
afterAll(async () => {
  db.close();
  await removeTempTree(dir);
});

async function queued(content: string): Promise<string> {
  return (await addMessage('conv-1', 'user', content, store.queuedDeliveryMetadata())).id;
}

async function metadataOf(id: string): Promise<string | undefined> {
  const result = await db.query<{ metadata: string }>(
    'SELECT metadata FROM remote_agent_messages WHERE id = $1',
    [id]
  );
  return result.rows[0]?.metadata;
}

interface Ran {
  message: string;
  files: string[];
  turnId: string;
}

function recorder(onRun?: () => Promise<void>): {
  runs: Ran[];
  run: Parameters<typeof runQueuedTurn>[0]['run'];
} {
  const runs: Ran[] = [];
  return {
    runs,
    run: async (message, extra) => {
      runs.push({
        message,
        files: (extra.attachedFiles ?? []).map(f => f.name),
        turnId: extra.chatTurn.turnId,
      });
      await onRun?.();
    },
  };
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

describe('runQueuedTurn — one sender per turn', () => {
  test("a drain takes only its sender's messages; another sender's wait for their own", async () => {
    await db.query(
      `INSERT OR IGNORE INTO remote_agent_users (id, display_name) VALUES ('ada', 'Ada'), ('bob', 'Bob')`,
      []
    );
    const ada = (
      await addMessage('conv-1', 'user', 'from-ada', store.queuedDeliveryMetadata(), 'ada')
    ).id;
    const bob = (
      await addMessage('conv-1', 'user', 'from-bob', store.queuedDeliveryMetadata(), 'bob')
    ).id;
    const { runs, run } = recorder();
    await runQueuedTurn({
      conversationDbId: 'conv-1',
      turnId: 'turn-ada',
      signal: new AbortController().signal,
      behind: false,
      sender: 'ada',
      run,
    });
    expect(runs.map(r => r.message)).toEqual(['from-ada']);
    expect(store.readDelivery(await metadataOf(ada))?.state).toBe('delivered');
    expect(store.readDelivery(await metadataOf(bob))).toEqual({ state: 'queued' });
  });
});

describe('runQueuedTurn', () => {
  test('Ход закончился раньше: B and C are one next turn, B then C, both merged', async () => {
    const b = await queued('message-B');
    const c = await queued('message-C');
    const { runs, run } = recorder();
    const outcome = await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-next',
      signal: new AbortController().signal,
      behind: true,
      run,
    });
    expect(outcome).toBe('ran');
    expect(runs).toHaveLength(1);
    const input = runs[0]?.message ?? '';
    expect(input.indexOf('message-B')).toBeGreaterThan(-1);
    expect(input.indexOf('message-B')).toBeLessThan(input.indexOf('message-C'));
    expect(runs[0]?.turnId).toBe('turn-next');
    expect(store.readDelivery(await metadataOf(b))).toEqual({
      state: 'merged',
      turnId: 'turn-next',
    });
    expect(store.readDelivery(await metadataOf(c))).toEqual({
      state: 'merged',
      turnId: 'turn-next',
    });
    expect(store.readTurn(await metadataOf(b))).toMatchObject({
      id: 'turn-next',
      state: 'answered',
    });
  });

  test('a message to a free chat starts its own turn, as written, and is delivered', async () => {
    const a = await queued('just this');
    const { runs, run } = recorder();
    await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-a',
      signal: new AbortController().signal,
      behind: false,
      run,
    });
    expect(runs.map(r => r.message)).toEqual(['just this']);
    expect(store.readDelivery(await metadataOf(a))).toEqual({
      state: 'delivered',
      turnId: 'turn-a',
    });
  });

  test('a single message left behind a turn is merged into the next one', async () => {
    const b = await queued('late');
    const { run } = recorder();
    await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-next',
      signal: new AbortController().signal,
      behind: true,
      run,
    });
    expect(store.readDelivery(await metadataOf(b))).toEqual({
      state: 'merged',
      turnId: 'turn-next',
    });
  });

  test('nothing waiting — every message went into the running turn or was taken back', async () => {
    const b = await queued('B');
    await store.unqueueMessage('conv-1', b);
    const { runs, run } = recorder();
    const outcome = await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-next',
      signal: new AbortController().signal,
      behind: true,
      run,
    });
    expect(outcome).toBe('nothing');
    expect(runs).toEqual([]);
  });

  test('a stopped turn is recorded as stopped', async () => {
    const a = await queued('A');
    const stop = new AbortController();
    const { run } = recorder(async () => {
      stop.abort();
    });
    await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-a',
      signal: stop.signal,
      behind: false,
      run,
    });
    expect(store.readTurn(await metadataOf(a))?.state).toBe('stopped');
  });

  test('the files of every taken message ride the turn and are removed after it', async () => {
    const b = await queued('B');
    const c = await queued('C');
    const fileB = join(dir, 'b.txt');
    const fileC = join(dir, 'c.png');
    await writeFile(fileB, 'b');
    await writeFile(fileC, 'c');
    rememberAttachments(b, [{ path: fileB, name: 'b.txt', mimeType: 'text/plain', size: 1 }]);
    rememberAttachments(c, [{ path: fileC, name: 'c.png', mimeType: 'image/png', size: 1 }]);
    const { runs, run } = recorder();
    await runQueuedTurn({
      conversationDbId: 'conv-1',
      sender: null,
      turnId: 'turn-next',
      signal: new AbortController().signal,
      behind: true,
      run,
    });
    expect(runs[0]?.files).toEqual(['b.txt', 'c.png']);
    expect(existsSync(fileB)).toBe(false);
    expect(existsSync(fileC)).toBe(false);
  });
});
