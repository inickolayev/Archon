/**
 * The branch field of «+ New chat» (chesswin-factory#45): a named branch creates the chat at
 * once, on that branch; an empty field is the plain new chat it always was.
 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatPicker } from './ChatPicker';
import { NewChatOnBranch, type ChatBranchRequest } from './NewChatOnBranch';

// A DOM for typing into the form; restored after this file.
const dom = new Window({ url: 'http://localhost' });
const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import('react-dom/client');
// React tracks an input's value through the prototype setter, so typing goes through it.
const setInputValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

let root: ReturnType<typeof createRoot>;
let container: HTMLElement;
let created: ChatBranchRequest[];
let plainChats: number;
let createResult: () => Promise<void>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  created = [];
  plainChats = 0;
  createResult = async () => undefined;
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function render(): void {
  act(() => {
    root.render(
      <NewChatOnBranch
        onNewChat={() => {
          plainChats += 1;
        }}
        onCreate={async request => {
          created.push(request);
          await createResult();
        }}
      />
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(b =>
    (b.textContent ?? '').includes(label)
  );
  if (!found) throw new Error(`no button "${label}" in ${container.innerHTML}`);
  return found as unknown as HTMLButtonElement;
}

function type(label: string, value: string): void {
  const input = container.querySelector(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`no input "${label}"`);
  act(() => {
    setInputValue?.call(input, value);
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
}

async function submit(): Promise<void> {
  await act(async () => {
    button('Start chat').click();
    await Promise.resolve();
  });
}

test('a named branch and base create the chat on that branch', async () => {
  render();
  act(() => {
    button('Branch').click();
  });
  type('Branch', ' feat/45-probe ');
  type('Base branch', 'main');

  await submit();

  expect(created).toEqual([{ branch: 'feat/45-probe', fromBranch: 'main' }]);
  expect(plainChats).toBe(0);
});

test('without a base, the request carries the branch alone', async () => {
  render();
  act(() => {
    button('Branch').click();
  });
  type('Branch', 'fix/12-thing');

  await submit();

  expect(created).toEqual([{ branch: 'fix/12-thing' }]);
});

test('an empty branch field is the plain new chat', async () => {
  render();
  act(() => {
    button('Branch').click();
  });

  await submit();

  expect(created).toEqual([]);
  expect(plainChats).toBe(1);
});

test('a refusal is shown in the form, which stays open', async () => {
  createResult = async () => {
    throw new Error('недопустимое имя ветки «a..b»');
  };
  render();
  act(() => {
    button('Branch').click();
  });
  type('Branch', 'a..b');

  await submit();

  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'недопустимое имя ветки'
  );
  expect(container.querySelector('input[aria-label="Branch"]')).not.toBeNull();
});

test('ChatPicker offers the branch field only when it can create such a chat', () => {
  const props = {
    conversations: [],
    activeId: null,
    onSelect: () => undefined,
    onNewChat: () => undefined,
  };
  expect(renderToStaticMarkup(<ChatPicker {...props} />)).not.toContain('Branch');
  expect(
    renderToStaticMarkup(<ChatPicker {...props} onNewChatOnBranch={async () => undefined} />)
  ).toContain('Branch');
});
