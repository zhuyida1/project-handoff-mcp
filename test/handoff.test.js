import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getHandoff } from '../src/handoff.js';

const context = '# 示例视频 当前状态\n\n> 一句话目标：交付字幕版\n> 下一步：校对字幕\n';
const table = '| Run | 类型 | 基线 | 执行者 | 结论 | 产物 | commit | 日期 |\n|---|---|---|---|---|---|---|---|\n';
const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
const projectScript = fileURLToPath(new URL('../scripts/project.js', import.meta.url));

async function put(root, file, content) {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Handoff Test', '-c', 'user.email=handoff-test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function fixture(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'project-handoff-test-')));
  if (!process.env.HANDOFF_KEEP_TEST_FIXTURES) {
    t.after(() => rm(path, { recursive: true, force: true, maxRetries: 3 }));
  }
  const root = join(path, '项目 with spaces');
  await put(root, 'CONTEXT.md', context);
  await put(root, 'runs/index.md', table);
  await put(root, '.project-handoff-mcp.json', JSON.stringify({ managedBy: 'project-handoff-mcp', version: 1, enabled: true }));
  return { path, root };
}

async function runFixture(t, status = 'writing') {
  const { path, root } = await fixture(t);
  await put(root, 'src/video.txt', '字幕 v1');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'Add project baseline');
  const baseline = git(root, 'rev-parse', 'HEAD');
  await put(root, 'runs/index.md', table + `| R012 | full | ${baseline} | editor | ${status} | - | - | 2026-01-01 |\n`);
  await put(root, 'runs/R012/assignment.md', `# 字幕\n\n- 分支：\`run/R012-editor\`\n- 基线：${baseline}\n\n## 任务\n校对字幕\n\n## 写权\n- 允许修改：src/video.txt\n\n## 验收标准\n1. 视频包含两条字幕\n`);
  await put(root, 'runs/R012/result.md', '## 0. 元数据\n\n- 耗时：<分钟>\n\n## 3. 证据\n\n- 关键命令：<脱敏后的命令>\n\n## 5. 交接与遗留\n\n- 下一步：\n');
  git(root, 'add', 'runs');
  git(root, 'commit', '-qm', 'Record R012');
  const worktree = join(path, '字幕 worktree');
  git(root, 'worktree', 'add', '-q', '-b', 'run/R012-editor', worktree);
  return { root, worktree, baseline };
}

