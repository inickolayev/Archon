/**
 * Who holds a branch a chat asks for (chesswin-factory#45): one branch, one live worker.
 *
 * The holder is the project's active isolation environment on that branch. Its worker is
 * live while a chat bound to it is neither deleted nor hidden (the engine has no other
 * archive), or while a run in it can still act: running, pending or paused. A failed run
 * counts as finished here, unlike for cleanup, which keeps a failed run's checkout for a
 * resume: a chat taking the worktree over keeps it too, edits and all.
 */
import type { IsolationEnvironmentRow } from '@archon/isolation';
import * as db from '../db/conversations';
import * as isolationEnvDb from '../db/isolation-environments';
import { isTurnRunning } from '../orchestrator/turn-control';
import type { Conversation } from '../types';
import {
  CHAT_BRANCH_OWNER_KEY,
  claimEnvOwner,
  detachOtherConversations,
  findLastRunOnEnv,
  isConversationInUse,
  listConversationsOnEnv,
  type EnvConversation,
} from './chat-branch-store';

function chatLabel(chat: EnvConversation): string {
  return `чат "${chat.title ?? 'без названия'}" (${chat.id})`;
}

/** Null when no live worker holds `holder`; otherwise the refusal, naming the worker. */
export async function checkBranchOwner(
  holder: IsolationEnvironmentRow,
  conversationId: string | undefined
): Promise<string | null> {
  const chats = await listConversationsOnEnv(holder.id, conversationId ?? '');
  // A hidden chat whose turn is still running is still working there.
  const liveChat = chats.find(
    chat => isConversationInUse(chat) || isTurnRunning(chat.platform_conversation_id)
  );
  if (liveChat !== undefined) return `ветку уже занимает ${chatLabel(liveChat)}`;
  const run = await isolationEnvDb.getLiveRunOwningEnv(holder.id, { kind: 'settled' });
  if (run !== null) {
    return `ветку «${holder.branch_name}» держит прогон ${run.id} (${run.status}): дождитесь его конца или отмените его`;
  }
  return null;
}

/** Who worked in `holder` last, for the answer that says whose worktree the chat took. */
async function previousOwner(
  holder: IsolationEnvironmentRow,
  conversationId: string
): Promise<string> {
  const chat = (await listConversationsOnEnv(holder.id, conversationId)).at(-1);
  if (chat !== undefined) {
    return `${chatLabel(chat)}, ${chat.deleted_at !== null ? 'удалён' : 'скрыт'}`;
  }
  const run = await findLastRunOnEnv(holder);
  if (run !== null) return `прогона ${run.id} (${run.status})`;
  return 'ручной worktree без чата';
}

/** The owner `holder` recorded when it was read, if any. */
function recordedOwner(holder: IsolationEnvironmentRow): string | null {
  const owner = (holder.metadata as Record<string, unknown> | null)?.[CHAT_BRANCH_OWNER_KEY];
  return typeof owner === 'string' && owner !== '' ? owner : null;
}

/**
 * Move a finished worker's environment to `conversation`: the old chats lose it, the new
 * one gets it, and the environment becomes a chat branch that names whom it came from.
 * The worktree stays as it is, uncommitted edits included; the next turn's WIP commit
 * keeps them. Returns the previous owner's description, or null when another chat took the
 * environment since `holder` was read: the claim is one conditional update on the
 * environment, so only one of two chats that saw it free gets it.
 */
export async function takeOverEnv(
  holder: IsolationEnvironmentRow,
  conversation: Conversation
): Promise<string | null> {
  const previous = await previousOwner(holder, conversation.id);
  const won = await claimEnvOwner(holder.id, conversation.id, recordedOwner(holder), {
    chatBranch: true,
    chatBranchPreviousOwner: previous,
  });
  if (!won) return null;
  await detachOtherConversations(holder.id, conversation.id);
  await db.updateConversation(conversation.id, {
    isolation_env_id: holder.id,
    cwd: holder.working_path,
  });
  return previous;
}
