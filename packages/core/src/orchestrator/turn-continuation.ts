/**
 * ChessWin (chesswin-factory#46): after a server restart, nothing a chat was doing is lost.
 *
 * At start the engine reads what the previous process left behind:
 * - a turn recorded `running` was cut off by the restart. If it has not been continued
 *   before and showed a sign of life within `CHAT_TURN_CONTINUE_MAX_AGE_HOURS`, the engine
 *   continues it once — same conversation, same agent session (`handleMessage` resumes the
 *   stored one), with `TURN_CONTINUE_NOTE` as its input — and says so in the chat. Otherwise
 *   it is marked `interrupted`, and the chat says that instead;
 * - a queued message is answered by one next turn, as before the restart.
 *
 * The order is fixed: a turn that will be continued has its chat's working branch pushed
 * first (#45), so whatever it left uncommitted is in origin before anything runs on top of
 * it; a push that fails is said in the chat and the turn is continued anyway (#45 pushes again
 * when that turn ends). A turn that will not be continued is not pushed here: its branch is
 * pushed after the chat's next turn. Then the queues are drained — behind the continuation,
 * so messages sent during it are handed into it.
 *
 * What a cut turn was handed mid-turn and never confirmed reading goes back to the queue
 * first, so a crash between hand-over and confirmation loses nothing (review of #46).
 *
 * Which turns were cut off: recorded `running` (or `continued`) by another process. A turn of
 * this process is not; a turn of another process that showed life within `LIVE_WINDOW_MS`
 * may belong to a process still running on the same database, so the start waits that long
 * and leaves it alone if its record moved meanwhile (a running turn writes it every
 * `ACTIVITY_WRITE_INTERVAL_MS`, even through a long tool call).
 *
 * Why only once: a continuation that brings the server down again (a leak, a heavy step)
 * must not become a restart loop. Why six hours: past that the turn's context is more likely
 * stale than useful — the branch and main have moved, and the operator has seen the turn
 * stop and can repeat it. It covers the nightly maintenance window, so a nightly restart
 * continues the work and a restart after a weekend does not.
 */
import { createLogger } from '@archon/paths';
import * as store from '../utils/conversation-queue-store';
import { ACTIVITY_WRITE_INTERVAL_MS, openTurnInbox } from './turn-inbox';
import { TURN_CONTINUE_NOTE } from './turn-input';
import { readTurnModel } from './turn-model';
import type { QueuedTurnExtra } from './queued-turn';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator.turn-continuation');
  return cachedLog;
}

/** A turn whose record moved within this may still be running in another process. */
export const LIVE_WINDOW_MS = 3 * ACTIVITY_WRITE_INTERVAL_MS;

/** Past this, a turn a restart cut off is not continued. */
export const CHAT_TURN_CONTINUE_MAX_AGE_HOURS = 6;

/** What the chat shows when the engine continues a turn. */
export const TURN_CONTINUED_NOTICE = '↻ Ход продолжен после перезапуска сервера.';

/** What the chat shows when a cut-off turn is not continued. */
export const TURN_INTERRUPTED_NOTICE =
  '⏹ Ход прерван перезапуском сервера и сам не продолжен — повторите задачу, если она ещё нужна.';

/** The age limit, overridable with `CHAT_TURN_CONTINUE_MAX_AGE_HOURS`. */
export function continueMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHAT_TURN_CONTINUE_MAX_AGE_HOURS;
  const hours = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return (
    (Number.isFinite(hours) && hours >= 0 ? hours : CHAT_TURN_CONTINUE_MAX_AGE_HOURS) * 3_600_000
  );
}

export interface RecoveryDeps {
  /** Push the chat's working branch (#45), before anything runs on it. Never throws. */
  pushChatBranch(turn: store.RunningTurn): Promise<void>;
  /** Put a turn in the conversation's lock: its continuation (`runContinuedTurn`). */
  continueTurn(turn: store.RunningTurn): Promise<void>;
  /** Put a drain of one sender's queued messages in the conversation's lock. */
  drain(conversation: store.QueuedFrom): Promise<void>;
  /** Say something in the chat, where the history keeps it. */
  notice(conversation: store.ConversationRef, text: string): Promise<void>;
  /** ChessWin (chesswin-factory#47): a turn marked interrupted is over — its parent chat hears. */
  interrupted?(turn: store.RunningTurn): Promise<void>;
  now?: () => number;
  maxAgeMs?: number;
  /** This process; its own turns are never cut off. */
  bootId?: string;
  sleep?: (ms: number) => Promise<void>;
}

export interface RecoverySummary {
  continued: string[];
  interrupted: string[];
  drained: string[];
}

function willContinue(turn: store.RunningTurn, now: number, maxAgeMs: number): boolean {
  const { record } = turn;
  const age = now - Date.parse(record.lastActivityAt);
  const fresh = Number.isFinite(age) && age <= maxAgeMs;
  return record.state === 'running' && record.continued !== true && fresh;
}

