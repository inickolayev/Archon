// @archon-test-isolated
/**
 * `/branch <branch> [--from <base>]` binds a chat to a named branch without the model
 * (chesswin-factory#45). The binding rules are covered in `conversations/chat-branch.test.ts`;
 * here the command's parsing, routing and answers. Real git and an in-memory SQLite database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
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
} from '../../test/chat-branch-fixture';
import type { Codebase } from '../../types';

setLogLevel('silent');
const db = await installChatBranchDb();
const { handleCommand } = await import('../command-handler');
const { handleBranchCommand } = await import('./branch');

const track = trackTempRoots();
let base: string;
let template: string;
let project: ProjectPaths;
let codebase: Codebase;
const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
const operator = { kind: 'operator' as const };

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

describe('/branch', () => {
  test('binds the chat to the branch, cut from --from, and names branch, worktree and head', async () => {
    const conversation = await insertConversation(db, codebase.id);

    const result = await handleCommand(conversation, '/branch feat/45-x --from main', operator);

    expect(result.success).toBe(true);
    const after = await readConversation(db, conversation.id);
    expect(after.cwd).not.toBeNull();
    const head = await git(after.cwd as string, 'rev-parse', 'HEAD');
    expect(await git(after.cwd as string, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/45-x');
    expect(result.message).toContain('feat/45-x');
    expect(result.message).toContain(after.cwd as string);
    expect(result.message).toContain(head);
  });

  test('a refusal is a failed command naming the reason', async () => {
    const conversation = await insertConversation(db, codebase.id);

    const result = await handleBranchCommand(conversation, ['main']);

    expect(result.success).toBe(false);
    expect(result.message).toContain('ветку по умолчанию чату не дают');
    expect(await readConversation(db, conversation.id)).toMatchObject({ cwd: null });
  });

  test('a quoted name with a space reaches the name check whole', async () => {
    const conversation = await insertConversation(db, codebase.id);

    const result = await handleCommand(conversation, '/branch "две слова"', operator);

    expect(result.success).toBe(false);
    expect(result.message).toContain('недопустимое имя ветки');
  });

  test.each([[[]], [['--from', 'main']], [['a', '--from']], [['a', 'b']]])(
    'usage for %j',
    async args => {
      const conversation = await insertConversation(db, codebase.id);

      const result = await handleBranchCommand(conversation, args);

      expect(result.success).toBe(false);
      expect(result.message).toContain('/branch <ветка> [--from <база>]');
    }
  );
});
