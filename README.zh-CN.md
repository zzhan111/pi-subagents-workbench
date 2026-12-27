# pi-subagents-workbench

这是 [pi-subagents](https://github.com/nicobailon/pi-subagents)（作者 Nico Bailon，MIT 许可）的分支，基于上游 **v0.91.0**。上游的功能全部保留；工作台默认关闭，在会话里输入 `/workbench` 才打开。

工作台最早是 zzhan111 在 pi-subagents 0.68 上写的补丁，这个分支把它移植到了 0.91。上游后来已经做了的部分，直接用上游的实现。

## 工作台加了什么

- **`/workbench`**：不用重载，把当前 Pi 会话切到 Herdr 原生工作台。之后新开的子代理各占一个 Herdr 窗格；已经在跑的照常跑完。
- **`workbench_finish` 工具和 `/workbench-finish` 命令**：根任务完成时，父代理等自己的子代理、定时任务和监督提问都结束，关掉自己开的窗格，再问用户保留还是关闭工作台模式。
- **原生宿主**（`native-host/`）：每个子代理是一个真正的交互式 Pi 会话，跑在自己的 Herdr 窗格里（先右分屏，再排成网格）。每个窗格、终端、进程都记录归属，清理时只关自己开的那个窗格。宿主固定用 Pi SDK 1.12.0。
- **工作台里按模型走各自的命令行**：`deepseek/*` 走 DeepSeek Harness（`dsh`），`openai-codex/*` 走 Codex，`cursor/*` 走 Cursor Agent，每个都带一条回到父代理的 MCP 监督通道，`contact_supervisor` 能用。
- **窗格里就是各个程序自己的界面**：Claude Code 和 Codex 子代理在窗格里打开自己平时的完整界面，不再是打印出来的记录。最后的回答、监督提问、停止、超时、收窗格照旧归父代理管，见下面「Claude Code 和 Codex 的窗格」。
- **DeepSeek 适配器**：`deepseek-dsh` 和 `deepseek-dsh-writer`，安全配置和上游的 Codex、Cursor、Claude Code 放在一起。
- **Claude Code 路由**：Anthropic 官方模型走 Claude Code 命令行（登录归它管），Pi 的工具计划会翻译成 Claude Code 的工具。工作台外也这样（见下面「和上游不同的行为」）。
- **本地子代理后端接口**：`PI_SUBAGENT_LOCAL_BACKEND_MODULE` 指定一个可信的后端模块，接口从 `pi-subagents/local-child-backend` 导出，见 [docs/local-child-backend.md](docs/local-child-backend.md)。
- **工作流模型多样性**：`runs.all(items, { modelDiversity })` 让并行的子代理分到不同模型上。
- **Cursor 模型检查**：给 Cursor Agent 传 `--model` 前，先确认 `cursor-agent models` 里有这个模型，因为 Pi 和 Cursor 的模型名不一样。

## Claude Code 和 Codex 的窗格

在工作台里，这两种子代理直接在窗格的终端上跑自己的完整界面，可以看、可以翻、可以打断，也可以打字插话。DeepSeek 和 Cursor 还是原来的样子：工作台把它们的事件流打印成记录；它们的完整界面没有试过。

**怎么知道做完了。** 宿主从不读屏幕。Claude Code 用只对这一次运行生效的钩子报告，Codex 看它自己的会话文件。一轮结束后，回答在屏幕上停 2.5 秒，然后宿主关掉程序、收起窗格。这段时间里或一轮结束前你插了话，就接着跑，父代理拿到的是后来的回答。你打断的那一轮会等你五分钟，没有下一句就算失败。你自己退出程序也算失败。

**和原来的 print / exec 方式一样的地方。**

- 工具、权限模式、沙箱、MCP 服务、读哪些设置、模型和思考强度，都来自同一份启动参数。完整界面里没有对应写法的参数，就不开完整界面。
- 不会有人被问权限。Claude Code 保持启动时的模式，另有一个钩子拒绝所有权限询问，你在窗格里换了模式也一样。Codex 关掉审批，在同一个沙箱里跑。
- 不读你的 Codex 配置和规则，两个程序都不留会话记录。Codex 用 `~/.codex/tmp` 下这次运行专用的目录，里面链接到你的登录、`AGENTS.md` 和 skills，跑完就删。
- 监督服务没连上的运行算失败。

**什么时候还是打印记录。** 如果完整界面一打开就会先问你问题，或者保不住某条限制，就照原来的 print / exec 方式跑，窗格里用一行说明原因：

- Claude Code 没做完首次设置，没信任过这个目录，没同意过用 `ANTHROPIC_API_KEY`，关掉了钩子或被管理员设置限制了钩子，或者你的设置里有 `Stop` 钩子。
- Codex 没有文件登录（`auth.json`），设了 `CODEX_API_KEY`，或者项目里有自己的 `.codex` 目录。
- 任务超过 100 KB，或者程序启动了但 60 秒内没接下任务。这时还没有开始任何一轮，所以不会跑两遍。如果这段时间里程序什么都没报告，就直接算失败，因为它可能已经开始了。

启动 Pi 前设 `PI_NATIVE_CLI_INTERFACE=transcript`，就一直用打印记录。

**不一样的地方。**

- 任务内容是程序的命令行参数，子代理运行期间，同一台机器上的其他用户能在进程列表里看到它。print / exec 方式是从标准输入读的。给子代理的指令仍放在私有文件里。
- Codex 的完整界面多几个管理自己线程列表的工具。能开新线程、建 worktree 的已关掉，剩下的只看得到这次运行的专用目录。
- 完整界面的运行日志是逐步的纯文本，不是程序的 JSON 事件。回执里记 `paneInterface: "full"`。
- Claude Code 插件带的 `Stop` 钩子事先看不出来。启用了插件时，回答会多停到 8 秒，让这种钩子有机会接着跑。

## 上游已经做了的部分

原补丁里这些部分换成了上游 0.91 的实现：Herdr 窗格分配锁（上游挪到了 `placement-host.ts`，分支保留原补丁的 120 秒超时）、Claude Code 的模型和思考强度参数（上游的 `overrideArgs`）、关闭前执行完子代理的斜杠命令（上游的 `finishCommands`）、外部命令行的代码内安全配置（上游的 `EXTERNAL_CLI_ADAPTER_SAFETY`，分支只加了 DeepSeek 和路由版 Claude、Cursor 的监督变体）、本机窗格（上游已有 `machine: "local"`，工作台的原生宿主是另一条路，在窗格里跑交互式 Pi 会话）。工作台的系统提示改成了结构化的系统提示分节，和上游的活动任务分节一样。

## 去掉的部分

- 用大模型判断「子代理是否完成」的仲裁器，以及运行器子代理为它保留的模型服务。上游 0.91 已经删掉这个仲裁器。
- 把宿主的内置工具列表（`hostAvailableBuiltins`）传进工具计划。上游 0.91 删掉了这个字段。

## 和上游不同的行为

- Anthropic 子代理走 Claude Code 命令行，不走 Pi，工作台外也是。设 `PI_SUBAGENTS_CLAUDE_CLI_ROUTE=0` 可以让它们在工作台外照旧走 Pi；上游的测试环境就这样设，因为那些测试测的是 Pi 这条路。带 Fast 的请求无论如何都走 Pi，所以上游对非 Responses 模型的拒绝照常生效。
- Codex 和 Cursor 的解析器忽略结束事件之后的生命周期事件；结束后再来的错误仍然算失败。
- **Cursor 会自动信任工作目录。** Cursor Agent 启动时带 `--trust`，每次运行都直接信任工作目录、不再询问，包括你从没在 Cursor 里信任过的目录。回执里如实记为 `workspaceTrust: "explicit-per-run"`（上游不带 `--trust`，记为 `"existing-required"`）。
- 本机命令行的预检最长等 15 秒（上游是 5 秒），因为真实的命令行启动慢。
- Herdr 进程信息里没有 `argv0` 时，用 `argv[0]` 认进程（Herdr 0.9.1 只给 `argv`）。有 `argv0` 时以它为准，和上游一致。原补丁还会拒绝 `argv[0]` 和 `argv0` 不一致的进程，这和上游「`argv` 可能以包装程序开头」的情况冲突，所以分支按上游处理。
- 分配 Herdr 窗格时，pi 的数据目录（`~/.pi/agent`）和其中的 `pi-subagents` 只要归你所有、组和其他人写不了就行，所以默认的 755 也能用。上游要求两者都是 700。放锁文件的目录仍是 700，分支不会改任何目录的权限。
- 设置了 `enableSlashCommands: false` 时，`/workbench` 和 `/workbench-finish` 也不注册；`workbench_finish` 工具照常注册。

## 安装

从 GitHub 安装，再在 Pi 拉下来的目录里装原生宿主固定的 SDK。先卸掉上游的 `pi-subagents`，两者注册的是同一批工具。

```bash
pi remove npm:pi-subagents        # 只在装过上游 pi-subagents 时需要
pi install git:github.com/zzhan111/pi-subagents-workbench
# 工作台的原生宿主需要固定版本的 Pi SDK：
cd ~/.pi/agent/git/github.com/zzhan111/pi-subagents-workbench
npm ci --ignore-scripts --prefix native-host
```

每次用 `pi update` 更新这个包之后，都要再跑一遍最后那条 `npm ci`：Pi 更新时会清空这个目录里额外装的东西。

然后 `/reload`（或重启 Pi），在 Herdr 终端里运行 `/workbench`。如果设了 `PI_CODING_AGENT_DIR`，Pi 拉下来的目录在那个目录下，而不是 `~/.pi/agent`。

工作台需要 Pi 1.12.0 和 Herdr 终端。它没有发到 npm：npm 打包（`npm run build:pkg`）暂时不包含 `native-host/`。

`package.json` 里的包名仍是 `pi-subagents`，这样替换上游后，引用 `pi-subagents/...` 入口的其他扩展照常能用。要发到 npm 就得换个名字。

## 测试

不需要模型、登录或真终端就能跑的：`npm run typecheck`、`npm run lint`、上游单元测试 `npm run test:unit`、工作台测试 `npm run test:workbench`。

完整界面的测试用两个替身程序在真的伪终端上跑，需要 Linux 和 util-linux 的 `script`，没有就跳过。

自动测试没覆盖的：Herdr 里的真实 Pi 会话，真实的 Claude Code、Codex、Cursor、DeepSeek 命令行和它们的登录。`*-live.mjs` 脚本和 `test/actual-interactive-host.mjs` 可以手动测这些，其中一些会真的调用付费模型。

## 许可

MIT。[LICENSE](LICENSE) 保留了 pi-subagents（Nico Bailon）原来的版权声明，另加一行工作台改动的版权。
