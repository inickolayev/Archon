import { describe, expect, test } from 'bun:test';
import type {
  McpServerStatus,
  Options,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type { ChatSessionCapabilities } from '@archon/provider-contract';
import {
  describeClaudeSession,
  observeSessionCapabilities,
  readSessionCapabilities,
  type CapabilityQuery,
} from './describe-session';

const prepareTask: SlashCommand = {
  name: 'prepare-task',
  description: 'Prepare a factory task',
  argumentHint: '<issue number>',
};
const compact: SlashCommand = {
  name: 'compact',
  description: 'Clear history but keep a summary',
  argumentHint: '',
  builtin: true,
  aliases: ['squash'],
};

const grafana: McpServerStatus = {
  name: 'grafana',
  status: 'connected',
  scope: 'user',
  source: 'user',
  tools: [{ name: 'query' }, { name: 'search' }],
};
const brokenDb: McpServerStatus = {
  name: 'chesswin-db-dev',
  status: 'failed',
  error: 'connect ECONNREFUSED',
  source: 'project',
};

function initResponse(commands: SlashCommand[] | undefined): SDKControlInitializeResponse {
  return { commands } as unknown as SDKControlInitializeResponse;
}

interface FakeQueryLog {
  prompts: SDKUserMessage[];
  closed: boolean;
  options?: Options;
}

function fakeQuery(
  init: SDKControlInitializeResponse,
  statuses: McpServerStatus[] | undefined,
  log: FakeQueryLog
): (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => CapabilityQuery {
  return ({ prompt, options }) => {
    log.options = options;
    // Drain the input in the background: a message here would mean a model call.
    void (async (): Promise<void> => {
      for await (const message of prompt) log.prompts.push(message);
    })();
    return {
      initializationResult: async () => init,
      mcpServerStatus: async () => statuses as McpServerStatus[],
      close: () => {
        log.closed = true;
      },
    };
  };
}

describe('readSessionCapabilities', () => {
  test('commands, skills and MCP servers come from the session itself', async () => {
    const capabilities = await readSessionCapabilities({
      initializationResult: async () => initResponse([prepareTask, compact]),
      mcpServerStatus: async () => [grafana, brokenDb],
    });
    expect(capabilities).toEqual({
      commands: [
        {
          name: 'prepare-task',
          description: 'Prepare a factory task',
          argumentHint: '<issue number>',
          builtin: false,
          aliases: [],
        },
        {
          name: 'compact',
          description: 'Clear history but keep a summary',
          argumentHint: '',
          builtin: true,
          aliases: ['squash'],
        },
      ],
      mcpServers: [
        { name: 'grafana', status: 'connected', source: 'user', toolCount: 2 },
        {
          name: 'chesswin-db-dev',
          status: 'failed',
          error: 'connect ECONNREFUSED',
          source: 'project',
          toolCount: 0,
        },
      ],
    } satisfies ChatSessionCapabilities);
  });

  test('a field the SDK left out is an empty list, not an error', async () => {
    const capabilities = await readSessionCapabilities({
      initializationResult: async () => initResponse(undefined),
      mcpServerStatus: async () => undefined as unknown as McpServerStatus[],
    });
    expect(capabilities).toEqual({ commands: [], mcpServers: [] });
  });

  test('needs-auth is spelled as the provider events spell it', async () => {
    const capabilities = await readSessionCapabilities({
      initializationResult: async () => initResponse([]),
      mcpServerStatus: async () => [{ name: 'linear', status: 'needs-auth' }],
    });
    expect(capabilities.mcpServers).toEqual([
      { name: 'linear', status: 'needs_auth', toolCount: 0 },
    ]);
  });
});

describe('describeClaudeSession', () => {
  test('reads the session without sending a user message, then closes the query', async () => {
    const log: FakeQueryLog = { prompts: [], closed: false };
    const options = { cwd: '/repo' } as Options;
    const capabilities = await describeClaudeSession(options, new AbortController(), {
      query: fakeQuery(initResponse([prepareTask]), [grafana], log),
      timeoutMs: 1000,
    });
    expect(capabilities.commands.map(c => c.name)).toEqual(['prepare-task']);
    expect(capabilities.mcpServers.map(s => s.name)).toEqual(['grafana']);
    expect(log.options).toBe(options);
    expect(log.closed).toBe(true);
    await Bun.sleep(0);
    expect(log.prompts).toEqual([]);
  });

  test('a session that never initializes fails within the deadline and is closed', async () => {
    const log: FakeQueryLog = { prompts: [], closed: false };
    const controller = new AbortController();
    const hanging = (): CapabilityQuery => ({
      initializationResult: () => new Promise<SDKControlInitializeResponse>(() => undefined),
      mcpServerStatus: async () => [],
      close: () => {
        log.closed = true;
      },
    });
    await expect(
      describeClaudeSession({ cwd: '/repo' } as Options, controller, {
        query: hanging,
        timeoutMs: 5,
      })
    ).rejects.toThrow(/did not initialize/);
    expect(controller.signal.aborted).toBe(true);
    expect(log.closed).toBe(true);
  });
});

describe('observeSessionCapabilities', () => {
  async function* frames(messages: SDKMessage[]): AsyncGenerator<SDKMessage> {
    for (const message of messages) {
      await Bun.sleep(1);
      yield message;
    }
  }

  test('a live turn reports what its session can do, and again when the commands change', async () => {
    const seen: ChatSessionCapabilities[] = [];
    const changed = {
      type: 'system',
      subtype: 'commands_changed',
      commands: [prepareTask, { name: 'deploy', description: 'Deploy', argumentHint: '' }],
      uuid: 'u',
      session_id: 's',
    } as unknown as SDKMessage;
    const other = { type: 'system', subtype: 'status', status: null } as unknown as SDKMessage;
    const passed: SDKMessage[] = [];
    for await (const message of observeSessionCapabilities(
      frames([other, changed]),
      {
        initializationResult: async () => initResponse([prepareTask]),
        mcpServerStatus: async () => [grafana],
      },
      capabilities => seen.push(capabilities)
    )) {
      passed.push(message);
    }
    expect(passed).toEqual([other, changed]);
    expect(seen.map(c => c.commands.map(command => command.name))).toEqual([
      ['prepare-task'],
      ['prepare-task', 'deploy'],
    ]);
    expect(seen[1]?.mcpServers.map(s => s.name)).toEqual(['grafana']);
  });

  test('a session that cannot be read does not break the turn', async () => {
    const seen: ChatSessionCapabilities[] = [];
    const passed: SDKMessage[] = [];
    const message = { type: 'system', subtype: 'status' } as unknown as SDKMessage;
    for await (const event of observeSessionCapabilities(
      frames([message]),
      {
        initializationResult: async () => {
          throw new Error('closed');
        },
        mcpServerStatus: async () => [],
      },
      capabilities => seen.push(capabilities)
    )) {
      passed.push(event);
    }
    expect(passed).toEqual([message]);
    expect(seen).toEqual([]);
  });
});
