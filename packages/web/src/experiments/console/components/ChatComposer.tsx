import { Mic, Paperclip, Square, X } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ACCEPTED_EXTENSIONS,
  MAX_FILES,
  attachFiles,
  isImageFile,
  isVoiceFile,
  transferredFiles,
  type Attachment,
  type AttachmentMeta,
} from '../primitives/file';
import { MAX_RECORDING_SECONDS, clockLabel } from '../primitives/voice';
import { canRecord, useVoiceRecorder } from '../lib/recorder';
import { moveItem } from '../primitives/reorder';
import { formatQuotedMessage, type MessageQuote } from '../primitives/quoted-context';
import { ChatAttachments } from './ChatAttachments';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { QuotedBlock } from './QuotedBlock';
import {
  SlashSuggestions,
  useSlashSuggestions,
  type SlashSuggestionSource,
} from './SlashSuggestions';

interface ChatComposerProps {
  onSend: (message: string, files?: File[]) => void;
  disabled: boolean;
  disabledReason?: string;
  /**
   * The message this send is replying to, picked from the stream. It rides
   * inside the sent text as a labelled blockquote — the same shape a Telegram
   * reply produces — so both windows and the agent read one thing.
   */
  quote?: MessageQuote | null;
  /** Drop the pending quote. Bound to the strip's ✕ and to Escape. */
  onCancelQuote?: () => void;
  /**
   * Whether a recording alone may be sent, with nothing typed. False for a
   * chat that does not exist yet: its first message creates it, over a
   * JSON-only route no attachment can ride.
   */
  canSendWithoutText?: boolean;
  /** Stops the reply in flight. While set and `disabled`, Stop takes Send's place. */
  onStop?: () => void;
  /**
   * ChessWin (chesswin-factory#46): the agent is answering. Typing stays open — what is sent
   * now reaches the running turn at its next step — and Stop sits beside Send.
   */
  busy?: boolean;
  /** ChessWin (chesswin-factory#46): drawn at the start of the hint row — the model pickers. */
  footerStart?: ReactNode;
  /** ChessWin (chesswin-factory#48): where this chat's `/` suggestions are read from. */
  slashCommands?: SlashSuggestionSource;
}

const MAX_HEIGHT = 200;

/**
 * Console-native chat composer. Auto-growing textarea, Enter sends,
 * Shift+Enter newline, Escape blurs. Attach files with the paperclip icon, by
 * pasting them into the textarea (Cmd/Ctrl+V of a screenshot) or by dropping
 * them anywhere on the composer (the send skill builds the multipart upload).
 * Attachments show as chips with an image thumbnail, open full screen on a
 * click and can be dragged into the order they should be sent in. The
 * microphone records a clip into the same list of attachments — it is an
 * attachment like any other, sent when the operator presses Send, so a
 * recording can be listened back to, removed, or sent with words beside it.
 *
 * Reimplemented (not imported) from the old chat's MessageInput because the
 * console may not import production `@/components/**` (ESLint isolation rule).
 *
 * Direction-B `cbox` shell: rounded card with `:focus-within` magenta ring,
 * paperclip attach + decorative `/` lead buttons, gradient `.brand-bar` Send
 * button + glow, kbd-hint row beneath. Attached files render as removable
 * chips above.
 */
