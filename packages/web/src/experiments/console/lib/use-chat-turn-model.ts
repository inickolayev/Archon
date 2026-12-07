/**
 * ChessWin (chesswin-factory#46): the chat's model tier and effort as the composer's pickers
 * show them. Read from the server when a chat opens and again whenever it is idle after a
 * turn (a `/model` sent in Telegram shows here too). A change made with the pickers stays
 * local until the next send carries it — and a send carries only the fields changed here,
 * so it never undoes a choice made elsewhere. A chat not created yet runs the personal
 * default.
 */
import { useEffect, useMemo, useState } from 'react';
import type { TurnModelChoice } from '../primitives/chat-turn';

export type LoadTurnModel = (conversationId: string) => Promise<TurnModelChoice | undefined>;

type Field = keyof TurnModelChoice;
const FIELDS: readonly Field[] = ['tier', 'effort'];

/** A field changed here: its new value, `undefined` for the personal default. */
type Changes = Partial<Record<Field, TurnModelChoice[Field] | undefined>>;

function overlay(loaded: TurnModelChoice, changes: Changes): TurnModelChoice {
  return FIELDS.reduce<TurnModelChoice>((shown, field) => {
    const value = field in changes ? changes[field] : loaded[field];
    return value === undefined ? shown : { ...shown, [field]: value };
  }, {});
}

export interface ChatTurnModel {
  /** What the pickers show. */
  choice: TurnModelChoice;
  setChoice: (next: TurnModelChoice) => void;
  /** What the next send carries: only the fields chosen here since the last send. */
  carried: TurnModelChoice;
  /** The send carried `carried`: the server holds it now. */
  sent: () => void;
}

export function useChatTurnModel(
  conversationId: string | null,
  load: LoadTurnModel,
  busy = false
): ChatTurnModel {
  const [loaded, setLoaded] = useState<TurnModelChoice>({});
  const [changes, setChanges] = useState<Changes>({});
  useEffect(() => {
    setLoaded({});
    setChanges({});
  }, [conversationId]);
  useEffect(() => {
    if (conversationId === null || busy) return;
    let current = true;
    load(conversationId)
      .then(next => {
        if (current) setLoaded(next ?? {});
      })
      .catch(() => {
        // The pickers keep what they show; the next send still carries what was
        // changed here, and the server keeps its own record either way.
      });
    return (): void => {
      current = false;
    };
  }, [conversationId, load, busy]);

  const choice = useMemo(() => overlay(loaded, changes), [loaded, changes]);
  const carried = useMemo(() => overlay({}, changes), [changes]);
  const setChoice = (next: TurnModelChoice): void => {
    setChanges(prev =>
      FIELDS.reduce<Changes>(
        (acc, field) => (next[field] === choice[field] ? acc : { ...acc, [field]: next[field] }),
        prev
      )
    );
  };
  const sent = (): void => {
    setLoaded(choice);
    setChanges({});
  };
  return { choice, setChoice, carried, sent };
}
