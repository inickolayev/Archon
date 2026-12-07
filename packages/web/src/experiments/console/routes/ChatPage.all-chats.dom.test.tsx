/**
 * ChessWin (chesswin-factory#48): a chat opened from All chats lives at `/console/chat/:id`,
 * says which project it belongs to, and a new chat there asks which project it is for.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { Project } from '../primitives/project';
import { clearAll, invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import { installDom } from '../factory/test-dom.test-helpers';

const { dom, mount, settle } = await installDom();
const { ChatPage } = await import('./ChatPage');

const restore = ['localStorage', 'ResizeObserver'].map(
  key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
);
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.localStorage });
Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  value: dom.ResizeObserver,
});
afterAll(() => {
  for (const [key, descriptor] of restore) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const setTextAreaValue = Object.getOwnPropertyDescriptor(
  dom.HTMLTextAreaElement.prototype,
  'value'
)?.set;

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

const row = (id: string, codebaseId: string | null, title: string) => ({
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
  user_id: 'u-me',
  created_at: '2026-12-07T09:00:00.000Z',
  updated_at: '2026-12-07T10:00:00.000Z',
});

const mine = [row('web-1', 'cb-streti', 'Backtest'), row('web-3', null, 'Factory question')];
const ann = row('web-4', 'cb-chesswin', 'Ann’s chat');

let posted: unknown[] = [];
function serve(): void {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (init?.method === 'POST' && url === '/api/conversations') {
        posted.push(JSON.parse(String(init.body)));
        return Response.json({ conversationId: 'web-9', id: 'db-9', turnId: 'turn-1' });
      }
      if (url.endsWith('/messages')) return Response.json([]);
      if (url === '/api/conversations?mine=true') return Response.json(mine);
      if (url === '/api/conversations/web-4') return Response.json(ann);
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
  posted = [];
  dom.localStorage.clear();
  for (const prefix of ['projects', 'conversation', 'messages', 'directory']) invalidate(prefix);
});

async function open(at: string): Promise<HTMLElement> {
  // Another file of the same run may have filled these keys: start from an empty cache.
  clearAll();
  set(K.projects, [project('cb-streti', 'streti'), project('cb-chesswin', 'chesswin')]);
  set(K.directory, { me: 'u-me', users: [] });
  set(K.messages('web-1'), []);
  serve();
  const mounted = await mount(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/console/chat" element={<ChatPage />} />
        <Route path="/console/chat/:conversationId" element={<ChatPage />} />
      </Routes>
      <Probe />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  await settle();
  return mounted.container;
}

const heading = (root: HTMLElement): string => root.querySelector('h1')?.textContent ?? '';

async function send(root: HTMLElement, text: string): Promise<void> {
  const box = root.querySelector('textarea');
  if (box === null) throw new Error('no composer');
  await act(async () => {
    setTextAreaValue?.call(box, text);
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const sendButton = [...root.querySelectorAll('button')].find(b =>
    b.textContent?.startsWith('Send')
  );
  await act(async () => sendButton?.click());
  await settle();
  await settle();
}

test('a chat opened from All chats names its project', async () => {
  const root = await open('/console/chat/web-1');
  expect(here).toBe('/console/chat/web-1');
  expect(heading(root)).toBe('streti');
});

test('a chat of no project says so', async () => {
  set(K.messages('web-3'), []);
  const root = await open('/console/chat/web-3');
  expect(heading(root)).toBe('No project');
});

test('a chat that is not in my list is still named by its own record', async () => {
  set(K.messages('web-4'), []);
  const root = await open('/console/chat/web-4');
  expect(heading(root)).toBe('chesswin');
});

test('the bare address opens the most recent chat', async () => {
  await open('/console/chat');
  expect(here).toBe('/console/chat/web-1');
});

test('a new chat asks for its project and is created in the one chosen', async () => {
  const root = await open('/console/chat/new');
  const choice = root.querySelector<HTMLSelectElement>('select[aria-label="Project"]');
  expect([...(choice?.options ?? [])].map(o => o.textContent)).toEqual([
    'No project',
    'streti',
    'chesswin',
  ]);
  await act(async () => {
    if (choice === null) return;
    choice.value = 'cb-streti';
    choice.dispatchEvent(new window.Event('change', { bubbles: true }));
  });

  await send(root, 'Run the backtest');

  expect(posted).toEqual([{ codebaseId: 'cb-streti', message: 'Run the backtest' }]);
  expect(here).toBe('/console/chat/web-9');
});

test('a new chat may have no project', async () => {
  const root = await open('/console/chat/new');
  await send(root, 'What does the factory run tonight?');
  expect(posted).toEqual([{ message: 'What does the factory run tonight?' }]);
});
