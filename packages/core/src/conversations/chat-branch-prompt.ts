/**
 * The rule a chat's agent works by on its working branch (chesswin-factory#45). They come
 * from chats that lost work elsewhere: commits on a detached HEAD, commits on someone else's
 * branch, a push that failed at the end of a turn, edits never committed. The engine pushes
 * after every turn as a guarantee; inside a turn, pushing is the agent's job.
 */
import * as isolationEnvDb from '../db/isolation-environments';
import type { Codebase, Conversation } from '../types';
import { isChatBranchEnv } from './chat-branch';
import { CHAT_REMOTE } from './chat-branch-git';

export function formatChatBranchRules(branch: string, worktree: string, baseTree: string): string {
  return `## Your working branch

This chat works in its own git worktree, on its own branch. Everything you change goes there.

- Branch \`${branch}\`, worktree \`${worktree}\`. Run git and edit files in that worktree, never in the project directory \`${baseTree}\`.
- Commit, then push at once: \`git push ${CHAT_REMOTE} ${branch}\`. Push every commit as you make it.
- Stay on \`${branch}\`: no detached HEAD, no switching to or creating another branch.
- Never amend a commit, never \`git push --force\` or \`--force-with-lease\`, never rebase what is pushed.
- Name a commit only after reading it from origin: \`git ls-remote ${CHAT_REMOTE} ${branch}\`.
- When your turn ends, the engine commits whatever you left uncommitted (\`wip(chat): …\`) and pushes the branch, leaving out \`.env*\`, keys and the files the project copies into the worktree. That is a safety net, not the way to work: commit and push yourself.
- Opening a pull request and merging are for a person, not for this chat.`;
}

/** The rules for `conversation`'s working branch, or '' when it has none. */
export async function chatBranchPromptSection(
  conversation: Conversation,
  codebase: Codebase
): Promise<string> {
  if (conversation.isolation_env_id === null) return '';
  const env = await isolationEnvDb.getById(conversation.isolation_env_id);
  if (env === null || env.status !== 'active' || !isChatBranchEnv(env)) return '';
  return formatChatBranchRules(env.branch_name, env.working_path, codebase.default_cwd);
}
