# 项目交接 MCP

用户明确启用项目后，在新聊天里说「上次做到哪了」或「接着做」。`get_handoff` 会从该项目读取轮次、修改范围、验收标准、Git 工作区和下一步。两个轮次同时开放时，它会列出候选；工具也可以按 `runId`（例如 `R012`）查询单轮。

## 先试跑

准备 Node.js 22 或更新版本和 Git。下面的命令可在 Windows PowerShell、macOS 和 Linux 终端运行。

```sh
git clone https://github.com/zhuyida1/project-handoff-mcp.git
cd project-handoff-mcp
npm ci
npm run demo
```

演示会启动真实 MCP 服务并读取一个已显式启用交接管理的字幕示例项目。看到 `MCP 连接成功 · 字幕校对演示` 和下一步，就可以接入自己的项目。若 PowerShell 拦截 `npm.ps1`，把 `npm` 写成 `npm.cmd`。

## 接入自己的项目

在本仓库目录里运行下面的命令，把路径换成自己的项目目录。Windows 可用 `D:/我的项目` 这样的路径。

```sh
npm run init -- --project "/absolute/path/to/my-project"
npm run enable -- --project "/absolute/path/to/my-project"
npm run check -- --project "/absolute/path/to/my-project"
```

运行 `enable` 才代表用户明确选择由这个 MCP 管理该项目。它只创建 `.project-handoff-mcp.json` 开关。`init` 只补建缺失的 `CONTEXT.md`、`runs/index.md` 和 `runs/log.md`，不会自行启用管理。已有模板的项目可以直接运行 `enable`。新项目先在 `CONTEXT.md` 填目标和下一步，有正式轮次时再按下面的文件规则记录；目前读取的是这套 Markdown 约定。

用户也可以直接对 AI 说「我决定由 Project Handoff MCP 管理这个项目」，再由 AI 执行 `enable`。仅仅说「继续」或「看进度」不会启用一个未登记的项目。

停止使用时运行 `npm run disable -- --project "/absolute/path/to/my-project"`。被停用的项目即使 MCP 客户端误调用工具，也只会收到未启用提示，不会返回项目内容。

## 在 AI 聊天里使用

下面把两个路径换成自己的绝对路径。第一个指向本仓库的 `src/server.js`，第二个指向你要读取的项目目录。客户端注册一次后，打开或重启相应聊天。

**Codex CLI**

```sh
codex mcp add project-handoff -- node "/absolute/path/to/project-handoff-mcp/src/server.js" --project "/absolute/path/to/my-project"
```

**Claude Code**（在要接手的项目目录里运行）

```sh
claude mcp add --transport stdio project-handoff -- node "/absolute/path/to/project-handoff-mcp/src/server.js" --project "/absolute/path/to/my-project"
```

在该项目的 AI 指令文件，例如 `AGENTS.md` 或 `CLAUDE.md`，加上下面的规则。普通新任务不会读取交接信息，同一任务也不会重复读取。

> 仅当用户明确同意由 Project Handoff MCP 管理本项目，且 `.project-handoff-mcp.json` 标明已启用时，才可调用 `get_handoff`。只在用户要求查看进度或接续旧任务时调用一次。有多个候选时，先问接哪一轮。独立的新任务和同一任务的后续回合不要调用。用户只说「继续」不足以启用一个未登记的项目。

## 读取规则

- `CONTEXT.md` 提供项目目标、当前最好版本和下一步。`runs/index.md` 提供轮次列表。轻量流程的最近三条记录来自 `runs/log.md`。
- `runs/Rxxx/assignment.md` 提供任务、允许修改的路径和验收标准。建议基线和审查都记录具体 commit。`main` 只能作为历史记录里的分支名，无法确定开工时的版本。
- 轮次工作区来自 Git 已登记的 worktree。工具先按 assignment 里的分支定位，缺少分支字段时按 `run/R012-…` 或 `exp/E012-…` 匹配。如果 Git 工作区有未提交改动，结果会列出前十个路径。
- `result.md` 提供已完成、证据和下一步。根目录与轮次工作区有两份不同的有效记录时，需要人工确认。证据字段展示记录里的文本，实际产物仍需查看。
- 可在 `result.md` 的元数据内追加 `- 审查 commit：` 和 `- 放行 commit：`，在冒号后填入各自实际确认的 Git 提交哈希。只有审查提交匹配当前工作版本，且没有影响本轮的未提交改动时，才会显示待放行或放行已记录。放行状态反映项目记录，审批身份由项目参与者确认。

这是本地只读 stdio 服务。每个实例在启动时绑定一个项目，读取该项目和对应的 Git worktree，无需 GitHub 凭据或网络服务。

## 验证

```sh
npm test
```

测试覆盖项目初始化和重复执行、MCP 握手和工具调用、多个开放轮次、中断后保留的改动，以及审查后更新了提交的情况。测试使用临时 Git 仓库和 worktree。
