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
 * The order is fixed: the chats' working branches are pushed first (#45), so whatever the cut
 * turn left uncommitted is in origin before anything runs on top of it; then the cut turns
 * are continued; then the queues are drained — behind the continuation, so messages sent
 * during it are handed into it.
 *
 * Why only once: a continuation that brings the server down again (a leak, a heavy step)
 * must not become a restart loop. Why six hours: past that the turn's context is more likely
 * stale than useful — the branch and main have moved, and the operator has seen the turn
 * stop and can repeat it. It covers the nightly maintenance window, so a nightly restart
 * continues the work and a restart after a weekend does not.
 */
import { createLogger } from '@archon/paths';
import * as store from '../utils/conversation-queue-store';
import { openTurnInbox } from './turn-inbox';
import { TURN_CONTINUE_NOTE } from './turn-input';
import { readTurnModel } from './turn-model';
import type { QueuedTurnExtra } from './queued-turn';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator.turn-continuation');
  return cachedLog;
}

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
  /** Put a drain of the conversation's queued messages in its lock. */
  drain(conversation: store.ConversationRef): Promise<void>;
  /** Say something in the chat, where the history keeps it. */
  notice(conversation: store.ConversationRef, text: string): Promise<void>;
  /** ChessWin (chesswin-factory#47): a turn marked interrupted is over — its parent chat hears. */
  interrupted?(turn: store.RunningTurn): Promise<void>;
  now?: () => number;
  maxAgeMs?: number;
}

export interface RecoverySummary {
  continued: string[];
  interrupted: string[];
  drained: string[];
}

async function settleCutTurn(
  turn: store.RunningTurn,
  deps: RecoveryDeps,
  now: number,
  maxAgeMs: number
): Promise<'continued' | 'interrupted' | 'gone'> {
  const { messageId, record } = turn;
  const age = now - Date.parse(record.lastActivityAt);
  const fresh = Number.isFinite(age) && age <= maxAgeMs;
  if (record.state === 'running' && record.continued !== true && fresh) {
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

/** Run once at server start, before or as inbound messages begin. */
export async function recoverChatTurns(deps: RecoveryDeps): Promise<RecoverySummary> {
  const now = (deps.now ?? Date.now)();
  const maxAgeMs = deps.maxAgeMs ?? continueMaxAgeMs();
  const summary: RecoverySummary = { continued: [], interrupted: [], drained: [] };
  const cut = await store.listCutOffTurns();
  for (const turn of cut) await deps.pushChatBranch(turn);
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
  signal: AbortSignal;
  run: (message: string, extra: QueuedTurnExtra) => Promise<void>;
  now?: () => number;
}

/** The continuation itself, inside the conversation's lock. */
export async function runContinuedTurn(input: ContinuedTurnInput): Promise<'ran' | 'nothing'> {
  const { conversationDbId, turnId, recordMessageId, signal, run } = input;
  const now = input.now ?? Date.now;
  if (!(await store.resumeTurnRecord(recordMessageId, turnId, now()))) return 'nothing';
  const turnModel = await readTurnModel(conversationDbId);
  const inbox = openTurnInbox({ conversationDbId, turnId, recordMessageId, now });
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
