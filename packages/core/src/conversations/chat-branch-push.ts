/**
 * The end of every turn of a chat with a working branch (chesswin-factory#45): whatever the
 * turn did is in origin, and the chat is told where the branch's head is.
 *
 * Uncommitted edits become one WIP commit (`wip(chat): незакоммиченное после хода <id>`),
 * without the paths `chat-branch-secrets.ts` keeps out; then the branch is pushed. The push
 * is fast-forward only: no `--force`, and nothing is ever amended, so the agent's next
 * commit goes on top of the WIP one. A refused push leaves every commit where it is and the
 * next turn tries again. A HEAD that has left the chat's branch is reported and nothing is
 * committed, pushed or reset: what happened there is for a person to sort out.
 *
 * Hooks are skipped (`--no-verify`) for the WIP commit and the push: the turn is over, a
 * project's hook cannot be answered, and a hook that fails would lose exactly the work
 * this exists to keep. The remote's own checks still apply.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@archon/paths';
import * as codebaseDb from '../db/codebases';
import * as isolationEnvDb from '../db/isolation-environments';
import type { Conversation, IPlatformAdapter } from '../types';
import { isChatBranchEnv } from './chat-branch';
import type { ChildBranchHead } from './child-turn-notice';
import {
  CHAT_REMOTE,
  countOwnCommits,
  countUnpushedCommits,
  currentBranch,
  isDirty,
  lastLine,
  originDefaultBranch,
  REMOTE_TIMEOUT_MS,
  runGit,
  tryGit,
} from './chat-branch-git';
import { SECRET_PATTERNS, wipExcludedPaths, wipExcludedPatterns } from './chat-branch-secrets';
import { loadWorktreeConfig } from '../workflows/worktree-setup';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversations.chat-branch-push');
  return cachedLog;
}

export interface ChatBranchPushInput {
  worktree: string;
  branch: string;
  /** The project's base tree, whose `worktree:` config names the copied and linked paths. */
  repo: string;
  turnId: string;
  /** The project's default branch as the engine recorded it; never pushed to. */
  defaultBranch?: string;
}

export interface ChatBranchPush {
  /** The branch line that ends the turn's answer. */
  line: string;
  /** Whether this call pushed, successfully. */
  pushed: boolean;
  wipCommit?: string;
  /** Paths taken out of the WIP commit as secrets. */
  skipped: string[];
}

function commits(count: number): string {
  const lastTwo = count % 100;
  const last = count % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return `${count} коммитов`;
  if (last === 1) return `${count} коммит`;
  if (last >= 2 && last <= 4) return `${count} коммита`;
  return `${count} коммитов`;
}

/** Commit, push and describe; see the module comment for the rules. */
export async function pushChatBranch(input: ChatBranchPushInput): Promise<ChatBranchPush> {
  const { worktree, branch } = input;
  const onBranch = await currentBranch(worktree);
  if (onBranch !== branch) {
    const away = Number(await runGit(worktree, ['rev-list', '--count', `${branch}..HEAD`]));
    const where = onBranch === null ? 'detached HEAD' : `HEAD на ветке «${onBranch}»`;
    return {
      pushed: false,
      skipped: [],
      line:
        `Ветка «${branch}»: ${where}, коммитов вне ветки чата: ${String(away)}. ` +
        `Ничего не закоммичено и не запушено — верните HEAD на «${branch}».`,
    };
  }

  if (await isProtectedBranch(input)) {
    return {
      pushed: false,
      skipped: [],
      line:
        `Ветка «${branch}»: ветку по умолчанию проекта чат не пушит. ` +
        'Ничего не закоммичено и не запушено: привяжите чат к рабочей ветке (/branch).',
    };
  }

  const wip = await commitLeftovers(input);
  const delivery = await deliver(input);
  const parts = [deliveryLine(branch, delivery, wip.commit)];
  if (wip.skipped.length > 0) {
    parts.push(`Не вошли в WIP-коммит (секреты, остались в worktree): ${wip.skipped.join(', ')}.`);
  }
  if (wip.failure !== undefined) parts.push(`WIP-коммит не сделан: ${wip.failure}.`);
  return {
    line: parts.join(' '),
    pushed: delivery.kind === 'pushed',
    skipped: wip.skipped,
    ...(wip.commit !== undefined ? { wipCommit: wip.commit } : {}),
  };
}

/**
 * Whether `branch` is one a chat must never push to: origin's default as origin says it now
 * (the recorded `origin/HEAD` and the project row can both be stale), as git last recorded
 * it, the project's recorded default, or its `worktree.baseBranch`.
 */
async function isProtectedBranch({
  worktree,
  branch,
  repo,
  defaultBranch,
}: ChatBranchPushInput): Promise<boolean> {
  const [live, recorded, config] = await Promise.all([
    liveOriginDefault(worktree),
    originDefaultBranch(repo),
    loadWorktreeConfig(repo).catch(() => null),
  ]);
  return [live, recorded, defaultBranch, config?.baseBranch].includes(branch);
}

