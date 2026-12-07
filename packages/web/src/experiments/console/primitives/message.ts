import type { components } from '@/lib/api.generated';
type RawMessage = Pick<
  components['schemas']['Message'],
  'id' | 'role' | 'content' | 'metadata' | 'created_at' | 'user_id'
>;
/**
 * Conversation message primitive. Runs have both `workflow_events` (structured)
 * and chat `messages` (the AI's and user's text). The Run detail page merges
 * both into a single timeline keyed by timestamp.
 */

import type { ProviderEvent } from '../lib/provider-events';
import { readDelivery, readTurnModel, type MessageDelivery, type TurnModelUsed } from './chat-turn';

export type MessageRole = 'user' | 'assistant' | 'system';

export interface InlineToolCall {
  /** The tool's own name (`Bash`, `command_execution`, an MCP tool). */
  name: string;
  /** The provider's display title for this call when it gave one, such as the command it runs. */
  title?: string;
  input: Extract<ProviderEvent, { type: 'tool_call' }>['rawInput'];
  output?: string;
  /** The provider cut `output` at the contract's cap. */
  outputTruncated?: true;
  durationMs?: number;
  /** How the call ended, when the provider reported it. Older messages have none. */
  status?: 'completed' | 'failed' | 'cancelled';
  /**
   * The call's node finished and no outcome was recorded for it (its update row was
   * lost), so the call is not shown as still running.
   */
  outcomeUnrecorded?: true;
  exitCode?: number;
}

export interface InlineError {
  message: string;
  classification?: string;
}

/**
 * Framework-emitted messages carry a `category` in their metadata identifying
 * what they are (e.g. `workflow_dispatch_status` for the rocket-emoji
 * dispatch line, `workflow_status` for "starting workflow" prose). These
 * read as system chatter — the SDK / orchestrator narrating, not the agent
 * itself — and are hidden by default, surfaced as compact rows under the
 * System toggle.
 */
const SYSTEM_CATEGORY_PREFIXES = ['workflow_', 'system_'] as const;

export function isSystemCategory(category: string | null): boolean {
  if (category === null) return false;
  return SYSTEM_CATEGORY_PREFIXES.some(p => category.startsWith(p));
}

/**
 * One file the message arrived with, as the upload routes record it.
 *
 * No path: the file on disk is deleted once the agent has read it, so the
 * history keeps only what it is safe to still believe — the name, the type and
 * the size.
 */
export interface MessageFile {
  name: string;
  mimeType: string;
  size: number;
}

export interface WorkflowDispatchMeta {
  workflowName: string;
  workerConversationId?: string;
}

/** Completion metadata on a `workflow_result` message — identifies the finished run. */
export interface WorkflowResultMeta {
  workflowName: string;
  runId: string;
}

export interface Message {
  id: RawMessage['id'];
  role: MessageRole;
  content: RawMessage['content'];
  timestamp: RawMessage['created_at'];
  /** Archon user that wrote it; null for the agent and for pre-account rows. */
  userId: RawMessage['user_id'];
  toolCalls: InlineToolCall[];
  error: InlineError | null;
  /** Framework category from metadata (e.g. workflow_dispatch_status, workflow_result). */
  category: string | null;
  /** Parsed workflowDispatch payload, if present on this message. */
  dispatch: WorkflowDispatchMeta | null;
  /** Parsed workflowResult payload — present on `workflow_result` messages. */
  workflowResult: WorkflowResultMeta | null;
  /** What was attached to it. Empty for the overwhelming majority of messages. */
  files: MessageFile[];
  /**
   * The message relays this step's agent text, which the run also records as provider
   * events (`WorkflowMessageMetadata.nodeText`). Null on every other message.
   */
  nodeText: { stepName: string } | null;
  /**
   * The workflow engine stamped this message as one of its own sends that relays no node
   * text (`WorkflowMessageMetadata.engineNotice`). With `nodeText`, it tells a run recorded
   * by an engine that marks its relays from an older run.
   */
  engineNotice: boolean;
  /**
   * ChessWin (chesswin-factory#46): where a user message is in the chat queue. Optional so
   * messages built elsewhere need not say; `toMessage` gives null when the row has none.
   */
  delivery?: MessageDelivery | null;
  /** ChessWin (chesswin-factory#46): what the answer's turn ran with. */
  turnModel?: TurnModelUsed | null;
}

