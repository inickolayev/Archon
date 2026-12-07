/** A chat created from «All chats» (chesswin-factory#48): with a project or none, with the model. */
import { afterEach, expect, test } from 'bun:test';
import { createChat } from './chats';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('posts the project when there is one and the model choice changed here', async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Promise.resolve(Response.json({ conversationId: 'web-1', id: 'db-1' }));
  }) as typeof fetch;

  await createChat('p/1', 'hi', { tier: 'large' });
  await createChat(null, 'hello');

  expect(bodies).toEqual([
    { codebaseId: 'p/1', message: 'hi', tier: 'large' },
    { message: 'hello' },
  ]);
});
