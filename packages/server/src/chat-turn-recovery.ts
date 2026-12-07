/**
 * ChessWin (chesswin-factory#46): at server start, the chats pick up where the restart left
 * them — the cut-off turns are continued or marked interrupted, the queues are drained
 * (`turn-continuation.ts` in core decides; this file wires it to the server).
 *
 * Every turn is put in the conversation's lock through the same dispatch the browser uses,
 * so a chat born in Telegram is answered on the phone too. What recovery itself says — the
 * continuation notice, the branch line of the push before it (#45) — is saved in the
 * chat's history as it is said, and sent to Telegram for a Telegram chat.
 */
import type { ConversationLockManager, IPlatformAdapter } from '@archon/core';
import * as conversationDb from '@archon/core/db/conversations';
import * as messageDb from '@archon/core/db/messages';
import {
  finishChatBranchTurn,
  recoverChatTurns,
  type ConversationRef,
  type RecoveryDeps,
  type Sender,
} from '@archon/core/utils/chat-turns';
import type { WebAdapter } from './adapters/web';
import { notifyParentOfTurn, type ChildTurnEnd } from './chat-delegation/notify-parent';
import {
  createOrchestratorDispatch,
  type ChatDelegationHost,
  type OrchestratorDispatch,
} from './routes/api-message-dispatch';
import { getLog } from './server-log';

/** The category of what recovery says in a chat; not `system_*`, which the console hides. */
export const CHAT_TURN_NOTICE_CATEGORY = 'chat_turn_restart';

type Dispatch = (...args: Parameters<OrchestratorDispatch>) => ReturnType<OrchestratorDispatch>;

export interface ChatTurnRecoveryHost {
  dispatch: Dispatch;
  /** Read when used: Telegram may start after the listener. */
  getTelegramAdapter: () => Pick<IPlatformAdapter, 'sendMessage'> | null;
  /** ChessWin (chesswin-factory#47): a turn the restart ended for good is told to its parent. */
  interrupted?: (end: ChildTurnEnd) => Promise<unknown>;
}

/** The turn runs in its sender's name; a message without one, in the chat owner's. */
function actorOf(
  conversation: ConversationRef,
  sender: Sender
): {
  actor: { kind: 'user'; userId: string } | { kind: 'unidentified' };
} {
  const userId = sender ?? conversation.userId;
  return {
    actor:
      userId !== null && userId !== undefined ? { kind: 'user', userId } : { kind: 'unidentified' },
  };
}

function sayIn(host: ChatTurnRecoveryHost) {
  return async (conversation: ConversationRef, text: string): Promise<void> => {
    await messageDb.addMessage(conversation.conversationDbId, 'assistant', text, {
      category: CHAT_TURN_NOTICE_CATEGORY,
    });
    const telegram = conversation.platformType === 'telegram' ? host.getTelegramAdapter() : null;
    await telegram?.sendMessage(conversation.platformConversationId, text).catch((err: unknown) => {
      getLog().warn(
        { err, conversationId: conversation.platformConversationId },
        'chat_turn_recovery.telegram_notice_failed'
      );
    });
  };
}

export function chatTurnRecoveryDeps(host: ChatTurnRecoveryHost): RecoveryDeps {
  const say = sayIn(host);
  return {
    notice: say,
    pushChatBranch: async turn => {
      try {
        const conversation = await conversationDb.getConversationById(turn.conversationDbId);
        if (conversation === null) return;
        await finishChatBranchTurn(
          { sendMessage: async (_id, text) => say(turn, text) },
          turn.platformConversationId,
          conversation
        );
      } catch (err) {
        getLog().warn(
          { err, conversationDbId: turn.conversationDbId },
          'chat_turn_recovery.push_failed'
        );
      }
    },
    continueTurn: async turn => {
      await host.dispatch(turn.platformConversationId, '', actorOf(turn, turn.sender), undefined, {
        conversationDbId: turn.conversationDbId,
        continuation: { recordMessageId: turn.messageId, turnId: turn.record.id },
        sender: turn.sender,
      });
    },
    interrupted: async turn => {
      await host.interrupted?.({
        conversationId: turn.platformConversationId,
        turnId: turn.record.id,
        outcome: 'interrupted',
        actor: actorOf(turn, turn.sender).actor,
      });
    },
    drain: async conversation => {
      await host.dispatch(
        conversation.platformConversationId,
        '',
        actorOf(conversation, conversation.sender),
        undefined,
        {
          conversationDbId: conversation.conversationDbId,
          behind: true,
          sender: conversation.sender,
        }
      );
    },
  };
}

/** Run once at start. Never throws: a chat that cannot be recovered must not stop the server. */
export async function recoverChatTurnsAtStart(host: ChatTurnRecoveryHost): Promise<void> {
  try {
    await recoverChatTurns(chatTurnRecoveryDeps(host));
  } catch (err) {
    getLog().error({ err }, 'chat_turn_recovery.failed');
  }
}

/** The server's start: the web dispatch, which also answers a Telegram chat on the phone. */
export function startChatTurnRecovery(
  webAdapter: WebAdapter,
  lockManager: ConversationLockManager,
  getTelegramAdapter: () => IPlatformAdapter | null,
  delegation?: ChatDelegationHost
): Promise<void> {
  const dispatch = createOrchestratorDispatch(
    webAdapter,
    lockManager,
    getTelegramAdapter,
    delegation
  );
  return recoverChatTurnsAtStart({
    dispatch,
    getTelegramAdapter,
    ...(delegation !== undefined
      ? { interrupted: (end: ChildTurnEnd) => notifyParentOfTurn(end, dispatch) }
      : {}),
  });
}
