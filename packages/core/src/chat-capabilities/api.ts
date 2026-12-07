/**
 * What hosts outside the engine core (the server's REST routes) read of a chat's session:
 * the session a chat or project would start, and what it offers. The orchestrator uses the
 * rest of this module through `./index`.
 */
export { chatTarget, describeTarget, projectTarget } from './service';
export type { CapabilityTarget, ChatSessionView } from './service';
export type { ChatCommand, ChatMcpServer, CommandSource, McpScope } from './source';
