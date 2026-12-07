import { ensureUtc } from './format';
import type { ConversationSummary } from '../primitives/conversation';
import type { Project } from '../primitives/project';

/**
 * ChessWin (chesswin-factory#48): the console's "All chats" mode — every chat of every project
 * and of no project, at `/console/chat[/:conversationId]`, beside the per-project chat.
 */

/** Where the chat of no single project is remembered and cached, beside a project's id. */
export const ALL_CHATS_SCOPE = '~all';

/** Every conversation list, a project's and All chats': a new chat may belong to either. */
export const CONVERSATION_LISTS = 'conversations:';

export const allChatsKey = (everyone: boolean): string =>
  `${CONVERSATION_LISTS}${ALL_CHATS_SCOPE}:${everyone ? 'everyone' : 'mine'}`;

export const conversationKey = (conversationId: string): string => `conversation:${conversationId}`;

/** A chat's `/` suggestions: an existing chat by id, an unsent one by its project (or none). */
export const chatCommandsKey = (conversationId: string | null, projectId: string | null): string =>
  conversationId !== null
    ? `chat-commands:chat:${conversationId}`
    : `chat-commands:new:${projectId ?? ALL_CHATS_SCOPE}`;

export const mcpServersKey = (projectId: string | null): string =>
  `mcp-servers:${projectId ?? 'factory'}`;

/** The chat page a segment (a conversation id, or `new`) opens, in a project or in All chats. */
export function chatPagePath(projectId: string | undefined, segment: string): string {
  return projectId !== undefined
    ? `/console/p/${projectId}/chat/${segment}`
    : `/console/chat/${segment}`;
}

/** The chat a path opens in All chats, or null. */
export function allChatsConversationId(pathname: string): string | null {
  const match = /^\/console\/chat\/([^/]+)/.exec(pathname);
  return match === null || match[1] === 'new' ? null : decodeURIComponent(match[1]);
}

/** Sort key for a chat list: never-used chats sink to the bottom. */
function activityMs(conversation: ConversationSummary): number {
  if (conversation.lastActivityAt === null) return 0;
  const ms = new Date(ensureUtc(conversation.lastActivityAt)).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

export function newestFirst(conversations: readonly ConversationSummary[]): ConversationSummary[] {
  return [...conversations].sort((a, b) => activityMs(b) - activityMs(a));
}

export const NO_PROJECT_LABEL = 'no project';

/** What a chat of All chats is labelled with: its project's name, or that it has none. */
export function projectLabel(
  projects: readonly Project[] | undefined,
  codebaseId: string | null
): string {
  if (codebaseId === null) return NO_PROJECT_LABEL;
  return projects?.find(project => project.id === codebaseId)?.name ?? 'project';
}

/** The rail's two modes: the projects and their pages, or every chat. */
export type RailMode = 'projects' | 'chats';

const RAIL_MODE_KEY = 'archon.console.rail-mode';

export function readRailMode(): RailMode {
  try {
    return localStorage.getItem(RAIL_MODE_KEY) === 'chats' ? 'chats' : 'projects';
  } catch {
    return 'projects';
  }
}

export function writeRailMode(mode: RailMode): void {
  try {
    localStorage.setItem(RAIL_MODE_KEY, mode);
  } catch {
    /* storage unavailable: the mode lasts for this page only */
  }
}
