/**
 * The MCP side of a chat's queue and model (chesswin-factory#46): what send_message passes
 * and returns, and the tools that read a chat's state, stop its turn and take a message back.
 */
import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ApiCall, ApiResult } from './api-client';
import { createArchonMcpServer } from './archon-mcp-server';

type Handler = (method: string, path: string, body?: unknown) => ApiResult;

const ok = (data: unknown): ApiResult => ({ status: 200, ok: true, data });

async function connect(handler: Handler, now?: () => number) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const call: ApiCall = async (method, path, options) => {
    calls.push({ method, path, body: options?.body });
    return handler(method, path, options?.body);
  };
  const server = createArchonMcpServer(call, {
    sleep: async () => undefined,
    ...(now !== undefined ? { now } : {}),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, calls };
}

function bodyOf(result: unknown): unknown {
  const content = (result as { content: { text: string }[] }).content;
  return JSON.parse(content[0]?.text ?? 'null');
}

const busy = (method: string, path: string): ApiResult => {
  if (path === '/api/dashboard/conversations') {
    return ok({ activeConversations: [{ conversationId: 'web-1' }], queuedConversations: [] });
  }
  if (method === 'POST') {
    return ok({
      accepted: true,
      status: 'queued-conversation',
      turnId: 'turn-b',
      messageId: 'msg-b',
      delivery: { state: 'queued' },
    });
  }
  return ok([]);
};

describe('send_message', () => {
  test('Отправка во время хода через MCP: tier and effort go along; messageId and queued come back', async () => {
    let clock = 0;
    const { client, calls } = await connect(busy, () => (clock += 400_000));
    const result = await client.callTool({
      name: 'send_message',
      arguments: {
        conversationId: 'web-1',
        message: 'and also this',
        tier: 'small',
        effort: 'low',
        waitSeconds: 1,
      },
    });
    expect(calls.find(c => c.method === 'POST')?.body).toEqual({
      message: 'and also this',
      tier: 'small',
      effort: 'low',
    });
    expect(bodyOf(result)).toEqual({
      status: 'running',
      conversationId: 'web-1',
      messageId: 'msg-b',
      delivery: { state: 'queued' },
      turnId: 'turn-b',
    });
  });

  // ChessWin (chesswin-factory#47, review): no wait is a receipt, never `done` with no reply.
  test('waitSeconds 0: the receipt comes back as sent, the turn is not looked at', async () => {
    const idle = (method: string, path: string): ApiResult => {
      if (path === '/api/dashboard/conversations') {
        // The turn has not started yet: a poll would read the chat as free.
        return ok({ activeConversations: [], queuedConversations: [] });
      }
      return method === 'POST'
        ? ok({ accepted: true, messageId: 'msg-c', delivery: { state: 'queued' } })
        : ok([]);
    };
    const { client, calls } = await connect(idle);
    const result = await client.callTool({
      name: 'send_message',
      arguments: { conversationId: 'web-1', message: 'go', waitSeconds: 0 },
    });
    expect(bodyOf(result)).toEqual({
      status: 'sent',
      conversationId: 'web-1',
      messageId: 'msg-c',
      delivery: { state: 'queued' },
    });
    expect(calls.some(c => c.path === '/api/dashboard/conversations')).toBe(false);
  });

  test.each([[{ tier: 'huge' }], [{ effort: 'ultra' }]])(
    'Неизвестный уровень / Скрытая ступень: %p is refused before anything is sent',
    async choice => {
      const { client, calls } = await connect(busy);
      const result = await client.callTool({
        name: 'send_message',
        arguments: { conversationId: 'web-1', message: 'hi', ...choice },
      });
      expect(result.isError).toBe(true);
      expect(calls).toEqual([]);
    }
  );

  test('get_messages shows what each answer was obtained with, and each message delivery', async () => {
    const { client } = await connect(() =>
      ok([
        {
          id: 'm1',
          role: 'user',
          content: 'hi',
          created_at: 't',
          metadata: JSON.stringify({ delivery: { state: 'merged', turnId: 't1' } }),
        },
        {
          id: 'm2',
          role: 'assistant',
          content: 'hello',
          created_at: 't',
          metadata: JSON.stringify({
            turnModel: { provider: 'claude', model: 'opus', tier: 'large', effort: 'high' },
          }),
        },
      ])
    );
    const result = await client.callTool({
      name: 'get_messages',
      arguments: { conversationId: 'web-1' },
    });
    expect(bodyOf(result)).toEqual([
      {
        id: 'm1',
        role: 'user',
        content: 'hi',
        created_at: 't',
        delivery: { state: 'merged', turnId: 't1' },
      },
      {
        id: 'm2',
        role: 'assistant',
        content: 'hello',
        created_at: 't',
        turnModel: { provider: 'claude', model: 'opus', tier: 'large', effort: 'high' },
      },
    ]);
  });
});

describe('the chat tools', () => {
  test('get_conversation_state reads the chat turn state', async () => {
    const { client, calls } = await connect(() =>
      ok({ state: 'answering', turnId: 'turn-a', queued: 2 })
    );
    const result = await client.callTool({
      name: 'get_conversation_state',
      arguments: { conversationId: 'web-1' },
    });
    expect(calls).toEqual([{ method: 'GET', path: '/api/conversations/web-1/turn' }]);
    expect(bodyOf(result)).toEqual({ state: 'answering', turnId: 'turn-a', queued: 2 });
  });

  test('Остановить ход через MCP: without a turnId the running turn is stopped', async () => {
    const { client, calls } = await connect(() => ok({ stopped: true }));
    await client.callTool({ name: 'stop_turn', arguments: { conversationId: 'web-1' } });
    expect(calls).toEqual([
      { method: 'POST', path: '/api/conversations/web-1/stop', body: undefined },
    ]);
  });

  test('stop_turn with a turnId stops only that turn', async () => {
    const { client, calls } = await connect(() => ok({ cancelled: true }));
    await client.callTool({
      name: 'stop_turn',
      arguments: { conversationId: 'web-1', turnId: 'turn-a' },
    });
    expect(calls).toEqual([
      { method: 'POST', path: '/api/conversations/web-1/cancel', body: { turnId: 'turn-a' } },
    ]);
  });

  test('unqueue_message takes a queued message back', async () => {
    const { client, calls } = await connect(() =>
      ok({ messageId: 'msg-b', delivery: { state: 'unqueued' } })
    );
    const result = await client.callTool({
      name: 'unqueue_message',
      arguments: { conversationId: 'web-1', messageId: 'msg-b' },
    });
    expect(calls).toEqual([
      {
        method: 'DELETE',
        path: '/api/conversations/web-1/messages/msg-b/delivery',
        body: undefined,
      },
    ]);
    expect(bodyOf(result)).toEqual({ messageId: 'msg-b', delivery: { state: 'unqueued' } });
  });
});
