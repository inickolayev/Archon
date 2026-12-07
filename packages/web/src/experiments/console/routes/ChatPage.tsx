import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ChatStream } from '../components/ChatStream';
import { ChatComposer } from '../components/ChatComposer';
import { ChatPicker } from '../components/ChatPicker';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { WorkingIndicator } from '../components/WorkingIndicator';
import { WorkflowDock } from '../components/WorkflowDock';
import { EmptyState } from '../components/EmptyState';
import { StreamContextProvider } from '../lib/stream-context';
import { useConversationSSE } from '../lib/sse';
import { followTail } from '../lib/follow-tail';
import { useEntity, invalidate } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import { chatBranchRefusal, createChatOnBranch } from '../skills/chat-branch';
import { createChat, listAllConversations } from '../skills/chats';
import { ensureUtc } from '../lib/format';
import type { Project } from '../primitives/project';
import type { Message } from '../primitives/message';
import type { ConversationSummary } from '../primitives/conversation';
import type { MessageQuote } from '../primitives/quoted-context';
import { EMPTY_DIRECTORY, type Directory } from '../primitives/author';
import { TurnModelPicker } from '../components/ChatTurnBits';
import { turnToStop, type TurnModelChoice } from '../primitives/chat-turn';
import { useChatTurnModel } from '../lib/use-chat-turn-model';
import { chatSlashCommands } from '../components/SlashSuggestions';
import { AllChatsHeading } from './AllChatsHeading';
import { ALL_CHATS_SCOPE, CONVERSATION_LISTS, allChatsKey, chatPagePath } from '../lib/all-chats';

// While a turn is active, refetch messages on this cadence so streamed replies
// still surface if a per-conversation SSE event is dropped (cross-origin
// EventSource in dev can miss bursts). Mirrors RunDetailPage's safety-net poll.
const ACTIVE_POLL_MS = 3000;
// Consider the turn done once the trailing message is an assistant reply that
// has stayed stable this long, unless the server still reports the turn locked.
const SETTLE_MS = 6000;
// Hard cap so a turn that never produces a reply (server error, etc.) can't
// disable the composer forever. Measured from the last thing that HAPPENED in
// the conversation, not from the moment the wait began: a chat can legitimately
// stay busy for longer than this now that a message typed on the phone
// mid-turn lands in the history immediately and queues behind the running
// turn. Time since the last row is the honest reading of "nothing is coming".
// It does not apply while the server reports the conversation locked.
const MAX_WAIT_MS = 300_000;
// Distance from the bottom (px) within which we treat the scroll as "at bottom"
// — drives both auto-scroll stickiness and the jump-to-bottom button's visibility.
const NEAR_BOTTOM_PX = 120;
// URL segment for a chat that exists only on screen: nothing is created until
// the first send, so `New chat` is a route, not a write.
const NEW_CHAT_SEGMENT = 'new';

