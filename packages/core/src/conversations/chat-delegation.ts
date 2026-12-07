/**
 * ChessWin (chesswin-factory#47): a chat drives other chats, the way an agent drives
 * subagents — creates a chat, writes to it, reads it, sees whether it is answering, stops it.
 *
 * One registry of names, input schemas and descriptions serves both sides: the agent in a
 * chat calls these tools as `mcp__archon__<name>`, and the factory's MCP (`/api/mcp`,
 * `packages/server/src/mcp/`) registers the very same entries, so what a coordinator chat did
 * can be repeated from one's own Claude Code word for word. The branch fields belong to #45,
 * the model fields and the turn tools to #46; they live here only so that both sides read one
 * definition.
 *
 * The agent's tools do nothing themselves: they validate the input and hand it to
 * `ChatOperations`, which the server implements on its REST routes with the rights of the
 * turn's person (core cannot reach the server's lock manager). Two things differ for a chat:
 * `send_message` does not wait by default — the answer comes back as a notification of the
 * child's finished turn — and a chat the agent creates is its child.
 */
import { z } from 'zod';
import type { NativeTool, NativeToolInputSchema } from '@archon/providers/types';
import { TURN_EFFORTS, TURN_TIERS } from '../orchestrator/turn-model';

/** Most messages one read returns. */
export const CHAT_MESSAGE_FETCH_LIMIT = 500;
/**
 * The longest `send_message` may wait. The factory MCP's wait happens inside one HTTP response
 * that writes nothing until it ends, and Bun.serve closes a connection idle for 255 s at most.
 */
export const CHAT_SEND_MAX_WAIT_SECONDS = 240;
/** How long `send_message` waits when not told: over the factory MCP, and from a chat. */
export const CHAT_SEND_DEFAULT_WAIT_SECONDS = { mcp: 120, chat: 0 } as const;

const turnModelInput = {
  tier: z
    .enum(TURN_TIERS)
    .optional()
    .describe('Model tier for this chat from now on: small, medium or large'),
  effort: z
    .enum(TURN_EFFORTS)
    .optional()
    .describe('Reasoning effort for this chat from now on: low, medium, high, xhigh or max'),
};

const conversationId = z.string().min(1);

/** The shared definitions. Order is the order the agent sees them in. */
export const CHAT_TOOL_SPECS = {
  list_projects: {
    description: 'List the projects (codebases) registered in the factory.',
    input: {},
  },
  list_conversations: {
    description:
      'List conversations, newest activity first. Each names its parent_conversation_id: the ' +
      'chat that created it, if a chat did.',
    input: {
      mine: z.boolean().optional().describe('Only conversations owned by the token owner'),
      codebaseId: z.string().optional().describe('Only conversations of this project'),
      children: z
        .boolean()
        .optional()
        .describe('Only the chats this chat created (from a chat only)'),
      limit: z.number().int().min(1).max(200).optional().describe('Default 20'),
    },
  },
  create_conversation: {
    description:
      'Create a conversation, optionally bound to a project — any project of the factory. ' +
      // ChessWin: the chat's working branch (chesswin-factory#45).
      'With branch (needs codebaseId), the chat works in its own worktree on that branch: ' +
      'an existing one continues from its head in origin, a new one is cut from fromBranch ' +
      "or the project's base. The answer names the branch, the worktree and the head. " +
      'With message, the chat starts answering it at once. A chat created from a chat is ' +
      'its child: the parent hears when each of its turns ends.',
    input: {
      codebaseId: z.string().optional(),
      title: z.string().min(1).optional(),
      branch: z.string().min(1).optional(),
      fromBranch: z.string().min(1).optional(),
      message: z.string().min(1).optional().describe('The first message'),
      // ChessWin (chesswin-factory#46).
      ...turnModelInput,
    },
  },
  send_message: {
    description:
      'Send a message to a conversation and wait up to waitSeconds for the assistant to ' +
      'finish its turn. Returns the new assistant messages, or {status:"running"} when the ' +
      'wait ends first; then read the answer later with get_messages. With waitSeconds 0 it ' +
      'returns {status:"sent"} at once, without looking at the turn. Every answer carries ' +
      "the message's id and delivery. From a chat the default is not to wait: the child's " +
      'finished turn arrives as a notification.',
    input: {
      conversationId,
      message: z.string().min(1),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(CHAT_SEND_MAX_WAIT_SECONDS)
        .optional()
        .describe(
          `Default ${CHAT_SEND_DEFAULT_WAIT_SECONDS.mcp} over the factory MCP and ` +
            `${CHAT_SEND_DEFAULT_WAIT_SECONDS.chat} from a chat, maximum ${CHAT_SEND_MAX_WAIT_SECONDS}`
        ),
      // ChessWin (chesswin-factory#46).
      ...turnModelInput,
    },
  },
  get_messages: {
    description: 'Read a conversation’s messages, oldest first.',
    input: {
      conversationId,
      limit: z
        .number()
        .int()
        .min(1)
        .max(CHAT_MESSAGE_FETCH_LIMIT)
        .optional()
        .describe('Default 20'),
      after: z.string().optional().describe('Only messages after this message id'),
    },
  },
  // ChessWin (chesswin-factory#46): a chat's turn and queue.
  get_conversation_state: {
    description:
      'Whether a conversation is answering now (and which turn), and how many messages wait ' +
      'for it. A message sent while it answers reaches the running turn at its next step.',
    input: { conversationId },
  },
  stop_turn: {
    description:
      'Stop a conversation’s turn: the running one, or only the turn `turnId` names. ' +
      'Messages still waiting are answered by the next turn.',
    input: {
      conversationId,
      turnId: z.string().min(1).optional().describe('Stop only this turn'),
    },
  },
  unqueue_message: {
    description:
      'Take back a message the agent has not taken yet (delivery `queued`). Refused once the ' +
      'agent has it — then only stop_turn helps.',
    input: { conversationId, messageId: z.string().min(1) },
  },
} as const satisfies Record<string, { description: string; input: z.ZodRawShape }>;

