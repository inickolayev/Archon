/**
 * A git project with a bare `origin` and a scratch SQLite database, for the tests of a
 * chat's working branch (chesswin-factory#45). Real git throughout: what these tests
 * protect is what lands in origin, and only a real remote says that.
 *
 * Building the repository costs a few dozen git processes, so `setUpProjectTemplate` builds
 * it once per file and `restoreProject` copies it back at the same path before each test
 * (git records worktree links as absolute paths).
 */
import { mock } from 'bun:test';
import { cp, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import type { Codebase, Conversation } from '../types';

type SqliteModule = typeof import('../db/adapters/sqlite');
export type ChatBranchTestDb = InstanceType<SqliteModule['SqliteAdapter']>;

/** Point `../db/connection` at an in-memory SQLite database. Call before importing the code under test. */
export async function installChatBranchDb(): Promise<ChatBranchTestDb> {
  const { SqliteAdapter, sqliteDialect } = await import('../db/adapters/sqlite');
  const db = new SqliteAdapter(':memory:');
  const real = await import('../db/connection');
  mock.module('../db/connection', () => ({
    ...real,
    pool: db,
    getDatabase: () => db,
    getDialect: () => sqliteDialect,
    getDatabaseType: () => 'sqlite' as const,
  }));
  return db;
}

export async function emptyDatabase(db: ChatBranchTestDb): Promise<void> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  );
  await db.query('PRAGMA foreign_keys = OFF');
  for (const { name } of rows) await db.query(`DELETE FROM ${name}`);
  await db.query('PRAGMA foreign_keys = ON');
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  // The env is passed explicitly: Bun.spawn does not see a GIT_CONFIG_GLOBAL set after start.
  const proc = Bun.spawn(['git', '-C', cwd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed: ${err}`);
  return out.trim();
}

/** The project's copied secret and its configuration, as ChessWin's `.archon/config.yaml` has them. */
export const PROJECT_CONFIG = `worktree:
  path: .worktrees
  copyFiles:
    - .env
    - conf/local.json
  linkFiles:
    - shared
`;

// The copied and secret files are deliberately not ignored here: the chat worktree's own
// exclusions keep them out, which is what these tests prove. A linked path must be ignored
// for `linkFiles` to link it at all.
export const PROJECT_GITIGNORE = '.worktrees/\nshared\n*.log\n';

export interface ProjectPaths {
  /** Everything the test owns; removed after it. */
  root: string;
  /** The project's base tree: `codebase.default_cwd`. */
  repo: string;
  /** The bare `origin`. */
  remote: string;
}

function pathsUnder(root: string): ProjectPaths {
  return { root, repo: join(root, 'repo'), remote: join(root, 'remote.git') };
}

/** Build the project once: base tree on `main`, pushed to a bare origin, with copied and linked files. */
export async function setUpProjectTemplate(): Promise<{ base: string; template: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'archon-chat-branch-')));
  const template = join(base, 'template');
  const { root, repo, remote } = pathsUnder(join(base, 'work'));
  await mkdir(repo, { recursive: true });
  process.env.GIT_CONFIG_GLOBAL = join(root, '.gitconfig');
  await writeFile(
    join(root, '.gitconfig'),
    '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n'
  );
  await git(repo, 'init', '-q', '-b', 'main');
  await mkdir(join(repo, '.archon'));
  await writeFile(join(repo, '.archon', 'config.yaml'), PROJECT_CONFIG);
  await writeFile(join(repo, '.gitignore'), PROJECT_GITIGNORE);
  await writeFile(join(repo, 'README.md'), 'project\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'initial');
  await mkdir(remote);
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  await git(repo, 'remote', 'add', 'origin', remote);
  await git(repo, 'push', '-q', '-u', 'origin', 'main');
  await git(repo, 'remote', 'set-head', 'origin', 'main');
  await writeFile(join(repo, '.env'), 'VAULT_TOKEN=s.secret-token\n');
  await mkdir(join(repo, 'conf'));
  await writeFile(join(repo, 'conf', 'local.json'), '{"key":"local"}\n');
  await mkdir(join(repo, 'shared'));
  await writeFile(join(repo, 'shared', 'cache.txt'), 'shared\n');
  await cp(root, template, { recursive: true, verbatimSymlinks: true });
  await removeTempTree(root);
  return { base, template };
}

/** Copy the template back to its original path, with git's global config pointing into it. */
export async function restoreProject(base: string, template: string): Promise<ProjectPaths> {
  const paths = pathsUnder(join(base, 'work'));
  await cp(template, paths.root, { recursive: true, verbatimSymlinks: true });
  process.env.GIT_CONFIG_GLOBAL = join(paths.root, '.gitconfig');
  return paths;
}

export async function insertCodebase(
  db: ChatBranchTestDb,
  repo: string,
  kind: 'repo' | 'folder' = 'repo'
): Promise<Codebase> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES ($1, 'test/project', $2, $3)`,
    [id, repo, kind]
  );
  const { rows } = await db.query<Codebase>('SELECT * FROM remote_agent_codebases WHERE id = $1', [
    id,
  ]);
  const row = rows[0];
  if (row === undefined) throw new Error('codebase row missing');
  return { ...row, commands: {} };
}

export async function insertConversation(
  db: ChatBranchTestDb,
  codebaseId: string | null,
  title: string | null = null
): Promise<Conversation> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id, title)
     VALUES ($1, 'web', $2, $3, $4)`,
    [id, `web-${id}`, codebaseId, title]
  );
  return readConversation(db, id);
}

export async function readConversation(db: ChatBranchTestDb, id: string): Promise<Conversation> {
  const { rows } = await db.query<Conversation>(
    'SELECT * FROM remote_agent_conversations WHERE id = $1',
    [id]
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`conversation ${id} missing`);
  return row;
}

/** The sha `refs/heads/<branch>` has in the bare origin, or '' when it has none. */
export async function originHead(remote: string, branch: string): Promise<string> {
  return git(remote, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);
}

/** Commit a file in `cwd` and return the new HEAD. */
export async function commitFile(cwd: string, file: string, content: string): Promise<string> {
  await writeFile(join(cwd, file), content);
  await git(cwd, 'add', file);
  await git(cwd, 'commit', '-qm', `add ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}
