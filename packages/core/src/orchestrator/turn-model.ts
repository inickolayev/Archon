/**
 * ChessWin (chesswin-factory#46): a chat's model tier and effort.
 *
 * A message may carry a tier (`small | medium | large`) and an effort
 * (`low | medium | high | xhigh | max`); Telegram sets them with `/model`. The choice is
 * written to the chat (`remote_agent_conversations.turn_model`), not to the message: a turn
 * reads it when it starts, so a choice that arrives while a turn runs changes the next turn,
 * not this one, and a merged turn runs with the last of its messages' choices. A field not
 * given keeps its value; a chat with nothing chosen runs the personal default, exactly as
 * before.
 *
 * The tier goes through the same tier resolution as the rest of the engine (install, repo
 * and personal tiers); the effort goes on the one effort channel (`nodeConfig.effort`) and
 * the provider clamps a rung it does not offer.
 */
import { createLogger } from '@archon/paths';
import { providerRegistry } from '@archon/providers';
import type { SendQueryOptions } from '@archon/providers/types';
import type { IPlatformAdapter, MessageMetadata } from '../types';
import { resolvePresetEffort } from '@archon/workflows/model-validation';
import { getDialect, pool } from '../db/connection';
import { parseMetadata } from '../utils/conversation-queue-store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator.turn-model');
  return cachedLog;
}

export const TURN_TIERS = ['small', 'medium', 'large'] as const;
export const TURN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type TurnTier = (typeof TURN_TIERS)[number];
export type TurnEffort = (typeof TURN_EFFORTS)[number];

export interface TurnModelChoice {
  tier?: TurnTier;
  effort?: TurnEffort;
}

/** What a turn actually ran with — the caption under its answer. */
export interface TurnModelUsed {
  provider: string;
  model?: string;
  tier?: string;
  effort?: string;
}

export function isTurnTier(value: unknown): value is TurnTier {
  return typeof value === 'string' && (TURN_TIERS as readonly string[]).includes(value);
}

export function isTurnEffort(value: unknown): value is TurnEffort {
  return typeof value === 'string' && (TURN_EFFORTS as readonly string[]).includes(value);
}

/** The refusal of a value outside the lists, naming what is allowed. */
export const TURN_MODEL_ALLOWED = `уровень: ${TURN_TIERS.join(', ')}; усилие: ${TURN_EFFORTS.join(', ')}`;

function toChoice(raw: unknown): TurnModelChoice | undefined {
  const parsed = parseMetadata(raw);
  const choice: TurnModelChoice = {
    ...(isTurnTier(parsed.tier) ? { tier: parsed.tier } : {}),
    ...(isTurnEffort(parsed.effort) ? { effort: parsed.effort } : {}),
  };
  return choice.tier === undefined && choice.effort === undefined ? undefined : choice;
}

/** The chat's choice, or undefined when nothing was chosen. */
export async function readTurnModel(
  conversationDbId: string
): Promise<TurnModelChoice | undefined> {
  const result = await pool.query<{ turn_model: unknown }>(
    'SELECT turn_model FROM remote_agent_conversations WHERE id = $1',
    [conversationDbId]
  );
  return toChoice(result.rows[0]?.turn_model);
}

/**
 * Merge a message's choice into the chat's: a field not given keeps its value. One UPDATE
 * merges in the database, so two changes made at once (a `/model` in Telegram, a picker in
 * the browser) both stay — a read-then-write would lose one.
 */
export async function rememberTurnModel(
  conversationDbId: string,
  choice: TurnModelChoice
): Promise<TurnModelChoice | undefined> {
  const patch: TurnModelChoice = {
    ...(choice.tier !== undefined ? { tier: choice.tier } : {}),
    ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
  };
  if (patch.tier !== undefined || patch.effort !== undefined) {
    // `'{}'` takes the column's type on both databases (JSONB on Postgres, TEXT on SQLite).
    await pool.query(
      `UPDATE remote_agent_conversations
       SET turn_model = ${getDialect().jsonMerge("COALESCE(turn_model, '{}')", 2)}
       WHERE id = $1`,
      [conversationDbId, JSON.stringify(patch)]
    );
  }
  return readTurnModel(conversationDbId);
}