test('MCP lists the read-only tool, returns both open runs, and accepts a chosen run', async t => {
  const { root } = await fixture(t);
  await put(root, 'runs/index.md', table + '| R012 | full | - | editor | writing | - | - | 2026-01-01 |\n| E002 | exp | - | - | WIP | - | - | 2026-01-01 |\n');
  const client = new Client({ name: 'handoff-test', version: '0.1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath, '--project', root] });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'get_handoff');
    assert.equal(tools[0].annotations.readOnlyHint, true);

    const result = await client.callTool({ name: 'get_handoff', arguments: {} });
    assert.equal(result.structuredContent.state, 'choose_run');
    assert.equal(result.structuredContent.project.next, '校对字幕');
    assert.deepEqual(result.structuredContent.candidates.map(run => run.id), ['E002', 'R012']);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    const chosen = await client.callTool({ name: 'get_handoff', arguments: { runId: 'E002' } });
    assert.equal(chosen.structuredContent.run.id, 'E002');
    const unknown = await client.callTool({ name: 'get_handoff', arguments: { runId: 'R999' } });
    assert.equal(unknown.structuredContent.state, 'run_not_found');
    const invalid = await client.callTool({ name: 'get_handoff', arguments: { runId: '../' } });
    assert.equal(invalid.isError, true);
  } finally {
    await client.close();
  }
});

test('an interrupted run uses its worktree and shows uncommitted work', async t => {
  const { root, worktree, baseline } = await runFixture(t);
  await put(worktree, 'src/video.txt', '字幕 v2');
  await put(worktree, 'runs/R012/result.md', '## 3. 证据\n\n- 实测结果：已校对 1 条字幕\n\n## 5. 交接与遗留\n\n- 下一步：校对第 2 条\n');
  const response = await getHandoff(root);
  assert.equal(response.state, 'needs_attention');
  assert.equal(response.run.baselineCommit, baseline);
  assert.equal(response.run.worktree.branch, 'run/R012-editor');
  assert.equal(response.run.worktree.hasUncommittedWork, true);
  assert.ok(response.run.worktree.changedPaths.includes('src/video.txt'));
  assert.deepEqual(response.run.acceptance, ['视频包含两条字幕']);
  assert.equal(response.run.allowedPaths, 'src/video.txt');
  assert.equal(response.run.resultSource, 'worktree');
  assert.equal(response.run.result.next, '校对第 2 条');
  assert.equal(response.run.conflictingResult, null);
  assert.ok(git(worktree, 'status', '--porcelain').includes('src/video.txt'));
});

test('review and approval are distinct and bound to the working version', async t => {
  const { root, worktree } = await runFixture(t, '技术通过·待审');
  const reviewed = git(worktree, 'rev-parse', 'HEAD');
  await put(worktree, 'runs/R012/result.md', `## 0. 元数据\n\n- 审查 commit：${reviewed}\n`);
  assert.equal((await getHandoff(root)).run.release, 'awaiting_approval');
  await put(worktree, 'runs/R012/result.md', `## 0. 元数据\n\n- 审查 commit：${reviewed}\n- 放行 commit：${reviewed}\n`);
  assert.equal((await getHandoff(root)).run.release, 'approved_recorded');
  await put(worktree, 'src/video.txt', '审后改版');
  assert.equal((await getHandoff(root)).run.release, 'review_required');
  git(worktree, 'add', 'src/video.txt');
  git(worktree, 'commit', '-qm', 'Revise after review');
  const response = await getHandoff(root);
  assert.equal(response.run.reviewCommit, reviewed);
  assert.notEqual(response.run.worktree.head, reviewed);
  assert.equal(response.run.release, 'review_required');
});

test('conflicting handoff notes and duplicate run records require human attention', async t => {
  const { root, worktree } = await runFixture(t);
  await put(root, 'runs/R012/result.md', '- 下一步：继续横版\n');
  await put(worktree, 'runs/R012/result.md', '- 下一步：继续竖版\n');
  let response = await getHandoff(root);
  assert.equal(response.state, 'needs_attention');
  assert.equal(response.run.conflictingResult.next, '继续横版');
  assert.equal(response.run.release, 'review_required');

  await put(root, 'runs/index.md', table + '| R012 | full | - | - | writing | - | - | - |\n| R012 | full | - | - | WIP | - | - | - |\n');
  response = await getHandoff(root, 'R012');
  assert.equal(response.state, 'needs_attention');
  assert.equal(response.run, undefined);
});

test('project setup works in a new directory and preserves existing notes on rerun', async t => {
  const { path } = await fixture(t);
  const project = join(path, '另一个 项目');
  await mkdir(project);
  const run = command => execFileSync(process.execPath, [projectScript, command, '--project', project], { encoding: 'utf8' });
  assert.match(run('init'), /已创建 CONTEXT\.md/);
  assert.match(await readFile(join(project, 'runs', 'index.md'), 'utf8'), /\| Run \| 类型 \|/);
  await put(project, 'CONTEXT.md', context);
  assert.match(run('init'), /已存在 CONTEXT\.md/);
  assert.equal(await readFile(join(project, 'CONTEXT.md'), 'utf8'), context);
  assert.match(run('check'), /用户尚未启用此项目/);
  const beforeOptIn = await getHandoff(project);
  assert.equal(beforeOptIn.state, 'not_enabled');
  assert.deepEqual(Object.keys(beforeOptIn).sort(), ['message', 'state']);
  assert.match(run('enable'), /已启用项目交接 MCP/);
  assert.match(run('check'), /MCP 连接成功 · 示例视频[\s\S]*下一步：校对字幕/);
  assert.match(run('disable'), /已停用项目交接 MCP/);
  const afterOptOut = await getHandoff(project);
  assert.equal(afterOptOut.state, 'not_enabled');
  assert.deepEqual(Object.keys(afterOptOut).sort(), ['message', 'state']);
});

test('unregistered projects return no project content', async t => {
  const { root } = await fixture(t);
  await put(root, '.project-handoff-mcp.json', JSON.stringify({ managedBy: 'project-handoff-mcp', version: 1, enabled: false }));
  const response = await getHandoff(root);
  assert.equal(response.state, 'not_enabled');
  assert.deepEqual(Object.keys(response).sort(), ['message', 'state']);
});
