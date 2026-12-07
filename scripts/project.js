import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const usage = '用法：npm run demo，或 npm run init/check -- --project "项目目录"';
const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const demo = fileURLToPath(new URL('../examples/demo/', import.meta.url));

async function initialize(project) {
  const runs = join(project, 'runs');
  await mkdir(runs, { recursive: true });
  if (relative(runs, await realpath(runs))) throw new Error('runs/ 指向其他路径，请选择实际的项目目录。');

  const files = {
    'CONTEXT.md': `# ${basename(project).replace(/[\r\n]/g, ' ')} 当前状态\n\n> 一句话目标：\n> 当前最好版本：\n> 下一步：\n`,
    'runs/index.md': '# 轮次总表\n\n| Run | 类型 | 基线 | 执行者 | 结论 | 产物 | commit | 日期 |\n|---|---|---|---|---|---|---|---|\n',
    'runs/log.md': '# 轻量流程记录\n\n| 日期 | 改了什么 | 为什么 | 结论 |\n|---|---|---|---|\n',
  };
  for (const [path, content] of Object.entries(files)) {
    try {
      await writeFile(join(project, path), content, { flag: 'wx' });
      console.log(`已创建 ${path}`);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      console.log(`已存在 ${path}`);
    }
  }
  console.log('在 CONTEXT.md 写下目标和下一步，然后运行连接自检。');
}

async function check(project) {
  const client = new Client({ name: 'project-handoff-cli', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [server, '--project', project] });
  try {
    await client.connect(transport, { timeout: 15000 });
    const result = await client.callTool({ name: 'get_handoff', arguments: {} }, undefined, { timeout: 30000 });
    if (result.isError || !result.structuredContent) {
      throw new Error(result.content?.find(item => item.type === 'text')?.text ?? 'get_handoff 调用失败。');
    }
    const { project: preview, run, candidates, warnings } = result.structuredContent;
    console.log(`MCP 连接成功 · ${preview.name ?? basename(project)}`);
    if (preview.goal) console.log(`目标：${preview.goal}`);
    console.log(`下一步：${run?.result.next ?? preview.next ?? '待填写'}`);
    if (run) console.log(`当前轮次：${run.id}`);
    else if (candidates.length) console.log(`候选轮次：${candidates.map(item => item.id).join('、')}`);
    for (const warning of warnings) console.log(`待确认：${warning}`);
  } finally {
    await client.close();
  }
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: { project: { type: 'string' } } });
  if (mode === 'demo' && !values.project) return check(demo);
  if (!values.project || !['init', 'check'].includes(mode)) throw new Error(usage);

  const project = await realpath(values.project);
  if (!(await stat(project)).isDirectory()) throw new Error('请指定已存在的项目目录。');
  if (mode === 'init') return initialize(project);
  return check(project);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
