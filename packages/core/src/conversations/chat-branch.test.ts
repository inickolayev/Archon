// @archon-test-isolated
/**
 * A chat of a git project works in its own worktree on its own branch: the automatic
 * `chat/<id>` one, or one it is bound to by name (chesswin-factory#45). Real git with a bare
 * origin and an in-memory SQLite database; isolated because it mocks the DB connection.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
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
  readConversation,
  restoreProject,
  setUpProjectTemplate,
  type ProjectPaths,
} from '../test/chat-branch-fixture';
import type { Codebase, Conversation } from '../types';

setLogLevel('silent');
const db = await installChatBranchDb();
const { autoChatBranchName, bindChatBranch, ensureChatBranch } = await import('./chat-branch');
const isolationDb = await import('../db/isolation-environments');

const track = trackTempRoots();
let base: string;
let template: string;
let project: ProjectPaths;
let codebase: Codebase;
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
});

async function branchOf(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
}

/** A chat already working on its automatic branch. */
async function chatOnAutoBranch(): Promise<Conversation> {
  const conversation = await insertConversation(db, codebase.id, 'probe');
  return ensureChatBranch(conversation, [codebase]);
}

async function bound(conversation: Conversation, branch: string, fromBranch?: string) {
  const result = await bindChatBranch(conversation, { branch, fromBranch });
  const after = await readConversation(db, conversation.id);
  return { result, after };
}

describe('the automatic branch', () => {
  test('first turn without a branch: own worktree on chat/<id> from the project base', async () => {
    const conversation = await insertConversation(db, codebase.id);

    const ensured = await ensureChatBranch(conversation, [codebase]);

    expect(ensured.cwd).not.toBeNull();
    expect(ensured.isolation_env_id).not.toBeNull();
    const cwd = ensured.cwd as string;
    expect(cwd).not.toBe(project.repo);
    expect(await branchOf(cwd)).toBe(`chat/${conversation.id.slice(0, 8)}`);
    expect(autoChatBranchName(conversation.id)).toBe(`chat/${conversation.id.slice(0, 8)}`);
    expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(await originHead(project.remote, 'main'));
    // Stored, so the binding survives a restart.
    expect(await readConversation(db, conversation.id)).toMatchObject({
      cwd,
      isolation_env_id: ensured.isolation_env_id,
    });
    const env = await isolationDb.getById(ensured.isolation_env_id as string);
    expect(env?.metadata.chatBranch).toBe(true);
    expect(env?.branch_name).toBe(`chat/${conversation.id.slice(0, 8)}`);
    // The agent's plain `git push` goes to the chat's branch.
    expect(await git(cwd, 'config', `branch.chat/${conversation.id.slice(0, 8)}.remote`)).toBe(
      'origin'
    );

    // A later turn keeps the same worktree.
    expect(await ensureChatBranch(ensured, [codebase])).toEqual(ensured);
  });

  test('the base tree is not edited', async () => {
    // The base tree's own untracked files (the project's .env) are its business.
    const before = await git(project.repo, 'status', '--porcelain');
    const ensured = await chatOnAutoBranch();
    await writeFile(join(ensured.cwd as string, 'new-file.txt'), 'chat work\n');

    expect(await git(project.repo, 'status', '--porcelain')).toBe(before);
    expect(before).not.toContain('new-file.txt');
  });

  test('a chat bound to the base tree by /worktree remove gets its branch too', async () => {
    const conversation = await insertConversation(db, codebase.id);
    await db.query('UPDATE remote_agent_conversations SET cwd = $1 WHERE id = $2', [
      project.repo,
      conversation.id,
    ]);

    const ensured = await ensureChatBranch(await readConversation(db, conversation.id), [codebase]);

    expect(ensured.cwd).not.toBe(project.repo);
    expect(await branchOf(ensured.cwd as string)).toBe(autoChatBranchName(conversation.id));
  });

  test('a chat without a project works as before: no branch, no worktree', async () => {
    const conversation = await insertConversation(db, null);

    expect(await ensureChatBranch(conversation, [codebase])).toEqual(conversation);
    expect(await isolationDb.listActive()).toEqual([]);
  });

  test('a folder project works in its folder as before', async () => {
    const folder = await insertCodebase(db, project.repo, 'folder');
    const conversation = await insertConversation(db, folder.id);

    expect(await ensureChatBranch(conversation, [folder])).toEqual(conversation);
    expect(await isolationDb.listActive()).toEqual([]);
  });
});

