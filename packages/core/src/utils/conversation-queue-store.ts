/**
 * ChessWin (chesswin-factory#46): what happened to each chat message and to each chat turn,
 * written into the message rows themselves.
 *
 * A user message carries `delivery: { state, turnId? }`:
 * - `queued` — saved, not yet with the agent; the only state it can be taken back from;
 * - `delivered` — handed to the agent in turn `turnId`, at a step of a running turn or as
 *   the one message that started it;
 * - `merged` — one of several messages that started turn `turnId` together;
 * - `unqueued` — taken back before the agent had it.
 *
 * The first message of a turn also carries `turn: { id, state, startedAt, lastActivityAt,
 * continued? }`, which is how a restart finds the turn it cut off.
 *
 * No new table: the message row already exists before anything is queued, on every surface,
 * and a table of ours would be one more conflict in `000_combined.sql` at every upstream
 * catch-up (ADR 0008). Every transition is one conditional UPDATE on the state it leaves, so
 * a step boundary, a drain and an unqueue racing for the same message cannot all win.
 * `delivery` and `turn` are separate top-level keys: the dialect's top-level merge writes
 * one without touching the other.
 */
import { randomUUID } from 'node:crypto';
import { getDialect, pool } from '../db/connection';

/**
 * This process. A turn record names the process that runs it, so a start never takes for
 * cut off a turn it runs itself (review of #46).
 */
export const CURRENT_BOOT_ID = randomUUID();

export type DeliveryState = 'queued' | 'delivered' | 'merged' | 'unqueued';

export interface MessageDelivery {
  state: DeliveryState;
  turnId?: string;
  /** `delivered` mid-turn and the agent's output since proves it read it. */
  confirmed?: true;
}

export type TurnState = 'running' | 'answered' | 'stopped' | 'interrupted' | 'continued';

export interface TurnRecord {
  id: string;
  state: TurnState;
  startedAt: string;
  lastActivityAt: string;
  /** Set once the engine continued this turn after a restart; it is never continued again. */
  continued?: true;
  /** The process running it (`CURRENT_BOOT_ID` of that process). Absent on older records. */
  bootId?: string;
}

export interface QueuedMessage {
  id: string;
  conversationDbId: string;
  content: string;
  createdAt: string | Date;
  userId: string | null;
  metadata: Record<string, unknown>;
}

export interface ConversationRef {
  conversationDbId: string;
  platformConversationId: string;
  platformType: string;
  userId: string | null;
}

/**
 * Who sent a message (`user_id`; null for an unidentified sender). A chat turn answers one
 * sender's messages and runs in that sender's name: another sender's wait for a turn of their
 * own (chesswin-factory#46).
 */
export type Sender = string | null;

/** A conversation with messages waiting from `sender`. */
export interface QueuedFrom extends ConversationRef {
  sender: Sender;
}

export interface RunningTurn extends ConversationRef {
  messageId: string;
  record: TurnRecord;
  /** The sender of the message that started the turn. */
  sender: Sender;
}

const DELIVERY_STATES: readonly DeliveryState[] = ['queued', 'delivered', 'merged', 'unqueued'];
const TURN_STATES: readonly TurnState[] = [
  'running',
  'answered',
  'stopped',
  'interrupted',
  'continued',
];

/**
 * Whether a message goes through the queue. A slash command does not: it is answered by its
 * own deterministic turn, and delivered into a running turn it would reach the agent as
 * plain text.
 */
export function goesThroughQueue(message: string): boolean {
  return !message.trimStart().startsWith('/');
}

/** The metadata a user message is saved with when a turn will pick it up from the queue. */
export function queuedDeliveryMetadata(extra?: Record<string, unknown>): Record<string, unknown> {
  return { ...(extra ?? {}), delivery: { state: 'queued' } };
}

/** Message metadata as an object: SQLite returns the JSON text, Postgres the parsed value. */
export function parseMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(raw) ? raw : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readDelivery(metadata: unknown): MessageDelivery | undefined {
  const delivery = parseMetadata(metadata).delivery;
  if (!isRecord(delivery)) return undefined;
  const state = delivery.state;
  if (!DELIVERY_STATES.includes(state as DeliveryState)) return undefined;
  return {
    state: state as DeliveryState,
    ...(typeof delivery.turnId === 'string' ? { turnId: delivery.turnId } : {}),
    ...(delivery.confirmed === true ? { confirmed: true as const } : {}),
  };
}

export function readTurn(metadata: unknown): TurnRecord | undefined {
  const turn = parseMetadata(metadata).turn;
  if (!isRecord(turn)) return undefined;
  const { id, state, startedAt, lastActivityAt, continued, bootId } = turn;
  if (typeof id !== 'string' || !TURN_STATES.includes(state as TurnState)) return undefined;
  if (typeof startedAt !== 'string' || typeof lastActivityAt !== 'string') return undefined;
  return {
    id,
    state: state as TurnState,
    startedAt,
    lastActivityAt,
    ...(continued === true ? { continued: true } : {}),
    ...(typeof bootId === 'string' ? { bootId } : {}),
  };
}

