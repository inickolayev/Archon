/**
 * `POST /api/conversations {codebaseId, branch, fromBranch}`: a chat created already on its
 * working branch (chesswin-factory#45). The route keeps three calls; the rules live here and
 * in core's `conversations/chat-branch.ts`.
 *
 * The branch is checked before the chat exists, so a plain refusal leaves nothing behind. A
 * refusal that only binding can find (someone took the branch in between, git failed) removes
 * the chat that was just made: a chat the caller was told was not created must not appear in
 * the list.
 *
 * `chat-branch-api` is imported only when a branch is asked for: the route module is loaded
 * by many tests that mock parts of core, and none of them need the git side.
 */
import type { Codebase, Conversation } from '@archon/core';
import * as conversationDb from '@archon/core/db/conversations';
import * as messageDb from '@archon/core/db/messages';
import { getLog } from './api-route-kit';

export interface ChatBranchFields {
  codebaseId?: string;
  branch?: string;
  fromBranch?: string;
}

export type ChatBranchBinding =
  | { ok: true; fields: { branch?: string; workingPath?: string; head?: string } }
  | { ok: false; status: 400 | 500; reason: string };

/** Fields that do not go together, as a 400 message; null when they do. */
export function chatBranchFieldsProblem({
  codebaseId,
  branch,
  fromBranch,
}: ChatBranchFields): string | null {
  if (fromBranch !== undefined && branch === undefined) {
    return 'fromBranch: only together with branch';
  }
  if (branch !== undefined && (codebaseId === undefined || codebaseId === '')) {
    return 'branch: needs codebaseId — a chat branch belongs to a project';
  }
  return null;
}

/** Why `codebase` cannot give a new chat this branch; null when it can, or none is asked. */
export async function checkNewChatBranch(
  codebase: Codebase,
  { branch, fromBranch }: ChatBranchFields
): Promise<string | null> {
  if (branch === undefined) return null;
  const { checkChatBranchRequest } = await import('@archon/core/conversations/chat-branch-api');
  return checkChatBranchRequest(codebase, { branch, ...(fromBranch ? { fromBranch } : {}) });
}

/**
 * Put the just-created `conversation` on the branch and open its history with where it
 * works. Nothing to do without a branch. On failure the conversation is removed.
 */
export async function bindNewChatBranch(
  conversation: Conversation,
  { branch, fromBranch }: ChatBranchFields
): Promise<ChatBranchBinding> {
  if (branch === undefined) return { ok: true, fields: {} };
  try {
    const { bindChatBranch } = await import('@archon/core/conversations/chat-branch-api');
    const result = await bindChatBranch(conversation, {
      branch,
      ...(fromBranch ? { fromBranch } : {}),
    });
    if (!result.ok) {
      await removeChat(conversation);
      return { ok: false, status: 400, reason: result.reason };
    }
    await messageDb.addMessage(conversation.id, 'assistant', result.message).catch((e: unknown) => {
      getLog().warn({ err: e, conversationId: conversation.id }, 'chat_branch.message_failed');
    });
    return {
      ok: true,
      fields: { branch: result.branch, workingPath: result.workingPath, head: result.head },
    };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ err, conversationId: conversation.id, branch }, 'chat_branch.bind_failed');
    await removeChat(conversation);
    return { ok: false, status: 500, reason: err.message };
  }
}

async function removeChat(conversation: Conversation): Promise<void> {
  await conversationDb.softDeleteConversation(conversation.id).catch((e: unknown) => {
    getLog().error({ err: e, conversationId: conversation.id }, 'chat_branch.cleanup_failed');
  });
}
