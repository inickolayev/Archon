/**
 * What the server's routes need to put a new chat on a named branch (chesswin-factory#45):
 * the check before the chat exists, and the binding after. A seam of its own, so a route
 * test mocks two names, not the whole of `chat-branch.ts`.
 */
export { bindChatBranch, checkChatBranchRequest } from './chat-branch';
export type { ChatBranchRequest, ChatBranchResult } from './chat-branch';
