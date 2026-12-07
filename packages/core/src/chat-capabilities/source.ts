/**
 * Where each command a session offers comes from. The runtime names a command but not its
 * origin, so the engine answers it from the places a chat's skills can live:
 *
 * - `engine`  — the engine's own deterministic commands;
 * - `plugin`  — a plugin's skill, which the runtime spells `<plugin>:<skill>`;
 * - `factory` — listed in `.claude/skills/.factory-skills`, which the factory's deploy writes
 *   next to the skills it places in a project's working directory (chesswin-factory#48), or
 *   found in the user's own skill roots (the container user's configuration is the factory's);
 * - `project` — a skill or command in the project's own `.agents/skills`, `.claude/skills` or
 *   `.claude/commands`;
 * - `builtin` — everything else: the runtime's own commands.
 */
import { redactMcpError } from './redact';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { projectSkillSearchRoots } from '@archon/paths/skills';
import type { SessionCommand, SessionMcpServer } from '@archon/providers/types';
import { ENGINE_COMMANDS, isEngineCommand } from './engine-commands';

export type CommandSource = 'engine' | 'project' | 'factory' | 'plugin' | 'builtin';

export interface ChatCommand {
  name: string;
  description: string;
  argumentHint: string;
  source: CommandSource;
}

export type McpScope = 'project' | 'factory' | 'builtin';

export interface ChatMcpServer {
  name: string;
  scope: McpScope;
  status: SessionMcpServer['status'];
  error?: string;
  toolCount: number;
}

/** Written by the factory's deploy; one skill name per line. */
export const FACTORY_SKILLS_LIST = join('.claude', 'skills', '.factory-skills');

function readFactorySkills(cwd: string): Set<string> {
  const path = join(cwd, FACTORY_SKILLS_LIST);
  if (!existsSync(path)) return new Set();
  return new Set(
    readFileSync(path, 'utf-8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== '' && !line.startsWith('#'))
  );
}

function inRoots(roots: readonly string[], name: string): boolean {
  return roots.some(root => existsSync(join(root, name)));
}

function sourceOf(
  command: SessionCommand,
  cwd: string,
  home: string,
  factorySkills: ReadonlySet<string>
): CommandSource {
  if (command.builtin) return 'builtin';
  if (command.name.includes(':')) return 'plugin';
  if (factorySkills.has(command.name)) return 'factory';
  if (
    inRoots(projectSkillSearchRoots(cwd), command.name) ||
    existsSync(join(cwd, '.claude', 'commands', `${command.name}.md`))
  ) {
    return 'project';
  }
  if (inRoots([join(home, '.agents', 'skills'), join(home, '.claude', 'skills')], command.name)) {
    return 'factory';
  }
  return 'builtin';
}

/** The engine's commands, then the session's own with their source; engine names win. */
export function classifyCommands(
  session: readonly SessionCommand[],
  cwd: string,
  home: string = process.env.HOME ?? homedir()
): ChatCommand[] {
  const factorySkills = readFactorySkills(cwd);
  const engine: ChatCommand[] = ENGINE_COMMANDS.map(command => ({
    ...command,
    source: 'engine',
  }));
  const seen = new Set<string>();
  const own: ChatCommand[] = [];
  for (const command of session) {
    if (isEngineCommand(command.name) || seen.has(command.name)) continue;
    seen.add(command.name);
    own.push({
      name: command.name,
      description: command.description,
      argumentHint: command.argumentHint,
      source: sourceOf(command, cwd, home, factorySkills),
    });
  }
  return [...engine, ...own];
}

/**
 * A server from the repository's `.mcp.json` is the project's; the engine's in-process
 * tools (`sdk`) are built in; every other origin is the container user's configuration,
 * which is the factory's.
 */
export function classifyMcpServers(servers: readonly SessionMcpServer[]): ChatMcpServer[] {
  return servers.map(server => {
    const entry: ChatMcpServer = {
      name: server.name,
      scope:
        server.source === 'project' ? 'project' : server.source === 'sdk' ? 'builtin' : 'factory',
      status: server.status,
      toolCount: server.toolCount,
    };
    if (server.error !== undefined) entry.error = redactMcpError(server.error);
    return entry;
  });
}
