/**
 * ChessWin (chesswin-factory#46): the chat's queue and model, drawn — a user message's
 * delivery (with «Убрать» while it waits), an answer's model caption, and the tier and
 * effort pickers beside the composer.
 */
import type { ReactElement } from 'react';
import {
  TURN_EFFORTS,
  TURN_TIERS,
  captionOf,
  deliveryLabel,
  type MessageDelivery,
  type TurnEffort,
  type TurnModelChoice,
  type TurnModelUsed,
  type TurnTier,
} from '../primitives/chat-turn';

export function DeliveryLabel({
  delivery,
  onUnqueue,
}: {
  delivery: MessageDelivery;
  onUnqueue?: () => void;
}): ReactElement {
  return (
    <div className="mt-1.25 flex items-center gap-2 self-end font-mono text-console-11 text-text-tertiary">
      <span>{deliveryLabel(delivery.state)}</span>
      {delivery.state === 'queued' && onUnqueue !== undefined ? (
        <button
          type="button"
          onClick={onUnqueue}
          title="Убрать — агент это сообщение не получит"
          className="rounded px-1 text-text-secondary transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary"
        >
          Убрать
        </button>
      ) : null}
    </div>
  );
}

export function TurnModelCaption({ turnModel }: { turnModel: TurnModelUsed }): ReactElement {
  return (
    <div className="mt-1.25 pl-11 font-mono text-console-10 text-text-tertiary">
      {captionOf(turnModel)}
    </div>
  );
}

const PICKER =
  'rounded border bg-transparent px-1 py-px font-mono text-console-11 text-text-secondary focus:outline-none';

export function TurnModelPicker({
  value,
  onChange,
}: {
  value: TurnModelChoice;
  onChange: (next: TurnModelChoice) => void;
}): ReactElement {
  return (
    <span className="flex items-center gap-1.5">
      <select
        aria-label="Model tier"
        title="Уровень модели — действует для чата до смены"
        className={PICKER}
        style={{ borderColor: 'var(--border-bright)' }}
        value={value.tier ?? ''}
        onChange={e => {
          const tier = e.target.value as TurnTier | '';
          const { tier: _old, ...rest } = value;
          onChange(tier === '' ? rest : { ...rest, tier });
        }}
      >
        <option value="">модель: по умолчанию</option>
        {TURN_TIERS.map(tier => (
          <option key={tier} value={tier}>
            {tier}
          </option>
        ))}
      </select>
      <select
        aria-label="Effort"
        title="Усилие — действует для чата до смены"
        className={PICKER}
        style={{ borderColor: 'var(--border-bright)' }}
        value={value.effort ?? ''}
        onChange={e => {
          const effort = e.target.value as TurnEffort | '';
          const { effort: _old, ...rest } = value;
          onChange(effort === '' ? rest : { ...rest, effort });
        }}
      >
        <option value="">усилие: по умолчанию</option>
        {TURN_EFFORTS.map(effort => (
          <option key={effort} value={effort}>
            {effort}
          </option>
        ))}
      </select>
    </span>
  );
}
