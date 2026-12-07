import { useEffect, useRef, useState, type ReactElement } from 'react';
import { ChatList } from './ChatList';
import { NewChatOnBranch, type ChatBranchRequest } from './NewChatOnBranch';
import { PlatformBadge } from './PlatformBadge';
import { conversationLabel, type ConversationSummary } from '../primitives/conversation';
import type { Directory } from '../primitives/author';
import type { Project } from '../primitives/project';

// console-token-exception w-[min(320px,calc(100vw-40px))] -- The menu narrows on a phone and keeps a margin from the viewport edge.
const MENU_WIDTH = 'w-[min(320px,calc(100vw-40px))]';

interface ChatPickerProps {
  conversations: ConversationSummary[];
  /** The chat on screen, or null while an unsent new chat is open. */
  activeId: string | null;
  onSelect: (conversationId: string) => void;
  onNewChat: () => void;
  /** ChessWin: create a chat on its own branch at once (chesswin-factory#45); no field without it. */
  onNewChatOnBranch?: (request: ChatBranchRequest) => Promise<void>;
  /** Who is who — the list says whose chat each row is. */
  directory?: Directory;
  /**
   * ChessWin (chesswin-factory#48): in All chats, the project an unsent chat is created in
   * (null for none), chosen beside `New chat`.
   */
  projectChoice?: {
    projects: readonly Project[];
    value: string | null;
    onChange: (projectId: string | null) => void;
  };
}

/**
 * Chat switcher for the chat header: the current chat's name opens a popover
 * with the project's other chats, and `New chat` opens an empty one.
 *
 * A popover rather than a column: the chat page is already narrow, and this
 * has to stay usable at phone width — the panel is capped to the viewport and
 * anchored to the button.
 *
 * Nothing is created here. `New chat` only navigates; the conversation is
 * created by the first send, so clicking it ten times leaves no rows behind.
 */
export function ChatPicker({
  conversations,
  activeId,
  onSelect,
  onNewChat,
  onNewChatOnBranch,
  directory,
  projectChoice,
}: ChatPickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return (): void => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const active = conversations.find(c => c.id === activeId) ?? null;
  const label =
    activeId === null ? 'New chat' : active !== null ? conversationLabel(active) : 'This chat';

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center gap-1.5">
      {projectChoice !== undefined && activeId === null ? (
        <select
          aria-label="Project"
          value={projectChoice.value ?? ''}
          onChange={e => {
            projectChoice.onChange(e.target.value === '' ? null : e.target.value);
          }}
          className="max-w-45 rounded-md border bg-transparent px-2 py-1 text-console-11 text-text-secondary"
          style={{ borderColor: 'var(--border-bright)' }}
        >
          <option value="">No project</option>
          {projectChoice.projects.map(project => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      ) : null}
      <button
        type="button"
        onClick={() => {
          setOpen(v => !v);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch chat"
        className="flex max-w-55 items-center gap-1.5 rounded-md border px-2.5 py-1 text-console-11 text-text-secondary transition-colors hover:text-text-primary"
        style={{ borderColor: 'var(--border-bright)' }}
      >
        {active !== null ? <PlatformBadge platformType={active.platformType} hideWeb /> : null}
        <span className="truncate">{label}</span>
        <span aria-hidden className="font-mono text-console-9 text-text-tertiary">
          ▾
        </span>
      </button>
      <button
        type="button"
        onClick={() => {
          setOpen(false);
          onNewChat();
        }}
        title="Start a new chat"
        className="rounded-md border px-2.5 py-1 text-console-11 text-text-secondary transition-colors hover:text-text-primary"
        style={{ borderColor: 'var(--border-bright)' }}
      >
        + New chat
      </button>
      {onNewChatOnBranch !== undefined ? (
        <NewChatOnBranch onCreate={onNewChatOnBranch} onNewChat={onNewChat} />
      ) : null}
      {open ? (
        <div
          role="menu"
          aria-label="Project chats"
          className={`absolute right-0 top-full z-30 mt-1.5 ${MENU_WIDTH} rounded-lg border bg-[color:var(--surface-elevated)] shadow-lg`}
          style={{ borderColor: 'var(--border-bright)' }}
        >
          <ChatList
            conversations={conversations}
            activeId={activeId}
            directory={directory}
            onSelect={id => {
              setOpen(false);
              onSelect(id);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
