/**
 * ChessWin (chesswin-factory#47): the external MCP's chat tools are the ones a chat's agent
 * gets — same names, same inputs, one registry (`@archon/core/conversations/chat-delegation`)
 * — so what a coordinator chat did can be repeated from a local Claude Code word for word.
 * Outside there is no parent: the person is the parent, so nothing outside sets one, and a
 * caller outside waits for the answer by default where a chat does not.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CHAT_TOOL_SPECS } from '@archon/core/conversations/chat-delegation';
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
    ...(now ? { now } : {}),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, calls };
}

interface Schema {
  properties?: Record<string, unknown>;
  required?: string[];
}

function shape(schema: Schema): { properties: string[]; required: string[] } {
  return {
    properties: Object.keys(schema.properties ?? {}).sort(),
    required: [...(schema.required ?? [])].sort(),
  };
}

describe('Совпадение набора', () => {
  test('every chat tool of the registry is served outside, with the same inputs', async () => {
    const { client } = await connect(() => ok([]));
    const served = new Map((await client.listTools()).tools.map(t => [t.name, t]));
    for (const [name, spec] of Object.entries(CHAT_TOOL_SPECS)) {
      const tool = served.get(name);
      expect(tool, name).toBeDefined();
      const expected = z.toJSONSchema(z.object(spec.input), { io: 'input' }) as Schema;
      expect({ name, ...shape(tool?.inputSchema as Schema) }).toEqual({
        name,
        ...shape(expected),
      });
      expect(tool?.description).toBe(spec.description);
    }
  });
});

describe('Внешнее создание', () => {
  test('create_conversation outside sets no parent: the person is the parent', async () => {
    const { client, calls } = await connect(() => ok({ conversationId: 'web-9', id: 'conv-9' }));
    const result = await client.callTool({
      name: 'create_conversation',
      arguments: { codebaseId: 'cb-1', title: 'Разработчик' },
    });
    expect(result.isError).toBeFalsy();
    const created = calls.find(c => c.method === 'POST' && c.path === '/api/conversations');
    expect(JSON.stringify(created?.body)).not.toContain('parent');
  });

  test('children is a chat’s own question: outside it is refused with the reason', async () => {
    const { client, calls } = await connect(() => ok([]));
    const result = await client.callTool({
      name: 'list_conversations',
      arguments: { children: true },
    });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

test('send_message outside waits 120 seconds by default before saying the turn still runs', async () => {
  let clock = 0;
  const { client } = await connect(
    (method, path) => {
      if (path === '/api/dashboard/conversations') {
        return ok({ activeConversations: [{ conversationId: 'web-1' }], queuedConversations: [] });
      }
      return method === 'POST' ? ok({ accepted: true, status: 'started' }) : ok([]);
    },
    () => (clock += 10_000)
  );
  const result = await client.callTool({
    name: 'send_message',
    arguments: { conversationId: 'web-1', message: 'hi' },
  });
  const body = JSON.parse((result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
    status: string;
  };
  expect(body.status).toBe('running');
  // The deadline is read once (10 s), then the clock advances 10 s per look: 120 s = 12 looks.
  expect(clock).toBe(130_000);
});
