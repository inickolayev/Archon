/**
 * ChessWin (chesswin-factory#47): a child chat's turn has ended — its parent hears of it.
 *
 * Called by the dispatch once a turn of a chat is over (`api-message-dispatch.ts`), and at
 * server start for a turn the restart cut off and did not continue (`chat-turn-recovery.ts`).
 * The notice (`child-turn-notice.ts`) is saved in the parent's history as a queued message and
 * dispatched exactly as a person's message is: a free parent starts a turn with it, a parent
 * answering takes it at its next step (#46). Only the direct parent is told; the parent's own
 * turn, when it ends, tells its parent in the same way.
 *
 * The notice is said in the name of the person the chats act for — the parent's owner, else
 * the child's turn's person: a chat's turn answers one sender (#46), so a parent answering that
 * person takes the notice into its running turn, and a free one starts its turn as that person.
 * No new rights: the parent wakes only when the child's turn ran for the parent's owner (or the
 * parent has none). A child someone else drove leaves its notice held for the owner, unwoken.
 *
 * The brake: past `maxUnattendedWakes()` machine wakes in a row, the notice is still saved —
 * held, outside the queue, until the person's next message lets it in — but wakes nobody, and
 * the chat says so once.
 */
import type { RunActor } from '@archon/core';
import { conversationParentId } from '@archon/core/conversations/chat-parent';
import {
  CHILD_TURN_SOURCE,
  childTurnNotice,
  maxUnattendedWakes,
  readChildTurn,
  wakesHeldNotice,
  type ChildTurnOutcome,
} from '@archon/core/conversations/child-turn-notice';
import { readChatBranchHead } from '@archon/core/conversations/chat-branch-push';
import { countUnattendedWakes, heldDeliveryMetadata } from '@archon/core/conversations/chat-wakes';
import * as conversationDb from '@archon/core/db/conversations';
import * as messageDb from '@archon/core/db/messages';
import { queuedDeliveryMetadata } from '@archon/core/utils/chat-turns';
import { getLog } from '../server-log';

/** How much of the child's history is read for its last turn. */
const HISTORY_LIMIT = 200;

export interface ChildTurnEnd {
  /** The child's platform id, as the dispatch and the chat tools name it. */
  conversationId: string;
  /** The lock manager's id of the turn, when known: where its messages begin. */
  turnId?: string;
  outcome: ChildTurnOutcome;
  /** Who the child's turn ran for; the parent's turn runs for the parent's owner first. */
  actor: RunActor;
}

/** The dispatch a notice wakes the parent through: the queued road of a person's message. */
export type ParentDispatch = (
  conversationId: string,
  message: string,
  extra: { actor: RunActor },
  files: undefined,
  queue: { conversationDbId: string; sender: string | null }
) => Promise<unknown>;

export type NotifyResult = 'notified' | 'held' | 'none';

async function notify(end: ChildTurnEnd, dispatch: ParentDispatch): Promise<NotifyResult> {
  const child = await conversationDb.findConversationByPlatformId(end.conversationId);
  if (child === null) return 'none';
  const parentId = await conversationParentId(child.id);
  if (parentId === null) return 'none';
  const parent = await conversationDb.getConversationById(parentId);
  if (parent === null || parent.deleted_at !== null) return 'none';

  const turn = readChildTurn(await messageDb.listMessages(child.id, HISTORY_LIMIT), end.turnId);
  const text = childTurnNotice({
    conversationId: child.platform_conversation_id,
    title: child.title,
    outcome: end.outcome,
    turn,
    // From the engine's record of the branch, never from what the child wrote.
    branch: await readChatBranchHead(child),
  });

  const childPerson = end.actor.kind === 'user' ? end.actor.userId : null;
  const person = parent.user_id ?? childPerson;
  // Another person's turn does not run the parent with its owner's rights.
  const otherPerson = parent.user_id !== null && childPerson !== parent.user_id;
  const limit = maxUnattendedWakes();
  const woken = await countUnattendedWakes(parent.id);
  const braked = woken >= limit;
  const held = braked || otherPerson;
  const fields = {
    source: CHILD_TURN_SOURCE,
    childConversationId: child.platform_conversation_id,
    outcome: end.outcome,
  };
  // Held: outside the queue until a person writes in the parent (`chat-wakes.ts`).
  await messageDb.addMessage(
    parent.id,
    'user',
    text,
    held ? heldDeliveryMetadata(fields) : queuedDeliveryMetadata(fields),
    person ?? undefined
  );
  if (otherPerson) {
    getLog().info(
      { parentId: parent.id, childId: child.id, actor: end.actor.kind },
      'chat_delegation.wake_held_other_person'
    );
    return 'held';
  }
  if (braked) {
    if (woken === limit) await messageDb.addMessage(parent.id, 'assistant', wakesHeldNotice(limit));
    getLog().info({ parentId: parent.id, childId: child.id, woken }, 'chat_delegation.wake_held');
    return 'held';
  }

  const actor: RunActor = person !== null ? { kind: 'user', userId: person } : end.actor;
  await dispatch(parent.platform_conversation_id, text, { actor }, undefined, {
    conversationDbId: parent.id,
    sender: person,
  });
  getLog().info(
    { parentId: parent.id, childId: child.id, outcome: end.outcome },
    'chat_delegation.parent_notified'
  );
  return 'notified';
}

/** Tell the parent, if the chat has one. Never throws: the child's turn is already over. */
export async function notifyParentOfTurn(
  end: ChildTurnEnd,
  dispatch: ParentDispatch
): Promise<NotifyResult> {
  try {
    return await notify(end, dispatch);
  } catch (error) {
    getLog().error(
      { err: error, conversationId: end.conversationId },
      'chat_delegation.notify_failed'
    );
    return 'none';
  }
}