export type ChatToolName = keyof typeof CHAT_TOOL_SPECS;
export type ChatToolInput<N extends ChatToolName> = z.infer<
  z.ZodObject<(typeof CHAT_TOOL_SPECS)[N]['input']>
>;

/** The chat whose turn calls the tools, and the person the turn runs for. */
export interface ChatCaller {
  readonly userId: string;
  /** The calling chat's row id: the parent of what it creates, what `children` lists. */
  readonly conversationDbId: string;
  readonly platformConversationId: string;
}

/**
 * What the tools ask of the server. Each answers with the value the factory MCP would have
 * answered (it is turned to JSON for the agent) or throws an error whose message the agent
 * reads as the refusal.
 */
export interface ChatOperations {
  listProjects(input: ChatToolInput<'list_projects'>, caller: ChatCaller): Promise<unknown>;
  list(input: ChatToolInput<'list_conversations'>, caller: ChatCaller): Promise<unknown>;
  create(input: ChatToolInput<'create_conversation'>, caller: ChatCaller): Promise<unknown>;
  send(input: ChatToolInput<'send_message'>, caller: ChatCaller): Promise<unknown>;
  read(input: ChatToolInput<'get_messages'>, caller: ChatCaller): Promise<unknown>;
  state(input: ChatToolInput<'get_conversation_state'>, caller: ChatCaller): Promise<unknown>;
  stop(input: ChatToolInput<'stop_turn'>, caller: ChatCaller): Promise<unknown>;
  unqueue(input: ChatToolInput<'unqueue_message'>, caller: ChatCaller): Promise<unknown>;
}

type Dispatcher = (ops: ChatOperations, input: never, caller: ChatCaller) => Promise<unknown>;

/** Which operation answers which tool, with the chat's own defaults applied. */
const DISPATCH: { readonly [N in ChatToolName]: Dispatcher } = {
  list_projects: (ops, input: ChatToolInput<'list_projects'>, caller) =>
    ops.listProjects(input, caller),
  list_conversations: (ops, input: ChatToolInput<'list_conversations'>, caller) =>
    ops.list(input, caller),
  create_conversation: (ops, input: ChatToolInput<'create_conversation'>, caller) =>
    ops.create(input, caller),
  send_message: (ops, input: ChatToolInput<'send_message'>, caller) =>
    ops.send(
      { ...input, waitSeconds: input.waitSeconds ?? CHAT_SEND_DEFAULT_WAIT_SECONDS.chat },
      caller
    ),
  get_messages: (ops, input: ChatToolInput<'get_messages'>, caller) => ops.read(input, caller),
  get_conversation_state: (ops, input: ChatToolInput<'get_conversation_state'>, caller) =>
    ops.state(input, caller),
  stop_turn: (ops, input: ChatToolInput<'stop_turn'>, caller) => ops.stop(input, caller),
  unqueue_message: (ops, input: ChatToolInput<'unqueue_message'>, caller) =>
    ops.unqueue(input, caller),
};

type AdvertisedSchema = Extract<NativeToolInputSchema, { jsonSchema: unknown }>['jsonSchema'];

/** The input's JSON Schema as a provider advertises it, without the dialect line. */
function advertisedSchema(input: z.ZodRawShape): AdvertisedSchema {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(z.object(input), { io: 'input' });
  // A JSON Schema is JSON; zod types it as its own JSONSchema interface.
  return schema as unknown as AdvertisedSchema;
}

/** The chat tools of one turn, bound to the chat that calls them. */
export function buildChatDelegationTools(ops: ChatOperations, caller: ChatCaller): NativeTool[] {
  return (Object.keys(CHAT_TOOL_SPECS) as ChatToolName[]).map(name => {
    const spec = CHAT_TOOL_SPECS[name];
    const parser = z.object(spec.input);
    return {
      name,
      description: spec.description,
      inputSchema: { jsonSchema: advertisedSchema(spec.input) },
      handler: async raw => {
        const input = parser.parse(raw) as never;
        return JSON.stringify(await DISPATCH[name](ops, input, caller), null, 2);
      },
    };
  });
}
