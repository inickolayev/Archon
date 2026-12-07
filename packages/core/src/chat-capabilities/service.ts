/**
 * What a chat can run with `/` and which MCP servers it connects, as one view for the
 * orchestrator (`/skill`, `/mcp`, `/<skill>`), the REST API and the factory's MCP tools
 * (chesswin-factory#48). The session reports it (`describeSession`), never a directory walk;
 * the engine only adds where each command comes from.
 */
import type { DescribeSessionRequest, ChatSessionCapabilities } from '@archon/providers/types';
import { ensureArchonWorkspacesPath } from '@archon/paths';
import { NoDefaultProviderError } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { buildAiProfile } from '@archon/workflows/model-validation';
import type { Codebase, Conversation } from '../types';
import type { MergedConfig } from '../config/config-types';
import * as codebaseDb from '../db/codebases';
import { getCodebaseEnvVars } from '../db/env-vars';
import { loadConfig } from '../config/config-loader';
import { isPerUserProviderKeysEnabled } from '../credentials/config';
import type { UserAiPrefs } from '../db/user-ai-prefs-store';
import {
  resolveChatModelRequest,
  resolveUserAiPrefsForChat,
  resolveUserProviderEnvForChat,
} from '../orchestrator/chat-request';
import { getAgentProvider } from '../services/provider-admission';
import { getLog } from '../orchestrator/agent-log';
import { CapabilityCache, capabilityKey } from './cache';
import { isEngineCommand } from './engine-commands';
import {
  classifyCommands,
  classifyMcpServers,
  type ChatCommand,
  type ChatMcpServer,
} from './source';
import { sessionCommandName } from './slash-route';
import { formatMcpServers, formatSkills } from './format';

/** A session the engine would start: where, for whom, on which provider, with what config. */
export interface CapabilityTarget {
  cwd: string;
  provider: string;
  userId: string | undefined;
  request: Omit<DescribeSessionRequest, 'cwd' | 'signal'>;
}

export interface ChatSessionView {
  cwd: string;
  provider: string;
  /** False when the provider cannot say what its session offers; only engine commands are listed. */
  described: boolean;
  /** When the session reported it, ISO 8601; null when it was never asked. */
  checkedAt: string | null;
  commands: ChatCommand[];
  mcpServers: ChatMcpServer[];
}

const CAPABILITY_TTL_MS = 5 * 60_000;
/** A guard over the provider's own initialize deadline, so a probe can never hang a request. */
const PROBE_DEADLINE_MS = 3 * 60_000;

/**
 * How long a `/word` message waits for its session to be read before it goes to the model as
 * plain text, as it did before the engine knew skills. The read goes on and fills the cache.
 */
const LOOKUP_DEADLINE_MS = 3_000;

const cache = new CapabilityCache<ChatSessionCapabilities>(CAPABILITY_TTL_MS);

export function clearChatCapabilityCache(): void {
  cache.clear();
}

/** What a session at `target` offers; `refresh` asks the session again whatever the cache holds. */
export async function describeTarget(
  target: CapabilityTarget,
  refresh = false
): Promise<ChatSessionView> {
  const provider = getAgentProvider(target.provider);
  const describe = provider.describeSession?.bind(provider);
  if (describe === undefined) {
    return {
      cwd: target.cwd,
      provider: target.provider,
      described: false,
      checkedAt: null,
      commands: classifyCommands([], target.cwd),
      mcpServers: [],
    };
  }
  const cached = await cache.get(
    capabilityKey(target),
    () =>
      describe({
        ...target.request,
        cwd: target.cwd,
        signal: AbortSignal.timeout(PROBE_DEADLINE_MS),
      }),
    refresh
  );
  return {
    cwd: target.cwd,
    provider: target.provider,
    described: true,
    checkedAt: new Date(cached.checkedAt).toISOString(),
    commands: classifyCommands(cached.value.commands, target.cwd),
    mcpServers: classifyMcpServers(cached.value.mcpServers),
  };
}

/** The callback a live turn reports its session through; it replaces the cached entry. */
export function rememberTurnCapabilities(
  target: Pick<CapabilityTarget, 'cwd' | 'provider' | 'userId'>
): (capabilities: ChatSessionCapabilities) => void {
  const key = capabilityKey(target);
  return capabilities => {
    cache.put(key, capabilities);
  };
}

/**
 * The session command `message` invokes, when its first word names one: a skill or command
 * of the chat's session, never an engine command (those are routed before) and never a path.
 * A session that cannot be read, or not within LOOKUP_DEADLINE_MS, means no command: the
 * message stays a plain turn.
 */
