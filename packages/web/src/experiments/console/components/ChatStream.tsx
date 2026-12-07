import { Fragment, type ReactElement } from 'react';
import { MessageItem } from './MessageItem';
import type { Directory } from '../primitives/author';
import { ToolCallItem } from './ToolCallItem';
import { ConsoleWorkflowResultCard } from './ConsoleWorkflowResultCard';
import { isSystemCategory, type Message } from '../primitives/message';
import type { MessageQuote } from '../primitives/quoted-context';

interface ChatStreamProps {
  messages: Message[];
  /** Who is who, for the `you (…)` / other-person labels on each message. */
  directory?: Directory;
  /**
   * The conversation on screen, which is what makes the pictures an answer
   * names loadable — they are fetched through its own image route.
   */
  conversationId?: string;
  /**
   * When false (default) the chat reads like a conversation: only user/assistant
   * prose, no raw tool-call cards, no framework/system rows. The "agent is
   * working" indicator stands in for tool activity. When true (toggled from that
   * indicator) the full trace is revealed inline.
   */
  showTools?: boolean;
  /**
   * Take a message as the composer's quote. Absent, the stream reads exactly as
   * it did before and no message offers a reply.
   */
  onReply?: (quote: MessageQuote) => void;
  /** ChessWin (chesswin-factory#46): take a waiting message back out of the chat queue. */
  onUnqueue?: (messageId: string) => void;
}

/**
 * Message-only stream for the chat view. A pure chat has no RunEvent[] to merge
 * (unlike RunStream); each message renders as a MessageItem. Tool calls and
 * framework chatter are hidden by default to keep the chat conversational.
 *
 * Wrap in <StreamContextProvider> upstream (ChatPage) so StreamCard timestamps
 * resolve — pass runStartedAt: null for wall-clock display.
 */
export function ChatStream({
  messages,
  showTools = false,
  directory,
  conversationId,
  onReply,
  onUnqueue,
}: ChatStreamProps): ReactElement {
  // `workflow_result` messages are normally swept up by `isSystemCategory` (the
  // `workflow_` prefix), but they carry the run summary + a completion card — let
  // them through explicitly. Other `workflow_*` narration stays suppressed.
  const visible = showTools
    ? messages
    : messages.filter(
        m =>
          m.category === 'workflow_result' ||
          (!isSystemCategory(m.category) && m.content.trim().length > 0)
      );

  return (
    <div className="flex flex-col gap-3.5">
      {visible.map(message => {
        const hasMessageBody = message.content.trim().length > 0 || message.error !== null;
        return (
          <Fragment key={message.id}>
            {message.category === 'chat_interrupted' ? (
              <p className="pl-10 font-mono text-console-11 text-text-tertiary">Response stopped</p>
            ) : message.category === 'workflow_result' && message.workflowResult !== null ? (
              <ConsoleWorkflowResultCard
                runId={message.workflowResult.runId}
                workflowName={message.workflowResult.workflowName}
                summary={message.content}
              />
            ) : hasMessageBody ? (
              <MessageItem
                message={message}
                directory={directory}
                conversationId={conversationId}
                onReply={onReply}
                onUnqueue={onUnqueue}
              />
            ) : null}
            {showTools
              ? message.toolCalls.map((call, i) => (
                  <ToolCallItem
                    key={`${message.id}:tool:${i.toString()}`}
                    call={call}
                    timestamp={message.timestamp}
                  />
                ))
              : null}
          </Fragment>
        );
      })}
    </div>
  );
}
