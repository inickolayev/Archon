import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionCommand } from '@archon/providers/types';
import { trackTempRoots } from '@archon/paths/test-utils';
import { classifyCommands, classifyMcpServers } from './source';
import { ENGINE_COMMANDS } from './engine-commands';

const trackTempRoot = trackTempRoots();

function fixture(): { cwd: string; home: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'chat-capabilities-')));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { cwd, home };
}

function skill(dir: string, name: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
}

function command(name: string, extra: Partial<SessionCommand> = {}): SessionCommand {
  return {
    name,
    description: `${name} does it`,
    argumentHint: '',
    builtin: false,
    aliases: [],
    ...extra,
  };
}

function sourceOf(commands: ReturnType<typeof classifyCommands>, name: string): string | undefined {
  return commands.find(c => c.name === name)?.source;
}

describe('classifyCommands', () => {
  test('a skill in the project repository is the project’s', () => {
    const { cwd, home } = fixture();
    skill(join(cwd, '.claude', 'skills'), 'prepare-task');
    skill(join(cwd, '.agents', 'skills'), 'complete-task');
    const commands = classifyCommands(
      [command('prepare-task'), command('complete-task')],
      cwd,
      home
    );
    expect(sourceOf(commands, 'prepare-task')).toBe('project');
    expect(sourceOf(commands, 'complete-task')).toBe('project');
  });

  test('a skill the factory deployed is the factory’s, though it sits in the project directory', () => {
    const { cwd, home } = fixture();
    skill(join(cwd, '.claude', 'skills'), 'chat-coordinator');
    writeFileSync(join(cwd, '.claude', 'skills', '.factory-skills'), 'chat-coordinator\n');
    const commands = classifyCommands([command('chat-coordinator')], cwd, home);
    expect(sourceOf(commands, 'chat-coordinator')).toBe('factory');
  });

  test('a skill in the user’s own roots is the factory’s', () => {
    const { cwd, home } = fixture();
    skill(join(home, '.claude', 'skills'), 'shared-review');
    expect(sourceOf(classifyCommands([command('shared-review')], cwd, home), 'shared-review')).toBe(
      'factory'
    );
  });

  test('a plugin skill is the plugin’s, by its prefix', () => {
    const { cwd, home } = fixture();
    const commands = classifyCommands([command('posthog:insights')], cwd, home);
    expect(sourceOf(commands, 'posthog:insights')).toBe('plugin');
  });

  test('a command of the runtime itself is built in', () => {
    const { cwd, home } = fixture();
    const commands = classifyCommands([command('compact', { builtin: true })], cwd, home);
    expect(sourceOf(commands, 'compact')).toBe('builtin');
  });

  test('the engine’s own commands lead the list, and a runtime command of the same name is dropped', () => {
    const { cwd, home } = fixture();
    const commands = classifyCommands(
      [command('status', { builtin: true }), command('compact', { builtin: true })],
      cwd,
      home
    );
    expect(commands.slice(0, ENGINE_COMMANDS.length).every(c => c.source === 'engine')).toBe(true);
    expect(commands.filter(c => c.name === 'status')).toEqual([
      expect.objectContaining({ source: 'engine' }),
    ]);
    expect(commands.map(c => c.name)).toContain('skill');
    expect(commands.map(c => c.name)).toContain('mcp');
  });

  test('description and argument hint are kept', () => {
    const { cwd, home } = fixture();
    skill(join(cwd, '.claude', 'skills'), 'prepare-task');
    const [first] = classifyCommands(
      [command('prepare-task', { argumentHint: '<issue>' })],
      cwd,
      home
    ).filter(c => c.source !== 'engine');
    expect(first).toEqual({
      name: 'prepare-task',
      description: 'prepare-task does it',
      argumentHint: '<issue>',
      source: 'project',
    });
  });
});

describe('classifyMcpServers', () => {
  test('an error is redacted before anyone sees it', () => {
    const [server] = classifyMcpServers([
      {
        name: 'linear',
        status: 'failed',
        error: 'HTTP 401 from https://mcp.linear.app/sse?api_key=lin_123',
        source: 'user',
        toolCount: 0,
      },
    ]);
    expect(server?.error).toBe('HTTP 401 from https://mcp.linear.app/sse');
  });

  test('a server from the project’s .mcp.json is the project’s, the in-process one built in, the rest the factory’s', () => {
    const servers = classifyMcpServers([
      {
        name: 'chesswin-db-dev',
        status: 'failed',
        error: 'refused',
        source: 'project',
        toolCount: 0,
      },
      { name: 'grafana', status: 'connected', source: 'user', toolCount: 3 },
      { name: 'archon', status: 'connected', source: 'sdk', toolCount: 5 },
      { name: 'linear', status: 'needs_auth', toolCount: 0 },
    ]);
    expect(servers.map(s => [s.name, s.scope])).toEqual([
      ['chesswin-db-dev', 'project'],
      ['grafana', 'factory'],
      ['archon', 'builtin'],
      ['linear', 'factory'],
    ]);
    expect(servers[0]?.error).toBe('refused');
  });
});
