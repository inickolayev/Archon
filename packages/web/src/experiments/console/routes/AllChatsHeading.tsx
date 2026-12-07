import type { ReactElement } from 'react';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import { getConversation } from '../skills/chats';
import { conversationKey } from '../lib/all-chats';
import type { ConversationSummary } from '../primitives/conversation';
import type { Project } from '../primitives/project';

/**
 * ChessWin (chesswin-factory#48): the chat header in All chats names the project the chat on
 * screen belongs to — read from the list, or from the chat's own record when a link opened a
 * chat the list does not hold (someone else's, say). An unsent chat names the project chosen.
 */
export function AllChatsHeading({
  conversationId,
  conversations,
  newChatProjectId,
}: {
  conversationId: string | null;
  conversations: readonly ConversationSummary[];
  newChatProjectId: string | null;
}): ReactElement {
  const { data: projects } = useEntity<Project[]>(K.projects, () => skill.listProjects());
  const listed =
    conversationId === null ? undefined : conversations.find(c => c.id === conversationId);
  const needsRecord = conversationId !== null && listed === undefined;
  const { data: record } = useEntity<ConversationSummary | null>(
    needsRecord ? conversationKey(conversationId) : 'noop:all-chats-heading',
    () => (needsRecord ? getConversation(conversationId) : Promise.resolve(null))
  );
  const conversation = listed ?? record ?? undefined;
  const codebaseId =
    conversationId === null ? newChatProjectId : (conversation?.codebaseId ?? null);
  const project = projects?.find(p => p.id === codebaseId);
  const known = conversationId === null || conversation !== undefined;

  return (
    <div className="min-w-0">
      <h1 className="truncate text-base font-medium text-text-primary">
        {!known ? 'Chat' : codebaseId === null ? 'No project' : (project?.name ?? 'Project')}
      </h1>
      <p className="text-xs text-text-tertiary">
        {!known ? 'Loading…' : (project?.path ?? 'All chats')}
      </p>
    </div>
  );
}