function deliveryState(column = 'metadata'): string {
  return getDialect().jsonText(column, 'delivery.state');
}

function turnField(field: string, column = 'metadata'): string {
  return getDialect().jsonText(column, `turn.${field}`);
}

/** Write `patch`'s top-level keys into one message's metadata, if `condition` holds. */
async function patchMessage(
  messageId: string,
  patch: Record<string, unknown>,
  condition: string,
  params: unknown[] = []
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE remote_agent_messages SET metadata = ${getDialect().jsonMerge('metadata', 2)}
     WHERE id = $1 AND ${condition}`,
    [messageId, JSON.stringify(patch), ...params]
  );
  return result.rowCount > 0;
}

/** A conversation's queued user messages, oldest first; only `sender`'s when given. */
export async function listQueuedMessages(
  conversationDbId: string,
  sender?: Sender
): Promise<QueuedMessage[]> {
  const dialect = getDialect();
  const result = await pool.query<{
    id: string;
    conversation_id: string;
    content: string;
    created_at: string | Date;
    user_id: string | null;
    metadata: unknown;
  }>(
    `SELECT id, conversation_id, content, created_at, user_id, metadata
     FROM remote_agent_messages
     WHERE conversation_id = $1 AND role = 'user' AND ${deliveryState()} = 'queued'
     ORDER BY created_at ASC, ${dialect.messageOrderTieBreaker} ASC`,
    [conversationDbId]
  );
  return result.rows
    .filter(row => sender === undefined || row.user_id === sender)
    .map(row => ({
      id: row.id,
      conversationDbId: row.conversation_id,
      content: row.content,
      createdAt: row.created_at,
      userId: row.user_id,
      metadata: parseMetadata(row.metadata),
    }));
}

export async function countQueued(conversationDbId: string): Promise<number> {
  const result = await pool.query<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM remote_agent_messages
     WHERE conversation_id = $1 AND role = 'user' AND ${deliveryState()} = 'queued'`,
    [conversationDbId]
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** Hand a queued message to turn `turnId`. False when it is no longer queued. */
export function takeQueued(
  messageId: string,
  state: 'delivered' | 'merged',
  turnId: string
): Promise<boolean> {
  return patchMessage(messageId, { delivery: { state, turnId } }, `${deliveryState()} = 'queued'`);
}

/** Put back a message turn `turnId` was handed but did not take. */
export function returnToQueue(messageId: string, turnId: string): Promise<boolean> {
  return patchMessage(
    messageId,
    { delivery: { state: 'queued' } },
    `${deliveryState()} = 'delivered' AND ${getDialect().jsonText('metadata', 'delivery.turnId')} = $3`,
    [turnId]
  );
}

/** Turn `turnId` read a message it was handed mid-turn: a restart no longer gives it back. */
export function confirmDelivered(messageId: string, turnId: string): Promise<boolean> {
  return patchMessage(
    messageId,
    { delivery: { state: 'delivered', turnId, confirmed: true } },
    `${deliveryState()} = 'delivered' AND ${getDialect().jsonText('metadata', 'delivery.turnId')} = $3`,
    [turnId]
  );
}

/**
 * After a restart cut turn `turnId` off: the messages it was handed mid-turn and never
 * confirmed reading go back to the queue. The message that started the turn
 * (`recordMessageId`) is the turn's own input and stays.
 */
export async function returnUnconfirmedDeliveries(
  conversationDbId: string,
  turnId: string,
  recordMessageId: string
): Promise<number> {
  const dialect = getDialect();
  const result = await pool.query(
    `UPDATE remote_agent_messages SET metadata = ${dialect.jsonMerge('metadata', 1)}
     WHERE conversation_id = $2 AND role = 'user' AND id <> $4
       AND ${deliveryState()} = 'delivered'
       AND ${dialect.jsonText('metadata', 'delivery.turnId')} = $3
       AND ${dialect.jsonText('metadata', 'delivery.confirmed')} IS NULL`,
    [JSON.stringify({ delivery: { state: 'queued' } }), conversationDbId, turnId, recordMessageId]
  );
  return result.rowCount;
}

export type UnqueueResult = 'unqueued' | 'not_queued' | 'not_found';

/** Take back a message the agent does not have yet. */
export async function unqueueMessage(
  conversationDbId: string,
  messageId: string
): Promise<UnqueueResult> {
  const unqueued = await patchMessage(
    messageId,
    { delivery: { state: 'unqueued' } },
    `conversation_id = $3 AND ${deliveryState()} = 'queued'`,
    [conversationDbId]
  );
  if (unqueued) return 'unqueued';
  const found = await pool.query(
    `SELECT id FROM remote_agent_messages WHERE id = $1 AND conversation_id = $2 AND role = 'user'`,
    [messageId, conversationDbId]
  );
  return found.rows.length > 0 ? 'not_queued' : 'not_found';
}

/** Conversations that have at least one queued message: once per sender. */
export async function listConversationsWithQueued(): Promise<QueuedFrom[]> {
  const result = await pool.query<{
    id: string;
    platform_conversation_id: string;
    platform_type: string;
    user_id: string | null;
    sender_id: string | null;
  }>(
    `SELECT DISTINCT c.id, c.platform_conversation_id, c.platform_type, c.user_id,
            m.user_id AS sender_id
     FROM remote_agent_messages m
     JOIN remote_agent_conversations c ON c.id = m.conversation_id
     WHERE m.role = 'user' AND ${deliveryState('m.metadata')} = 'queued' AND c.deleted_at IS NULL`,
    []
  );
  return result.rows.map(row => ({
    conversationDbId: row.id,
    platformConversationId: row.platform_conversation_id,
    platformType: row.platform_type,
    userId: row.user_id,
    sender: row.sender_id,
  }));
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Open the record of turn `turnId` on the message that starts it. */
export async function startTurnRecord(
  messageId: string,
  turnId: string,
  nowMs: number,
  bootId: string = CURRENT_BOOT_ID
): Promise<TurnRecord> {
  const record: TurnRecord = {
    id: turnId,
    state: 'running',
    startedAt: iso(nowMs),
    lastActivityAt: iso(nowMs),
    bootId,
  };
  await patchMessage(messageId, { turn: record }, '1 = 1');
  return record;
}

/**
 * Rewrite turn `turnId`'s record, if it is in state `from` and `change` accepts it (null
 * refuses). The write is conditional on the state it read, so of two writers only one wins.
 */
async function rewriteTurn(
  messageId: string,
  turnId: string,
  from: TurnState,
  change: (record: TurnRecord) => TurnRecord | null
): Promise<boolean> {
  const current = await pool.query<{ metadata: unknown }>(
    'SELECT metadata FROM remote_agent_messages WHERE id = $1',
    [messageId]
  );
  const record = readTurn(current.rows[0]?.metadata);
  if (record?.id !== turnId || record.state !== from) return false;
  const next = change(record);
  if (next === null) return false;
  return patchMessage(
    messageId,
    { turn: next },
    `${turnField('id')} = $3 AND ${turnField('state')} = $4`,
    [turnId, from]
  );
}

/** A running turn showed a sign of life. */
export function touchTurnRecord(
  messageId: string,
  turnId: string,
  nowMs: number
): Promise<boolean> {
  return rewriteTurn(messageId, turnId, 'running', record => ({
    ...record,
    lastActivityAt: iso(nowMs),
  }));
}

/** A running turn ended in this process: answered or stopped. */
export function finishTurnRecord(
  messageId: string,
  turnId: string,
  state: 'answered' | 'stopped'
): Promise<boolean> {
  return rewriteTurn(messageId, turnId, 'running', record => ({ ...record, state }));
}

/** A turn a restart cut off is continued by the engine — once. */
export function markTurnContinued(
  messageId: string,
  turnId: string,
  nowMs: number
): Promise<boolean> {
  return rewriteTurn(messageId, turnId, 'running', record =>
    record.continued === true
      ? null
      : { ...record, state: 'continued', continued: true, lastActivityAt: iso(nowMs) }
  );
}

/** The continuation of turn `turnId` has started: it is running again. */
export function resumeTurnRecord(
  messageId: string,
  turnId: string,
  nowMs: number,
  bootId: string = CURRENT_BOOT_ID
): Promise<boolean> {
  return rewriteTurn(messageId, turnId, 'continued', record => ({
    ...record,
    state: 'running',
    lastActivityAt: iso(nowMs),
    bootId,
  }));
}

/**
 * A turn a restart cut off is not continued: too old, or continued once already. `from` is
 * the state it was cut off in — `running`, or `continued` when the restart came between
 * marking its continuation and starting it.
 */
export function markTurnInterrupted(
  messageId: string,
  turnId: string,
  from: 'running' | 'continued' = 'running'
): Promise<boolean> {
  return rewriteTurn(messageId, turnId, from, record => ({
    ...record,
    state: 'interrupted',
  }));
}

/**
 * After a restart, the turns it cut off: recorded running, or marked for continuation by a
 * previous start that died before the continuation began.
 */
export async function listCutOffTurns(): Promise<RunningTurn[]> {
  const result = await pool.query<{
    message_id: string;
    metadata: unknown;
    id: string;
    platform_conversation_id: string;
    platform_type: string;
    user_id: string | null;
    sender_id: string | null;
  }>(
    `SELECT m.id AS message_id, m.metadata, c.id, c.platform_conversation_id, c.platform_type,
            c.user_id, m.user_id AS sender_id
     FROM remote_agent_messages m
     JOIN remote_agent_conversations c ON c.id = m.conversation_id
     WHERE m.role = 'user' AND ${turnField('state', 'm.metadata')} IN ('running', 'continued')
       AND c.deleted_at IS NULL`,
    []
  );
  return result.rows.flatMap(row => {
    const record = readTurn(row.metadata);
    if (record === undefined) return [];
    return [
      {
        messageId: row.message_id,
        record,
        conversationDbId: row.id,
        platformConversationId: row.platform_conversation_id,
        platformType: row.platform_type,
        userId: row.user_id,
        sender: row.sender_id,
      },
    ];
  });
}
