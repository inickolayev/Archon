// @archon-test-isolated
/**
 * After every turn of a chat with a working branch, everything the turn did is in origin:
 * the agent's commits and a WIP commit of what it left uncommitted, never a secret
 * (chesswin-factory#45). Real git with a bare origin; isolated because it mocks the DB
 * connection.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFile, chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { setLogLevel } from '@archon/paths';
import {
  commitFile,
  emptyDatabase,
  git,
  insertCodebase,
  insertConversation,
  installChatBranchDb,
  originHead,
  restoreProject,
  setUpProjectTemplate,
  type ProjectPaths,
} from '../test/chat-branch-fixture';
import type { Codebase, Conversation } from '../types';

setLogLevel('silent');
const db = await installChatBranchDb();
const { autoChatBranchName, ensureChatBranch } = await import('./chat-branch');
const { pushChatBranch, finishChatBranchTurn, readChatBranchHead } = await import(
  './chat-branch-push'
);
const { chatBranchPromptSection } = await import('./chat-branch-prompt');
const { SECRET_PATTERNS, wipExcludedPaths, wipExcludedPatterns } = await import(
  './chat-branch-secrets'
);
const { buildOrchestratorSystemAppend } = await import('../orchestrator/prompt-builder');

const track = trackTempRoots();
let base: string;
let template: string;
let project: ProjectPaths;
let codebase: Codebase;
let chat: Conversation;
let worktree: string;
let branch: string;
const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;

beforeAll(async () => {
  ({ base, template } = await setUpProjectTemplate());
});

afterAll(async () => {
  if (originalGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
  await removeTempTree(base);
});

beforeEach(async () => {
  await emptyDatabase(db);
  project = await restoreProject(base, template);
  track(project.root);
  codebase = await insertCodebase(db, project.repo);
  chat = await ensureChatBranch(await insertConversation(db, codebase.id, 'probe'), [codebase]);
  worktree = chat.cwd as string;
  branch = autoChatBranchName(chat.id);
});

function afterTurn(turnId = 't1') {
  return pushChatBranch({ worktree, branch, repo: project.repo, turnId });
}

async function lsRemote(): Promise<string> {
  return (await git(worktree, 'ls-remote', 'origin', `refs/heads/${branch}`)).split(/\s+/)[0] ?? '';
}

async function headSubject(): Promise<string> {
  return git(worktree, 'log', '-1', '--format=%s');
}

async function filesInHead(): Promise<string[]> {
  return (await git(worktree, 'show', '--name-only', '--format=', 'HEAD')).split('\n');
}

describe('everything a turn did is in origin by its end', () => {
  test('a commit the agent made and did not push', async () => {
    const head = await commitFile(worktree, 'feature.txt', 'feature\n');

    const pushed = await afterTurn();

    expect(await originHead(project.remote, branch)).toBe(head);
    expect(await lsRemote()).toBe(head);
    expect(pushed.wipCommit).toBeUndefined();
    expect(pushed.line).toContain(branch);
    expect(pushed.line).toContain(head);
  });

  test('uncommitted edits become a WIP commit, pushed', async () => {
    await writeFile(join(worktree, 'README.md'), 'edited\n');
    await writeFile(join(worktree, 'draft.txt'), 'draft\n');

    const pushed = await afterTurn('turn-42');

    expect(await headSubject()).toBe('wip(chat): незакоммиченное после хода turn-42');
    const head = await git(worktree, 'rev-parse', 'HEAD');
    expect(pushed.wipCommit).toBe(head);
    expect(await lsRemote()).toBe(head);
    expect(pushed.line).toContain(head);
    expect(pushed.line).toContain('WIP');
    expect(await git(worktree, 'status', '--porcelain')).toBe('');
  });

  test('nothing to push: no commit, no push, and the line names origin', async () => {
    const before = await git(worktree, 'rev-parse', 'HEAD');

    const untouched = await afterTurn();

    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(before);
    // A chat that never committed does not litter origin with an empty branch.
    expect(await originHead(project.remote, branch)).toBe('');
    expect(untouched.line).toContain(branch);

    const head = await commitFile(worktree, 'one.txt', '1\n');
    await afterTurn('t2');
    const again = await afterTurn('t3');

    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(again.wipCommit).toBeUndefined();
    expect(again.line).toContain(head);
  });

  test('a refused push is said, keeps every commit, and the next turn pushes them', async () => {
    const hook = join(project.remote, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\necho "branch frozen for review" >&2\nexit 1\n');
    await chmod(hook, 0o755);
    await commitFile(worktree, 'mine.txt', 'mine\n');
    await writeFile(join(worktree, 'loose.txt'), 'loose\n');

    const refused = await afterTurn();

    expect(refused.pushed).toBe(false);
    expect(refused.line).toContain('branch frozen for review');
    // The agent's commit and the WIP one.
    expect(refused.line).toContain('2');
    expect(refused.wipCommit).toBe(await git(worktree, 'rev-parse', 'HEAD'));
    expect(await originHead(project.remote, branch)).toBe('');

    await rm(hook);
    const retried = await afterTurn('t2');

    expect(retried.pushed).toBe(true);
    expect(await originHead(project.remote, branch)).toBe(refused.wipCommit as string);
  });

  test('an agent off its branch: a warning, no WIP commit, no push', async () => {
    await commitFile(worktree, 'on-branch.txt', 'x\n');
    await git(worktree, 'checkout', '-q', '--detach');
    await commitFile(worktree, 'detached.txt', 'y\n');
    await writeFile(join(worktree, 'loose.txt'), 'loose\n');
    const head = await git(worktree, 'rev-parse', 'HEAD');

    const warned = await afterTurn();

    expect(warned.pushed).toBe(false);
    expect(warned.wipCommit).toBeUndefined();
    expect(warned.line).toContain('HEAD');
    expect(warned.line).toContain('1');
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(worktree, 'status', '--porcelain')).toContain('loose.txt');
    expect(await originHead(project.remote, branch)).toBe('');
  });
});

describe('a WIP commit that cannot be made', () => {
  test('a project config that cannot be read stages nothing, and the earlier commits still go', async () => {
    const head = await commitFile(worktree, 'mine.txt', 'mine\n');
    await writeFile(join(worktree, '.env'), 'VAULT_TOKEN=s.changed\n');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');
    await writeFile(join(project.repo, '.archon', 'config.yaml'), 'worktree: [unclosed\n');

    const pushed = await afterTurn();

    expect(await git(worktree, 'diff', '--cached', '--name-only')).toBe('');
    expect(pushed.wipCommit).toBeUndefined();
    expect(pushed.line).toContain('WIP-коммит не сделан');
    expect(await originHead(project.remote, branch)).toBe(head);
  });

  test('a locked index: the WIP commit is skipped and said, the earlier commits still go', async () => {
    const head = await commitFile(worktree, 'mine.txt', 'mine\n');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');
    const lock = await git(
      worktree,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'index.lock'
    );
    await writeFile(lock, '');

    const pushed = await afterTurn();

    expect(pushed.line).toContain('WIP-коммит не сделан');
    expect(await originHead(project.remote, branch)).toBe(head);
    await rm(lock);
  });

  test('a path with glob characters is taken out of the index literally', async () => {
    await writeFile(join(worktree, '*.pem'), 'key\n');
    await writeFile(join(worktree, 'a.pem'), 'key\n');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');
    await git(worktree, 'add', '-f', '--', ':(literal)*.pem', 'a.pem');

    const pushed = await afterTurn();

    expect(await filesInHead()).toEqual(['kept.txt']);
    expect(pushed.skipped.sort()).toEqual(['*.pem', 'a.pem']);
  });
});

async function setProjectWorktreeConfig(copyFiles: string[]): Promise<void> {
  const list = copyFiles.map(entry => `    - ${entry}`).join('\n');
  await writeFile(
    join(project.repo, '.archon', 'config.yaml'),
    `worktree:\n  path: .worktrees\n  copyFiles:\n${list}\n  linkFiles:\n    - shared\n`
  );
}

describe('which paths count as secrets', () => {
  test('a copied path written as ./path is still the copied path', async () => {
    await setProjectWorktreeConfig(['./conf/local.json', './.env']);

    const patterns = await wipExcludedPatterns(project.repo);

    expect(wipExcludedPaths(['conf/local.json', 'conf/other.json'], patterns)).toEqual([
      'conf/local.json',
    ]);
  });

  test('keys, credentials and env files by their usual names, in any case', () => {
    const secrets = [
      '.env',
      '.ENV',
      'prod.env',
      'deploy/Prod.ENV',
      'id_rsa',
      'ID_RSA.pub',
      'home/id_ed25519',
      'id_ecdsa.pub',
      'KEY.PEM',
      'cert.pfx',
      'android/release.keystore',
      '.netrc',
      '.pypirc',
      '.npmrc',
      'my-credentials.json',
      'secrets/token.txt',
    ];

    expect(
      wipExcludedPaths([...secrets, 'README.md', 'src/environment.ts'], SECRET_PATTERNS)
    ).toEqual(secrets);
  });
});

describe('secrets stay out of the WIP commit', () => {
  test('the copied .env, copyFiles and linkFiles paths and ignored files are not committed', async () => {
    expect(await readFile(join(worktree, '.env'), 'utf8')).toContain('VAULT_TOKEN');
    await writeFile(join(worktree, '.env'), 'VAULT_TOKEN=s.changed-by-agent\n');
    await writeFile(join(worktree, 'conf', 'local.json'), '{"key":"changed"}\n');
    await writeFile(join(worktree, 'shared', 'cache.txt'), 'changed\n');
    await writeFile(join(worktree, 'debug.log'), 'ignored\n');
    await writeFile(join(worktree, '.env.production'), 'TOKEN=prod\n');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');

    const pushed = await afterTurn();

    expect(pushed.wipCommit).toBeDefined();
    expect(await filesInHead()).toEqual(['kept.txt']);
  });

  test('a key forced into the index is taken out and named', async () => {
    await writeFile(join(worktree, 'secrets.pem'), '-----BEGIN PRIVATE KEY-----\n');
    await git(worktree, 'add', '-f', 'secrets.pem');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');

    const pushed = await afterTurn();

    expect(await filesInHead()).toEqual(['kept.txt']);
    expect(pushed.skipped).toEqual(['secrets.pem']);
    expect(pushed.line).toContain('secrets.pem');
    expect(await git(worktree, 'status', '--porcelain', '--ignored')).toContain('secrets.pem');
  });

  test('only secrets uncommitted: no WIP commit at all', async () => {
    await writeFile(join(worktree, 'id_rsa'), 'key\n');
    await git(worktree, 'add', '-f', 'id_rsa');

    const pushed = await afterTurn();

    expect(pushed.wipCommit).toBeUndefined();
    expect(pushed.skipped).toEqual(['id_rsa']);
  });

  test('the chat worktree hides them from git, the base tree and other worktrees do not', async () => {
    // The linked path is a symlink git would otherwise add as a file.
    await rm(join(worktree, 'shared'), { recursive: true, force: true });
    await symlink(join(project.repo, 'shared'), join(worktree, 'shared'));
    await writeFile(join(worktree, '.npmrc'), '//registry/:_authToken=x\n');

    expect(await git(worktree, 'status', '--porcelain')).toBe('');

    // The repository's shared info/exclude is untouched: a run's worktree and the base
    // tree see these files, and their own commits decide about them.
    const shared = await git(worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const infoExclude = await readFile(join(shared, 'info', 'exclude'), 'utf8').catch(() => '');
    expect(infoExclude).not.toContain('chesswin-factory#45');
    expect(await git(project.repo, 'status', '--porcelain')).toContain('.env');
    const run = join(project.root, 'run-worktree');
    await git(project.repo, 'worktree', 'add', '-q', '-b', 'run/1', run);
    await writeFile(join(run, '.npmrc'), 'registry=x\n');
    expect(await git(run, 'status', '--porcelain')).toContain('.npmrc');
  });
});

describe('a copied directory', () => {
  test('one the project ignores (node_modules) stays one pattern, however many files it holds', async () => {
    // ChessWin copies node_modules: listing its files outgrew git's 1 MB output buffer and
    // failed every chat's first turn. Over 1 MB of names here.
    await appendFile(join(project.repo, '.gitignore'), 'node_modules/\n');
    const long = 'p'.repeat(180);
    for (let d = 0; d < 30; d++) {
      const dir = join(project.repo, 'node_modules', `${long}-${String(d)}`);
      await mkdir(dir, { recursive: true });
      await Promise.all(
        Array.from({ length: 200 }, (_, f) =>
          writeFile(join(dir, `module-file-${String(f)}.js`), '')
        )
      );
    }
    await setProjectWorktreeConfig(['node_modules', '.env']);

    const patterns = await wipExcludedPatterns(project.repo);
    const chat = await ensureChatBranch(await insertConversation(db, codebase.id, 'nm'), [
      codebase,
    ]);

    expect(patterns).toContain('/node_modules');
    expect(patterns.filter(p => p.startsWith('/node_modules/'))).toEqual([]);
    expect(chat.cwd).not.toBeNull();
    expect(await git(chat.cwd as string, 'status', '--porcelain')).toBe('');
  });

  test('one the project does not ignore is listed by the files it copies', async () => {
    await setProjectWorktreeConfig(['conf', '.env']);

    const patterns = await wipExcludedPatterns(project.repo);

    expect(patterns).toContain('/conf/local.json');
    expect(patterns).not.toContain('/conf');
  });

  test('only the files copied into it are kept out; new files there are work', async () => {
    await setProjectWorktreeConfig(['conf', '.env']);
    const other = await ensureChatBranch(await insertConversation(db, codebase.id, 'dir'), [
      codebase,
    ]);
    const otherTree = other.cwd as string;
    const otherBranch = autoChatBranchName(other.id);
    expect(await readFile(join(otherTree, 'conf', 'local.json'), 'utf8')).toContain('local');
    await writeFile(join(otherTree, 'conf', 'local.json'), '{"key":"changed"}\n');
    await writeFile(join(otherTree, 'conf', 'new.json'), '{"setting":1}\n');

    expect(await git(otherTree, 'status', '--porcelain', '--untracked-files=all')).toBe(
      '?? conf/new.json'
    );
    const pushed = await pushChatBranch({
      worktree: otherTree,
      branch: otherBranch,
      repo: project.repo,
      turnId: 't1',
    });

    expect(pushed.wipCommit).toBeDefined();
    expect(await git(otherTree, 'show', '--name-only', '--format=', 'HEAD')).toBe('conf/new.json');
  });
});

describe('a chat never pushes to a protected branch', () => {
  test("origin's default branch, read live: the push is refused and said", async () => {
    await commitFile(worktree, 'one.txt', '1\n');
    await afterTurn();
    // origin now calls the chat's branch its default; the local origin/HEAD still says main.
    await git(project.remote, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
    const before = await originHead(project.remote, branch);
    await commitFile(worktree, 'two.txt', '2\n');

    const refused = await afterTurn('t2');

    expect(refused.pushed).toBe(false);
    expect(refused.line).toContain('ветку по умолчанию');
    expect(await originHead(project.remote, branch)).toBe(before);
  });

  test("the project's worktree.baseBranch: the push is refused and said", async () => {
    await writeFile(
      join(project.repo, '.archon', 'config.yaml'),
      `worktree:\n  path: .worktrees\n  baseBranch: ${branch}\n`
    );
    await commitFile(worktree, 'one.txt', '1\n');

    const refused = await afterTurn();

    expect(refused.pushed).toBe(false);
    expect(refused.line).toContain('ветку по умолчанию');
    expect(await originHead(project.remote, branch)).toBe('');
  });
});

describe('a secret in a commit never reaches origin', () => {
  test.each([
    ['a key the agent forced in', 'deploy.pem'],
    ['the copied .env', '.env'],
  ])(
    '%s: the push is refused, naming the path and the commit; history is left alone',
    async (_what, path) => {
      await commitFile(worktree, 'ok.txt', 'ok\n');
      await afterTurn();
      const before = await originHead(project.remote, branch);
      await writeFile(join(worktree, path), 'SECRET=1\n');
      await git(worktree, 'add', '-f', path);
      await git(worktree, 'commit', '-qm', 'oops');
      const leaking = await git(worktree, 'rev-parse', 'HEAD');
      await commitFile(worktree, 'later.txt', 'later\n');
      const head = await git(worktree, 'rev-parse', 'HEAD');

      const refused = await afterTurn('t2');

      expect(refused.pushed).toBe(false);
      expect(refused.line).toContain(path);
      expect(refused.line).toContain(leaking);
      expect(await originHead(project.remote, branch)).toBe(before);
      expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    }
  );
});

describe('the turn hook', () => {
  test('sends the branch line once, for a chat with a working branch', async () => {
    await writeFile(join(worktree, 'draft.txt'), 'draft\n');
    const sent: string[] = [];
    const platform = {
      sendMessage: async (_id: string, text: string): Promise<void> => {
        sent.push(text);
      },
    };

    await finishChatBranchTurn(platform, 'web-probe', chat);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(await lsRemote());
  });

  test('does nothing for a chat without a working branch', async () => {
    const sent: string[] = [];
    const platform = {
      sendMessage: async (_id: string, text: string): Promise<void> => {
        sent.push(text);
      },
    };

    await finishChatBranchTurn(platform, 'web-none', await insertConversation(db, null));

    expect(sent).toEqual([]);
  });
});

// ChessWin (chesswin-factory#47): the parent's notice states the head from the engine's record.
describe('where a chat’s branch stands, read by the engine', () => {
  test('the head in origin after a push, and none before', async () => {
    expect(await readChatBranchHead(chat)).toEqual({ branch, state: 'absent' });
    await commitFile(worktree, 'work.txt', 'work\n');
    await afterTurn();
    expect(await readChatBranchHead(chat)).toEqual({
      branch,
      state: 'pushed',
      sha: await lsRemote(),
    });
  });

  test('a chat without a working branch has none', async () => {
    expect(await readChatBranchHead(await insertConversation(db, null))).toBeNull();
  });
});

describe('the agent holds to its branch', () => {
  test("the chat's system prompt carries the branch rules", async () => {
    const rules = await chatBranchPromptSection(chat, codebase);

    expect(rules).toContain(`\`${branch}\``);
    expect(rules).toContain(worktree);
    expect(rules).toContain(`git push origin ${branch}`);
    expect(rules).toContain(`git ls-remote origin ${branch}`);
    expect(rules).toContain('detached HEAD');
    expect(rules).toContain('--force');
    expect(rules).toContain('amend');
    expect(await buildOrchestratorSystemAppend(chat, [codebase], [], 'tools')).toContain(rules);
  });

  test('a chat without a working branch gets no rules', async () => {
    const plain = await insertConversation(db, codebase.id);

    expect(await chatBranchPromptSection(plain, codebase)).toBe('');
    expect(await buildOrchestratorSystemAppend(plain, [codebase], [], 'tools')).not.toContain(
      'Your working branch'
    );
  });
});
