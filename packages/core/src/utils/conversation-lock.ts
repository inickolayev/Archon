/**
 * Conversation Lock Manager
 *
 * Manages non-blocking concurrent conversation handling with:
 * - Global concurrency limit (max N conversations simultaneously)
 * - Per-conversation ordering (messages process sequentially per conversation)
 * - Explicit queueing with observability
 */

import { randomUUID } from 'node:crypto';
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversation-lock');
  return cachedLog;
}

/**
 * Represents a queued message waiting for processing
 */
interface QueuedMessage {
  handler: LockHandler;
  turnId: string;
  timestamp: number;
  /** ChessWin (chesswin-factory#46): a later acquisition with this key joins this entry. */
  coalesce?: string;
  /** ChessWin (chesswin-factory#46): what every acquisition of this entry runs after it. */
  afterTurn?: readonly AfterTurn[];
}

type AfterTurn = () => Promise<void>;

/**
 * ChessWin (chesswin-factory#46): `coalesce` — the handler takes whatever is waiting for the
 * conversation when it starts (the queued-message drain), so a second one waiting behind the
 * same turn would find nothing. A coalescing acquisition joins the conversation's waiting
 * entry with the same key (`true` is one shared key) and answers with its turn id; drains
 * of different senders carry different keys, so a merged turn runs in one person's name.
 * `afterTurn` runs after the turn the acquisition started or joined — a joining caller's
 * own cleanup is not lost with its handler.
 */
export interface LockOptions {
  coalesce?: boolean | string;
  afterTurn?: AfterTurn;
}

function coalesceKey(options: LockOptions | undefined): string | undefined {
  if (options?.coalesce === true) return '';
  return typeof options?.coalesce === 'string' ? options.coalesce : undefined;
}

/** The handler, then each caller's `afterTurn`, whatever the handler did. */
function withAfterTurn(handler: LockHandler, afterTurn: readonly AfterTurn[]): LockHandler {
  if (afterTurn.length === 0) return handler;
  return async (signal, turnId) => {
    try {
      await handler(signal, turnId);
    } finally {
      for (const after of afterTurn) {
        await after().catch((error: unknown) => {
          getLog().error({ err: error, turnId }, 'after_turn_failed');
        });
      }
    }
  };
}

/**
 * Work run while holding a conversation's slot. The signal aborts when the operator
 * stops this turn through {@link ConversationLockManager.cancel}, which names it by
 * `turnId`; a handler that has nothing to stop may ignore both.
 */
export type LockHandler = (signal: AbortSignal, turnId: string) => Promise<void>;

/**
 * Result of acquiring a lock, indicating whether the message was started or queued
 */
export interface LockAcquisitionResult {
  status: 'started' | 'queued-conversation' | 'queued-capacity';
  /** Names this turn, started or queued, for {@link ConversationLockManager.cancel}. */
  turnId: string;
}

/**
 * Read-only view of conversation processing in this process. Timestamps are the
 * real acquisition and enqueue times; ages are measured from one clock read, so
 * they agree within a snapshot. Nothing in Archon acts on an age.
 */
export interface ConversationLockSnapshot {
  active: number;
  maxConcurrent: number;
  queuedTotal: number;
  /** Conversations holding a processing slot. */
  activeConversations: { conversationId: string; acquiredAt: string; ageMs: number }[];
  /** Conversations with messages waiting; empty queues are omitted. */
  queuedConversations: {
    conversationId: string;
    queuedMessages: number;
    oldestEnqueuedAt: string;
    oldestAgeMs: number;
  }[];
}

/** The active owner and when it acquired its slot, kept on one entry. */
interface ActiveConversation {
  promise: Promise<void>;
  acquiredAt: number;
  turnId: string;
  /** Aborts the active handler's signal; queued handlers get their own when they start. */
  controller: AbortController;
}

/**
 * Manages conversation locks for concurrent message processing
 */
export class ConversationLockManager {
  private activeConversations: Map<string, ActiveConversation>;
  private messageQueues: Map<string, QueuedMessage[]>;
  private maxConcurrent: number;
  private readonly now: () => number;

