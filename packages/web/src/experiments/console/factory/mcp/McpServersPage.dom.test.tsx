/**
 * ChessWin (chesswin-factory#48): the Factory's MCP page lists the factory's MCP servers and, for
 * a chosen project, that project's, each with its scope and state — a failed one with its error —
 * and when the state was checked; "Check again" asks the sessions anew.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import type { Project } from '../../primitives/project';
import { clearAll, invalidate, set } from '../../store/cache';
import { K } from '../../store/keys';
import { installDom } from '../test-dom.test-helpers';

const { mount, settle } = await installDom();
const { McpServersPage } = await import('./McpServersPage');

const project = (id: string, name: string): Project => ({
  id,
  name,
  path: `/work/${name}`,
  defaultBranch: 'main',
  repositoryUrl: null,
  lastSyncedAt: null,
  kind: 'repo',
  itemPacks: [],
});

const group = (cwd: string, servers: unknown[]) => ({
  cwd,
  provider: 'claude',
  described: true,
  checkedAt: '2026-12-07T10:00:00.000Z',
  servers,
});
const grafana = { name: 'grafana', scope: 'factory', status: 'connected', toolCount: 12 };
const db = { name: 'db', scope: 'project', status: 'failed', error: 'refused', toolCount: 0 };

let requests: string[] = [];
function serve(): void {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      requests.push(url);
      if (url.startsWith('/api/mcp-servers')) {
        return Response.json({
          factory: group('/ws', [grafana]),
          project: url.includes('codebaseId=cb-streti')
            ? group('/work/streti', [grafana, db])
            : null,
        });
      }
      throw new Error(`the test fetched ${url}`);
    },
    { preconnect: globalThis.fetch.preconnect }
  );
}

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  requests = [];
  for (const prefix of ['projects', 'mcp-servers']) invalidate(prefix);
});

async function open(): Promise<HTMLElement> {
  // Another file of the same run may have filled these keys: start from an empty cache.
  clearAll();
  set(K.projects, [project('cb-streti', 'streti')]);
  serve();
  const mounted = await mount(
    <MemoryRouter>
      <McpServersPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

const rows = (root: HTMLElement, section: string): string[] => [
  ...[...root.querySelectorAll(`[aria-label="${section}"] li`)].map(li => li.textContent ?? ''),
];

test('the factory’s servers with their scope and state, and when they were checked', async () => {
  const root = await open();
  expect(requests).toEqual(['/api/mcp-servers']);
  const factory = rows(root, 'Factory MCP servers');
  expect(factory).toHaveLength(1);
  expect(factory[0]).toContain('grafana');
  expect(factory[0]).toContain('factory');
  expect(factory[0]).toContain('connected');
  expect(factory[0]).toContain('12 tools');
  expect(root.textContent).toContain('Checked');
});

test('a chosen project’s servers, a failed one with its error', async () => {
  const root = await open();
  const choice = root.querySelector<HTMLSelectElement>('select[aria-label="Project"]');
  await act(async () => {
    if (choice === null) return;
    choice.value = 'cb-streti';
    choice.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await settle();

  expect(requests.at(-1)).toBe('/api/mcp-servers?codebaseId=cb-streti');
  const servers = rows(root, 'Project MCP servers');
  expect(servers).toHaveLength(2);
  const failed = servers.find(s => s.includes('db'));
  expect(failed).toContain('project');
  expect(failed).toContain('failed');
  expect(failed).toContain('refused');
});

test('Check again asks the sessions anew', async () => {
  const root = await open();
  const again = [...root.querySelectorAll('button')].find(b => b.textContent === 'Check again');
  await act(async () => again?.click());
  await settle();
  expect(requests.at(-1)).toBe('/api/mcp-servers?refresh=1');
});
