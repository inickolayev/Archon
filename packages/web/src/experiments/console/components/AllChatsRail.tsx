import { useMemo, useState, type ReactElement } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ChatList } from './ChatList';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import { listAllConversations } from '../skills/chats';
import {
  allChatsConversationId,
  allChatsKey,
  chatPagePath,
  newestFirst,
  projectLabel,
  writeRailMode,
  type RailMode,
} from '../lib/all-chats';
import type { ConversationSummary } from '../primitives/conversation';
import type { Project } from '../primitives/project';
import { EMPTY_DIRECTORY, type Directory } from '../primitives/author';

/**
 * ChessWin (chesswin-factory#48): the rail's two modes. "Projects" is the rail as it was;
 * "All chats" opens `/console/chat`, whose address names no project, and lists every chat.
 * The choice is kept in localStorage, so a reload comes back to it.
 */
export function RailModeSwitch({
  mode,
  onChange,
}: {
  mode: RailMode;
  onChange: (mode: RailMode) => void;
}): ReactElement {
  const navigate = useNavigate();
  const choose = (next: RailMode): void => {
    writeRailMode(next);
    onChange(next);
    navigate(next === 'chats' ? '/console/chat' : '/console');
  };
  const options: { value: RailMode; label: string }[] = [
    { value: 'projects', label: 'Projects' },
    { value: 'chats', label: 'All chats' },
  ];
  return (
    <div
      role="group"
      aria-label="Rail mode"
      className="mx-1 mb-3 flex rounded-lg border border-border bg-surface p-0.5"
    >
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          aria-pressed={mode === option.value}
          onClick={() => {
            if (mode !== option.value) choose(option.value);
          }}
          className={`flex-1 rounded-md px-2 py-1 text-console-12 font-medium transition-colors ${
            mode === option.value
              ? 'bg-surface-elevated text-text-primary'
              : 'text-text-tertiary hover:text-text-primary'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Every chat, newest first, each labelled with its project ("no project" when it has none).
 * Mine by default; "Everyone" adds other people's chats, which then say whose they are.
 */
export function AllChatsRail(): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const [everyone, setEveryone] = useState(false);
  const { data: conversations, error } = useEntity<ConversationSummary[]>(
    allChatsKey(everyone),
    () => listAllConversations(everyone)
  );
  const { data: projects } = useEntity<Project[]>(K.projects, () => skill.listProjects());
  const { data: directoryData } = useEntity<Directory>(K.directory, () => skill.getDirectory());
  const sorted = useMemo(() => newestFirst(conversations ?? []), [conversations]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 px-3.5 pb-1.5">
        <button
          type="button"
          onClick={() => {
            navigate(chatPagePath(undefined, 'new'));
          }}
          className="rounded-md border border-border px-2.5 py-1 text-console-11 text-text-secondary transition-colors hover:text-text-primary"
        >
          + New chat
        </button>
        <button
          type="button"
          role="switch"
          aria-label="Everyone"
          aria-checked={everyone}
          title="Show other people's chats too"
          onClick={() => {
            setEveryone(v => !v);
          }}
          className={`rounded-md px-2 py-1 font-mono text-console-11 transition-colors ${
            everyone ? 'bg-surface-elevated text-text-primary' : 'text-text-tertiary'
          }`}
        >
          {everyone ? '● everyone' : '○ everyone'}
        </button>
      </div>
      {error !== undefined ? (
        <span className="mx-3.5 rounded border border-error/40 bg-error/10 px-2 py-1 font-mono text-console-10 text-error">
          {error.message}
        </span>
      ) : null}
      <nav aria-label="All chats" className="min-h-0 flex-1 overflow-y-auto px-1">
        <ChatList
          conversations={sorted}
          activeId={allChatsConversationId(location.pathname)}
          directory={directoryData ?? EMPTY_DIRECTORY}
          projectLabel={conversation => projectLabel(projects, conversation.codebaseId)}
          emptyText={conversations === undefined ? 'Loading chats…' : 'No chats yet.'}
          onSelect={id => {
            navigate(chatPagePath(undefined, id));
          }}
        />
      </nav>
    </div>
  );
}