  /**
   * Creates a new ConversationLockManager
   * @param maxConcurrent - Maximum number of concurrent conversations (default: 10)
   * @param now - Clock in epoch milliseconds; tests inject a controlled one
   */
  constructor(maxConcurrent = 10, now: () => number = Date.now) {
    this.activeConversations = new Map<string, ActiveConversation>();
    this.messageQueues = new Map<string, QueuedMessage[]>();
    this.maxConcurrent = maxConcurrent;
    this.now = now;
    getLog().info({ maxConcurrent }, 'initialized');
  }

  /**
   * Acquire lock for conversation and execute handler
   * Non-blocking: returns immediately, handler executes async
   * @param conversationId - Unique conversation identifier
   * @param handler - Async function to execute
   */
  acquireLock(
    conversationId: string,
    handler: LockHandler,
    options?: LockOptions
  ): Promise<LockAcquisitionResult> {
    return this.admit(
      conversationId,
      handler,
      randomUUID(),
      coalesceKey(options),
      options?.afterTurn === undefined ? [] : [options.afterTurn]
    );
  }

  /** Start or queue one turn; a queued turn keeps the id its acquisition returned. */
  private async admit(
    conversationId: string,
    handler: LockHandler,
    turnId: string,
    coalesce?: string,
    afterTurn: readonly AfterTurn[] = []
  ): Promise<LockAcquisitionResult> {
    // Check if conversation already active - queue if yes
    if (this.activeConversations.has(conversationId)) {
      const waiting = this.queueMessage(conversationId, handler, turnId, coalesce, afterTurn);
      return { status: 'queued-conversation', turnId: waiting };
    }

    // Check if at max capacity - queue if yes
    if (this.activeConversations.size >= this.maxConcurrent) {
      getLog().info({ maxConcurrent: this.maxConcurrent, conversationId }, 'queued_at_capacity');
      const waiting = this.queueMessage(conversationId, handler, turnId, coalesce, afterTurn);
      return { status: 'queued-capacity', turnId: waiting };
    }

    // Execute immediately
    getLog().debug(
      { conversationId, active: this.activeConversations.size + 1, queued: this.getQueuedCount() },
      'conversation_started'
    );

    // Store Promise in Map BEFORE awaiting (prevents race conditions)
    const acquiredAt = this.now();
    const controller = new AbortController();
    const promise = withAfterTurn(handler, afterTurn)(controller.signal, turnId)
      .catch(error => {
        getLog().error({ err: error, conversationId }, 'conversation_handler_error');
      })
      .finally(() => {
        // Clean up active conversation
        this.activeConversations.delete(conversationId);
        getLog().debug(
          { conversationId, active: this.activeConversations.size, queued: this.getQueuedCount() },
          'conversation_completed'
        );

        // Process next queued message for this conversation
        this.processQueue(conversationId).catch(error => {
          getLog().error({ err: error, conversationId }, 'queue_processing_error');
        });

        // Also check if we can process any other queued conversations (global capacity freed up)
        this.processGlobalQueue().catch(error => {
          getLog().error({ err: error }, 'global_queue_processing_error');
        });
      });

    this.activeConversations.set(conversationId, { promise, acquiredAt, turnId, controller });

    // Fire-and-forget: don't await here, return immediately
    return { status: 'started', turnId };
  }

  /**
   * Stop one turn by aborting its signal, while it is the conversation's active handler.
   * Turns queued after it still run. Returns whether a stop was signalled: false when
   * that turn is not the active one (it ended, or has not started) or was already
   * stopped, so a repeated stop, or one that arrives after the queue handed the
   * conversation to the next turn, stops nothing.
   */
  cancel(conversationId: string, turnId: string): boolean {
    const active = this.activeConversations.get(conversationId);
    if (active?.turnId !== turnId || active.controller.signal.aborted) return false;
    active.controller.abort();
    getLog().info({ conversationId, turnId }, 'conversation_cancel_requested');
    return true;
  }