interface ParsedMetadata {
  error?: { message: string; classification?: string };
  toolCalls?: {
    name: string;
    input?: InlineToolCall['input'];
    output?: string;
    duration?: number;
    status?: string;
    exitCode?: number;
  }[];
  category?: string;
  workflowDispatch?: {
    workflowName: string;
    workerConversationId?: string;
  };
  // Untrusted/raw shape straight from JSON.parse — stays inline (rather than
  // reusing WorkflowResultMeta) because toMessage validates it before producing
  // the domain value. Runtime may hand us null or wrong-typed fields regardless
  // of this annotation; the guard in toMessage is what enforces the contract.
  workflowResult?: {
    workflowName: string;
    runId: string;
  };
  files?: { name?: unknown; mimeType?: unknown; size?: unknown }[];
  nodeText?: unknown;
  engineNotice?: unknown;
}

function parseMetadata(raw: string): ParsedMetadata {
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw) as ParsedMetadata;
  } catch (e) {
    // Corrupt metadata degrades to "no metadata" (the message still renders as
    // plain prose) — but never silently: a malformed blob here is the kind of
    // thing that would otherwise hide a real workflow_result with no trace.
    console.warn('[console] failed to parse message metadata; treating as empty', {
      error: e,
      raw: raw.slice(0, 200),
    });
    return {};
  }
}

function toMessageRole(s: string): MessageRole {
  if (s === 'user' || s === 'assistant' || s === 'system') return s;
  return 'assistant';
}

export function toMessage(raw: RawMessage): Message {
  const meta = parseMetadata(raw.metadata);
  const toolCalls: InlineToolCall[] = (meta.toolCalls ?? []).map(tc => ({
    name: tc.name,
    input: tc.input === undefined ? {} : tc.input,
    output: tc.output,
    durationMs: tc.duration,
    status:
      tc.status === 'completed' || tc.status === 'failed' || tc.status === 'cancelled'
        ? tc.status
        : undefined,
    exitCode: typeof tc.exitCode === 'number' ? tc.exitCode : undefined,
  }));
  const error: InlineError | null =
    meta.error !== undefined
      ? {
          message: meta.error.message,
          classification: meta.error.classification,
        }
      : null;
  const dispatch: WorkflowDispatchMeta | null =
    meta.workflowDispatch !== undefined
      ? {
          workflowName: meta.workflowDispatch.workflowName,
          workerConversationId: meta.workflowDispatch.workerConversationId,
        }
      : null;
  // Only a fully-formed payload yields a result (the hard-failure orchestrator path
  // can omit it) — guard both fields so a partial object never half-renders a card.
  // `!= null` (not `!== undefined`) so an explicit JSON `null` doesn't slip past and
  // make the `typeof wr.workflowName` access throw.
  const wr = meta.workflowResult;
  const workflowResult: WorkflowResultMeta | null =
    wr != null && typeof wr.workflowName === 'string' && typeof wr.runId === 'string'
      ? { workflowName: wr.workflowName, runId: wr.runId }
      : null;
  // Every field is checked: the shape comes from JSON somebody else wrote, and
  // a half-formed entry would render as `undefined` in the middle of a chat.
  const files: MessageFile[] = (meta.files ?? []).flatMap(f =>
    typeof f.name === 'string' && typeof f.mimeType === 'string' && typeof f.size === 'number'
      ? [{ name: f.name, mimeType: f.mimeType, size: f.size }]
      : []
  );
  return {
    id: raw.id,
    role: toMessageRole(raw.role),
    content: raw.content,
    timestamp: raw.created_at,
    userId: raw.user_id,
    toolCalls,
    error,
    category: meta.category ?? null,
    dispatch,
    workflowResult,
    files,
    nodeText: readNodeText(meta.nodeText),
    engineNotice: meta.engineNotice === true,
    delivery: readDelivery(meta as Record<string, unknown>),
    turnModel: readTurnModel(meta as Record<string, unknown>),
  };
}

function readNodeText(value: unknown): Message['nodeText'] {
  if (typeof value !== 'object' || value === null || !('stepName' in value)) return null;
  const { stepName } = value;
  return typeof stepName === 'string' && stepName.length > 0 ? { stepName } : null;
}
