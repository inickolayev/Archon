// @archon-test-isolated
/**
 * ChessWin (chesswin-factory#47): the chat that created a chat, and how deep a chat may be.
 * Isolated because the connection mock uses a real in-memory SQLite adapter.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

const parent = await import('./chat-parent');
const { listConversations } = await import('../db/conversations');

async function chat(id: string, title: string): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, title)
     VALUES ($1, 'web', $2, $3)`,
    [id, `web-${id}`, title]
  );
}

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_conversations', []);
  await chat('coordinator', 'Координатор');
  await chat('developer', 'Разработчик');
  await chat('helper', 'Помощник');
  await chat('other', 'Другой');
});

describe('the parent column', () => {
  test('SQLite has it', async () => {
    const columns = await db.query<{ name: string }>(
      "SELECT name FROM pragma_table_info('remote_agent_conversations')",
      []
    );
    expect(columns.rows.map(c => c.name)).toContain('parent_conversation_id');
  });

  test('Postgres gets it from the combined schema, as every existing install does', () => {
    const sql = readFileSync(
      resolve(import.meta.dir, '../../../../migrations/000_combined.sql'),
      'utf8'
    );
    expect(sql).toMatch(
      /ALTER TABLE remote_agent_conversations\s+ADD COLUMN IF NOT EXISTS parent_conversation_id UUID/
    );
  });

  test('a chat without a parent has none; a child names its parent', async () => {
    expect(await parent.conversationParentId('coordinator')).toBeNull();
    await parent.setConversationParent('developer', 'coordinator');
    expect(await parent.conversationParentId('developer')).toBe('coordinator');
  });

  test('the list of conversations can be narrowed to one chat’s children', async () => {
    await parent.setConversationParent('developer', 'coordinator');
    await parent.setConversationParent('helper', 'developer');
    const children = await listConversations(
      { kind: 'all' },
      { parentConversationId: 'coordinator' }
    );
    expect(children.map(c => c.id)).toEqual(['developer']);
    const all = await listConversations({ kind: 'all' });
    expect(all.find(c => c.id === 'helper')).toMatchObject({
      parent_conversation_id: 'developer',
    });
  });
});

describe('depth', () => {
  test('Координатор, разработчик, помощник: top is 0, its child 1, the child’s child 2', async () => {
    await parent.setConversationParent('developer', 'coordinator');
    await parent.setConversationParent('helper', 'developer');
    expect(await parent.chatDepth('coordinator')).toBe(0);
    expect(await parent.chatDepth('developer')).toBe(1);
    expect(await parent.chatDepth('helper')).toBe(2);
    expect(parent.canDelegate(0)).toBe(true);
    expect(parent.canDelegate(1)).toBe(true);
    expect(parent.canDelegate(2)).toBe(false);
  });

  test('a chat of depth 0 or 1 may have a child', async () => {
    await parent.setConversationParent('developer', 'coordinator');
    expect(await parent.childDepthRefusal('coordinator')).toBeNull();
    expect(await parent.childDepthRefusal('developer')).toBeNull();
  });

  test('Попытка третьего уровня: a parent of depth 2 is refused with the reason', async () => {
    await parent.setConversationParent('developer', 'coordinator');
    await parent.setConversationParent('helper', 'developer');
    expect(await parent.childDepthRefusal('helper')).toBe('глубже двух уровней чаты не заводятся');
  });

  test('a cycle written by hand does not hang the count', async () => {
    await parent.setConversationParent('developer', 'helper');
    await parent.setConversationParent('helper', 'developer');
    expect(await parent.chatDepth('developer')).toBeGreaterThanOrEqual(2);
    expect(await parent.childDepthRefusal('developer')).not.toBeNull();
  });
});

// ChessWin (chesswin-factory#47, review): one chat does not fan out without end.
describe('how many children a chat keeps', () => {
  test('the limit has a default and an override', () => {
    expect(parent.maxChildren({})).toBe(8);
    expect(parent.maxChildren({ CHAT_MAX_CHILDREN: '3' })).toBe(3);
    expect(parent.maxChildren({ CHAT_MAX_CHILDREN: '0' })).toBe(8);
    expect(parent.maxChildren({ CHAT_MAX_CHILDREN: 'many' })).toBe(8);
  });

  test('at the limit a new child is refused with the reason; a deleted child does not count', async () => {
    await parent.setConversationParent('developer', 'coordinator');
    await parent.setConversationParent('helper', 'coordinator');
    const env = { CHAT_MAX_CHILDREN: '2' };
    expect(await parent.childCountRefusal('coordinator', env)).toContain('2');
    expect(await parent.childCountRefusal('coordinator', env)).toContain('CHAT_MAX_CHILDREN');

    await db.query(
      "UPDATE remote_agent_conversations SET deleted_at = '2026-12-08 10:00:00' WHERE id = 'helper'",
      []
    );
    expect(await parent.countLiveChildren('coordinator')).toBe(1);
    expect(await parent.childCountRefusal('coordinator', env)).toBeNull();
  });
});
