/**
 * The slash commands the engine answers itself, without a model. One list for the
 * orchestrator's routing and for what a chat suggests on `/`, so the two cannot drift.
 */
export interface EngineCommand {
  name: string;
  description: string;
  argumentHint: string;
}

export const ENGINE_COMMANDS: readonly EngineCommand[] = [
  { name: 'help', description: 'Show the commands', argumentHint: '' },
  { name: 'status', description: 'Session and project of this chat', argumentHint: '' },
  { name: 'skill', description: 'Skills and commands this chat can run', argumentHint: '[name]' },
  { name: 'mcp', description: 'MCP servers this chat connects, and their state', argumentHint: '' },
  { name: 'reset', description: 'Clear the conversation and start fresh', argumentHint: '' },
  {
    name: 'workflow',
    description: 'List, run and control workflows',
    argumentHint: '<subcommand>',
  },
  { name: 'worktree', description: 'Work in an isolated worktree', argumentHint: '<subcommand>' },
  // ChessWin: the chat's working branch (chesswin-factory#45).
  {
    name: 'branch',
    description: 'Move this chat to a named branch',
    argumentHint: '<branch> [--from <base>]',
  },
  // ChessWin: the chat's model tier and effort (chesswin-factory#46).
  {
    name: 'model',
    description: "Show or set this chat's model tier and effort",
    argumentHint: '[tier] [effort]',
  },
  { name: 'setproject', description: 'Bind this chat to a project', argumentHint: '<name>' },
  {
    name: 'detach-project',
    description: 'Make this chat neutral, keeping the project',
    argumentHint: '"<project>"',
  },
  {
    name: 'register-project',
    description: 'Register a local project',
    argumentHint: '<name> <path>',
  },
  {
    name: 'update-project',
    description: "Update a project's path",
    argumentHint: '<name> <new-path>',
  },
  { name: 'remove-project', description: 'Remove a registered project', argumentHint: '<name>' },
  { name: 'commands', description: "The project's registered commands", argumentHint: '' },
  { name: 'init', description: 'Create .archon in the project', argumentHint: '' },
];

/**
 * The commands `handleMessage` routes to a deterministic handler. `detach-project` is
 * absent on purpose: it is answered before the conversation row is read.
 */
export const DETERMINISTIC_COMMANDS: readonly string[] = ENGINE_COMMANDS.map(c => c.name).filter(
  name => name !== 'detach-project'
);

export function isEngineCommand(name: string): boolean {
  return ENGINE_COMMANDS.some(command => command.name === name);
}
