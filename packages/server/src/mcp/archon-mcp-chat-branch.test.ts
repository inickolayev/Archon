/**
 * A chat's working branch through MCP (chesswin-factory#45): `create_conversation` passes
 * `branch`/`fromBranch` to `POST /api/conversations` and reports where the chat works; a
 * refusal is a tool error naming the reason; `/branch` reaches the chat through
 * `send_message` like any message. The route's own behaviour is in
 * `routes/api.conversations-branch.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ApiCall, ApiResult } from './api-client';
import { createArchonMcpServer } from './archon-mcp-server';

type Handler = (method: string, path: string, body?: unknown) => ApiResult;

const ok = (data: unknown): ApiResult => ({ status: 200, ok: true, data });

async function connect(handler: Handler) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const call: ApiCall = async (method, path, options) => {
    calls.push({ method, path, body: options?.body });
    return handler(method, path, options?.body);
  };
  const server = createArchonMcpServer(call, { sleep: async () => undefined });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, calls };
}

function textOf(result: unknown): string {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return content[0]?.text ?? '';
}

describe('a chat on its working branch through MCP', () => {
  test('create_conversation passes branch and base, and names branch, worktree and head', async () => {
    const { client, calls } = await connect(() =>
      ok({
        conversationId: 'web-1',
        id: 'u-1',
        branch: 'feat/45-probe',
        workingPath: '/wt/feat/45-probe',
        head: 'abc123',
      })
    );

    const result = await client.callTool({
      name: 'create_conversation',
      arguments: { codebaseId: 'cb', branch: 'feat/45-probe', fromBranch: 'main' },
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/conversations',
      body: { codebaseId: 'cb', branch: 'feat/45-probe', fromBranch: 'main' },
    });
    expect(JSON.parse(textOf(result))).toEqual({
      conversationId: 'web-1',
      id: 'u-1',
      branch: 'feat/45-probe',
      workingPath: '/wt/feat/45-probe',
      head: 'abc123',
    });
  });

  test('a refused branch is a tool error naming the reason', async () => {
    const { client } = await connect(() => ({
      status: 400,
      ok: false,
      data: { error: 'недопустимое имя ветки «a..b»' },
    }));

    const result = await client.callTool({
      name: 'create_conversation',
      arguments: { codebaseId: 'cb', branch: 'a..b' },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toEqual({
      status: 400,
      error: 'недопустимое имя ветки «a..b»',
    });
  });

  test('without a branch the body is as before', async () => {
    const { client, calls } = await connect(() => ok({ conversationId: 'web-2', id: 'u-2' }));

    const result = await client.callTool({
      name: 'create_conversation',
      arguments: { codebaseId: 'cb' },
    });

    expect(calls[0]?.body).toEqual({ codebaseId: 'cb' });
    expect(JSON.parse(textOf(result))).toEqual({ conversationId: 'web-2', id: 'u-2' });
  });

  test('send_message "/branch …" goes to the chat as the message, and returns its answer', async () => {
    const answer = 'Чат на ветке «feat/x».\nWorktree: /wt/feat/x\nГолова: abc123';
    let messageReads = 0;
    const { client, calls } = await connect((method, path) => {
      if (path === '/api/dashboard/conversations') {
        return ok({ activeConversations: [], queuedConversations: [] });
      }
      if (method === 'POST') return ok({ accepted: true, status: 'started' });
      messageReads += 1;
      return ok(messageReads === 1 ? [] : [{ id: 'm1', role: 'assistant', content: answer }]);
    });

    const result = await client.callTool({
      name: 'send_message',
      arguments: { conversationId: 'web-1', message: '/branch feat/x' },
    });

    expect(calls.find(c => c.method === 'POST')?.body).toEqual({ message: '/branch feat/x' });
    expect(JSON.parse(textOf(result)).reply).toEqual([
      { id: 'm1', role: 'assistant', content: answer },
    ]);
  });
});
