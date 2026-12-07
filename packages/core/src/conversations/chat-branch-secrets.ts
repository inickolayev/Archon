/**
 * A chat worktree made ready for the agent (chesswin-factory#45).
 */
import { setUpstream } from './chat-branch-git';

export async function prepareChatWorktree(
  worktree: string,
  branch: string,
  _repo: string
): Promise<void> {
  await setUpstream(worktree, branch);
}