/** The branch origin's HEAD points at, asked of origin; null when it does not say. */
async function liveOriginDefault(worktree: string): Promise<string | null> {
  const listed = await tryGit(
    worktree,
    ['ls-remote', '--symref', CHAT_REMOTE, 'HEAD'],
    REMOTE_TIMEOUT_MS
  );
  const match = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(listed.stdout);
  return listed.ok && match?.[1] !== undefined ? match[1] : null;
}

interface Leftovers {
  commit?: string;
  skipped: string[];
  failure?: string;
}

/**
 * The WIP commit, which never throws: a failure is said in the branch line, and the turn's
 * earlier commits are pushed all the same. The excluded paths are known before anything is
 * staged, and whatever goes wrong after staging unstages everything again, so a secret is
 * never left in the index for the agent's next commit to take.
 */
async function commitLeftovers(input: ChatBranchPushInput): Promise<Leftovers> {
  const { worktree, repo } = input;
  let patterns: string[];
  try {
    if (!(await isDirty(worktree))) return { skipped: [] };
    patterns = await wipExcludedPatterns(repo);
  } catch (error) {
    return { skipped: [], failure: errorText(error) };
  }
  try {
    return await stageAndCommit(input, patterns);
  } catch (error) {
    await tryGit(worktree, ['reset', '-q']);
    return { skipped: [], failure: errorText(error) };
  }
}

