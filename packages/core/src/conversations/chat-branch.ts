/**
 * A chat's working branch (chesswin-factory#45, ADR 0012 there).
 *
 * Every chat of a git project works in a worktree of its own, on a branch of its own: the
 * automatic `chat/<first 8 chars of the chat id>`, cut from the project base on its first
 * turn, or one the chat is bound to by name. The project's base tree is only the repository
 * worktrees are cut from; a chat turn never runs in it.
 *
 * The binding is the conversation's `isolation_env_id` and `cwd`, exactly what
 * `/worktree create` writes, so the turn's existing cwd resolution already follows it and a
 * restart keeps it. What tells a chat branch from a hand-made worktree is
 * `metadata.chatBranch` on the isolation environment.
 */
import { toBranchName, toRepoPath } from '@archon/git';
import {
  getIsolationProvider,
  readWorktreeCreationId,
  type IsolationEnvironmentRow,
} from '@archon/isolation';
import { createLogger } from '@archon/paths';
import * as db from '../db/conversations';
import * as codebaseDb from '../db/codebases';
import * as isolationEnvDb from '../db/isolation-environments';
import { ensureIsolationConfigured } from '../orchestrator/dispatch/isolation-resolver';
import { createRegisteredWorktree } from '../workflows/registered-worktree';
import { loadWorktreeConfig } from '../workflows/worktree-setup';
import type { Codebase, Conversation } from '../types';
import {
  CHAT_REMOTE,
  countOwnCommits,
  isDirty,
  isValidBranchName,
  lastLine,
  localBranchExists,
  originDefaultBranch,
  remoteBranchHead,
  resolveStartPoint,
  runGit,
  setUpstream,
  tryGit,
  REMOTE_TIMEOUT_MS,
} from './chat-branch-git';
import { CHAT_BRANCH_OWNER_KEY, findActiveEnvOnBranch, renameEnvBranch } from './chat-branch-store';
import { checkBranchOwner, takeOverEnv } from './chat-branch-owner';
import { ignoredWorkPaths, prepareChatWorktree } from './chat-branch-secrets';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversations.chat-branch');
  return cachedLog;
}

/** The isolation-environment metadata key that marks a chat's working branch. */
export const CHAT_BRANCH_METADATA_KEY = 'chatBranch';

export interface ChatBranchRequest {
  branch: string;
  /** Where a branch that exists nowhere yet is cut from; the project base when absent. */
  fromBranch?: string;
}

export type ChatBranchResult =
  | {
      ok: true;
      conversation: Conversation;
      branch: string;
      workingPath: string;
      head: string;
      /** What the chat is told: the branch, its worktree and its head. */
      message: string;
    }
  | { ok: false; reason: string };

/** The branch a chat gets when nobody names one. */
export function autoChatBranchName(conversationId: string): string {
  return `chat/${conversationId.slice(0, 8)}`;
}

export function isChatBranchEnv(env: Pick<IsolationEnvironmentRow, 'metadata'>): boolean {
  return env.metadata[CHAT_BRANCH_METADATA_KEY] === true;
}

function refuse(reason: string): ChatBranchResult {
  return { ok: false, reason };
}

/**
 * Before a chat turn: give a chat of a git project its automatic branch when it works in
 * no worktree yet. A chat without a project, of a folder project, or already in a worktree
 * is returned as it is. A worktree that cannot be made fails the turn: running it in the
 * base tree instead would be the very thing this exists to stop.
 *
 * A chat whose worktree cleanup removed (everything in it was in origin) gets its branch
 * back: a new worktree on the same branch, at its head in origin.
 */
export async function ensureChatBranch(
  conversation: Conversation,
  codebases: readonly Codebase[]
): Promise<Conversation> {
  const codebase = codebases.find(c => c.id === conversation.codebase_id);
  if (codebase === undefined || codebase.kind === 'folder') return conversation;
  const branch = await branchToRestore(conversation, codebase);
  if (branch === null) return conversation;

  const result = await attachBranch(conversation, codebase, { branch });
  if (!result.ok) throw new Error(`Рабочая ветка чата не создана: ${result.reason}`);
  getLog().info(
    { conversationId: conversation.id, branch: result.branch, workingPath: result.workingPath },
    'chat_branch.auto_created'
  );
  return result.conversation;
}

