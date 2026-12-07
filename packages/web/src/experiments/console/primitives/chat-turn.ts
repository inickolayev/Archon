/**
 * ChessWin (chesswin-factory#46): what a chat message says about the queue and the model.
 *
 * A user message's `delivery` is where it is — waiting, in a turn, merged into the next turn,
 * or taken back; an answer's `turnModel` is what its turn ran with. Both ride the message
 * metadata the server stores; the shapes come from JSON somebody else wrote, so every field
 * is checked.
 */
export const TURN_TIERS = ['small', 'medium', 'large'] as const;
export const TURN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type TurnTier = (typeof TURN_TIERS)[number];
export type TurnEffort = (typeof TURN_EFFORTS)[number];

export interface TurnModelChoice {
  tier?: TurnTier;
  effort?: TurnEffort;
}

export type DeliveryState = 'queued' | 'delivered' | 'merged' | 'unqueued';
const DELIVERY_STATES: readonly DeliveryState[] = ['queued', 'delivered', 'merged', 'unqueued'];

export interface MessageDelivery {
  state: DeliveryState;
  turnId?: string;
}

export interface TurnModelUsed {
  provider: string;
  model?: string;
  tier?: string;
  effort?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readDelivery(metadata: Record<string, unknown>): MessageDelivery | null {
  const delivery = record(metadata.delivery);
  const state = delivery?.state;
  if (typeof state !== 'string' || !DELIVERY_STATES.includes(state as DeliveryState)) return null;
  const turnId = text(delivery?.turnId);
  return {
    state: state as DeliveryState,
    ...(turnId !== undefined ? { turnId } : {}),
  };
}

export function readTurnModel(metadata: Record<string, unknown>): TurnModelUsed | null {
  const used = record(metadata.turnModel);
  const provider = text(used?.provider);
  if (used === null || provider === undefined) return null;
  const model = text(used.model);
  const tier = text(used.tier);
  const effort = text(used.effort);
  return {
    provider,
    ...(model !== undefined ? { model } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

const DELIVERY_LABELS: Record<DeliveryState, string> = {
  queued: 'в очереди',
  delivered: 'доставлено в ход',
  merged: 'склеено',
  unqueued: 'снято',
};

export function deliveryLabel(state: DeliveryState): string {
  return DELIVERY_LABELS[state];
}

/** `opus · large · high`: the model (or the provider), then the tier and effort when known. */
export function captionOf(used: TurnModelUsed): string {
  return [used.model ?? used.provider, used.tier, used.effort]
    .filter((part): part is string => part !== undefined)
    .join(' · ');
}

/**
 * The reply a Stop names after a send. A send while a turn runs waits in the queue (its turn
 * id is the one that will take it), so Stop keeps naming the running turn; a send that
 * starts a turn names that one.
 */
export function turnToStop(running: string | undefined, sent: string, wasBusy: boolean): string {
  return wasBusy && running !== undefined ? running : sent;
}
