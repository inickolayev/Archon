// @archon-test-isolated
/**
 * ChessWin (chesswin-factory#47): when a child chat's turn ends, its parent — and only its
 * parent — is told, and the notice wakes it the way a person's message does; machines cannot
 * keep two chats waking each other forever. A real in-memory SQLite stands behind core's store.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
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

const { setConversationParent } = await import('@archon/core/conversations/chat-parent');
const { addMessage, listMessages } = await import('@archon/core/db/messages');
const { readDelivery } = await import('@archon/core/utils/chat-turns');
const { listQueuedMessages, listConversationsWithQueued } = await import(
  '@archon/core/utils/conversation-queue-store'
);
const { releaseHeldMessages } = await import('@archon/core/conversations/chat-wakes');
const { notifyParentOfTurn } = await import('./notify-parent');

interface Woken {
  conversationId: string;
  message: string;
  actor: unknown;
  queue: { conversationDbId: string; sender: string | null };
}
const woken: Woken[] = [];
const dispatch = async (
  conversationId: string,
  message: string,
  extra: { actor: unknown },
  _files: undefined,
  queue: { conversationDbId: string; sender: string | null }
): Promise<void> => {
  woken.push({ conversationId, message, actor: extra.actor, queue });
};

const person = { kind: 'user' as const, userId: 'user-1' };

async function chat(id: string, title: string, parent?: string): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, title, user_id)
     VALUES ($1, 'web', $2, $3, 'user-1')`,
    [id, `web-${id}`, title]
  );
  if (parent !== undefined) await setConversationParent(id, parent);
}

function meta(raw: unknown): Record<string, unknown> {
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
}

async function userMessages(id: string) {
  return (await listMessages(id)).filter(m => m.role === 'user');
}

beforeEach(async () => {
  woken.length = 0;
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query('DELETE FROM remote_agent_users', []);
  await db.query(
    `INSERT INTO remote_agent_users (id, display_name, role) VALUES ('user-1', 'Igor', 'admin')`,
    []
  );
  await chat('coordinator', 'Координатор');
  await chat('developer', 'Разработчик', 'coordinator');
  await chat('helper', 'Помощник', 'developer');
});

afterEach(() => {
  delete process.env.CHAT_MAX_UNATTENDED_WAKES;
});

describe('Родитель свободен / Родитель отвечает', () => {
  test('the parent gets exactly one notice, through the queue a person’s message takes', async () => {
    await addMessage('developer', 'user', 'на какой ты ветке?', {
      delivery: { state: 'delivered', turnId: 't-1' },
    });
    await addMessage('developer', 'assistant', 'Я на ветке feat/x.');
    await addMessage('developer', 'assistant', 'Ветка «feat/x»: в origin abc1234.');

    const result = await notifyParentOfTurn(
      { conversationId: 'web-developer', turnId: 't-1', outcome: 'answered', actor: person },
      dispatch
    );

    expect(result).toBe('notified');
    const [notice, ...rest] = await userMessages('coordinator');
    expect(rest).toEqual([]);
    // In the name of the person both chats act for (#46: a turn answers one sender): a parent
    // answering that person takes it into the running turn, not into a turn of its own.
    expect(notice?.user_id).toBe('user-1');
    expect(meta(notice?.metadata)).toMatchObject({
      source: 'child-turn',
      childConversationId: 'web-developer',
      outcome: 'answered',
    });
    // Queued: a free parent starts a turn with it, a parent answering takes it at its next
    // step — the same road as a message a person sends while the chat answers (#46).
    expect(readDelivery(notice?.metadata)).toEqual({ state: 'queued' });
    // What the turn answering that person hands in at its next step (#46 `turn-inbox.ts`).
    expect((await listQueuedMessages('coordinator', 'user-1')).map(m => m.id)).toEqual([
      notice?.id,
    ]);
    expect(notice?.content).toContain('Я на ветке feat/x.');
    // The child's own branch line is not repeated: the engine reads the branch itself, and
    // this chat has no working branch.
    expect(notice?.content).not.toContain('abc1234');
    expect(woken).toEqual([
      {
        conversationId: 'web-coordinator',
        message: notice?.content ?? '',
        actor: person,
        queue: { conversationDbId: 'coordinator', sender: 'user-1' },
      },
    ]);
  });

  test('a stopped turn says so', async () => {
    await notifyParentOfTurn(
      { conversationId: 'web-developer', outcome: 'stopped', actor: person },
      dispatch
    );
    const [notice] = await userMessages('coordinator');
    expect(notice?.content).toContain('outcome="stopped"');
  });
});

describe('Только на уровень вверх', () => {
  test('the helper’s turn tells the developer only; the developer’s tells the coordinator', async () => {
    await notifyParentOfTurn(
      { conversationId: 'web-helper', outcome: 'answered', actor: person },
      dispatch
    );
    expect(woken.map(w => w.conversationId)).toEqual(['web-developer']);
    expect(await userMessages('coordinator')).toEqual([]);

    await notifyParentOfTurn(
      { conversationId: 'web-developer', outcome: 'answered', actor: person },
      dispatch
    );
    expect(woken.map(w => w.conversationId)).toEqual(['web-developer', 'web-coordinator']);
  });

  test('a chat nobody created tells nobody', async () => {
    expect(
      await notifyParentOfTurn(
        { conversationId: 'web-coordinator', outcome: 'answered', actor: person },
        dispatch
      )
    ).toBe('none');
    expect(woken).toEqual([]);
  });
});

describe('the parent acts only for its owner', () => {
  test('a child someone else drove does not wake the parent: the notice waits for the owner', async () => {
    await db.query(
      `INSERT INTO remote_agent_users (id, display_name, role) VALUES ('user-2', 'Other', 'admin')`,
      []
    );
    const other = { kind: 'user' as const, userId: 'user-2' };

    const result = await notifyParentOfTurn(
      { conversationId: 'web-developer', outcome: 'answered', actor: other },
      dispatch
    );

    // No turn of the coordinator runs with its owner's rights on another person's say-so.
    expect(result).toBe('held');
    expect(woken).toEqual([]);
    const [notice, ...rest] = await userMessages('coordinator');
    expect(rest).toEqual([]);
    // Saved for the owner, outside the queue: the owner's next message lets it in.
    expect(notice?.user_id).toBe('user-1');
    expect(meta(notice?.metadata)).toMatchObject({
      source: 'child-turn',
      delivery: { state: 'held' },
    });
    expect(await listQueuedMessages('coordinator')).toEqual([]);
  });
});

describe('no endless waking', () => {
  test('a coordinator and a developer answering each other stop at the limit', async () => {
    process.env.CHAT_MAX_UNATTENDED_WAKES = '3';
    await addMessage('coordinator', 'user', 'веди разработчика'); // the person, once
    // Ping-pong: every coordinator turn writes to the developer again, every developer turn
    // ends with a notice. Run it until nothing wakes anyone, or give up.
    let rounds = 0;
    for (; rounds < 50; rounds += 1) {
      const before = woken.length;
      await addMessage('developer', 'user', 'ещё шаг', { source: 'chat' });
      await addMessage('developer', 'assistant', `шаг ${rounds} сделан`);
      const result = await notifyParentOfTurn(
        { conversationId: 'web-developer', outcome: 'answered', actor: person },
        dispatch
      );
      if (result !== 'notified' || woken.length === before) break;
      await addMessage('coordinator', 'assistant', 'дальше');
    }
    expect(woken.length).toBe(3);
    expect(rounds).toBe(3);

    // Nothing is lost, and nothing wakes the chat behind the brake: the held notice waits
    // outside the queue — no drain takes it, not even the one after a restart.
    const notices = await userMessages('coordinator');
    const held = notices.at(-1);
    if (!held) throw new Error('no held notice');
    expect(meta(held.metadata)).toMatchObject({
      source: 'child-turn',
      delivery: { state: 'held' },
    });
    expect((await listQueuedMessages('coordinator')).map(m => m.id)).not.toContain(held.id);
    // The person's next message lets it in: queued again, for the turn that answers them.
    expect(await releaseHeldMessages('coordinator')).toBe(1);
    expect((await listQueuedMessages('coordinator', 'user-1')).map(m => m.id)).toContain(held.id);
    const said = (await listMessages('coordinator')).filter(
      m => m.role === 'assistant' && m.content.includes('без сообщения человека')
    );
    expect(said.length).toBe(1);
  });

  test('wake turns that each write many rows still hit the brake', async () => {
    process.env.CHAT_MAX_UNATTENDED_WAKES = '3';
    await addMessage('coordinator', 'user', 'веди разработчика'); // the person, once
    const end = { conversationId: 'web-developer', outcome: 'answered' as const, actor: person };
    const results: string[] = [];
    for (let round = 0; round < 5; round += 1) {
      results.push(await notifyParentOfTurn(end, dispatch));
      // The woken turn works: tool calls and thinking fill the history far past a page.
      for (let row = 0; row < 120; row += 1) {
        await addMessage('coordinator', 'assistant', `шаг ${round}.${row}`);
      }
    }
    expect(results).toEqual(['notified', 'notified', 'notified', 'held', 'held']);
  });

  test('a chat whose only notice is held is not drained after a restart', async () => {
    process.env.CHAT_MAX_UNATTENDED_WAKES = '1';
    await addMessage('developer', 'user', 'от координатора', { source: 'chat' });
    expect(
      await notifyParentOfTurn(
        { conversationId: 'web-helper', outcome: 'answered', actor: person },
        dispatch
      )
    ).toBe('held');
    expect(woken).toEqual([]);
    expect((await listConversationsWithQueued()).map(c => c.conversationDbId)).not.toContain(
      'developer'
    );
  });

  test('a word from the person lets the chat be woken again', async () => {
    process.env.CHAT_MAX_UNATTENDED_WAKES = '1';
    const end = { conversationId: 'web-developer', outcome: 'answered' as const, actor: person };
    expect(await notifyParentOfTurn(end, dispatch)).toBe('notified');
    expect(await notifyParentOfTurn(end, dispatch)).toBe('held');
    await addMessage('coordinator', 'user', 'продолжай');
    expect(await notifyParentOfTurn(end, dispatch)).toBe('notified');
  });
});

test('never throws: a failure to notify is logged, the child’s turn is already over', async () => {
  const failing = async (): Promise<void> => {
    throw new Error('lock manager gone');
  };
  expect(
    await notifyParentOfTurn(
      { conversationId: 'web-developer', outcome: 'answered', actor: person },
      failing
    )
  ).toBe('none');
});