/** The branch a chat about to take a turn must be put on, or null when it is where it works. */
async function branchToRestore(
  conversation: Conversation,
  codebase: Codebase
): Promise<string | null> {
  const auto = autoChatBranchName(conversation.id);
  if (conversation.isolation_env_id === null) {
    // `/worktree remove` points the chat back at the base tree; that is no branch either.
    const elsewhere = conversation.cwd !== null && conversation.cwd !== codebase.default_cwd;
    return elsewhere ? null : auto;
  }
  const env = await isolationEnvDb.getById(conversation.isolation_env_id);
  if (env?.status === 'active') return null;
  return env !== null && isChatBranchEnv(env) ? env.branch_name : auto;
}

/**
 * Whether `codebase` can give a chat the branch `request` names, without touching anything:
 * the name, the protected branches and the branch's owner. Null when it can. The entry
 * points call it before creating a chat, so a refused branch leaves no chat behind.
 */
export async function checkChatBranchRequest(
  codebase: Codebase,
  request: ChatBranchRequest,
  conversationId?: string
): Promise<string | null> {
  if (codebase.kind === 'folder') {
    return `у папочного проекта «${codebase.name}» нет веток: чат работает в его папке`;
  }
  const repo = codebase.default_cwd;
  if (!(await isValidBranchName(repo, request.branch))) {
    return `недопустимое имя ветки: «${request.branch}»`;
  }
  if (request.fromBranch !== undefined && !(await isValidBranchName(repo, request.fromBranch))) {
    return `недопустимое имя базы: «${request.fromBranch}»`;
  }
  if ((await protectedBranches(codebase)).has(request.branch)) {
    return `ветку по умолчанию чату не дают: «${request.branch}» — база проекта. Назовите рабочую ветку`;
  }
  const holder = await findActiveEnvOnBranch(codebase.id, request.branch);
  return holder === null ? null : checkBranchOwner(holder, conversationId);
}

/** The project's default branch and its configured `worktree.baseBranch`. */
async function protectedBranches(codebase: Codebase): Promise<Set<string>> {
  const repo = codebase.default_cwd;
  const [originDefault, config] = await Promise.all([
    originDefaultBranch(repo),
    loadWorktreeConfig(repo),
  ]);
  const names = [originDefault, codebase.default_branch, config?.baseBranch];
  return new Set(names.filter((name): name is string => typeof name === 'string' && name !== ''));
}

/**
 * Bind a chat to the branch `request` names: `/branch`, the REST and MCP chat creation,
 * and the web's branch field all come here.
 *
 * A chat on its automatic branch with nothing of its own (no commits, no edits, no ignored
 * files that are not secrets) moves to the named branch, and the automatic worktree and
 * local branch go. With work of its own, its branch is renamed in the same worktree and
 * pushed. Either way the old name stays in origin, because deleting a remote ref is the one
 * step here nothing can undo. A chat already on a named branch stays there: a
 * different branch is a different task, which is a new chat.
 */
export async function bindChatBranch(
  conversation: Conversation,
  request: ChatBranchRequest
): Promise<ChatBranchResult> {
  const codebase =
    conversation.codebase_id === null
      ? null
      : await codebaseDb.getCodebase(conversation.codebase_id);
  if (codebase === null) {
    return refuse('чат не привязан к проекту: сначала выберите проект (/setproject)');
  }
  const current = await activeEnvOf(conversation);
  if (current !== null && current.branch_name === request.branch) {
    return bound(conversation, current.branch_name, current.working_path, 'Чат уже на ветке');
  }
  const refusal = await checkChatBranchRequest(codebase, request, conversation.id);
  if (refusal !== null) return refuse(refusal);
  if (current === null) return attachBranch(conversation, codebase, request);
  if (!isChatBranchEnv(current)) {
    return refuse(
      `чат работает в ручной worktree на ветке «${current.branch_name}»: сначала /worktree remove`
    );
  }
  if (current.branch_name !== autoChatBranchName(conversation.id)) {
    return refuse(
      `чат уже на ветке «${current.branch_name}»: другая ветка — другая задача, начните новый чат`
    );
  }
  return moveOffAutoBranch(conversation, codebase, current, request);
}

