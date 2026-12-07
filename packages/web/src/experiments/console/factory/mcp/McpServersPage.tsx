import { useState, type ReactElement } from 'react';
import { reload, useEntity } from '../../store/cache';
import { K } from '../../store/keys';
import * as skill from '../../skills';
import { mcpServersKey } from '../../lib/all-chats';
import { relativeTime } from '../../lib/format';
import {
  listMcpServers,
  type ChatMcpServer,
  type McpServerGroup,
  type McpServers,
} from '../../skills/chats';
import type { Project } from '../../primitives/project';
import { PackFrame } from '../how-it-works/PackFrame';

/**
 * ChessWin (chesswin-factory#48): `/console/factory/mcp` — the MCP servers a chat connects. The
 * factory's are read from a session at the workspaces' root; a chosen project's from a session
 * in the project's folder, which also holds the factory's. Each says its scope and state (a
 * failed one with its error) and when it was checked; answers are cached for five minutes on the
 * server, and "Check again" asks the sessions anew.
 */
export function McpServersPage(): ReactElement {
  const [projectId, setProjectId] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const key = mcpServersKey(projectId);
  const { data, error } = useEntity<McpServers>(key, () => listMcpServers(projectId, false));
  const { data: projects } = useEntity<Project[]>(K.projects, () => skill.listProjects());

  const checkAgain = (): void => {
    setChecking(true);
    void reload(key, () => listMcpServers(projectId, true)).finally(() => {
      setChecking(false);
    });
  };

  return (
    <PackFrame
      title="MCP servers"
      subtitle="What a chat connects: the factory's servers, and a project's own"
      actions={
        <button
          type="button"
          onClick={checkAgain}
          disabled={checking}
          className="rounded-md border px-2.5 py-1 text-console-12 text-text-secondary transition-colors hover:text-text-primary disabled:opacity-50"
          style={{ borderColor: 'var(--border-bright)' }}
        >
          {checking ? 'Checking…' : 'Check again'}
        </button>
      }
    >
      {error !== undefined ? (
        <p className="font-mono text-console-12 text-error">
          The MCP servers could not be read: {error.message}
        </p>
      ) : null}
      <ServerGroup label="Factory MCP servers" title="Factory" group={data?.factory} />
      <section className="flex flex-col gap-2">
        <label className="flex items-center gap-2 text-console-13 text-text-secondary">
          Project
          <select
            aria-label="Project"
            value={projectId ?? ''}
            onChange={e => {
              setProjectId(e.target.value === '' ? null : e.target.value);
            }}
            className="rounded-md border bg-transparent px-2 py-1 text-console-12"
            style={{ borderColor: 'var(--border-bright)' }}
          >
            <option value="">Choose a project</option>
            {(projects ?? []).map(project => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        {projectId !== null ? (
          <ServerGroup
            label="Project MCP servers"
            title={projects?.find(p => p.id === projectId)?.name ?? 'Project'}
            group={data?.project ?? undefined}
          />
        ) : null}
      </section>
    </PackFrame>
  );
}

function ServerGroup({
  label,
  title,
  group,
}: {
  label: string;
  title: string;
  group: McpServerGroup | undefined;
}): ReactElement {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <div className="flex items-baseline gap-3">
        <h2 className="text-console-15 font-semibold text-text-primary">{title}</h2>
        <span className="font-mono text-console-11 text-text-tertiary">{checkedLine(group)}</span>
      </div>
      {group === undefined ? null : group.servers.length === 0 ? (
        <p className="text-console-13 text-text-tertiary">No MCP servers.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {group.servers.map(server => (
            <ServerRow key={`${server.scope}:${server.name}`} server={server} />
          ))}
        </ul>
      )}
    </section>
  );
}

function checkedLine(group: McpServerGroup | undefined): string {
  if (group === undefined) return 'Reading…';
  if (!group.described) return `${group.provider} cannot say which servers it connects`;
  if (group.checkedAt === null) return 'Not checked yet';
  return `Checked ${relativeTime(group.checkedAt)} · ${group.cwd}`;
}

const STATUS_CLASS: Record<ChatMcpServer['status'], string> = {
  connected: 'text-success',
  failed: 'text-error',
  needs_auth: 'text-warning',
  pending: 'text-text-tertiary',
  disabled: 'text-text-tertiary',
};

function ServerRow({ server }: { server: ChatMcpServer }): ReactElement {
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-md border border-border px-3 py-2">
      <span className="font-mono text-console-13 text-text-primary">{server.name}</span>
      <span className="rounded border border-border px-1.5 font-mono text-console-10 text-text-tertiary">
        {server.scope === 'builtin' ? 'built-in' : server.scope}
      </span>
      <span className={`font-mono text-console-12 ${STATUS_CLASS[server.status]}`}>
        {server.status.replace('_', ' ')}
      </span>
      {server.status === 'connected' ? (
        <span className="font-mono text-console-11 text-text-tertiary">
          {server.toolCount} tools
        </span>
      ) : null}
      {server.error !== undefined ? (
        <span className="basis-full font-mono text-console-11 text-error [overflow-wrap:anywhere]">
          {server.error}
        </span>
      ) : null}
    </li>
  );
}
