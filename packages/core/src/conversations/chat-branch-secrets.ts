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
import { rename, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { createLogger } from '@archon/paths';
import { loadWorktreeConfig } from '../workflows/worktree-setup';
import { runGit, setUpstream, tryGit } from './chat-branch-git';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversations.chat-branch-secrets');
  return cachedLog;
}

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

/**
 * The project's copied and linked paths, anchored at the worktree root, then the secret
 * patterns. A copied directory is listed by the files it copies (the base tree's untracked
 * files under it), not as a whole: a new file the agent writes there is work like any other.
 * A linked path is one symlink in the worktree, so it stays whole.
 */
export async function wipExcludedPatterns(repo: string): Promise<string[]> {
  const config = await loadWorktreeConfig(repo);
  const copied = await Promise.all(
    relativeEntries(config?.copyFiles).map(entry => copiedFiles(repo, entry))
  );
  const projectPaths = [...copied.flat(), ...relativeEntries(config?.linkFiles)].map(
    entry => `/${escapeGlob(entry)}`
  );
  return [...new Set([...projectPaths, ...SECRET_PATTERNS])];
}

function relativeEntries(entries: readonly string[] | undefined): string[] {
  return (entries ?? []).map(projectRelative).filter((entry): entry is string => entry !== null);
}

/** What copying `entry` puts into a worktree: the entry itself, or a directory's untracked files. */
async function copiedFiles(repo: string, entry: string): Promise<string[]> {
  const info = await stat(join(repo, entry)).catch(() => null);
  if (info === null || !info.isDirectory()) return [entry];
  // A directory the project ignores (node_modules) stays whole: nothing under it can be
  // staged anyway, and listing it can mean hundreds of thousands of files.
  if ((await tryGit(repo, ['check-ignore', '-q', '--', entry])).ok) return [entry];
  try {
    const listed = await tryGit(repo, ['ls-files', '-z', '--others', '--', `:(literal)${entry}`]);
    if (!listed.ok) throw new Error(listed.stderr);
    return listed.stdout.split('\0').filter(path => path.length > 0);
  } catch (error) {
    // Never fail a chat over this: the whole directory is the safe side.
    getLog().warn({ err: error, entry }, 'chat_branch.copied_dir_listing_failed');
    return [entry];
  }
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
 * `extensions.worktreeConfig` (git 2.20+), turned on only after `core.bare` and
 * `core.worktree` have moved out of the common config (`enableWorktreeConfig`). The file is
 * written whole and renamed into place, so a reader never sees half of it.
 */
async function writeWorktreeExcludes(worktree: string, patterns: readonly string[]): Promise<void> {
  const gitDir = await runGit(worktree, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const path = join(gitDir, EXCLUDES_FILE);
  const draft = `${path}.${randomUUID()}.tmp`;
  await writeFile(draft, `${[EXCLUDE_MARKER, ...patterns].join('\n')}\n`);
  await rename(draft, path);
  await enableWorktreeConfig(worktree);
  await runGit(worktree, ['config', '--worktree', 'core.excludesFile', path]);
}

/** Settings git-config(1) says must leave the common config once worktreeConfig is on. */
const MAIN_WORKTREE_KEYS = ['core.bare', 'core.worktree'] as const;

/**
 * Turn on `extensions.worktreeConfig`. With it on, git applies `core.bare` and
 * `core.worktree` from the common config to every worktree: a bare repository's
 * `core.bare = true` then stops all of its linked worktrees ("must be run in a work tree").
 * So, as git-config(1) prescribes, each is first moved, value untouched, to the main
 * worktree's `config.worktree`; one already set there wins and the common copy just goes.
 * Runs every time: it also repairs a repository where the extension was turned on before.
 */
async function enableWorktreeConfig(worktree: string): Promise<void> {
  const commonDir = await runGit(worktree, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  const common = join(commonDir, 'config');
  const main = join(commonDir, 'config.worktree');
  for (const key of MAIN_WORKTREE_KEYS) {
    const value = await tryGit(worktree, ['config', '--file', common, '--get', key]);
    if (!value.ok) continue;
    const inMain = await tryGit(worktree, ['config', '--file', main, '--get', key]);
    if (!inMain.ok) await runGit(worktree, ['config', '--file', main, key, value.stdout]);
    // A concurrent chat may have moved it already: a key that is gone is the goal.
    await tryGit(worktree, ['config', '--file', common, '--unset', key]);
  }
  await runGit(worktree, ['config', 'extensions.worktreeConfig', 'true']);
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

/**
 * Files git ignores in `worktree` that are not among the WIP-excluded paths: build output,
 * logs, notes. Not work git would commit, but work all the same, which removing the
 * worktree would lose.
 */
export async function ignoredWorkPaths(worktree: string, repo: string): Promise<string[]> {
  const patterns = await wipExcludedPatterns(repo);
  const listed = await runGit(worktree, [
    'ls-files',
    '-z',
    '--others',
    '--ignored',
    '--exclude-standard',
  ]);
  const ignored = listed
    .split('\0')
    .map(path => path.replace(/\/+$/, ''))
    .filter(path => path.length > 0);
  const excluded = new Set(wipExcludedPaths(ignored, patterns));
  return ignored.filter(path => !excluded.has(path));
}

/** The staged paths the WIP commit must not carry. */
export function wipExcludedPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  return paths.filter(path => patterns.some(pattern => matchesPattern(path, pattern)));
}
