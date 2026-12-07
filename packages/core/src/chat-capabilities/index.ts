export {
  answerCapabilityCommand,
  chatTarget,
  clearChatCapabilityCache,
  describeTarget,
  findSessionCommand,
  projectTarget,
  rememberTurnCapabilities,
  type CapabilityTarget,
  type ChatSessionView,
} from './service';
export type { ChatCommand, ChatMcpServer, CommandSource, McpScope } from './source';
export { DETERMINISTIC_COMMANDS, ENGINE_COMMANDS } from './engine-commands';
export { commandFirstPrompt } from './slash-route';