async function settleCutTurn(
  turn: store.RunningTurn,
  deps: RecoveryDeps,
  now: number,
  maxAgeMs: number
): Promise<'continued' | 'interrupted' | 'gone'> {
  const { messageId, record } = turn;
  await store.returnUnconfirmedDeliveries(turn.conversationDbId, record.id, messageId);
  if (willContinue(turn, now, maxAgeMs)) {
    await deps.pushChatBranch(turn);
    if (await store.markTurnContinued(messageId, record.id, now)) {
      await deps.notice(turn, TURN_CONTINUED_NOTICE);
      await deps.continueTurn(turn);
      return 'continued';
    }
    return 'gone';
  }
  const from = record.state === 'continued' ? 'continued' : 'running';
  if (await store.markTurnInterrupted(messageId, record.id, from)) {
    await deps.notice(turn, TURN_INTERRUPTED_NOTICE);
    await deps.interrupted?.(turn);
    return 'interrupted';
  }
  return 'gone';
}

function sinceActivity(turn: store.RunningTurn, now: number): number {
  return now - Date.parse(turn.record.lastActivityAt);
}

/**
 * The turns a restart cut off: not this process's; and of another process's, only those
 * whose record did not move while this start waited `LIVE_WINDOW_MS`.
 */
async function cutOffTurns(deps: RecoveryDeps, bootId: string): Promise<store.RunningTurn[]> {
  const now = (deps.now ?? Date.now)();
  const others = (await store.listCutOffTurns()).filter(turn => turn.record.bootId !== bootId);
  const recent = others.filter(turn => sinceActivity(turn, now) < LIVE_WINDOW_MS);
  if (recent.length === 0) return others;
  await (deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(
    LIVE_WINDOW_MS
  );
  const after = new Map(
    (await store.listCutOffTurns()).map(turn => [turn.messageId, turn.record.lastActivityAt])
  );
  const silent = recent.filter(turn => after.get(turn.messageId) === turn.record.lastActivityAt);
  return [...others.filter(turn => !recent.includes(turn)), ...silent];
}

/** Run once at server start, in the background once the server is up. */
export async function recoverChatTurns(deps: RecoveryDeps): Promise<RecoverySummary> {
  const maxAgeMs = deps.maxAgeMs ?? continueMaxAgeMs();
  const summary: RecoverySummary = { continued: [], interrupted: [], drained: [] };
  const cut = await cutOffTurns(deps, deps.bootId ?? store.CURRENT_BOOT_ID);
  const now = (deps.now ?? Date.now)();
  for (const turn of cut) {
    try {
      const outcome = await settleCutTurn(turn, deps, now, maxAgeMs);
      if (outcome !== 'gone') summary[outcome].push(turn.record.id);
    } catch (error) {
      getLog().error(
        { err: error, conversationDbId: turn.conversationDbId, turnId: turn.record.id },
        'turn_continuation.settle_failed'
      );
    }
  }
  for (const conversation of await store.listConversationsWithQueued()) {
    try {
      await deps.drain(conversation);
      summary.drained.push(conversation.conversationDbId);
    } catch (error) {
      getLog().error(
        { err: error, conversationDbId: conversation.conversationDbId },
        'turn_continuation.drain_failed'
      );
    }
  }
  getLog().info(
    {
      continued: summary.continued.length,
      interrupted: summary.interrupted.length,
      drained: summary.drained.length,
    },
    'turn_continuation.recovered'
  );
  return summary;
}

export interface ContinuedTurnInput {
  conversationDbId: string;
  /** The cut-off turn's own id: messages handed into the continuation are marked with it. */
  turnId: string;
  recordMessageId: string;
  /** The sender of the turn's first message: only theirs are handed into the continuation. */
  sender: store.Sender;
  signal: AbortSignal;
  run: (message: string, extra: QueuedTurnExtra) => Promise<void>;
  now?: () => number;
}

/** The continuation itself, inside the conversation's lock. */
export async function runContinuedTurn(input: ContinuedTurnInput): Promise<'ran' | 'nothing'> {
  const { conversationDbId, turnId, recordMessageId, sender, signal, run } = input;
  const now = input.now ?? Date.now;
  if (!(await store.resumeTurnRecord(recordMessageId, turnId, now()))) return 'nothing';
  const turnModel = await readTurnModel(conversationDbId);
  const inbox = openTurnInbox({ conversationDbId, turnId, recordMessageId, sender, now });
  getLog().info({ conversationDbId, turnId }, 'turn_continuation.started');
  try {
    await run(TURN_CONTINUE_NOTE, {
      chatTurn: { turnId, inbox, ...(turnModel !== undefined ? { turnModel } : {}) },
    });
  } finally {
    await inbox.close();
    await store
      .finishTurnRecord(recordMessageId, turnId, signal.aborted ? 'stopped' : 'answered')
      .catch((error: unknown) => {
        getLog().error({ err: error, conversationDbId, turnId }, 'turn_continuation.record_failed');
      });
  }
  return 'ran';
}
