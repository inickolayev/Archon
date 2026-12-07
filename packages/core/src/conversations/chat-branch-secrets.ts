/**
 * What a chat branch must never carry into origin (chesswin-factory#45): the files the
 * project copies or links into every worktree (`worktree.copyFiles`, `worktree.linkFiles` —
 * ChessWin's `.env` holds a Vault token), `.env*`, and the usual key and credential files.
 *
 * Three layers, all keyed on the same list:
 * - the chat worktree's own excludes file (`core.excludesFile` in its per-worktree config),
 *   so staging everything there, by the agent or by the WIP step, never picks them up. Only
 *   the chat worktree: the repository's shared `info/exclude` is left alone, so the base tree
 *   and run worktrees decide about these files themselves;
 * - before the WIP commit, the index is checked and a path forced in is taken back out and
 *   named;
 * - before the push, a commit not yet in origin that adds such a path stops the push
 *   (`chat-branch-push.ts`); history is never rewritten.
 */
import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { loadWorktreeConfig } from '../workflows/worktree-setup';
import { runGit, setUpstream } from './chat-branch-git';

/** Known secret files, in gitignore syntax. Matched without regard to case. */
export const SECRET_PATTERNS: readonly string[] = [
  '.env*',
  '*.env',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.keystore',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  '*credentials*.json',
  'secrets/',
  '.npmrc',
  '.netrc',
  '.pypirc',
];

const EXCLUDE_MARKER = '# Archon chat branch: never committed here (chesswin-factory#45)';
/** The chat worktree's excludes file, in its own git directory (it goes with the worktree). */
const EXCLUDES_FILE = 'chat-branch-exclude';

/** The project's copied and linked paths, anchored at the worktree root, then the secret patterns. */
export async function wipExcludedPatterns(repo: string): Promise<string[]> {
  const config = await loadWorktreeConfig(repo);
  const projectPaths = [...(config?.copyFiles ?? []), ...(config?.linkFiles ?? [])]
    .map(projectRelative)
    .filter((entry): entry is string => entry !== null)
    .map(entry => `/${escapeGlob(entry)}`);
  return [...new Set([...projectPaths, ...SECRET_PATTERNS])];
}

/** A configured path as git names it from the worktree root (`./a/../b/` is `b`), or null. */
function projectRelative(entry: string): string | null {
  const normalized = posix
    .normalize(entry.trim().replace(/\\/g, '/'))
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === '..') return null;
  return normalized.startsWith('../') ? null : normalized;
}

/** A literal path in gitignore syntax: its glob characters escaped. */
function escapeGlob(path: string): string {
  return path.replace(/[*?[\]\\!#]/g, '\\$&');
}

/** A chat worktree made ready for the agent: upstream set, WIP-excluded paths out of sight. */
export async function prepareChatWorktree(
  worktree: string,
  branch: string,
  repo: string
): Promise<void> {
  await setUpstream(worktree, branch);
  await writeWorktreeExcludes(worktree, await wipExcludedPatterns(repo));
}

/**
 * Point this worktree alone at an excludes file of its own. Per-worktree config needs
 * `extensions.worktreeConfig` (git 2.20+); setting it changes nothing for the other
 * worktrees, which have no `config.worktree`. The file is written whole and renamed into
 * place, so a reader never sees half of it.
 */
async function writeWorktreeExcludes(worktree: string, patterns: readonly string[]): Promise<void> {
  const gitDir = await runGit(worktree, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const path = join(gitDir, EXCLUDES_FILE);
  const draft = `${path}.${randomUUID()}.tmp`;
  await writeFile(draft, `${[EXCLUDE_MARKER, ...patterns].join('\n')}\n`);
  await rename(draft, path);
  await runGit(worktree, ['config', 'extensions.worktreeConfig', 'true']);
  await runGit(worktree, ['config', '--worktree', 'core.excludesFile', path]);
}

function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] ?? '';
    // A backslash makes the next character literal, as in .gitignore.
    const literal = char === '\\' ? (glob[++i] ?? '') : null;
    if (literal === null && char === '*') source += '[^/]*';
    else if (literal === null && char === '?') source += '[^/]';
    else source += (literal ?? char).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  // Case does not hide a secret: `.ENV` is as much a secret as `.env`.
  return new RegExp(`^${source}$`, 'i');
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
