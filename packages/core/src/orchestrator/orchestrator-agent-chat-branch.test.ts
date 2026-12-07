// @archon-test-isolated
/**
 * `handleMessage` and a chat's working branch (chesswin-factory#45): the branch is made
 * before the turn picks its cwd, and pushed when the turn ends — after a failed or stopped
 * turn too. The branch's own behaviour is covered in `conversations/chat-branch*.test.ts`;
 * here only the two calls and when they happen. Shared mocks: `../test/orchestrator-agent-harness`.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  makeCodebaseForSync,
  makeConfig,
  makeConversation,
  makePlatform,
  mockEnsureChatBranch,
  mockExistsSync,
  mockFinishChatBranchTurn,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockListCodebases,
  mockLoadConfig,
  mockParseCommand,
  mockSendQuery,
  operator,
} from '../test/orchestrator-agent-harness';
import { handleMessage } from './orchestrator-agent';
import { stopTurn, isTurnRunning } from './turn-control';
import type { Conversation } from '../types';

const codebase = makeCodebaseForSync();
const onBranch = makeConversation({
  id: 'conv-db-id',
  platform_conversation_id: 'conv-1',
  codebase_id: codebase.id,
  isolation_env_id: 'env-1',
  cwd: '/repos/test-repo/.worktrees/chat/conv-db-',
});

beforeEach(() => {
  mockGetOrCreateConversation.mockReset();
  mockGetOrCreateConversation.mockImplementation(() =>
    Promise.resolve(
      makeConversation({
        id: 'conv-db-id',
        platform_conversation_id: 'conv-1',
        codebase_id: codebase.id,
      })
    )
  );
  mockListCodebases.mockReset();
  mockListCodebases.mockImplementation(() => Promise.resolve([codebase]));
  mockGetCodebase.mockReset();
  mockGetCodebase.mockImplementation(() => Promise.resolve(codebase));
  mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
  mockExistsSync.mockImplementation(() => true);
  mockEnsureChatBranch.mockReset();
  mockEnsureChatBranch.mockImplementation(async () => onBranch);
  mockFinishChatBranchTurn.mockReset();
  mockFinishChatBranchTurn.mockImplementation(async () => undefined);
  mockSendQuery.mockReset();
  mockSendQuery.mockImplementation(async function* () {
    yield { type: 'agent_message_chunk', text: 'done' };
    yield { type: 'result', sessionId: 'session-1' };
  });
});

function sentTexts(platform: ReturnType<typeof makePlatform>): string[] {
  return platform.sendMessage.mock.calls.map(c => c[1]);
}

function finishedWith(): Conversation | undefined {
  expect(mockFinishChatBranchTurn).toHaveBeenCalledTimes(1);
  return (mockFinishChatBranchTurn.mock.calls as unknown[][])[0]?.[2] as Conversation | undefined;
}

describe('a chat turn on a working branch', () => {
  test('runs in the branch worktree and pushes after the answer', async () => {
    const platform = makePlatform();
    mockFinishChatBranchTurn.mockImplementation(async () => {
      // The answer is out before the branch line.
      expect(sentTexts(platform)).toContain('done');
    });

    await handleMessage(platform, 'conv-1', 'hello', { actor: operator });

    expect(mockSendQuery.mock.calls[0]?.[1]).toBe(onBranch.cwd as string);
    expect(finishedWith()).toEqual(onBranch);
  });

  test('pushes after a turn that failed', async () => {
    const platform = makePlatform();
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'half' };
      throw new Error('provider crashed');
    });

    await handleMessage(platform, 'conv-1', 'hello', { actor: operator });

    expect(finishedWith()).toEqual(onBranch);
  });

  test('pushes after a turn the operator stopped', async () => {
    const platform = makePlatform();
    mockSendQuery.mockImplementation(async function* (_p, _cwd, _s, requestOptions) {
      yield { type: 'agent_message_chunk', text: 'working' };
      await new Promise<never>((_resolve, reject) => {
        const signal = requestOptions?.abortSignal;
        if (signal?.aborted === true) reject(new Error('Query aborted'));
        signal?.addEventListener('abort', () => reject(new Error('Query aborted')), {
          once: true,
        });
      });
    });

    const turn = handleMessage(platform, 'conv-1', 'go', { actor: operator });
    for (let tick = 0; tick < 2000 && !isTurnRunning('conv-1'); tick++) await Promise.resolve();
    expect(stopTurn('conv-1')).toBe(true);
    await turn;

    expect(finishedWith()).toEqual(onBranch);
  });

  test('a branch that cannot be made fails the turn before the provider, and pushes nothing', async () => {
    const platform = makePlatform();
    mockEnsureChatBranch.mockImplementation(async () => {
      throw new Error('Рабочая ветка чата не создана: offline');
    });

    await handleMessage(platform, 'conv-1', 'hello', { actor: operator });

    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(mockFinishChatBranchTurn).not.toHaveBeenCalled();
  });

  test('a command turn neither makes nor pushes a branch', async () => {
    const platform = makePlatform();

    await handleMessage(platform, 'conv-1', '/status', { actor: operator });

    expect(mockEnsureChatBranch).not.toHaveBeenCalled();
    expect(mockFinishChatBranchTurn).not.toHaveBeenCalled();
  });

  test('/branch is answered by the command handler, without the model', async () => {
    const platform = makePlatform();
    mockHandleCommand.mockClear();
    mockParseCommand.mockImplementationOnce(() => ({
      command: 'branch',
      args: ['feat/45-x', '--from', 'main'],
    }));

    await handleMessage(platform, 'conv-1', '/branch feat/45-x --from main', { actor: operator });

    expect(mockHandleCommand).toHaveBeenCalledTimes(1);
    expect(mockHandleCommand.mock.calls[0]?.[1]).toBe('/branch feat/45-x --from main');
    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(mockEnsureChatBranch).not.toHaveBeenCalled();
  });
});
