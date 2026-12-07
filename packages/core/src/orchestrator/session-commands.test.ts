// @archon-test-isolated
/**
 * ChessWin (chesswin-factory#48): what a chat does with a message that starts with `/`.
 * `/<skill or command of this chat>` reaches the provider unwrapped so the runtime runs it;
 * anything else starting with `/` is a plain turn as before; `/skill` and `/mcp` answer from
 * the session's own report without a turn.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as providers from '@archon/providers';
import type { DescribeSessionRequest, ChatSessionCapabilities } from '@archon/providers/types';
import {
  makeCodebaseForSync,
  makeConversation,
  makePlatform,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockListCodebases,
  mockParseCommand,
  mockSendQuery,
  operator,
} from '../test/orchestrator-agent-harness';
import { parseSlashCommand } from '../utils/command-args';
import { handleMessage } from './orchestrator-agent';
import { clearChatCapabilityCache } from '../chat-capabilities/service';

const session: ChatSessionCapabilities = {
  commands: [
    {
      name: 'prepare-task',
      description: 'Prepare a factory task',
      argumentHint: '<issue number>',
      builtin: false,
      aliases: [],
    },
    { name: 'compact', description: 'Compact', argumentHint: '', builtin: true, aliases: [] },
  ],
  mcpServers: [
    {
      name: 'chesswin-db-dev',
      status: 'failed',
      error: 'connect ECONNREFUSED',
      source: 'project',
      toolCount: 0,
    },
    { name: 'grafana', status: 'connected', source: 'user', toolCount: 12 },
  ],
};

const mockDescribeSession = mock((_request: DescribeSessionRequest) => Promise.resolve(session));
const getAgentProvider = providers.getAgentProvider as unknown as ReturnType<typeof mock>;

function sentPrompt(): string {
  expect(mockSendQuery).toHaveBeenCalledTimes(1);
  return mockSendQuery.mock.calls[0]?.[0] as string;
}

function replies(platform: ReturnType<typeof makePlatform>): string[] {
  return platform.sendMessage.mock.calls.map(call => call[1] as string);
}

describe('a slash message in chat', () => {
  beforeEach(() => {
    clearChatCapabilityCache();
    mockSendQuery.mockClear();
    mockDescribeSession.mockClear();
    mockParseCommand.mockImplementation(text => parseSlashCommand(text));
    const codebase = makeCodebaseForSync();
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ codebase_id: codebase.id }))
    );
    mockGetCodebase.mockImplementation(() => Promise.resolve(codebase));
    mockListCodebases.mockImplementation(() => Promise.resolve([codebase]));
    getAgentProvider.mockImplementation(() => ({
      sendQuery: mockSendQuery,
      getType: () => 'claude',
      getCapabilities: () => ({}),
      describeSession: mockDescribeSession,
    }));
  });

  afterEach(() => {
    getAgentProvider.mockImplementation(() => ({
      sendQuery: mockSendQuery,
      getType: () => 'claude',
      getCapabilities: () => ({}),
    }));
  });

  test('a skill of this chat reaches the provider as the command itself', async () => {
    await handleMessage(makePlatform(), 'conv-1', '/prepare-task 12', { actor: operator });
    expect(sentPrompt()).toBe('/prepare-task 12');
    expect(mockDescribeSession).toHaveBeenCalledTimes(1);
    expect(mockDescribeSession.mock.calls[0]?.[0].cwd).toBe('/repos/test-repo');
  });

  test('context the turn carries goes after the command', async () => {
    await handleMessage(makePlatform(), 'conv-1', '/prepare-task 12', {
      actor: operator,
      issueContext: 'Issue #12: login breaks',
    });
    const prompt = sentPrompt();
    expect(prompt.startsWith('/prepare-task 12\n')).toBe(true);
    expect(prompt).toContain('Issue #12: login breaks');
  });

  test('a misspelt name is a plain turn, wrapped as before', async () => {
    await handleMessage(makePlatform(), 'conv-1', '/prepare-tsk 12', { actor: operator });
    const prompt = sentPrompt();
    expect(prompt.startsWith('/')).toBe(false);
    expect(prompt).toContain('## User Message\n\n/prepare-tsk 12');
  });

  test('a path is a plain turn and asks the session nothing', async () => {
    await handleMessage(makePlatform(), 'conv-1', '/opt/app/log.txt почему тут ошибка', {
      actor: operator,
    });
    expect(sentPrompt()).toContain('## User Message\n\n/opt/app/log.txt почему тут ошибка');
    expect(mockDescribeSession).not.toHaveBeenCalled();
  });

  test('a session that does not answer in time leaves the message a plain turn', async () => {
    mockDescribeSession.mockImplementationOnce(
      () => new Promise<ChatSessionCapabilities>(() => {})
    );
    const started = Date.now();
    await handleMessage(makePlatform(), 'conv-1', '/prepare-task 12', { actor: operator });
    // The probe may take a minute; the message waits a few seconds at most.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(sentPrompt()).toContain('## User Message\n\n/prepare-task 12');
  }, 10_000);

  test('a session that failed is not asked again for the next slash message', async () => {
    mockDescribeSession.mockImplementation(() => Promise.reject(new Error('mcp: spawn ENOENT')));
    await handleMessage(makePlatform(), 'conv-1', '/prepare-task 12', { actor: operator });
    await handleMessage(makePlatform(), 'conv-1', '/prepare-task 13', { actor: operator });
    expect(mockDescribeSession).toHaveBeenCalledTimes(1);
    expect(mockSendQuery).toHaveBeenCalledTimes(2);
    mockDescribeSession.mockImplementation(() => Promise.resolve(session));
  });

  test('/skill lists the chat’s skills with their source, without a turn', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/skill', { actor: operator });
    expect(mockSendQuery).not.toHaveBeenCalled();
    const [answer] = replies(platform);
    expect(answer).toContain('/prepare-task');
    expect(answer).toMatch(/prepare-task[^\n]*\n?[^\n]*/);
    expect(answer).toContain('/skill');
  });

  test('/mcp lists the chat’s MCP servers with scope and state, without a turn', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/mcp', { actor: operator });
    expect(mockSendQuery).not.toHaveBeenCalled();
    const [answer] = replies(platform);
    expect(answer).toContain('chesswin-db-dev');
    expect(answer).toContain('connect ECONNREFUSED');
    expect(answer).toContain('grafana');
  });

  test('a turn reports what its session saw, so the next read asks nothing', async () => {
    mockSendQuery.mockImplementationOnce(async function* (_prompt, _cwd, _resume, options) {
      options?.onSessionCapabilities?.({
        ...session,
        commands: [...session.commands, { ...session.commands[0]!, name: 'deploy' }],
      });
      yield { type: 'result', sessionId: 'session-1' };
    });
    await handleMessage(makePlatform(), 'conv-1', 'hello', { actor: operator });
    mockSendQuery.mockClear();
    await handleMessage(makePlatform(), 'conv-1', '/deploy now', { actor: operator });
    expect(sentPrompt()).toBe('/deploy now');
    expect(mockDescribeSession).not.toHaveBeenCalled();
  });
});
