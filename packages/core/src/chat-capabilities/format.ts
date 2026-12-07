/**
 * The text `/skill` and `/mcp` answer with — the same on every platform, since the engine
 * answers them before any adapter-specific rendering.
 */
import type { ChatSessionView } from './service';
import type { ChatCommand, CommandSource, McpScope } from './source';

const SOURCE_LABEL: Record<CommandSource, string> = {
  project: 'project',
  factory: 'factory',
  plugin: 'plugin',
  engine: 'engine',
  builtin: 'built-in',
};

/** Detailed sources first: those are what a chat was set up with. */
const SOURCE_ORDER: readonly CommandSource[] = [
  'project',
  'factory',
  'plugin',
  'engine',
  'builtin',
];
/** Sources listed by name only: many short entries the reader rarely needs explained. */
const NAMES_ONLY: ReadonlySet<CommandSource> = new Set(['engine', 'builtin']);

const SCOPE_LABEL: Record<McpScope, string> = {
  project: 'project',
  factory: 'factory',
  builtin: 'built-in',
};

function checked(view: ChatSessionView): string {
  return view.checkedAt === null ? '' : ` (checked ${view.checkedAt})`;
}

function usage(command: ChatCommand): string {
  return command.argumentHint === ''
    ? `/${command.name}`
    : `/${command.name} ${command.argumentHint}`;
}

function notDescribed(view: ChatSessionView, what: string): string {
  return `This chat's assistant (${view.provider}) cannot list its ${what}.`;
}

/** `/skill`: every command of the chat by source; `/skill <name>`: that one command. */
export function formatSkills(view: ChatSessionView, name?: string): string {
  if (name !== undefined) {
    const wanted = name.replace(/^\//, '');
    const command = view.commands.find(c => c.name === wanted);
    if (command === undefined) return `No skill or command named \`/${wanted}\` in this chat.`;
    return [
      `\`${usage(command)}\` — ${SOURCE_LABEL[command.source]}`,
      ...(command.description !== '' ? ['', command.description] : []),
    ].join('\n');
  }
  const sections: string[] = [`**Skills and commands of this chat**${checked(view)}`];
  if (!view.described) sections.push(notDescribed(view, 'skills'));
  for (const source of SOURCE_ORDER) {
    const commands = view.commands.filter(c => c.source === source);
    if (commands.length === 0) continue;
    const heading = `**${SOURCE_LABEL[source]}**`;
    if (NAMES_ONLY.has(source)) {
      sections.push(`${heading}\n${commands.map(c => `\`/${c.name}\``).join(' ')}`);
      continue;
    }
    const lines = commands.map(c =>
      c.description === '' ? `- \`${usage(c)}\`` : `- \`${usage(c)}\` — ${c.description}`
    );
    sections.push(`${heading}\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}

/** `/mcp`: every MCP server of the chat with its scope and state. */
export function formatMcpServers(view: ChatSessionView): string {
  const heading = `**MCP servers of this chat**${checked(view)}`;
  if (!view.described) return `${heading}\n\n${notDescribed(view, 'MCP servers')}`;
  if (view.mcpServers.length === 0) return `${heading}\n\nNone.`;
  const lines = view.mcpServers.map(server => {
    const state =
      server.status === 'connected'
        ? `connected, ${String(server.toolCount)} tools`
        : server.error !== undefined
          ? `${server.status}: ${server.error}`
          : server.status;
    return `- \`${server.name}\` — ${SCOPE_LABEL[server.scope]} — ${state}`;
  });
  return `${heading}\n\n${lines.join('\n')}`;
}