async function stageAndCommit(
  { worktree, turnId }: ChatBranchPushInput,
  patterns: readonly string[]
): Promise<Leftovers> {
  await runGit(worktree, ['add', '-A']);
  const staged = (await runGit(worktree, ['diff', '--cached', '--name-only', '-z']))
    .split('\0')
    .filter(path => path.length > 0);
  const skipped = wipExcludedPaths(staged, patterns);
  if (skipped.length > 0) {
    await runGit(worktree, ['--literal-pathspecs', 'restore', '--staged', '--', ...skipped]);
  }
  // Exit 0 means the index matches HEAD: only secrets were left, and they stay out.
  if ((await tryGit(worktree, ['diff', '--cached', '--quiet'])).ok) return { skipped };
  const committed = await tryGit(worktree, [
    'commit',
    '--no-verify',
    '-q',
    '-m',
    `wip(chat): незакоммиченное после хода ${turnId}`,
  ]);
  if (!committed.ok) throw new Error(lastLine(committed.stderr));
  return { skipped, commit: await runGit(worktree, ['rev-parse', 'HEAD']) };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Delivery =
  | { kind: 'pushed' | 'up_to_date'; originHead: string }
  | { kind: 'not_in_origin' }
  | { kind: 'failed'; reason: string; unpushed: number };

async function deliver({ worktree, branch, repo }: ChatBranchPushInput): Promise<Delivery> {
  const head = await runGit(worktree, ['rev-parse', 'HEAD']);
  const before = await readOrigin(worktree, branch);
  if (before.kind === 'failed') return before;
  if (before.sha === head) return { kind: 'up_to_date', originHead: head };
  // A chat that never committed does not leave an empty branch in origin.
  if (before.sha === null && (await countOwnCommits(worktree, branch)) === 0) {
    return { kind: 'not_in_origin' };
  }
  const leak = await findSecretInUnpushed(worktree, repo);
  if (leak !== null) {
    return {
      kind: 'failed',
      reason:
        `коммит ${leak.commit} добавляет «${leak.path}», похожий на секрет. ` +
        'Историю движок не переписывает: что делать с этим коммитом, решает человек',
      unpushed: await countUnpushedCommits(worktree),
    };
  }
  const push = await tryGit(
    worktree,
    ['push', '--no-verify', CHAT_REMOTE, `HEAD:refs/heads/${branch}`],
    REMOTE_TIMEOUT_MS
  );
  if (!push.ok) {
    return {
      kind: 'failed',
      reason: pushRefusal(push.stderr),
      unpushed: await countUnpushedCommits(worktree),
    };
  }
  // Named from origin, not from the local ref: that is the head anyone else will see.
  const after = await readOrigin(worktree, branch);
  if (after.kind === 'failed') return after;
  return { kind: 'pushed', originHead: after.sha ?? head };
}

/**
 * The first commit not yet in origin that adds a path the WIP commit would have kept out:
 * a key the agent forced in, the copied `.env`. Null when there is none.
 */
async function findSecretInUnpushed(
  worktree: string,
  repo: string
): Promise<{ commit: string; path: string } | null> {
  const patterns = await wipExcludedPatterns(repo).catch(() => [...SECRET_PATTERNS]);
  const commits = (
    await runGit(worktree, ['rev-list', '--reverse', 'HEAD', '--not', `--remotes=${CHAT_REMOTE}`])
  )
    .split('\n')
    .filter(sha => sha.length > 0);
  for (const commit of commits) {
    const added = (
      await runGit(worktree, [
        'diff-tree',
        '--root',
        '--no-commit-id',
        '-r',
        '--no-renames',
        '--name-only',
        '--diff-filter=A',
        '-z',
        commit,
      ])
    )
      .split('\0')
      .filter(path => path.length > 0);
    const path = wipExcludedPaths(added, patterns)[0];
    if (path !== undefined) return { commit, path };
  }
  return null;
}

async function readOrigin(
  worktree: string,
  branch: string
): Promise<{ kind: 'read'; sha: string | null } | Extract<Delivery, { kind: 'failed' }>> {
  const listed = await tryGit(
    worktree,
    ['ls-remote', CHAT_REMOTE, `refs/heads/${branch}`],
    REMOTE_TIMEOUT_MS
  );
  if (!listed.ok) {
    return {
      kind: 'failed',
      reason: `origin не ответил (${lastLine(listed.stderr)})`,
      unpushed: await countUnpushedCommits(worktree),
    };
  }
  const sha = listed.stdout.split(/\s+/)[0] ?? '';
  return { kind: 'read', sha: sha.length > 0 ? sha : null };
}

/**
 * ChessWin (chesswin-factory#47): where a chat's working branch stands in origin, read by the
 * engine from its own record of the branch (the isolation env) and from origin itself, for
 * the notice its parent gets. Null for a chat without a working branch. Never throws.
 */
export async function readChatBranchHead(
  conversation: Pick<Conversation, 'isolation_env_id'>
): Promise<ChildBranchHead | null> {
  if (conversation.isolation_env_id === null) return null;
  const env = await isolationEnvDb.getById(conversation.isolation_env_id).catch(() => null);
  if (env === null || env.status !== 'active' || !isChatBranchEnv(env)) return null;
  const branch = env.branch_name;
  try {
    const origin = await readOrigin(env.working_path, branch);
    if (origin.kind === 'failed') return { branch, state: 'unknown', reason: origin.reason };
    return origin.sha === null
      ? { branch, state: 'absent' }
      : { branch, state: 'pushed', sha: origin.sha };
  } catch (error) {
    return { branch, state: 'unknown', reason: `origin не прочитан (${errorText(error)})` };
  }
}

/**
 * What git and the remote said about a refused push, for the person reading the branch
 * line: the remote's own messages and the rejection, without git's advice and boilerplate.
 */
function pushRefusal(stderr: string): string {
  const said = stderr
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .filter(line => !line.startsWith('hint:') && !line.startsWith('To '))
    .filter(line => !line.startsWith('error: failed to push'))
    .map(line => line.replace(/^remote:\s*/, ''))
    .filter(line => line.length > 0);
  const reason = said.length > 0 ? said.join('; ') : lastLine(stderr);
  return reason.length > 400 ? `${reason.slice(0, 400)}…` : reason;
}

function deliveryLine(branch: string, delivery: Delivery, wipCommit: string | undefined): string {
  const wip =
    wipCommit !== undefined ? `; WIP-коммит ${wipCommit} — незакоммиченное после хода` : '';
  switch (delivery.kind) {
    case 'pushed':
    case 'up_to_date':
      return `Ветка «${branch}»: в origin ${delivery.originHead}${wip}.`;
    case 'not_in_origin':
      return `Ветка «${branch}»: своих коммитов нет, в origin её ещё нет.`;
    case 'failed':
      return (
        `Ветка «${branch}»: пуш не прошёл — ${delivery.reason}. ` +
        `Не в origin: ${commits(delivery.unpushed)}${wipCommit !== undefined ? `, включая WIP ${wipCommit}` : ''}; ` +
        'они остаются в worktree, следующий ход повторит пуш.'
      );
  }
}

/**
 * After a chat turn — one that ran its course, failed or was stopped — push the chat's
 * working branch and end the answer with the branch line. A chat without a working branch
 * is left alone. Never throws: the turn's own answer has already been given, and a failure
 * here is said in the chat instead.
 */
export async function finishChatBranchTurn(
  platform: Pick<IPlatformAdapter, 'sendMessage'>,
  conversationId: string,
  conversation: Conversation
): Promise<void> {
  if (conversation.isolation_env_id === null) return;
  try {
    const env = await isolationEnvDb.getById(conversation.isolation_env_id);
    if (env === null || env.status !== 'active' || !isChatBranchEnv(env)) return;
    const codebase = await codebaseDb.getCodebase(env.codebase_id);
    if (codebase === null) return;
    const result = await pushChatBranch({
      worktree: env.working_path,
      branch: env.branch_name,
      repo: codebase.default_cwd,
      turnId: randomUUID().slice(0, 8),
      ...(codebase.default_branch ? { defaultBranch: codebase.default_branch } : {}),
    });
    getLog().info(
      {
        conversationId: conversation.id,
        branch: env.branch_name,
        pushed: result.pushed,
        wipCommit: result.wipCommit,
        skippedCount: result.skipped.length,
      },
      'chat_branch.turn_finished'
    );
    await platform.sendMessage(conversationId, result.line);
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().warn({ err, conversationId: conversation.id }, 'chat_branch.turn_push_failed');
    await platform
      .sendMessage(conversationId, `Ветка чата: пуш после хода не выполнен — ${err.message}`)
      .catch((sendError: unknown) => {
        getLog().error({ err: sendError, conversationId }, 'chat_branch.turn_notice_failed');
      });
  }
}
