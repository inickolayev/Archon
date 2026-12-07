// @archon-test-isolated
/**
 * `handleMessage` and the tools a chat drives other chats with (chesswin-factory#47): the
 * turn asks for them with its chat, its person and the server's operations, and hands them to
 * a provider with in-process tools next to `manage_run` and the rest. Which turns get them is
 * covered in `conversations/chat-delegation-turn.test.ts`. Shared mocks:
 * `../test/orchestrator-agent-harness`.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { NativeTool } from '@archon/providers/types';
import {
  DEFAULT_PROVIDER_CAPS,
  makeConfig,
  makeConversation,
  makePlatform,
  mockChatDelegationTools,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockListCodebases,
  mockLoadConfig,
  mockSendQuery,
} from '../test/orchestrator-agent-harness';
import type { ChatOperations } from '../conversations/chat-delegation';
import { handleMessage } from './orchestrator-agent';

const person = { kind: 'user' as const, userId: 'user-1' };
const operations = { send: async () => ({}) } as unknown as ChatOperations;
const sendTool: NativeTool = {
  name: 'send_message',
  description: 'test',
  inputSchema: { properties: {}, required: [] },
  handler: async () => '{}',
};

async function capsMock() {
  const providers = await import('@archon/providers');
  return providers.getProviderCapabilities as ReturnType<typeof mock>;
}

beforeEach(async () => {
  mockGetOrCreateConversation.mockReset();
  mockGetOrCreateConversation.mockImplementation(() =>
    Promise.resolve(makeConversation({ id: 'conv-db-id', platform_conversation_id: 'conv-1' }))
  );
  mockListCodebases.mockReset();
  mockListCodebases.mockImplementation(() => Promise.resolve([]));
  mockGetCodebase.mockReset();
  mockGetCodebase.mockImplementation(() => Promise.resolve(null));
  mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
  mockSendQuery.mockReset();
  mockSendQuery.mockImplementation(async function* () {
    yield { type: 'result', sessionId: 'session-1' };
  });
  mockChatDelegationTools.mockReset();
  mockChatDelegationTools.mockImplementation(async () => [sendTool]);
});

afterEach(async () => {
  (await capsMock()).mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
});

function toolNames(): string[] {
  const requestOptions = mockSendQuery.mock.calls[0]?.[3] as { nativeTools?: NativeTool[] };
  return (requestOptions.nativeTools ?? []).map(tool => tool.name);
}

describe('a chat turn with in-process tools', () => {
  test('asks for the chat tools with its chat, person and operations, and passes them on', async () => {
    (await capsMock()).mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: true });
    await handleMessage(makePlatform(), 'conv-1', 'заведи чат', {
      actor: person,
      chatOperations: operations,
    });

    expect(mockChatDelegationTools).toHaveBeenCalledTimes(1);
    const [turn] = mockChatDelegationTools.mock.calls[0] as unknown as [
      { conversation: { id: string }; actor: unknown; operations: unknown },
    ];
    expect(turn.conversation.id).toBe('conv-db-id');
    expect(turn.actor).toEqual(person);
    expect(turn.operations).toBe(operations);
    expect(toolNames()).toContain('send_message');
    expect(toolNames()).toContain('invoke_workflow');
  });
});

describe('a provider without in-process tools', () => {
  test('gets no chat tools and the depth is not even read', async () => {
    await handleMessage(makePlatform(), 'conv-1', 'заведи чат', {
      actor: person,
      chatOperations: operations,
    });
    expect(mockChatDelegationTools).not.toHaveBeenCalled();
    expect(toolNames()).toEqual([]);
  });
});
