/**
 * ChessWin (chesswin-factory#46): messages sent to a chat while its turn runs, handed to the
 * agent inside that turn.
 *
 * A running chat turn opens one inbox. A message sent meanwhile is saved `queued` and the
 * inbox is told (`notifyQueued`); it stays queued until the turn's stream shows the agent
 * finished a step — a tool result, or more of its text — and is handed over then, through
 * the provider's `turnMessages` channel, which the agent reads at its next step.
 *
 * Why at a step and not at once: once a text is in the provider's queue it cannot be taken
 * out, so handing over at once would make "take it back before the agent has it" a promise
 * the engine cannot keep. Waiting for a step gives the operator that window, as typing ahead
 * in Claude Code does; the price is that a message may land one step later.
 *
 * A handed-over message is marked `delivered` at once — so it can no longer be taken back —
 * and is confirmed by the agent's next event. Handed over but not confirmed when the turn
 * ends (it ended first, or was stopped), or refused by the provider's runtime, it goes back
 * to `queued`, and the next turn takes it with the rest.
 */
import {
  createTurnMessageQueue,
  TURN_MESSAGE_REFUSED_WARNING_CODE,
  type MessageChunk,
  type TurnMessageQueue,
} from '@archon/provider-contract';
import { createLogger } from '@archon/paths';
import type { AttachedFile } from '../types';
import * as store from '../utils/conversation-queue-store';
import {
  messagesForRunningTurn,
  rememberAttachments,
  removeFiles,
  takeAttachments,
} from './turn-input';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator.turn-inbox');
  return cachedLog;
}

/** `lastActivityAt` is written at most this often: it dates an interruption, not a step. */
const ACTIVITY_WRITE_INTERVAL_MS = 30_000;

/** Chunks that show the agent did something after a hand-over. */
const AGENT_ACTIVITY: ReadonlySet<MessageChunk['type']> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
]);

/** Chunks that end a step of the agent: a tool returned, or it is writing again. */
function endsStep(chunk: MessageChunk): boolean {
  return chunk.type === 'tool_call_update' || chunk.type === 'agent_message_chunk';
}

export interface TurnInbox {
  /**
   * The channel to give a provider that takes messages into a live turn. Until it is asked
   * for, nothing is handed over: a provider without the capability leaves every message
   * to the next turn.
   */
  attach(): AsyncIterable<string>;
  /** Every chunk of the turn's stream, in order. Never throws. */
  observe(chunk: MessageChunk): Promise<void>;
  /** The turn is over. Never throws. */
  close(): Promise<void>;
}

interface Handed {
  messageId: string;
  files: AttachedFile[];
}

/** Open inboxes by conversation (DB id): at most one turn runs per conversation. */
const openInboxes = new Map<string, { dirty: boolean }>();

/** A message was saved queued in this conversation: its running turn, if any, looks again. */
export function notifyQueued(conversationDbId: string): void {
  const inbox = openInboxes.get(conversationDbId);
  if (inbox !== undefined) inbox.dirty = true;
}

export interface TurnInboxInput {
  conversationDbId: string;
  /** The turn messages are marked as delivered into. */
  turnId: string;
  /** The message that carries the turn's record. */
  recordMessageId: string;
  now?: () => number;
}

export function openTurnInbox(input: TurnInboxInput): TurnInbox {
  const { conversationDbId, turnId, recordMessageId } = input;
  const now = input.now ?? Date.now;
  // Dirty from the start: something may have been queued while the turn was being set up.
  const signal = { dirty: true };
  openInboxes.set(conversationDbId, signal);
  let channel: TurnMessageQueue | undefined;
  let closed = false;
  let lastActivityWrite = now();
  let unconfirmed: Handed[] = [];
  const delivered: AttachedFile[] = [];
  const log = { conversationDbId, turnId };

  async function giveBack(handed: readonly Handed[]): Promise<void> {
    for (const { messageId, files } of handed) {
      await store.returnToQueue(messageId, turnId);
      rememberAttachments(messageId, files);
    }
  }

  async function handOver(): Promise<void> {
    if (channel === undefined || closed || !signal.dirty) return;
    signal.dirty = false;
    const taken: (store.QueuedMessage & { files: AttachedFile[] })[] = [];
    for (const message of await store.listQueuedMessages(conversationDbId)) {
      if (await store.takeQueued(message.id, 'delivered', turnId)) {
        taken.push({ ...message, files: takeAttachments(message.id) });
      }
    }
    if (taken.length === 0) return;
    const handed = taken.map(m => ({ messageId: m.id, files: m.files }));
    const text = messagesForRunningTurn(
      taken,
      taken.flatMap(m => m.files)
    );
    if (!channel.push(text)) {
      await giveBack(handed);
      return;
    }
    unconfirmed = [...unconfirmed, ...handed];
    getLog().info({ ...log, count: handed.length }, 'turn_inbox.handed_over');
  }

  async function touch(): Promise<void> {
    const at = now();
    if (at - lastActivityWrite < ACTIVITY_WRITE_INTERVAL_MS) return;
    lastActivityWrite = at;
    await store.touchTurnRecord(recordMessageId, turnId, at);
  }

  return {
    attach(): AsyncIterable<string> {
      channel ??= createTurnMessageQueue();
      return channel;
    },

    async observe(chunk): Promise<void> {
      try {
        await touch();
        if (chunk.type === 'warning' && chunk.code === TURN_MESSAGE_REFUSED_WARNING_CODE) {
          getLog().warn({ ...log, count: unconfirmed.length }, 'turn_inbox.refused');
          const refused = unconfirmed;
          unconfirmed = [];
          await giveBack(refused);
          return;
        }
        if (AGENT_ACTIVITY.has(chunk.type) && unconfirmed.length > 0) {
          delivered.push(...unconfirmed.flatMap(h => h.files));
          unconfirmed = [];
        }
        if (endsStep(chunk)) await handOver();
      } catch (error) {
        // The turn goes on; whatever was not handed over stays queued for the next one.
        getLog().warn({ ...log, err: error }, 'turn_inbox.observe_failed');
      }
    },

    async close(): Promise<void> {
      closed = true;
      channel?.close();
      if (openInboxes.get(conversationDbId) === signal) openInboxes.delete(conversationDbId);
      try {
        await giveBack(unconfirmed);
        unconfirmed = [];
      } catch (error) {
        getLog().error({ ...log, err: error }, 'turn_inbox.give_back_failed');
      }
      await removeFiles(delivered);
    },
  };
}
