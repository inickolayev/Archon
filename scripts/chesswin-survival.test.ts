/**
 * What this fork adds on top of upstream, asserted to still be here.
 *
 * This exists because of how upstream's changes actually reach us. They move and rewrite
 * files — `outcome.py` became `outcome.ts`, a whole workflow pack changed language — and git
 * reports that as "they deleted it". Our side of such a file survives as an orphan, or our
 * file goes with the rename and nothing conflicts: a merge can drop a whole feature of ours
 * without a single conflict marker, and the tests that would have noticed disappear together
 * with the code they covered.
 *
 * So the list below is deliberately a list of PATHS, not of behaviours. Behaviour is what the
 * ordinary tests are for; they run only as long as they exist. This asserts existence, which is
 * the one thing no other check in this repository does.
 *
 * Keeping it honest: a path here proves the file is present, never that it still works. When a
 * feature is deliberately removed or moved, edit this list in the same commit — that edit is
 * the record of the decision, and a reviewer should ask about it.
 *
 * The nightly upstream catch-up treats a failure here as "stop and tell a human"
 * (chesswin-factory ADR 0008).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..');

/** Feature → the files without which it is simply gone. */
const OURS: Record<string, string[]> = {
  'several chats per project': [
    'packages/web/src/experiments/console/components/ChatList.tsx',
    'packages/web/src/experiments/console/components/ChatPicker.tsx',
    'packages/core/src/conversations/telegram-chats.ts',
    'packages/core/src/conversations/telegram-chats.test.ts',
  ],
  'Telegram access by account link, not by an id allowlist': [
    'packages/server/src/adapters/telegram-access.ts',
    'packages/server/src/adapters/telegram-access.test.ts',
    'packages/server/src/auth/link-tokens.ts',
    'packages/server/src/auth/link-tokens.test.ts',
    'packages/core/src/db/account-links.ts',
    'packages/core/src/db/account-links.test.ts',
    'packages/web/src/experiments/console/routes/LinkTelegramPage.tsx',
  ],
  'the operator can dictate': [
    'packages/server/src/voice/transcribe.ts',
    'packages/server/src/voice/transcribe.test.ts',
    'packages/server/src/voice/dictation.ts',
    'packages/server/src/voice/yandex-stt.ts',
    'packages/core/src/messaging/dictation.ts',
    'packages/core/src/messaging/dictation.test.ts',
  ],
  'the agent can answer with a picture': [
    'packages/core/src/messaging/image-references.ts',
    'packages/core/src/messaging/image-references.test.ts',
    'packages/core/src/messaging/image-access.ts',
    'packages/adapters/src/chat/telegram/outbound-images.ts',
    'packages/adapters/src/chat/telegram/outbound-images.test.ts',
    'packages/server/src/routes/api.conversation-images.test.ts',
  ],
  'attachments arrive the same way from the browser and from Telegram': [
    'packages/server/src/uploads/attachments.ts',
    'packages/server/src/uploads/attachments.test.ts',
    'packages/server/src/adapters/telegram-uploads.ts',
    'packages/server/src/adapters/telegram-uploads.test.ts',
  ],
  'the operator can stop a turn': [
    'packages/core/src/orchestrator/turn-control.ts',
    'packages/core/src/orchestrator/turn-control.test.ts',
  ],
  'an answer typed in the browser still reaches the phone': [
    'packages/server/src/adapters/mirror.ts',
    'packages/server/src/adapters/mirror.test.ts',
  ],
  'the model pickers list what each runtime offers now': [
    'packages/providers/src/claude/models.ts',
    'packages/providers/src/codex/models.ts',
    'packages/web/src/experiments/console/components/ModelPickerField.tsx',
  ],
  'a bare repository can own every checkout': [
    'packages/core/src/utils/workflow-source-root.test.ts',
  ],
  'a conversation survives a restart': [
    'packages/core/src/orchestrator/session-recovery.ts',
    'packages/core/src/orchestrator/session-recovery.test.ts',
    'packages/core/src/orchestrator/conversation-replay.ts',
  ],
  'the console shows the file a node runs': [
    'packages/workflows/src/resource-source.ts',
    'packages/workflows/src/resource-source.test.ts',
    'packages/web/src/experiments/console/components/NodeSourcePanel.tsx',
    'packages/web/src/experiments/console/components/NodeSourcePanel.test.tsx',
    'packages/web/src/experiments/console/skills/nodeSource.ts',
    'packages/web/src/experiments/console/primitives/resource-ref.ts',
    'packages/web/src/experiments/console/primitives/resource-ref.test.ts',
    'packages/web/src/experiments/console/builder/model/authoring-shape.ts',
    'packages/web/src/experiments/console/builder/model/authoring-shape.test.ts',
  ],
  // chesswin-factory ADR 0011 §6, issue #32: a run belongs to nobody, so it calls whoever asked.
  'a run calls its Telegram watchers to its gates and its end': [
    'packages/core/src/services/run-watchers.ts',
    'packages/core/src/services/run-watchers.test.ts',
    'packages/core/src/services/all-runs-watchers.ts',
    'packages/core/src/services/all-runs-watchers.test.ts',
    'packages/core/src/services/all-runs-watchers.integration.test.ts',
    'packages/core/src/handlers/commands/workflow-watch.ts',
    'packages/core/src/handlers/commands/workflow-watch.test.ts',
    'packages/server/src/adapters/telegram-attention.ts',
    'packages/server/src/adapters/telegram-attention.test.ts',
    'packages/server/src/adapters/telegram-attention-text.ts',
    'packages/server/src/adapters/telegram-attention-text.test.ts',
  ],
  'the Factory runs its global pack under a pinned --workflow-source': [
    'packages/cli/src/commands/workflow-source-global.ts',
    'packages/cli/src/commands/workflow-source-global.test.ts',
    'packages/cli/src/commands/workflow-source-global.integration.spec.ts',
  ], // chesswin-factory#48: a chat says what it can run with `/` and which MCP servers it has.
  'a chat knows its skills, commands and MCP servers': [
    'packages/provider-contract/src/session-capabilities.ts',
    'packages/providers/src/claude/describe-session.ts',
    'packages/providers/src/claude/describe-session.test.ts',
    'packages/core/src/chat-capabilities/index.ts',
    'packages/core/src/chat-capabilities/service.ts',
    'packages/core/src/chat-capabilities/source.ts',
    'packages/core/src/chat-capabilities/source.test.ts',
    'packages/core/src/chat-capabilities/cache.ts',
    'packages/core/src/chat-capabilities/cache.test.ts',
    'packages/core/src/chat-capabilities/redact.ts',
    'packages/core/src/chat-capabilities/redact.test.ts',
    'packages/core/src/chat-capabilities/engine-commands.ts',
    'packages/core/src/chat-capabilities/slash-route.ts',
    'packages/core/src/chat-capabilities/slash-route.test.ts',
    'packages/core/src/chat-capabilities/format.ts',
    'packages/core/src/orchestrator/session-commands.test.ts',
    'packages/server/src/routes/api.capabilities.ts',
    'packages/server/src/routes/api.capabilities.test.ts',
    'packages/server/src/routes/schemas/capabilities.schemas.ts',
    'packages/server/src/mcp/capability-tools.ts',
    'packages/server/src/mcp/capability-tools.test.ts',
  ],
  'the console shows every chat, suggests `/` commands and lists MCP servers': [
    'packages/web/src/experiments/console/lib/all-chats.ts',
    'packages/web/src/experiments/console/skills/chats.ts',
    'packages/web/src/experiments/console/skills/chats.test.ts',
    'packages/web/src/experiments/console/components/AllChatsRail.tsx',
    'packages/web/src/experiments/console/components/AllChatsRail.dom.test.tsx',
    'packages/web/src/experiments/console/components/SlashSuggestions.tsx',
    'packages/web/src/experiments/console/components/SlashSuggestions.dom.test.tsx',
    'packages/web/src/experiments/console/routes/AllChatsHeading.tsx',
    'packages/web/src/experiments/console/routes/ChatPage.all-chats.dom.test.tsx',
    'packages/web/src/experiments/console/factory/mcp/McpServersPage.tsx',
    'packages/web/src/experiments/console/factory/mcp/McpServersPage.dom.test.tsx',
  ],
  // A chat of a git project works in its own worktree on its own branch, and whatever a turn
  // did is in origin when it ends (chesswin-factory#45, ADR 0012).
  'a chat works on its own branch and pushes': [
    'packages/core/src/conversations/chat-branch.ts',
    'packages/core/src/conversations/chat-branch.test.ts',
    'packages/core/src/conversations/chat-branch-api.ts',
    'packages/core/src/conversations/chat-branch-git.ts',
    'packages/core/src/conversations/chat-branch-owner.ts',
    'packages/core/src/conversations/chat-branch-owner.test.ts',
    'packages/core/src/conversations/chat-branch-prompt.ts',
    'packages/core/src/conversations/chat-branch-push.ts',
    'packages/core/src/conversations/chat-branch-push.test.ts',
    'packages/core/src/conversations/chat-branch-secrets.ts',
    'packages/core/src/conversations/chat-branch-store.ts',
    'packages/core/src/conversations/chat-branch-turn.ts',
    'packages/core/src/test/chat-branch-fixture.ts',
    'packages/core/src/handlers/commands/branch.ts',
    'packages/core/src/handlers/commands/branch.test.ts',
    'packages/core/src/orchestrator/orchestrator-agent-chat-branch.test.ts',
    'packages/core/src/services/cleanup/chat-branch-cleanup.test.ts',
    'packages/server/src/routes/api.conversations-branch.ts',
    'packages/server/src/routes/api.conversations-branch.test.ts',
    'packages/server/src/mcp/archon-mcp-chat-branch.test.ts',
    'packages/web/src/experiments/console/components/NewChatOnBranch.tsx',
    'packages/web/src/experiments/console/components/NewChatOnBranch.test.tsx',
    'packages/web/src/experiments/console/skills/chat-branch.ts',
    'packages/web/src/experiments/console/skills/chat-branch.test.ts',
  ],
  // A message sent while the chat answers reaches the running turn at its next step or one
  // next turn; it can be taken back until then; a turn cut by a restart is continued once;
  // each message may carry a model tier and effort (chesswin-factory#46).
  'chat turns: messages into the running turn, model per message': [
    'packages/core/src/handlers/commands/model.ts',
    'packages/core/src/orchestrator/queued-turn.ts',
    'packages/core/src/orchestrator/queued-turn.test.ts',
    'packages/core/src/orchestrator/turn-continuation.ts',
    'packages/core/src/orchestrator/turn-continuation.integration.test.ts',
    'packages/core/src/orchestrator/turn-inbox.ts',
    'packages/core/src/orchestrator/turn-inbox.test.ts',
    'packages/core/src/orchestrator/turn-input.ts',
    'packages/core/src/orchestrator/turn-model.ts',
    'packages/core/src/orchestrator/turn-model.test.ts',
    'packages/core/src/orchestrator/turn-model-request.test.ts',
    'packages/core/src/utils/chat-turns.ts',
    'packages/core/src/utils/conversation-queue-store.ts',
    'packages/core/src/utils/conversation-queue-store.test.ts',
    'packages/server/src/adapters/telegram-queued-turn.ts',
    'packages/server/src/chat-turn-recovery.ts',
    'packages/server/src/chat-turn-recovery.test.ts',
    'packages/server/src/mcp/chat-turn-tools.ts',
    'packages/server/src/mcp/chat-tools.test.ts',
    'packages/server/src/routes/api.chat-turns.ts',
    'packages/server/src/routes/api.chat-turns.test.ts',
    'packages/server/src/routes/schemas/chat-turn.schemas.ts',
    'packages/web/src/experiments/console/components/ChatTurnBits.tsx',
    'packages/web/src/experiments/console/components/ChatTurnBits.test.tsx',
    'packages/web/src/experiments/console/lib/use-chat-turn-model.ts',
    'packages/web/src/experiments/console/lib/use-chat-turn-model.test.tsx',
    'packages/web/src/experiments/console/primitives/chat-turn.ts',
    'packages/web/src/experiments/console/primitives/chat-turn.test.ts',
  ],
  // A chat's agent creates, drives and stops other chats — in any project, two levels deep —
  // with the external MCP's own tools, and hears when a child's turn ends (chesswin-factory#47).
  'a chat can drive other chats': [
    'packages/core/src/conversations/chat-delegation.ts',
    'packages/core/src/conversations/chat-delegation.test.ts',
    'packages/core/src/conversations/chat-delegation-turn.ts',
    'packages/core/src/conversations/chat-delegation-turn.test.ts',
    'packages/core/src/conversations/chat-parent.ts',
    'packages/core/src/conversations/chat-parent.test.ts',
    'packages/core/src/conversations/child-turn-notice.ts',
    'packages/core/src/conversations/child-turn-notice.test.ts',
    'packages/core/src/orchestrator/orchestrator-agent-chat-delegation.test.ts',
    'packages/server/src/chat-delegation/acting-api-call.ts',
    'packages/server/src/chat-delegation/notify-parent.ts',
    'packages/server/src/chat-delegation/notify-parent.test.ts',
    'packages/server/src/chat-delegation/operations.ts',
    'packages/server/src/chat-delegation/operations.test.ts',
    'packages/server/src/chat-delegation/sent-by-chat.ts',
    'packages/server/src/mcp/archon-mcp-chat-delegation.test.ts',
    'packages/server/src/routes/api-message-dispatch-delegation.test.ts',
    'packages/server/src/routes/api.conversations-parent.test.ts',
  ],
};

