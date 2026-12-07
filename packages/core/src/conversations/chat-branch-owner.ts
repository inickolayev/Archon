/**
 * Who holds a branch a chat asks for (chesswin-factory#45). Filled in by the owner task.
 */
import type { IsolationEnvironmentRow } from '@archon/isolation';
import type { Conversation } from '../types';

export async function checkBranchOwner(
  holder: IsolationEnvironmentRow,
  _conversationId: string | undefined
): Promise<string | null> {
  return `ветка «${holder.branch_name}» занята`;
}

export async function takeOverEnv(
  _holder: IsolationEnvironmentRow,
  _conversation: Conversation
): Promise<string> {
  throw new Error('not yet');
}
