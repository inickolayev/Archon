/**
 * ChessWin (chesswin-factory#46): a chat turn that starts from the queue.
 *
 * Every message to a chat is saved `queued` and dispatched as a "drain": a lock handler that,
 * when it gets the conversation, takes everything still queued and answers it as one turn.
 * The lock manager keeps at most one drain waiting per conversation and sender (`coalesce`),
 * so the messages a running turn did not take become one next turn, never a turn each. A
 * turn answers one sender's messages, in that sender's name: another sender's wait for their
 * own drain, which the lock runs after this one. A drain
 * that finds nothing left — the running turn took it all, or it was taken back — does
 * nothing.
 *
 * The turn itself is the ordinary `handleMessage` turn (the caller's `run`), given the turn's
 * inbox, so messages sent while it runs are handed into it (`turn-inbox.ts`).
 */
import { createLogger } from '@archon/paths';
import type { AttachedFile } from '../types';
import * as store from '../utils/conversation-queue-store';
import { openTurnInbox, type TurnInbox } from './turn-inbox';
import { type TurnModelChoice, readTurnModel } from './turn-model';
import { messagesForNewTurn, removeFiles, takeAttachments } from './turn-input';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator.queued-turn');
  return cachedLog;
}

/** What a chat turn started from the queue carries into `handleMessage`. */
export interface ChatTurnContext {
  /** The turn the messages handed into it are marked as delivered into. */
  readonly turnId: string;
  readonly inbox: TurnInbox;
  /** The chat's model choice when the turn started; undefined: the personal default. */
  readonly turnModel?: TurnModelChoice;
}

export interface QueuedTurnExtra {
  attachedFiles?: AttachedFile[];
  chatTurn: ChatTurnContext;
}

export interface QueuedTurnInput {
  conversationDbId: string;
  /** The lock manager's id for this turn: what a stop names and what messages are marked with. */
  turnId: string;
  /** The turn's stop; a turn that ends with it aborted is recorded as stopped. */
  signal: AbortSignal;
  /**
   * The drain waited behind a running turn (or a restart): what it takes are leftovers,
   * marked `merged` even when there is only one. A drain that started at once takes the
   * message that started it, marked `delivered`, unless several were waiting.
   */
  behind: boolean;
  /** Whose messages the turn answers: the actor the caller runs it as. */
  sender: store.Sender;
  /** Runs the turn — `handleMessage` with these extra context fields. */
  run: (message: string, extra: QueuedTurnExtra) => Promise<void>;
  now?: () => number;
}

/** The lock's coalescing key of a drain: drains of one sender join, of two never do. */
export function drainLockKey(sender: store.Sender): string {
  return `drain:${JSON.stringify(sender)}`;
}

/** Take every queued message of the sender in the conversation for this turn, oldest first. */
async function takeForTurn(
  conversationDbId: string,
  turnId: string,
  behind: boolean,
  sender: store.Sender
): Promise<store.QueuedMessage[]> {
  const waiting = await store.listQueuedMessages(conversationDbId, sender);
  const state = behind || waiting.length > 1 ? 'merged' : 'delivered';
  const taken: store.QueuedMessage[] = [];
  for (const message of waiting) {
    if (await store.takeQueued(message.id, state, turnId)) taken.push(message);
  }
  return taken;
}

/** Run one turn from the queue. `nothing` when the queue was empty by then. */
export async function runQueuedTurn(input: QueuedTurnInput): Promise<'ran' | 'nothing'> {
  const { conversationDbId, turnId, signal, behind, sender, run } = input;
  const now = input.now ?? Date.now;
  const taken = await takeForTurn(conversationDbId, turnId, behind, sender);
  const first = taken[0];
  if (first === undefined) {
    getLog().debug({ conversationDbId, turnId }, 'queued_turn.nothing_waiting');
    return 'nothing';
  }
  await store.startTurnRecord(first.id, turnId, now());
  const files = taken.flatMap(m => takeAttachments(m.id));
  const turnModel = await readTurnModel(conversationDbId);
  const inbox = openTurnInbox({
    conversationDbId,
    turnId,
    recordMessageId: first.id,
    sender,
    now,
  });
  getLog().info({ conversationDbId, turnId, messages: taken.length }, 'queued_turn.started');
  try {
    await run(messagesForNewTurn(taken), {
      ...(files.length > 0 ? { attachedFiles: files } : {}),
      chatTurn: { turnId, inbox, ...(turnModel !== undefined ? { turnModel } : {}) },
    });
  } finally {
    await inbox.close();
    await store
      .finishTurnRecord(first.id, turnId, signal.aborted ? 'stopped' : 'answered')
      .catch((error: unknown) => {
        getLog().error({ err: error, conversationDbId, turnId }, 'queued_turn.record_failed');
      });
    // After the turn, not before: the agent reads the files while it runs.
    await removeFiles(files);
  }
  return 'ran';
}
