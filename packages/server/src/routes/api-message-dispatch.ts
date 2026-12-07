import { unlink } from 'fs/promises';
import {
  handleMessage,
  isTelegramConversationId,
  type AttachedFile,
  type ConversationLockManager,
  type HandleMessageContext,
  type IPlatformAdapter,
} from '@archon/core';
import type { ChatOperations } from '@archon/core/conversations/chat-delegation';
import type { ChildTurnOutcome } from '@archon/core/conversations/child-turn-notice';
import * as conversationDb from '@archon/core/db/conversations';
import {
  drainLockKey,
  notifyQueued,
  runContinuedTurn,
  runQueuedTurn,
  type Sender,
} from '@archon/core/utils/chat-turns';
import { MirrorBuffer, withOutboundMirror } from '../adapters/mirror';
import type { WebAdapter } from '../adapters/web';
import { notifyParentOfTurn, type ChildTurnEnd } from '../chat-delegation/notify-parent';
import { getLog } from './api-route-kit';

/**
 * The Telegram adapter, read at delivery time rather than captured at
 * registration: routes are registered before the HTTP listener starts and
 * Telegram starts after it, so a value taken then would always be null.
 */
export type TelegramAdapterSource = () => IPlatformAdapter | null;

/**
 * The Telegram adapter to mirror this conversation's replies to, or null when
 * the conversation is not Telegram-born (or the bot is not running).
 */
async function resolveTelegramMirror(
  conversationId: string,
  getTelegramAdapter: TelegramAdapterSource | undefined
): Promise<{ adapter: IPlatformAdapter; buffer: MirrorBuffer } | null> {
  const adapter = getTelegramAdapter?.() ?? null;
  if (adapter === null || !isTelegramConversationId(conversationId)) return null;
  try {
    const conversation = await conversationDb.findConversationByPlatformId(conversationId);
    if (conversation?.platform_type !== 'telegram') return null;
  } catch (error) {
    getLog().warn({ err: error, conversationId }, 'telegram_mirror.lookup_failed');
    return null;
  }
  return { adapter, buffer: new MirrorBuffer() };
}

/**
 * ChessWin (chesswin-factory#46): the message was saved queued in this conversation. The
 * dispatch is then a drain: it joins the conversation's waiting drain of the same sender,
 * and when it runs it answers whatever that sender still has queued — the message text
 * passed to the dispatch is not used. Attachments are not passed either: they wait in core
 * under the message's id. Another sender's drain is a turn of its own, in their name.
 */
export interface QueuedDispatch {
  conversationDbId: string;
  /** The message's sender (`user_id`), whose name `extraContext.actor` is. */
  sender: Sender;
  /** Messages queued before a restart wait behind whatever ran then: merged, never delivered. */
  behind?: boolean;
  /**
   * Not a drain but the continuation of a turn a restart cut off (`turn-continuation.ts`):
   * the turn whose record is on `recordMessageId`, continued under its own id. It does not
   * join a waiting drain — the drain goes after it.
   */
  continuation?: { recordMessageId: string; turnId: string };
}

/**
 * ChessWin (chesswin-factory#47): chats that drive chats. A turn gets the operations its chat
 * tools run on, and when a turn is over its parent chat, if it has one, is told
 * (`chat-delegation/notify-parent.ts`). `notify` is replaced only in tests.
 */
export interface ChatDelegationHost {
  operations: ChatOperations;
  notify?: (end: ChildTurnEnd) => Promise<unknown>;
}

function turnOutcome(failed: boolean, signal: AbortSignal): ChildTurnOutcome {
  if (failed) return 'failed';
  return signal.aborted ? 'stopped' : 'answered';
}

// Shared lock/dispatch/error handling for message and workflow endpoints

