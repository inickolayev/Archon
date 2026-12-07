/**
 * `/branch <branch> [--from <base>]`: bind this chat to a named branch (chesswin-factory#45).
 * Answered without the model, the same from the web, Telegram and MCP `send_message`.
 * What may be bound, and how a chat leaves its automatic branch, is `bindChatBranch`'s.
 */
import { bindChatBranch, type ChatBranchRequest } from '../../conversations/chat-branch';
import type { CommandResult, Conversation } from '../../types';

const USAGE =
  'Использование: /branch <ветка> [--from <база>]\n\n' +
  'Чат переходит в worktree на этой ветке: существующей в origin — с её головой, ' +
  'новой — от базы (по умолчанию от базы проекта).';

/** The request the arguments spell, or null when they spell none. */
function parseBranchArgs(args: readonly string[]): ChatBranchRequest | null {
  const [branch, flag, fromBranch, ...rest] = args;
  if (branch === undefined || branch.startsWith('--') || rest.length > 0) return null;
  if (flag === undefined) return { branch };
  if (flag !== '--from' || fromBranch === undefined) return null;
  return { branch, fromBranch };
}

export async function handleBranchCommand(
  conversation: Conversation,
  args: readonly string[]
): Promise<CommandResult> {
  const request = parseBranchArgs(args);
  if (request === null) return { success: false, message: USAGE };
  const result = await bindChatBranch(conversation, request);
  if (!result.ok) return { success: false, message: `Ветка не привязана: ${result.reason}` };
  return { success: true, message: result.message, modified: true };
}