  /** ChessWin (chesswin-factory#46): the conversation's running turn, if one runs now. */
  activeTurn(conversationId: string): { turnId: string } | undefined {
    const active = this.activeConversations.get(conversationId);
    return active === undefined ? undefined : { turnId: active.turnId };
  }

  /**
   * Add message to conversation queue
   * @param conversationId - Unique conversation identifier
   * @param handler - Async function to queue
   * @returns The turn id of the queued entry: a coalescing one may join a waiting entry.
   */
  private queueMessage(
    conversationId: string,
    handler: LockHandler,
    turnId: string,
    coalesce?: string,
    afterTurn: readonly AfterTurn[] = []
  ): string {
    const queue = this.messageQueues.get(conversationId) ?? [];
    if (!this.messageQueues.has(conversationId)) {
      this.messageQueues.set(conversationId, queue);
    }
    const joinedAt =
      coalesce === undefined ? -1 : queue.findIndex(entry => entry.coalesce === coalesce);
    const joined = queue[joinedAt];
    if (joined !== undefined) {
      queue[joinedAt] = { ...joined, afterTurn: [...(joined.afterTurn ?? []), ...afterTurn] };
      getLog().debug({ conversationId, queueLength: queue.length }, 'message_coalesced');
      return joined.turnId;
    }
    queue.push({
      handler,
      turnId,
      timestamp: this.now(),
      ...(coalesce !== undefined ? { coalesce } : {}),
      ...(afterTurn.length > 0 ? { afterTurn } : {}),
    });
    getLog().debug({ conversationId, queueLength: queue.length }, 'message_queued');
    return turnId;
  }

  /**
   * Process next queued message for conversation if any exist
   * @param conversationId - Unique conversation identifier
   */
  private async processQueue(conversationId: string): Promise<void> {
    const queue = this.messageQueues.get(conversationId);
    if (!queue || queue.length === 0) {
      this.messageQueues.delete(conversationId);
      return;
    }

    const next = queue.shift();
    if (!next) return;
    const waitTime = this.now() - next.timestamp;
    getLog().debug({ conversationId, waitTimeMs: waitTime }, 'queued_message_processing');

    await this.admit(conversationId, next.handler, next.turnId, next.coalesce, next.afterTurn);
  }

  /**
   * Get current concurrency statistics
   * @returns Current state for observability
   */
  getStats(): ConversationLockSnapshot {
    const now = this.now();
    const activeConversations = Array.from(this.activeConversations.entries()).map(
      ([conversationId, { acquiredAt }]) => ({
        conversationId,
        acquiredAt: new Date(acquiredAt).toISOString(),
        ageMs: now - acquiredAt,
      })
    );
    // Queues are FIFO, so the first entry is the oldest. An emptied queue lingers
    // until the next processQueue pass; it carries no waiting message.
    const queuedConversations = Array.from(this.messageQueues.entries()).flatMap(
      ([conversationId, queue]) => {
        const oldest = queue[0];
        if (!oldest) return [];
        return [
          {
            conversationId,
            queuedMessages: queue.length,
            oldestEnqueuedAt: new Date(oldest.timestamp).toISOString(),
            oldestAgeMs: now - oldest.timestamp,
          },
        ];
      }
    );

    return {
      active: this.activeConversations.size,
      maxConcurrent: this.maxConcurrent,
      queuedTotal: this.getQueuedCount(),
      activeConversations,
      queuedConversations,
    };
  }

  /**
   * Helper to get total queued count
   */
  private getQueuedCount(): number {
    return Array.from(this.messageQueues.values()).reduce((sum, q) => sum + q.length, 0);
  }

  /**
   * Process queued messages from any conversation when global capacity available
   */
  private async processGlobalQueue(): Promise<void> {
    // Check if we have capacity
    if (this.activeConversations.size >= this.maxConcurrent) {
      return;
    }

    // Find first conversation with queued messages that's not currently active
    for (const [convId, queue] of this.messageQueues.entries()) {
      if (queue.length > 0 && !this.activeConversations.has(convId)) {
        await this.processQueue(convId);
        break; // Process one at a time
      }
    }
  }
}
