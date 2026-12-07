import { useState, type FormEvent, type ReactElement } from 'react';
import type { ChatBranchRequest } from '../skills/chat-branch';

/**
 * The branch field of «+ New chat» (chesswin-factory#45). `Branch` opens a small form: a
 * branch name and an optional base. A named branch creates the chat at once, in its own
 * worktree on that branch; an empty name is the plain new chat. A refusal (a taken branch,
 * an invalid name, the project's default branch) stays in the form, so the name can be
 * corrected.
 *
 * Behind its own button rather than in front of `+ New chat`, so a plain chat is still one
 * click.
 */

export type { ChatBranchRequest };

interface NewChatOnBranchProps {
  /** Create the chat on the branch; a rejection is shown as the reason. */
  onCreate: (request: ChatBranchRequest) => Promise<void>;
  /** The plain new chat, for an empty branch field. */
  onNewChat: () => void;
}

// console-token-exception w-[min(320px,calc(100vw-40px))] -- The form narrows on a phone and keeps a margin from the viewport edge.
const FORM_WIDTH = 'w-[min(320px,calc(100vw-40px))]';
const FIELD =
  'w-full rounded-md border bg-transparent px-2 py-1 font-mono text-console-11 text-text-primary';

export function NewChatOnBranch({ onCreate, onNewChat }: NewChatOnBranchProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [branch, setBranch] = useState('');
  const [base, setBase] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const close = (): void => {
    setOpen(false);
    setBranch('');
    setBase('');
    setRefusal(null);
  };

  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    const name = branch.trim();
    if (name === '') {
      close();
      onNewChat();
      return;
    }
    const from = base.trim();
    setBusy(true);
    setRefusal(null);
    try {
      await onCreate({ branch: name, ...(from !== '' ? { fromBranch: from } : {}) });
      close();
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        aria-expanded={open}
        title="Start a new chat on its own branch"
        className="rounded-md border px-2.5 py-1 text-console-11 text-text-secondary transition-colors hover:text-text-primary"
        style={{ borderColor: 'var(--border-bright)' }}
      >
        ⎇ Branch
      </button>
      {open ? (
        <form
          onSubmit={e => void submit(e)}
          aria-label="New chat on a branch"
          className={`absolute right-0 top-full z-30 mt-1.5 ${FORM_WIDTH} flex flex-col gap-2 rounded-lg border bg-[color:var(--surface-elevated)] p-3 shadow-lg`}
          style={{ borderColor: 'var(--border-bright)' }}
        >
          <input
            aria-label="Branch"
            placeholder="feat/45-something — empty for a plain chat"
            value={branch}
            onChange={e => {
              setBranch(e.target.value);
            }}
            className={FIELD}
            style={{ borderColor: 'var(--border-bright)' }}
          />
          <input
            aria-label="Base branch"
            placeholder="base for a new branch (project default)"
            value={base}
            onChange={e => {
              setBase(e.target.value);
            }}
            className={FIELD}
            style={{ borderColor: 'var(--border-bright)' }}
          />
          {refusal !== null ? (
            <p role="alert" className="text-console-11 text-error">
              {refusal}
            </p>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void submit()}
            className="self-end rounded-md border px-2.5 py-1 text-console-11 text-text-primary disabled:opacity-50"
            style={{ borderColor: 'var(--border-bright)' }}
          >
            {busy ? 'Creating…' : 'Start chat'}
          </button>
        </form>
      ) : null}
    </div>
  );
}
