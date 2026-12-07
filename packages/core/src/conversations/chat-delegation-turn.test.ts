// @archon-test-isolated
/**
 * ChessWin (chesswin-factory#47): which turns get the tools that drive other chats — a turn
 * a person started, in a chat of depth 0 or 1, when the server offers the operations.
 * Isolated because the connection mock uses a real in-memory SQLite adapter.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setLogLevel } from '@archon/paths';
import type { Conversation } from '../types';
import type { ChatOperations } from './chat-delegation';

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

const { setConversationParent } = await import('./chat-parent');
const { chatDelegationTools } = await import('./chat-delegation-turn');

const unused = async (): Promise<unknown> => {
  throw new Error('not called here');
};
const operations: ChatOperations = {
  listProjects: unused,
  list: unused,
  create: unused,
  send: unused,
  read: unused,
  state: unused,
  stop: unused,
  unqueue: unused,
};

function conversation(id: string): Conversation {
  return { id, platform_conversation_id: `web-${id}` } as Conversation;
}

const person = { kind: 'user' as const, userId: 'user-1' };

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_conversations', []);
  for (const id of ['coordinator', 'developer', 'helper']) {
    await db.query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
       VALUES ($1, 'web', $2)`,
      [id, `web-${id}`]
    );
  }
  await setConversationParent('developer', 'coordinator');
  await setConversationParent('helper', 'developer');
});

async function toolNames(id: string, actor: Parameters<typeof chatDelegationTools>[0]['actor']) {
  const tools = await chatDelegationTools({ conversation: conversation(id), actor, operations });
  return tools.map(t => t.name);
}

describe('Координатор, разработчик, помощник', () => {
  test('the top chat and its child get the tools', async () => {
    expect(await toolNames('coordinator', person)).toContain('create_conversation');
    expect(await toolNames('developer', person)).toContain('send_message');
  });

  test('the chat of depth 2 does not', async () => {
    expect(await toolNames('helper', person)).toEqual([]);
  });
});

describe('Ход без человека', () => {
  test('a turn nobody started gets no chat tools', async () => {
    expect(await toolNames('coordinator', { kind: 'operator' })).toEqual([]);
    expect(await toolNames('coordinator', { kind: 'unidentified' })).toEqual([]);
  });
});

test('without operations from the server there are no tools', async () => {
  const tools = await chatDelegationTools({
    conversation: conversation('coordinator'),
    actor: person,
  });
  expect(tools).toEqual([]);
});