async function activeEnvOf(conversation: Conversation): Promise<IsolationEnvironmentRow | null> {
  if (conversation.isolation_env_id === null) return null;
  const env = await isolationEnvDb.getById(conversation.isolation_env_id);
  return env?.status === 'active' ? env : null;
}

/** Put the chat on `request.branch`: the finished holder's worktree, or a new one. */
async function attachBranch(
  conversation: Conversation,
  codebase: Codebase,
  request: ChatBranchRequest
): Promise<ChatBranchResult> {
  const holder = await findActiveEnvOnBranch(codebase.id, request.branch);
  if (holder !== null) {
    const refusal = await checkBranchOwner(holder, conversation.id);
    if (refusal !== null) return refuse(refusal);
    const previous = await takeOverEnv(holder, conversation);
    if (previous === null) {
      return refuse(`ветку «${request.branch}» только что занял другой чат — попробуйте ещё раз`);
    }
    await prepareChatWorktree(holder.working_path, holder.branch_name, codebase.default_cwd);
    return bound(
      { ...conversation, isolation_env_id: holder.id, cwd: holder.working_path },
      holder.branch_name,
      holder.working_path,
      `Чат забрал у ${previous} ветку`
    );
  }
  return createBranchEnv(conversation, codebase, request);
}

async function createBranchEnv(
  conversation: Conversation,
  codebase: Codebase,
  { branch, fromBranch }: ChatBranchRequest
): Promise<ChatBranchResult> {
  const repo = codebase.default_cwd;
  const exists =
    (await remoteBranchHead(repo, branch)) !== null || (await localBranchExists(repo, branch));
  // An existing branch is continued at its head; a start point only cuts a new one.
  const startPoint =
    !exists && fromBranch !== undefined ? await resolveStartPoint(repo, fromBranch) : undefined;
  try {
    ensureIsolationConfigured();
    const { env, envId } = await createRegisteredWorktree(isolationEnvDb, {
      request: {
        codebaseId: codebase.id,
        codebaseName: codebase.name,
        canonicalRepoPath: toRepoPath(repo),
        workflowType: 'task',
        identifier: branch,
        description: `Chat branch: ${branch}`,
        taskBranch: {
          kind: 'new',
          branch: toBranchName(branch),
          ...(startPoint !== undefined ? { fromBranch: toBranchName(startPoint) } : {}),
        },
        ...(codebase.default_branch ? { baseBranch: toBranchName(codebase.default_branch) } : {}),
      },
      workflowId: `chat:${branch}`,
      createdByPlatform: conversation.platform_type,
      ...(conversation.user_id !== null ? { createdByUserId: conversation.user_id } : {}),
      metadata: { [CHAT_BRANCH_METADATA_KEY]: true, [CHAT_BRANCH_OWNER_KEY]: conversation.id },
    });
    await prepareChatWorktree(env.workingPath, branch, repo);
    await db.updateConversation(conversation.id, {
      isolation_env_id: envId,
      cwd: env.workingPath,
    });
    return bound(
      { ...conversation, isolation_env_id: envId, cwd: env.workingPath },
      branch,
      env.workingPath,
      exists ? 'Чат продолжает ветку' : 'Чат на новой ветке'
    );
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ err, conversationId: conversation.id, branch }, 'chat_branch.create_failed');
    return refuse(`worktree для ветки «${branch}» не создана: ${err.message}`);
  }
}

async function bound(
  conversation: Conversation,
  branch: string,
  workingPath: string,
  lead: string
): Promise<ChatBranchResult> {
  const head = await runGit(workingPath, ['rev-parse', 'HEAD']);
  return {
    ok: true,
    conversation,
    branch,
    workingPath,
    head,
    message: `${lead} «${branch}».\nWorktree: ${workingPath}\nГолова: ${head}`,
  };
}

