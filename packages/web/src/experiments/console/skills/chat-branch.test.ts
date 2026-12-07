/** A chat created on its working branch (chesswin-factory#45): the request and its refusal. */
import { afterEach, expect, test } from 'bun:test';
import { createChatOnBranch, chatBranchRefusal } from './chat-branch';
import { HttpError } from '../lib/http';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('posts the project, the branch and the base, and returns where the chat works', async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Promise.resolve(
      Response.json({
        conversationId: 'web-1',
        id: 'db-1',
        branch: 'feat/45-probe',
        workingPath: '/wt/feat/45-probe',
        head: 'abc123',
      })
    );
  }) as typeof fetch;

  const chat = await createChatOnBranch('p/1', { branch: 'feat/45-probe', fromBranch: 'main' });
  await createChatOnBranch('p/1', { branch: 'fix/12' });

  expect(chat).toMatchObject({ conversationId: 'web-1', branch: 'feat/45-probe' });
  expect(bodies).toEqual([
    { codebaseId: 'p/1', branch: 'feat/45-probe', fromBranch: 'main' },
    { codebaseId: 'p/1', branch: 'fix/12' },
  ]);
});

test("a refusal reads as the server's reason", () => {
  const refused = new HttpError(400, '/api/conversations', '{}', 'недопустимое имя ветки «a..b»');

  expect(chatBranchRefusal(refused)).toBe('недопустимое имя ветки «a..b»');
  expect(chatBranchRefusal(new Error('offline'))).toBe('offline');
});