/**
 * The other half: ours living INSIDE a file that is upstream's.
 *
 * The list above asserts existence, which is the right question for a file we added — it either
 * survived the merge or it did not. It is the wrong question for a line we added to a file that
 * will always be there: `dag-executor.ts` is not going to disappear, and a merge that drops our
 * three lines out of it leaves every path above intact.
 *
 * So each entry is a file of theirs plus the smallest fragment of ours that cannot be there by
 * accident. A fragment, not a behaviour: behaviour is what the ordinary tests are for. And
 * deliberately not a line number or a whole block — upstream reformats, and a check that breaks
 * on reformatting teaches people to silence it.
 *
 * Feature → [their file, the fragment of ours it must still contain].
 */
const OURS_INSIDE_THEIRS: Record<string, [string, string][]> = {
  'the engine tells an agent which run it is in': [
    // Without this an agent inherits the server's environment, where no run exists, and the
    // harness cannot tell a conversation from a run (chesswin-factory ADR 0011, ADR 0007).
    // Upstream shipped the same guarantee independently (#4059: `buildAiNodeEnvironment`,
    // spread after project env in agent and loop nodes), superseding our line in
    // `dag-executor.ts`; the fragment now follows their implementation.
    ['packages/workflows/src/exec-environment.ts', 'WORKFLOW_ID: execution.runId'],
  ],
  'a conversation can start the run that does real work': [
    // Without these a chat can only launch workflows that declare no inputs — which is none
    // of ours (chesswin-factory ADR 0011). Upstream now carries this itself: chat launches
    // moved from manage_run's `start` (which we had taught to take inputs) to the typed
    // `invoke_workflow` tool, whose inputs ride the launch to the dispatch gate. The
    // fragments are theirs; what is ours is the need for them to stay.
    ['packages/core/src/orchestrator/chat-tools.ts', 'resolveLaunchInputs'],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', '{ inputs }'],
  ],
  'two people cannot start two runs on one target': [
    // Ported from manage_run's `start` to `invoke_workflow` when upstream moved launches.
    ['packages/core/src/orchestrator/chat-tools.ts', 'liveRunFor'],
  ],
  'a run says who asked for it': [
    // Upstream split `db/workflows.ts` into `workflow-run-*` modules (#4509); the dashboard
    // query, and our join on it, now live in `workflow-run-lists.ts`.
    ['packages/core/src/db/workflow-run-lists.ts', 'user_display_name'],
    ['packages/workflows/src/schemas/workflow-run-listing.ts', 'user_display_name'],
    ['packages/web/src/experiments/console/components/RecentRunRow.tsx', 'run.startedBy'],
  ],
  // Upstream owns this file and ships `baseBranch: dev` in it, so a catch-up that takes their
  // version silently points every run in this repository at their branch instead of ours.
  'worktrees are cut from this fork, not from upstream': [
    ['.archon/config.yaml', 'baseBranch: chesswin'],
  ],
  // Without these the files above survive and nothing calls them: the bundled bot is no
  // destination of the attention router, and `/workflow watch` answers with the usage text.
  'a run calls its Telegram watchers to its gates and its end (wiring)': [
    ['packages/server/src/index.ts', 'createTelegramAttentionDestination('],
    ['packages/core/src/handlers/commands/workflow.ts', "case 'watch':"],
  ],
  // Without this the file above survives and admission ignores it: every `bin/factory run`
  // of the Factory's pack is refused again (chesswin-factory#40).
  'the Factory runs its global pack under a pinned --workflow-source (wiring)': [
    ['packages/cli/src/commands/workflow-run-source-check.ts', 'workflowSourceAdmits('],
  ], // Without these the files above survive and nothing calls them: `/name` goes to the model as
  // plain text, `/skill` and `/mcp` are unknown commands, the routes and tools are not served
  // and the console has no All chats, no `/` suggestions and no MCP page (chesswin-factory#48).
  'a chat knows its skills, commands and MCP servers (wiring)': [
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'findSessionCommand('],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'answerCapabilityCommand('],
    ['packages/providers/src/claude/provider.ts', 'observeSessionCapabilities('],
    ['packages/providers/src/claude/provider.ts', 'describeClaudeSession('],
    ['packages/providers/src/registry.ts', 'describeSession'],
    ['packages/core/src/services/provider-admission.ts', 'describeSession'],
    ['packages/provider-contract/src/plugin/wire.ts', "'onSessionCapabilities'"],
    ['packages/server/src/routes/api.ts', 'registerCapabilityRoutes('],
    ['packages/server/src/mcp/archon-mcp-server.ts', 'registerCapabilityTools('],
    [
      'packages/web/src/experiments/console/ConsoleApp.tsx',
      '<Route path="chat" element={<ChatPage />} />',
    ],
    ['packages/web/src/experiments/console/ConsoleApp.tsx', '<McpServersPage />'],
    ['packages/web/src/experiments/console/components/ProjectRail.tsx', '<RailModeSwitch'],
    ['packages/web/src/experiments/console/components/ChatComposer.tsx', 'useSlashSuggestions('],
    ['packages/web/src/experiments/console/routes/ChatPage.tsx', 'allChatsKey('],
    [
      'packages/web/src/experiments/console/primitives/conversation.ts',
      'codebaseId: raw.codebase_id',
    ],
  ],
  // Without these the files above survive and nothing calls them: chats edit the project's
  // base tree again, a turn's work stays unpushed, and `/branch` goes to the model
  // (chesswin-factory#45).
  'a chat works on its own branch and pushes (wiring)': [
    [
      'packages/core/src/orchestrator/orchestrator-agent.ts',
      'ensureChatBranch(conversation, codebases)',
    ],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'finishChatBranchTurn('],
    // The deterministic command list moved into our engine-commands.ts with #48.
    [
      'packages/core/src/chat-capabilities/engine-commands.ts',
      "ChessWin: the chat's working branch (chesswin-factory#45)",
    ],
    ['packages/core/src/orchestrator/prompt-builder.ts', 'chatBranchPromptSection('],
    ['packages/core/src/handlers/command-handler.ts', 'handleBranchCommand('],
    ['packages/core/package.json', './conversations/chat-branch-api'],
    ['packages/server/src/routes/api.conversations.ts', 'bindNewChatBranch('],
    ['packages/server/src/routes/schemas/conversation.schemas.ts', 'fromBranch:'],
    ['packages/server/src/mcp/chat-tools.ts', 'fromBranch'],
    ['packages/web/src/experiments/console/components/ChatPicker.tsx', '<NewChatOnBranch'],
    ['packages/web/src/experiments/console/routes/ChatPage.tsx', 'createChatOnBranch('],
  ],
  // Without these the files above survive and nothing calls them: a message sent mid-turn
  // starts a turn of its own again, nothing continues after a restart, and the model choice
  // is stored but never used (chesswin-factory#46).
  'chat turns: messages into the running turn, model per message (wiring)': [
    ['migrations/000_combined.sql', 'ADD COLUMN IF NOT EXISTS turn_model JSONB'],
    ['packages/core/src/db/adapters/sqlite.ts', 'turn_model'],
    ['packages/core/src/db/adapters/sqlite-migrations.ts', 'turn_model'],
    ['packages/core/src/utils/conversation-lock.ts', 'coalesce?: boolean'],
    ['packages/core/src/utils/conversation-lock.ts', 'activeTurn('],
    ['packages/core/src/orchestrator/chat-turn.ts', 'observeChunk?.('],
    ['packages/core/src/orchestrator/chat-request.ts', 'applyTurnEffort('],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'observeChunk: context.chatTurn'],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'withTurnModelCaption('],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'handleModelCommand('],
    [
      'packages/core/src/chat-capabilities/engine-commands.ts',
      "ChessWin: the chat's model tier and effort (chesswin-factory#46)",
    ],
    ['packages/core/src/conversations/inbound-message.ts', 'persistInboundMessageRow('],
    ['packages/server/src/index.ts', 'startChatTurnRecovery('],
    ['packages/server/src/routes/api.ts', 'registerChatTurnRoutes('],
    ['packages/server/src/routes/api-message-dispatch.ts', 'runQueuedTurn('],
    ['packages/server/src/routes/api-message-dispatch.ts', 'runContinuedTurn('],
    ['packages/server/src/routes/api.messages.ts', 'queuedDeliveryMetadata('],
    ['packages/server/src/routes/api.messages.ts', 'rememberTurnModel('],
    ['packages/server/src/routes/api.conversations.ts', 'rememberTurnModel('],
    ['packages/server/src/routes/schemas/conversation.schemas.ts', 'turnModelFieldsSchema'],
    ['packages/server/src/adapters/telegram-handlers.ts', 'dispatchQueuedTelegramMessage('],
    ['packages/server/src/adapters/web.ts', 'turnModel: metadata.turnModel'],
    ['packages/server/src/mcp/archon-mcp-server.ts', 'registerChatTurnTools('],
    // The tier and effort schemas live in the chat tools' one registry (chesswin-factory#47).
    ['packages/core/src/conversations/chat-delegation.ts', '.enum(TURN_TIERS)'],
    ['packages/server/src/mcp/chat-tools.ts', '...(tier !== undefined ? { tier } : {}),'],
    ['packages/web/src/experiments/console/primitives/message.ts', 'readDelivery('],
    ['packages/web/src/experiments/console/components/MessageItem.tsx', '<DeliveryLabel'],
    ['packages/web/src/experiments/console/components/MessageItem.tsx', '<TurnModelCaption'],
    ['packages/web/src/experiments/console/components/ChatComposer.tsx', 'footerStart'],
    ['packages/web/src/experiments/console/routes/ChatPage.tsx', '<TurnModelPicker'],
    [
      'packages/web/src/experiments/console/routes/ChatPage.tsx',
      'disabled={busy && activeConvId === null}',
    ],
    ['packages/web/src/experiments/console/skills/conversations.ts', 'unqueueMessage('],
  ],
  // Without these the files above survive and nothing calls them: a chat's turn gets no chat
  // tools, no parent is stored or shown, and no parent hears its child (chesswin-factory#47).
  'a chat can drive other chats (wiring)': [
    ['migrations/000_combined.sql', 'ADD COLUMN IF NOT EXISTS parent_conversation_id'],
    ['packages/core/src/db/adapters/sqlite.ts', 'parent_conversation_id'],
    ['packages/core/src/db/adapters/sqlite-migrations.ts', 'parent_conversation_id'],
    ['packages/core/src/db/conversations.ts', 'parentConversationId'],
    ['packages/core/package.json', './conversations/chat-delegation'],
    ['packages/core/package.json', './conversations/child-turn-notice'],
    ['packages/core/src/types/index.ts', 'chatOperations?:'],
    ['packages/core/src/orchestrator/orchestrator-agent.ts', 'chatDelegationTools('],
    ['packages/core/src/orchestrator/turn-continuation.ts', 'deps.interrupted?.('],
    ['packages/server/src/routes/api-message-dispatch.ts', 'notifyParentOfTurn('],
    ['packages/server/src/routes/api-message-dispatch.ts', 'chatOperations: delegation.operations'],
    ['packages/server/src/routes/api.ts', 'createChatOperations('],
    ['packages/server/src/index.ts', 'api.chatDelegation'],
    ['packages/server/src/chat-turn-recovery.ts', 'notifyParentOfTurn('],
    ['packages/server/src/routes/api.messages.ts', 'sentByChatMetadata('],
    ['packages/server/src/routes/api-request-auth.ts', 'actAsUserInProcess'],
    ['packages/server/src/mcp/api-client.ts', 'string | Request'],
    ['packages/server/src/mcp/chat-tools.ts', 'CHAT_TOOL_SPECS'],
    ['packages/server/src/routes/schemas/conversation.schemas.ts', 'parent_conversation_id'],
    ['packages/server/src/routes/api.conversations.ts', "c.req.query('parentId')"],
    [
      'packages/web/src/experiments/console/primitives/conversation.ts',
      'export function parentMark',
    ],
    ['packages/web/src/experiments/console/components/ChatList.tsx', 'parentMark('],
  ],
};

describe('what this fork adds is still here', () => {
  for (const [feature, paths] of Object.entries(OURS)) {
    test(feature, () => {
      const missing = paths.filter((path): boolean => !existsSync(join(REPO_ROOT, path)));
      expect(missing).toEqual([]);
    });
  }
});

describe('what this fork adds inside upstream files is still there', () => {
  for (const [feature, pairs] of Object.entries(OURS_INSIDE_THEIRS)) {
    test(feature, () => {
      const lost = pairs
        .filter(([path, fragment]): boolean => {
          const full = join(REPO_ROOT, path);
          if (!existsSync(full)) return true;
          return !readFileSync(full, 'utf-8').includes(fragment);
        })
        .map(([path, fragment]): string => `${path} no longer contains "${fragment}"`);
      expect(lost).toEqual([]);
    });
  }
});
