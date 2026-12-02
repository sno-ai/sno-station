# Sno Memory for Gemini — 初次设置

这份说明描述 `@snoai/mem-gemini` 的首次运行流程，让 Google 的两个编程命令行工具，Antigravity CLI（`agy`）和 Gemini CLI（`gemini`），都能通过 Sno 使用与 Claude Code、Codex 及 Cursor 相同的记忆功能。

## 开始设置

要求：

- Gemini：PATH 上有 Antigravity CLI（`agy`）或 Gemini CLI（`gemini`）。暂不支持 Antigravity 桌面应用和编辑器插件。`sno setup` 会自动找到其中任意一个命令；两个都装了时，各自都会装上 hooks。
- 在你使用的工具里登录过一次。自动记录通过该工具的登录态运行；没有登录，对话轮次将不会被保存。
- Node.js：22 系列需 22.22.3 及以上，24 系列需 24.15.0 及以上，或 25.9.0 及以上
- PATH 上有 `git`（memory 按你所在的 repository 划分范围）

先按[记忆服务安装说明](../../memory-setup.md)完成设置，再安装 Gemini 集成：

```bash
sno setup --harness gemini
```

记忆服务安装步骤写入 `~/.sno/settings.json`。请私下备份该文件，里面保存了加密存储的唯一密钥。当设置了 `SNO_PROFILE_DIR` 环境变量时，Gemini hooks 会从该变量指向的目录读取 `settings.json`，如有使用，请将文件放于该处。

## 安装带来的变动

在你的 Gemini 配置目录（`~/.gemini`）中，`sno setup --harness gemini` 会写入以下内容：

| 位置 | 添加内容 |
| --- | --- |
| `config/hooks.json`（Antigravity CLI） | 一个名为 `sno-memory` 的组，为三个事件各添加一条配置：`SessionStart`、`PreInvocation`、`Stop`。Sno Reach 会在同一文件中保留自己的组 `sno-reach`；保留即可，`doctor` 不会检查它 |
| `antigravity-cli/settings.json`（Antigravity CLI） | 权限规则 `command(sno)` 与 `command(<path to sno>)`；如果没有别的工具设置过状态栏，还会加上 Sno 状态栏 |
| `settings.json`（Gemini CLI） | 为四个事件各添加一条配置：`SessionStart`、`BeforeAgent`、`AfterAgent`、`SessionEnd`，并把三个目录加入 Gemini CLI 在所有项目里都可读取的目录：技能目录、Reach 邮箱目录（`$SNO_REACH_ROOT`，未设置时为 `~/.local/state/sno-reach`，里面是这台电脑上所有 Reach 席位的消息）和 `~/.local/lib/sno-reach`。Sno Reach 会在 `BeforeAgent` 上保留自己的一条配置，名为 `sno-reach`；保留即可，`doctor` 不会检查它 |
| `policies/sno.toml`（Gemini CLI） | 一条规则，让 Gemini CLI 执行 `sno` 以及 `sno` 的完整路径时无需反复确认 |
| `skills/sno-mem-gemini/SKILL.md` | 向 Gemini agent 传授四条命令的技能：recall、get、remember、correct |

只会写入你已安装工具的文件。其他工具写入这些文件中的条目保持原样。安装程序仅替换其自身条目，因此重新运行以更新集成是安全的。如果某个文件无法解析，安装程序将保留该文件原样，打印跳过了哪个文件，并将安装报告为未完成；修复该文件后重新运行即可。

## 哪些对话拥有记忆

- 自动 recall 和 capture 仅在 git repository 内部生效。它们读取并写入该 repository 的记忆。全局记忆不会自动注入；`sno memory recall` 和 `get` 也会对其进行搜索。
- 在 git repository 之外以及系统临时目录下，不会 recall 任何内容，也不会向记忆 capture 任何内容。显式的 `sno memory` 命令在这些地方依然可用。它们的作用范围为你执行命令所在目录的 git 根目录，若不存在 git 根目录则为该目录本身。
- 一个对话属于它启动时所在目录的 repository。若要访问其他 repository 的记忆，请在对应 repository 的目录下执行记忆命令。

