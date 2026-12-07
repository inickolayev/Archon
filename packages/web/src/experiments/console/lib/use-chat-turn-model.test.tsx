/**
 * The composer's model pickers show the chat's choice (chesswin-factory#46): read when the
 * chat opens, changed locally until the next send carries it.
 */
import { afterAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactElement } from 'react';
import type { TurnModelChoice } from '../primitives/chat-turn';
import { useChatTurnModel } from './use-chat-turn-model';

const dom = new Window({ url: 'http://localhost' });
const globals = {
  window: dom,
  document: dom.document,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });
}
const { createRoot } = await import('react-dom/client');

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

let seen: { choice: TurnModelChoice; setChoice: (next: TurnModelChoice) => void } | undefined;

function Probe({
  conversationId,
  load,
}: {
  conversationId: string | null;
  load: (id: string) => Promise<TurnModelChoice | undefined>;
}): ReactElement {
  seen = useChatTurnModel(conversationId, load);
  return <span />;
}

async function mount(
  conversationId: string | null,
  load: (id: string) => Promise<TurnModelChoice | undefined>
): Promise<{ rerender: (id: string | null) => Promise<void> }> {
  const host = dom.document.createElement('div');
  const root = createRoot(host as unknown as Element);
  await act(async () => {
    root.render(<Probe conversationId={conversationId} load={load} />);
  });
  return {
    rerender: async id => {
      await act(async () => {
        root.render(<Probe conversationId={id} load={load} />);
      });
    },
  };
}

test('Выбор из Telegram: the pickers show the choice the chat holds', async () => {
  await mount('web-1', async () => ({ tier: 'small', effort: 'low' }));
  expect(seen?.choice).toEqual({ tier: 'small', effort: 'low' });
});

test('Новый чат: no chat yet — the personal default, nothing asked', async () => {
  const asked: string[] = [];
  await mount(null, async id => {
    asked.push(id);
    return undefined;
  });
  expect(seen?.choice).toEqual({});
  expect(asked).toEqual([]);
});

test('a change stays until another chat is opened, which brings its own choice', async () => {
  const { rerender } = await mount('web-1', async id =>
    id === 'web-2' ? { effort: 'max' } : undefined
  );
  await act(async () => {
    seen?.setChoice({ tier: 'large' });
  });
  expect(seen?.choice).toEqual({ tier: 'large' });
  await rerender('web-2');
  expect(seen?.choice).toEqual({ effort: 'max' });
});

test('a failed read leaves the personal default', async () => {
  await mount('web-1', async () => {
    throw new Error('offline');
  });
  expect(seen?.choice).toEqual({});
});
