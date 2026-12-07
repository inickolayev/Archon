// @archon-test-isolated
/**
 * `POST /api/conversations {codebaseId, branch, fromBranch}` creates a chat already on its
 * working branch (chesswin-factory#45). The binding itself is covered in core
 * (`conversations/chat-branch*.test.ts`); here the route: what it checks before the chat
 * exists, what it answers, and that a refused chat does not stay behind.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { setLogLevel } from '@archon/paths';
import type { Codebase, Conversation } from '@archon/core';
import type {
  ChatBranchRequest,
  ChatBranchResult,
} from '@archon/core/conversations/chat-branch-api';
import type { WebAdapter } from '../adapters/web';
import type { OrchestratorDispatch } from './api-message-dispatch';
import { validationErrorHook } from './openapi-defaults';

setLogLevel('silent');

const codebase = {
  id: 'cb-1',
  name: 'chesswin',
  default_cwd: '/repos/chesswin',
} as unknown as Codebase;

const created = {
  id: 'conv-uuid-1',
  platform_conversation_id: 'web-1',
  codebase_id: 'cb-1',
  cwd: null,
  isolation_env_id: null,
  ai_assistant_type: 'claude',
} as unknown as Conversation;

const calls: string[] = [];
const mockGetCodebase = mock(async (id: string) => (id === codebase.id ? codebase : null));
const mockGetOrCreateConversation = mock(async (..._args: unknown[]) => {
  calls.push('create');
  return created;
});
const mockSoftDeleteConversation = mock(async (_id: string) => {
  calls.push('delete');
});
const mockUpdateConversationTitle = mock(async (_id: string, _title: string) => {});
const mockAddMessage = mock(async (_id: string, role: string, _content: string) => {
  calls.push(`message:${role}`);
  return { id: 'msg-1' };
});
const mockCheckChatBranchRequest = mock(
  async (_codebase: Codebase, _request: ChatBranchRequest): Promise<string | null> => null
);
const bound: ChatBranchResult = {
  ok: true,
  conversation: { ...created, isolation_env_id: 'env-1', cwd: '/wt/feat/45-probe' },
  branch: 'feat/45-probe',
  workingPath: '/wt/feat/45-probe',
  head: 'abc123',
  message: 'Чат на ветке «feat/45-probe».\nWorktree: /wt/feat/45-probe\nГолова: abc123',
};
const mockBindChatBranch = mock(
  async (_conversation: Conversation, _request: ChatBranchRequest): Promise<ChatBranchResult> => {
    calls.push('bind');
    return bound;
  }
);

const realCodebases = { ...(await import('@archon/core/db/codebases')) };
const realConversations = { ...(await import('@archon/core/db/conversations')) };
const realMessages = { ...(await import('@archon/core/db/messages')) };
mock.module('@archon/core/db/codebases', () => ({
  ...realCodebases,
  getCodebase: mockGetCodebase,
}));
mock.module('@archon/core/db/conversations', () => ({
  ...realConversations,
  getOrCreateConversation: mockGetOrCreateConversation,
  softDeleteConversation: mockSoftDeleteConversation,
  updateConversationTitle: mockUpdateConversationTitle,
}));
mock.module('@archon/core/db/messages', () => ({
  ...realMessages,
  addMessage: mockAddMessage,
}));
mock.module('@archon/core/conversations/chat-branch-api', () => ({
  checkChatBranchRequest: mockCheckChatBranchRequest,
  bindChatBranch: mockBindChatBranch,
}));

const { registerConversationRoutes } = await import('./api.conversations');

const dispatch = mock<OrchestratorDispatch>(async () => {
  calls.push('dispatch');
  return { accepted: true, status: 'started', turnId: 'turn-1' };
});

function makeApp(): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerConversationRoutes(app, {
    webAdapter: { setConversationDbId: () => undefined } as unknown as WebAdapter,
    dispatchToOrchestrator: dispatch,
  });
  return app;
}

async function post(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await makeApp().request('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  calls.length = 0;
  for (const m of [
    mockGetOrCreateConversation,
    mockSoftDeleteConversation,
    mockAddMessage,
    mockCheckChatBranchRequest,
    mockBindChatBranch,
    dispatch,
  ]) {
    m.mockClear();
  }
  mockCheckChatBranchRequest.mockImplementation(async () => null);
  mockBindChatBranch.mockImplementation(async () => {
    calls.push('bind');
    return bound;
  });
});

describe('POST /api/conversations with a branch', () => {
  test('creates the chat on the branch and names branch, worktree and head', async () => {
    const { status, json } = await post({
      codebaseId: 'cb-1',
      branch: 'feat/45-probe',
      fromBranch: 'main',
    });

    expect(status).toBe(200);
    expect(json).toMatchObject({
      conversationId: 'web-1',
      id: 'conv-uuid-1',
      branch: 'feat/45-probe',
      workingPath: '/wt/feat/45-probe',
      head: 'abc123',
    });
    expect(mockCheckChatBranchRequest.mock.calls[0]?.[1]).toEqual({
      branch: 'feat/45-probe',
      fromBranch: 'main',
    });
    expect(mockBindChatBranch.mock.calls[0]?.[0]).toMatchObject({ id: 'conv-uuid-1' });
    expect(mockBindChatBranch.mock.calls[0]?.[1]).toEqual({
      branch: 'feat/45-probe',
      fromBranch: 'main',
    });
    // The chat opens with where it works.
    expect(mockAddMessage.mock.calls[0]?.[2]).toBe(bound.ok ? bound.message : '');
  });

  test('a refusal before the chat exists is a 400 naming the reason, and makes no chat', async () => {
    mockCheckChatBranchRequest.mockImplementation(async () => 'недопустимое имя ветки «a..b»');

    const { status, json } = await post({ codebaseId: 'cb-1', branch: 'a..b' });

    expect(status).toBe(400);
    expect(String(json.error)).toContain('недопустимое имя ветки');
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
  });

  test('a refusal while binding is a 400, and the new chat is removed', async () => {
    mockBindChatBranch.mockImplementation(async () => ({
      ok: false,
      reason: 'ветку уже занимает чат "x" (c-2)',
    }));

    const { status, json } = await post({ codebaseId: 'cb-1', branch: 'feat/taken' });

    expect(status).toBe(400);
    expect(String(json.error)).toContain('ветку уже занимает чат');
    expect(mockSoftDeleteConversation).toHaveBeenCalledWith('conv-uuid-1');
  });

  test('a binding that throws is a 500, and the new chat is removed', async () => {
    mockBindChatBranch.mockImplementation(async () => {
      throw new Error('Рабочая ветка чата не создана: offline');
    });

    const { status } = await post({ codebaseId: 'cb-1', branch: 'feat/x' });

    expect(status).toBe(500);
    expect(mockSoftDeleteConversation).toHaveBeenCalledWith('conv-uuid-1');
  });

  test('with a message, the chat is on its branch before the message is dispatched', async () => {
    const { status } = await post({ codebaseId: 'cb-1', branch: 'feat/x', message: '/status' });

    expect(status).toBe(200);
    expect(calls.indexOf('bind')).toBeGreaterThan(-1);
    expect(calls.indexOf('bind')).toBeLessThan(calls.indexOf('dispatch'));
  });

  test.each([
    [{ branch: 'feat/x' }, 'codebaseId'],
    [{ codebaseId: 'cb-1', fromBranch: 'main' }, 'branch'],
    [{ codebaseId: 'cb-1', branch: '' }, 'branch'],
  ])('%j is refused (400, names %s)', async (body, field) => {
    const { status, json } = await post(body);

    expect(status).toBe(400);
    expect(String(json.error)).toContain(field);
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(mockBindChatBranch).not.toHaveBeenCalled();
  });

  test('without a branch, nothing about branches happens', async () => {
    const { status, json } = await post({ codebaseId: 'cb-1' });

    expect(status).toBe(200);
    expect(json).toEqual({ conversationId: 'web-1', id: 'conv-uuid-1' });
    expect(mockCheckChatBranchRequest).not.toHaveBeenCalled();
    expect(mockBindChatBranch).not.toHaveBeenCalled();
  });
});
