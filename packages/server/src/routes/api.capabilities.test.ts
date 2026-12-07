// @archon-test-isolated
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { CapabilityTarget, ChatSessionView } from '@archon/core/chat-capabilities';
import type { Codebase, Conversation } from '@archon/core/types';
import { validationErrorHook } from './openapi-defaults';

const realAuth = { ...(await import('../auth')) };
const realUsers = { ...(await import('@archon/core/db/users')) };
const realConversations = { ...(await import('@archon/core/db/conversations')) };
const realWorkflows = { ...(await import('@archon/core/db/workflows')) };
const realCodebases = { ...(await import('@archon/core/db/codebases')) };

let ownershipEnforced = false;
mock.module('../auth', () => ({
  ...realAuth,
  getAuth: () => null,
  isWebAuthEnabled: () => false,
  isApiGateEnabled: () => false,
  isConversationOwnershipEnforced: () => ownershipEnforced,
}));

mock.module('@archon/core/db/users', () => ({
  ...realUsers,
  findOrCreateUserByPlatformIdentity: async (_platform: string, platformUserId: string) => ({
    id: `user-${platformUserId}`,
    display_name: null,
    email: null,
    role: 'admin' as const,
    created_at: new Date(),
    updated_at: new Date(),
  }),
}));

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-db-1',
    platform_type: 'web',
    platform_conversation_id: 'web-1',
    codebase_id: 'cb-streti',
    cwd: null,
    isolation_env_id: null,
    ai_assistant_type: 'claude',
    title: 'streti chat',
    user_id: 'user-alice',
    hidden: false,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    deleted_at: null,
    last_activity_at: null,
    ...overrides,
  } as Conversation;
}

let rows: Conversation[] = [];
mock.module('@archon/core/db/conversations', () => ({
  ...realConversations,
  findConversationByPlatformId: async (platformId: string) =>
    rows.find(r => r.platform_conversation_id === platformId) ?? null,
}));
mock.module('@archon/core/db/workflows', () => ({
  ...realWorkflows,
  isRunTranscriptConversation: async () => false,
}));

const streti = { id: 'cb-streti', name: 'streti', default_cwd: '/ws/streti/source' } as Codebase;
mock.module('@archon/core/db/codebases', () => ({
  ...realCodebases,
  getCodebase: async (id: string) => (id === streti.id ? streti : null),
}));

function view(cwd: string, overrides: Partial<ChatSessionView> = {}): ChatSessionView {
  return {
    cwd,
    provider: 'claude',
    described: true,
    checkedAt: '2026-12-07T10:00:00.000Z',
    commands: [
      { name: 'skill', description: 'Skills', argumentHint: '[name]', source: 'engine' },
      {
        name: 'prepare-task',
        description: 'Prepare a factory task',
        argumentHint: '<issue>',
        source: 'project',
      },
    ],
    mcpServers: [
      { name: 'grafana', scope: 'factory', status: 'connected', toolCount: 12 },
      { name: 'db', scope: 'project', status: 'failed', error: 'refused', toolCount: 0 },
    ],
    ...overrides,
  };
}

const target = (cwd: string, userId: string | undefined): CapabilityTarget => ({
  cwd,
  provider: 'claude',
  userId,
  request: {},
});
const mockChatTarget = mock(async (c: Conversation, userId: string | undefined) =>
  target(c.cwd ?? '/ws/streti/source', userId)
);
const mockProjectTarget = mock(async (c: Codebase | null, userId: string | undefined) =>
  target(c?.default_cwd ?? '/ws', userId)
);
const mockDescribeTarget = mock(async (t: CapabilityTarget, _refresh?: boolean) => view(t.cwd));
mock.module('@archon/core/chat-capabilities', () => ({
  chatTarget: mockChatTarget,
  projectTarget: mockProjectTarget,
  describeTarget: mockDescribeTarget,
}));

const { registerCapabilityRoutes } = await import('./api.capabilities');

function app(): OpenAPIHono {
  const hono = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerCapabilityRoutes(hono);
  return hono;
}

const as = (user?: string): RequestInit => ({
  headers: user !== undefined ? { 'X-Archon-User': user } : {},
});

beforeEach(() => {
  ownershipEnforced = false;
  rows = [conversation()];
  mockChatTarget.mockClear();
  mockProjectTarget.mockClear();
  mockDescribeTarget.mockClear();
});

