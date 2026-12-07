/**
 * ChessWin (chesswin-factory#47): a message one chat sends to another says so in its metadata
 * (`source: 'chat'` and the sending chat), so a person reading the history and the brake on
 * machine wakes (`child-turn-notice.ts`) both tell it from the person's own words.
 *
 * The mark rides on the in-process Request object the server made for the chat — never on
 * anything a client can send — and the message route reads it when it saves the message.
 * The text itself is wrapped as data from the sending chat (`chat-message-envelope.ts`)
 * before it is saved or handed to a turn.
 */
import { chatMessageEnvelope } from '@archon/core/conversations/chat-message-envelope';
import { CHAT_SENT_SOURCE } from '@archon/core/conversations/child-turn-notice';
import * as conversationDb from '@archon/core/db/conversations';

const senderByRequest = new WeakMap<Request, string>();

/** Mark an in-process request as sent by the chat whose row id is `conversationDbId`. */
export function markSentByChat(request: Request, conversationDbId: string): void {
  senderByRequest.set(request, conversationDbId);
}

/** The metadata a message saved by this request carries, when a chat sent it. */
export function sentByChatMetadata(
  request: Request
): { source: string; fromConversationId: string } | undefined {
  const sender = senderByRequest.get(request);
  return sender === undefined
    ? undefined
    : { source: CHAT_SENT_SOURCE, fromConversationId: sender };
}

/** The text as the receiving chat gets it: a chat's message wrapped, a person's as written. */
export async function asSentByChat(request: Request, text: string): Promise<string> {
  const sender = senderByRequest.get(request);
  if (sender === undefined) return text;
  const from = await conversationDb.getConversationById(sender);
  return chatMessageEnvelope(
    { conversationId: from?.platform_conversation_id ?? sender, title: from?.title ?? null },
    text
  );
}
