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
 * and is confirmed only by proof the agent read it: the agent finished a step after the
 * hand-over (a tool returned) and then started another (text, thought or a tool call). More
 * text of the reply being written when it was pushed proves nothing: the provider reads its
 * input between steps. Handed over but not confirmed when the turn ends (it ended first, or
 * was stopped), refused by the provider's runtime, or caught in a hand-over that failed
 * partway, it goes back to `queued`, and the next turn takes it with the rest. A message the
 * agent did read in its last step is then answered twice; that is the price of never losing
 * one (review of #46). A restart that cuts the turn leaves it `delivered` and unconfirmed;
 * recovery puts it back in the queue (`turn-continuation.ts`).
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
export const ACTIVITY_WRITE_INTERVAL_MS = 30_000;

/** Chunks the agent writes: after a finished step, they belong to a step that read its input. */
const AGENT_ACTIVITY: ReadonlySet<MessageChunk['type']> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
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
  /** A step of the agent ended after this was pushed: its next output read it. */
  stepEnded?: true;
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
  /** Only this sender's messages are handed in; another sender's wait for their own turn. */
  sender: store.Sender;
  now?: () => number;
  /** How often the record is checked for a write when no chunk comes (tests shorten it). */
  activityIntervalMs?: number;
}

export function openTurnInbox(input: TurnInboxInput): TurnInbox {
  const { conversationDbId, turnId, recordMessageId, sender } = input;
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

  async function handOver(open: TurnMessageQueue): Promise<void> {
    signal.dirty = false;
    const taken: (store.QueuedMessage & { files: AttachedFile[] })[] = [];
    const handed = (): Handed[] => taken.map(m => ({ messageId: m.id, files: m.files }));
    try {
      for (const message of await store.listQueuedMessages(conversationDbId, sender)) {
        if (await store.takeQueued(message.id, 'delivered', turnId)) {
          taken.push({ ...message, files: takeAttachments(message.id) });
        }
      }
      if (taken.length === 0) return;
      const text = messagesForRunningTurn(
        taken,
        taken.flatMap(m => m.files)
      );
      if (!open.push(text)) {
        await giveBack(handed());
        return;
      }
    } catch (error) {
      // Nothing of this hand-over reached the agent: all of it goes back, and the next step
      // looks again.
      signal.dirty = true;
      await giveBack(handed()).catch((giveBackError: unknown) => {
        getLog().error({ ...log, err: giveBackError }, 'turn_inbox.give_back_failed');
      });
      throw error;
    }
    unconfirmed = [...unconfirmed, ...handed()];
    getLog().info({ ...log, count: taken.length }, 'turn_inbox.handed_over');
  }

  /** The agent's output after a finished step: what was pushed before it, it has read. */
  async function confirmRead(): Promise<void> {
    const read = unconfirmed.filter(h => h.stepEnded === true);
    if (read.length === 0) return;
    unconfirmed = unconfirmed.filter(h => h.stepEnded !== true);
    delivered.push(...read.flatMap(h => h.files));
    for (const { messageId } of read) await store.confirmDelivered(messageId, turnId);
  }

  async function touch(): Promise<void> {
    const at = now();
    if (at - lastActivityWrite < ACTIVITY_WRITE_INTERVAL_MS) return;
    lastActivityWrite = at;
    await store.touchTurnRecord(recordMessageId, turnId, at);
  }

  // The record moves while the turn is open even through a long tool call with no chunks:
  // another process on the same database tells a live turn from a cut one by it (review #46).
  const heartbeat = setInterval(() => {
    touch().catch((error: unknown) => {
      getLog().warn({ ...log, err: error }, 'turn_inbox.touch_failed');
    });
  }, input.activityIntervalMs ?? ACTIVITY_WRITE_INTERVAL_MS);
  heartbeat.unref?.();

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
        if (AGENT_ACTIVITY.has(chunk.type)) await confirmRead();
        if (chunk.type === 'tool_call_update') {
          unconfirmed = unconfirmed.map(h => ({ ...h, stepEnded: true as const }));
        }
        if (endsStep(chunk) && channel !== undefined && !closed && signal.dirty) {
          await handOver(channel);
        }
      } catch (error) {
        // The turn goes on; whatever was not handed over stays queued for the next one.
        getLog().warn({ ...log, err: error }, 'turn_inbox.observe_failed');
      }
    },

    async close(): Promise<void> {
      closed = true;
      clearInterval(heartbeat);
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
