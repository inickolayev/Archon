/**
 * ChessWin (chesswin-factory#48): the rail's "Projects / All chats" switch. All chats lists every
 * project's chats and the chats of no project, mine by default, everyone's on request, each
 * labelled with its project; the mode outlives a reload.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import type { Project } from '../primitives/project';
import { clearAll, invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import { installDom } from '../factory/test-dom.test-helpers';

const { dom, mount, settle } = await installDom();
const { ProjectRail } = await import('./ProjectRail');

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.localStorage });
afterAll(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

const project = (id: string, name: string): Project => ({
  id,
  name,
  path: `/work/${name}`,
  defaultBranch: 'main',
  repositoryUrl: null,
  lastSyncedAt: null,
  kind: 'repo',
  itemPacks: [],
});

const row = (id: string, codebaseId: string | null, userId: string, title: string) => ({
  id: `db-${id}`,
  platform_conversation_id: id,
  platform_type: 'web',
  codebase_id: codebaseId,
  cwd: null,
  isolation_env_id: null,
  ai_assistant_type: 'claude',
  title,
  hidden: false,
  deleted_at: null,
  last_activity_at: '2026-12-07T10:00:00.000Z',
  user_id: userId,
  created_at: '2026-12-07T09:00:00.000Z',
  updated_at: '2026-12-07T10:00:00.000Z',
});

const mine = [
  row('web-1', 'cb-streti', 'u-me', 'Backtest the new strategy'),
  row('web-2', 'cb-chesswin', 'u-me', 'Lobby timer'),
  row('web-3', null, 'u-me', 'Factory question'),
];
const theirs = row('web-4', 'cb-streti', 'u-ann', 'Ann’s chat');

let requests: string[] = [];
function serve(): void {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      requests.push(url);
      if (url.startsWith('/api/conversations')) {
        return Response.json(url.includes('mine=true') ? mine : [...mine, theirs]);
      }
      // The selected project's forge counts: not this test's business.
      if (url.endsWith('/forge')) return Response.json({ error: 'not here' }, { status: 404 });
      throw new Error(`the test fetched ${url}`);
    },
    { preconnect: globalThis.fetch.preconnect }
  );
}

let here = '';
function Probe(): null {
  here = useLocation().pathname;
  return null;
}

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  dom.localStorage.clear();
  requests = [];
  for (const prefix of ['projects', 'conversations:', 'directory', 'needs-you']) invalidate(prefix);
});

async function mountRail(at = '/console'): Promise<HTMLElement> {
  await unmount?.();
  // Another file of the same run may have filled these keys: start from an empty cache.
  clearAll();
  set(K.projects, [project('cb-streti', 'streti'), project('cb-chesswin', 'chesswin')]);
  set(K.needsYouCount, 0);
  set(K.directory, {
    me: 'u-me',
    users: [
      { id: 'u-me', displayName: 'Igor', email: null },
      { id: 'u-ann', displayName: 'Ann', email: null },
    ],
  });
  serve();
  const mounted = await mount(
    <MemoryRouter initialEntries={[at]}>
      <ProjectRail onAddProject={() => undefined} />
      <Probe />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

const button = (root: HTMLElement, label: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label);

const chatRows = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('[aria-label="All chats"] li')].map(li => li.textContent ?? '');

test('All chats lists my chats of every project and of none, each with its project', async () => {
  const root = await mountRail('/console/p/cb-streti');
  expect(button(root, 'Projects')?.getAttribute('aria-pressed')).toBe('true');

  await act(async () => button(root, 'All chats')?.click());
  await settle();

  expect(here).toBe('/console/chat');
  expect(requests.filter(url => url.startsWith('/api/conversations'))).toEqual([
    '/api/conversations?mine=true',
  ]);
  const rows = chatRows(root);
  expect(rows).toHaveLength(3);
  expect(rows.find(r => r.includes('Backtest the new strategy'))).toContain('streti');
  expect(rows.find(r => r.includes('Lobby timer'))).toContain('chesswin');
  expect(rows.find(r => r.includes('Factory question'))).toContain('no project');
  // The projects are out of the way, not gone: Add project and the menu stay.
  expect(root.querySelector('[aria-label="Filter projects"]')?.closest('[hidden]')).not.toBeNull();
});

test('Everyone adds other people’s chats, each with its author', async () => {
  const root = await mountRail();
  await act(async () => button(root, 'All chats')?.click());
  await settle();
  const everyone = root.querySelector<HTMLElement>('[role="switch"][aria-label="Everyone"]');
  expect(everyone?.getAttribute('aria-checked')).toBe('false');

  await act(async () => everyone?.click());
  await settle();

  expect(requests.at(-1)).toBe('/api/conversations');
  const rows = chatRows(root);
  expect(rows).toHaveLength(4);
  const ann = rows.find(r => r.includes('Ann’s chat'));
  expect(ann).toContain('Ann');
  expect(ann).toContain('streti');
});

test('the mode outlives a reload', async () => {
  let root = await mountRail();
  await act(async () => button(root, 'All chats')?.click());
  await settle();

  root = await mountRail('/console/chat');
  expect(button(root, 'All chats')?.getAttribute('aria-pressed')).toBe('true');
  expect(chatRows(root)).toHaveLength(3);

  await act(async () => button(root, 'Projects')?.click());
  expect(here).toBe('/console');
  root = await mountRail();
  expect(button(root, 'Projects')?.getAttribute('aria-pressed')).toBe('true');
});

test('a chat opens at its own address, outside any project', async () => {
  const root = await mountRail('/console/chat');
  await act(async () => button(root, 'All chats')?.click());
  await settle();
  const lobby = [
    ...root.querySelectorAll<HTMLButtonElement>('[aria-label="All chats"] li button'),
  ].find(b => b.textContent?.includes('Lobby timer'));
  await act(async () => lobby?.click());
  expect(here).toBe('/console/chat/web-2');
});