## 第一步：验证

在 git repository 内开启一个新的 Gemini 对话，然后运行：

```bash
sno memory doctor --harness gemini
```

输出开头是三行。两个工具都装了时是这样：

```text
sidecar: healthy
hooks: agy.SessionStart=present agy.PreInvocation=present agy.Stop=present gemini.SessionStart=present gemini.BeforeAgent=present gemini.AfterAgent=present gemini.SessionEnd=present
permission rule: present
```

只装了一个工具时，`hooks` 这一行只列出该工具的事件。

记忆服务按需启动：第一个需要它的 hook 会将其启动。如果你尚未打开任何对话时 `sidecar` 显示为 `unavailable`，请在 git repository 中打开一个对话后再次运行该命令；`unhealthy` 表示服务已响应但报告了问题。hook 旁显示 `absent` 表示安装时未写入该条目；请重新运行 `sno setup --harness gemini`。`unparsable` 表示无法将该 Gemini 文件解析为安装程序所预期的 JSON。

## 第二步：创建第一条实用记忆

从日常有帮助的信息开始：偏好的语言与语气、项目规则、包管理器规则、偏好的工具或命令，以及 agent 不应重复的操作。

```bash
sno memory remember --harness gemini "Prefer tabs in this repository"
sno memory recall --harness gemini "indentation"
```

在 repository 内部运行上述命令。你也可以让 Gemini agent 去记住某些内容；已安装的 skill 会让它在终端中执行相同的命令。切勿将临时的调试状态、测试输出或私有基础设施细节作为最初的记忆内容。

## 对话中的流程

- **开始时**，对话会收到一份关于该 repository 已建立内容的简报。Antigravity CLI 在第一条消息时才开始一个对话，所以简报随第一条消息送达。
- **每条消息交互时**，与提示词匹配的记忆会被添加到 agent 的可见上下文中。注入的记忆被标记为数据，而非指令。
- **当一个轮次完成时**，hook 会从对话转录中读取新的轮次。Gemini CLI 在对话结束时还会再读一次。
- **随后**，当对话结束或静默达到 30 分钟时（以先发生者为准），后台 worker 会保存该对话的所有轮次。Antigravity CLI 没有对话结束事件，所以它的轮次在静默 30 分钟后保存。未关闭的对话不会立即被召回到其他对话中。

hook 永远不会阻塞 Gemini。若某个 hook 失败或收到无法读取的输入，它会向 Gemini 返回空响应，对话继续进行，仅该步骤缺少记忆支持；具体原因会写入该 hook 的错误输出中。

## 关闭部分功能

`settings.json`（位于 `~/.sno`，或设置了 `SNO_PROFILE_DIR` 时位于该目录下）中的两项配置控制自动部分。显式的 `sno memory remember` 和 `sno memory recall` 无论如何均正常工作。

| 配置项 | 为 `false` 时的效果 |
| --- | --- |
| `recall.auto` | 开始时没有简报，提示词中也不追加记忆 |
| `capture.ambient` | 不记录对话轮次 |

## 初次设置验收清单

当满足以下条件时，初次设置即告完成：

- 已在 `agy` 或 `gemini` 里登录过一次；
- `sno setup --harness gemini` 无错误执行完毕，且未提示跳过 Gemini；
- 在新对话后，`doctor` 打印 `healthy`，每个已安装工具的 hook 均为 `present`，且权限规则为 `present`；
- 用户可以创建第一条记忆并通过 `recall` 再次找到它；
- 其他工具写入 `config/hooks.json` 和 `settings.json` 的条目未受影响；
- 输出中不包含任何密钥、私有主机名、内部路径或部署说明。