export function ChatComposer({
  onSend,
  disabled,
  disabledReason,
  quote = null,
  onCancelQuote,
  canSendWithoutText = true,
  onStop,
  busy = false,
  footerStart,
  slashCommands,
}: ChatComposerProps): ReactElement {
  const [value, setValue] = useState('');
  const [files, setFiles] = useState<Attachment[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const recorder = useVoiceRecorder();
  // Asked once: the answer cannot change while the page is open, and calling it
  // during render on every keystroke would be a `MediaRecorder` lookup per key.
  const [micAvailable] = useState(canRecord);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const idRef = useRef(0);
  // Thumbnails are object URLs: the browser keeps the blob alive until each one
  // is revoked, so every path that drops an attachment revokes it, and unmount
  // sweeps whatever is left.
  //
  // `filesRef` — not the `files` render snapshot — is what every mutation reads
  // and writes: two batches landing in the same tick (two quick pastes, a paste
  // then a drop) have to build on each other. Reading the snapshot made both
  // start from the same stale list, so the earlier batch was silently lost.
  const filesRef = useRef<Attachment[]>([]);
  const slash = useSlashSuggestions(value, setValue, slashCommands, textareaRef);

  const setAttachments = (next: readonly Attachment[]): void => {
    filesRef.current = [...next];
    setFiles(filesRef.current);
  };

  useEffect(
    () => (): void => {
      for (const f of filesRef.current)
        if (f.previewUrl !== null) URL.revokeObjectURL(f.previewUrl);
    },
    []
  );

  // Picking a message to reply to is a request to type: land the caret in the
  // box rather than making the operator click it after every reply.
  useEffect(() => {
    if (quote !== null) textareaRef.current?.focus();
  }, [quote]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (el === null) return;
    const grow = (): void => {
      el.style.height = 'auto';
      const next = Math.min(el.scrollHeight, MAX_HEIGHT);
      el.style.height = `${String(next)}px`;
      el.style.overflowY = next >= MAX_HEIGHT ? 'auto' : 'hidden';
    };
    grow();
    const observer = new ResizeObserver(grow);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [value, disabled, disabledReason]);

  const mintAttachment = (file: File): AttachmentMeta => ({
    id: String(idRef.current++),
    previewUrl: isImageFile(file) ? URL.createObjectURL(file) : null,
  });

  const addFiles = (incoming: File[]): void => {
    const { next, skipped } = attachFiles(filesRef.current, incoming, mintAttachment);
    setAttachments(next);
    setFileError(
      skipped.length > 0
        ? `Skipped ${String(skipped.length)} file(s) — ${skipped.join('; ')}`
        : null
    );
  };

  const removeFile = (id: string): void => {
    const gone = filesRef.current.find(f => f.id === id);
    if (gone === undefined) return;
    // Revoked here rather than inside a state updater: React re-runs updaters
    // (StrictMode does it on purpose), which would revoke the same URL twice.
    if (gone.previewUrl !== null) URL.revokeObjectURL(gone.previewUrl);
    setAttachments(filesRef.current.filter(f => f.id !== id));
    setPreviewId(current => (current === id ? null : current));
    setFileError(null);
  };

  const reorderFiles = (from: number, to: number): void => {
    setAttachments(moveItem(filesRef.current, from, to));
  };

  const clearFiles = (): void => {
    for (const f of filesRef.current) if (f.previewUrl !== null) URL.revokeObjectURL(f.previewUrl);
    setAttachments([]);
    setPreviewId(null);
  };

  const submit = (): void => {
    const trimmed = value.trim();
    // A recording carries the words, so it may be sent with nothing typed; the
    // server transcribes it and the transcript becomes the message. Anything
    // else still needs a sentence — an attachment alone tells the agent nothing.
    const spoken = canSendWithoutText && filesRef.current.some(f => isVoiceFile(f.file));
    if ((trimmed.length === 0 && !spoken) || disabled) return;
    const attached = filesRef.current;
    // With nothing quoted this is byte-for-byte what was typed.
    const text = formatQuotedMessage(quote === null ? [] : [quote], trimmed);
    onSend(text, attached.length > 0 ? attached.map(f => f.file) : undefined);
    onCancelQuote?.();
    setValue('');
    clearFiles();
    setFileError(null);
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
    if (textareaRef.current !== null) {
      textareaRef.current.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Don't submit while an IME composition is in progress (Japanese,
    // Chinese, Korean, etc. — the first Enter accepts a candidate).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slash.onKeyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === 'Escape') {
      // A pending quote is the first thing Escape undoes: losing focus with the
      // quote still armed is the version of this that sends the wrong message.
      if (quote !== null && onCancelQuote !== undefined) {
        e.preventDefault();
        onCancelQuote();
        return;
      }
      e.currentTarget.blur();
    }
  };

  // Paste of a screenshot or a copied file. A text paste carries only string
  // items, so the textarea keeps its default behaviour.
  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    if (disabled) return;
    const pasted = transferredFiles(e.clipboardData.items);
    if (pasted.length === 0) return;
    e.preventDefault();
    addFiles(pasted);
  };

  const onDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (disabled || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dragOver) setDragOver(true);
  };

  const onDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
    // Only un-flag when leaving the bounding rect, not on each child crossover.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const onDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (disabled) return;
    e.preventDefault();
    setDragOver(false);
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0) addFiles(dropped);
  };

  const startRecording = (): void => {
    void recorder.start();
  };

  // Stopping keeps the clip: it becomes an attachment like any other, so it can
  // be removed, or sent with a typed sentence beside it.
  const finishRecording = (): void => {
    void (async (): Promise<void> => {
      const clip = await recorder.stop();
      if (clip !== null) addFiles([clip]);
    })();
  };

  /** Something already attached carries the words, so Send needs no text. */
  const hasVoice = canSendWithoutText && files.some(f => isVoiceFile(f.file));

  // The lightbox steps through the attached images only, in chip order.
  const images: LightboxImage[] = files.flatMap(f =>
    f.previewUrl === null ? [] : [{ id: f.id, name: f.file.name, url: f.previewUrl }]
  );
  const previewIndex = images.findIndex(f => f.id === previewId);
  const preview = previewIndex === -1 ? null : previewIndex;

  return (
    <div
      className="relative shrink-0 border-t border-border bg-surface px-7.5 py-3.5"
      title={disabledReason}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver ? (
        <div
          aria-hidden
          className="brand-bar-soft pointer-events-none absolute inset-0 z-10 flex items-center justify-center"
        >
          <span className="rounded border border-[color:var(--brand-magenta)] bg-surface px-3 py-1.5 font-mono text-console-11 text-[color:var(--brand-magenta)]">
            drop files to attach
          </span>
        </div>
      ) : null}
      <SlashSuggestions view={slash} />
      <div className="mx-auto max-w-235">
        {quote !== null ? (
          <div
            className="mb-2.5 flex items-center gap-2 rounded-lg border bg-[color:var(--surface-elevated)] py-1.75 pl-2.5 pr-1.75"
            style={{ borderColor: 'var(--border-bright)' }}
          >
            <QuotedBlock quote={quote} variant="composer" />
            <button
              type="button"
              onClick={onCancelQuote}
              aria-label="Cancel reply"
              title="Cancel reply · Esc"
              className="ml-auto shrink-0 rounded p-0.5 text-text-tertiary transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary"
            >
              <span aria-hidden className="text-console-11 leading-none">
                ✕
              </span>
            </button>
          </div>
        ) : null}
        {recorder.recording ? (
          <div
            className="mb-2.5 flex items-center gap-2.5 rounded-lg border py-1.75 pl-2.75 pr-1.75"
            style={{ borderColor: 'var(--border-bright)', background: 'var(--surface-elevated)' }}
          >
            <span
              aria-hidden
              className="h-2.25 w-2.25 shrink-0 animate-pulse rounded-full"
              style={{ background: 'var(--brand-magenta)' }}
            />
            <span className="font-mono text-console-12 text-text-primary" aria-live="polite">
              Recording {clockLabel(recorder.seconds)}
            </span>
            <span className="font-mono text-console-11 text-text-tertiary">
              stops at {clockLabel(MAX_RECORDING_SECONDS)}
            </span>
            <button
              type="button"
              onClick={finishRecording}
              aria-label="Stop recording"
              title="Stop recording"
              className="ml-auto flex h-6 shrink-0 items-center gap-1.25 rounded-md border px-2 font-mono text-console-11 text-text-primary transition-colors hover:bg-[color:var(--surface-hover)]"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              <Square className="h-2.75 w-2.75" />
              stop
            </button>
            <button
              type="button"
              onClick={recorder.cancel}
              aria-label="Discard recording"
              title="Discard recording"
              className="shrink-0 rounded p-0.75 text-text-tertiary transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary"
            >
              <X className="h-3.25 w-3.25" />
            </button>
          </div>
        ) : null}
        {recorder.error !== null ? (
          <div className="mb-2 font-mono text-console-11 text-error">{recorder.error}</div>
        ) : null}
        {files.length > 0 ? (
          <ChatAttachments
            files={files}
            onRemove={removeFile}
            onReorder={reorderFiles}
            onOpen={setPreviewId}
          />
        ) : null}
        {fileError !== null ? (
          <div className="mb-2 font-mono text-console-11 text-error">{fileError}</div>
        ) : null}
        <div
          className="flex items-end gap-2.5 rounded-xl border bg-[color:var(--surface-elevated)] py-2 pl-3.5 pr-2 transition-[border-color,box-shadow] focus-within:border-[color:color-mix(in_oklch,var(--brand-magenta),transparent_40%)] focus-within:shadow-[0_0_0_4px_color-mix(in_oklch,var(--brand-magenta),transparent_92%)]"
          style={{ borderColor: 'var(--border-bright)' }}
        >
          <div className="flex shrink-0 items-end gap-1.5 pb-1.75 text-text-tertiary">
            <button
              type="button"
              onClick={() => {
                fileInputRef.current?.click();
              }}
              aria-label="Attach files"
              disabled={disabled || files.length >= MAX_FILES}
              title="Attach files"
              className="flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary disabled:cursor-default disabled:opacity-50"
            >
              <Paperclip className="h-5 w-5" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_EXTENSIONS}
              className="hidden"
              onChange={e => {
                if (e.target.files !== null) addFiles(Array.from(e.target.files));
              }}
            />
            {micAvailable ? (
              <button
                type="button"
                onClick={recorder.recording ? finishRecording : startRecording}
                aria-label={recorder.recording ? 'Stop recording' : 'Record a message'}
                aria-pressed={recorder.recording}
                disabled={disabled || (!recorder.recording && files.length >= MAX_FILES)}
                title={recorder.recording ? 'Stop recording' : 'Record a message'}
                className="flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary disabled:cursor-default disabled:opacity-50"
                style={recorder.recording ? { color: 'var(--brand-magenta)' } : undefined}
              >
                <Mic className="h-5 w-5" />
              </button>
            ) : null}
            <button
              type="button"
              tabIndex={-1}
              aria-label="Commands"
              disabled
              title="Commands (coming soon)"
              className="flex h-5.5 items-center justify-center rounded-md px-0.5 text-console-17 leading-none transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary disabled:cursor-default disabled:opacity-50"
            >
              /
            </button>
          </div>
          <textarea
            ref={textareaRef}
            value={value}
            onChange={e => {
              setValue(e.target.value);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            rows={1}
            placeholder={disabled ? (disabledReason ?? 'Waiting…') : 'Message the agent…'}
            className="min-h-0 flex-1 resize-none bg-transparent py-1.75 text-console-15 leading-[1.5] text-text-primary placeholder:text-text-tertiary focus:outline-none disabled:opacity-50"
            style={{ maxHeight: `${MAX_HEIGHT.toString()}px` }}
          />
          {busy && !disabled && onStop !== undefined ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop response"
              title="Stop response"
              className="flex h-9 shrink-0 items-center justify-center rounded-lg border px-2.5 text-text-primary transition-colors hover:bg-[color:var(--surface-hover)] active:translate-y-px"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-current" />
            </button>
          ) : null}
          {disabled && onStop !== undefined ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop response"
              title="Stop response"
              className="flex h-9 shrink-0 items-center gap-1.75 rounded-lg border px-3.75 text-console-13 font-bold text-text-primary transition-colors hover:bg-[color:var(--surface-hover)] active:translate-y-px"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-current" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={disabled || (value.trim().length === 0 && !hasVoice)}
              title={
                !hasVoice && value.trim().length === 0 && files.some(f => isVoiceFile(f.file))
                  ? "A recording can't start a new chat — type a line first"
                  : 'Send · Enter'
              }
              className="brand-bar flex h-9 shrink-0 items-center gap-1.75 rounded-lg px-3.75 text-console-13 font-bold text-white shadow-[0_6px_18px_-8px_color-mix(in_oklch,var(--brand-magenta),transparent_30%)] transition-[filter,transform] hover:brightness-110 active:translate-y-px disabled:opacity-45 disabled:shadow-none disabled:hover:brightness-100"
            >
              Send
              <span aria-hidden className="font-mono text-console-10 opacity-70">
                ↵
              </span>
            </button>
          )}
        </div>
        <div className="mt-2.25 flex items-center justify-between px-0.5 font-mono text-console-11 text-text-tertiary">
          <span className="flex items-center gap-2">
            {footerStart}
            {slash.hint !== null ? <span>{slash.hint}</span> : null}
          </span>
          <span>
            <span
              className="mr-1 inline-flex items-center rounded border px-1.25 py-px font-mono text-console-11 text-text-secondary"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              ↵
            </span>
            send{' '}
            <span
              className="ml-1 inline-flex items-center rounded border px-1.25 py-px font-mono text-console-11 text-text-secondary"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              ⇧↵
            </span>{' '}
            newline
          </span>
        </div>
      </div>
      {preview !== null ? (
        <ImageLightbox
          images={images}
          index={preview}
          onIndex={i => {
            setPreviewId(images[i]?.id ?? null);
          }}
          onClose={() => {
            setPreviewId(null);
          }}
        />
      ) : null}
    </div>
  );
}
