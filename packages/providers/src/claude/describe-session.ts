/**
 * What a Claude Code session offers — its slash commands and skills, and its MCP servers —
 * read from the session itself (chesswin-factory#48).
 *
 * The probe opens a query in streaming-input mode and never feeds it a message: the CLI
 * initializes (loads settings, skills, plugins, connects MCP servers) and answers the
 * control requests, but no turn starts, so no model is called. A live turn reports the same
 * through `observeSessionCapabilities`, so a cache fed by both always holds what the last
 * session saw.
 */
import type {
  McpServerStatus,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  ChatSessionCapabilities,
  SessionCommand,
  SessionMcpServer,
} from '@archon/provider-contract';
import { createLogger } from '@archon/paths';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude');
  return cachedLog;
}

/** The part of the SDK's `Query` the probe reads. */
export type CapabilityQuery = Pick<Query, 'initializationResult' | 'mcpServerStatus' | 'close'>;

type CapabilitySource = Pick<Query, 'initializationResult' | 'mcpServerStatus'>;

function toSessionCommands(commands: readonly SlashCommand[] | undefined): SessionCommand[] {
  return (commands ?? []).map(command => ({
    name: command.name,
    description: command.description ?? '',
    argumentHint: command.argumentHint ?? '',
    builtin: command.builtin === true,
    aliases: command.aliases ?? [],
  }));
}

function toSessionMcpServers(statuses: readonly McpServerStatus[] | undefined): SessionMcpServer[] {
  return (statuses ?? []).map(server => {
    const entry: SessionMcpServer = {
      name: server.name,
      status: server.status === 'needs-auth' ? 'needs_auth' : server.status,
      toolCount: server.tools?.length ?? 0,
    };
    if (server.error !== undefined) entry.error = server.error;
    const source = server.source ?? server.scope;
    if (source !== undefined) entry.source = source;
    return entry;
  });
}

/** Commands from the initialize answer, MCP servers from a status request on the same session. */
export async function readSessionCapabilities(
  session: CapabilitySource
): Promise<ChatSessionCapabilities> {
  const init = await session.initializationResult();
  const statuses = await session.mcpServerStatus();
  return {
    commands: toSessionCommands(init.commands),
    mcpServers: toSessionMcpServers(statuses),
  };
}

/** A streaming input that yields nothing until it is closed. */
function idleInput(): { messages: AsyncGenerator<SDKUserMessage>; close: () => void } {
  const closed = Promise.withResolvers<void>();
  async function* messages(): AsyncGenerator<SDKUserMessage> {
    await closed.promise;
  }
  return { messages: messages(), close: () => closed.resolve() };
}

export interface DescribeSessionDeps {
  query: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => CapabilityQuery;
  /** How long the CLI may take to initialize; MCP connects count against it. */
  timeoutMs: number;
}

/**
 * Probe a session built from `options` and close it. `options.abortController` must be
 * `controller`: a probe that misses its deadline aborts it, which ends the CLI process.
 */
export async function describeClaudeSession(
  options: Options,
  controller: AbortController,
  deps: DescribeSessionDeps
): Promise<ChatSessionCapabilities> {
  const input = idleInput();
  const session = deps.query({ prompt: input.messages, options });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readSessionCapabilities(session),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              `Claude Code session in ${options.cwd ?? '(no cwd)'} did not initialize within ` +
                `${String(deps.timeoutMs)}ms`
            )
          );
        }, deps.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    input.close();
    session.close();
  }
}

/**
 * Pass a live turn's SDK messages through unchanged, reporting what its session offers:
 * once from the initialize answer, and again on every `system/commands_changed` push (skills
 * found while the agent works). A session that cannot be read is logged, never fatal: the
 * turn is what matters, the report is a by-product.
 */
export async function* observeSessionCapabilities(
  events: AsyncIterable<SDKMessage>,
  session: CapabilitySource,
  report: (capabilities: ChatSessionCapabilities) => void
): AsyncGenerator<SDKMessage> {
  let latest: ChatSessionCapabilities | undefined;
  void readSessionCapabilities(session).then(
    capabilities => {
      latest = capabilities;
      report(capabilities);
    },
    (error: unknown) => {
      getLog().warn({ err: error as Error }, 'claude.session_capabilities_read_failed');
    }
  );
  for await (const event of events) {
    if (latest !== undefined && event.type === 'system' && event.subtype === 'commands_changed') {
      latest = { ...latest, commands: toSessionCommands(event.commands) };
      report(latest);
    }
    yield event;
  }
}