describe('GET /api/conversations/{id}/commands', () => {
  test('the chat’s commands with their source and the session they came from', async () => {
    const res = await app().request('/api/conversations/web-1/commands');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      cwd: '/ws/streti/source',
      provider: 'claude',
      described: true,
      checkedAt: '2026-12-07T10:00:00.000Z',
      commands: view('').commands,
    });
    expect(mockDescribeTarget.mock.calls[0]?.[1]).toBe(false);
  });

  test('refresh=1 asks the session again', async () => {
    await app().request('/api/conversations/web-1/commands?refresh=1');
    expect(mockDescribeTarget.mock.calls[0]?.[1]).toBe(true);
  });

  test('a chat that does not exist is 404', async () => {
    const res = await app().request('/api/conversations/web-nope/commands');
    expect(res.status).toBe(404);
    expect(mockDescribeTarget).not.toHaveBeenCalled();
  });

  test('someone else’s chat is 404 where chats are private, and its session is never started', async () => {
    ownershipEnforced = true;
    const res = await app().request('/api/conversations/web-1/commands', as('bob'));
    expect(res.status).toBe(404);
    expect(mockDescribeTarget).not.toHaveBeenCalled();
  });

  test('the owner’s session runs as the owner', async () => {
    ownershipEnforced = true;
    const res = await app().request('/api/conversations/web-1/commands', as('alice'));
    expect(res.status).toBe(200);
    expect(mockChatTarget.mock.calls[0]?.[1]).toBe('user-alice');
  });
});

describe('GET /api/chat-commands', () => {
  test('a new chat of a project', async () => {
    const res = await app().request('/api/chat-commands?codebaseId=cb-streti');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { cwd: string }).cwd).toBe('/ws/streti/source');
  });

  test('a new chat with no project', async () => {
    const res = await app().request('/api/chat-commands');
    expect(res.status).toBe(200);
    expect(mockProjectTarget.mock.calls[0]?.[0]).toBeNull();
  });

  test('an unknown project is 404', async () => {
    expect((await app().request('/api/chat-commands?codebaseId=nope')).status).toBe(404);
  });
});

describe('GET /api/mcp-servers', () => {
  test('without a project: only the factory’s servers', async () => {
    const res = await app().request('/api/mcp-servers');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      factory: { servers: { name: string }[]; checkedAt: string };
      project: unknown;
    };
    expect(body.project).toBeNull();
    expect(body.factory.servers.map(s => s.name)).toEqual(['grafana']);
    expect(body.factory.checkedAt).toBe('2026-12-07T10:00:00.000Z');
    expect(mockProjectTarget.mock.calls[0]?.[0]).toBeNull();
  });

  test('with codebaseId: the project’s session, every scope, with error text', async () => {
    const res = await app().request('/api/mcp-servers?codebaseId=cb-streti');
    const body = (await res.json()) as {
      project: { cwd: string; servers: Record<string, unknown>[] };
    };
    expect(body.project.cwd).toBe('/ws/streti/source');
    expect(body.project.servers).toEqual([
      { name: 'grafana', scope: 'factory', status: 'connected', toolCount: 12 },
      { name: 'db', scope: 'project', status: 'failed', error: 'refused', toolCount: 0 },
    ]);
  });

  test('with conversationId: that chat’s session, in its worktree', async () => {
    rows = [conversation({ cwd: '/ws/streti/worktrees/chat-1' })];
    const res = await app().request('/api/mcp-servers?conversationId=web-1');
    const body = (await res.json()) as { project: { cwd: string } };
    expect(body.project.cwd).toBe('/ws/streti/worktrees/chat-1');
  });

  test('refresh=1 asks every session again', async () => {
    await app().request('/api/mcp-servers?codebaseId=cb-streti&refresh=1');
    expect(mockDescribeTarget.mock.calls.map(call => call[1])).toEqual([true, true]);
  });

  test('someone else’s chat is 404', async () => {
    ownershipEnforced = true;
    const res = await app().request('/api/mcp-servers?conversationId=web-1', as('bob'));
    expect(res.status).toBe(404);
    expect(mockDescribeTarget).not.toHaveBeenCalled();
  });

  test('an unknown project is 404', async () => {
    expect((await app().request('/api/mcp-servers?codebaseId=nope')).status).toBe(404);
  });
});