export function createOrchestratorDispatch(
  webAdapter: WebAdapter,
  lockManager: ConversationLockManager,
  getTelegramAdapter?: TelegramAdapterSource,
  delegation?: ChatDelegationHost
) {
  /** Remove the uploads after the turn: the agent reads them while it runs. */
  async function removeUploads(
    conversationId: string,
    files: readonly AttachedFile[] | undefined
  ): Promise<void> {
    // The directory is shared with uploads that have not written their first file yet.
    for (const f of files ?? []) {
      await unlink(f.path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') {
          getLog().warn({ err, filePath: f.path, conversationId }, 'upload.cleanup_failed');
        }
      });
    }
  }

  const tellParent =
    delegation === undefined
      ? undefined
      : (delegation.notify ??
        ((end: ChildTurnEnd) => notifyParentOfTurn(end, dispatchToOrchestrator)));
  return dispatchToOrchestrator;

  async function dispatchToOrchestrator(
    conversationId: string,
    message: string,
    extraContext: Omit<HandleMessageContext, 'isolationHints'>,
    filesToCleanup?: AttachedFile[],
    queue?: QueuedDispatch
  ): Promise<{ accepted: boolean; status: string; turnId: string }> {
    // A conversation born in Telegram is answered in Telegram too, even when
    // the question was typed in the browser — the person on the phone must not
    // be left staring at their own unanswered message. The web delivery is
    // unconditional; the mirror is best effort and only ever logged.
    const telegramMirror = await resolveTelegramMirror(conversationId, getTelegramAdapter);
    // ChessWin (chesswin-factory#46): a turn running now takes it at its next step.
    if (queue !== undefined) notifyQueued(queue.conversationDbId);
    // Set once the lock answers: a drain that had to wait takes leftovers (merged).
    let behind = queue?.behind === true;

    const result = await lockManager.acquireLock(
      conversationId,
      async (signal, turnId) => {
        // Emit lock:true at handler start so the UI knows processing has begun, and which
        // turn a Stop names. Fire-and-forget: with no SSE stream connected yet, it is buffered.
        webAdapter.emitLockEvent(conversationId, true, turnId);
        // ChessWin (#47): whether a turn ran — a drain that found nothing ran none — and how.
        let ran = true;
        let failed = false;
        try {
          const deliverTo =
            telegramMirror === null
              ? webAdapter
              : withOutboundMirror(webAdapter, (text, metadata) => {
                  telegramMirror.buffer.capture(text, metadata);
                });
          const context = {
            isolationHints: { workflowType: 'thread' as const, workflowId: conversationId },
            ...extraContext,
            ...(delegation !== undefined ? { chatOperations: delegation.operations } : {}),
            abortSignal: signal,
          };
          if (queue === undefined) {
            await handleMessage(deliverTo, conversationId, message, context);
          } else if (queue.continuation !== undefined) {
            const continued = await runContinuedTurn({
              conversationDbId: queue.conversationDbId,
              turnId: queue.continuation.turnId,
              recordMessageId: queue.continuation.recordMessageId,
              sender: queue.sender,
              signal,
              // The note is the engine's, not the operator's: the chat shows the notice instead.
              run: (note, extra) =>
                handleMessage(deliverTo, conversationId, note, {
                  ...context,
                  ...extra,
                  userMessagePersisted: true,
                }),
            });
            ran = continued === 'ran';
          } else {
            const drained = await runQueuedTurn({
              conversationDbId: queue.conversationDbId,
              turnId,
              signal,
              behind,
              sender: queue.sender,
              run: (queuedMessage, extra) =>
                handleMessage(deliverTo, conversationId, queuedMessage, {
                  ...context,
                  ...extra,
                  userMessagePersisted: true,
                }),
            });
            ran = drained === 'ran';
          }
        } catch (error) {
          failed = true;
          getLog().error({ err: error, conversationId }, 'handle_message_failed');
          try {
            await webAdapter.emitSSE(
              conversationId,
              JSON.stringify({
                type: 'error',
                message: `Failed to process message: ${(error as Error).message ?? 'unknown error'}. Try /reset if the problem persists.`,
                classification: 'transient',
                timestamp: Date.now(),
              })
            );
          } catch (sseError) {
            getLog().error({ err: sseError, conversationId }, 'sse_error_emit_failed');
          }
        } finally {
          // Flush after the turn, not per chunk: streaming sends the answer one
          // delta at a time and a phone should get one message, not fifty.
          if (telegramMirror !== null) {
            for (const mirrored of telegramMirror.buffer.take()) {
              try {
                await telegramMirror.adapter.sendMessage(conversationId, mirrored.text);
              } catch (mirrorError) {
                // Never fails the web answer — it is already delivered.
                getLog().error(
                  { err: mirrorError, conversationId },
                  'telegram_mirror.delivery_failed'
                );
              }
            }
          }
          await webAdapter.emitLockEvent(conversationId, false);
          // ChessWin (#47): after the answer is saved (the lock release persists it), the
          // parent chat hears the turn is over. Never throws; the parent's dispatch only
          // asks its own lock, so this turn's release is not held up.
          if (tellParent !== undefined && ran) {
            try {
              await tellParent({
                conversationId,
                turnId,
                outcome: turnOutcome(failed, signal),
                actor: extraContext.actor,
              });
            } catch (notifyError) {
              // The child's turn is over and answered: telling its parent never undoes that.
              getLog().error(
                { err: notifyError, conversationId },
                'chat_delegation.notify_parent_failed'
              );
            }
          }
        }
      },
      {
        // ChessWin (chesswin-factory#46): a drain joins only its own sender's waiting drain.
        ...(queue === undefined || queue.continuation !== undefined
          ? {}
          : { coalesce: drainLockKey(queue.sender) }),
        // Clean up uploaded files AFTER handleMessage completes so the AI subprocess
        // has had a chance to read them. Doing this in the HTTP handler's finally block
        // would delete files while the fire-and-forget lock handler is still running.
        // After the turn this dispatch started or joined: a joining handler never runs.
        afterTurn: () => removeUploads(conversationId, filesToCleanup),
      }
    );
    if (result.status === 'queued-conversation') behind = true;

    if (result.status === 'queued-conversation' || result.status === 'queued-capacity') {
      // Intentionally fire-and-forget: the lock-acquire signal (locked: true) is sent
      // optimistically so the UI shows a queued state immediately. It is not awaited
      // because we want the HTTP response to return before the SSE write completes.
      // The lock-release signal (locked: false) IS awaited inside the task callback
      // above to guarantee ordering — all tool results and flush must precede the
      // release event on the SSE stream.
      webAdapter.emitLockEvent(conversationId, true);
    }

    return { accepted: true, status: result.status, turnId: result.turnId };
  }
}

export type OrchestratorDispatch = ReturnType<typeof createOrchestratorDispatch>;
