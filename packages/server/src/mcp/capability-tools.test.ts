import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ApiCall, ApiCallOptions, ApiResult } from './api-client';
import { createArchonMcpServer } from './archon-mcp-server';

interface Call {
  method: string;
  path: string;
  query?: ApiCallOptions['query'];
}

const commandsBody = {
  cwd: '/ws/streti/source',
  provider: 'claude',
  described: true,
  checkedAt: '2026-12-07T10:00:00.000Z',
  commands: [
    { name: 'prepare-task', description: 'Prepare', argumentHint: '<issue>', source: 'project' },
    { name: 'skill', description: 'Skills', argumentHint: '[name]', source: 'engine' },
  ],
};
const serversBody = {
  factory: { ...commandsBody, cwd: '/ws', servers: [] },
  project: {
    ...commandsBody,
    servers: [{ name: 'db', scope: 'project', status: 'failed', error: 'refused', toolCount: 0 }],
  },
};

async function connect(answer: (path: string) => ApiResult) {
  const calls: Call[] = [];
  const call: ApiCall = async (method, path, options) => {
    calls.push({ method, path, query: options?.query });
    return answer(path);
  };
  const server = createArchonMcpServer(call);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, calls };
}

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

const ok = (data: unknown): ApiResult => ({ status: 200, ok: true, data });

describe('capability tools', () => {
  test('list_chat_commands returns what the console’s suggestions read', async () => {
    const { client, calls } = await connect(() => ok(commandsBody));
    const result = await client.callTool({
      name: 'list_chat_commands',
      arguments: { conversationId: 'web-1', refresh: true },
    });
    expect(JSON.parse(textOf(result))).toEqual(commandsBody);
    expect(calls).toEqual([
      { method: 'GET', path: '/api/conversations/web-1/commands', query: { refresh: '1' } },
    ]);
  });

  test('list_mcp_servers returns what the Factory page reads, for a project', async () => {
    const { client, calls } = await connect(() => ok(serversBody));
    const result = await client.callTool({
      name: 'list_mcp_servers',
      arguments: { codebaseId: 'cb-streti' },
    });
    expect(JSON.parse(textOf(result))).toEqual(serversBody);
    expect(calls).toEqual([
      {
        method: 'GET',
        path: '/api/mcp-servers',
        query: { codebaseId: 'cb-streti', conversationId: undefined, refresh: undefined },
      },
    ]);
  });

  test('an API refusal is a tool error', async () => {
    const { client } = await connect(() => ({
      status: 404,
      ok: false,
      data: { error: 'Conversation not found' },
    }));
    const result = await client.callTool({
      name: 'list_chat_commands',
      arguments: { conversationId: 'web-x' },
    });
    expect(result.isError).toBe(true);
  });
});