export async function findSessionCommand(
  message: string,
  target: CapabilityTarget
): Promise<ChatCommand | undefined> {
  const name = sessionCommandName(message);
  if (name === undefined || isEngineCommand(name)) return undefined;
  try {
    const reading = describeTarget(target);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>(resolve => {
      timer = setTimeout(resolve, LOOKUP_DEADLINE_MS, undefined);
    });
    // The read outlives the deadline and fills the cache; its failure is logged once there.
    reading.catch(() => undefined);
    const view = await Promise.race([reading, late]).finally(() => {
      clearTimeout(timer);
    });
    if (view === undefined) {
      getLog().info({ cwd: target.cwd, name }, 'chat_capabilities.lookup_deadline');
      return undefined;
    }
    return view.commands.find(command => command.source !== 'engine' && command.name === name);
  } catch (error) {
    getLog().warn(
      { err: error as Error, cwd: target.cwd, provider: target.provider },
      'chat_capabilities.describe_failed'
    );
    return undefined;
  }
}

function chatProvider(config: MergedConfig, prefs: UserAiPrefs, fallbackProvider: string): string {
  const configured = prefs.defaultProvider ?? fallbackProvider;
  try {
    const profile = buildAiProfile(configured, {
      repoTiers: config.tiers,
      repoAliases: config.aliases,
      userTiers: prefs.tiers,
      userAliases: prefs.aliases,
    });
    return resolveChatModelRequest(profile, configured, prefs, config).provider;
  } catch {
    // Invalid stored prefs: the chat turn degrades the same way, to the configured provider.
    return configured;
  }
}

async function userProviderEnv(userId: string | undefined): Promise<Record<string, string>> {
  if (!isPerUserProviderKeysEnabled() || userId === undefined) return {};
  try {
    return (await resolveUserProviderEnvForChat(userId)).env;
  } catch (error) {
    getLog().warn({ err: error as Error, userId }, 'chat_capabilities.user_env_failed');
    return {};
  }
}

async function buildTarget(
  cwd: string,
  codebase: Codebase | null,
  fallbackProvider: string | undefined,
  userId: string | undefined
): Promise<CapabilityTarget> {
  const config = await loadConfig(codebase?.default_cwd);
  const prefs = userId !== undefined ? await resolveUserAiPrefsForChat(userId) : {};
  const configured = prefs.defaultProvider ?? fallbackProvider ?? config.assistant;
  // No provider at all is the install's state, not this read's: say so the way chat does.
  if (configured === undefined) throw new NoDefaultProviderError(providerRegistry);
  const provider = chatProvider(config, prefs, configured);
  const codebaseEnv =
    codebase !== null ? await getCodebaseEnvVars(codebase.id).catch(() => ({})) : {};
  const userEnv = await userProviderEnv(userId);
  const env = { ...(config.envVars ?? {}), ...codebaseEnv, ...userEnv };
  return {
    cwd,
    provider,
    userId,
    request: {
      assistantConfig: { ...(config.assistants[provider] ?? {}) },
      env: Object.keys(env).length > 0 ? env : undefined,
      protectedEnvKeys: Object.keys(userEnv),
      userCredentialEnvKeys: Object.keys(userEnv),
    },
  };
}

/** The session a turn of `conversation` would start, run as `userId` (else its creator). */
export async function chatTarget(
  conversation: Conversation,
  userId: string | undefined
): Promise<CapabilityTarget> {
  const codebase =
    conversation.codebase_id !== null
      ? await codebaseDb.getCodebase(conversation.codebase_id)
      : null;
  const cwd =
    codebase !== null
      ? (conversation.cwd ?? codebase.default_cwd)
      : await ensureArchonWorkspacesPath();
  return buildTarget(
    cwd,
    codebase,
    conversation.ai_assistant_type,
    userId ?? conversation.user_id ?? undefined
  );
}

/**
 * The session a new chat of `codebase` would start; with no project, one in the workspaces
 * root, where no repository's `.mcp.json` or skills apply — what is left is the factory's.
 */
export async function projectTarget(
  codebase: Codebase | null,
  userId: string | undefined
): Promise<CapabilityTarget> {
  const cwd = codebase !== null ? codebase.default_cwd : await ensureArchonWorkspacesPath();
  return buildTarget(cwd, codebase, undefined, userId);
}

/** The engine's answer to `/skill [name]` and `/mcp` in `conversation`, from its session's report. */
export async function answerCapabilityCommand(
  command: 'skill' | 'mcp',
  args: readonly string[],
  conversation: Conversation,
  userId: string | undefined
): Promise<string> {
  try {
    const view = await describeTarget(await chatTarget(conversation, userId));
    return command === 'skill' ? formatSkills(view, args[0]) : formatMcpServers(view);
  } catch (error) {
    getLog().warn(
      { err: error as Error, conversationId: conversation.id, command },
      'chat_capabilities.command_failed'
    );
    return `Could not read this chat's session: ${(error as Error).message}`;
  }
}
