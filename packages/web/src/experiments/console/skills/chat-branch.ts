import type { components, paths } from '../../../lib/api.generated';
import { HttpError, requestJson } from '../lib/http';

/**
 * A chat created on its own working branch (chesswin-factory#45):
 * `POST /api/conversations {codebaseId, branch, fromBranch}`. Unlike a plain new chat, it is
 * created at once, before any message: the engine makes the worktree and answers with the
 * branch, the worktree and the head.
 */

type CreateConversationResponse =
  paths['/api/conversations']['post']['responses'][200]['content']['application/json'];

type CreateConversationBody = components['schemas']['CreateConversationBody'];

/** The branch, and where a branch that does not exist yet is cut from (the project's base when absent). */
export type ChatBranchRequest = Required<Pick<CreateConversationBody, 'branch'>> &
  Pick<CreateConversationBody, 'fromBranch'>;

export async function createChatOnBranch(
  projectId: string,
  { branch, fromBranch }: ChatBranchRequest
): Promise<CreateConversationResponse> {
  return requestJson('/api/conversations', 'post', {
    body: { codebaseId: projectId, branch, ...(fromBranch ? { fromBranch } : {}) },
  });
}

/** What to tell the person whose chat was not created: the engine's reason when it gave one. */
export function chatBranchRefusal(error: unknown): string {
  if (error instanceof HttpError && error.serverError !== undefined) return error.serverError;
  return error instanceof Error ? error.message : String(error);
}