/** Leave the automatic branch for the named one (see `bindChatBranch`). */
async function moveOffAutoBranch(
  conversation: Conversation,
  codebase: Codebase,
  auto: IsolationEnvironmentRow,
  request: ChatBranchRequest
): Promise<ChatBranchResult> {
  const worktree = auto.working_path;
  const own = await countOwnCommits(worktree, auto.branch_name);
  const nothingOwn =
    own === 0 &&
    !(await isDirty(worktree)) &&
    (await ignoredWorkPaths(worktree, codebase.default_cwd)).length === 0;
  if (nothingOwn) {
    await removeAutoEnv(auto, codebase);
    await db.updateConversation(conversation.id, { isolation_env_id: null, cwd: null });
    return attachBranch({ ...conversation, isolation_env_id: null, cwd: null }, codebase, request);
  }
  return renameAutoBranch(conversation, codebase, auto, request.branch);
}

/**
 * The automatic branch holds nothing here: its worktree and its local branch go. Its copy in
 * origin, if any, stays: deleting a remote ref cannot be undone, and origin may hold commits
 * this worktree never had.
 */
async function removeAutoEnv(auto: IsolationEnvironmentRow, codebase: Codebase): Promise<void> {
  const repo = codebase.default_cwd;
  await isolationEnvDb.withWorktreeRegistration(auto, async markDestroyed => {
    const result = await getIsolationProvider().destroy(auto.working_path, {
      canonicalRepoPath: toRepoPath(repo),
      creationId: readWorktreeCreationId(auto.metadata) ?? undefined,
      branchName: toBranchName(auto.branch_name),
      deleteRemoteBranch: false,
    });
    if (!result.worktreeRemoved || !result.directoryClean) {
      throw new Error(
        `worktree ${auto.working_path} не удалена: ${result.warnings.join('; ') || 'без причины'}`
      );
    }
    await markDestroyed();
  });
}

async function renameAutoBranch(
  conversation: Conversation,
  codebase: Codebase,
  auto: IsolationEnvironmentRow,
  branch: string
): Promise<ChatBranchResult> {
  const repo = codebase.default_cwd;
  if ((await localBranchExists(repo, branch)) || (await remoteBranchHead(repo, branch)) !== null) {
    return refuse(
      `у чата есть свои коммиты, а ветка «${branch}» уже существует — истории не сливаются молча. ` +
        'Назовите новую ветку или начните новый чат на этой'
    );
  }
  const worktree = auto.working_path;
  const renamed = await renameInGitAndRecord(worktree, auto, branch);
  if (renamed !== null) return refuse(renamed);
  const pushed = await tryGit(
    worktree,
    ['push', '--no-verify', CHAT_REMOTE, `HEAD:refs/heads/${branch}`],
    REMOTE_TIMEOUT_MS
  );
  const result = await bound(
    conversation,
    branch,
    worktree,
    `Ветка «${auto.branch_name}» переименована в`
  );
  if (!result.ok) return result;
  const tail = pushed.ok
    ? `«${branch}» запушена; «${auto.branch_name}» в origin остаётся.`
    : `Пуш «${branch}» не прошёл (${lastLine(pushed.stderr)}); его повторит конец следующего хода. «${auto.branch_name}» в origin остаётся.`;
  return { ...result, message: `${result.message}\n${tail}` };
}

/**
 * Rename the branch in git, point its upstream at the new name, and record it. If any step
 * fails, git is put back as it was: a worktree on a branch its environment does not name
 * would never push again. Returns the refusal, or null when all three steps held.
 */
async function renameInGitAndRecord(
  worktree: string,
  auto: IsolationEnvironmentRow,
  branch: string
): Promise<string | null> {
  await runGit(worktree, ['branch', '-m', auto.branch_name, branch]);
  try {
    await setUpstream(worktree, branch);
    await renameEnvBranch(auto.id, branch, `chat:${branch}`);
    return null;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ err, envId: auto.id, branch }, 'chat_branch.rename_failed');
    await runGit(worktree, ['branch', '-m', branch, auto.branch_name]);
    await setUpstream(worktree, auto.branch_name);
    return `ветку «${auto.branch_name}» не удалось переименовать в «${branch}» (${err.message}); всё оставлено как было`;
  }
}
