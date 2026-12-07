/**
 * Preparing a chat worktree turns on `extensions.worktreeConfig` for the whole repository
 * (chesswin-factory#45). With it on, git reads `core.bare` and `core.worktree` from the
 * common config for every worktree, so a bare repository's `core.bare = true` made every
 * linked worktree fail with "this operation must be run in a work tree". git-config(1):
 * those two must first move to the main worktree's `config.worktree`. Real git throughout.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setLogLevel } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { prepareChatWorktree } from './chat-branch-secrets';

setLogLevel('silent');
const execFileAsync = promisify(execFile);

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: { ...process.env, ...IDENTITY },
  });
  return stdout.trim();
}

/** The value of `key` in one config file, or null when the file does not set it. */
async function configIn(file: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['config', '--file', file, '--get', key]);
    return stdout.trim();
  } catch {
    return null;
  }
}

let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'chat-worktree-config-')));
});

afterAll(async () => {
  await removeTempTree(root);
});

async function seedRepo(path: string): Promise<void> {
  await git(root, 'init', '-q', '-b', 'main', path);
  await writeFile(join(path, 'README.md'), 'hello\n');
  await git(path, 'add', 'README.md');
  await git(path, 'commit', '-q', '-m', 'init');
}

describe('a bare repository with linked worktrees (the factory server)', () => {
  let bare: string;
  let base: string;

  beforeAll(async () => {
    const seed = join(root, 'seed');
    await seedRepo(seed);
    bare = join(root, 'project.git');
    await git(root, 'clone', '-q', '--bare', seed, bare);
    base = join(root, 'base');
    await git(bare, 'worktree', 'add', '-q', base, 'main');
    for (const name of ['chat-a', 'chat-b']) {
      await git(bare, 'worktree', 'add', '-q', '-b', `chat/${name}`, join(root, name), 'main');
      await prepareChatWorktree(join(root, name), `chat/${name}`, base);
    }
  });

  test('every linked worktree still works', async () => {
    for (const worktree of [join(root, 'chat-a'), join(root, 'chat-b'), base]) {
      expect(await git(worktree, 'status', '--porcelain')).toBe('');
      expect(await git(worktree, 'rev-parse', '--is-bare-repository')).toBe('false');
    }
  });

  test('the repository itself stays bare', async () => {
    expect(await git(bare, 'rev-parse', '--is-bare-repository')).toBe('true');
  });

  test('core.bare moved, unchanged, from the common config to the main config.worktree', async () => {
    expect(await configIn(join(bare, 'config'), 'core.bare')).toBeNull();
    expect(await configIn(join(bare, 'config.worktree'), 'core.bare')).toBe('true');
    expect(await configIn(join(bare, 'config'), 'extensions.worktreeConfig')).toBe('true');
  });

  test('each chat worktree has its own excludes file, the base none', async () => {
    const a = await git(join(root, 'chat-a'), 'config', '--worktree', '--get', 'core.excludesFile');
    const b = await git(join(root, 'chat-b'), 'config', '--worktree', '--get', 'core.excludesFile');
    expect(a).not.toBe(b);
    const baseConfig = join(bare, 'worktrees', 'base', 'config.worktree');
    expect(await configIn(baseConfig, 'core.excludesFile')).toBeNull();
  });
});

describe('a repository with a working tree of its own', () => {
  let repo: string;
  let chat: string;

  beforeAll(async () => {
    repo = join(root, 'plain');
    await seedRepo(repo);
    chat = join(root, 'plain-chat');
    await git(repo, 'worktree', 'add', '-q', '-b', 'chat/plain', chat, 'main');
    await prepareChatWorktree(chat, 'chat/plain', repo);
    await prepareChatWorktree(chat, 'chat/plain', repo);
  });

  test('the main and the chat worktree both work and neither is bare', async () => {
    for (const worktree of [repo, chat]) {
      expect(await git(worktree, 'status', '--porcelain')).toBe('');
      expect(await git(worktree, 'rev-parse', '--is-bare-repository')).toBe('false');
    }
  });

  test('core.bare keeps its value, now in the main config.worktree', async () => {
    const gitDir = join(repo, '.git');
    expect(await configIn(join(gitDir, 'config'), 'core.bare')).toBeNull();
    expect(await configIn(join(gitDir, 'config.worktree'), 'core.bare')).toBe('false');
  });
});
