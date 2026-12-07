import { afterEach, describe, expect, test } from 'bun:test';
import { HttpError } from '../lib/http';
import {
  createConversation,
  getTurnState,
  listConversations,
  sendMessage,
  unqueueMessage,
} from './conversations';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.window = originalWindow;
});

test('creates and lists project chats with generated inputs and platform ids', async () => {
  const calls: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    if (init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ codebaseId: 'p/1', message: 'hello' });
      return Promise.resolve(Response.json({ conversationId: 'web-1', id: 'db-1' }));
    }
    return Promise.resolve(
      Response.json([
        {
          id: 'db-1',
          platform_conversation_id: 'web-1',
          platform_type: 'web',
          title: null,
          last_activity_at: null,
          user_id: null,
          codebase_id: 'p/1',
        },
      ])
    );
  }) as typeof fetch;
  expect(await createConversation('p/1', 'hello')).toEqual({ conversationId: 'web-1', id: 'db-1' });
  expect(await listConversations('p/1')).toEqual([
    {
      id: 'web-1',
      platformType: 'web',
      title: null,
      lastActivityAt: null,
      userId: null,
      codebaseId: 'p/1',
      // ChessWin (chesswin-factory#47): who is whose parent.
      dbId: 'db-1',
      parentId: null,
    },
  ]);
  expect(calls).toEqual(['/api/conversations', '/api/conversations?codebaseId=p%2F1&mine=true']);
});

test('sends JSON messages and multipart messages with multiple browser files', async () => {
  const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')];
  let index = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    expect(input).toBe('/api/conversations/web%2F1%25/message');
    expect(init?.method).toBe('POST');
    if (index++ === 0) {
      expect(JSON.parse(String(init?.body))).toEqual({ message: 'hello' });
      expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
    } else {
      const form = init?.body;
      if (!(form instanceof FormData)) throw new Error('Expected multipart');
      expect(form.get('message')).toBe('hello');
      expect(
        form.getAll('files').map(file => (typeof file === 'string' ? file : file.name))
      ).toEqual(['a.txt', 'b.txt']);
      expect(new Headers(init?.headers).has('Content-Type')).toBe(false);
    }
    return Promise.resolve(Response.json({ accepted: true, status: 'started' }));
  }) as typeof fetch;
  await sendMessage('web/1%', 'hello');
  await sendMessage('web/1%', 'hello', files);
});

for (const [body, expected] of [
  [JSON.stringify({ error: 'refused' }), 'refused'],
  [JSON.stringify({ error: 42 }), '{"error":42}'],
  ['<html>proxy</html>', '<html>proxy</html>'],
  ['', 'HTTP 400'],
  ['x'.repeat(250), `${'x'.repeat(200)}...`],
]) {
  test(`preserves multipart failure detail: ${expected.slice(0, 30)}`, async () => {
    globalThis.window = { location: { origin: 'http://localhost' } } as Window & typeof globalThis;
    globalThis.fetch = Object.assign(() => Promise.resolve(new Response(body, { status: 400 })), {
      preconnect: originalFetch.preconnect,
    });
    await expect(sendMessage('web-1', 'hello', [new File(['a'], 'a.txt')])).rejects.toMatchObject({
      name: HttpError.name,
      status: 400,
      path: '/api/conversations/web-1/message',
      bodySnippet: expected,
    });
  });
}

describe('the chat queue and model (chesswin-factory#46)', () => {
  test('a message carries the chosen tier and effort, as JSON and as multipart', async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body;
      bodies.push(
        body instanceof FormData
          ? {
              tier: body.get('tier'),
              effort: body.get('effort'),
              message: body.get('message'),
            }
          : JSON.parse(String(body))
      );
      return Promise.resolve(Response.json({ accepted: true, status: 'started', turnId: 't' }));
    }) as typeof fetch;
    await sendMessage('web-1', 'hello', undefined, {
      tier: 'small',
      effort: 'low',
    });
    await sendMessage('web-1', 'hello', [new File(['a'], 'a.txt')], {
      effort: 'max',
    });
    expect(bodies).toEqual([
      { message: 'hello', tier: 'small', effort: 'low' },
      { message: 'hello', tier: null, effort: 'max' },
    ]);
  });

  test('a new chat carries the choice', async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        codebaseId: 'p1',
        message: 'hello',
        tier: 'large',
      });
      return Promise.resolve(Response.json({ conversationId: 'web-1', id: 'db-1' }));
    }) as typeof fetch;
    await createConversation('p1', 'hello', { tier: 'large' });
  });

  test('unqueueMessage takes a waiting message back', async () => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/api/conversations/web-1/messages/m-1/delivery');
      expect(init?.method).toBe('DELETE');
      return Promise.resolve(Response.json({ messageId: 'm-1', delivery: { state: 'unqueued' } }));
    }) as typeof fetch;
    expect(await unqueueMessage('web-1', 'm-1')).toEqual({
      messageId: 'm-1',
      delivery: { state: 'unqueued' },
    });
  });

  test('getTurnState reads whether the chat answers, and its model choice', async () => {
    globalThis.fetch = ((input: RequestInfo | URL) => {
      expect(String(input)).toBe('/api/conversations/web-1/turn');
      return Promise.resolve(
        Response.json({
          state: 'idle',
          queued: 0,
          turnModel: { effort: 'high' },
        })
      );
    }) as typeof fetch;
    expect(await getTurnState('web-1')).toEqual({
      state: 'idle',
      queued: 0,
      turnModel: { effort: 'high' },
    });
  });
});
