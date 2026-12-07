// @archon-test-isolated
/**
 * Cleanup and a chat's working branch (chesswin-factory#45): a chat worktree holding work
 * that is not in origin stays, and the sweep names it among the skipped; one whose work is
 * all in origin goes like any other, and the chat gets a worktree again on its next turn.
 * Real git with a bare origin, an in-memory SQLite database.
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
  readConversation,
  restoreProject,
  setUpProjectTemplate,
  type ProjectPaths,
} from '../../test/chat-branch-fixture';
import { setPlatformPolicies } from '../../platforms/registry';
import type { Codebase, Conversation } from '../../types';

setLogLevel('silent');
const db = await installChatBranchDb();
const { autoChatBranchName, ensureChatBranch } = await import('../../conversations/chat-branch');
const { pushChatBranch } = await import('../../conversations/chat-branch-push');
const { cleanupStaleWorktrees } = await import('../cleanup-service');
const { cleanupMergedWorktrees } = await import('./merged-sweep');

setPlatformPolicies([{ id: 'web', workspaceRetention: 'age-based' }]);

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

/** The chat last spoke `days` ago, and its worktree was made then. */
async function idleFor(days: number): Promise<void> {
  const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  await db.query('UPDATE remote_agent_conversations SET last_activity_at = $1 WHERE id = $2', [
    then,
    chat.id,
  ]);
  await db.query('UPDATE remote_agent_isolation_environments SET created_at = $1 WHERE id = $2', [
    then,
    chat.isolation_env_id,
  ]);
}

function pushNow(): ReturnType<typeof pushChatBranch> {
  return pushChatBranch({ worktree, branch, repo: project.repo, turnId: 't1' });
}

describe('the stale sweep', () => {
  test('keeps a chat worktree with commits not in origin, and names it', async () => {
    await commitFile(worktree, 'mine.txt', 'mine\n');
    await idleFor(60);

    const result = await cleanupStaleWorktrees(codebase.id, project.repo);

    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([
      { branchName: branch, reason: expect.stringContaining('unpushed') },
    ]);
    expect(existsSync(worktree)).toBe(true);
  });

  test('keeps a chat worktree with uncommitted edits, and names it', async () => {
    await writeFile(join(worktree, 'draft.txt'), 'draft\n');
    await idleFor(60);

    const result = await cleanupStaleWorktrees(codebase.id, project.repo);

    expect(result.skipped).toEqual([
      { branchName: branch, reason: expect.stringContaining('uncommitted') },
    ]);
    expect(existsSync(worktree)).toBe(true);
  });

  test('removes a finished chat worktree whose work is in origin; the chat gets one back', async () => {
    await commitFile(worktree, 'mine.txt', 'mine\n');
    expect((await pushNow()).pushed).toBe(true);
    await idleFor(60);

    const result = await cleanupStaleWorktrees(codebase.id, project.repo);

    expect(result.removed).toEqual([branch]);
    expect(existsSync(worktree)).toBe(false);
    const back = await ensureChatBranch(await readConversation(db, chat.id), [codebase]);
    expect(back.cwd).not.toBeNull();
    expect(existsSync(back.cwd as string)).toBe(true);
    expect(await git(back.cwd as string, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
    expect(await git(back.cwd as string, 'log', '-1', '--format=%s')).toBe('add mine.txt');
  });
});

describe('the merged sweep', () => {
  test('keeps a merged chat branch that has a commit after the merge not in origin', async () => {
    await commitFile(worktree, 'mine.txt', 'mine\n');
    expect((await pushNow()).pushed).toBe(true);
    // The branch is merged into main in origin; then the chat commits again and does not push.
    await git(
      project.repo,
      'push',
      '-q',
      'origin',
      `refs/remotes/origin/${branch}:refs/heads/main`
    );
    await git(worktree, 'fetch', '-q', 'origin');
    await commitFile(worktree, 'after.txt', 'after\n');

    const outcome = await cleanupMergedWorktrees(codebase.id, project.repo);

    expect(outcome.kind).toBe('swept');
    if (outcome.kind !== 'swept') return;
    expect(outcome.result.removed).toEqual([]);
    expect(outcome.result.skipped.map(s => s.branchName)).toEqual([branch]);
    expect(existsSync(worktree)).toBe(true);
  });
});