/** Back to the personal default. */
export async function clearTurnModel(conversationDbId: string): Promise<void> {
  await pool.query('UPDATE remote_agent_conversations SET turn_model = NULL WHERE id = $1', [
    conversationDbId,
  ]);
}

/**
 * Put the chosen effort on the request, over a preset's. A provider with no reasoning
 * control keeps its default, with a warning — the same gate as a preset's effort.
 */
export function applyTurnEffort(
  provider: string,
  effort: TurnEffort,
  options: SendQueryOptions
): void {
  const decision = resolvePresetEffort(providerRegistry, provider, effort);
  if (!decision.ok) {
    getLog().warn({ provider, effort, reason: decision.reason }, 'turn_model.effort_dropped');
    return;
  }
  options.nodeConfig = { ...(options.nodeConfig ?? {}), effort };
}

export type ModelCommand =
  | { kind: 'show' }
  | { kind: 'default' }
  | { kind: 'set'; choice: TurnModelChoice }
  | { kind: 'invalid'; message: string };

/** `/model [tier] [effort]`, `/model default`. `medium` is a tier first, an effort second. */
export function parseModelCommand(args: readonly string[]): ModelCommand {
  const words = args.map(word => word.trim().toLowerCase()).filter(word => word !== '');
  if (words.length === 0) return { kind: 'show' };
  if (words.length === 1 && words[0] === 'default') return { kind: 'default' };
  const choice: TurnModelChoice = {};
  for (const word of words) {
    if (choice.tier === undefined && choice.effort === undefined && isTurnTier(word)) {
      choice.tier = word;
    } else if (choice.effort === undefined && isTurnEffort(word)) {
      choice.effort = word;
    } else {
      return {
        kind: 'invalid',
        message: `Не понял «${word}». Допустимо — ${TURN_MODEL_ALLOWED}; /model default — сброс.`,
      };
    }
  }
  return { kind: 'set', choice };
}

function describe(choice: TurnModelChoice | undefined): string {
  if (choice === undefined) return 'личное умолчание';
  return [
    choice.tier !== undefined ? `уровень ${choice.tier}` : undefined,
    choice.effort !== undefined ? `усилие ${choice.effort}` : undefined,
  ]
    .filter(part => part !== undefined)
    .join(', ');
}

/** The deterministic `/model` command: its reply. */
export async function handleModelCommand(
  conversationDbId: string,
  args: readonly string[]
): Promise<string> {
  const command = parseModelCommand(args);
  switch (command.kind) {
    case 'invalid':
      return command.message;
    case 'default':
      await clearTurnModel(conversationDbId);
      return 'Модель чата: личное умолчание.';
    case 'set':
      return `Модель чата: ${describe(await rememberTurnModel(conversationDbId, command.choice))}. Действует со следующего хода.`;
    case 'show':
      return `Модель чата: ${describe(await readTurnModel(conversationDbId))}. Допустимо — ${TURN_MODEL_ALLOWED}; /model default — сброс.`;
  }
}

/**
 * The platform the turn answers through, with what the turn ran with on each of its own
 * messages (those without a category: the answer, not tool lines or engine notices). The web
 * history keeps it with the answer; Telegram ignores it.
 */
export function withTurnModelCaption<T extends IPlatformAdapter>(
  platform: T,
  used: TurnModelUsed
): T {
  return new Proxy(platform, {
    get(target, prop): unknown {
      if (prop === 'sendMessage') {
        return (conversationId: string, message: string, metadata?: MessageMetadata) =>
          target.sendMessage(
            conversationId,
            message,
            metadata?.category === undefined ? { ...metadata, turnModel: used } : metadata
          );
      }
      // Bound to the target: adapters are classes with private fields.
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
