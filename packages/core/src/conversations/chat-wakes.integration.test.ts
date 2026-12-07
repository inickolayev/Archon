// @archon-test-isolated
/**
 * ChessWin (chesswin-factory#47): the brake's count is the store's, the same on SQLite and on
 * Postgres (set `ARCHON_TEST_PG_URL` for the second; the Test Suite's postgres-parity job
 * does). A busy chat writes far more rows than any page of recent history holds.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setLogLevel } from '@archon/paths';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
import type { IDatabase } from '../db/adapters/types';

setLogLevel('silent');

const pgUrl = process.env.ARCHON_TEST_PG_URL;
const scratchName = `archon_chat_wakes_${randomUUID().replaceAll('-', '')}`;
let admin: import('pg').Pool | undefined;
let db: IDatabase;
let dialect = sqliteDialect;
if (pgUrl) {
  const { Pool } = await import('pg');
  admin = new Pool({ connectionString: pgUrl });
  await admin.query(`CREATE DATABASE "${scratchName}"`);
  const url = new URL(pgUrl);
  url.pathname = `/${scratchName}`;
  const { PostgresAdapter, postgresDialect } = await import('../db/adapters/postgres');
  db = new PostgresAdapter(url.toString());
  dialect = postgresDialect;
} else {
  db = new SqliteAdapter(':memory:');
}
const realConnection = { ...(await import('../db/connection')) };
mock.module('../db/connection', () => ({
  ...realConnection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => dialect,
  getDatabaseType: () => (pgUrl ? 'postgresql' : 'sqlite'),
}));
afterAll(async () => {
  await db.close();
  if (admin) {
    await admin.query(`DROP DATABASE "${scratchName}" WITH (FORCE)`);
    await admin.end();
  }
});

const { addMessage } = await import('../db/messages');
const { countUnattendedWakes } = await import('./chat-wakes');

const chat = randomUUID();

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_messages', []);
  await db.query('DELETE FROM remote_agent_conversations', []);
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'web', $2)`,
    [chat, `web-${chat}`]
  );
});

test('machine wakes count from the person’s last message, however much each turn wrote', async () => {
  await addMessage(chat, 'user', 'веди разработчика');
  for (let wake = 0; wake < 4; wake += 1) {
    await addMessage(chat, 'user', 'извещение', { source: 'child-turn' });
    for (let row = 0; row < 80; row += 1) await addMessage(chat, 'assistant', `шаг ${row}`);
    await addMessage(chat, 'user', 'от чата', { source: 'chat' });
  }
  expect(await countUnattendedWakes(chat)).toBe(8);
});

test('a word from the person starts the count again; a chat nobody woke counts none', async () => {
  expect(await countUnattendedWakes(chat)).toBe(0);
  await addMessage(chat, 'user', 'извещение', { source: 'child-turn' });
  await addMessage(chat, 'user', 'продолжай');
  expect(await countUnattendedWakes(chat)).toBe(0);
  await addMessage(chat, 'user', 'извещение', { source: 'child-turn' });
  expect(await countUnattendedWakes(chat)).toBe(1);
});

test('another chat’s history does not count', async () => {
  const other = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'web', $2)`,
    [other, `web-${other}`]
  );
  await addMessage(other, 'user', 'извещение', { source: 'child-turn' });
  expect(await countUnattendedWakes(chat)).toBe(0);
});
