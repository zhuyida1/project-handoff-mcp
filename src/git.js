import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function git(cwd, ...args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CONFIG.*)$/i.test(key)) delete env[key];
  }
  try {
    const { stdout } = await exec('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args,
    ], { cwd, env, encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

async function physicalPath(path) {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

function samePath(left, right) {
  return left !== null && right !== null && relative(left, right) === '';
}

export async function repository(root) {
  const [top, common, listing] = await Promise.all([
    git(root, 'rev-parse', '--show-toplevel'),
    git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(root, 'worktree', 'list', '--porcelain', '-z'),
  ]);
  if (!top || !common || listing === null) return null;
  if (!samePath(await physicalPath(top.trim()), root)) return null;
  const commonDir = await physicalPath(common.trim());
  if (!commonDir) return null;

  const worktrees = [];
  for (const record of listing.split('\0\0')) {
    const fields = record.split('\0');
    const path = fields.find(field => field.startsWith('worktree '))?.slice(9);
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice(18);
    const unavailable = fields.some(field => field === 'bare' || field.startsWith('prunable'));
    if (path && isAbsolute(path) && branch && !unavailable) worktrees.push({ path, branch });
  }
  return { commonDir, worktrees };
}

export async function worktreeInfo(repo, worktree, runId) {
  const path = await physicalPath(worktree.path);
  if (!path) return null;
  const [top, common, branch, headBefore] = await Promise.all([
    git(path, 'rev-parse', '--show-toplevel'),
    git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(path, 'symbolic-ref', '--short', 'HEAD'),
    git(path, 'rev-parse', '--verify', 'HEAD'),
  ]);
  if (!top || !common || branch?.trim() !== worktree.branch || !headBefore) return null;
  if (!samePath(await physicalPath(top.trim()), path)) return null;
  if (!samePath(await physicalPath(common.trim()), repo.commonDir)) return null;

  const changes = await git(path, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
  const headAfter = await git(path, 'rev-parse', '--verify', 'HEAD');
  if (changes === null || headBefore !== headAfter) return null;

  const changedPaths = changes.split('\0').filter(Boolean).map(row => row.slice(3));
  const bookkeeping = new Set(['CONTEXT.md', 'runs/index.md', `runs/${runId}/result.md`]);
  return {
    path,
    branch: worktree.branch,
    head: headAfter.trim(),
    dirty: changedPaths.length > 0,
    hasUncommittedWork: changedPaths.some(file => !bookkeeping.has(file)),
    changedPaths: changedPaths.slice(0, 10),
    changedPathCount: changedPaths.length,
  };
}

export async function resolveCommit(root, value) {
  if (!value || !/^[0-9a-f]{7,64}$/i.test(value)) return null;
  const commit = await git(root, 'rev-parse', '--verify', '--end-of-options', `${value}^{commit}`);
  if (!commit?.trim().startsWith(value.toLowerCase())) return null;
  return commit?.trim() || null;
}
