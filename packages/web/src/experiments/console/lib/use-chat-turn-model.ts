/**
 * ChessWin (chesswin-factory#46): the chat's model tier and effort as the composer's pickers
 * show them. Read from the server when a chat opens (a choice made in Telegram shows here
 * too); a change stays local until the next send carries it, and the server remembers it
 * from then on. A chat not created yet runs the personal default.
 */
import { useEffect, useState } from 'react';
import type { TurnModelChoice } from '../primitives/chat-turn';

export type LoadTurnModel = (conversationId: string) => Promise<TurnModelChoice | undefined>;

export function useChatTurnModel(
  conversationId: string | null,
  load: LoadTurnModel
): { choice: TurnModelChoice; setChoice: (next: TurnModelChoice) => void } {
  const [choice, setChoice] = useState<TurnModelChoice>({});
  useEffect(() => {
    setChoice({});
    if (conversationId === null) return;
    let current = true;
    load(conversationId)
      .then(loaded => {
        if (current) setChoice(loaded ?? {});
      })
      .catch(() => {
        // The pickers then show the personal default; the next send still carries
        // whatever is picked, and the server keeps its own record either way.
      });
    return (): void => {
      current = false;
    };
  }, [conversationId, load]);
  return { choice, setChoice };
}
