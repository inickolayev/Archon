import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import { useEntity } from '../store/cache';
import { listChatCommands, listNewChatCommands, type ChatCommand } from '../skills/chats';
import { chatCommandsKey } from '../lib/all-chats';

/**
 * ChessWin (chesswin-factory#48): the composer's `/` suggestions, as Claude Code shows them.
 * A message that starts with `/` lists the chat's engine commands and skills, filtered by what
 * follows the slash; ↑↓ move, Enter or Tab put `/<name> ` in the box (nothing is sent), Esc
 * closes the list and leaves the text as typed. The list is read once per chat and kept in the
 * page's cache.
 */

/** Where a chat's commands are read from, and the cache entry that keeps them. */
export interface SlashSuggestionSource {
  key: string;
  load: () => Promise<ChatCommand[]>;
}

/** An existing chat's commands, or an unsent chat's by its project (or by none). */
export function chatSlashCommands(
  conversationId: string | null,
  projectId: string | null
): SlashSuggestionSource {
  return {
    key: chatCommandsKey(conversationId, projectId),
    load: () =>
      conversationId !== null ? listChatCommands(conversationId) : listNewChatCommands(projectId),
  };
}

const SOURCE_LABEL: Record<ChatCommand['source'], string> = {
  engine: 'engine',
  project: 'project',
  factory: 'factory',
  plugin: 'plugin',
  builtin: 'built-in',
};

/** Names starting with the query first, then names containing it, each in the list's order. */
export function matchCommands(commands: readonly ChatCommand[], query: string): ChatCommand[] {
  const q = query.toLowerCase();
  const starts = commands.filter(c => c.name.toLowerCase().startsWith(q));
  const contains = commands.filter(
    c => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)
  );
  return [...starts, ...contains];
}

export interface SlashSuggestionsView {
  open: boolean;
  items: ChatCommand[];
  active: number;
  pick: (command: ChatCommand) => void;
  /** Handles the key when the list is open; true when it did. */
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** `/<name> <argument hint>` while the arguments of a known command are typed. */
  hint: string | null;
}

const NO_COMMANDS = 'noop:no-slash-commands';
const noCommands = async (): Promise<ChatCommand[]> => [];

export function useSlashSuggestions(
  value: string,
  setValue: (value: string) => void,
  source: SlashSuggestionSource | undefined,
  textareaRef: RefObject<HTMLTextAreaElement | null>
): SlashSuggestionsView {
  const wanted = source !== undefined && value.startsWith('/');
  const { data } = useEntity<ChatCommand[]>(
    wanted ? source.key : NO_COMMANDS,
    wanted ? source.load : noCommands
  );
  const commands = useMemo(() => data ?? [], [data]);
  const query = /^\/(\S*)$/.exec(value)?.[1];
  const items = useMemo(
    () => (query === undefined ? [] : matchCommands(commands, query)),
    [commands, query]
  );
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    setActive(0);
  }, [query]);

  const open = items.length > 0 && value !== dismissed;
  const pick = (command: ChatCommand): void => {
    setValue(`/${command.name} `);
    textareaRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false;
    const chosen = items[Math.min(active, items.length - 1)];
    switch (e.key) {
      case 'ArrowDown':
        setActive(i => (i + 1) % items.length);
        break;
      case 'ArrowUp':
        setActive(i => (i - 1 + items.length) % items.length);
        break;
      case 'Enter':
      case 'Tab':
        if (e.shiftKey || chosen === undefined) return false;
        // A command typed in full is sent by Enter; there is nothing left to complete.
        if (e.key === 'Enter' && chosen.name === query) return false;
        pick(chosen);
        break;
      case 'Escape':
        setDismissed(value);
        break;
      default:
        return false;
    }
    e.preventDefault();
    return true;
  };

  const typing = /^\/(\S+)\s/.exec(value)?.[1];
  const typed = typing === undefined ? undefined : commands.find(c => c.name === typing);
  const hint =
    typed !== undefined && typed.argumentHint !== ''
      ? `/${typed.name} ${typed.argumentHint}`
      : null;

  return { open, items, active: Math.min(active, items.length - 1), pick, onKeyDown, hint };
}

export function SlashSuggestions({ view }: { view: SlashSuggestionsView }): ReactElement | null {
  if (!view.open) return null;
  return (
    <div
      role="listbox"
      aria-label="Commands"
      className="absolute inset-x-7.5 bottom-full z-20 mb-1 max-h-72 overflow-y-auto rounded-lg border bg-[color:var(--surface-elevated)] p-1 shadow-lg"
      style={{ borderColor: 'var(--border-bright)' }}
    >
      {view.items.map((command, index) => (
        <div
          key={command.name}
          role="option"
          aria-selected={index === view.active}
          onMouseDown={e => {
            e.preventDefault();
            view.pick(command);
          }}
          className={`flex cursor-pointer items-baseline gap-2 rounded-md px-2.5 py-1.5 ${
            index === view.active ? 'bg-surface-hover' : ''
          }`}
        >
          <span data-command className="shrink-0 font-mono text-console-13 text-text-primary">
            /{command.name}
          </span>
          {command.argumentHint !== '' ? (
            <span className="shrink-0 font-mono text-console-11 text-text-tertiary">
              {command.argumentHint}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-console-12 text-text-secondary">
            {command.description}
          </span>
          <span className="shrink-0 rounded border border-border px-1.5 font-mono text-console-10 text-text-tertiary">
            {SOURCE_LABEL[command.source]}
          </span>
        </div>
      ))}
    </div>
  );
}
