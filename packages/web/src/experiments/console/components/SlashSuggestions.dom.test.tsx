/**
 * ChessWin (chesswin-factory#48): typing `/` in the composer suggests the chat's commands and
 * skills, filtered by what follows; the keys move, pick and dismiss without sending anything.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import type { ChatCommand } from '../skills/chats';
import { installDom } from '../factory/test-dom.test-helpers';

const { dom, mount, settle } = await installDom();
const { ChatComposer } = await import('./ChatComposer');
// The composer grows with its text; happy-dom has the observer, Bun's globals do not.
Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  value: dom.ResizeObserver,
});

const setTextAreaValue = Object.getOwnPropertyDescriptor(
  dom.HTMLTextAreaElement.prototype,
  'value'
)?.set;

const commands: ChatCommand[] = [
  { name: 'help', description: 'Show commands', argumentHint: '', source: 'engine' },
  { name: 'skill', description: 'List skills', argumentHint: '[name]', source: 'engine' },
  {
    name: 'prepare-task',
    description: 'Prepare a factory task',
    argumentHint: '<issue>',
    source: 'project',
  },
  { name: 'present', description: 'Present results', argumentHint: '', source: 'factory' },
  { name: 'compact', description: 'Compact the context', argumentHint: '', source: 'builtin' },
];

let sent: string[] = [];
// A chat per test: the cache keeps a chat's list for the page's life.
let chat = 0;
let loads = 0;
let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  sent = [];
  loads = 0;
});

async function mountComposer(): Promise<HTMLElement> {
  chat++;
  const mounted = await mount(
    <ChatComposer
      onSend={text => {
        sent.push(text);
      }}
      disabled={false}
      slashCommands={{
        key: `chat-commands:chat:web-${String(chat)}`,
        load: async () => {
          loads++;
          return commands;
        },
      }}
    />
  );
  unmount = mounted.unmount;
  return mounted.container;
}

const box = (root: HTMLElement): HTMLTextAreaElement => {
  const area = root.querySelector('textarea');
  if (area === null) throw new Error('no composer text box');
  return area;
};

async function type(root: HTMLElement, value: string): Promise<void> {
  const area = box(root);
  await act(async () => {
    setTextAreaValue?.call(area, value);
    area.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await settle();
}

async function press(root: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    box(root).dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

const options = (root: HTMLElement): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]'),
];
const selected = (root: HTMLElement): string | undefined =>
  options(root)
    .find(o => o.getAttribute('aria-selected') === 'true')
    ?.querySelector('[data-command]')?.textContent ?? undefined;

test('nothing is asked or shown until the message starts with /', async () => {
  const root = await mountComposer();
  await type(root, 'hello');
  expect(root.querySelector('[role="listbox"]')).toBeNull();
  expect(loads).toBe(0);
});

test('/pre suggests prepare-task with where it comes from', async () => {
  const root = await mountComposer();
  await type(root, '/pre');
  const names = options(root).map(o => o.querySelector('[data-command]')?.textContent);
  // A prefix match first, then a match anywhere in the name.
  expect(names).toEqual(['/prepare-task', '/present']);
  const prepare = options(root)[0];
  expect(prepare?.textContent).toContain('Prepare a factory task');
  expect(prepare?.textContent).toContain('<issue>');
  expect(prepare?.textContent).toContain('project');
  expect(options(root)[1]?.textContent).toContain('factory');
});

test('arrows move the choice and Enter puts the command in the box without sending', async () => {
  const root = await mountComposer();
  await type(root, '/pre');
  expect(selected(root)).toBe('/prepare-task');
  await press(root, 'ArrowDown');
  expect(selected(root)).toBe('/present');
  await press(root, 'ArrowUp');
  expect(selected(root)).toBe('/prepare-task');

  await press(root, 'Enter');
  expect(box(root).value).toBe('/prepare-task ');
  expect(sent).toEqual([]);
  expect(root.querySelector('[role="listbox"]')).toBeNull();
  // The argument hint stays in view while the arguments are typed.
  expect(root.textContent).toContain('/prepare-task <issue>');
});

test('Enter on a command typed in full sends it', async () => {
  const root = await mountComposer();
  await type(root, '/help');
  expect(selected(root)).toBe('/help');
  await press(root, 'Enter');
  expect(sent).toEqual(['/help']);
});

test('Enter on a full name with another command highlighted picks that one', async () => {
  const root = await mountComposer();
  // `/pre` lists prepare-task then present; the highlight is moved off the first.
  await type(root, '/prepare-task');
  expect(selected(root)).toBe('/prepare-task');
  await type(root, '/pre');
  await press(root, 'ArrowDown');
  await press(root, 'Enter');
  expect(box(root).value).toBe('/present ');
  expect(sent).toEqual([]);
});

test('Tab picks like Enter', async () => {
  const root = await mountComposer();
  await type(root, '/sk');
  await press(root, 'Tab');
  expect(box(root).value).toBe('/skill ');
});

test('Esc closes the suggestions and leaves the text as typed', async () => {
  const root = await mountComposer();
  await type(root, '/pre');
  await press(root, 'Escape');
  expect(root.querySelector('[role="listbox"]')).toBeNull();
  expect(box(root).value).toBe('/pre');
  // Enter now sends what was typed: the closed list picks nothing.
  await press(root, 'Enter');
  expect(sent).toEqual(['/pre']);
});

test('the list is read once per chat, not per keystroke', async () => {
  const root = await mountComposer();
  await type(root, '/p');
  await type(root, '/pr');
  await type(root, '/pre');
  expect(loads).toBe(1);
});
