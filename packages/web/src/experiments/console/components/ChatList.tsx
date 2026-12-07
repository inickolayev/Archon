import type { ReactElement } from 'react';
import { relativeTime } from '../lib/format';
import {
  conversationLabel,
  parentMark,
  type ConversationSummary,
} from '../primitives/conversation';
import { authorLabel, EMPTY_DIRECTORY, type Directory } from '../primitives/author';
import { PlatformBadge } from './PlatformBadge';

interface ChatListProps {
  conversations: ConversationSummary[];
  /** The chat on screen, or null while an unsent new chat is open. */
  activeId: string | null;
  onSelect: (conversationId: string) => void;
  /** Who is who — a chat says whose it is when the answer is not obvious. */
  directory?: Directory;
  /** ChessWin (chesswin-factory#48): the project each chat belongs to, in All chats. */
  projectLabel?: (conversation: ConversationSummary) => string;
  /** What an empty list says. */
  emptyText?: string;
}

/**
 * The project's chats, newest activity first. Pure presentation — the picker
 * (or any future sidebar) owns the popover and the routing.
 *
 * A conversation the server has not titled yet still gets a readable row
 * (`conversationLabel` falls back to when it was last active), so the list
 * never shows a blank line.
 *
 * Every platform of the project is listed, not just the console's own chats:
 * a conversation is born on one platform but is not owned by it. The badge
 * says which one it came from.
 */
export function ChatList({
  conversations,
  activeId,
  onSelect,
  directory = EMPTY_DIRECTORY,
  projectLabel,
  emptyText = 'No chats in this project yet.',
}: ChatListProps): ReactElement {
  if (conversations.length === 0) {
    return <p className="px-3 py-4 text-center text-console-11 text-text-tertiary">{emptyText}</p>;
  }

  return (
    <ul className="flex max-h-[50vh] flex-col gap-px overflow-y-auto p-1.5">
      {conversations.map(conversation => {
        const isActive = conversation.id === activeId;
        // ChessWin (chesswin-factory#47): a chat created by a chat names its parent.
        const parent = parentMark(conversation, conversations);
        return (
          <li key={conversation.id}>
            <button
              type="button"
              onClick={() => {
                onSelect(conversation.id);
              }}
              aria-current={isActive ? 'true' : undefined}
              className={`flex w-full flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                isActive ? 'bg-surface-elevated' : 'hover:bg-surface-hover'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <span
                  className={`truncate text-console-12 ${
                    isActive ? 'text-text-primary' : 'text-text-secondary'
                  }`}
                >
                  {conversationLabel(conversation)}
                </span>
                {parent !== null ? (
                  <span className="shrink-0 truncate font-mono text-console-10 text-text-tertiary">
                    {parent}
                  </span>
                ) : null}
              </span>
              <span className="flex items-center gap-1.5 font-mono text-console-10 text-text-tertiary">
                <PlatformBadge platformType={conversation.platformType} />
                {projectLabel !== undefined ? (
                  <span className="truncate text-text-secondary">{projectLabel(conversation)}</span>
                ) : null}
                <span>
                  {conversation.lastActivityAt !== null
                    ? relativeTime(conversation.lastActivityAt)
                    : 'not started'}
                </span>
                {authorLabel(directory, conversation.userId) !== null ? (
                  <span
                    className="truncate"
                    title={authorLabel(directory, conversation.userId) ?? ''}
                  >
                    · {authorLabel(directory, conversation.userId)}
                  </span>
                ) : null}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
