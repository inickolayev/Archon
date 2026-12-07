/**
 * The git a chat's working branch needs (chesswin-factory#45): name checks, what origin
 * holds, and which commits are the chat's own. Every call names its directory with `-C`
 * and a timeout, so a hung remote cannot hold a turn forever.
 */
import { execFileAsync, GitFailure } from '@archon/git';

/** The remote a chat branch is pushed to. The Factory's projects all use `origin`. */
export const CHAT_REMOTE = 'origin';

const LOCAL_TIMEOUT_MS = 30_000;
/** Output git may print before the call fails; listings of big trees exceed Node's 1 MB default. */
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
/** Fetch, push and `ls-remote` go over the network. */
const REMOTE_TIMEOUT_MS = 120_000;

export interface GitOutcome {
  ok: boolean;
  stdout: string;
  /** git's own words on failure, trimmed; the evidence a refusal or a branch line quotes. */
  stderr: string;
}

/** Run git and report the outcome instead of throwing: the callers decide what a failure means. */
export async function tryGit(
  cwd: string,
  args: string[],
  timeout = LOCAL_TIMEOUT_MS
): Promise<GitOutcome> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    if (error instanceof GitFailure) {
      return {
        ok: false,
        stdout: (error.stdout ?? '').trim(),
        stderr: (error.stderr ?? error.message).trim(),
      };
    }
    throw error;
  }
}

/** Run git and throw its own words when it fails. */
export async function runGit(
  cwd: string,
  args: string[],
  timeout = LOCAL_TIMEOUT_MS
): Promise<string> {
  const outcome = await tryGit(cwd, args, timeout);
  if (!outcome.ok) throw new Error(`git ${args[0] ?? ''}: ${lastLine(outcome.stderr)}`);
  return outcome.stdout;
}

/** The last non-empty line of git's output: the line that says what went wrong. */
export function lastLine(text: string): string {
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  return lines.at(-1) ?? 'no output';
}

/**
 * Whether git accepts `name` as a branch name (`git check-ref-format --branch`). Checked
 * here before git sees it too: a leading `-` would be read as an option, and glob
 * characters as a refspec pattern.
 */
export async function isValidBranchName(cwd: string, name: string): Promise<boolean> {
  // `@{-1}` and friends are expansions, not names; a branch must be named literally.
  if (name.length === 0 || name.startsWith('-') || name.includes('@{')) return false;
  if (/[*?[\\\s]/.test(name)) return false;
  const outcome = await tryGit(cwd, ['check-ref-format', '--branch', name]);
  return outcome.ok && outcome.stdout === name;
}

/** The sha `refs/heads/<branch>` has in origin, or null when origin has no such branch. */
export async function remoteBranchHead(repo: string, branch: string): Promise<string | null> {
  const listed = await runGit(
    repo,
    ['ls-remote', CHAT_REMOTE, `refs/heads/${branch}`],
    REMOTE_TIMEOUT_MS
  );
  const sha = listed.split(/\s+/)[0];
  return sha !== undefined && sha.length > 0 ? sha : null;
}

export async function localBranchExists(repo: string, branch: string): Promise<boolean> {
  return (await tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
}

/** origin's default branch as git last recorded it (`refs/remotes/origin/HEAD`), if it did. */
export async function originDefaultBranch(repo: string): Promise<string | null> {
  const outcome = await tryGit(repo, [
    'symbolic-ref',
    '--quiet',
    '--short',
    `refs/remotes/${CHAT_REMOTE}/HEAD`,
  ]);
  if (!outcome.ok) return null;
  const prefix = `${CHAT_REMOTE}/`;
  return outcome.stdout.startsWith(prefix) ? outcome.stdout.slice(prefix.length) : null;
}

/**
 * Make `fromBranch` name origin's copy when origin has that branch: a chat cut "from main"
 * starts at origin's `main`, not at a local `main` nobody has pulled. Anything else (a
 * sha, a local-only ref) is passed through for git to resolve or refuse.
 */
export async function resolveStartPoint(repo: string, fromBranch: string): Promise<string> {
  if (!(await isValidBranchName(repo, fromBranch))) {
    throw new Error(`недопустимое имя базы: «${fromBranch}»`);
  }
  if ((await remoteBranchHead(repo, fromBranch)) === null) return fromBranch;
  await runGit(
    repo,
    [
      'fetch',
      '--quiet',
      CHAT_REMOTE,
      `+refs/heads/${fromBranch}:refs/remotes/${CHAT_REMOTE}/${fromBranch}`,
    ],
    REMOTE_TIMEOUT_MS
  );
  return `${CHAT_REMOTE}/${fromBranch}`;
}

/**
 * Commits on HEAD that origin holds on no other branch: the work only this chat has.
 * The chat's own branch in origin is excluded, so a pushed chat still counts its commits.
 */
export async function countOwnCommits(worktree: string, branch: string): Promise<number> {
  const counted = await runGit(worktree, [
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    // Relative to refs/remotes/: that is how --exclude reads a pattern before --remotes.
    `--exclude=${CHAT_REMOTE}/${branch}`,
    `--remotes=${CHAT_REMOTE}`,
  ]);
  return Number(counted);
}

/** Commits on HEAD that origin does not have on any branch. */
export async function countUnpushedCommits(worktree: string): Promise<number> {
  const counted = await runGit(worktree, [
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    `--remotes=${CHAT_REMOTE}`,
  ]);
  return Number(counted);
}

export async function isDirty(worktree: string): Promise<boolean> {
  return (await runGit(worktree, ['status', '--porcelain'])).length > 0;
}

/** The branch HEAD is on, or null when HEAD is detached. */
export async function currentBranch(worktree: string): Promise<string | null> {
  const outcome = await tryGit(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return outcome.ok && outcome.stdout.length > 0 ? outcome.stdout : null;
}

/**
 * Record origin as the branch's upstream without needing origin to have it yet, so the
 * agent's plain `git push` goes to the chat's branch from its first commit.
 */
export async function setUpstream(worktree: string, branch: string): Promise<void> {
  await runGit(worktree, ['config', `branch.${branch}.remote`, CHAT_REMOTE]);
  await runGit(worktree, ['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
}

export { REMOTE_TIMEOUT_MS };
