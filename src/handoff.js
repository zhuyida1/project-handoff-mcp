import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { marked } from 'marked';
import { repository, resolveCommit, worktreeInfo } from './git.js';

export const runPattern = /^[RE]\d{3}$/;
const markdownLimit = 128 * 1024;
const enrollmentFile = '.project-handoff-mcp.json';

async function enrollment(root) {
  const path = resolve(root, enrollmentFile);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return false;
    const data = JSON.parse(await readFile(path, 'utf8'));
    return data.managedBy === 'project-handoff-mcp' && data.version === 1 && data.enabled === true;
  } catch {
    return false;
  }
}

function clean(value) {
  const text = value?.trim().replace(/^`([^`]+)`$/, '$1');
  return !text || /^(-|无|未记录|待补充|待分配|<[^<>]+>)$/.test(text) || text.includes('<组名>') ? null : text;
}

function fields(markdown) {
  const entries = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*>]\s+)([^:：]+)[:：]\s*(.+)$/);
    if (match) entries.push([match[1].trim(), clean(match[2])]);
  }
  return Object.fromEntries(entries);
}

function section(markdown, prefix) {
  const tokens = marked.lexer(markdown);
  const start = tokens.findIndex(token => token.type === 'heading' && token.text.replace(/^\d+\.\s*/, '').startsWith(prefix));
  if (start < 0) return [];
  const depth = tokens[start].depth;
  const end = tokens.findIndex((token, index) => index > start && token.type === 'heading' && token.depth <= depth);
  return tokens.slice(start + 1, end === -1 ? undefined : end).flatMap(token => {
    if (token.type === 'list') return token.items.map(item => item.text);
    if (token.type === 'paragraph') return [token.text];
    return [];
  }).map(value => {
    const field = value.match(/^[^:\n：]{1,48}[：:]\s*(.*)$/);
    return field && !clean(field[1]) ? null : clean(value);
  }).filter(Boolean);
}

async function readMarkdown(root, file, warnings, label = file) {
  try {
    const path = await realpath(resolve(root, file));
    const fromRoot = relative(root, path);
    if (!fromRoot || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) {
      warnings.push(`${label} 指向项目或工作区外，未读取。`);
      return '';
    }
    const info = await stat(path);
    if (!info.isFile() || info.size > markdownLimit) {
      warnings.push(`${label} 需要是小于 128 KiB 的 Markdown 文件。`);
      return '';
    }
    return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code !== 'ENOENT') warnings.push(`${label} 无法读取（${error.code ?? 'ERROR'}）。`);
    return '';
  }
}

function indexRows(markdown) {
  return marked.lexer(markdown).filter(token => token.type === 'table').flatMap(table => table.rows)
    .map(row => row.map(cell => clean(cell.text)))
    .filter(row => runPattern.test(row[0]))
    .map(([id, type, baseline, executor, status, artifact, mergedCommit, date]) => ({
      id, type, baseline, executor, status, artifact, mergedCommit, date,
    }));
}

function openRun(row) {
  const status = row.status ?? '';
  const closed = row.mergedCommit && /^(通过(?:[（(]|$)|已合并$)/.test(status);
  return !closed && !/^abandoned$/i.test(status);
}

async function listRuns(root, warnings) {
  try {
    const path = await realpath(resolve(root, 'runs'));
    if (relative(resolve(root, 'runs'), path)) {
      warnings.push('runs/ 指向其他路径，未扫描轮次目录。');
      return [];
    }
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory() && runPattern.test(entry.name)).map(entry => entry.name);
  } catch (error) {
    if (error.code !== 'ENOENT') warnings.push(`无法扫描 runs/（${error.code ?? 'ERROR'}）。`);
    return [];
  }
}

function releaseState(row, worktree, reviewCommit, approvalCommit, warnings) {
  const recordedStatus = row.status ?? '';
  if (/^abandoned$/i.test(recordedStatus)) return 'abandoned';
  if (/^(通过(?:[（(]|$)|已合并$)/.test(recordedStatus) && row.mergedCommit) return 'recorded_closed';

  const signaledReview = /^(技术通过·待审|通过(?:[（(]|$)|已合并$)/.test(recordedStatus);
  if (!reviewCommit && !approvalCommit && !signaledReview) return 'not_reviewed';

  if (!worktree || !reviewCommit || reviewCommit !== worktree.head || worktree.hasUncommittedWork) {
    warnings.push('当前工作版本没有可核对的通过记录，需要复验。');
    return 'review_required';
  }
  if (approvalCommit !== worktree.head) {
    if (approvalCommit) warnings.push('放行记录对应另一个提交。');
    return 'awaiting_approval';
  }
  return 'approved_recorded';
}

function resultSummary(markdown) {
  const record = fields(markdown);
  return {
    completed: section(markdown, '实际完成').slice(0, 10),
    evidence: section(markdown, '证据').slice(0, 10),
    next: record['下一步'] ?? null,
    knownIssues: record['已知问题'] ?? null,
    needsDecisionFrom: record['需要谁拍板'] ?? null,
    reviewRef: record['审查 commit'] ?? null,
    approvalRef: record['放行 commit'] ?? null,
  };
}

function hasResult(summary) {
  return Object.values(summary).some(value => Array.isArray(value) ? value.length > 0 : Boolean(value));
}

export async function getHandoff(root, runId) {
  if (runId !== undefined && !runPattern.test(runId)) throw new Error('轮次编号应为 R001 或 E001。');
  if (!(await enrollment(root))) {
    return {
      state: 'not_enabled',
      message: '用户尚未启用此项目的交接 MCP。运行 npm run enable -- --project "项目目录" 后再使用。',
    };
  }
  const warnings = [];
  const [context, index, log, directories] = await Promise.all([
    readMarkdown(root, 'CONTEXT.md', warnings),
    readMarkdown(root, 'runs/index.md', warnings),
    readMarkdown(root, 'runs/log.md', warnings),
    listRuns(root, warnings),
  ]);
  if (!context) warnings.push('缺少 CONTEXT.md 或内容为空。');
  if (!index) warnings.push('缺少 runs/index.md 或内容为空。');

  const contextFields = fields(context);
  const project = {
    name: clean(marked.lexer(context).find(token => token.type === 'heading' && token.depth === 1)?.text.replace(/\s+当前状态$/, '')),
    goal: contextFields['一句话目标'] ?? null,
    bestVersion: clean(contextFields['当前最好版本']?.replace(/`/g, '').replace(/^main\s*@\s*<[^<>]+>$/, '')),
    next: contextFields['下一步'] ?? null,
  };
  const rows = indexRows(index);
  const byId = new Map();
  const duplicateIds = new Set();
  for (const row of rows) {
    if (byId.has(row.id)) duplicateIds.add(row.id);
    byId.set(row.id, row);
  }
  for (const id of directories) {
    if (!byId.has(id)) {
      byId.set(id, { id, status: null });
      warnings.push(`${id} 有目录，尚未在 runs/index.md 登记。`);
    }
  }
  for (const id of duplicateIds) warnings.push(`${id} 在 runs/index.md 有重复记录。`);

  const candidates = [...byId.values()].filter(row => openRun(row) || duplicateIds.has(row.id)).sort((a, b) => a.id.localeCompare(b.id));
  const recentLightRuns = marked.lexer(log).filter(token => token.type === 'table').flatMap(table => table.rows)
    .map(row => row.map(cell => clean(cell.text)))
    .filter(([date]) => /^\d{4}-\d{2}-\d{2}$/.test(date)).slice(-3);
  const response = { project, candidates, recentLightRuns, warnings };
  if (!runId && candidates.length > 1) return { ...response, state: 'choose_run' };
  const id = runId ?? candidates[0]?.id;
  if (!id) return { ...response, state: warnings.length ? 'needs_attention' : 'no_active_run' };
  const row = byId.get(id);
  if (!row) return { ...response, state: 'run_not_found', requestedRun: id };
  if (duplicateIds.has(id)) return { ...response, state: 'needs_attention', requestedRun: id };

  const fromRoot = `runs/${id}`;
  const assignment = await readMarkdown(root, `${fromRoot}/assignment.md`, warnings);
  const assignmentFields = fields(assignment);
  const repo = await repository(root);
  const branchHint = assignmentFields['分支'];
  const prefix = id.startsWith('E') ? 'exp' : 'run';
  const matching = (repo?.worktrees ?? []).filter(({ branch }) => branch === `${prefix}/${id}` || branch.startsWith(`${prefix}/${id}-`));
  const worktrees = branchHint ? (repo?.worktrees ?? []).filter(({ branch }) => branch === branchHint) : matching;
  const worktree = worktrees.length === 1 ? await worktreeInfo(repo, worktrees[0], id) : null;

  if (worktrees.length > 1) warnings.push(`${id} 对应多个工作区。请在 assignment.md 写明分支。`);
  else if (!worktree && openRun(row)) warnings.push(repo ? `${id} 暂无可核对的 Git 工作区。` : '未能读取此项目根目录的 Git 仓库。');

  const effectiveAssignment = assignment || (worktree ? await readMarkdown(worktree.path, `${fromRoot}/assignment.md`, warnings, `工作区 ${fromRoot}/assignment.md`) : '');
  const scope = fields(effectiveAssignment);
  const acceptance = section(effectiveAssignment, '验收标准').slice(0, 10);
  if (!acceptance.length && id.startsWith('R') && openRun(row)) warnings.push(`${id} 缺少可用的验收标准。`);
  if (!scope['允许修改'] && id.startsWith('R') && openRun(row)) warnings.push(`${id} 缺少明确的修改范围。`);

  const [rootResult, worktreeResult] = await Promise.all([
    readMarkdown(root, `${fromRoot}/result.md`, warnings),
    worktree && relative(root, worktree.path)
      ? readMarkdown(worktree.path, `${fromRoot}/result.md`, warnings, `工作区 ${fromRoot}/result.md`) : '',
  ]);
  const rootSummary = resultSummary(rootResult);
  const worktreeSummary = resultSummary(worktreeResult);
  const worktreeHasResult = hasResult(worktreeSummary);
  const conflictingResults = worktreeHasResult && hasResult(rootSummary)
    && JSON.stringify(rootSummary) !== JSON.stringify(worktreeSummary);
  if (conflictingResults) warnings.push('项目根目录和轮次工作区各有一份不同的 result.md，需要确认采用哪份。');
  const useWorktreeResult = worktreeHasResult || Boolean(worktreeResult && !rootResult);
  const result = useWorktreeResult ? worktreeSummary : rootSummary;

  const baselineRef = scope['基线'] ?? row.baseline ?? null;
  const [baselineCommit, reviewCommit, approvalCommit] = await Promise.all([
    repo ? resolveCommit(root, baselineRef) : null,
    repo ? resolveCommit(root, result.reviewRef) : null,
    repo ? resolveCommit(root, result.approvalRef) : null,
  ]);
  if (baselineRef === 'main') warnings.push('基线只记了 main。补写开工时的 commit 可确定当时版本。');
  if (result.reviewRef && !reviewCommit) warnings.push('审查 commit 无法解析，需记录可以在 Git 中核对的提交。');
  if (result.approvalRef && !approvalCommit) warnings.push('放行 commit 无法解析，需记录可以在 Git 中核对的提交。');
  const release = conflictingResults ? 'review_required' : releaseState(row, worktree, reviewCommit, approvalCommit, warnings);
  if (worktree?.hasUncommittedWork) warnings.push('工作区有未提交改动，接手前先查看这些改动。');

  return {
    ...response,
    state: warnings.length ? 'needs_attention' : 'run_selected',
    run: {
      ...row, baselineRef, baselineCommit, task: section(effectiveAssignment, '任务')[0] ?? null,
      allowedPaths: scope['允许修改'] ?? null, acceptance, worktree, release, reviewCommit, approvalCommit,
      result, resultSource: useWorktreeResult ? 'worktree' : rootResult ? 'project' : null,
      conflictingResult: conflictingResults ? rootSummary : null,
    },
  };
}
