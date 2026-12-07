// @archon-test-isolated
/**
 * One branch, one live worker (chesswin-factory#45): a chat does not get a branch a live chat
 * or an unfinished run holds, and takes over the worktree of a finished one. Real git and an
 * in-memory SQLite database; isolated because it mocks the DB connection.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { toBranchName, toRepoPath } from '@archon/git';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { setLogLevel } from '@archon/paths';
import {
  emptyDatabase,
  git,
  insertCodebase,
  insertConversation,
  installChatBranchDb,
  readConversation,
  restoreProject,
  setUpProjectTemplate,
  type ProjectPaths,
} from '../test/chat-branch-fixture';
import type { Codebase, Conversation } from '../types';

setLogLevel('silent');
const db = await installChatBranchDb();
const { bindChatBranch } = await import('./chat-branch');
const isolationDb = await import('../db/isolation-environments');
const { createRegisteredWorktree } = await import('../workflows/registered-worktree');
const { ensureIsolationConfigured } = await import('../orchestrator/dispatch/isolation-resolver');
const { beginTurn } = await import('../orchestrator/turn-control');
const { takeOverEnv } = await import('./chat-branch-owner');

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

const BRANCH = 'feat/7-shared';

/** A worktree on `branch` made the way a run or `/worktree create` makes one: no chat in it. */
async function worktreeOn(branch: string): Promise<IsolationEnvironmentRow> {
  ensureIsolationConfigured();
  const { envId } = await createRegisteredWorktree(isolationDb, {
    request: {
      codebaseId: codebase.id,
      codebaseName: codebase.name,
      canonicalRepoPath: toRepoPath(project.repo),
      workflowType: 'task',
      identifier: branch,
      taskBranch: { kind: 'new', branch: toBranchName(branch) },
    },
    workflowId: `run-${branch}`,
    createdByPlatform: 'cli',
  });
  const env = await isolationDb.getById(envId);
  if (env === null) throw new Error('env missing');
  return env;
}

/** A run working in `env`, as the run's own checkout path records it. */
async function runIn(env: IsolationEnvironmentRow, status: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'cli', $1)`,
    [id]
  );
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, conversation_id, workflow_name, user_message, status, metadata, codebase_id, working_path)
     VALUES ($1, $1, 'chesswin-ship', 'ship it', $2, '{}', $3, $4)`,
    [id, status, codebase.id, env.working_path]
  );
  return id;
}

async function chatOn(branch: string, title: string): Promise<Conversation> {
  const conversation = await insertConversation(db, codebase.id, title);
  const result = await bindChatBranch(conversation, { branch });
  if (!result.ok) throw new Error(result.reason);
  return result.conversation;
}

async function secondChatAsks(branch = BRANCH) {
  const second = await insertConversation(db, codebase.id, 'second');
  const result = await bindChatBranch(second, { branch });
  return { result, after: await readConversation(db, second.id) };
}

describe('a branch a live worker holds is refused, naming the worker', () => {
  test('held by an active chat', async () => {
    const first = await chatOn(BRANCH, 'first chat');

    const { result, after } = await secondChatAsks();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(
      `ветку уже занимает чат "first chat" (${first.id})`
    );
    expect(after).toMatchObject({ cwd: null, isolation_env_id: null });
  });

  test.each(['running', 'paused', 'pending'])('held by a %s run', async status => {
    const runId = await runIn(await worktreeOn(BRANCH), status);

    const { result, after } = await secondChatAsks();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(runId);
    expect(after).toMatchObject({ cwd: null, isolation_env_id: null });
  });
});

describe('a finished worker hands its worktree over', () => {
  test.each(['completed', 'failed', 'cancelled'])('a %s run', async status => {
    const env = await worktreeOn(BRANCH);
    const runId = await runIn(env, status);

    const { result, after } = await secondChatAsks();

    expect(result.ok).toBe(true);
    expect(after).toMatchObject({ cwd: env.working_path, isolation_env_id: env.id });
    expect(result.ok && result.message).toContain(runId);
    expect((await isolationDb.getById(env.id))?.metadata.chatBranch).toBe(true);
    expect(await git(env.working_path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(BRANCH);
  });

  test.each(['deleted', 'hidden'])('a %s chat, whose binding is cleared', async how => {
    const first = await chatOn(BRANCH, 'first chat');
    await db.query(
      how === 'deleted'
        ? `UPDATE remote_agent_conversations SET deleted_at = datetime('now') WHERE id = $1`
        : 'UPDATE remote_agent_conversations SET hidden = 1 WHERE id = $1',
      [first.id]
    );

    const { result, after } = await secondChatAsks();

    expect(result.ok).toBe(true);
    expect(after).toMatchObject({ cwd: first.cwd, isolation_env_id: first.isolation_env_id });
    expect(result.ok && result.message).toContain(first.id);
    expect(await readConversation(db, first.id)).toMatchObject({
      cwd: null,
      isolation_env_id: null,
    });
  });

  test('a hand-made worktree no chat works in', async () => {
    const env = await worktreeOn(BRANCH);

    const { result, after } = await secondChatAsks();

    expect(result.ok).toBe(true);
    expect(after).toMatchObject({ cwd: env.working_path, isolation_env_id: env.id });
  });
});

describe('the takeover is one step', () => {
  test('a hidden chat with a turn still running is a live worker', async () => {
    const first = await chatOn(BRANCH, 'first chat');
    await db.query('UPDATE remote_agent_conversations SET hidden = 1 WHERE id = $1', [first.id]);
    const turn = beginTurn(first.platform_conversation_id);

    const { result, after } = await secondChatAsks();
    turn.release();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(first.id);
    expect(after).toMatchObject({ cwd: null, isolation_env_id: null });
  });

  test('a takeover from a stale look at the holder fails and binds nothing', async () => {
    const env = await worktreeOn(BRANCH);
    const a = await insertConversation(db, codebase.id, 'a');
    const b = await insertConversation(db, codebase.id, 'b');

    // Both looked at the holder while it was free; `a` took it first.
    expect(await takeOverEnv(env, a)).not.toBeNull();
    expect(await takeOverEnv(env, b)).toBeNull();

    expect(await readConversation(db, a.id)).toMatchObject({ isolation_env_id: env.id });
    expect(await readConversation(db, b.id)).toMatchObject({ isolation_env_id: null, cwd: null });
  });

  test('two chats asking at once for a finished worker’s branch: one gets it', async () => {
    const env = await worktreeOn(BRANCH);
    const a = await insertConversation(db, codebase.id, 'a');
    const b = await insertConversation(db, codebase.id, 'b');

    const results = await Promise.all([
      bindChatBranch(a, { branch: BRANCH }),
      bindChatBranch(b, { branch: BRANCH }),
    ]);

    expect(results.filter(result => result.ok)).toHaveLength(1);
    const bound = [await readConversation(db, a.id), await readConversation(db, b.id)].filter(
      chat => chat.isolation_env_id === env.id
    );
    expect(bound).toHaveLength(1);
  });
});