/** Sort key for the chat list: never-used chats sink to the bottom. */
function activityMs(conversation: ConversationSummary): number {
  if (conversation.lastActivityAt === null) return 0;
  const ms = new Date(ensureUtc(conversation.lastActivityAt)).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

// The chat a person last had open in a project, for a bare `/chat` to return to.
// Starting a run from the draft card creates a conversation of its own, so "the most
// recent conversation" alone would land the person in that run's chat instead.
const chatKey = (projectId: string): string => `archon.console.chat.${projectId}`;

function readStoredChat(projectId: string): string | null {
  try {
    return localStorage.getItem(chatKey(projectId));
  } catch {
    return null;
  }
}

function writeStoredChat(projectId: string, conversationId: string): void {
  try {
    localStorage.setItem(chatKey(projectId), conversationId);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
}

/**
 * Project-scoped agent chat. A tab peer of the runs view under a project.
 *
 * A project can hold many chats. The one on screen is named by the URL
 * (`/console/p/:projectId/chat/:conversationId`), so a reload or the Back
 * button returns to the same chat instead of silently landing on another;
 * `/chat` with no id redirects to the chat this browser last had open there
 * (else the most recent one), and `/chat/new` is an
 * empty chat that becomes real on its first send (creation stays lazy — the
 * button can be pressed all day without writing a row).
 *
 * Everything the composer shows — busy, the send error, the attachment chips —
 * belongs to the conversation on screen and is reset when it changes, so no
 * state leaks from one chat into another.
 *
 * Data flow mirrors RunDetailPage: load messages via useEntity(K.messages),
 * keep live via useConversationSSE (invalidate → refetch), render with the
 * shared MessageItem/ToolCallItem cards inside a StreamContextProvider.
 */
export function ChatPage(): ReactElement {
  const { projectId, conversationId } = useParams<{
    projectId: string;
    conversationId?: string;
  }>();
  const navigate = useNavigate();

  const { data: project } = useEntity<Project | null>(
    projectId !== undefined ? K.project(projectId) : 'noop:no-project',
    () => (projectId !== undefined ? skill.getProject(projectId) : Promise.resolve(null))
  );

  // Who wrote what. Shared by the chat list and the message headers so the
  // same person reads the same way in both. A failure here is cosmetic: the
  // labels fall back to the plain role names.
  const { data: directoryData } = useEntity<Directory>(K.directory, () => skill.getDirectory());
  const directory = directoryData ?? EMPTY_DIRECTORY;

  // ChessWin (chesswin-factory#48): with no project in the address this is All chats —
  // every chat of mine, of every project and of none.
  const { data: conversations, error: conversationsError } = useEntity<ConversationSummary[]>(
    projectId !== undefined ? K.conversations(projectId) : allChatsKey(false),
    () =>
      projectId !== undefined ? skill.listConversations(projectId) : listAllConversations(false)
  );
  const { data: projects } = useEntity<Project[]>(K.projects, () => skill.listProjects());
  // The project an unsent chat of All chats is created in; null for none.
  const [newChatProjectId, setNewChatProjectId] = useState<string | null>(null);

  // Every conversation of the project, whatever platform it was born on: a
  // chat started in Telegram continues here and vice versa. Sorted by last
  // activity rather than trusting the API's order — "the most recent chat" is
  // what a bare /chat adopts, so it has to be true.
  const projectConversations = useMemo(
    () => (conversations ?? []).slice().sort((a, b) => activityMs(b) - activityMs(a)),
    [conversations]
  );

  // The URL is the source of truth. `new` (or an id we have not been given)
  // means "unsent chat" — null until the first send creates one.
  const activeConvId =
    conversationId === undefined || conversationId === NEW_CHAT_SEGMENT ? null : conversationId;

  const chatPath = useCallback(
    (segment: string): string => chatPagePath(projectId, segment),
    [projectId]
  );

  // Bare `/chat` adopts the chat last open here, else the most recent one, and
  // puts it in the URL (replace, so Back still leaves the chat rather than
  // bouncing between the two forms).
  useEffect(() => {
    if (conversationId !== undefined) return;
    const stored = readStoredChat(projectId ?? ALL_CHATS_SCOPE);
    const pick = projectConversations.find(c => c.id === stored) ?? projectConversations[0];
    if (pick !== undefined) navigate(chatPath(pick.id), { replace: true });
  }, [conversationId, projectId, projectConversations, navigate, chatPath]);

  // Remember the chat on screen, so the bare `/chat` above can come back to it.
  useEffect(() => {
    if (activeConvId !== null) writeStoredChat(projectId ?? ALL_CHATS_SCOPE, activeConvId);
  }, [projectId, activeConvId]);

  const { data: messages, error: messagesError } = useEntity<Message[]>(
    activeConvId !== null ? K.messages(activeConvId) : 'noop:no-conv',
    () => (activeConvId !== null ? skill.listMessages(activeConvId) : Promise.resolve([]))
  );

  // `busy` = a reply is pending → composer disabled (Stop shown) + recovery poll.
  // Driven by message content and the send action, so it stays correct even when
  // the per-conversation SSE drops or never connects (which it can, cross-origin
  // in dev). When SSE is there, its lock events are authoritative: lock:true keeps
  // the turn busy through message silence, lock:false ends it at once.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Non-error advisory (distinct channel from `error` so it doesn't read as a
  // send failure) — e.g. files dropped from a first message.
  const [notice, setNotice] = useState<string | null>(null);
  // The message the next send answers, picked from the stream. It belongs to
  // the conversation on screen, so switching chats drops it with everything
  // else that described the previous one.
  const [replyTo, setReplyTo] = useState<MessageQuote | null>(null);
  const cancelReply = useCallback((): void => {
    setReplyTo(null);
  }, []);

  // Turn-completion state. The settle timer (below) is the correctness floor — it
  // works even when SSE is absent. The SSE lock event is a fast-path on top of it.
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleSigRef = useRef('');
  // The server's own word that a turn is running (SSE conversation_lock:true). While it
  // holds, message silence does not end the turn: a long tool call is quiet, and the
  // Stop control must stay for as long as the reply can still be stopped.
  const serverLockedRef = useRef(false);
  // The reply a Stop names: the turn the latest lock event said started, or the one this
  // page's send started. A stop names it so it never stops the reply queued after it.
  const turnIdRef = useRef<string | undefined>(undefined);

  // Last trailing message seen, whatever its role — the clock the hard cap
  // below runs against.
  const activitySigRef = useRef('');
  const busySinceRef = useRef(0);

  // Read inside callbacks that must not re-subscribe the SSE stream on every
  // conversation switch (see onLockChange below).
  const activeConvIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeConvIdRef.current = activeConvId;
  }, [activeConvId]);

  // End of a turn, from either detector. The refetch matters: the recovery poll
  // stops the moment `busy` clears, and the lock can be released a beat after
  // the reply row is written — a poll that raced ahead of that write would
  // otherwise leave the answer invisible until a reload (seen on the first turn
  // of a freshly created chat).
  const finishTurn = useCallback((): void => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    setBusy(false);
    const id = activeConvIdRef.current;
    if (id !== null) invalidate(K.messages(id));
  }, []);

  // SSE accelerator: invalidates the message cache on text/tool events. Via
  // onLockChange, conversation_lock:true holds `busy` against the settle timer and
  // names the turn a Stop addresses; conversation_lock:false ends the turn at once
  // instead of waiting out SETTLE_MS. Must be useCallback-stable — the hook's effect
  // depends on it, so an inline lambda would reconnect the EventSource on every render.
  const onLockChange = useCallback(
    (locked: boolean, turnId: string | undefined): void => {
      serverLockedRef.current = locked;
      if (locked) {
        if (turnId !== undefined) turnIdRef.current = turnId;
        setBusy(true);
        return;
      }
      turnIdRef.current = undefined;
      finishTurn();
    },
    [finishTurn]
  );
  // A stream that closed for good reports no more locks, so the last one it reported
  // stops counting and the settle timer and cap decide again.
  const onStreamClosed = useCallback((): void => {
    serverLockedRef.current = false;
  }, []);
  useConversationSSE(activeConvId, onLockChange, onStreamClosed);

  // Derive turn state from the trailing message: a user message means a reply
  // is pending; once an assistant reply lands and stays stable for SETTLE_MS the
  // turn is done. This also recovers a reload mid-turn (trailing user message).
  useEffect(() => {
    const list = messages ?? [];
    const last = list[list.length - 1];
    if (last === undefined) return;
    const sig = `${list.length}:${last.id}`;
    // Any new trailing row is activity, whoever wrote it — a mid-turn message
    // from the phone counts as much as a reply does. The cap restarts from here
    // so a long queue is waited out rather than declared dead.
    if (sig !== activitySigRef.current) {
      activitySigRef.current = sig;
      busySinceRef.current = Date.now();
    }
    if (last.role === 'user') {
      settleSigRef.current = '';
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      setBusy(true);
      return;
    }
    // Trailing message is an assistant/system reply. Arm the settle timer once;
    // re-arm only on real content change so identical poll refetches (same sig)
    // don't reset it forever.
    if (sig === settleSigRef.current) return;
    settleSigRef.current = sig;
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      if (!serverLockedRef.current) finishTurn();
    }, SETTLE_MS);
  }, [messages, finishTurn]);
  useEffect(
    () => (): void => {
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    },
    []
  );

  // Switching chats: drop everything that described the previous one. `busy` is
  // re-derived from the new chat's trailing message by the effect above, so a
  // chat that is mid-turn still comes back locked. The one case we must not
  // reset is the switch we make ourselves right after creating a conversation —
  // its first message is already in flight.
  const justCreatedRef = useRef<string | null>(null);
  useEffect(() => {
    if (justCreatedRef.current !== null && justCreatedRef.current === activeConvId) {
      justCreatedRef.current = null;
      return;
    }
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    settleSigRef.current = '';
    serverLockedRef.current = false;
    turnIdRef.current = undefined;
    setBusy(false);
    setError(null);
    setNotice(null);
    setReplyTo(null);
  }, [activeConvId]);

  // Recovery poll: while a reply is pending, refetch messages on a cadence so a
  // dropped or absent SSE event can't hide the reply. Hard-caps at MAX_WAIT_MS
  // since the last activity (see the settle detector above).
  useEffect(() => {
    if (!busy || activeConvId === null) return;
    busySinceRef.current = Date.now();
    const id = setInterval(() => {
      // The cap guards against a turn nobody reports on. A lock the server holds is a
      // report: a reconnect's lock snapshot corrects a stale one, and a stream that
      // closed for good drops it (onStreamClosed).
      if (Date.now() - busySinceRef.current > MAX_WAIT_MS && !serverLockedRef.current) {
        setBusy(false);
        return;
      }
      invalidate(K.messages(activeConvId));
    }, ACTIVE_POLL_MS);
    return (): void => {
      clearInterval(id);
    };
  }, [busy, activeConvId]);

  // Reveal the raw tool trace inline (toggled from the working indicator).
  const [showTools, setShowTools] = useState(false);

  // ChessWin (chesswin-factory#46): the chat's model tier and effort. A send carries only
  // what was changed here; the pickers read the chat again once a turn is over.
  const turnModel = useChatTurnModel(activeConvId, loadTurnModel, busy);

  const onSend = (text: string, files?: File[]): void => {
    // ChessWin (chesswin-factory#46): a send while the chat answers waits for the running
    // turn's next step; Stop keeps naming the running turn.
    const wasBusy = busy;
    setError(null);
    setNotice(null);
    setBusy(true); // optimistic: show the reply as pending immediately
    void (async (): Promise<void> => {
      try {
        if (activeConvId === null) {
          const conv =
            projectId !== undefined
              ? await skill.createConversation(projectId, text, turnModel.carried)
              : await createChat(newChatProjectId, text, turnModel.carried);
          turnModel.sent();
          justCreatedRef.current = conv.conversationId;
          // Replace: the unsent `/chat/new` entry is not worth a Back step.
          navigate(chatPath(conv.conversationId), { replace: true });
          turnIdRef.current = conv.turnId;
          invalidate(CONVERSATION_LISTS);
          invalidate(K.messages(conv.conversationId));
          // createConversation is JSON-only — files can't ride the first message.
          // Surface it as a non-error notice (not silently dropped); phrased so
          // it's actionable once the agent replies (the composer is locked while
          // `busy`), not "now".
          if (files !== undefined && files.length > 0) {
            setNotice(
              "Files aren't attached to the first message of a new chat — re-attach and send them once the chat has started."
            );
          }
        } else {
          const sent = await skill.sendMessage(activeConvId, text, files, turnModel.carried);
          turnModel.sent();
          turnIdRef.current = turnToStop(turnIdRef.current, sent, wasBusy);
          invalidate(K.messages(activeConvId));
        }
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : 'Send failed.');
        if (!wasBusy) setBusy(false); // unblock so the user can retry
      }
      // On success `busy` stays true until the settle detector sees the reply.
    })();
  };

  // `busy` is not cleared here: the server's lock release (SSE) or the stop marker
  // message (settle detector) returns the composer to idle once the turn has ended.
  const onStop = (): void => {
    if (activeConvId === null) return;
    const turnId = turnIdRef.current;
    if (turnId === undefined) {
      setError('Stop failed: the server has not said which reply is running yet.');
      return;
    }
    skill.cancelConversation(activeConvId, turnId).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : 'Stop failed.');
    });
  };

  // ChessWin (chesswin-factory#46): take a waiting message back before the agent has it.
  const onUnqueue = (messageId: string): void => {
    if (activeConvId === null) return;
    const id = activeConvId;
    skill
      .unqueueMessage(id, messageId)
      .then(() => {
        invalidate(K.messages(id));
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : 'Could not take the message back.');
      });
  };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  // Follow intent comes from navigation, never from geometry after content grows.
  // The callback ref owns the observer across conditional content mounts.
  const contentRef = useCallback((node: HTMLDivElement | null): (() => void) | undefined => {
    if (node === null) return undefined;
    lastBottomRef.current = true;
    setAtBottom(true);
    const observer = new ResizeObserver(() => {
      followTail(scrollRef.current, lastBottomRef.current);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    lastBottomRef.current = near;
    setAtBottom(near);
  }, []);
  const scrollToBottom = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    lastBottomRef.current = true;
    setAtBottom(true);
    followTail(el, true);
  }, []);

  const messageList = messages ?? [];

  // Surface a failed (re)load of the conversation list or message history — a
  // revalidation can fail silently (network blip, server restart) and otherwise
  // leave stale/empty data with no signal. Send errors take precedence.
  const loadError = messagesError ?? conversationsError;

  // Current activity for the working indicator: the latest tool the agent
  // invoked in the in-flight turn (walk back to the last user message).
  const currentActivity = useMemo<string | null>(() => {
    for (let i = messageList.length - 1; i >= 0; i--) {
      const m = messageList[i];
      if (m === undefined) continue;
      if (m.role === 'user') break;
      if (m.role === 'assistant' && m.toolCalls.length > 0) {
        return m.toolCalls[m.toolCalls.length - 1]?.name ?? null;
      }
    }
    return null;
  }, [messageList]);

  return (
    <section className="flex h-full flex-col">
      <header className="flex flex-col gap-3 border-b border-border px-6 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          {projectId !== undefined ? (
            <div className="min-w-0">
              <h1 className="truncate text-base font-medium text-text-primary">
                {project?.name ?? 'Project'}
              </h1>
              <p className="text-xs text-text-tertiary">{project?.path ?? 'Loading…'}</p>
            </div>
          ) : (
            <AllChatsHeading
              conversationId={activeConvId}
              conversations={projectConversations}
              newChatProjectId={newChatProjectId}
            />
          )}
          <ChatPicker
            conversations={projectConversations}
            activeId={activeConvId}
            directory={directory}
            onSelect={id => {
              navigate(chatPath(id));
            }}
            onNewChat={() => {
              navigate(chatPath(NEW_CHAT_SEGMENT));
            }}
            // ChessWin: a chat on its own branch is created at once (chesswin-factory#45).
            onNewChatOnBranch={async request => {
              if (projectId === undefined) return;
              const conv = await createChatOnBranch(projectId, request).catch((e: unknown) => {
                throw new Error(chatBranchRefusal(e));
              });
              invalidate(K.conversations(projectId));
              invalidate(K.messages(conv.conversationId));
              navigate(chatPath(conv.conversationId));
            }}
            projectChoice={
              projectId === undefined
                ? {
                    projects: projects ?? [],
                    value: newChatProjectId,
                    onChange: setNewChatProjectId,
                  }
                : undefined
            }
          />
        </div>
        {projectId !== undefined ? <ProjectViewTabs projectId={projectId} active="chat" /> : null}
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto px-7.5 pt-6.5 pb-4.5"
        >
          {/* Match the composer's centered 940px column (design: .stream-inner) */}
          <div ref={contentRef} className="mx-auto max-w-235">
            {messageList.length === 0 && !busy ? (
              activeConvId === null ? (
                <EmptyState
                  title="New chat."
                  hint="It starts when you send the first message — nothing is saved before that."
                />
              ) : (
                <EmptyState
                  title="No messages yet."
                  hint="Ask the agent about this project, or tell it what to run."
                />
              )
            ) : (
              <StreamContextProvider value={{ runStartedAt: null }}>
                <ChatStream
                  messages={messageList}
                  showTools={showTools}
                  directory={directory}
                  conversationId={activeConvId ?? undefined}
                  onReply={setReplyTo}
                  onUnqueue={onUnqueue}
                />
                {busy ? (
                  <WorkingIndicator
                    activity={currentActivity}
                    expanded={showTools}
                    onToggle={() => {
                      setShowTools(v => !v);
                    }}
                  />
                ) : null}
              </StreamContextProvider>
            )}
          </div>
        </div>
        {!atBottom ? (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="Jump to bottom"
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-surface-elevated px-3 py-1 text-console-11 text-text-secondary shadow-md transition-colors hover:text-text-primary"
          >
            <span aria-hidden>↓</span>
            Jump to bottom
          </button>
        ) : null}
      </div>

      {projectId !== undefined ? <WorkflowDock projectId={projectId} /> : null}

      {notice !== null ? (
        <div className="shrink-0 border-t border-warning/30 bg-warning/[0.06] px-6 py-2 font-mono text-console-11 text-warning">
          {notice}
        </div>
      ) : null}

      <ChatError error={error} loadError={loadError} />

      {/* Keyed by conversation: a chat switch remounts the composer, so a draft
          or an attachment chip can never follow you into another chat (the
          unmount also revokes the thumbnails' object URLs). */}
      <ChatComposer
        key={activeConvId ?? NEW_CHAT_SEGMENT}
        onSend={onSend}
        // The first send of a new chat goes through `createConversation`, which
        // is JSON-only: nothing can ride it. So a recording alone cannot start a
        // chat, and the composer says so instead of swallowing the clip.
        canSendWithoutText={activeConvId !== null}
        // ChessWin (chesswin-factory#46): typing stays open while the chat answers; only the
        // first message of a new chat (the chat is being created) holds the composer.
        disabled={busy && activeConvId === null}
        busy={busy}
        quote={replyTo}
        onCancelQuote={cancelReply}
        onStop={activeConvId !== null ? onStop : undefined}
        footerStart={<TurnModelPicker value={turnModel.choice} onChange={turnModel.setChoice} />}
        slashCommands={chatSlashCommands(activeConvId, projectId ?? newChatProjectId)}
      />
    </section>
  );
}

/** ChessWin (chesswin-factory#46): the chat's model choice, as the server holds it. */
async function loadTurnModel(conversationId: string): Promise<TurnModelChoice | undefined> {
  return (await skill.getTurnState(conversationId)).turnModel;
}

function ChatError({
  error,
  loadError,
}: {
  error: string | null;
  loadError: Error | undefined;
}): ReactElement | null {
  return error !== null || loadError !== undefined ? (
    <div className="shrink-0 border-t border-error/30 bg-error/[0.06] px-6 py-2 font-mono text-console-11 text-error">
      {error ?? `Failed to load chat: ${loadError?.message ?? 'unknown error'}`}
    </div>
  ) : null;
}
