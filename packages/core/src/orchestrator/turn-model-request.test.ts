// @archon-test-isolated
/**
 * A chat turn runs with the chat's model tier and effort, and its answer says what it ran
 * with (chesswin-factory#46). Through `handleMessage`; the shared mocks live in
 * `../test/orchestrator-agent-harness`.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { buildAiProfile } from '@archon/workflows/model-validation';
import {
  makeConversation,
  makePlatform,
  mockGetOrCreateConversation,
  mockParseCommand,
  mockSendQuery,
  operator,
} from '../test/orchestrator-agent-harness';
import type { TurnInbox } from './turn-inbox';
import { handleMessage } from './orchestrator-agent';

const mockHandleModelCommand = mock(async (_id: string, _args: readonly string[]) => 'model set');
mock.module('../handlers/commands/model', () => ({ handleModelCommand: mockHandleModelCommand }));

const inbox: TurnInbox = {
  attach: () => (async function* (): AsyncGenerator<string> {})(),
  observe: async () => undefined,
  close: async () => undefined,
};

const builtIn = buildAiProfile('claude').aliases;

type SendCall = [string, string, Record<string, unknown> | undefined];

function requestOptions(): Record<string, unknown> {
  return mockSendQuery.mock.calls[0]?.[3] as unknown as Record<string, unknown>;
}

function answerMetadata(platform: ReturnType<typeof makePlatform>): unknown[] {
  const calls = (platform.sendMessage as ReturnType<typeof mock>).mock
    .calls as unknown as SendCall[];
  return calls.filter(call => call[1] === 'the answer').map(call => call[2]?.turnModel);
}

beforeEach(() => {
  mockSendQuery.mockReset();
  mockSendQuery.mockImplementation(async function* () {
    yield { type: 'agent_message_chunk', text: 'the answer' };
    yield { type: 'result', sessionId: 'session-1' };
  });
  mockGetOrCreateConversation.mockReset();
  mockGetOrCreateConversation.mockImplementation(() =>
    Promise.resolve(makeConversation({ ai_assistant_type: 'claude' }))
  );
});

describe('the turn model', () => {
  test('Сообщение с уровнем и усилием: tier small, effort low', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      actor: operator,
      chatTurn: { turnId: 'turn-a', inbox, turnModel: { tier: 'small', effort: 'low' } },
    });
    expect(requestOptions().model).toBe(builtIn.small?.model);
    expect(requestOptions().nodeConfig).toEqual({ effort: 'low' });
  });

  test('Новый чат: no choice — the request is the one without the feature', async () => {
    await handleMessage(makePlatform(), 'conv-1', 'Hello', { actor: operator });
    const before = requestOptions();
    mockSendQuery.mockClear();
    await handleMessage(makePlatform(), 'conv-1', 'Hello', {
      actor: operator,
      chatTurn: { turnId: 'turn-a', inbox },
    });
    const after = requestOptions();
    expect(after.model).toBe(before.model);
    expect(after.model).toBe(builtIn.large?.model);
    expect(after.nodeConfig).toEqual(before.nodeConfig);
  });

  test('Подпись ответа: the answer carries provider, model, tier and effort', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      actor: operator,
      chatTurn: { turnId: 'turn-a', inbox, turnModel: { tier: 'small', effort: 'high' } },
    });
    expect(answerMetadata(platform)).toEqual([
      { provider: 'claude', model: builtIn.small?.model, tier: 'small', effort: 'high' },
    ]);
  });

  test('a chat turn on the personal default still says what it ran with', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      actor: operator,
      chatTurn: { turnId: 'turn-a', inbox },
    });
    expect(answerMetadata(platform)).toEqual([
      { provider: 'claude', model: builtIn.large?.model, tier: 'large' },
    ]);
  });

  test('a turn outside the queue (a workflow, a command) is not captioned', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', { actor: operator });
    expect(answerMetadata(platform)).toEqual([undefined]);
  });
});

describe('/model', () => {
  test('Выбор из Telegram: /model small low sets the chat choice, without a turn', async () => {
    mockParseCommand.mockImplementationOnce(() => ({ command: 'model', args: ['small', 'low'] }));
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/model small low', { actor: operator });
    expect(mockHandleModelCommand).toHaveBeenCalledWith(makeConversation().id, ['small', 'low']);
    expect(mockSendQuery).not.toHaveBeenCalled();
    const calls = (platform.sendMessage as ReturnType<typeof mock>).mock
      .calls as unknown as SendCall[];
    expect(calls.map(call => call[1])).toContain('model set');
  });
});
