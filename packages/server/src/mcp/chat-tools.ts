import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  CHAT_MESSAGE_FETCH_LIMIT,
  CHAT_SEND_DEFAULT_WAIT_SECONDS,
  CHAT_TOOL_SPECS,
  type ChatToolInput,
  type ChatToolName,
} from '@archon/core/conversations/chat-delegation';
import type { ApiCall } from './api-client';
import { chatTurnToolHandlers, turnFieldsOf } from './chat-turn-tools';
import { apiFailure, asArray, asRecord, jsonResult, pick, respond } from './tool-kit';

const POLL_INTERVAL_MS = 1500;

export interface ChatToolDeps {
  /** Replaceable so tests need not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * ChessWin (chesswin-factory#47): who calls. Over the factory MCP nobody — the token's owner
 * is the caller; for an agent's chat tools, the chat whose turn calls them.
 */
export interface ChatToolScope {
  caller?: { conversationDbId: string };
}

/** One handler per chat tool of the registry (`@archon/core/conversations/chat-delegation`). */
export type ChatToolHandlers = {
  readonly [N in ChatToolName]: (input: ChatToolInput<N>) => Promise<CallToolResult>;
};

/** The conversation tools, without the turn tools (`chat-turn-tools.ts`). */
type ConversationToolName = Exclude<
  ChatToolName,
  'get_conversation_state' | 'stop_turn' | 'unqueue_message'
>;

const conversationFields = [
  'id',
  'platform_conversation_id',
  'title',
  'codebase_id',
  'platform_type',
  'user_id',
  // ChessWin (chesswin-factory#47): the chat that created it, when a chat did.
  'parent_conversation_id',
  'last_activity_at',
  'updated_at',
] as const;

function toMessage(row: unknown): Record<string, unknown> {
  // ChessWin (chesswin-factory#46): a message's delivery, an answer's model.
  return { ...pick(row, ['id', 'role', 'content', 'created_at']), ...turnFieldsOf(row) };
}

/** Messages that follow `afterId` in `rows` (all of them when the id is unknown or absent). */
export function messagesAfter(rows: readonly unknown[], afterId: string | undefined): unknown[] {
  if (afterId === undefined) return [...rows];
  const index = rows.findIndex(row => asRecord(row).id === afterId);
  return index === -1 ? [...rows] : rows.slice(index + 1);
}

/** A tool error the caller reads as the refusal, with no API call behind it. */
function refusal(status: number, error: string): CallToolResult {
  return apiFailure({ status, ok: false, data: { error } });
}

/**
 * Whether a turn is still running for `conversationId`.
 *
 * The server serialises turns per conversation through its lock manager: a turn
 * is either holding a slot (active) or waiting for one (queued), and the
 * conversation leaves both lists when its last turn ends. `GET
 * /api/dashboard/conversations` is that snapshot, keyed by the same platform
 * conversation id the message route takes. dispatchToOrchestrator registers the
 * conversation in the lock manager before the POST answers, so polling right
 * after the POST cannot miss a turn that is about to start. Background workflow
 * runs started by a turn bypass the lock; follow those with get_run.
 */
async function isTurnRunning(call: ApiCall, conversationId: string): Promise<boolean | null> {
  const result = await call('GET', '/api/dashboard/conversations');
  if (!result.ok) return null;
  const snapshot = asRecord(result.data);
  const holding = [
    ...asArray(snapshot.activeConversations),
    ...asArray(snapshot.queuedConversations),
  ];
  return holding.some(entry => asRecord(entry).conversationId === conversationId);
}

function conversationToolHandlers(
  call: ApiCall,
  deps: ChatToolDeps,
  scope: ChatToolScope
): { readonly [N in ConversationToolName]: ChatToolHandlers[N] } {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;

  const send: ChatToolHandlers['send_message'] = async input => {
    const { conversationId, message, waitSeconds, tier, effort } = input;
    const path = `/api/conversations/${encodeURIComponent(conversationId)}`;
    const before = await call('GET', `${path}/messages`, { query: { limit: 1 } });
    if (!before.ok) return apiFailure(before);
    const lastSeen = asRecord(asArray(before.data).at(-1)).id;
    const baseline = typeof lastSeen === 'string' ? lastSeen : undefined;

    const sent = await call('POST', `${path}/message`, {
      body: {
        message,
        ...(tier !== undefined ? { tier } : {}),
        ...(effort !== undefined ? { effort } : {}),
      },
    });
    if (!sent.ok) return apiFailure(sent);
    // ChessWin (chesswin-factory#46): the message's id, where it is, and the turn, if known.
    const receipt = pick(sent.data, ['messageId', 'delivery', 'turnId']);

    const wait = waitSeconds ?? CHAT_SEND_DEFAULT_WAIT_SECONDS.mcp;
    // ChessWin (chesswin-factory#47): no wait is a receipt. The turn may not have started
    // yet, so a look now would read the chat as free and report `done` with no reply.
    if (wait <= 0) return jsonResult({ status: 'sent', conversationId, ...receipt });
    const deadline = now() + wait * 1000;
    for (;;) {
      const running = await isTurnRunning(call, conversationId);
      if (running === false) break;
      if (now() >= deadline) return jsonResult({ status: 'running', conversationId, ...receipt });
      await sleep(POLL_INTERVAL_MS);
    }

    const after = await call('GET', `${path}/messages`, {
      query: { limit: CHAT_MESSAGE_FETCH_LIMIT },
    });
    if (!after.ok) return apiFailure(after);
    const reply = messagesAfter(asArray(after.data), baseline)
      .filter(row => asRecord(row).role === 'assistant')
      .map(toMessage);
    return jsonResult({ status: 'done', conversationId, ...receipt, reply });
  };

  return {
    list_projects: async () =>
      respond(await call('GET', '/api/codebases'), data =>
        asArray(data).map(row => pick(row, ['id', 'name', 'default_cwd', 'repository_url']))
      ),

    list_conversations: async ({ mine, codebaseId, children, limit }) => {
      // ChessWin (chesswin-factory#47): a chat's own children; from outside there is no chat.
      if (children === true && scope.caller === undefined) {
        return refusal(400, 'children — только из чата: у разговора снаружи нет родителя');
      }
      const parentId = children === true ? scope.caller?.conversationDbId : undefined;
      return respond(
        await call('GET', '/api/conversations', {
          query: { mine: mine === undefined ? undefined : String(mine), codebaseId, parentId },
        }),
        data =>
          asArray(data)
            .slice(0, limit ?? 20)
            .map(row => pick(row, conversationFields))
      );
    },

    create_conversation: async input => {
      const { codebaseId, title, branch, fromBranch, message, tier, effort } = input;
      const created = await call('POST', '/api/conversations', {
        body: {
          ...(codebaseId === undefined ? {} : { codebaseId }),
          ...(branch === undefined ? {} : { branch }),
          ...(fromBranch === undefined ? {} : { fromBranch }),
          ...(message === undefined ? {} : { message }),
          ...(tier === undefined ? {} : { tier }),
          ...(effort === undefined ? {} : { effort }),
        },
      });
      if (!created.ok) return apiFailure(created);
      const conversationId = asRecord(created.data).conversationId;
      if (title !== undefined && typeof conversationId === 'string') {
        const renamed = await call(
          'PATCH',
          `/api/conversations/${encodeURIComponent(conversationId)}`,
          { body: { title } }
        );
        if (!renamed.ok) return apiFailure(renamed);
      }
      return jsonResult(
        pick(created.data, [
          'conversationId',
          'id',
          'branch',
          'workingPath',
          'head',
          // ChessWin (chesswin-factory#46): the first message's receipt.
          'messageId',
          'delivery',
          'turnId',
        ])
      );
    },

    send_message: send,

    get_messages: async ({ conversationId, limit, after }) => {
      const result = await call(
        'GET',
        `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
        { query: { limit: after === undefined ? (limit ?? 20) : CHAT_MESSAGE_FETCH_LIMIT } }
      );
      return respond(result, data =>
        messagesAfter(asArray(data), after)
          .slice(0, limit ?? 20)
          .map(toMessage)
      );
    },
  };
}

/** Every chat tool's handler over `call`: what the factory MCP and a chat's agent both run. */
export function chatToolHandlers(
  call: ApiCall,
  deps: ChatToolDeps = {},
  scope: ChatToolScope = {}
): ChatToolHandlers {
  return { ...conversationToolHandlers(call, deps, scope), ...chatTurnToolHandlers(call) };
}

/** Register the named tools of the registry with their handlers. */
export function registerFromRegistry(
  server: McpServer,
  handlers: Partial<ChatToolHandlers>,
  names: readonly ChatToolName[]
): void {
  for (const name of names) {
    const spec = CHAT_TOOL_SPECS[name];
    const handler = handlers[name] as
      | ((input: Record<string, unknown>) => Promise<CallToolResult>)
      | undefined;
    if (handler === undefined) throw new Error(`chat tool ${name} has no handler`);
    server.registerTool(
      name,
      { description: spec.description, inputSchema: spec.input as z.ZodRawShape },
      handler
    );
  }
}

const CONVERSATION_TOOLS: readonly ConversationToolName[] = [
  'list_projects',
  'list_conversations',
  'create_conversation',
  'send_message',
  'get_messages',
];

export function registerChatTools(server: McpServer, call: ApiCall, deps: ChatToolDeps = {}): void {
  registerFromRegistry(server, chatToolHandlers(call, deps), CONVERSATION_TOOLS);
}
