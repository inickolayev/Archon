/**
 * What the engine's WIP commit of a chat branch must never carry (chesswin-factory#45):
 * the files the project copies or links into every worktree (`worktree.copyFiles`,
 * `worktree.linkFiles` — ChessWin's `.env` holds a Vault token), `.env*`, and the usual
 * key and credential files.
 *
 * Two layers, both here. When a chat worktree is made ready, the patterns are added to its
 * `info/exclude`, so `git add -A` never picks them up and the agent's `git status` does not
 * show them. Before the WIP commit, the index is checked against the same patterns, and a
 * path forced in with `git add -f` is taken back out and named. The agent's own commits are
 * not filtered: those are its responsibility and the pull request review's.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { loadWorktreeConfig } from '../workflows/worktree-setup';
import { runGit, setUpstream } from './chat-branch-git';

/** Known secret files, in gitignore syntax. */
export const SECRET_PATTERNS: readonly string[] = [
  '.env*',
  '*.pem',
  '*.key',
  '*.p12',
  'id_rsa*',
  '*credentials*.json',
  'secrets/',
  '.npmrc',
];

const EXCLUDE_MARKER = '# Archon chat branch: never in a WIP commit (chesswin-factory#45)';

/** The project's copied and linked paths, anchored at the worktree root, then the secret patterns. */
export async function wipExcludedPatterns(repo: string): Promise<string[]> {
  const config = await loadWorktreeConfig(repo);
  const projectPaths = [...(config?.copyFiles ?? []), ...(config?.linkFiles ?? [])]
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .map(entry => (entry.startsWith('/') ? entry : `/${entry}`));
  return [...new Set([...projectPaths, ...SECRET_PATTERNS])];
}

/** A chat worktree made ready for the agent: upstream set, WIP-excluded paths out of sight. */
export async function prepareChatWorktree(
  worktree: string,
  branch: string,
  repo: string
): Promise<void> {
  await setUpstream(worktree, branch);
  await addToInfoExclude(worktree, await wipExcludedPatterns(repo));
}

/**
 * Add the patterns `info/exclude` lacks. Git keeps one `info/exclude` for a repository and
 * all its worktrees, so this hides the same paths in the base tree and in run worktrees too:
 * untracked secrets that nobody should be committing anywhere.
 */
async function addToInfoExclude(worktree: string, patterns: readonly string[]): Promise<void> {
  const path = await runGit(worktree, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'info/exclude',
  ]);
  const current = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const present = new Set(current.split('\n').map(line => line.trim()));
  const missing = patterns.filter(pattern => !present.has(pattern));
  if (missing.length === 0) return;
  const block = [...(present.has(EXCLUDE_MARKER) ? [] : [EXCLUDE_MARKER]), ...missing];
  const separator = current.length === 0 || current.endsWith('\n') ? '' : '\n';
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${current}${separator}${block.join('\n')}\n`);
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .split('')
    .map(char => {
      if (char === '*') return '[^/]*';
      if (char === '?') return '[^/]';
      return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`);
}

/**
 * Whether `path` (repository-relative, `/`-separated) falls under one gitignore-style
 * pattern: a pattern with a slash is anchored at the root, one without matches any path
 * segment, and a trailing slash matches directories only (so only a path below one).
 */
function matchesPattern(path: string, pattern: string): boolean {
  const directoryOnly = pattern.endsWith('/');
  const trimmed = pattern.replace(/\/+$/, '');
  const anchored = trimmed.includes('/');
  const regExp = globToRegExp(trimmed.replace(/^\//, ''));
  const segments = path.split('/');
  // A directory pattern cannot match the last segment: that is the file itself.
  const reach = directoryOnly ? segments.length - 1 : segments.length;
  for (let i = 0; i < reach; i++) {
    const candidate = anchored ? segments.slice(0, i + 1).join('/') : (segments[i] ?? '');
    if (regExp.test(candidate)) return true;
  }
  return false;
}

/** The staged paths the WIP commit must not carry. */
export function wipExcludedPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  return paths.filter(path => patterns.some(pattern => matchesPattern(path, pattern)));
}