describe('a named branch', () => {
  test('a new branch is cut from origin, not from a stale local base', async () => {
    // origin's main moves on; the base tree's local main stays behind.
    await commitFile(project.repo, 'upstream.txt', 'newer\n');
    await git(project.repo, 'push', '-q', 'origin', 'main');
    const newest = await originHead(project.remote, 'main');
    await git(project.repo, 'reset', '-q', '--hard', 'HEAD~1');
    const conversation = await insertConversation(db, codebase.id);

    const { result, after } = await bound(conversation, 'feat/45-probe', 'main');

    expect(result.ok).toBe(true);
    expect(after.cwd).not.toBeNull();
    expect(await branchOf(after.cwd as string)).toBe('feat/45-probe');
    expect(await git(after.cwd as string, 'rev-parse', 'HEAD')).toBe(newest);
    const env = await isolationDb.getById(after.isolation_env_id as string);
    expect(env?.metadata.chatBranch).toBe(true);
  });

  test('an existing branch by command: a chat with no commits moves onto it', async () => {
    await git(project.repo, 'checkout', '-q', '-b', 'fix/12-thing');
    const fixHead = await commitFile(project.repo, 'fix.txt', 'fix\n');
    await git(project.repo, 'push', '-q', 'origin', 'fix/12-thing');
    await git(project.repo, 'checkout', '-q', 'main');
    await git(project.repo, 'branch', '-q', '-D', 'fix/12-thing');
    const onAuto = await chatOnAutoBranch();
    const autoPath = onAuto.cwd as string;

    const { result, after } = await bound(onAuto, 'fix/12-thing');

    expect(result.ok).toBe(true);
    expect(await branchOf(after.cwd as string)).toBe('fix/12-thing');
    expect(await git(after.cwd as string, 'rev-parse', 'HEAD')).toBe(fixHead);
    expect(result.ok && result.message).toContain('fix/12-thing');
    expect(result.ok && result.message).toContain(after.cwd as string);
    expect(result.ok && result.message).toContain(fixHead);
    // Nothing was on the automatic branch, so it is gone with its worktree.
    expect(existsSync(autoPath)).toBe(false);
    expect(await git(project.repo, 'branch', '--list', autoChatBranchName(onAuto.id))).toBe('');
  });

  test('leaving an automatic branch never deletes it in origin, even with commits there only', async () => {
    const onAuto = await chatOnAutoBranch();
    const autoPath = onAuto.cwd as string;
    const autoBranch = autoChatBranchName(onAuto.id);
    const pushedElsewhere = await commitFile(autoPath, 'elsewhere.txt', 'x\n');
    await git(autoPath, 'push', '-q', 'origin', `HEAD:refs/heads/${autoBranch}`);
    await git(autoPath, 'reset', '-q', '--hard', 'HEAD~1');

    const { result } = await bound(onAuto, 'feat/moved');

    expect(result.ok).toBe(true);
    expect(await originHead(project.remote, autoBranch)).toBe(pushedElsewhere);
  });

  test('ignored files that are not secrets are work: the worktree is kept and renamed', async () => {
    const onAuto = await chatOnAutoBranch();
    const autoPath = onAuto.cwd as string;
    await writeFile(join(autoPath, 'notes.log'), 'my findings\n');

    const { result, after } = await bound(onAuto, 'feat/with-notes');

    expect(result.ok).toBe(true);
    expect(after.cwd).toBe(autoPath);
    expect(existsSync(join(autoPath, 'notes.log'))).toBe(true);
    expect(await branchOf(autoPath)).toBe('feat/with-notes');
  });

  test('an automatic branch with commits is renamed and pushed; the old name stays in origin', async () => {
    const onAuto = await chatOnAutoBranch();
    const auto = autoChatBranchName(onAuto.id);
    const head = await commitFile(onAuto.cwd as string, 'work.txt', 'work\n');
    await git(onAuto.cwd as string, 'push', '-q', 'origin', auto);

    const { result, after } = await bound(onAuto, 'feat/9-x');

    expect(result.ok).toBe(true);
    expect(after.cwd).toBe(onAuto.cwd);
    expect(after.isolation_env_id).toBe(onAuto.isolation_env_id);
    expect(await branchOf(after.cwd as string)).toBe('feat/9-x');
    expect(await originHead(project.remote, 'feat/9-x')).toBe(head);
    expect(await originHead(project.remote, auto)).toBe(head);
    expect(result.ok && result.message).toContain(auto);
    expect(result.ok && result.message).toContain('feat/9-x');
    expect((await isolationDb.getById(after.isolation_env_id as string))?.branch_name).toBe(
      'feat/9-x'
    );
  });

  test('a rename the database refuses is undone in git, so the chat keeps pushing', async () => {
    const onAuto = await chatOnAutoBranch();
    const autoPath = onAuto.cwd as string;
    const autoBranch = autoChatBranchName(onAuto.id);
    await commitFile(autoPath, 'work.txt', 'work\n');
    // Another active environment already holds the workflow id the renamed one needs.
    await db.query(
      `INSERT INTO remote_agent_isolation_environments
         (id, codebase_id, workflow_type, workflow_id, working_path, branch_name)
       VALUES ('blocker', $1, 'task', 'chat:feat/blocked', '/nowhere', 'unrelated')`,
      [codebase.id]
    );

    const { result, after } = await bound(onAuto, 'feat/blocked');

    expect(result.ok).toBe(false);
    expect(await branchOf(autoPath)).toBe(autoBranch);
    expect(await git(autoPath, 'config', `branch.${autoBranch}.merge`)).toBe(
      `refs/heads/${autoBranch}`
    );
    expect(await git(project.repo, 'branch', '--list', 'feat/blocked')).toBe('');
    expect(after).toMatchObject({ cwd: autoPath, isolation_env_id: onAuto.isolation_env_id });
  });

  test('an automatic branch with commits is not merged into a branch that already exists', async () => {
    await git(project.repo, 'push', '-q', 'origin', 'main:refs/heads/feat/9-x');
    const onAuto = await chatOnAutoBranch();
    await commitFile(onAuto.cwd as string, 'work.txt', 'work\n');

    const { result, after } = await bound(onAuto, 'feat/9-x');

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain('истории не сливаются молча');
    expect(after).toMatchObject({ cwd: onAuto.cwd, isolation_env_id: onAuto.isolation_env_id });
    expect(await branchOf(onAuto.cwd as string)).toBe(autoChatBranchName(onAuto.id));
  });

  test.each(['две слова', 'a..b'])(
    'an invalid name (%s) is refused and binds nothing',
    async name => {
      const conversation = await insertConversation(db, codebase.id);

      const { result, after } = await bound(conversation, name);

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('недопустимое имя ветки');
      expect(after).toMatchObject({ cwd: null, isolation_env_id: null });
    }
  );

  test.each(['--detach', '-f', 'ma*', 'ma?n', 'ma[i]n', 'a..b', '@{-1}', ''])(
    'an invalid base (%s) is refused before git sees it, and binds nothing',
    async from => {
      const conversation = await insertConversation(db, codebase.id);
      const branches = await git(project.repo, 'branch', '--list');

      const { result, after } = await bound(conversation, 'feat/from-check', from);

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('недопустимое имя базы');
      expect(after).toMatchObject({ cwd: null, isolation_env_id: null });
      expect(await git(project.repo, 'branch', '--list')).toBe(branches);
    }
  );

  test.each(['ma*', 'ma?n', '-x'])('an invalid branch name (%s) is refused', async name => {
    const conversation = await insertConversation(db, codebase.id);

    const { result } = await bound(conversation, name);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain('недопустимое имя ветки');
  });

  test('a chat already on a named branch is not moved', async () => {
    const conversation = await insertConversation(db, codebase.id);
    const { after: onNamed } = await bound(conversation, 'feat/a');

    const { result, after } = await bound(onNamed, 'other');

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain('feat/a');
    expect(after).toMatchObject({ cwd: onNamed.cwd, isolation_env_id: onNamed.isolation_env_id });
  });

  test('the default branch is not given to a chat', async () => {
    const conversation = await insertConversation(db, codebase.id);

    const { result, after } = await bound(conversation, 'main');

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain('ветку по умолчанию чату не дают');
    expect(after).toMatchObject({ cwd: null, isolation_env_id: null });
  });
});
