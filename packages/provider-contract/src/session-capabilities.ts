/**
 * What a provider session can do before anyone talks to it: the slash commands and skills it
 * would accept as `/name`, and the MCP servers it would connect. The session itself is the
 * source of truth, not a walk of skill directories: only the runtime knows its plugins, its
 * built-in commands and what its own configuration loaded (chesswin-factory#48).
 */

/** One command or skill the session runs when a prompt starts with `/<name>`. */
export interface SessionCommand {
  /** Without the leading slash; a plugin's skill is `plugin:skill`. */
  name: string;
  description: string;
  /** How the arguments are spelled, such as `<issue number>`; empty when none is declared. */
  argumentHint: string;
  /** The runtime's own command rather than one a user, project, plugin or MCP server defined. */
  builtin: boolean;
  aliases: string[];
}

/** Connection states, as the provider-event `mcp_server_status` spells them. */
export type SessionMcpServerStatus = 'connected' | 'failed' | 'needs_auth' | 'pending' | 'disabled';

/** One MCP server the session configured. */
export interface SessionMcpServer {
  name: string;
  status: SessionMcpServerStatus;
  /** The vendor's error text, for the operator. Nothing branches on it. */
  error?: string;
  /** Where the definition came from as the runtime names it (`project`, `user`, `plugin`, …). */
  source?: string;
  /** Tools the server offered; 0 when it is not connected. */
  toolCount: number;
}

export interface ChatSessionCapabilities {
  commands: SessionCommand[];
  mcpServers: SessionMcpServer[];
}

/** The same identity and configuration a chat turn in `cwd` would run with. */
export interface DescribeSessionRequest {
  cwd: string;
  assistantConfig?: Record<string, unknown>;
  env?: Record<string, string>;
  protectedEnvKeys?: readonly string[];
  userCredentialEnvKeys?: readonly string[];
  signal: AbortSignal;
}
