/**
 * ChessWin (chesswin-factory#46): a Telegram message saved queued is answered from the queue,
 * the same way a message typed in the browser is (`api-message-dispatch.ts`).
 *
 * The dispatch joins the conversation's waiting drain of the same sender; a turn of that
 * sender running now takes the message at its next step. The phone's status line belongs to the turn that runs, not to
 * the message: a message that joins a waiting drain, or goes into the running turn, has no
 * turn of its own to show. So the line of this message (up only while a recording was being
 * transcribed) is taken down here, and the drain puts up its own when it starts.
 */
import type { TelegramAdapter } from '@archon/adapters';
import { handleMessage, type AttachedFile, type ConversationLockManager } from '@archon/core';
import {
  drainLockKey,
  notifyQueued,
  rememberAttachments,
  runQueuedTurn,
} from '@archon/core/utils/chat-turns';
import type { IPlatformAdapter } from '@archon/core';
import { createMessageErrorHandler } from '../chat-host/inbound';
import { getLog } from '../server-log';
import { createTurnStatus, withTurnStatus } from './telegram-status';

type TurnStatus = NonNullable<ReturnType<typeof createTurnStatus>>;

export interface QueuedTelegramMessage {
  lockManager: ConversationLockManager;
  telegramAdapter: TelegramAdapter;
  /** The Telegram adapter with its web mirror, before any status line is added. */
  mirrored: IPlatformAdapter;
  conversationId: string;
  conversationDbId: string;
  messageId: string;
  attachedFiles: AttachedFile[] | undefined;
  userId: string | undefined;
  /** This message's own status line (transcribing), taken down once it is queued. */
  messageStatus: TurnStatus | null;
}

export async function dispatchQueuedTelegramMessage(message: QueuedTelegramMessage): Promise<void> {
  const { lockManager, telegramAdapter, mirrored, conversationId, conversationDbId } = message;
  rememberAttachments(message.messageId, message.attachedFiles ?? []);
  notifyQueued(conversationDbId);
  await message.messageStatus?.clear();
  let behind = false;
  const sender = message.userId ?? null;
  const actor = message.userId
    ? { kind: 'user' as const, userId: message.userId }
    : { kind: 'unidentified' as const };
  try {
    const result = await lockManager.acquireLock(
      conversationId,
      async (signal, turnId) => {
        const status = createTurnStatus(id => telegramAdapter.statusTransport(id), conversationId);
        try {
          await runQueuedTurn({
            conversationDbId,
            turnId,
            signal,
            behind,
            sender,
            run: (text, extra) => {
              status?.begin();
              return handleMessage(withTurnStatus(mirrored, status), conversationId, text, {
                isolationHints: { workflowType: 'thread', workflowId: conversationId },
                actor,
                userMessagePersisted: true,
                abortSignal: signal,
                ...extra,
              });
            },
          });
        } finally {
          await status?.clear();
        }
      },
      { coalesce: drainLockKey(sender) }
    );
    if (result.status === 'queued-conversation') behind = true;
  } catch (err) {
    // The lock refused: the message stays queued, the next turn of this chat answers it.
    getLog().error({ err, conversationId }, 'telegram.queued_dispatch_failed');
    await createMessageErrorHandler('Telegram', telegramAdapter, conversationId)(err);
  }
}
